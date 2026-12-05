# V14 第二途径：Colab Pro 云端算力加速与极限利用率方案

> **状态**：独立执行方案（2026-12-05 已按本地 P0–P2 落地现状校准更新，随时可直接启动）  
> **本地现状基线（2026-12-05 实测）**：
> - `v14-stability-and-max-precision-plan.md`（P0 + P1 + P2）已全部落地并通过回归（149/149 `pytest` + 5/5 P2 单测；黄金集 Recall@1=85.0%、Recall@5=92.5%、FPR=0.0%）；
> - `runs/v14-full-eval/run.sqlite` 已完成全部 277 条的 **Stage 1–3**（`error=0`，`auto_accept=65`、`needs_review=208`），**Stage 5 安全暂停在 `47/247`（剩余 200 条 + `pending_35b=6` 待审）**；
> - `data/visual/v14/feature_cache.sqlite` 已缓存 19,846 条掩码与多路向量；代码中已预置 `--segmenter-backend birefnet`、`--roma-variant romav2` 及 `V4_QWEN_EMBED_MODEL` / `V4_QWEN_RERANK_MODEL`（8B 独立版本缓存）挂钩。  
> **实测 Colab 账号状态**：Colab Pro (`subTier=1`) · 余额 **200.00 CU**（0 活跃会话）· 默认节点 `asia-southeast1`（新加坡）  
> **核心原则**：直接复用本地已落地的 `run.sqlite` / `feature_cache.sqlite` / P2 挂钩（零重复造轮子）；Colab 追求 **Accuracy-per-CU & Throughput-per-CU 极限最大化**。

---

## 一、三级混合算力分工总览（200 CU 效益最大化）

| 层级 | 硬件 / 成本 | 承担任务 | 核心模型与引擎 | 单轮 277 任务预估消耗 |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 0 · 本地** | RTX 4060 / 32 GB RAM (**0 CU**) | 视频抽帧打包、纯 CPU 检索后处理（Score Normalization + 对称 Chamfer/MaxSim + k-reciprocal + Conformal 标定）、SQLite 入库与 8789–8793 工作台复核 | FFmpeg + FAISS CPU + SQLite WAL | **0 CU** |
| **Tier 1 · Colab `L4`** | 22.5 GB VRAM · Ada (**1.71 CU/hr**，秒抢) | **Stage 1–4 全量视觉提取、8B 检索、RoMa v2 几何、8B 重排** | `BiRefNet-V2/SAM 2` + `DINOv3-ViT-H+` + `SigLIP2-Giant` + `Qwen3-VL-Embedding-8B (BF16)` + `RoMa v2` + `Qwen3-VL-Reranker-8B (BF16)` | **2–4 CU**（约 1–2 小时） |
| **Tier 2 · Colab `G4`** *(备选 `A100 80GB`)* | **96 GB** VRAM · Blackwell (**8.71 CU/hr**，错峰抢) | **Stage 5 终极无审查 VLM 法庭**（高清多图 + 3 轮 Self-Consistency + Pairwise 淘汰赛） | **`vLLM` 并发 + Prefix Caching + 原生 FP8/BF16**：`Huihui-Qwen3-VL-32B-Thinking-abliterated`（BF16 ~66 GB / FP8 ~33 GB）或 72B 无审查 VLM FP8 | **5–8 CU**（约 30–50 分钟） |

- **避坑结论**：实测 `H100` 返回 `400` 无权限；`T4` 无 BF16/FA2 速度过慢；`A100 40GB`（5.40 CU/hr）装不下 32B BF16 且无原生 FP8，性价比最低；`G4 (96 GB)` 相比 `A100 80GB`（7.52 CU/hr）仅贵 15.8%，但 FP16 快 1.6×、原生 FP8 达 2 PFLOPS（吞吐高 2–3×）。

---

## 二、Colab 可视化监控面板调研与开源选型

### 1. 推荐开源项目对比（可直接查看与部署）

| 开源项目 | 形态 | 核心亮点 | 与本项目的契合度 |
| :--- | :--- | :--- | :--- |
| **[`Linwei94/gnvitop`](https://github.com/Linwei94/gnvitop)** | **Web 暗黑监控台** + Agent JSON | 一条命令 `pip install gnvitop && gnvitop` 启动；自动读取 `~/.ssh/config`（**原生对接 `colab ssh --proxy-mode`**），**同屏实时监控本地 RTX 4060 + 远程 Colab L4/G4**；支持 CSV 历史记录、进程高亮与 `gnvitop --agent` JSON 输出 | **首选推荐**：既可独立开浏览器看，又可直接把 JSON 喂给本地 `8793 任务监视` 工作台 |
| **[`XuehaiPan/nvitop`](https://github.com/XuehaiPan/nvitop)** | 终端彩色 TUI + `nvitop-exporter` | 远超 `nvidia-smi` 的实时显存/算力曲线、进程树、键盘交互发信号；配合 `colab ssh` 零依赖直连查看；自带 Prometheus Exporter 可接 Grafana | **极简调试首选**：SSH 连上 Colab 秒看显存与进程 |
| **[NVIDIA NVDashboard](https://docs.nvidia.com/brev/guides/development-tools/nvdashboard)** | JupyterLab 侧边栏插件 | 原生监控 GPU 算力、显存曲线、PCIe 传输带宽与 CPU/内存/磁盘 IO | 适合浏览器打开 Colab 交互调试时使用 |
| **vLLM `/metrics` + 本地 `8793 任务监视`** | 现有工作台扩展 | vLLM 原生暴露 Prometheus 指标（实时 tok/s、KV Cache 命中率、Prefix Cache 命中率、并发队列长度），通过 `colab ssh` 端口转发直连本地 8793 面板 | **最终合并形态**：云端 Colab GPU 与本地 4060 统一在一个监控工作台查看 |

### 2. 替换原有硬件监控台与新版 `8793 任务监视` 兼容方案（零破坏升级）
新版 `8793 任务监视`（`scripts/task-monitor-server.mjs` + `scripts/lib/task-monitor.mjs`，已于 `ac1968d` 升级）挂在 `8789 统一壳层` 下，现已支持 **V14 Stage 1–5 实时进度、`run.sqlite` VLM/35B 队列遥测、8789–8793 服务控制、日志追踪与安全暂停/续跑**，但硬件曲线区仍仅监控本地单机 4060。采用「**100% 保留 8793 现有 Stage-Major 业务控制壳层 + 用 `gnvitop` 替换底层硬件遥测面**」的平滑兼容架构：
1. **阶段 A（零改动立即可用）**：本地安装 `gnvitop`，将 `colab ssh --proxy-mode` 配入 `~/.ssh/config`，立刻拥有同时监控 **本地 RTX 4060 + 远程 Colab L4/A100/G4** 的暗黑 Web 面板；Colab 端保留 `nvitop` 供 SSH 排错。
2. **阶段 B（与新版 8793 深度兼容替换）**：
   - 由 `task-monitor-server.mjs`（8793）按需托管拉起 `gnvitop`（或轮询 `gnvitop --agent` JSON 接口）；
   - **替换** 8793 页面中原有的本地单机硬件曲线卡片，改为支持「**本地 RTX 4060 / 远程 Colab GPU**」多卡卡片切换 + vLLM `/metrics`（实时 tok/s、Prefix Cache 命中率、并发队列），并在面板右上角提供一键展开 `gnvitop` 完整原生视图的按钮；
   - 原有 `8789` 顶栏导航、Stage 1–5 与 `run.sqlite` 遥测、服务启停、日志面板、4B/35B 档位切换与安全暂停 API **100% 向后兼容**。


---

## 三、自动化抢显卡：开源项目互补调研与脚本增强设计

### 1. 开源 Colab 抢卡与调度项目调研（互补借鉴）

| 开源项目 | 定位 | 核心可借鉴能力 | 局限与互补点 |
| :--- | :--- | :--- | :--- |
| **[`scarletkc/colab-playground`](https://github.com/scarletkc/colab-playground/blob/main/docs/COLAB_NOTES.md)** | 基于 `google-colab-cli 0.8.0` 的 Colab GPU 抢卡与大模型部署工具 | 揭示了 4 条关键实战机制：**① A100 40GB/80GB 实际是随机分配（`--high-mem` 只改系统内存），必须「分配 → 跑 `nvidia-smi` 验收显存 → 不够 80GB 立刻释放重抢」；② 官方 CLI 内置 `COLAB_CLI_ASSIGN_RETRIES` / `COLAB_CLI_RETRY_BACKOFF` / `COLAB_CLI_REQUEST_TIMEOUT` 控制超时；③ 区分 `400`（无权限不重试）/ `412`（并发或配额拒绝）/ `503`（无库存）；④ VM 侧 Watchdog 自动释放防本地断网白烧 CU** | 偏 GGUF/llama.cpp 交互部署，我们将其抢卡验收 + VM Watchdog 机制吸收到批处理脚本中 |
| **[`googlecolab/google-colab-cli`](https://github.com/googlecolab/google-colab-cli)** | 官方 CLI（本机已装 `colab.exe`） | 原生 `colab run` 一键建卡/执行/自动释放；[Issue #292](https://github.com/googlecolab/google-colab-cli/issues/292) 证实近期即使 Pro+ 账号在高峰期也会遇到 A100 30s `503`，而 `L4` 可稳定秒开 | 缺少多卡型优先级自动降级、40G/80G 盲盒筛选与 CU 余额熔断 |
| **[`MurphyLo/colab-cli`](https://github.com/MurphyLo/colab-cli)** | 社区增强版 Colab CLI | 支持多账号 Profile、大文件断点续传与 Kaggle 会话协同 | 与官方 CLI 生态互补 |
| **[`colabapi`](https://pypi.org/project/colabapi/)** *(PyPI, MIT)* | Windows 原生保活与断线重连封装 | 专门补齐官方 CLI 在 Windows 上的 POSIX 兼容与 WebSocket 保活缺失：内置 **Ping 保活、指数退避自动重连、实时状态监控与 Windows 计划任务后台守护** | **解决长跑断联痛点**：直接解决 [Issue #220](https://github.com/googlecolab/google-colab-cli/issues/220) 与 [Issue #14](https://github.com/googlecolab/google-colab-cli/issues/14) 报告的 80s 静默假死和断网丢任务问题 |
| **[`ayushg8/gpu-router`](https://glama.ai/mcp/servers/ayushg8/gpu-router)** | 多云 GPU 配额路由调度器 | 优秀的**配额账本 + 冷却退避（Cooldown Backoff）+ 自动降级路由**架构 | 仅支持 macOS + 免费档，但其路由与冷却退避逻辑可直接复用 |

### 2. 融合开源经验后的自动化抢卡脚本（建议后续落盘为 `scripts/colab-gpu-grabber.py`）
相比初版自研脚本，吸收上述开源项目经验补齐了 **4 项关键机制**：
1. **用官方环境变量优雅控时**：透传 `COLAB_CLI_ASSIGN_RETRIES=1`、`COLAB_CLI_REQUEST_TIMEOUT=35`，不再粗暴强杀正在重试的进程；
2. **A100 40GB/80GB 盲盒验收闭环**：新增 `--min-vram-gb` 参数（如跑 32B/72B 设为 `75`），抢到后立刻在远端跑 `nvidia-smi` 检查真实显存，若分到 40GB A100 自动 `colab stop` 退回重抢；
3. **双保险停机（本地 `finally` + VM 侧 Watchdog）**：远程脚本启动时同步挂一个后台计时/空闲 Watchdog，即便本地电脑断网或崩溃，远端超时/空闲后也会自动调用 `google.colab.runtime.unassign()` 停计费；
4. **精准状态码处理与错峰**：`400` 永久跳过、`412/503` 指数退避 + 随机抖动；推荐北京时间 **13:00–22:00** 错峰抢 `G4` / `A100 80GB`。

```python
#!/usr/bin/env python3
"""Colab Pro 自动化抢显卡与生命周期托管脚本（融合 colab-playground 验收与双保险 Watchdog 机制）。"""
from __future__ import annotations

import argparse
import os
import random
import re
import subprocess
import sys
import time
from datetime import datetime

GPU_PROFILES = {
    "G4": ["--gpu", "G4"],
    "A100_HM": ["--gpu", "A100", "--high-mem"],
    "A100": ["--gpu", "A100"],
    "L4": ["--gpu", "L4"],
}


def get_cu_balance() -> float | None:
    res = subprocess.run(["colab", "usage"], capture_output=True, text=True, check=False)
    m = re.search(r"Current balance:\s*([0-9.]+)", res.stdout or "")
    return float(m.group(1)) if m else None


def stop_session(session: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] 正在销毁会话 {session} 停止计费...", flush=True)
    subprocess.run(["colab", "stop", "-s", session], check=False)


def probe_remote_gpu(session: str) -> tuple[str, float]:
    """通过 colab exec 核验真实分配到的 GPU 型号与显存(GB)，防止 A100 40G/80G 盲盒翻车。"""
    code = (
        "import subprocess; "
        "out=subprocess.check_output(['nvidia-smi','--query-gpu=name,memory.total','--format=csv,noheader,nounits']).decode().strip(); "
        "print('GPU_PROBE:' + out)"
    )
    res = subprocess.run(["colab", "exec", "-s", session], input=code, capture_output=True, text=True, check=False)
    for line in (res.stdout or "").splitlines():
        if line.startswith("GPU_PROBE:"):
            parts = [p.strip() for p in line.split("GPU_PROBE:", 1)[1].split(",")]
            if len(parts) >= 2:
                return parts[0], round(float(parts[1]) / 1024.0, 1)
    return "unknown", 0.0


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
        if proc.returncode == 0:
            return "ok"
        text = out or ""
        if "400 Bad Request" in text or "not have quota or entitlement" in text:
            return "no_entitlement"
        return "no_capacity"
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        return "no_capacity"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--targets", default="G4,A100_HM", help="按优先级逗号分隔，如 G4,A100_HM,L4")
    ap.add_argument("--min-vram-gb", type=float, default=0.0, help="最低显存验收线，如 75 可过滤 40GB A100")
    ap.add_argument("--session", default="v14-cloud")
    ap.add_argument("--min-cu", type=float, default=20.0, help="CU 余额低于此值熔断拒绝启动")
    ap.add_argument("--attempt-timeout", type=int, default=40)
    ap.add_argument("--interval-min", type=int, default=25)
    ap.add_argument("--interval-max", type=int, default=55)
    ap.add_argument("--run-script", default="", help="抢到卡并验收通过后自动执行的本地 Python 脚本")
    ap.add_argument("--keep-alive", action="store_true", help="脚本跑完后保留会话（默认自动停机省 CU）")
    args = ap.parse_args()

    bal = get_cu_balance()
    if bal is not None and bal < args.min_cu:
        sys.exit(f"[abort] 当前余额 {bal:.2f} CU < 安全阈值 {args.min_cu:.2f} CU，已熔断。")
    print(f"[init] 当前余额: {bal} CU | 目标: {args.targets} | 最低显存: {args.min_vram_gb} GB", flush=True)

    targets = [t.strip() for t in args.targets.split(",") if t.strip() in GPU_PROFILES]
    disabled: set[str] = set()
    grabbed: str | None = None

    while not grabbed:
        active_targets = [t for t in targets if t not in disabled]
        if not active_targets:
            sys.exit("[error] 所有目标卡型均无权限，退出。")
        for gpu_key in active_targets:
            print(f"[{datetime.now():%H:%M:%S}] 尝试抢占 {gpu_key} ...", flush=True)
            status = try_grab_once(args.session, gpu_key, timeout_s=args.attempt_timeout)
            if status == "ok":
                gname, vram_gb = probe_remote_gpu(args.session)
                print(f"[{datetime.now():%H:%M:%S}] 分配到: {gname} ({vram_gb} GB VRAM)", flush=True)
                if args.min_vram_gb > 0 and vram_gb < args.min_vram_gb:
                    print(f"[reject] 显存 {vram_gb} GB < 要求 {args.min_vram_gb} GB，立即释放重抢...", flush=True)
                    stop_session(args.session)
                    continue
                grabbed = gpu_key
                break
            if status == "no_entitlement":
                print(f"[skip] {gpu_key} 无账号权限 (400)，本轮跳过。", flush=True)
                disabled.add(gpu_key)
            else:
                print(f"[busy] {gpu_key} 暂无库存 (412/503/timeout)", flush=True)
        if not grabbed:
            sleep_s = random.randint(args.interval_min, args.interval_max)
            print(f"[wait] {sleep_s}s 后进入下一轮轮询...", flush=True)
            time.sleep(sleep_s)

    try:
        if args.run_script:
            subprocess.run(["colab", "exec", "-s", args.session, "-f", args.run_script], check=True)
    finally:
        if not args.keep_alive:
            stop_session(args.session)
            print(f"[done] 结束余额: {get_cu_balance()} CU", flush=True)


if __name__ == "__main__":
    main()
```


---

## 四、极致模型加载与冷启动优化（把启动耗时从 10+ 分钟压到 60 秒级）

在 8.71 CU/hr 的 `G4` 上，每浪费 10 分钟冷启动就白烧 ~1.45 CU。通过以下 5 层优化可将端到端启动压缩至极致：

### 1. 下载层：100% 从 HuggingFace 直拉（彻底放弃从 Google Drive 拉模型）
- **实测与共识确认**：Google Drive FUSE（`/content/drive`）受限于 API 限速与随机读性能（通常仅 20–80 MB/s），**拉大模型权重远远慢于 Colab 机房直连 HuggingFace**（[colab-playground 实测](https://github.com/scarletkc/colab-playground/blob/main/docs/COLAB_NOTES.md)：29 GB 大模型从 HF 直拉仅需 **~2 分钟**）。因此**所有模型权重一律不存 Drive、不从 Drive 拉取**，直接落地到 Colab 本地 NVMe SSD（`/content/hf_cache`）。
- **重大避坑（2026 版本变化）**：在 `huggingface_hub v1.x` 中，老教程常用的 `hf_transfer` 和 `HF_HUB_ENABLE_HF_TRANSFER=1` 已被移除并静默忽略（[HF 官方确认](https://discuss.huggingface.co/t/download-speed-way-too-slow/169824)）。
- **2026 最优下载配置**：安装最新 `huggingface_hub` + `hf-xet`（Rust 块去重自适应并发引擎，自动扩展至 64 并发流，[HF 官方下载文档](https://huggingface.co/docs/hub/models-downloading)），并开启高性能环境变量：
  ```bash
  export HF_HOME="/content/hf_cache"
  export HF_XET_HIGH_PERFORMANCE=1
  export HF_HUB_DOWNLOAD_TIMEOUT=60
  export HF_TOKEN="<你的只读 Token，避免匿名限速>"
  ```

### 2. 权重进显存层：vLLM 极速流式加载器（3×–6× 加速）
- **方案 A（单卡本地 NVMe 首选）：`--load-format fastsafetensors`**
  - Colab 为单卡环境（`TP=1`），正好绕开多卡 `TP>1` 的 GDS 回退限制（[参考说明](https://github.com/aws-samples/sample-eks-vllm-gds-fsx-lustre)），并行锁页内存加载直接把 32B/35B Safetensors 灌入显存，大幅跳过 Python 单线程反序列化。
- **方案 B（GCP 同区对象存储进阶）：[`--load-format runai_streamer`](https://gist.github.com/kyleknap/bfc194b159fdcf5263daed6a89f28662)**
  - 若未来高频重跑，可在 GCP 同区域（实测你的节点在 `asia-southeast1`）建一个 Google Cloud Storage (GCS) Bucket 存放常用无审查 VLM 权重，通过 `vllm serve gs://... --load-format runai_streamer` 绕过本地落盘直接流式灌入显存（实测比默认加载快 **3.3×–6.1×**，8B 模型仅 3.6 秒、122B 模型从 225 秒压到 37 秒）。

### 3. 环境依赖层：零编译直装（不从 Drive 搬臃肿环境，禁止编译 `flash-attn`）
- 直接在 Colab 机房高速网络下执行 **`uv pip install`** + `--torch-backend=auto` + **`vllm download-kernels`**（[vLLM 官方 Quickstart](https://docs.vllm.ai/en/stable/getting_started/quickstart/)），全预编译 wheel 拉取仅需约 **30–60 秒**（比从 Drive FUSE 拷贝大体积环境包更稳更快），严禁触发 `flash-attn` 源码编译（[编译耗时坑参考](https://github.com/Dao-AILab/flash-attention/issues/1038)）。

### 4. 业务小数据同步：只传轻量 `.tar`（优先 `colab upload/download` 或 `rsync`）
- **Drive / CLI 传输严格只用于小体积业务数据**：本地把查询帧 + 候选图打成单个 `.tar`（几十 MB）通过 `colab upload`（或 Drive）传入并秒解至 `/content/work`；跑完只把几 MB 的特征/裁决 JSON 经 `colab download` 拉回本地入库，**全程零大文件走 Drive FUSE**。
- **下载与环境初始化并行**：脚本启动后立刻在后台并发 `hf download` 拉取模型权重，同时前台 `uv pip install` 与解压数据，做到计算与 IO 完全重叠。

### 5. 推理吞吐层：vLLM 满载压榨
- **Stage 2/4（`L4` 跑 8B Embedding/Reranker）**：使用 `vllm` pooling/rerank 批处理模式或大 Batch BF16 推理，一次加载跑完所有任务立刻退出。
- **Stage 5（`G4` 跑 32B/35B/72B VLM 法庭）**：
  - 启用 `--enable-prefix-caching`（自动复用 5 维法医 System Prompt KV Cache）；
  - 客户端采用 `asyncio` 保持 **16–32 并发请求**喂满 Continuous Batching；
  - 对 3 轮 Self-Consistency 投票直接用单次请求 `n=3` 共享图像与 Prompt Prefill（比发 3 次独立请求省 **60%+ 算力**！）。

---

## 五、端到端极致利用率运行 SOP（按当前 `v14-full-eval` 现状拆为两条即用路径）

### 路径 A（立即可跑 · 优先清完眼前 `v14-full-eval` 剩余 200 条 Stage 5 + `pending_35b`）
本地 Stage 1–3 已 100% 完成（277/277），**无需重跑前期视觉提取**，直接云端突击 Stage 5：
1. **本地导出待审包（0 CU）**：从 `runs/v14-full-eval/run.sqlite` 导出尚未完成 Stage 5 的 ~200 条任务（含已生成的候选列表与本地预缩放后的高清 2×2 / 独立查询帧与候选图），打成单个 `v14_stage5_queue.tar`（约 120–180 MB）。
2. **错峰抢 `G4`（备选 `A100_HM --min-vram-gb 75`，预计 ~4–6 CU）**：北京时间 13:00–22:00 运行 `colab-gpu-grabber.py`，后台 `hf_xet` 直拉 `Huihui-Qwen3-VL-32B-Thinking-abliterated`（BF16 或 FP8）并行前台 `uv` 装依赖 → `fastsafetensors` 拉起 vLLM（开启 `--enable-prefix-caching` + `--mm-processor-cache-gb 8` + Query-First 排序 + JSON Schema 约束）→ `asyncio` 16–32 并发扫完所有 200 条（`n=3` Self-Consistency + Pairwise 对决，每 10 条追加 `checkpoint.jsonl`）→ 自动 `colab stop`。
   - *注：若需小批量（<20 条）零代码临时调试，也可用 `colab ssh -L 8080:127.0.0.1:8000` 让本地 `vlm_judge_client.py` 直接借壳连云端 vLLM；大批量务必用上述云端批处理避免跨国 base64 传图延迟。*
3. **本地一键回填（0 CU）**：拉回几 MB 的 `stage5_verdicts.jsonl`，批量 `UPSERT` 写回 `runs/v14-full-eval/run.sqlite` 并刷新 `batch-state.json` / `results.json`，直接在 `8790` / `8793` 工作台审阅确认并回流重训校准器。

### 路径 B（下轮全量满血重提 · 激活本地已预置的 BiRefNet / RoMa v2 / 8B 挂钩）
当需要用 8B + BiRefNet-V2 + RoMa v2 全量升级 `data/visual/v14/feature_cache.sqlite` 时：
1. **本地准备（0 CU）**：导出全量去重帧列表（12–16 帧/任务，本地预缩放）打包 `v14_frames.tar`。
2. **`L4` 秒开批处理（~2–4 CU）**：运行 `colab-gpu-grabber.py --targets L4 --run-script colab_stage1_4.py`，直接激活 `v14_stage_pipeline.py` 已预置的 `--segmenter-backend birefnet`、`--roma-variant romav2`、`V4_QWEN_EMBED_MODEL=Qwen/Qwen3-VL-Embedding-8B` 与 vLLM 原生 `/score` 跑 `Qwen3-VL-Reranker-8B`，增量写 `checkpoint.jsonl`，完成后将新生成的 `feature_cache_cloud.sqlite` 拉回并与本地 `data/visual/v14/feature_cache.sqlite` 按指纹合并，自动 `colab stop`。
3. **本地 CPU 后处理（0 CU）**：直接复用本地已落地的 `v14_precision_rerank.py`（VSC22 + 对称 Chamfer/MaxSim + k-reciprocal）与 `v14_conformal.py` 筛选疑难集，再走路径 A 交由 `G4` 终审。

---

## 六、深度审查补强：防断连、断点续跑与 vLLM 极限压榨（第二轮优化）

针对上一轮方案的潜在漏洞（网络抖动丢进度、80 秒静默断连、1 小时令牌过期、视觉重复编码、JSON 格式重试），补充以下 5 项高价值优化：

### 1. 彻底防断连与防丢进度（破解官方 CLI 三大隐藏坑）
- **后台守护执行（`tmux` / `nohup`）+ 25 秒心跳**：[google-colab-cli#14](https://github.com/googlecolab/google-colab-cli/issues/14) 与 [#220](https://github.com/googlecolab/google-colab-cli/issues/220) 证实，官方 `colab exec` 静默超过 **80 秒**会假死，且本地 Wi-Fi 短暂闪断会直接丢失任务输出。因此：
  - 远程重任务统一用 `nohup` / `tmux` 在 Colab VM 内部后台运行，同时在脚本内起一个守护线程每 **25 秒** `print(..., flush=True)` 发送心跳；
  - 本地长连接保活优先评估引入 **[`colabapi`](https://pypi.org/project/colabapi/)**（原生支持 Windows + WebSocket 自动重连）；
  - 针对实测 `tokenExpiresInSeconds: 3600`（1 小时令牌过期），长跑任务每隔 30 分钟刷新会话状态，且**不依赖单次 `colab exec` 存活**。
- **增量 JSONL 断点续跑（0 浪费）**：每完成 10 个任务（或每 3 分钟），立刻向 Google Drive 追加写一行极轻量的 `checkpoint.jsonl`（几 KB 文本，无 FUSE 瓶颈）。即便 Colab 意外抢占断线，重抢卡后自动读取 `checkpoint.jsonl` 跳过已完成 `task_id`，**绝不重复烧 CU**。

### 2. Query-First 提示词重排 + `--mm-processor-cache-gb`（再省 40–50% VLM 算力，0 精度损失）
- 在 Stage 5 法医法庭中，同一任务的 4 张查询帧需要分别比对候选 #1、#2、#3……
- 将 Prompt 结构严格固定为：**`[固定 5 维法医 System Prompt] + [查询帧 4 张]` 放最前面，`[候选剧照 + 候选元数据]` 放最后面**；
- 启动 vLLM 时显式开启 `--enable-prefix-caching` 与 **`--mm-processor-cache-gb 8`**（[vLLM Engine Args 文档](https://docs.vllm.ai/en/stable/configuration/engine_args/)）和 `--limit-mm-per-prompt '{"image": 12}'`。
- 效果：同一任务跨候选比对时，查询帧的 **视觉编码输出 + 前段 KV Cache 100% 复用**，吞吐再提 40–50% 且数学完全等价。

### 3. `Qwen3-VL-Reranker-8B` 原生 vLLM `/score` 高速批处理
- 不再用慢速 HuggingFace Python 循环跑重排，直接按 [vLLM 官方 Score 配方](https://docs.vllm.ai/en/stable/examples/pooling/score/)（[Qwen3-VL-Reranker 指南](https://docs.vllm.ai/projects/ascend/en/v0.18.0/tutorials/models/Qwen3-VL-Reranker.html)）在 `L4` 上一键拉起原生高速重排服务：
  ```bash
  vllm serve Qwen/Qwen3-VL-Reranker-8B \
    --runner pooling \
    --max-model-len 4096 \
    --hf-overrides '{"architectures": ["Qwen3VLForSequenceClassification"], "classifier_from_token": ["no", "yes"], "is_original_qwen3_reranker": true}'
  ```

### 4. Structured Output（强制 JSON Schema 约束解码）
- 在 Stage 5 调用 vLLM OpenAI 兼容接口时，传入 `response_format={"type": "json_schema", "json_schema": ...}`（底层由 vLLM 内置 `xgrammar` 零开销约束），保证 32B/35B/72B 模型 **100% 首次即输出合法 5 维法医 JSON**，彻底消除 `<think>` 泄漏、markdown 代码块包裹或解析失败导致的整条重试。

### 5. 本地 0 CU 图像预缩放（砍掉 60% 上传与云端 CPU 解码耗时）
- 在本地打包 `v14_frames.tar` 之前，按 Qwen3-VL 视觉编码器要求的 28 像素整数倍与目标分辨率完成预处理并存为 JPEG (quality=92)，既把上传体积压到原来的 1/3，又消除 Colab 端 CPU 图像解码/缩放瓶颈，让 GPU 始终维持 95%+ 利用率。

