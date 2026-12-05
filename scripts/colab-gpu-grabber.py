#!/usr/bin/env python3
"""Colab Pro 自动化抢显卡与生命周期托管脚本（融合官方 CLI 超时控制、A100 显存验收、CU 熔断与双保险自动停机）。

核心能力：
1. 官方 CLI 环境变量优雅控时：`COLAB_CLI_ASSIGN_RETRIES=1` / `COLAB_CLI_RETRY_BACKOFF=5` / `COLAB_CLI_REQUEST_TIMEOUT`；
2. A100 40GB/80GB 盲盒显存验收：`--min-vram-gb`（如 75）抢到后立即 `nvidia-smi` 核验，不够立刻 `colab stop` 重抢；
3. CU 余额熔断：`--min-cu`（默认 20.0）低于阈值拒绝启动；
4. 双保险防白烧 CU：本地 `try/finally` + 信号捕获自动 `colab stop` + 远端 VM Watchdog 超时/空闲自动 `unassign()`；
5. 自动写入 `state/colab-session.json` 与 `state/gnvitop-ssh.config` 供 `8793 任务监视` 与 `gnvitop` 实时监控；
6. 支持 `--remote-bg` 模式（远端 `nohup` 后台运行 + 20s 轮询拉取日志与断线自动重连），彻底规避 80s 静默假死。
"""
from __future__ import annotations

import argparse
import atexit
import json
import os
import random
import re
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
STATE_DIR = ROOT / "state"
SESSION_STATE_FILE = STATE_DIR / "colab-session.json"
GNVITOP_SSH_CONFIG = STATE_DIR / "gnvitop-ssh.config"

GPU_PROFILES: dict[str, list[str]] = {
    "G4": ["--gpu", "G4"],
    "A100_HM": ["--gpu", "A100", "--high-mem"],
    "A100": ["--gpu", "A100"],
    "L4": ["--gpu", "L4"],
}

_ACTIVE_SESSION: str | None = None
_KEEP_ALIVE_FLAG = False


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _log(msg: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


def get_cu_balance() -> float | None:
    res = subprocess.run(["colab", "usage"], capture_output=True, text=True, check=False)
    m = re.search(r"Current balance:\s*([0-9.]+)", res.stdout or "")
    return float(m.group(1)) if m else None


def write_session_state(payload: dict[str, Any] | None) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if payload is None:
        try:
            SESSION_STATE_FILE.unlink(missing_ok=True)
        except OSError:
            pass
        return
    tmp = SESSION_STATE_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(SESSION_STATE_FILE)


def update_gnvitop_ssh_config(session: str | None) -> None:
    """维护专供 gnvitop 使用的隔离 SSH 配置（仅包含活跃 Colab 会话，避免探测无关 VPS）。"""
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if not session:
        GNVITOP_SSH_CONFIG.write_text("# Managed by colab-gpu-grabber.py (no active Colab session)\n", encoding="utf-8")
        return
    host_alias = f"colab-{re.sub(r'[^A-Za-z0-9_.-]+', '-', session)}"
    content = (
        "# Managed by colab-gpu-grabber.py\n"
        f"Host {host_alias}\n"
        "    HostName colab\n"
        "    User root\n"
        f"    ProxyCommand colab ssh --proxy-mode -s {session}\n"
        "    StrictHostKeyChecking no\n"
        "    UserKnownHostsFile /dev/null\n"
        "    ServerAliveInterval 30\n"
        "    ServerAliveCountMax 3\n"
    )
    GNVITOP_SSH_CONFIG.write_text(content, encoding="utf-8")


def stop_session(session: str) -> None:
    global _ACTIVE_SESSION
    _log(f"正在销毁会话 {session} 停止计费...")
    subprocess.run(["colab", "stop", "-s", session], check=False)
    if _ACTIVE_SESSION == session:
        _ACTIVE_SESSION = None
    write_session_state(None)
    update_gnvitop_ssh_config(None)


def _emergency_cleanup(*_args: Any) -> None:
    if _ACTIVE_SESSION and not _KEEP_ALIVE_FLAG:
        stop_session(_ACTIVE_SESSION)


def probe_remote_gpu(session: str) -> tuple[str, float]:
    """通过 colab exec 核验真实分配到的 GPU 型号与显存(GB)，防止 A100 40G/80G 盲盒翻车。"""
    code = (
        "import subprocess\n"
        "out=subprocess.check_output(['nvidia-smi','--query-gpu=name,memory.total','--format=csv,noheader,nounits']).decode().strip()\n"
        "print('GPU_PROBE:' + out)\n"
    )
    res = subprocess.run(
        ["colab", "exec", "-s", session, "--timeout", "30"],
        input=code,
        capture_output=True,
        text=True,
        check=False,
    )
    for line in (res.stdout or "").splitlines():
        if line.startswith("GPU_PROBE:"):
            parts = [p.strip() for p in line.split("GPU_PROBE:", 1)[1].split(",")]
            if len(parts) >= 2:
                try:
                    return parts[0], round(float(parts[1]) / 1024.0, 1)
                except ValueError:
                    return parts[0], 0.0
    return "unknown", 0.0


def install_vm_watchdog(session: str, *, max_minutes: int = 90, idle_minutes: int = 20) -> bool:
    """在远端 Colab VM 注入后台 Watchdog：即便本地断网或崩溃，超时/空闲也会自动释放 runtime 停止计费。"""
    max_s = max(300, int(max_minutes) * 60)
    idle_s = max(180, int(idle_minutes) * 60)
    watchdog_code = f"""
import os, subprocess, sys, time
wd_script = r'''
import os, sys, time
MAX_S = {max_s}
IDLE_S = {idle_s}
HB_FILE = "/tmp/v14_worker_heartbeat"
DONE_FILE = "/content/work/worker.done"
t0 = time.time()
with open(HB_FILE, "w") as f:
    f.write(str(t0))

def _unassign():
    try:
        from google.colab import runtime
        runtime.unassign()
    except Exception:
        pass
    os._exit(0)

while True:
    time.sleep(30)
    now = time.time()
    if now - t0 >= MAX_S:
        _unassign()
    try:
        mtime = os.path.getmtime(HB_FILE)
        if now - mtime >= IDLE_S and not os.path.exists(DONE_FILE):
            _unassign()
    except OSError:
        pass
'''
with open("/tmp/v14_vm_watchdog.py", "w") as f:
    f.write(wd_script)
subprocess.Popen([sys.executable, "/tmp/v14_vm_watchdog.py"], start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print("WATCHDOG_ARMED", flush=True)
"""
    res = subprocess.run(
        ["colab", "exec", "-s", session, "--timeout", "30"],
        input=watchdog_code,
        capture_output=True,
        text=True,
        check=False,
    )
    return "WATCHDOG_ARMED" in (res.stdout or "")


def classify_grab_output(returncode: int, output: str) -> str:
    """分类 colab new 输出：'ok' | 'no_entitlement' | 'no_capacity'。"""
    if returncode == 0:
        return "ok"
    text = (output or "").lower()
    if "400 bad request" in text or "not have quota or entitlement" in text or "entitlement" in text:
        return "no_entitlement"
    return "no_capacity"


def try_grab_once(session: str, gpu_key: str, timeout_s: int = 40) -> str:
    """利用官方 CLI 环境变量优雅控时，返回 'ok' | 'no_capacity' | 'no_entitlement'。"""
    env = dict(os.environ)
    env["COLAB_CLI_ASSIGN_RETRIES"] = "1"
    env["COLAB_CLI_RETRY_BACKOFF"] = "5"
    env["COLAB_CLI_REQUEST_TIMEOUT"] = str(max(20, timeout_s - 5))
    cmd = ["colab", "--logtostderr", "new", "-s", session, *GPU_PROFILES[gpu_key]]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    try:
        out, _ = proc.communicate(timeout=timeout_s + 10)
        return classify_grab_output(proc.returncode or 0, out or "")
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        return "no_capacity"


def _upload_file(session: str, local_path: str, remote_path: str) -> None:
    parent_dir = str(Path(remote_path).parent).replace("\\", "/")
    if parent_dir and parent_dir not in (".", "/"):
        subprocess.run(
            ["colab", "exec", "-s", session, "--timeout", "30"],
            input=f"import os; os.makedirs({parent_dir!r}, exist_ok=True); print('DIR_OK')",
            capture_output=True,
            text=True,
            check=False,
        )
    _log(f"上传 {local_path} -> {session}:{remote_path} ...")
    subprocess.run(["colab", "upload", "-s", session, local_path, remote_path], check=True)


def _download_file(session: str, remote_path: str, local_path: str) -> None:
    Path(local_path).parent.mkdir(parents=True, exist_ok=True)
    _log(f"下载 {session}:{remote_path} -> {local_path} ...")
    subprocess.run(["colab", "download", "-s", session, remote_path, local_path], check=True)


def run_remote_background(
    session: str,
    script_path: str,
    script_args: str = "",
    *,
    env_vars: dict[str, str] | None = None,
    poll_interval_s: int = 20,
    max_wait_s: int = 5400,
) -> int:
    """将本地 Python 脚本上传到 Colab 并以 nohup 后台运行，轮询拉取增量日志与完成状态（抗 80s 静默断连）。"""
    remote_script = "/content/work/remote_worker.py"
    subprocess.run(
        ["colab", "exec", "-s", session, "--timeout", "30"],
        input="import os; os.makedirs('/content/work', exist_ok=True); print('READY')",
        capture_output=True,
        text=True,
        check=True,
    )
    _upload_file(session, script_path, remote_script)

    env_export = ""
    for k, v in (env_vars or {}).items():
        env_export += f"os.environ[{k!r}] = {v!r}\n"

    launch_code = f"""
import os, shlex, subprocess, sys
os.makedirs('/content/work', exist_ok=True)
for p in ('/content/work/worker.done', '/content/work/worker.rc'):
    if os.path.exists(p):
        os.remove(p)
{env_export}
args = [sys.executable, '-u', {remote_script!r}] + shlex.split({script_args!r})
log_f = open('/content/work/worker.log', 'w', encoding='utf-8')
wrapper = '''
import subprocess, sys, time
rc = subprocess.call(sys.argv[1:])
with open('/content/work/worker.rc', 'w') as f:
    f.write(str(rc))
with open('/content/work/worker.done', 'w') as f:
    f.write(str(time.time()))
'''
proc = subprocess.Popen([sys.executable, '-c', wrapper, *args], stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True)
print(f'LAUNCHED_PID={{proc.pid}}', flush=True)
"""
    res = subprocess.run(
        ["colab", "exec", "-s", session, "--timeout", "30"],
        input=launch_code,
        capture_output=True,
        text=True,
        check=True,
    )
    _log(f"远端后台任务已拉起: {(res.stdout or '').strip()}")

    offset = 0
    t0 = time.time()
    consecutive_err = 0
    while time.time() - t0 < max_wait_s:
        time.sleep(poll_interval_s)
        poll_code = f"""
import json, os, subprocess
out = {{'done': os.path.exists('/content/work/worker.done'), 'rc': None, 'chunk': '', 'offset': {offset}, 'gpu': None}}
if os.path.exists('/content/work/worker.rc'):
    try:
        out['rc'] = int(open('/content/work/worker.rc').read().strip())
    except Exception:
        pass
if os.path.exists('/content/work/worker.log'):
    with open('/content/work/worker.log', 'rb') as f:
        f.seek({offset})
        data = f.read(65536)
        out['offset'] = {offset} + len(data)
        out['chunk'] = data.decode('utf-8', errors='replace')
try:
    g = subprocess.check_output(['nvidia-smi', '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits']).decode().strip().splitlines()[0]
    out['gpu'] = g
except Exception:
    pass
print('POLL_JSON:' + json.dumps(out, ensure_ascii=False))
"""
        pr = subprocess.run(
            ["colab", "exec", "-s", session, "--timeout", "30"],
            input=poll_code,
            capture_output=True,
            text=True,
            check=False,
        )
        parsed = None
        for line in (pr.stdout or "").splitlines():
            if line.startswith("POLL_JSON:"):
                try:
                    parsed = json.loads(line.split("POLL_JSON:", 1)[1])
                except Exception:
                    pass
        if parsed is None:
            consecutive_err += 1
            _log(f"[warn] 轮询通讯抖动 ({consecutive_err}/8)，稍后自动重连...")
            if consecutive_err >= 8:
                raise RuntimeError("远端 Colab 会话连续 8 次轮询无响应")
            continue
        consecutive_err = 0
        offset = int(parsed.get("offset") or offset)
        chunk = parsed.get("chunk") or ""
        if chunk:
            sys.stdout.write(chunk)
            sys.stdout.flush()
        # 同步远端 GPU 遥测到 state/colab-session.json 供 8793 面板实时展示
        if parsed.get("gpu") and SESSION_STATE_FILE.exists():
            try:
                cur = json.loads(SESSION_STATE_FILE.read_text(encoding="utf-8"))
                gp = [x.strip() for x in str(parsed["gpu"]).split(",")]
                if len(gp) >= 6:
                    cur["gpu_live"] = {
                        "name": gp[0],
                        "gpu_util_pct": float(gp[1]),
                        "vram_used_mb": float(gp[2]),
                        "vram_total_mb": float(gp[3]),
                        "temp_c": float(gp[4]),
                        "power_w": float(gp[5]) if gp[5] not in ("N/A", "[N/A]", "") else None,
                        "updated_at_utc": _utc_now(),
                    }
                    write_session_state(cur)
            except Exception:
                pass
        if parsed.get("done"):
            rc = parsed.get("rc")
            return 0 if rc is None else int(rc)
    raise TimeoutError(f"远端任务超过最大等待时间 {max_wait_s}s")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Colab Pro 自动化抢显卡与生命周期托管脚本")
    ap.add_argument("--targets", default="G4,A100_HM", help="按优先级逗号分隔，如 G4,A100_HM,L4")
    ap.add_argument("--min-vram-gb", type=float, default=0.0, help="最低显存验收线，如 75 可过滤 40GB A100")
    ap.add_argument("--session", default="v14-cloud")
    ap.add_argument("--min-cu", type=float, default=20.0, help="CU 余额低于此值熔断拒绝启动")
    ap.add_argument("--attempt-timeout", type=int, default=40)
    ap.add_argument("--interval-min", type=int, default=20)
    ap.add_argument("--interval-max", type=int, default=45)
    ap.add_argument("--max-attempts", type=int, default=0, help="最大轮询轮次（0 为无限重试）")
    ap.add_argument("--vm-max-minutes", type=int, default=90, help="VM 侧 Watchdog 最大存活分钟数")
    ap.add_argument("--vm-idle-minutes", type=int, default=20, help="VM 侧 Watchdog 空闲自动停机分钟数")
    ap.add_argument("--upload-file", default="", help="抢到卡后自动上传的本地文件")
    ap.add_argument("--remote-upload-path", default="/content/work/input.tar", help="上传到远端的目标路径")
    ap.add_argument("--download-file", default="", help="脚本跑完后从远端下载的文件路径")
    ap.add_argument("--local-download-path", default="", help="下载到本地的目标路径")
    ap.add_argument("--run-script", default="", help="抢到卡并验收通过后自动执行的本地 Python 脚本")
    ap.add_argument("--script-args", default="", help="传给 --run-script 的参数（需配合 --remote-bg）")
    ap.add_argument("--remote-bg", action="store_true", help="以远端 nohup 后台 + 轮询模式运行脚本（推荐长任务）")
    ap.add_argument("--keep-alive", action="store_true", help="脚本跑完后保留会话（默认自动停机省 CU）")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    global _ACTIVE_SESSION, _KEEP_ALIVE_FLAG
    args = parse_args(argv)
    _KEEP_ALIVE_FLAG = bool(args.keep_alive)

    bal = get_cu_balance()
    if bal is not None and bal < args.min_cu:
        _log(f"[abort] 当前余额 {bal:.2f} CU < 安全阈值 {args.min_cu:.2f} CU，已熔断。")
        return 2
    _log(f"[init] 当前余额: {bal} CU | 目标: {args.targets} | 最低显存: {args.min_vram_gb} GB | 会话: {args.session}")

    targets = [t.strip() for t in args.targets.split(",") if t.strip() in GPU_PROFILES]
    if not targets:
        _log("[error] 未指定有效目标卡型。")
        return 2

    atexit.register(_emergency_cleanup)
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, lambda s, f: (_emergency_cleanup(), sys.exit(130)))
        except Exception:
            pass

    disabled: set[str] = set()
    grabbed: str | None = None
    gname = "unknown"
    vram_gb = 0.0
    attempt = 0

    while not grabbed:
        attempt += 1
        if args.max_attempts > 0 and attempt > args.max_attempts:
            _log(f"[abort] 已达最大尝试轮次 {args.max_attempts}，仍未抢到目标卡型。")
            return 3
        active_targets = [t for t in targets if t not in disabled]
        if not active_targets:
            _log("[error] 所有目标卡型均无权限，退出。")
            return 4
        for gpu_key in active_targets:
            _log(f"第 {attempt} 轮：尝试抢占 {gpu_key} ...")
            status = try_grab_once(args.session, gpu_key, timeout_s=args.attempt_timeout)
            if status == "ok":
                _ACTIVE_SESSION = args.session
                gname, vram_gb = probe_remote_gpu(args.session)
                _log(f"分配到: {gname} ({vram_gb} GB VRAM)")
                if args.min_vram_gb > 0 and vram_gb < args.min_vram_gb:
                    _log(f"[reject] 显存 {vram_gb} GB < 要求 {args.min_vram_gb} GB，立即释放重抢...")
                    stop_session(args.session)
                    continue
                grabbed = gpu_key
                break
            if status == "no_entitlement":
                _log(f"[skip] {gpu_key} 无账号权限 (400)，本轮跳过。")
                disabled.add(gpu_key)
            else:
                _log(f"[busy] {gpu_key} 暂无库存 (412/503/timeout)")
        if not grabbed:
            sleep_s = random.randint(min(args.interval_min, args.interval_max), max(args.interval_min, args.interval_max))
            _log(f"[wait] {sleep_s}s 后进入下一轮轮询...")
            time.sleep(sleep_s)

    rc = 0
    try:
        wd_ok = install_vm_watchdog(
            args.session,
            max_minutes=args.vm_max_minutes,
            idle_minutes=args.vm_idle_minutes,
        )
        _log(f"VM 侧 Watchdog 状态: {'已武装' if wd_ok else '降级(仅依赖本地finally)'} (max={args.vm_max_minutes}m, idle={args.vm_idle_minutes}m)")

        write_session_state({
            "active": True,
            "session": args.session,
            "profile": grabbed,
            "gpu_name": gname,
            "vram_gb": vram_gb,
            "cu_balance_start": bal,
            "started_at_utc": _utc_now(),
            "ssh_host": f"colab-{re.sub(r'[^A-Za-z0-9_.-]+', '-', args.session)}",
        })
        update_gnvitop_ssh_config(args.session)

        if args.upload_file:
            _upload_file(args.session, args.upload_file, args.remote_upload_path)

        if args.run_script:
            if args.remote_bg:
                env_pass: dict[str, str] = {}
                if os.environ.get("HF_TOKEN"):
                    env_pass["HF_TOKEN"] = os.environ["HF_TOKEN"]
                rc = run_remote_background(
                    args.session,
                    args.run_script,
                    args.script_args,
                    env_vars=env_pass,
                    max_wait_s=max(600, args.vm_max_minutes * 60),
                )
            else:
                res = subprocess.run(
                    ["colab", "exec", "-s", args.session, "--timeout", "0", "-f", args.run_script],
                    check=False,
                )
                rc = int(res.returncode or 0)

        if args.download_file and args.local_download_path:
            try:
                _download_file(args.session, args.download_file, args.local_download_path)
            except Exception as exc:
                _log(f"[warn] 下载远端结果失败: {exc}")
                if rc == 0:
                    rc = 1
    finally:
        if not args.keep_alive:
            stop_session(args.session)
            end_bal = get_cu_balance()
            spent = round(bal - end_bal, 2) if (bal is not None and end_bal is not None) else None
            _log(f"[done] 已自动停机 | 结束余额: {end_bal} CU" + (f" (本次消耗 {spent:.2f} CU)" if spent is not None else ""))
    return rc


if __name__ == "__main__":
    sys.exit(main())
