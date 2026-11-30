# 官方目录检索与 Mike 全量补全方案（追踪）

> 产品名：**Mike 片库检索**（`127.0.0.1:8791`，入口 `双击启动片库检索.cmd`）；本文的“官方目录检索 / catalog explorer”是技术描述，不是另一个应用。

- 状态：`completed_superseded_by_v5`（2026-11-16 完成核心 1–4 步与 5,247 基线补全；第 5 步全厂牌增量抓取与索引热重载已由 [V5 架构方案](system-architecture-v5-optimization-plan.md) Phase 1 全面落地接入）
- 创建：2026-11-16
- 用户口径确认：2026-11-16，选择 **A：Mike 生态圈默认展示，卡片标注证据等级，可切换“仅明确出演”**；初始基线 4,961 场，同日按用户要求补入 DirtyAuditions 后为 5,247 场。
- 目标：独立于 `8790` 视觉匹配工作台的 **Mike 片库检索**；同时补全所有 Mike 相关场次的简介、官方链接与高清剧照。

## 1. 已确认口径

| 口径 | 场次 | 说明 |
|---|---:|---|
| 明确 Mike 出演 | 约 1,194 | 演员字段含 `Mike Adriano`（PervCity 647、BangBros 442、EvilAngel 97、JulesJordan 8） |
| Mike 生态圈（默认） | 5,247 | 专属厂牌（含用户指定 DirtyAuditions 286 场）+ EvilAngel 96 系列白名单 + BangBros Mike-only 目录 |
| 全官方目录 | 24,313 | 可切换，用于发现非 Mike 场次 |

- 默认展示生态圈；卡片标 `明确出演` / `专属厂牌` / `专属系列` / `文本命中`。
- 提供“仅明确出演”筛选。
- BangBros 442 场必须纳入基线；旧文档的 4,510 口径未含 BangBros。
- Cum4K 审计后排除；DirtyAuditions 审计 289 场，按用户 2026-11-16 要求纳入（公开 cast 未标 Mike），与现有场次重复的 3 场只保留唯一主来源，实际导入 286 场。
- 无官方简介时，生成标注为“自动摘要（非官方）”的结构化摘要，不编造剧情。

## 2. 补全前审计（2026-11-16，DirtyAuditions 导入前）

基线：4,961 场（含 BangBros 442）。

| 指标 | 数值 |
|---|---:|
| 官方链接非空 | 4,961 / 4,961（100%） |
| 有简介 | 4,387 / 4,961（88.4%） |
| 缺简介 | 574（BangBros 442、EvilAngel 106、其余 26） |
| 可视化素材（本地 gallery + storyboard + 远程）≥4 张 | 1,513 / 4,961（30.5%，补全前） |
| 可视化素材 <4 张 | 3,448 |
| 可视化素材 0 张 | 787 |

主要缺口：

| 厂牌 | 场次 | 缺简介 | 可用预览 <4 | 补全来源 |
|---|---:|---:|---:|---|
| PervCity | 1,592 | 4 | 1,345 | 官方 trailer 页 `contentthumbs` 多帧 |
| EvilAngel | 1,237 | 106 | 1,236 | 1 张高清官方图 + 100×56 storyboard 网格 |
| Swallowed | 515 | 7 | 418 | 官方页 `*_1..12.jpg` 图库 |
| BangBros | 442 | 442 | 442 | 官方页公开图，先试点 |
| TrueAnal | 390 | 8 | 2 | 候选图补全 |
| Nympho | 335 | 7 | 2 | 候选图补全 |
| AllAnal | 226 | 0 | 2 | 候选图补全 |
| AnalOnly | 216 | 0 | 1 | 候选图补全 |
| JulesJordan | 8 | 0 | 0 | 已完成 |

## 3. 实施步骤与验收

### 第 1 步：统一 Mike 口径 + 物化索引
- `scripts/export-mike-scene-set.py`：以 `scripts/lib/mike_catalog_filter.py` 为唯一口径，导出场次 ID 与证据等级；加入 BangBros。
- `scripts/build-explorer-index.mjs`：生成 `data/catalog-explorer/explorer.sqlite`，含场景、演员、预览聚合、FTS5。
- `data/catalog-explorer/sources.json`：来源注册表与新来源审计状态。
- 验收：4,961 基线对账；每场有证据等级；索引重建 <60 秒；工作台不改动。

### 第 2 步：简介 + 官方链接补全
- 补 574 条简介：EvilAngel 用 Algolia `description`；其他用官方页 meta / JSON-LD；BangBros 先试点。
- 无官方简介：结构化自动摘要，标记来源。
- 官方链接校验：域名白名单 + HTTP 状态；提取公开预告直链。
- 验收：100% 链接有效或记录失效；100% 简介三态（官方/自动/无公开）；0 伪造。

### 第 3 步：高清剧照补全
- 独立厂牌下载全部候选；Swallowed/PervCity 解析官方页多图；EvilAngel 主图 + storyboard；BangBros 试点。
- 预览类型、去重、缩略图。
- 验收：100% 至少 1 张主图；≥95% 有 ≥4 张可视化素材或记录官方上限；无坏图。

### 第 4 步：独立检索应用
- `apps/catalog-explorer/`，127.0.0.1:8791，独立启动器。
- 搜索、筛选、演员页、厂牌页、详情、数据质量看板。
- 验收：搜索 p95 <50ms；演员页列出全部 Mike 场次；工作台 8790 不受影响。

### 第 5 步：增量更新与验收
- 新场次抓取、去重、补全、重建索引；质量看板。
- 测试、文档、启动器。
- 验收：新增场次 7 天内可见；测试通过；一键启动可复现。

## 4. 状态台账

| 步骤 | 状态 | 证据/产物 |
|---|---|---|
| 方案确认 | 完成 | 用户 2026-11-16 确认口径 A |
| 第 1 步 | 完成 | `scripts/export-mike-scene-set.py`、`scripts/build-explorer-index.mjs`、`data/catalog-explorer/explorer.sqlite`、`sources.json`；初始 4,961 基线，补入 DirtyAuditions 后 5,247；1,194 明确出演、2 条无效 PervCity 图片行 |
| 第 2 步 | 基本完成 | 574 条缺简介中补 541 条官方简介；31 条 EvilAngel 生成结构化自动摘要；2 条无效跳过；官方链接非空 4,961/4,961；336 条官方预告 |
| 第 3 步 | 完成（公开静态素材上限） | 高清剧照口径最终 **3,404/5,247（64.9%）** 达到 ≥4 张 ≥600px 不同帧；Swallowed 515/515、TrueAnal 390/390、Nympho 335/335、AllAnal 226/226、AnalOnly 216/216、JulesJordan 8/8、PervCity 1,589/1,592、DirtyAuditions 124/286、EvilAngel 1/1,237、BangBros 0/442。mjedge 五厂牌已抓到每场完整官方图组（最多 6 帧 1920×1080）；旧口径 4,624 含分镜/头像/尺寸副本，已废弃 |
| 第 4 步 | 完成（交互修复） | `apps/catalog-explorer/`、`127.0.0.1:8791`、`双击启动片库检索.cmd`；搜索/筛选/演员页/厂牌页/详情/数据质量；选中态、筛选联动、URL 恢复、请求竞态、远程图去重已修复；`node --test` 16 项通过 |
| 第 5 步 | 进行中 | `scripts/refresh-catalog-explorer.mjs`、测试、文档已完成；链接全量校验与持续抓取待补 |

### 4.1 第 2 步结果（2026-11-16）

- `description-backfill-report.json`：571/574 抓到简介，实际写入 catalog 541 条（30 条未写入：31 条 EvilAngel 无公开简介 → 自动摘要，2 条 PervCity 无效行）。
- 简介来源：`jsonld_video` 442（BangBros）、`algolia_movie_desc` 75（EvilAngel 电影级）、`page_description` 24（PervCity/TrueAnal/Nympho/Swallowed）。
- 备份：`data/catalog.sqlite.bak-20261116-035526`。
- 新增 `cast-overrides.json`：13 个 cast 为空的场次补演员（从官方页主 cast 提取；9 个 EvilAngel Wet Food #02 场景官方无 cast）。

### 4.2 当前索引快照（2026-11-16，DirtyAuditions 补入后）

- `explorer.sqlite`：24,313 场；Mike 5,247；简介 official 5,214 + auto 31 + invalid 2。
- 高清剧照 ≥4（≥600px 不同帧，不含分镜/头像）：**3,404 / 5,247（64.9%）**；PervCity 1,589/1,592、Swallowed 515/515、TrueAnal 390/390、Nympho 335/335、AllAnal 226/226、AnalOnly 216/216、JulesJordan 8/8、DirtyAuditions 124/286、EvilAngel 1/1,237、BangBros 0/442（官方仅 1 poster + trailer，已本地落盘）。旧口径 4,624 含 100×56 分镜、350×500 演员头像和同一帧的尺寸副本，不再作为高清覆盖率。
- PervCity 早期补全报告：1,218 场选中，1,215 场达到 ≥4，新增 4,859 张图，0 blocked，2 条失败；最终高清口径见 4.7。
- `remote-previews.json`：857 场（Swallowed 415、BangBros 442）；PervCity 过期签名 URL 不写入。
- 官方链接校验：已抽样/进行中 600+ 场，2 条异常待复核；全量完成后写回 `link-check.json`。

### 4.3 第 3 步当前结果

> 以下为补全过程记录；高清剧照口径的最终结果见 4.7。

- PervCity 试点/批量：每场官方 trailer 页可提取 10 个 `contentthumbs` 帧（1x/2x/3x）；默认每场下载 4 张（试点 3 场各新增 9 张）。
- Swallowed 全量 + 尾部：首轮 415 场新增 2,280 图；尾部 41 场再新增 233 图，41/41 达到 ≥4；2026-11-16 完整图组补全后每场 6 张以上 1920×1080。
- EvilAngel 全量 + 全量网格兜底：首轮 1,236 场清单中 1,152 场取得 trailer storyboard；剩余 99 场改用 Algolia `scrubbers.full` 网格，98 场成功、新增 498 帧；高清剧照口径为 **1/1,237**（官方每场仅 1 张高清剧照），分镜只记录、不进入主画廊。
- TrueAnal/Nympho/AllAnal/AnalOnly：早期尾部补图 7 场 35 张；2026-11-16 抓取 `extra_thumbnails` 完整图组后，四厂牌分别 390/390、335/335、226/226、216/216 达到 ≥4 张高清剧照。
- BangBros 全量：442 场公开页均只有 1 张 poster + trailer；已下载 442 张本地 poster，0 blocked / 0 failed。公开图库路由返回 Page Not Found，官方静态图上限记录为 1，不生成假图凑数。
- PervCity 尾部：3 场重试后仍无可用公开候选；其中 `Stephanie Love Live` 的官方 URL 为 `https://pervcity.com/undefined`，官方页已不可达，保留 1 场 0 图、其余 2 场少于 4 图。
- 远程预览去重：explorer 构建时过滤掉已本地下载的同 URL 远程图，避免卡片/详情重复计数和重复画廊项。
- Swallowed 远程预览：415 场曾先写入 `remote-previews.json` 供即时显示；本地下载完成后由构建脚本自动去重，仅保留未落盘的远程兜底。
- PervCity 远程预览：`contentthumbs` 为短时签名 URL，已验证会 403；不写入远程预览，只走本地流式下载。

### 4.5 纯黑封面修复（2026-11-16）

- 现象：Swallowed 场次 `Something Stella And Erin Can Suck On` 的 `frame_0001.jpg` 是官方图的 1920×1080 纯黑帧；卡片封面按宽高选中了它，详情页按 preview_id 排序取到了正常的 `frame_0002.jpg`，因此出现“封面黑、点开正常”。
- 修复：新增 `scripts/audit-preview-images.py`，用缩略灰度均值/方差扫描本地预览图，纯黑帧写入 `black-previews.json`；`build-explorer-index.mjs` 排除这些路径及其对应远程 URL，封面自动顺延到下一张正常图。
- 启动器 `scripts/refresh-catalog-explorer.mjs` 在重建索引前自动执行增量审计，后续新下载图片也会被检查；质量看板显示“黑图排除”数量。
- 全量扫描 42,645 张本地图（含 DirtyAuditions 904 张、mjedge 高清 9,473 张），仅发现 1 张纯黑帧（上述 Swallowed 场次）；该场次现为 6 张正常预览，封面已替换。

### 4.4 第 4 步交互修复与检索优化（2026-11-16）

- 修复厂牌/演员 chip 只更新页面、不更新选中态的问题；点击第二个厂牌时高亮和 `aria-pressed` 会正确迁移。
- 演员页/厂牌页现在继续应用 Mike 证据、简介、≥4 高清剧照和排序筛选；此前这些控件在演员/厂牌视图下点击无效果。
- 搜索框、清空、返回检索统一处理演员/厂牌/搜索视图的残留状态；从演员/厂牌页输入新搜索会退出旧视图，避免“筛选摘要与结果不一致”。
- 新增当前筛选摘要、单项移除、清除全部、空结果快捷操作、可点击厂牌名、排序下拉；Mike 生态圈 1,839 位演员全部可搜索，侧栏先渲染 240 位并提供“显示更多”，避免一次性渲染 6,000+ 个按钮。
- 增加请求序号保护，快速连续搜索/切换时旧响应不会覆盖新结果；弹窗加载也会忽略过期响应。
- 索引新增 `scene_actors(lower(name), scene_id)`，并启用 SQLite 32MB page cache + 256MB mmap；本机补图并发时实测：`q=creampie` p95 约 50ms，宽泛词 `q=anal` p95 约 74ms，演员页 p95 约 55ms。

### 4.6 DirtyAuditions 导入（2026-11-16，用户指定）

- 公开目录审计 289 场（`data/catalog-explorer/source-audit/dirtyauditions.json`），与 TrueAnal/AnalOnly 重复的 3 场按 slug 跳过，导入 **286 场**；`research/catalogs/dirtyauditions.json`、`config/studios.json`（priority 10）、`MIKE_DEDICATED_STUDIOS`、来源注册表 kind `dedicated_site` 均已接入。
- 公开 cast 字段未标 Mike，证据等级记为“专属厂牌（用户指定）”；catalog 总场次 24,313、Mike 基线 5,247。导入前备份 `data/catalog.sqlite.bak-20261116-055914-dirtyauditions`。
- 补图：286/286 场提取到官方图组，下载目标 906 张，成功 904 张、失败 2 张、0 blocked；每场均有官方简介、片长、演员；**124/286 场达到 ≥4 张**，其余 162 场官方页图组本身只有 1–3 张（目录原始预览平均 4.02 张，含尺寸变体，去重后有限）。
- 黑图审计新增 904 张，0 张纯黑；explorer 重建后 15 项测试通过，8791 服务已重启。

### 4.7 详情页模糊修复（2026-11-16）

- 根因：详情主画廊混入了三类非剧照/低清素材——EvilAngel 的 100×56 分镜格（7,607 张）、Swallowed/PervCity 的 350×500 演员头像、以及同一帧的 412–755px 低清副本；封面按最大宽度选中所以清晰，后续图片被放大后发糊。
- 数据升级：新增 `scripts/backfill-mjedge-gallery.mjs`，抓取 TrueAnal/Nympho/AllAnal/AnalOnly/Swallowed 官方页 `__NEXT_DATA__.content.extra_thumbnails` 的完整图组（每场最多 6 帧；此前目录只保留了 1–2 个尺寸变体），并下载官方 `-1920x1080.jpg`（回退 `-1280x720.jpg`），写入 catalog 前自动备份。
- 索引：`build-explorer-index.mjs` 按“同一帧只保留最高分辨率”去重；gallery 阈值改为 ≥600px；读取本地图片头补齐缺失宽高，使 EvilAngel 720×480 剧照/`top_1_1920x1080` 正确归入 gallery；远程图按帧去重并过滤 <800px 缩略图。
- 展示：卡片轮播与详情主画廊只使用 gallery 高清剧照和官方远程高清图；分镜、演员头像不再进入主画廊，详情会注明分镜数量。卡片无高清剧照时显示“无高清剧照”，不再把分镜数量当作预览数。
- 质量口径：`≥4 预览` 改为 `≥4 张高清剧照（≥600px 不同帧，不含分镜/头像）`，搜索筛选、排序和数据质量看板统一使用该口径；旧口径 4,624 含分镜、头像和同一帧的尺寸副本，不再作为高清覆盖率。
- 结果：抓取 1,682 场官方页、发现 10,053 帧；9,477 个 1920×1080 目标中入库 9,473 张（4 张 SHA 复用），9 个 1920 缺失回退 1280/原图；2.31GB，0 blocked。新图黑图审计 9,473 张，0 张纯黑。
- 覆盖面：五个 mjedge 厂牌全部 100% ≥4 张高清剧照（AllAnal 226/226、AnalOnly 216/216、Nympho 335/335、Swallowed 515/515、TrueAnal 390/390）；PervCity 1,589/1,592、DirtyAuditions 124/286、JulesJordan 8/8、EvilAngel 1/1,237、BangBros 0/442。全库高清剧照 ≥4 为 3,404/5,247（64.9%）。
- 浏览器验收：TrueAnal 详情 10 张（1920×1080 / 1280×720），Swallowed 详情 11 张全部 1920×1080；EvilAngel 详情只显示 1 张 720×480 高清剧照，6 张低清分镜不再进入主画廊。测试 16/16 通过。

## 5. 下一步

1. 高清剧照补全已按公开静态素材上限完成：mjedge 五厂牌 100%，PervCity 1,589/1,592、DirtyAuditions 124/286、EvilAngel 1/1,237、BangBros 0/442；剩余缺口均为官方仅提供 1–3 张或不可达。
2. 官方链接校验（域名 + HTTP 状态）与失效记录。
3. 增量刷新：新场次抓取、完整图组补全、索引重建。
4. 新场次加入后复核高清剧照 ≥4 覆盖率与黑图审计结果。
