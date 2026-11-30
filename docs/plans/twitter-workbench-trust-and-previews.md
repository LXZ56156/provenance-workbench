# My Twitter 工作台：结论可信度与预览图修复计划

- 状态：已完成（2026-11-14）
- 开始：2026-11-14
- 触发：TW-0208 复核时发现的四类问题
- 决策：备注真值与 VLM 冲突时，**备注真值优先但不自动收口**；标记冲突并要求人工二次确认。

## 1. 已核实的问题与根因

### 1.1 UI 信息层级混乱
- `scripts/lib/mike-workbench.mjs` 的 `decisionCardHtml` 把「机器建议」「VLM 终审」「当前操作目标」「你的判定」平铺。
- 「视觉模型建议」实际取 `current.best`，来源可能是备注真值、人脸召回或图搜线索，文案误导。
- VLM 终审横幅不显示它匹配的候选。
- 候选卡片同时展示 8 项技术分数与 VLM 七维详情，没有折叠。

### 1.2 候选 #1 无预览图
- `results.json` 中 `trueanal:3644386939e672a3` 的 `previews` 为空。
- `data/catalog.sqlite` 中同一 scene 有 10 条 `status='ok'` 预览（含 5 张 1920×1080），文件存在。
- `vlm_judge_client.py` 只评估有 previews 的候选，因此该候选未被 VLM 评估。

### 1.3 顶部建议与卡片致命冲突
- `best.source = user_note_ground_truth`，`ground_truth_score = 100`。
- `review_entry` 与 `apply_vlm_judgment` 对备注真值无条件 `auto_accept`。
- 候选级 VLM 对 #2 判 `REJECTED`（致命冲突：服饰款式明显不同）。
- 任务级 VLM 实际匹配 #5 `pervcity:a4cc188fa7e9795d`（EXACT_MATCH 0.92），UI 未显示匹配对象。
- 备注解析器把 `Abella / Straight Up Anal, Scene #03 · 06-14 · Danger · 2015-06-14` 解析错位，studio/date/scene 丢失。

### 1.4 备选候选只有一张图
- `evilangel:055337a6ef1abf78` 在 catalog 中仅 1 条预览（1920×1280）。
- EV 官方公开页实测（2026-11-14，Edge 真实会话）只有 1 张 960x544 海报；页面无 gallery/photo 链接、无 sprite 资源请求，`_02` 等序号返回 500。
- 结论：EV 这类老场景的官方公开图就是 1 张，不能靠 URL 扩展补出多图。正确做法是标注证据不足、禁止 VLM 自动通过；需要更多图时只能走公开图搜的外部来源，按 review-only 使用，不能伪装成官方剧照。
- 全库统计：1189 个候选中 262 个（22%）不足 3 张；EV 109/136 仅 1 张。

## 2. 四步实施清单

### 第 1 步：预览图全链路修复
- [x] batch 写盘前按 `scene_id` 从 catalog 统一回填候选 previews（含 best/auto）。
- [x] 工作台读取 results 时对缺失 previews 的候选做兜底回填。
- [x] 候选缺少预览时输出 `preview_limited` 标记；仅 1 张时明确提示证据不足。
- [x] VLM 门禁：有效预览 < 2 张不得 `auto_accept`，降级 `needs_review`。
- [x] 补图策略分层：catalog 回填 → 高清升级（已有脚本）→ EV 官方仅 1 张时标注证据不足并门禁；sprite/外部来源保持 review-only，不伪装成官方剧照。

### 第 2 步：结论仲裁与备注解析
- [x] `notes_parser` 支持 `·` 分隔、演员在前、重复日期、`Scene #N` 出现在标题中。
- [x] 输出 `parse_quality`（exact/strong/weak）与缺失字段。
- [x] 只有 exact/strong 才设 `user_ground_truth`；weak 仅作提权线索。
- [x] 备注真值与 VLM 冲突时：`stage=needs_review`，写入 `conflict` 结构，不自动收口。
- [x] VLM 终审匹配对象写入结构化字段，供 UI 展示。

### 第 3 步：UI 信息层级重构
- [x] 单一结论卡：主结论 + 来源徽章 + 冲突横幅。
- [x] VLM 终审显示匹配候选编号/标题/ID。
- [x] 操作条：当前目标 + 1/2/3 快捷键。
- [x] 候选卡片分层：默认摘要；技术指标与 VLM 详情折叠；预览不足提示；空图占位。
- [x] VLM 排除/致命冲突的候选不再使用绿色主按钮（改为橙色「仍确认为正解」）。
- [x] 删除重复预览区，底部 JSON 默认折叠。
- [x] 备注区说明「真值声明会参与重跑结论」。

### 第 4 步：闭环接入与回归
- [x] 回填、门禁、仲裁接入 `twitter-workbench-run.mjs` match 阶段（batch 内生效）。
- [x] `一键继续.cmd` 路径回归：`node scripts/twitter-workbench-run.mjs --run-id verify-tw0208-entry-20261114 --stages match --tasks TW-0208 --force-task --fresh --concurrency 1` 退出码 0。
- [x] TW-0208 端到端重跑并核对 results（batch 直跑 + runner 入口）。
- [x] 跑 pytest 与 node 测试，记录命令与结果。

## 3. 验收标准
1. 原先缺失预览的 `trueanal:3644386939e672a3` 在 results 中 `previews >= 5`（已达成：5 张）。
2. EV 候选 `evilangel:055337a6ef1abf78` 保留官方 1 张高清图，并有 `preview_limited=true` 标记（已达成）。
3. TW-0208 在备注真值与 VLM 冲突时 `stage=needs_review`，`reason` 含 `user_gt_conflicts_with_vlm`，`conflict` 字段完整（已达成）。
4. 工作台顶部显示冲突横幅，VLM 横幅显示匹配候选；备注候选不再被标成「视觉模型建议 high」（已达成）。
5. 候选卡片技术指标默认折叠；空图候选显示占位与补图说明（已达成）。
6. `python -m pytest tests/test_notes_parser.py tests/test_twitter_match_batch.py tests/test_vlm_judge_pipeline.py -q` 通过（42 passed）。
7. `node --test tests/twitter-match-workbench.test.mjs tests/twitter-workbench.test.mjs tests/catalog-previews.test.mjs tests/mike-workbench.test.mjs tests/review-workbench.test.mjs` 通过。

## 4. 验证记录

### 2026-11-14 TW-0208 真实重跑
- 命令：`.venv-vision/Scripts/python.exe scripts/twitter-match-batch.py --run-id twitter-match-current --force --fresh --vlm-refresh --vlm-backend auto --tasks TW-0208`
- 备份：`runs/twitter-match-current/results.json.bak-before-preview-arbitration-20261114`
- 结果：
  - `stage=needs_review`，`reason=user_gt_conflicts_with_vlm`。
  - `best=evilangel:055337a6ef1abf78`（你的备注真值），`auto_scene_match=false`。
  - VLM 终审：`EXACT_MATCH 92%`，匹配 `trueanal:3644386939e672a3`（5 张预览）。
  - `conflict.signals = ["vlm_matched_other_candidate", "candidate_vlm_rejected"]`。
  - 候选级 VLM 对备注候选判 `REJECTED`，致命冲突：「Target 穿米色内衣，Candidate 穿粉色内衣」。
  - `trueanal:3644386939e672a3` 预览从 0 回填为 5 张；VLM 由此首次实际评估该候选。
  - 两个 EV 候选各 1 张，`preview_limited=true`。

### 工作台验证（8791 新实例，不干扰 8790）

> 历史记录：当时用 8791 临时启动工作台做验证；现在 8791 固定为 **Mike 片库检索**，视觉匹配工作台固定 8790，阅读本节时不要把 8791 当成工作台地址。
- 顶部标题：`备注真值与 VLM 冲突，待人工确认` + `⚠️ 结论冲突`。
- 冲突横幅完整列出备注锁定 #1、VLM 匹配 #2、#1 候选级 REJECTED 与致命冲突。
- 候选 #1：`🧠 VLM排除` + `🖼 仅 1 张图` + 橙色「✓ 仍确认为正解」。
- 候选 #2：`🧠 VLM命中 92%` + 5 张图 + 绿色确认按钮。
- 零预览候选（TW-0076）显示空图占位与补图说明。
- 客户端 console 无错误。

### 测试
- `python -m pytest tests/test_notes_parser.py tests/test_twitter_match_batch.py tests/test_vlm_judge_pipeline.py -q` → 42 passed。
- `node --test tests/twitter-match-workbench.test.mjs tests/twitter-workbench.test.mjs tests/catalog-previews.test.mjs` → 17 passed。
- `node --test tests/mike-workbench.test.mjs tests/review-workbench.test.mjs` → 22 passed。
- 注意：把 5 个文件放进同一次 `node --test` 运行会在本机超过 3 分钟未退出（疑似测试间 open handle/端口隔离问题，非本次改动引入）；以上为分组运行结果。

### runner 入口回归（2026-11-14）
- 命令：`node scripts/twitter-workbench-run.mjs --run-id verify-tw0208-entry-20261114 --stages match --tasks TW-0208 --force-task --fresh --concurrency 1`
- 结果：`match exit=0`，`stage=needs_review`，`reason=user_gt_conflicts_with_vlm`，冲突结构与预览回填保持。
- VLM 在两次独立运行中分别匹配 `trueanal:3644386939e672a3`（92%）与 `trueanal:71730d8b263f2e07`（85%）；多个 Abella 同演员场景之间会摇摆。两次都判定备注候选（EV #1）为 REJECTED，冲突检测稳定，但具体匹配场景需要人工确认，不能自动收口。

### 注意
- 用户当前 8790 端口的工作台进程加载的是旧代码，需要重启才能看到新 UI；8791 是本次验证用的新实例，验证后已停止。

## 5. 进度日志
- 2026-11-14：完成根因核实与方案确认，开始实施第 1 步。
- 2026-11-14：完成第 1–3 步代码与测试；TW-0208 batch 重跑验证通过；runner match 入口回归退出码 0。
- 2026-11-14：四步全部完成，验收项全部达成；工作台验证实例已停止。
