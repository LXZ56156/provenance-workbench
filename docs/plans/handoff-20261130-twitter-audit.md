# My Twitter 工作台全面核查与 Precision-Max 重跑状态交接（2026-12-02 19:17 更新）

> 适用场景：新开会话开发或跨会话接手  
> 硬约束：`cloud_writes: 0`（严禁写云盘、严禁修改 `state/tasks/*.json` 或 `archive-approval.json`）；保留 25 条 `user_locked` 金标；所有修复必须接入生产入口。

---

## 1. 当前后台运行中任务（请勿中断）

- **Run ID**：`audit-wave3-b1-20261202`（Wave 3 第 1 批，29 条）
- **后台进程**：`pid 41260`（锁文件 `runs/.twitter-workbench-run.lock`）
- **实时进度（2026-12-02 19:17）**：
  - `match` Phase C 9B 初审推进至 **`[VLM 22/29] TW-0362`**，结束后将自动进入 `35B-Heretic` 疑难重裁决及后处理收尾。
  - 全局 275 条当前分布：`auto_accept: 91` ｜ `needs_review: 180` ｜ `blocked_no_frames: 4` ｜ `21` 合集 `128` 段。
- **任务与资源监视工作台（`127.0.0.1:8793`）**：已上线并在线运行（`双击启动任务监视器.cmd` / `scripts/task-monitor-server.mjs`），可实时查看 CPU/dGPU/VRAM/RAM/iGPU 曲线、待完成任务与预计总用时、切换 `Low / Desktop / Idle` 档位及随时安全暂停/继续。

---

## 2. 已完成里程碑与新增开发

1. **已完成批次**：
   - **Pilot + TW-0063 验证**：已完成。
   - **Wave 1（`audit-wave1-match-seg-20261130`，22 条）**：已完成（14 合集拆出 81 段 + 0 候选恢复 + 新任务）。
   - **Wave 2 Batch A（`audit-wave2-b1-20261201`，30 条）**：已完成。
   - **Wave 2 Batch B（`audit-wave2-b2-20261201`，30 条）**：已于 `2026-12-02 03:01` 完成。
2. **本轮新增开发与关键修复（已全量接入生产入口并测试通过）**：
   - **任务监视工作台（`127.0.0.1:8793`）**：
     - [scripts/lib/task-monitor.mjs](file:///d:/projects/PikPak/scripts/lib/task-monitor.mjs)、[scripts/task-monitor-server.mjs](file:///d:/projects/PikPak/scripts/task-monitor-server.mjs)、[双击启动任务监视器.cmd](file:///d:/projects/PikPak/%E5%8F%8C%E5%87%BB%E5%90%AF%E5%8A%A8%E4%BB%BB%E5%8A%A1%E7%9B%91%E8%A7%86%E5%99%A8.cmd)
     - [scripts/lib/runtime-profile.mjs](file:///d:/projects/PikPak/scripts/lib/runtime-profile.mjs)、[scripts/lib/runtime_profile.py](file:///d:/projects/PikPak/scripts/lib/runtime_profile.py)：`Low / Desktop / Idle` 三档热切换、参数微调抽屉、VLM 缓存耗时统计、全部待完成任务与 ETA 预估、明暗主题及 `8790` 工作台顶栏快捷入口（[scripts/lib/workspace-services.mjs](file:///d:/projects/PikPak/scripts/lib/workspace-services.mjs)、[scripts/lib/mike-workbench.mjs](file:///d:/projects/PikPak/scripts/lib/mike-workbench.mjs)）。
   - **`segments` 任务级检查点与实时进度**：
     - [scripts/twitter-segment-match.py](file:///d:/projects/PikPak/scripts/twitter-segment-match.py) 每完成 1 个任务即原子落盘 `results.json` 与 `segments-progress.json`，并由 [scripts/twitter-workbench-run.mjs](file:///d:/projects/PikPak/scripts/twitter-workbench-run.mjs) 轮询同步进度与处理退出码 `75` 优雅暂停。
   - **稳定性与暂停根治修复**：
     - [scripts/lib/local_vlm_server.py](file:///d:/projects/PikPak/scripts/lib/local_vlm_server.py)：修复 `--prio -2` 导致 `llama-server` 启动失败的问题，合法范围钳位为 `[-1, 3]`（默认 `-1`）。
     - [scripts/twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py)：修复 Phase C `with ThreadPoolExecutor` 一次性入队导致 `pause.flag` 需等待全部剩余任务才退出的问题（单 worker 顺序执行每条落盘检查，多 worker 触发暂停时 `shutdown(wait=False, cancel_futures=True)`，并透传隔离模式退出码 `75`）。

---

## 3. 待续跑批次与收尾步骤（等 `audit-wave3-b1-20261202` 完成后依次执行）

1. **Wave 3 Batch 2 (29 条)**：
   `node scripts/twitter-workbench-run.mjs --run-id audit-wave3-b2-20261202 --stages frames,match --tasks TW-0394,TW-0395,TW-0398,TW-0399,TW-0405,TW-0408,TW-0409,TW-0410,TW-0429,TW-0435,TW-0441,TW-0455,TW-0456,TW-0457,TW-0461,TW-0467,TW-0468,TW-0471,TW-0474,TW-0477,TW-0480,TW-0482,TW-0485,TW-0489,TW-0491,TW-0492,TW-0499,TW-0502,TW-0505 --force --fresh --concurrency 2`
2. **Wave 3 Batch 3 (29 条)**：
   `node scripts/twitter-workbench-run.mjs --run-id audit-wave3-b3-20261202 --stages frames,match --tasks TW-0507,TW-0508,TW-0509,TW-0514,TW-0515,TW-0518,TW-0533,TW-0553,TW-0555,TW-0561,TW-0562,TW-0563,TW-0564,TW-0566,TW-0567,TW-0569,TW-0572,TW-0573,TW-0579,TW-0585,TW-0587,TW-0588,TW-0593,TW-0594,TW-0595,TW-0596,TW-0597,TW-0599,TW-0600 --force --fresh --concurrency 2`
3. **最终回归验收与对比报告**：
   - 跑全量测试：`.venv-vision\Scripts\python.exe -m pytest tests/test_memory_guard.py tests/test_notes_parser.py tests/test_precision_max_and_provenance.py tests/test_runtime_profile.py tests/test_twitter_match_batch.py tests/test_twitter_segment_match.py tests/test_vlm_judge_pipeline.py` 及 `node --test tests/task-monitor.test.mjs tests/mike-workbench.test.mjs tests/twitter-workbench.test.mjs`。
   - 对比 `runs/twitter-match-current/results.json.bak-before-20261130-audit` 与最新 `results.json`，输出最终对比报告与准确率优化建议。
