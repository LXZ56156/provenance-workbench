# 文档索引 (Documentation Index)

本项目采用**按需索引、渐进加载 (On-demand Progressive Disclosure)** 机制。  
每次会话仅读取 [README.md](../README.md)、本页、[My Twitter 与全链路状态基线](status/my-twitter.md) 及 `state/project.json`；日常开发禁止全文加载历史方案、旧交接或过程日志，仅按需读取对应短流程或手册。

---

## 1. 一键全开与五端应用手册

| 工作场景 | 入口文档 / 命令 | 核心职责与边界 |
|---|---|---|
| **五端工作台一键全开** | 根目录 [双击启动统一工作台.cmd](file:///d:/projects/PikPak/双击启动统一工作台.cmd) / [一键启动全部功能.cmd](file:///d:/projects/PikPak/一键启动全部功能.cmd)<br>`node scripts/workspace-launch.mjs` | V13 Supervisor 前台托管启动 `8789 壳层 + 8790 / 8791 / 8792 / 8793`（看门狗防孤儿进程 + 日志自动轮转；仅开 1 个 Edge 标签页） |
| **8793 任务与资源监视工作台** | 根目录 `双击启动任务监视器.cmd`<br>`apps/task-monitor/` | CPU / dGPU / VRAM / RAM 实时遥测、档位热切换、流水线与五服务自身日志查看、单服务重启与待完成任务跳 8790 |
| **项目介绍与当前状态** | [项目介绍（README）](../README.md)<br>[全链路状态基线 (2026-11-29)](status/my-twitter.md)<br>[项目状态机](file:///d:/projects/PikPak/state/project.json) | 项目定位、三个本地应用与快速开始；当前实测基线、三维归属分布、数据底座规模与架构演进 |
| **8790 My Twitter 视觉匹配工作台** | 根目录 `双击启动视觉匹配工作台.cmd`<br>根目录 `一键继续.cmd`<br>[工作台操作手册](tools/mike-workbench.md) | 275 项批处理与复核、SHA-1 原片 PotPlayer 核验、吸顶对比、`#provChips`、域名水印与低清缩略图门禁；0 云盘写入 |
| **8791 Mike 片库检索** | 根目录 `双击启动片库检索.cmd`<br>[片库检索手册](tools/catalog-explorer.md) | `24,320` 场目录（Mike `5,255`）、10 厂牌增量拉新与 `--stage` 原子热重载（自动屏蔽跨站转播错牌）、多源磁力优选、`cloud_state` 筛选、追新订阅与 PotPlayer 播放 |
| **8792 PikPak 网盘管家** | 根目录 `双击启动网盘管家.cmd`<br>[网盘管家手册](tools/drive-manager.md)<br>`node scripts/cloud-autopilot.mjs` | `drive-state.sqlite` 全景浏览与排序、L1–L4 去重并排审计与 `safe_auto` 批量安全隔离、批量归档防呆与 `_trash/` 结算 |
| **视觉精确匹配命令行字典** | [视觉精确匹配运行手册](plans/visual-matching-v2-runbook.md) | CLI 批处理命令速查（抽帧、匹配、分段、索引重建） |
| **云盘实查、整理与批量操作** | [整理流程](workflows/organization.md)<br>[PikPak CLI 工具](tools/pikpak-cli.md)<br>`node scripts/cloud-organize.mjs plan --scope mypack` → `apply --plan ... --yes` → `verify --plan ...`<br>`node scripts/cloud-upgrade.mjs plan --max-height 720`<br>`node scripts/cloud-cleanup.mjs` | 官方 CLI 盘点、命名规整（省略 Twitter 出处）、批量整理/低清升级/清理（先 plan 审阅后 apply）、带时间戳回读与串行归档 |
| **来源发现、研究规范与政策** | [研究流程](workflows/research.md) · [信息源指引](sources.md)<br>[来源复核政策](policies/source-review.md) · [浏览器生命周期](policies/browser-lifecycle.md) | 公开文字证据链、Edge 标签生命周期与公开页面许可边界 |
| **搜图引擎与三帧采集** | [搜图状态](status/image-search.md) · [搜图流程](workflows/image-search.md) · [批量搜图流程](workflows/image-search-batch.md)<br>[浏览器接口](tools/image-search-browser.md) · [批量工具](tools/image-search-batch.md) | 质量帧提取、Lens/Yandex 20 槽位并发与图搜账本 |
| **并行协同、账本与恢复** | [并行流程](workflows/parallel.md) · [恢复流程](workflows/recovery.md) · [查询账本](tools/search-ledger.md)<br>[来源发现流水线 CLI](tools/research-pipeline.md) · [Bangbros 目录](tools/bangbros-catalog.md) · [Jynx 合作清单](tools/jynx-maze-mike-collaborations.md) | 多 Worker 租期、故障先回读再修复、专项数据口径 |

---

## 2. 当前生效架构与活跃方案 (Active Generation)

日常架构参考仅需关注 **V6 / V5** 及未彻底核销的待确认项清单：

| 方案文档 | 状态 | 核心能力与说明 |
|---|---|---|
| [三端全面视觉 UI 与跨端体验升级方案 (V8)](plans/ui-ux-v8-optimization-plan.md) | ✅ 已完成 (2026-11-30) | Studio Obsidian / Warm Editorial 统一设计语言与线性 SVG 图标、单行 56px 顶栏、跨端口主题同步 (`/api/ui-prefs`) 与 `Ctrl+K` 全局命令面板；8790 决策焦距条与双图舞台重构、8791 封面去重叠与 `8791 → 8790` 反向关联、8792 上下文批量条/去重忽略撤销与启动脚本修复 |
| [三端应用功能完善·体验·UI 统一重构方案 (V7)](plans/ui-ux-v7-optimization-plan.md)<br>[V7 追踪台账](plans/ui-ux-v7-tracking.md) | ✅ 已完成 (2026-11-29) | 修复 8790/8791/8792 缺陷与云盘缓存同步；统一共享 UI Kit/毛玻璃顶栏/明暗主题/Styled Modal；8790 抽屉闭环与快捷备注、8791 灯箱与语法助手、8792 全向排序/面包屑/Shift 连选 |
| [三端应用 UI·体验·功能优化方案 (V6)](plans/ui-ux-v6-optimization-plan.md)<br>[V6 追踪台账](plans/ui-ux-v6-tracking.md) | ✅ 已完成 (2026-11-29) | 8792 去重分页/`safe_auto` 批量隔离/归档防呆/明暗与深链；8791 `cloud_state`/追新管理/`?scene=`/`←→`；8790 SHA-1 原片 PotPlayer 核验/吸顶对比/`#provChips`/`--fast`/`?task=`；外加 `一键启动全部功能.cmd`、域名水印与 `<240px` 缩略图硬门禁 |
| [系统架构 V5 全链路优化实施方案](plans/system-architecture-v5-optimization-plan.md)<br>[V5 追踪台账](plans/system-architecture-v5-tracking.md) | ✅ 已完成 (2026-11-28) | `drive-state.sqlite`；8790 `Precision-Max`（`35B-Heretic`+三维来源分类）；8791 10 厂牌拉新热重载+最优片源+后台归档；网盘 L1–L4 去重 + `8792` 网盘管家 + `cloud-autopilot` |
| [片库检索 / 云盘整理后续优化](plans/catalog-explorer-cloud-followups.md) | ⚠️ F1–F4 主体已完成；保留待人工核销清单 | F1–F2 完成，F4 增量抓取已由 V5 Phase 1 接入启动器；仅留 `_trash/My Pack` 4 个待复核文件及 `pervcity:dab1d33701f5702f` 失效 URL 待定夺 |
| [仓库命名与 README 重构](plans/repo-rename-and-readme-20261201.md) | ✅ 完成 (2026-12-01) | GitHub 仓库改名为 `provenance-workbench`；README 重构为「项目定位 + 快速开始」；长入口表并入本索引 |

---

## 3. 历史已完成方案索引（溯源用，日常无需加载）

以下文档均已并入 V5 / V6 主线或早期版本，日常开发不再直接读取：

### 3.1 V4 本地多模态与工作台可信度时代（2026-11-11 ~ 2026-11-17）
- **V4 核心底座与闭环**：[v4-local-multimodal-pipeline-upgrade.md](plans/v4-local-multimodal-pipeline-upgrade.md) · [closed-loop-adaptive-rerun-architecture.md](plans/closed-loop-adaptive-rerun-architecture.md) · [user-notes-decision-closed-loop.md](plans/user-notes-decision-closed-loop.md)
- **工作台与片库专项收口**：[twitter-workbench-trust-and-previews.md](plans/twitter-workbench-trust-and-previews.md) · [vlm-audit-and-preview-backfill.md](plans/vlm-audit-and-preview-backfill.md) · [catalog-explorer-cloud-and-organization.md](plans/catalog-explorer-cloud-and-organization.md) · [catalog-explorer-and-mike-completion.md](plans/catalog-explorer-and-mike-completion.md) · [magnet-search-recall-upgrade.md](plans/magnet-search-recall-upgrade.md)

### 3.2 V3 补图、合集切分与算法根治（2026-11-05 ~ 2026-11-09）
- [compilation-and-pipeline-fix-plan.md](plans/compilation-and-pipeline-fix-plan.md) · [mike-catalog-full-coverage-and-pervcity-pipeline.md](plans/mike-catalog-full-coverage-and-pervcity-pipeline.md) · [pipeline-search-actor-catalog-upgrade.md](plans/pipeline-search-actor-catalog-upgrade.md) · [mike-studio-visual-pipeline-upgrade.md](plans/mike-studio-visual-pipeline-upgrade.md) · [visual-match-systemic-fix-plan.md](plans/visual-match-systemic-fix-plan.md) · [workbench-and-pipeline-optimization.md](plans/workbench-and-pipeline-optimization.md) · [twitter-pipeline-v3.md](plans/twitter-pipeline-v3.md) · [twitter-compilation-segment-matching.md](plans/twitter-compilation-segment-matching.md) · [cua-bridge-adapter.md](plans/cua-bridge-adapter.md)

### 3.3 早期归档规范与已清理说明
- [parallel-group-execution.md](plans/parallel-group-execution.md)：仍作为 [AGENTS.md](file:///d:/projects/PikPak/AGENTS.md) 约定的主控串行归档规范入口保留。
- 早期 V1/V2 过程台账、旧版外网 API 方案、旧版工作台交接（原 `handoff.md` 等 13 篇过时文档）已于 `2026-11-29` 经确认清理，现行架构与实测基线统一以 **V5 / V6** 与 [My Twitter 与全链路状态基线](status/my-twitter.md) 为准。

---

## 4. 维护规范与高效检索准则

1. **上下文精简铁律**：不在 `INDEX.md` 堆砌过程日志或易变运行时数字；易变指标统一更新至 [docs/status/my-twitter.md](status/my-twitter.md) 与 `state/project.json`。
2. **渐进式加载**：查流程只读 `docs/workflows/` 单篇；查工具只读 `docs/tools/` 单篇；查任务历史使用 `node scripts/workflow.mjs history <ID> --limit 8` 或 `rg -n`。
3. **主流程闭环接入铁律（2026-11-08）**：所有新功能与修复必须无缝接入生产主入口（`一键启动全部功能.cmd`、`一键继续.cmd`、`双击启动*.cmd`、`scripts/twitter-workbench-run.mjs`）。
