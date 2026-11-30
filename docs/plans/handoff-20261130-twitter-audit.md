# My Twitter 工作台全面核查与 Precision-Max 重跑交接文档（2026-11-30）

> 适用接手对象：下一位 Agent  
> 约束：`cloud_writes: 0`（严禁写云盘、严禁修改 `state/tasks/*.json` 或 `archive-approval.json`）；保留 25 条 `user_locked` 金标；新功能必须接入生产入口。

---

## 1. 当前后台仍在运行中的任务（请勿中断）

- **运行中 Run**：`runs/audit-wave1-match-seg-20261130/`（`pid 34240` 启动，锁文件 `runs/.twitter-workbench-run.lock`）
- **命令**：
  `node scripts/twitter-workbench-run.mjs --run-id audit-wave1-match-seg-20261130 --stages match,segments --tasks TW-0605,TW-0606,TW-0111,TW-0154,TW-0164,TW-0166,TW-0197,TW-0297,TW-0038,TW-0047,TW-0049,TW-0059,TW-0101,TW-0141,TW-0195,TW-0203,TW-0250,TW-0310,TW-0323,TW-0478,TW-0511,TW-0568 --fresh --concurrency 2`
- **进度快照（23:06）**：
  - `match` 阶段（8 条非合集，含刚用新登录态补满 14 帧的 `TW-0605`、`TW-0606`）已 **100% 完成**（`TW-0111, TW-0154, TW-0166, TW-0197, TW-0606` 已 `auto_accept`）。
  - `segments` 阶段正跑在 14 条合集中的 **`TW-0059 seg 7/29`**（已完成 `TW-0038` 2 段、`TW-0047` 4 段、`TW-0049` 5 段；后续还有 `TW-0101` 到 `TW-0568` 共 10 条合集）。
  - `runs/twitter-match-current/results.json` 会在 `twitter-segment-match.py` 全部跑完时统一写回。
- **备份文件**：`runs/twitter-match-current/results.json.bak-before-20261130-audit`、`runs/twitter-match-current/batch-state.json.bak-before-20261130-audit`。

---

## 2. 本轮已完成的代码修复与文档

1. **合集分段与召回修复**（[scripts/twitter-segment-match.py](file:///d:/projects/PikPak/scripts/twitter-segment-match.py)）：
   - `should_split` 改用 `face_vectors(..., prefer_female=True)`，新增 `max_face_sim < 0.32` 女优换人切分与 `sensitive` 模式；
   - `load_segment_feedback` / `parse_user_notes` 提前至分帧前（含 `"分段不彻底"`，帧上限提至 48）；修复 `seg1_frames`/`seg2_frames` 存 dict bug；
   - `score_segment` 缺候选时新增视觉+人脸索引兜底；加入 WDDM `time.sleep(0.03)`。
2. **批处理匹配提速、真值与防误杀修复**（[scripts/twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py)、[scripts/lib/notes_parser.py](file:///d:/projects/PikPak/scripts/lib/notes_parser.py)）：
   - `notes_parser.py` 新增 `_norm_title_cmp`（弯/直引号归一化）与 `exact_title` 锁定（已实测解决 `TW-0063` 命中 `dirtyauditions:41aec2a7368f005d`）；
   - `score_rows` 新增 `_select_diverse_fp_pairs`（从全部 14–24 帧选多样最优帧对做 LoFTR，不再盲跑 `frames[:4]`），限制仅高分 `face_index_recall >= 0.50` 进高优队列，`refine_limit=24`；新增 `strong_face_geom_override` 防止单图服装冲突误杀；
   - `apply_vlm_judgment` 增加 `low_cv_score` / `local_wm_mismatch` 门槛保护。
3. **补帧与调度器修复**（[scripts/extract-frames-from-tasks.mjs](file:///d:/projects/PikPak/scripts/extract-frames-from-tasks.mjs)、[scripts/twitter-workbench-run.mjs](file:///d:/projects/PikPak/scripts/twitter-workbench-run.mjs)、[scripts/lib/scene_decoupler.py](file:///d:/projects/PikPak/scripts/lib/scene_decoupler.py)）：
   - 合集/“分段不彻底”在 Precision-Max 下提取 24→20 帧；`_MASK_CACHE` 扩至 96；
   - 当同时运行 `match` 与 `segments` 时，已知合集任务自动跳过无效全片 `match`。
4. **工作台 UI 修复**（[scripts/lib/mike-workbench.mjs](file:///d:/projects/PikPak/scripts/lib/mike-workbench.mjs)）：
   - 重跑前自动保存脏备注、`searchText` 覆盖备注/片商、`W` 快捷键支持合集分段、`#stageFilter` 支持合集/有备注/标错存疑筛选。
5. **桌面友好资源微调 + 监视器规划**：
   - [scripts/lib/memory_guard.py](file:///d:/projects/PikPak/scripts/lib/memory_guard.py) 默认 `PIKPAK_CUDA_MEM_FRACTION=0.68`，[scripts/lib/local_vlm_server.py](file:///d:/projects/PikPak/scripts/lib/local_vlm_server.py) 默认 9B `LOCAL_VLM_DENSE_NGL=20`、`LOCAL_VLM_THREADS=3`，Python 默认 `max_threads=3`。
   - 后续监视工作台设计方案已写入：[docs/plans/task-monitor-workbench.md](file:///d:/projects/PikPak/docs/plans/task-monitor-workbench.md)（待后续单独立项开发）。
6. **试点结果（已完成）**：`audit-pilot-20261130-v2` 与 `audit-verify-tw0063-20261130-v2` 已完成：`TW-0070` 拆为 11 段、`TW-0081` 拆为 20 段、`TW-0452` 拆为 3 段、`TW-0604` 补帧后 `auto_accept`、`TW-0063` 置顶备注真值 `dirtyauditions:41aec2a7368f005d`。

---

## 3. 接手后待办清单（按顺序执行）

1. **等待 `audit-wave1-match-seg-20261130` 跑完并释放锁**（查看 `runs/audit-wave1-match-seg-20261130/run-state.json` 与 `segments.log`）：
   - 跑完后检查 `TW-0164`、`TW-0297`（如仍无结果可走 `image_search,leads`），以及检查仍阻断的 4 条缺帧任务：`TW-0495`（`PNG_DIMENSION_OR_STRUCTURE_MISMATCH`）、`TW-0496`、`TW-0497`、`TW-0516`（需排查分辨率/时长校验策略）。
2. **执行 Wave 2（准确率疑难 / 标错 / 部分 / 存疑 / 有备注 / 误自动通过 / 少帧任务）**：
   - 剔除已在 Pilot 和 Wave 1 跑过的任务（`TW-0063,TW-0070,TW-0081,TW-0452,TW-0604` 及 Wave 1 的 22 条）、忽略清单（8 条：`TW-0012,0030,0040,0069,0319,0417,0443,0446`）以及已人工锁定（`TW-0208` 等 `user_locked`）后，分批（建议每批 25–30 条）执行：
     `node scripts/twitter-workbench-run.mjs --run-id audit-wave2-b1-20261130 --stages frames,match --tasks <IDs> --force --fresh --concurrency 2`
   - 重点覆盖列表（共 75 条候选集需先过滤掉已跑/锁定）：
     `TW-0011,TW-0013,TW-0035,TW-0046,TW-0065,TW-0066,TW-0071,TW-0079,TW-0093,TW-0099,TW-0105,TW-0142,TW-0147,TW-0153,TW-0162,TW-0172,TW-0173,TW-0180,TW-0182,TW-0185,TW-0209,TW-0222,TW-0226,TW-0238,TW-0239,TW-0242,TW-0245,TW-0262,TW-0292,TW-0293,TW-0303,TW-0311,TW-0318,TW-0320,TW-0325,TW-0326,TW-0332,TW-0355,TW-0396,TW-0406,TW-0412,TW-0415,TW-0416,TW-0420,TW-0421,TW-0423,TW-0424,TW-0438,TW-0444,TW-0449,TW-0486,TW-0493,TW-0498,TW-0517,TW-0527,TW-0556,TW-0584,TW-0586,TW-0592,TW-0601`
3. **执行 Wave 3（旧方式 `2026-11-11~13` 跑完但未命中 `needs_review` 任务，共 87 条）**：
   - 分 2–3 批运行 `--stages frames,match --force --fresh --concurrency 2`，优先跑 `VLM判定候选均不匹配`：
     `TW-0155,TW-0170,TW-0183,TW-0213,TW-0228,TW-0230,TW-0247,TW-0253,TW-0260,TW-0267,TW-0278,TW-0286,TW-0305,TW-0309,TW-0328,TW-0329,TW-0333,TW-0334,TW-0353,TW-0354,TW-0357,TW-0362,TW-0368,TW-0372,TW-0377,TW-0382,TW-0383,TW-0386,TW-0387,TW-0394,TW-0395,TW-0398,TW-0399,TW-0405,TW-0408,TW-0409,TW-0410,TW-0429,TW-0435,TW-0441,TW-0455,TW-0456,TW-0457,TW-0461,TW-0467,TW-0468,TW-0471,TW-0474,TW-0477,TW-0480,TW-0482,TW-0485,TW-0489,TW-0491,TW-0492,TW-0499,TW-0502,TW-0505,TW-0507,TW-0508,TW-0509,TW-0514,TW-0515,TW-0518,TW-0533,TW-0553,TW-0555,TW-0561,TW-0562,TW-0563,TW-0564,TW-0566,TW-0567,TW-0569,TW-0572,TW-0573,TW-0579,TW-0585,TW-0587,TW-0588,TW-0593,TW-0594,TW-0595,TW-0596,TW-0597,TW-0599,TW-0600`
4. **全量验收与最终汇报**：
   - 跑全量回归测试：`.venv-vision\Scripts\python.exe -m pytest tests/test_memory_guard.py tests/test_notes_parser.py tests/test_precision_max_and_provenance.py tests/test_twitter_match_batch.py tests/test_twitter_segment_match.py` 与 `node --test tests/mike-workbench.test.mjs tests/twitter-workbench.test.mjs`。
   - 对比 `results.json.bak-before-20261130-audit` 与最新 `results.json`，输出前后指标变化、功能/UX 优化清单及准确率提升建议。
