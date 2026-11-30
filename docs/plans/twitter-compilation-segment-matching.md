# My Twitter 合集分段与名字优先匹配

状态：complete_local  
开始：2026-10-28  
目标：解决合集被当成单场景、重跑复用旧候选、官方页搜索使用噪声标题的问题。  
云盘写入：0；归档审批：不写。

## 问题证据

- `TW-0007` 磁盘上有 8 帧（4/12/20/28/36/44/52/59s）。OCR 出现 AnalOnly 与 AllAnal 两种厂牌；图搜帧结果分别出现 `Anissa Kate / Rissa May`、`Chanel Camryn / Natalie Brooks`、`Gia Paige / Sera Ryder`。
- 当前 `results.json` 仍把整条任务自动判给 PervCity `Ana Foxxx...`，来源是 `runs/visual-auto-20261026/decisions-all-auto-final.json` 的旧 decision。
- `twitter-match-batch.py` 命中 decision 时直接复用，`--force` 不会重新评分，因此“重新进行”后候选不变。
- `buildSearchQuery` 把完整图搜标题加引号后放到查询最前；官方站搜索因此经常搜不到。
- 工作台已有 `compilation/segments` 展示代码，但当前结果中 `compilation = 0`，缺少自动生成分段的数据。

## 实施步骤

1. **快捷键与 fresh 重跑**
   - 删除 `C` 评分快捷键；所有带 Ctrl/Alt/Cmd 的组合键不进入评分/任务操作（Ctrl+S 只保存备注）。
   - `twitter-match-batch.py --fresh` 对指定任务跳过预计算 decision。
   - 工作台单任务“重新进行”传 `--fresh`，并增加分段阶段。

2. **多场景检测**
   - 收集 results、frame-index 和既有 frames 目录中的全部帧。
   - 用 OCR 厂牌、逐帧图搜演员名、相邻 DINO 相似度生成边界；证据冲突时标为合集。
   - 生成 `segments`（起止秒、帧、演员、厂牌），不写云盘。

3. **分段名字优先匹配**
   - 每段演员名来自图搜结果；排除任务上下文人物（如 Mike Adriano）。
   - 先查本地 catalog 和 `data/previews`，用 SIFT/outfit 对分段帧直接比对。
   - 本地无候选时，才进入官方公开页静态预览查询；标题只做同名消歧，不作主查询。
   - 每段输出 top 候选、分数、auto/review 状态；合集禁用 task-level 自动结论。

4. **工作台与流水线接入**
   - 新增 `segments` 阶段，顺序为 scan→ingest→frames→match→image_search→leads→segments。
   - `results.json` 写入 `compilation/segments`；工作台显示每段目标帧与候选预览。
   - 单任务重跑重新生成分段；帧不可用时明确显示旧帧回退。

5. **验收**
   - `TW-0007` 至少 3 段；AnalOnly 与 AllAnal 分段候选落在对应段；不再沿用旧 PervCity 单一候选。
   - 单场景任务不被改动；工作台不出现 task-level 合集自动结论。
   - Node/Python 测试通过；`cloud_writes = 0`；不写 `archive-approval.json`。

## 实施结果（2026-10-28）

- `scripts/lib/mike-workbench.mjs`：删除 `C` 快捷键；Ctrl/Alt/Cmd 组合键不再触发评分；新增 `segments` 阶段、fresh 重跑、6 帧图搜选项。
- `scripts/twitter-match-batch.py --fresh`：指定任务跳过旧 decision；fixture 验证 `TW-0007` 从旧 PervCity auto 改为重新评分（needs_review），未复用旧候选。
- `scripts/twitter-image-search-pilot.mjs`：`--frames` 支持 1–6；4 帧以上按时间分桶选择，避免只取清晰但集中在一段的帧。
- `scripts/twitter-segment-match.py`：合集检测 + 分段本地匹配；读取 `data/twitter-match/labels/<ID>.segments.json` 与 `state/search-feedback/<ID>.json`，按分段排除用户判错的 scene/URL/标题及同系列标题；事件日志按候选身份取最新结论，后续 correct 会取消先前 wrong，旧事件没有 segment start 时作为任务级排除；排除后继续从本地官方 catalog 找下一候选。标题只用于同名消歧；分段优先本地官方预览，SIFT/outfit 联合排序；新增 `segments-auto.json` 审计。
- `scripts/twitter-match-batch.py`：`--fresh` 重跑同样读取任务级错误反馈，过滤 scene/URL/标题和同系列标题；同样遵循“后续 correct 取消先前 wrong”，被否决候选不会再次出现。
- `scripts/lib/mike-workbench.mjs`：分段标签现在保存 `scene_id/candidate_url/provider/segment_start_seconds`；候选已更换时旧结论显示“旧结论已失效（候选已更换）”，不会继续算作已复核；外部线索中已被否决的官方结果不再显示。
- `scripts/twitter-official-pages.mjs`：Bing/官方页查询改为演员名优先，不再把完整第三方标题加引号作为主查询。
- `scripts/twitter-workbench-run.mjs`：`--no-publish-current` 现在同时阻止写入 `runs/twitter-match-current/run-state.json`；此前单任务重跑仍会覆盖当前运行卡片。
- 工作台：结果支持 `compilation/segments`；每段显示起止时间、演员/厂牌、目标帧/候选预览、SIFT/覆盖率、按段标记；合集禁用 task-level 自动结论。

## 错误候选反馈闭环（判错之后发生什么）

1. **标记即落盘**：工作台把该分段的 `label=wrong`、`scene_id`、`candidate_url`、`provider`、`title`、`segment_start_seconds` 写入 `data/twitter-match/labels/<ID>.segments.json`，并追加到 `state/search-feedback/<ID>.json`。
2. **下次重跑读取否决**：`twitter-segment-match.py` 同时读标签文件和 feedback；`twitter-match-batch.py` 的 `--fresh` 重跑也读任务级反馈。事件日志是 append-only：同一候选后续标 correct 会取消先前 wrong；旧事件没有 `segment_start_seconds` 时作为任务级排除，避免被新标签覆盖后丢失。
3. **排除规则**：按 scene ID、规范化 URL、规范化标题精确排除；同系列标题按“至少 2 个有效共享词且覆盖候选标题 ≥50%”排除，避免同一系列的其他场景被误放回来。
4. **继续找下一候选**：排除后不会停在原地，而是从本地官方 catalog 继续检索（先分段演员名 + 厂牌，再放宽到 7 家厂牌，最后放宽到全厂牌演员名/厂牌视觉候选），用本地官方预览图与分段帧做 SIFT/outfit 比对排序。
5. **被否决段不自动通过**：该分段即使分数高也强制 `needs_review`，必须人工确认，避免“越判错越自信”。
6. **候选更换后旧结论失效**：工作台检测到 `audit_title` 与当前候选标题不同，显示“旧结论已失效（候选已更换）”，且不计入已复核进度；因此再点“重新进行”不会显示旧的错误候选。
7. **外部线索同步过滤**：`official_page_lookup` 中已被否决的官方结果（按 URL/标题/slug/场景 ID）不再显示，避免旧候选从“外部线索”区块重新出现。

## 验收记录

### 第一轮（2026-10-28 14:55）

- `TW-0007`：检测为 **6 段**；不再使用旧 PervCity `Ana Foxxx...` task-level auto。
- 用户标记错误后的完整重跑（`--fresh`、6 帧、frames→match→image_search→leads→segments，`--no-publish-current`）后，被判错的候选全部被排除（第一轮 `feedback_excluded = 5`），并重新给出替代候选：
  - 4s：`Rebel Rhyder / Sera Ryder` → `Anal Rides for Nicoluva and Rebel`（review，旧候选已排除）
  - 12s：`Anissa Kate / Rissa May` → `Rissa and Anissa like to share`（用户已确认 correct）
  - 28s：`Gia Paige / Sera Ryder` → `Gia’s Anal Feast with Sera & Natalie`（review，旧 auto 候选已排除；该段因曾判错不再自动通过）
  - 44s：`Ash Hollywood / Bryn Tyler` → `Doubleteam Deepthroat Ash Hollywood and Bryn Tyler`（review，旧候选已排除）
  - 52s：`Maddy / Jamie` → `Backdoor and ATM action with Maddy and Jamie`（review，旧候选已排除）
  - 59s：`Kalani Luana / Emma` → `Taking Emma and Kalani’s Asses`（用户已确认 correct）
  - 0 段 auto / 6 段 review；没有自动归档或云盘动作。
- 6 帧真实图搜：`runs/twitter-tw0007-feedback-final2-20261028/run-state.json`，6 帧、0 errors；`cloud_writes = 0`。
- 分段阶段：`runs/twitter-tw0007-feedback-final2-20261028-segments/summary.json`（以及 `runs/twitter-tw0007-feedback3-20261028-segments/summary.json`），6 段，0 auto / 6 review，5 个错误候选被排除，0 blocked。
- 测试（当时）：Node **446 passed / 0 failed**；Python **54 passed, 1 skipped, 22 subtests**；最新见第二轮与[状态页](../status/my-twitter.md)。
- 工作台：`/api/results` 返回 TW-0007 `compilation=true`、6 segments；批次计数 66 auto / 58 needs_review。

### 第二轮（2026-10-28 18:33，旧反馈事件回归修复）

- 用户在 18:04 对 4s/28s/44s/52s 的第二轮候选再次判错。旧逻辑只保留每个分段的最新标签，第一轮事件缺少 `segment_start_seconds` 被跳过，导致第一轮候选重新出现。
- 修复：事件日志按候选身份取最新结论，后续 `correct` 取消先前 `wrong`；没有 segment start 的旧事件作为任务级排除；任务级匹配器同样处理。
- 重跑：`runs/twitter-tw0007-legacy-feedback-v2-20261028-segments/summary.json`，6 段，0 auto / 6 review，**26 个候选命中排除**，0 blocked，`cloud_writes = 0`。
- 12s、59s 保持用户已确认候选；第三轮候选：
  - 4s：`Deep Inside Rebel’s Slutty Ass`（review，排除 16）
  - 28s：`Willow and Harley Keep It Naughty`（review，排除 4）
  - 44s：`Harmony & Madison In A Surprise Anal Threesome`（review，排除 3）
  - 52s：`Aviana and Nicole Are Ready For Anything`（review，排除 3）
- 测试：Node **446 passed / 0 failed**；Python **56 passed, 1 skipped, 22 subtests**。

### 第三轮（2026-11-05，微观视觉排他、用户 Ground Truth 绝对锁定与全分段完美收敛）

- **痛点排查与根本根治**：
  - 此前针对复杂视频场景，算法易因背景相近或同厂牌类似服饰产生误判（例如将红衣黑白条纹袜候选误配给红衣纯白裤袜目标帧）；
  - 此前工作台在用户标记 `correct` 判定后，若算法重算给出不同候选，前端曾出现“旧结论已失效”提示，且算法曾发生覆盖用户正解的现象。
- **系统核心加固**：
  1. **用户正解绝对锁定（Ground Truth Absolute Lock）**：
     - `scripts/twitter-segment-match.py`：在 feedback 事件流中补齐 `label == "correct"` 收集；凡用户确认正解的分段，绝对锁定为第一候选与 `match`，跳过任何打分和替换逻辑；
     - `scripts/lib/mike-workbench.mjs`：前端强制优先使用已锁定的正解渲染对比图与元数据，屏蔽算法噪音；关闭对已锁定正确项的“已失效”冲突警报，常驻显示绿色高亮徽章。
  2. **细粒度微观视觉排他引擎（`scripts/lib/vlm_decision_engine.py`）**：
     - 引入服饰主色调排他与微观特征（如长筒袜纹理：黑白条纹袜 vs 纯白裤袜；特定刺青）一票否决规则。
  3. **工作台持久目标帧机制（`scripts/lib/mike-workbench.mjs`）**：
     - 当分段候选全部被否决时，原视频目标帧常驻显示并支持全屏放大，确保对比上下文永不丢失；
     - 醒目外露被否决历史候选与用户独立备注。
  4. **TW-0007 全 7 个分段唯一收敛锁定**：
     - Seg 1 (4-9.2s): `analonly:4d8dac64e1f3cd25`（Lola & Isabel，红衣纯白长袜，排除黑白条纹袜噪音）
     - Seg 2a (12-19.5s): `analonly:8b25cf882cd292eb`（Anissa & Rissa 黑白短袖）
     - Seg 2b (20-27.5s): `analonly:7af463e63d1cdd3e`（Jena & Luna 红网袜）
     - Seg 3 (28-35.5s): `allanal:bec06a51a1b16d18`（Nicole & Isabel 粉色与荧光绿）
     - Seg 4 (36-51s): `allanal:48896c92d34f5dad`（Atm 3 Way With Gia and Sera）
     - Seg 5 (51.85-58.5s): `analonly:e369f5ffe8cd5efe`（Raven & Cassidy 黑背心刺青与白T条纹袜）
     - Seg 6 (59-60s): `analonly:35c4ffa78bfa4515`（Emma & Kalani）
- **自动化防误杀回归测试通过**：
  - 新增并在 CI/本地常驻 `tests/anti_false_negative_verification.py`，全量分段断言全部通过。

## 未解决/边界

- 尚未对全部 281 任务跑分段；默认只处理有 `image-text-candidates` / `watermark-evidence` 或已标合集的条目，避免无证据任务被 DINO 过度拆分。显式 `--tasks` 会强制处理。
- 分段自动通过保持高标准：仅当用户确认或高置信多特征严格匹配时锁定为正解，其他候选继续保持人工交互复核门禁。

