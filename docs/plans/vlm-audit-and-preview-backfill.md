# VLM 审核强化与候选预览图补全

- 状态：已完成（2026-11-14）
- 开始：2026-11-14
- 触发：TW-0208 中 VLM 匹配的候选服饰/场景明显不符；大量 EV/PervCity 候选只有 1 张图。

## 1. 已核实的问题

### 1.1 VLM 审核不够仔细
- `build_pairwise_evidence_package` 默认只送 **2 张目标帧 + 2 张候选图**；候选有 5 张时其余 3 张没看。
- 提示词允许「同色系」「相似」「基本一致」这类模糊结论，没有强制逐图、逐项写服饰事实。
- TW-0208 实测：目标帧是室内（白沙发/瓷砖/彩色墙）、米色蕾丝内衣；候选 #3 `trueanal:71730d8b263f2e07` 是户外花园/不同沙发、白色系内衣。VLM 仍判 `EXACT_MATCH 85%`，理由是「同色系蕾丝内衣，大耳环一致」，没有把场景/服饰差异列入致命矛盾。
- `apply_cv_vlm_guardrails` 只依赖 `fatal_contradictions` 和宽松的 CV 门禁；没有 `outfit_match`/`background_match` 硬否决。

### 1.2 预览图缺口
- `data/catalog.sqlite` 统计：
  - evilangel 2619 场景，2090 只有 1 张（80%）；
  - pervcity 1591 场景，1324 只有 1 张（83%）；
  - swallowed 515 场景，465 个不足 3 张（多数 2 张）；
  - trueanal/nympho/allanal/analonly 基本齐全；
  - 全库 5902 场景。
- PervCity 官方公开页实测有 **1 张 poster + 9 张 gallery**（`contentthumbs/...-3x.jpg`），完全可补。
- EV 官方公开页实测只有 1 张海报，无 gallery/sprite；只能标注证据不足。

## 2. 实施清单

### 第 1 步：VLM 审核强化
- [x] 证据包：目标帧 2→3 张，候选剧照 2→4 张（`evidence_collage.py`）。
- [x] 提示词 v3：逐张审查、服饰具体到主色/款式/材质/配饰、禁止「同色系」模糊通过、场景实质变化必须列为致命矛盾。
- [x] 新输出字段：`outfit_match`、`outfit_details`、`background_match`、`per_image_findings`。
- [x] 规则硬门禁：`outfit_match=false`、`background_match=false`、服饰文本明确矛盾、`garment_outfit_sim<0.45` 且人脸不强 → 不得 `auto_accept`。
- [x] `PROMPT_VERSION` 升级，旧缓存失效。
- [x] 服饰专项二次审核：初判 `EXACT_MATCH` 的候选追加一次只审服饰的调用，逐张输出主色/款式/材质/配饰；任一项不一致→`garment_detail_mismatch` 降级。
- [x] 上下文修复：`local_vlm_server.py` 默认 `ctx_size` 4096→8192，避免新证据包 4821 tokens 超限。

### 第 2 步：预览图补全
- [x] 新增 `scripts/backfill-scene-previews.mjs`：读取公开页、提取最大尺寸剧照、下载并写入 catalog。
- [x] PervCity 单场景实测：1 张 → 10 张。
- [x] 批量补 results 中 PervCity/Swallowed/TrueAnal 的 <3 张候选。
  - 结果：123 个场景全部改善，新增 994 张图，0 失败。
  - 补后：PervCity 237/237、Swallowed 66/66、TrueAnal 368/368 个候选场景均 ≥3 张。
  - 全库候选唯一场景 791 个，<3 张只剩 107 个（EV 136 中的 98 个 + 2 个 lead）。
- [x] EV 场景记录为官方限制，不伪造图片。

### 第 3 步：回归验证
- [x] 发现并修复上下文不足：新证据包导致 4821 tokens 超过旧 4096 上下文；`local_vlm_server.py` 默认 `ctx_size` 提升到 8192。
- [x] 重跑 TW-0208，确认 VLM #3 的服饰/场景矛盾被识别或降级。
- [x] 工作台检查新字段与预览图数量。
- [x] pytest / node 测试。

## 3. 验收结果（2026-11-14）

1. ✅ TW-0208 的 `trueanal:71730d8b263f2e07` 被判 `UNCERTAIN`，不再自动通过。
   - 最终轮次列出服饰/美甲差异；此前轮次曾触发 `garment_detail_mismatch`（颜色、配饰不符）。
2. ✅ VLM 终审最终匹配用户指定的 `evilangel:055337a6ef1abf78`（Straight Up Anal, Scene #03，0.95）；补图后核心服饰四项一致。
3. ✅ 补图：123 个场景新增 994 张；PervCity/Swallowed/TrueAnal 候选全部 ≥3 张。EV 官方页限制无法补。
4. ✅ pytest 42 passed；node 核心 17 passed / 共享 22 passed。
5. ✅ 本地 VLM 上下文从 4096 提升到 8192，新证据包不再超限。

## 4. 用户指定候选补图（2026-11-14）

目标：`evilangel:055337a6ef1abf78`（Straight Up Anal, Scene #03，用户备注锁定的候选）。

- EV 官方公开页仍只有 1 张海报，无 gallery。
- 通过公开场景数据库 goonpass 找到同场景页面：
  `https://goonpass.com/zh/video/60963/mike-adriano-straight-up-anal-scene-03-06-14-2015/`
- 页面提供 10 张公开场景截图：`https://edge.goonpass.com/contents/videos_screenshots/60000/60963/640x360/1..10.jpg`
- 已下载 10 张并写入 catalog；webp 尺寸补录后，该场景有效预览从 **1 张 → 11 张**（1 张 1920×1280 官方海报 + 10 张 640×360 场景截图）。
- 视觉核验：截图 1（粉色上衣、蕾丝长袜、紫色床）与截图 5（彩色墙、绿色椅子、白沙发）均与目标帧为同一场景/同一演员，包含不同服装阶段。
- 该方法只用于补充公开预览，不下载完整视频、不登录、不绕过付费墙。

### 补图后最终回归（2026-11-14）
- catalog 有效预览：1 张官方海报 + 10 张 goonpass 场景截图 = 11 张；`catalog_previews` 按 shot index 去重后，工作台候选显示 9 张。
- VLM 终审匹配 `evilangel:055337a6ef1abf78`（用户指定候选），置信度 0.95。
- 二次核心服饰审核：`best_matching_candidate=1`，颜色/款式/材质/配饰四项全部一致，`differences=[]`。
  - 候选图包含同场换装阶段（粉色缎面丁字裤、白色吊带），核心图仍为裸色/米色蕾丝丁字裤，判定为一致。
- `trueanal:3644386939e672a3` 与 `trueanal:71730d8b263f2e07` 均降级为 `UNCERTAIN`，并列出服饰/美甲/款式差异。
- 最终 `stage=auto_accept`，`reason=user_note_ground_truth_confirmed`，`conflict=null`；用户备注与 VLM 结论一致。
- 逻辑修正：
  - CV `garment_outfit_sim` 低只设 `insufficient_outfit_similarity_for_auto` 禁止自动放行，不再把候选从 `EXACT_MATCH` 排除。
  - 终审选择优先 ≥2 张预览的候选，避免 1 张图候选压过 9 张图候选。
  - 候选级 `UNCERTAIN` 不再被统一改写成 `REJECTED`。
- 测试：pytest 42 passed；node 核心 17 passed、共享 22 passed。

## 5. 以后补图：goonpass 标准流程

用户明确记录：以后补截图可以去 goonpass（口语中的「Goodpass」）里面找。

适用场景：官方页只有 1 张海报、catalog 有效预览 <3 张的场次（尤其是 Evil Angel）。

1. 优先使用脚本（自动搜索并匹配场景）：
   ```bash
   node scripts/backfill-goonpass-previews.mjs --scene-id <studio:scene_id>
   ```
   可选参数：
   - `--goonpass-id 60963`：已知视频 ID 时跳过搜索；
   - `--goonpass-url https://goonpass.com/zh/video/60963/...`：直接指定；
   - `--limit 10`：下载张数（默认 10）；
   - `--dry-run`：只输出匹配结果与图片 URL，不下载。
2. 脚本行为：
   - 用 catalog 中的标题 + 演员在 goonpass 站内搜索；
   - 选择最匹配的 `/zh/video/<id>/<slug>/` 页面；
   - 下载 `https://edge.goonpass.com/contents/videos_screenshots/<group>/<id>/640x360/1..10.jpg`；
   - 写入 `data/previews` 与 `catalog.sqlite`，自动解析 webp 尺寸。
3. 下载后必须目视核验至少 1-2 张，确认同场景/同演员；不能只凭标题匹配就写入。
4. 只使用公开静态截图：不登录、不下载完整视频、不绕过付费墙。
5. 在任务结果/文档中记录 goonpass 页面 URL、新增图片数量和核验结论。

已核实实例：`evilangel:055337a6ef1abf78` → goonpass 60963 → 新增 10 张 640×360 截图。

## 6. 关键观察
- 二次服饰审核对 #3 的判断与人工直观一致：目标米色蕾丝三角裤 vs 候选白色/金色短裙/网袜，颜色与配饰均有差异。
- VLM 初判的 `outfit_and_accessories`（「完全匹配」）与二次审核结论矛盾；UI 已改为有专项结论时不再显示初判服饰描述。
- 初判对 #2 trueanal 仍给出 `outfit_match=true`，但同时列出 fatal 矛盾，最终被 `pairwise_has_contradictions` 否决。说明单次综合判定仍会自相矛盾，二次专项审核是必要的。
- 用户指定候选补图后，VLM 终审正确匹配 #1；只有 1 张图的候选在终审选择中被降级，不再压过 9 张图的候选。

## 7. 进度日志
- 2026-11-14：完成 VLM 证据/提示词/门禁改动；补图脚本单场景验证通过；批量补图完成。
- 2026-11-14：修复 8K 上下文；二次服饰审核接入；TW-0208 回归通过；工作台展示验证通过。
- 2026-11-14：为用户指定的 EV 候选补入 goonpass 公开场景截图 10 张；补图后 VLM 正确匹配 #1，任务完成。
- 2026-11-14：新增通用脚本 `scripts/backfill-goonpass-previews.mjs`（自动搜索/匹配/下载/记录尺寸），并把 goonpass 补图流程写入来源政策。
