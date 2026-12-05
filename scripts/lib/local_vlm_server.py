"""本地 llama.cpp CUDA 混合卸载推理服务管理器（8GB VRAM + 32GB RAM 优化版）。

核心能力：
1. 自动探测 `D:\\tools\\llama-cpp\\llama-server.exe` 与 `D:\\models\\vlm\\` 下的无审查多模态模型 + `mmproj`；
2. 采用 `--n-cpu-moe` 将视觉编码器 (`mmproj`)、Attention 与 KV Cache 常驻 RTX 4060 8GB 显存，
   稀疏 MoE 专家层卸载至 32GB 内存（显存吃紧时自动梯度降级重试至全 `--cpu-moe` 防 OOM）；
3. 通过 `runs/.local-vlm-server.json` 维护健康复用与显存让渡（`stop_local_vlm_server` 供 PyTorch 阶段释放显存）。
"""
from __future__ import annotations

import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

try:
    from .memory_guard import close_process_job, spawn_with_memory_limit
except ImportError:
    from memory_guard import close_process_job, spawn_with_memory_limit  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
PID_FILE = ROOT / "runs/.local-vlm-server.json"
LOG_FILE = ROOT / "runs/local-vlm-server.log"

DEFAULT_LLAMA_SERVER = Path(os.environ.get("LLAMA_SERVER_EXE", r"D:\tools\llama-cpp\llama-server.exe"))
DEFAULT_MODELS_DIR = Path(os.environ.get("LOCAL_VLM_MODELS_DIR", r"D:\models\vlm"))

# 主力与备选无审查多模态模型优先级列表（优先低内存机型，GGUF + F16/BF16 mmproj）
MODEL_CANDIDATES: list[tuple[str, str, str, bool]] = [
    (
        "qwen3-vl-4b-abliterated",
        "Qwen3-VL-4B-Instruct-Unredacted-MAX.Q8_0.gguf",
        "Qwen3-VL-4B-Instruct-Unredacted-MAX.mmproj-q8_0.gguf",
        False,
    ),
    (
        "qwen3-vl-8b-abliterated",
        "Qwen3-VL-8B-Instruct-abliterated-IQ4_XS.gguf",
        "mmproj-Qwen3-VL-8B-Instruct-abliterated-f16.gguf",
        False,
    ),
    (
        "qwen3.5-9b-uncensored-iq4xs",
        "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-IQ4_XS.gguf",
        "mmproj-Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-BF16.gguf",
        False,
    ),
    (
        "qwen3.5-9b-uncensored",
        "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf",
        "mmproj-Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-BF16.gguf",
        False,
    ),
    (
        "qwen3.6-35b-a3b-iq2s",
        "Huihui-Qwen3.6-35B-A3B-abliterated.i1-IQ2_S.gguf",
        "Huihui-Qwen3.6-35B-A3B-abliterated.mmproj-f16.gguf",
        True,
    ),
    (
        "qwen3.6-35b-a3b-heretic",
        "Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M/Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M.gguf",
        "mmproj-Qwen3.6-35B-A3B-Abliterated-Heretic.gguf",
        True,
    ),
    (
        "qwen3.5-35b-a3b-heretic",
        "Qwen3.5-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf",
        "mmproj-Qwen3.5-35B-A3B-Uncensored-HauhauCS-Aggressive-f16.gguf",
        True,
    ),
    (
        "qwen3-vl-30b-a3b-abliterated",
        "Huihui-Qwen3-VL-30B-A3B-Instruct-abliterated-Q4_K_M.gguf",
        "mmproj-BF16.gguf",
        True,
    ),
    (
        "qwen3-vl-32b-abliterated",
        "Huihui-Qwen3-VL-32B-Instruct-abliterated.Q4_K_M.gguf",
        "Huihui-Qwen3-VL-32B-Instruct-abliterated.mmproj-f16.gguf",
        False,
    ),
]


def _model_size_gb(path: Path) -> float:
    try:
        return round(path.stat().st_size / (1024 ** 3), 4)
    except OSError:
        return 0.0


def discover_local_vlm_assets(
    model_path: str | Path | None = None,
    mmproj_path: str | Path | None = None,
    tier: str | None = None,
) -> dict[str, Any] | None:
    """查找本机可用的 llama-server.exe 与多模态 GGUF + mmproj 权重。
    tier='precision_max' 时自动启用 35B-Heretic-Q4_K_M 重型无审查委员会模型。
    """
    exe = DEFAULT_LLAMA_SERVER
    if not exe.exists():
        return None

    env_m = model_path or os.environ.get("LOCAL_VLM_MODEL_PATH", "").strip()
    env_mm = mmproj_path or os.environ.get("LOCAL_VLM_MMPROJ_PATH", "").strip()
    if env_m and env_mm:
        mp, mmp = Path(env_m), Path(env_mm)
        if mp.exists() and mmp.exists():
            is_moe = "a3b" in mp.name.lower() or "moe" in mp.name.lower()
            return {"exe": exe, "model": mp, "mmproj": mmp, "name": mp.stem, "is_moe": is_moe, "size_gb": _model_size_gb(mp)}

    resolved_tier = (tier or os.environ.get("LOCAL_VLM_TIER") or "standard").strip().lower()
    is_precision_max = resolved_tier == "precision_max"
    allow_heavy = is_precision_max or (os.environ.get("LOCAL_VLM_ALLOW_HEAVY", "").strip().lower() in ("1", "true", "yes"))
    max_gguf_gb = float(os.environ.get("LOCAL_VLM_MAX_GGUF_GB", "99.0" if allow_heavy else "14.0"))
    prefer_folder = os.environ.get("LOCAL_VLM_MODEL", "").strip().lower()
    if not prefer_folder and is_precision_max:
        prefer_folder = "qwen3.6-35b-a3b-heretic"

    ordered_candidates = list(MODEL_CANDIDATES)
    if prefer_folder:
        ordered_candidates.sort(key=lambda item: 0 if item[0].lower() == prefer_folder else 1)

    for folder, rel_m, rel_mm, is_moe in ordered_candidates:
        base = DEFAULT_MODELS_DIR / folder
        mp = base / rel_m
        mmp = base / rel_mm
        if mp.exists() and mmp.exists():
            sz_gb = _model_size_gb(mp)
            if sz_gb > max_gguf_gb and prefer_folder != folder.lower():
                continue
            return {"exe": exe, "model": mp, "mmproj": mmp, "name": folder, "is_moe": is_moe, "size_gb": sz_gb}

    # 通用兜底扫描：找任意同时存在 *.gguf 与 *mmproj*.gguf 的子目录
    if DEFAULT_MODELS_DIR.exists():
        for sub in sorted(DEFAULT_MODELS_DIR.iterdir()):
            if not sub.is_dir():
                continue
            ggufs = [p for p in sub.rglob("*.gguf") if "mmproj" not in p.name.lower() and not p.name.endswith(".incomplete")]
            mms = [p for p in sub.rglob("*mmproj*.gguf") if not p.name.endswith(".incomplete")]
            if ggufs and mms:
                valid = [g for g in ggufs if _model_size_gb(g) <= max_gguf_gb] or []
                if not valid:
                    continue
                mp = sorted(valid, key=lambda x: x.stat().st_size, reverse=True)[0]
                mmp = sorted(mms, key=lambda x: x.stat().st_size, reverse=True)[0]
                is_moe = "a3b" in mp.name.lower() or "moe" in mp.name.lower()
                return {"exe": exe, "model": mp, "mmproj": mmp, "name": sub.name, "is_moe": is_moe, "size_gb": _model_size_gb(mp)}
    return None


def check_llama_health(base_url: str = "http://127.0.0.1:8080", timeout_s: float = 2.0) -> tuple[bool, str | None]:
    """探测 llama-server /health 与当前加载模型名。"""
    url = f"{base_url.rstrip('/')}/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout_s) as resp:
            if resp.status == 200:
                model_name = None
                try:
                    with urllib.request.urlopen(f"{base_url.rstrip('/')}/v1/models", timeout=timeout_s) as mr:
                        mbody = json.loads(mr.read().decode("utf-8"))
                        items = mbody.get("data") or []
                        if items:
                            model_name = items[0].get("id")
                except Exception:
                    pass
                return True, model_name
    except Exception:
        pass
    return False, None


def stop_local_vlm_server() -> bool:
    """关闭托管的 llama-server.exe 进程以让出 RTX 4060 显存与系统内存。"""
    if not PID_FILE.exists():
        return False
    try:
        info = json.loads(PID_FILE.read_text(encoding="utf-8"))
        pid = int(info.get("pid") or 0)
    except Exception:
        pid = 0
    stopped = False
    if pid > 0:
        try:
            subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True, check=False)
            stopped = True
        except Exception:
            pass
        try:
            close_process_job(pid)
        except Exception:
            pass
    try:
        PID_FILE.unlink(missing_ok=True)
    except OSError:
        pass
    time.sleep(1.0)
    return stopped


def resolve_v14_runtime_policy(root: Path | None = None) -> dict[str, Any]:
    """根据 state/runtime-profile.json 档位动态决定 V14 VLM 模型与显存上限策略。

    - v14_idle_max（或 VLM_PROFILE=v14 且 idle）：放开显存满载运行 35B-A3B-Heretic Q4_K_M，以时间换极限精度；
    - v14_desktop_safe / desktop / low：严守 ≤ 5.8 GB 红线，锁定 Qwen3-VL-4B Q8_0 + mmproj-q8_0（实测 5.60 GB）。
    """
    try:
        from .runtime_profile import read_runtime_profile
    except ImportError:
        from runtime_profile import read_runtime_profile  # type: ignore

    prof_doc = read_runtime_profile(root or ROOT)
    prof_name = str(os.environ.get("PIKPAK_RUNTIME_PROFILE") or prof_doc.get("profile") or "desktop").strip().lower()
    vlm_profile = (os.environ.get("VLM_PROFILE") or "v13").strip().lower()

    if prof_name == "v14_idle_max" or (vlm_profile == "v14" and prof_name == "idle"):
        return {
            "profile": prof_name,
            "mode": "v14_idle_max",
            "tier": "precision_max",
            "prefer_model": "qwen3.6-35b-a3b-heretic",
            "ctx_size": 8192,
            "reasoning_flag": "on",
            "reasoning_budget": 256,
            "vram_cap_gb": 7.5,
        }
    if prof_name == "v14_desktop_safe" or vlm_profile == "v14":
        return {
            "profile": prof_name,
            "mode": "v14_desktop_safe",
            "tier": "standard",
            "prefer_model": "qwen3-vl-4b-abliterated",
            "ctx_size": 4096,
            "reasoning_flag": "off",
            "reasoning_budget": 0,
            "vram_cap_gb": 5.8,
        }
    return {
        "profile": prof_name,
        "mode": "v13_legacy",
        "tier": None,
        "prefer_model": None,
        "ctx_size": None,
        "reasoning_flag": None,
        "reasoning_budget": None,
        "vram_cap_gb": None,
    }


def ensure_local_vlm_server(
    *,
    host: str = "127.0.0.1",
    port: int = 8080,
    ctx_size: int | None = None,
    n_cpu_moe: int | None = None,
    wait_timeout_s: int = 300,
    tier: str | None = None,
    reasoning_budget: int | None = None,
) -> dict[str, Any] | None:
    """确保本地 llama-server 已就绪；支持按 runtime-profile 档位热切换 4B (桌面 ≤5.8GB) 与 35B-Heretic (闲置满载)。"""
    base_url = f"http://{host}:{port}"
    policy = resolve_v14_runtime_policy(ROOT)
    resolved_tier = (tier or os.environ.get("LOCAL_VLM_TIER") or policy["tier"] or "standard").strip().lower()
    if ctx_size is None:
        if policy["ctx_size"] is not None:
            ctx_size = int(policy["ctx_size"])
        else:
            ctx_size = 16384 if resolved_tier == "precision_max" else 8192
    old_prefer = os.environ.get("LOCAL_VLM_MODEL")
    try:
        if not old_prefer and policy["prefer_model"]:
            os.environ["LOCAL_VLM_MODEL"] = str(policy["prefer_model"])
        assets = discover_local_vlm_assets(tier=resolved_tier)
    finally:
        if not old_prefer and policy["prefer_model"]:
            os.environ.pop("LOCAL_VLM_MODEL", None)
    if assets is None:
        return None

    healthy, running_model = check_llama_health(base_url, timeout_s=6.0)
    if not healthy and PID_FILE.exists():
        time.sleep(1.5)
        healthy, running_model = check_llama_health(base_url, timeout_s=8.0)
    if healthy:
        running_norm = (running_model or "").lower()
        target_norm = assets["name"].lower()
        if not running_norm or target_norm in running_norm or running_norm in target_norm:
            return {"base_url": f"{base_url}/v1", "model": running_model or assets["name"], "started": False, "tier": resolved_tier}
        stop_local_vlm_server()

    try:
        ctx_size = int(os.environ.get("LOCAL_VLM_CTX_SIZE", str(ctx_size)))
    except Exception:
        pass
    vlm_profile = (os.environ.get("VLM_PROFILE") or "v13").strip().lower()
    is_v14_profile = (vlm_profile == "v14") or (policy["mode"] in ("v14_desktop_safe", "v14_idle_max"))
    if policy["mode"] == "v14_desktop_safe" and ctx_size > 4096 and not os.environ.get("LOCAL_VLM_CTX_SIZE"):
        # V14 桌面安全档：4x2 法医拼图 + 5 维 JSON 仅需 ~1500-2000 tokens；4096 严守全机显存 ≤ 5.8 GB
        ctx_size = 4096
    size_gb = float(assets.get("size_gb") or _model_size_gb(assets["model"]))
    env_ncmoe = os.environ.get("LOCAL_VLM_N_CPU_MOE", "").strip()
    if n_cpu_moe is not None:
        attempts_moe: list[tuple[str, int | None]] = [("n_cpu_moe", n_cpu_moe), ("cpu_moe", None)]
    elif env_ncmoe:
        attempts_moe = [("n_cpu_moe", int(env_ncmoe)), ("cpu_moe", None)]
    elif assets["is_moe"]:
        if size_gb <= 12.5:
            # 轻量化 IQ2 MoE：34 层专家走 CPU/mmap，为桌面合成器 dwm 严守 >=3.0 GB 空闲显存
            attempts_moe = [("n_cpu_moe", 34), ("n_cpu_moe", 36), ("cpu_moe", None)]
        elif size_gb > 14.0:
            # 35B-A3B Q4_K_M Heretic：保留 Attention + mmproj 在 8GB VRAM，全部专家异构卸载到 32GB RAM
            attempts_moe = [("n_cpu_moe", 36), ("cpu_moe", None)]
        else:
            attempts_moe = [("n_cpu_moe", 32), ("cpu_moe", None)]
    else:
        if is_v14_profile and size_gb <= 4.9:
            # V14 桌面友好主力（4B Q8_0 / 8B-9B IQ4_XS ≤ 4.9 GB）：全 GPU 卸载稳守 ≤ 5.8 GB VRAM，35-60 t/s
            attempts_moe = [("dense_ngl", 99), ("dense_ngl", 28), ("dense_ngl", 18)]
        elif size_gb <= 7.0:
            # 9B Q4 紧凑模型：默认 14 层进显存（预留 >3.5GB 显存给桌面 DWM 与视频硬解，避免看视频卡顿）
            attempts_moe = [("dense_ngl", int(os.environ.get("LOCAL_VLM_DENSE_NGL", "14"))), ("dense_ngl", 12), ("dense_ngl", 8), ("dense_ngl", 4)]
        else:
            attempts_moe = [("dense_ngl", int(os.environ.get("LOCAL_VLM_DENSE_NGL", "12"))), ("dense_ngl", 4)]

    # 默认采用 mmap + cache-ram 384MiB：容纳 ~202MiB 多模态前缀状态实现 KV 复用，同时严守低私有 Commit
    load_mode = os.environ.get("LOCAL_VLM_LOAD_MODE", "mmap").strip() or "mmap"
    if size_gb > 14.0:
        default_max_ram = "24.0"
    elif size_gb > 7.0:
        default_max_ram = "15.0" if load_mode == "none" else "10.5"
    else:
        default_max_ram = "9.5"
    max_ram_gb = float(os.environ.get("LOCAL_VLM_MAX_RAM_GB", default_max_ram))
    cache_ram_mib = str(int(os.environ.get("LOCAL_VLM_CACHE_RAM_MIB", "384")))
    cache_reuse_n = str(max(0, int(os.environ.get("LOCAL_VLM_CACHE_REUSE", "256"))))
    prio = str(max(-1, min(3, int(os.environ.get("LOCAL_VLM_PRIO", "-1")))))
    threads = str(int(os.environ.get("LOCAL_VLM_THREADS", "2")))
    if policy["reasoning_budget"] is not None:
        default_budget = str(int(policy["reasoning_budget"]))
    else:
        default_budget = "512" if resolved_tier == "precision_max" else "128"
    eff_budget = str(int(reasoning_budget if reasoning_budget is not None else os.environ.get("LOCAL_VLM_REASONING_BUDGET", default_budget)))
    if policy["reasoning_flag"] is not None:
        eff_reasoning_flag = str(policy["reasoning_flag"])
    else:
        eff_reasoning_flag = os.environ.get("LOCAL_VLM_REASONING", "on").strip() or "on"

    LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    for mode, val in attempts_moe:
        stop_local_vlm_server()
        cmd = [
            str(assets["exe"]),
            "--model", str(assets["model"]),
            "--mmproj", str(assets["mmproj"]),
            "--host", host,
            "--port", str(port),
            "--ctx-size", str(ctx_size),
            "--parallel", "1",
            "--load-mode", load_mode,
            "--cache-ram", cache_ram_mib,
            "--cache-reuse", cache_reuse_n,
            "--no-cache-idle-slots",
            "--flash-attn", "on",
            "--cache-type-k", "q8_0",
            "--cache-type-v", "q8_0",
            "--mmproj-offload",
            "--jinja",
            "--reasoning", eff_reasoning_flag,
            "--reasoning-format", "deepseek",
            "--reasoning-budget", eff_budget,
            "--prio", prio,
            "--threads", threads,
            "--alias", assets["name"],
        ]
        if mode == "n_cpu_moe":
            cmd.extend(["--n-gpu-layers", "99", "--n-cpu-moe", str(val), "--moe-cache-mib", "128"])
        elif mode == "cpu_moe":
            cmd.extend(["--n-gpu-layers", "99", "--cpu-moe"])
        else:
            cmd.extend(["--n-gpu-layers", str(val)])

        with LOG_FILE.open("a", encoding="utf-8") as logf:
            logf.write(f"\n=== Starting llama-server ({mode}={val}, max_ram={max_ram_gb}GB, lm={load_mode}) {assets['model'].name} ===\n")
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc, _job = spawn_with_memory_limit(
                cmd,
                cwd=str(assets["exe"].parent),
                max_ram_gb=max_ram_gb,
                below_normal=True,
                kill_on_close=False,
                stdout=logf,
                stderr=logf,
                creationflags=flags,
            )

        PID_FILE.write_text(
            json.dumps({
                "pid": proc.pid,
                "base_url": base_url,
                "model": assets["name"],
                "mode": f"{mode}={val}",
                "max_ram_gb": max_ram_gb,
            }, indent=1),
            encoding="utf-8",
        )

        deadline = time.time() + wait_timeout_s
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            ok, rmodel = check_llama_health(base_url, timeout_s=1.5)
            if ok:
                return {"base_url": f"{base_url}/v1", "model": rmodel or assets["name"], "started": True, "pid": proc.pid}
            time.sleep(2.0)

        # 启动失败或提前退出，清理后尝试下一档显存卸载配置
        try:
            proc.terminate()
        except Exception:
            pass
        close_process_job(proc.pid)
    return None
