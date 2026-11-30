# PikPak 工作入口

当前阶段以 `state/project.json` 为准。常规顺序：工作流与本地文档 → 云盘 `My Pack` 和根目录实查归档 → `My Twitter`。用户指定临时优先阶段时，先执行 `phase` 与 `next_step`，再恢复常规顺序。

## 每次启动

1. 读取本页、[文档索引](docs/INDEX.md) 和 `state/project.json`。
2. 根据任务 ID 查询 `state/tasks/`，只读取本次任务的证据引用和流程。
3. 遇到历史争议时按 ID、文件哈希或具体问题检索 `archive/`；不全文加载历史进度、交接和报告。

## 按工作选择入口

| 工作 | 入口 |
|---|---|
| **三端工作台一键全开**（8790 / 8791 / 8792） | 桌面 `PikPak 三端工作台.lnk` · 根目录 `一键启动全部功能.cmd` · `node scripts/workspace-launch.mjs` |
| 三端全面视觉 UI 与跨端体验升级 (V8) | [V8 优化方案](docs/plans/ui-ux-v8-optimization-plan.md)（✅ 已完成） |
| 三端功能完善与 UI 统一重构 (V7) | [V7 优化方案](docs/plans/ui-ux-v7-optimization-plan.md)（✅ 已完成）· [追踪台账](docs/plans/ui-ux-v7-tracking.md) |
| 三端 UI·体验·协同优化 (V6) | [V6 优化方案](docs/plans/ui-ux-v6-optimization-plan.md)（✅ 已完成）· [追踪台账](docs/plans/ui-ux-v6-tracking.md) |
| 系统架构 V5 全链路优化（总方案） | [V5 架构与分阶段实施方案](docs/plans/system-architecture-v5-optimization-plan.md)（✅ Phase 1–4 完成）· [追踪台账](docs/plans/system-architecture-v5-tracking.md) |
| PikPak 网盘管家与四级去重（8792 & 自动守护） | 根目录 `双击启动网盘管家.cmd`（`127.0.0.1:8792`）· [网盘管家手册](docs/tools/drive-manager.md) · `node scripts/cloud-autopilot.mjs --delta --dry-run` |
| 实查、命名与归档 | [整理流程](docs/workflows/organization.md) |
| 文字来源核验 | [研究流程](docs/workflows/research.md)、[信息源](docs/sources.md) |
| 多代理领取与提交 | [并行流程](docs/workflows/parallel.md) |
| 上传失败、网络故障、事务中断 | [恢复流程](docs/workflows/recovery.md) |
| Lens/Yandex 工具选择与验收 | [搜图流程](docs/workflows/image-search.md) |
| 视频三帧与批量备帧 | [批量流程](docs/workflows/image-search-batch.md)、[工具用法](docs/tools/image-search-batch.md) |
| 图搜、抽帧当前验收与恢复 | [状态与证据入口](docs/status/image-search.md) |
| My Twitter 未匹配视频批量、合集分段与复核 | [当前状态](docs/status/my-twitter.md)、[全链路升级方案](docs/plans/pipeline-search-actor-catalog-upgrade.md)、[用户备注决策闭环方案](docs/plans/user-notes-decision-closed-loop.md)、[片库100%全量补齐专项方案](docs/plans/mike-catalog-full-coverage-and-pervcity-pipeline.md)、[合集分段防误切与全链路打通方案](docs/plans/compilation-and-pipeline-fix-plan.md)、[运行手册第 6 节](docs/plans/visual-matching-v2-runbook.md)、[合集分段方案](docs/plans/twitter-compilation-segment-matching.md)、[Bangbros 目录（Mike-only）](docs/tools/bangbros-catalog.md)、根目录 `双击启动视觉匹配工作台.cmd`、桌面 `My Twitter 视觉匹配工作台.lnk` |
| Mike 片库检索（官方目录） | [使用说明](docs/tools/catalog-explorer.md)、根目录 `双击启动片库检索.cmd`；`127.0.0.1:8791`，Mike 生态圈 5,247 场、演员/厂牌、高清剧照、官方链接、简介与数据质量；云盘匹配徽标、磁力补源、跨源搜索、系列合集 Scene 文件定位、已有云盘也可搜索更高清版本、云添加到 `片库补全`、PotPlayer 播放 |
| 云盘批量整理（My Pack / My Twitter / 根目录） | `node scripts/cloud-organize.mjs plan --scope mypack` → 审阅 `data/cloud-organize/*.md` → `apply --plan ... --yes` → `verify --plan ...`；My Pack 归档 123/132（93.2%），hold 0，My Pack 剩余 0，多人片索引 `Actress/_index/co-star-links.json` |
| 片库低清批量升级 | `node scripts/cloud-upgrade.mjs plan --max-height 720` → 审阅 `runs/cloud-upgrade-*/plan.md` → `apply --plan ... --yes --limit 1`；旧文件移入 `_trash/片库补全/旧版本`，完成后停止 8791 并用 `refresh-cloud-links.mjs --reuse-actress ...` 快速重建 |
| 云盘清理盘点（只读） | `node scripts/cloud-cleanup.mjs` → `runs/cloud-cleanup-*/plan.md`；`apply --plan ... --dry-run` 预演，`--yes` 才删除/移动 |
| CLI 盘点、对账、归档与性能实测 | [PikPak CLI](docs/tools/pikpak-cli.md) |

## 本地应用与命名

项目里有**三个本地 Web 应用**（可由 `一键启动全部功能.cmd` 统一拉起），共用底层的“片库”与云盘状态底座；日常指代统一如下：

| 正式名称 | 口语简称 | 地址 / 入口 | 主要职责 | 不要叫 |
|---|---|---|---|---|
| **My Twitter 视觉匹配工作台** | 匹配工作台、工作台 | `127.0.0.1:8790`；`双击启动视觉匹配工作台.cmd` | My Twitter 任务复核（Precision-Max + 三维来源分类 + 域名水印/低清图防呆）、候选画廊、原片 PotPlayer 核验 | 片库、画廊 |
| **Mike 片库检索** | 片库检索、片库页面 | `127.0.0.1:8791`；`双击启动片库检索.cmd` | 官方目录浏览、10 厂牌增量拉新热重载、多源磁力优选、追新订阅、自动归档与 PotPlayer 播放 | 工作台、画廊 |
| **PikPak 网盘管家** | 网盘管家 | `127.0.0.1:8792`；`双击启动网盘管家.cmd` | 全盘浏览与瞬时检索、L1–L4 去重并排审计与 `_trash/` 批量安全隔离、PotPlayer 播查、批量命名归档防呆与回收站结算 | 工作台、片库 |

- **片库**指数据底座：`data/catalog.sqlite`、`data/previews/` 与 `data/catalog-explorer/explorer.sqlite`，由两个应用共享，不是某一个页面。
- **画廊**只指界面组件：8790 内的“候选作品画廊（Card Gallery）”和 8791 详情里的“剧照画廊”；不要用“画廊”指代整个应用。
- **一键继续**是 My Twitter 流水线入口，不是工作台页面；说“跑一键继续”指流水线，不指 8790。
- “官方目录检索 / catalog explorer”是 **Mike 片库检索** 的说明性副标题，不是另一个应用。

## 目录职责

| 目录 | 用途 |
|---|---|
| `docs/` | 稳定流程和索引 |
| `state/project.json` | 当前阶段、覆盖范围、阻断及下一步 |
| `state/tasks/` | 按条目维护的唯一结构化任务状态 |
| `state/image-search/jobs/` | 按图片哈希维护的搜图任务与恢复进度 |
| `research/items/<ID>/` | 单项证据和来源 |
| `runs/<runId>/` | 本轮独立结果包、提交与恢复记录 |
| `archive/` | 有价值的历史材料，按需检索 |

云盘事实以带时间戳的当前回读为准。本地状态中未经当前回读验证的路径、计数与完成结论均视为缓存。

常用查询：`node scripts/workflow.mjs status`、`queue`、`blockers --limit 5`、`status <ID>`、`query --id <ID>`。路径和哈希查询见 [并行流程](docs/workflows/parallel.md)。云盘统一使用官方 CLI；扫描、索引对账及归档命令见 [CLI 入口](docs/tools/pikpak-cli.md)。

搜图先查 `node scripts/image-jobs.mjs list` / `plan <ID>`；执行入口见 [工具说明](docs/tools/image-search-browser.md)，不要重跑已有提交。

视频默认按时长取前、中、后三张完整原帧，逐张实看后全部采集；经输入与全图核验的三槽全空，或所有候选都没有可识别线索时，自动换时点再查一轮，最多两轮六张。已有候选线索但尚无唯一官方场次时由协调者复核后决定是否启动第二轮。备帧使用有界并行。

跨上下文恢复先读 [状态与证据入口](docs/status/image-search.md)，再按 `state/image-search/implementation.json` 的 `triplets`（真实搜图验收）或 `frame_speed`（抽帧优化）指针读取对应 progress/verification；旧里程碑只表示其原始验收范围。

现有 CSV 缓存继续通过 `state/project.json` 的 `paths` 定位，避免维护重复副本。旧报告仍保留原物理路径以维护证据引用；旧长文见 `archive/legacy/docs/`，旧脚本见 `archive/legacy/scripts/`，按需检索且不可直接复跑。

最新实查覆盖和下一步见 `state/project.json` 的 `organization_intake`；Twitter 是否开放由阶段门禁控制。工具文档核实不等于本机实测通过。
