# 任务运行状态监视工作台（Resource & Run Monitor Workbench）设计方案

> 状态：**规划草案（待后续排期开发）**  
> 日期：2026-11-30  
> 适用对象：My Twitter 视觉匹配与分段流水线（`scripts/twitter-workbench-run.mjs`、`scripts/twitter-match-batch.py`、`scripts/twitter-segment-match.py`、`scripts/lib/local_vlm_server.py`）

---

## 1. 目标与核心痛点

当前批处理/重跑任务运行时间长、涉及多阶段异构计算（`ffmpeg` 抽帧、PyTorch/ONNX 特征与 LoFTR、本地 `llama-server` 9B/35B 推理），缺少独立的可视化运行监视面板与动态资源档位切换能力。用户需要：
1. **实时观测**：直观查看 CPU、核显（iGPU）/ 独显（dGPU）算力与显存（VRAM）、系统内存（RAM）占用率及历史曲线，同时实时跟踪当前阶段、任务进度与日志尾部。
2. **动态资源档位调节**：日常使用桌面时切至“桌面友好/低占”留出余量；电脑闲置或夜间切至“全力/闲置加速”跑满硬件；**不牺牲准确率**（仅调节线程数、GPU Offload 层数、显存上限与批间呼吸间隔，不删减帧数或 VLM 级联）。
3. **安全优雅的暂停与继续**：随时一键暂停（在当前阶段/单条任务边界安全落盘后停下），不损坏 `results.json`、`batch-state.json` 或 `vlm_cache.sqlite`，随时一键续跑。

---

## 2. 架构与页面设计

建议新增独立本地服务端口 **`127.0.0.1:8793`**（或作为工作台 `8790` 顶部状态条直达的独立 `/monitor` 页面与配套脚本 `scripts/task-monitor-server.mjs` + `双击启动任务监视器.cmd`）：

### 2.1 采集端（轻量级 Telemetry Sampler，每 1.5s 采样一次）
- **CPU 与内存**：Node/PowerShell 或轻量 Python (`psutil` + Win32 `GlobalMemoryStatusEx`) 读取总 CPU%、可用/已用 RAM、关键子进程（`node` / `python` / `llama-server` / `ffmpeg`）的 PID、CPU%、WorkingSet、优先级。
- **独显（RTX 4060 dGPU）**：`nvidia-smi --query-gpu=utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits` 零开销采集。
- **核显（iGPU）**：Windows Performance Counter（`\GPU Engine(*engtype_3D / VideoDecode)\Utilization Percentage` 或 PDH 采样，按需开启，避免采样本身占用过高）。
- **流水线状态**：直接读取 `runs/<active_run_id>/run-state.json`、`runs/twitter-match-current/batch-state.json` 及 `match.log` / `segments.log` / `frames.log` 增量尾部，并在前端保留最近 15–30 分钟环形时序缓冲用于绘制 SVG/Canvas 实时曲线。

### 2.2 资源档位预设（Profile Presets）

| 档位名称 | 适用场景 | CPU 线程 (`PIKPAK_MAX_THREADS` / `LOCAL_VLM_THREADS`) | 独显显存占比 (`PIKPAK_CUDA_MEM_FRACTION`) | 9B GPU 层数 (`LOCAL_VLM_DENSE_NGL`) | 抽帧并发 (`--concurrency`) | 进程优先级 / 批间呼吸 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Desktop（桌面友好 / 默认）** | 日常办公、看网页/视频 | `3` 线程 | `0.82`（预留 ~1.4GB） | `20` 层 | `1`–`2` | `BelowNormal`，VLM 调用间歇 `100ms` |
| **Idle / Turbo（闲置全速）** | 夜间/离开电脑挂机 | `4`–`6` 线程 | `0.94` | `28`–`99`（全进显存） | `3` | `BelowNormal`，无休眠 |
| **Low（极低占用）** | 游戏/剪辑/高负载前台 | `2` 线程 | `0.65` | `12` 层 | `1` | `Idle` / 批间 `300ms` |

**热切换机制**：
- 在 `state/runtime-profile.json` 写入当前选定档位与覆盖参数。
- Python 主循环与 `local_vlm_server.py` 在每条任务/每个阶段边界读取 `runtime-profile.json`：
  - 线程与 `cuda_mem_fraction` 在每轮子进程/任务前即时生效；
  - 若 `llama-server` 的 `DENSE_NGL` / `THREADS` 发生变更，在当前 VLM 请求完成后优雅重启 `llama-server`（不影响 `vlm_cache.sqlite` 已落盘结果）。

### 2.3 安全优雅的暂停与继续（Graceful Pause & Resume）
- **阶段边界暂停（已有基础）**：写入 `runs/<runId>/pause.flag`，`twitter-workbench-run.mjs` 在当前 Stage 结束后安全退出。
- **任务级细粒度暂停（新增增强）**：
  - 在 `twitter-match-batch.py` 每完成 1 条任务落盘后、以及 `twitter-segment-match.py` 每完成 1 个分段（写缓存后）检查 `pause.flag`；
  - 检测到 `pause.flag` 后，立即将已算完进度原子写入 `results.json` 与 `batch-state.json`，优雅关闭 `llama-server` 释放显存与锁文件（`runs/.twitter-workbench-run.lock`），将状态置为 `paused`。
- **一键继续**：移除 `pause.flag`，以 `--resume` 模式恢复同一 `run_id`，自动跳过已完成任务与已命中 `vlm_cache.sqlite` 的分段，零重复计算。

---

## 3. UI 布局规划
1. **顶部控制栏**：当前 Run ID、总进度条、当前运行阶段徽章、资源档位三选一胶囊（`Low` / `Desktop` / `Idle`）、**安全暂停 / 继续**按钮。
2. **核心指标与实时曲线区（2×2 卡片）**：
   - CPU 总占用 + Python/llama 进程占用曲线；
   - 独显（dGPU）算力% & 显存占用（GB）曲线；
   - 核显（iGPU）3D/解码占用（%）；
   - 系统内存（RAM）已用/可用 & 温度/功耗。
3. **实时日志与当前任务流**：支持切换 `run.log` / `frames.log` / `match.log` / `segments.log`，高亮最近完成的任务、当前正在评审的片段与 VLM 耗时。

---

## 4. 后续实施步骤（排期参考）
1. **Step 1**：封装 `scripts/lib/runtime-profile.mjs` 与 `scripts/lib/runtime_profile.py`，打通 `state/runtime-profile.json` 热读取与任务级 `pause.flag` 检查。
2. **Step 2**：实现 `scripts/task-monitor-server.mjs`（`127.0.0.1:8793`）与硬件采样器 + SSE/轮询实时曲线前端。
3. **Step 3**：在 `8790` 工作台顶部状态条增加直达 `8793` 监视器的快捷入口，并编写单测验证档位切换与断点续跑不丢数据。

## 5. 2026-12-01 审计补充（待实施，未改代码）

### 5.1 segments 任务级检查点（健壮性）

- 现状：`scripts/twitter-segment-match.py` 的 `main()` 仅在全部任务处理完后写 `results.json`（约 L1880），中途崩溃会丢失已完成任务的状态；每个任务的 `research/items/<ID>/segments-auto.json` 有留档，但 `results.json` / `batch-state.json` / 工作台不更新。
- 方案：主循环每处理完 1 个任务，原子写一次 `results.json`，并写轻量进度文件 `runs/<runId>/segments-progress.json`（`tasks_done/total`、`current_task`、`segments_done`、auto/review 计数）；`batch-state.json` 可每 N 个任务或阶段结束时再写，避免频繁重写。
- 验收：2–3 条任务的小批，第 1 条完成后终止进程，确认 `results.json` 含该任务的 segments；重跑只补剩余任务；`tests/test_twitter_segment_match.py` 通过。

### 5.2 segments 实时进度（UX）

- 现状：`segments` 阶段 `run-state.stages.segments.progress` 始终为 0（`twitter-workbench-run.mjs` 只在阶段开始/结束更新），工作台整段显示 0%，且无"X 合集 / Y 段"计数。
- 方案：由 5.1 的 `segments-progress.json` 驱动；harness 在等待子进程期间轮询写入 `run_state.stages.segments.progress / tasks_compilation / segments`。工作台 `stagePercent()` 与 `stageDetail()` 已支持这些字段（`mike-workbench.mjs` L1099–1135），无需改 UI 逻辑。
- 验收：小批 segments 运行中，工作台实时显示百分比与"N 合集 · M 段"。

### 5.3 资源观测基线（本次实测，供后续档位调整）

| 指标 | 实测值（2026-12-01 00:30–01:00） |
|---|---|
| 硬件 | 16 逻辑核 / 31.2 GB RAM / 8 GB VRAM |
| 运行中占用 | CPU 35.5%，GPU 28–41%，VRAM 7.2/8.2 GB，可用 RAM 4.2 GB |
| 9B 配置 | `llama-server` 20 GPU 层、3 线程、`--parallel 1` |
| 单次耗时 | 9B 1v1 判定 218–260s；分段边界 37s；35B 终审 595s；segments 约 4 分钟/段 |

- **默认保持 Desktop 档位**：用户日常使用电脑时，不提高线程/内存/显存占用；吞吐调优只在用户离开电脑的窗口进行（见 2.2 档位预设）。
- 监视器上线后应把"每任务耗时、每类 VLM 调用耗时（9B 判定 / 边界 / 35B）、CPU/GPU/RAM 曲线"写入运行日志，供后续决定是否调档。
- 日志参考：`runs/audit-wave1-match-seg-20261130/segments.log`、`runs/local-vlm-server.log`、`runs/twitter-match-current/batch.log`、`state/vlm-cache/vlm_cache.sqlite`（`latency_s` 字段）。
