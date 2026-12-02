# Twitter 审计接手追踪（2026-12-01）

> 依据：`docs/plans/handoff-20261130-twitter-audit.md`
> 约束：`cloud_writes: 0`；不写 `state/tasks/*.json` 与 `archive-approval.json`；保留 25 条 `user_locked` 金标。

## 1. 用户决策（2026-12-01 00:30）

- Wave1 结束后**先生成前后对比报告交用户审阅**，确认后才启动 Wave2；Wave3 同理。
- 本轮不修改生产代码；优化项先列 backlog，单独确认后实施。

## 2. 当前进度快照（2026-12-01 00:30 本地）

- Wave1 `audit-wave1-match-seg-20261130`（pid 34240）健康运行，锁 `runs/.twitter-workbench-run.lock` 未释放。
- `match` 已完成：275 条 = 93 `auto_accept` / 178 `needs_review` / 4 `blocked_no_frames`。
  - `TW-0605` 缺帧 → `needs_review`；`TW-0606` 缺帧 → `auto_accept`；`TW-0297` blocked → `needs_review`。
- `segments`：已完成 `TW-0038`(2)、`TW-0047`(3)、`TW-0049`(5)、`TW-0059`(28)、`TW-0101`(2)；当前 `TW-0111`。
  - `TW-0111` 被拆为 6 段；用户已确认为真实多段，无需处理（2026-12-01）。
  - 剩余：`TW-0141/0195/0203/0250/0310/0323/0478/0511/0568`，估计 1.5–3h。
- 4 条 `blocked_no_frames`（`TW-0495/0496/0497/0516`）为年龄核验/官方时长不可得型 `hold`，不绕过。

## 3. 接手清单（用户确认后执行）

1. Wave1 收尾：确认 pid 退出、锁释放、`run-state.json` 中 segments 为 complete。
2. 运行 `node scratch/audit-compare.mjs`，输出：
   - 总体 stage 计数、`auto_accept` 中用户标 `wrong` 的误通过数、`needs_review` 中用户标 `correct` 的漏检数；
   - Wave1 前后状态/候选变化明细。
3. 将报告写入 `docs/status/`（路径实施时定），交用户审阅。
4. 用户确认后再启动 Wave2：
   - 60 条已过滤（与 pilot/Wave1/ignore/25 条 `user_locked` 无交集）；
   - 建议优先 11 条"用户标 wrong 但当前 auto_accept"：`TW-0071/0093/0099/0105/0172/0226/0239/0262/0355/0412/0423`；
   - 分 2 批各 30 条，`--stages frames,match --force --fresh --concurrency 2`。
5. Wave3：87 条分 3 批，命令见 `scratch/wave3-commands.txt`。
6. 最终验收：
   - `pytest tests/test_memory_guard.py tests/test_notes_parser.py tests/test_precision_max_and_provenance.py tests/test_twitter_match_batch.py tests/test_twitter_segment_match.py`
   - `node --test tests/mike-workbench.test.mjs tests/twitter-workbench.test.mjs`
   - 前后指标对比与优化建议。

## 4. 优化 backlog（未实施）

| 优先级 | 问题 | 建议 | 影响面 |
|---|---|---|---|
| 高 | segments 仅在全部任务结束才写 `results.json`，中途崩溃丢失已完成任务状态 | 见 `task-monitor-workbench.md` §5.1（任务级检查点 + 进度文件） | 单文件小改，需回归 |
| 中 | segments 阶段 `run-state.progress` 始终 0 | 见 `task-monitor-workbench.md` §5.2 | 单文件小改 |
| 高（正确性） | **TW-0262 stage/decision 自相矛盾**：`stage=auto_accept` 但 `decision=needs_review`、`auto.auto_scene_match=false` | 修复 `results.json` 与 `batch-state.json` 的 stage 同步（见 §6）；Wave2 重跑该任务 | 需单测 + 回归 |
| 中（一致性） | `TW-0203/0323/0478` 在本轮 segments 中未产出新分段（或合并后不足 2 段），但仍保留 11-12 的旧 `compilation/segments` 状态 | 明确"判定为单场景"时清空旧 segments/compilation，或标记待复核；不要静默沿用旧结果 | 3 条任务，需用户决定保留还是清除 |
| 中（复核） | 11 条有用户 wrong 反馈、当前 auto 结果未验证；其中 2 条 keyless 反馈失效 | 重跑复核，不作为"已证实误判"统计 | 运行计划 |
| 低 | 每分段 ~4 分钟，VLM 单 worker + LoFTR/人脸重复计算 | 维持 Desktop 档位；吞吐调优等用户离开电脑时再评估（见 §7） | 需实测 |

## 5. 风险

- Wave1 segments 阶段运行已超 3 小时；若进程崩溃，按 backlog #1 的缺口会丢 `results.json` 更新（每任务 `segments-auto.json` 仍在）。
- Wave2/3 为长计算（约 22–25h，VLM 串行是瓶颈），必须按批汇报、随时可停。
- PikPak 流抽帧依赖登录态；若 `--force` 抽帧失败，会整批失败，需先小批验证。

## 6. TW-0262 状态矛盾根因（2026-12-01 定位）

**现象**：`stage=auto_accept`、`stage_text=自动通过`，但 `decision=needs_review`、`auto.auto_scene_match=false`、`auto.scene_id` 仍指向用户标 wrong 的 `trueanal:cc6ca…`，`best` 已换成 `trueanal:b1c6…`。275 条中仅此 1 条。

**时间线**：
- 2026-11-12 07:23：match 自动通过 `cc6ca…`（stage/decision 均为 auto_accept）。
- 2026-11-25 18:35：用户标 `cc6ca…` wrong；工作台 `applyWrongLabelToTask` 删除该候选、best 改为 `b1c6…`、`decision`/`auto` 改为复核/否决，并写 `results.json`。
- 2026-11-28 20:21：一次全量 match 运行后，`batch-state.json` 中出现 `stage=auto_accept` + `decision=needs_review` 的矛盾行；`results.json` 同步被写回 `stage=auto_accept`。
- 2026-11-29 备份、2026-11-30 Wave1 均沿用该状态。

**根因**：
1. 工作台标签写入只更新 `results.json`（`scripts/lib/mike-workbench.mjs` L3412–3421 → `applyWrongLabelToTask`），**不更新 `batch-state.json`**。
2. `scripts/twitter-match-batch.py` L2801–2810 对"未重算的终态任务"从 `batch-state.json` 读取 `stage`/`stage_text` 并**重新写回 `results.json`**，只保留 results 里的 `decision`/`auto`/`best`。
3. 于是标签造成的降级（stage=needs_review）在下一次全量 match 时被 batch-state 里的旧 `stage=auto_accept` 覆盖，形成矛盾状态。`updated_at` 停留在 11-12，因为该任务并未真正重算。

**修复建议（未实施）**：
1. 工作台 `/api/label`（wrong/correct/notes 改判）写 `results.json` 时同步更新 `batch-state.json` 对应行（stage/stage_text/decision/reason/updated_at）。
2. `twitter-match-batch.py` 回填旧态时以 `results.json` 的 `stage` 为准，`batch-state` 仅在 results 缺字段时兜底；或检测 `decision != stage` 且存在 `feedback_applied_at_utc` 时优先采用复核态。
3. 回归测试：两候选 fixture，标 wrong 自动候选后跑一次"无目标全量 match"，断言 `results.json` 与 `batch-state.json` 都保持 `stage=needs_review`。

## 7. 运行观测记录（按批次追加）

> 详细资源基线见 `docs/plans/task-monitor-workbench.md` §5.3。用户要求：日常使用电脑时保持 Desktop 档位，不提高线程/内存；吞吐调优只在用户离开电脑的窗口评估。

| 时间 | 阶段 | 资源观测 | VLM/任务耗时 | 备注 |
|---|---|---|---|---|
| 2026-12-01 00:30–01:00 | Wave1 segments | CPU 35.5%，GPU 28–41%，VRAM 7.2/8.2 GB，可用 RAM 4.2 GB | 9B 1v1 218–260s/次；边界 37s/次；35B 595s/次；约 4 min/段 | `segments.log`、`local-vlm-server.log`、`vlm_cache.sqlite` |
| 2026-12-01 02:07 | Wave1 segments（TW-0195） | 可用 RAM **3.9 GB（低内存）**；GPU 43%，VRAM 6.7 GB；VLM 服务 02:05 重启（新 PID 55088，WS 5.98 GB） | — | 系统低内存导致"等待进程退出"的后台监视被 Claude Code 主动停止（非故障）；日志 Monitor 仍有效，改为手动检查 |
| 2026-12-01 05:32 | Wave1 完成 | 运行 10h25m（match 2h + segments 8h27m）；VLM 累计 9B 判定 100 次×216s≈6.0h、边界 167 次×36s≈1.7h、35B 4 次×595s≈40min | 81 段/14 任务；14 auto / 67 review / 0 blocked | `run-state.json`、`summary.json`、`vlm_cache.sqlite` |

## 8. Wave1 最终结果（2026-12-01 05:32）

- **运行**：`audit-wave1-match-seg-20261130` exit 0，锁已释放；总耗时 10h25m（match 19:06–21:04，segments 21:04–05:32）。
- **总体计数**：before `auto 93 / review 174 / blocked_no_frames 7 / blocked_no_candidates 1` → after `auto 92 / review 179 / blocked_no_frames 4 / blocked_no_candidates 0`。
- **segments**：14 个合集任务、81 段，**14 auto_accept / 67 needs_review / 0 blocked / 0 error**；14 个任务的逐项结果见 `runs/audit-wave1-match-seg-20261130-segments/summary.json`。
- **自动通过较多的任务**：`TW-0059` 9/28、`TW-0511` 2/8、`TW-0047`/`TW-0101`/`TW-0568` 各 1 段；其余 9 个任务 0 auto。
- **复核量大**：`TW-0310` 13 段全 review、`TW-0059` 19 段 review、`TW-0511` 6 段 review；主要原因是用户 `partial/unsure/wrong` 反馈、服装/几何 guardrail、UNCERTAIN 判定。
- **修正后的准确率指标**：`auto_accept + label=wrong` 共 11 条，但 **0 条是"当前 best 与用户标 wrong 的 scene 相同"**；9 条已换候选、2 条 keyless 反馈失效；`TW-0262` 仍是唯一 stage/decision 矛盾。
- **遗留一致性问题**：`TW-0203/0323/0478` 本轮未产出新分段，但仍保留 11-12 的旧 compilation/segments（已记入 §4 backlog）。
- **4 条缺帧阻断**（`TW-0495/0496/0497/0516`）状态不变，仍为年龄核验/官方时长不可得型 `hold`。
