# 文档索引 (Documentation Index)

本项目采用**按需索引、渐进加载 (On-demand Progressive Disclosure)** 机制。  
每次会话仅读取 [README.md](../README.md)、本页、[My Twitter 与全链路状态基线](status/my-twitter.md) 及 [state/project.json](../state/project.json)；日常开发禁止全文加载历史方案、旧交接或过程日志，仅按需读取对应短流程或手册。

## 1. 一键全开与五端应用手册

| 工作场景 | 入口文档 / 命令 | 核心职责与边界 |
|---|---|---|
| **五端工作台一键全开** | [双击启动统一工作台.cmd](../双击启动统一工作台.cmd) / [一键启动全部功能.cmd](../一键启动全部功能.cmd)<br>`node scripts/workspace-launch.mjs` | V13 Supervisor 并行拉起并托管 `8789 壳层 + 8790 / 8791 / 8792 / 8793`（`~0.6s` 冷启动、看门狗防孤儿进程、5MB 日志轮转；默认 8790 `--no-batch` 避免与 8793 续跑并发撞车；仅开 1 个 Edge 标签页） |
| **8793 任务与资源监视工作台** | [双击启动任务监视器.cmd](../双击启动任务监视器.cmd)<br>`apps/task-monitor/` | CPU / dGPU / VRAM / RAM 实时遥测（增量拉取 + `gzip`）、档位热切换、安全暂停与续跑（自动补全依赖并捕获启动期秒退）、流水线与五服务日志查看、单服务重启与待完成任务跳 8790 |
| **项目介绍与当前状态** | [项目介绍（README）](../README.md)<br>[全链路状态基线 (2026-12-03)](status/my-twitter.md)<br>[项目状态机](../state/project.json) | 项目定位、统一壳层与四端应用、快速开始；当前实测基线、三维归属分布、数据底座规模与 V13.2 架构演进 |
| **8790 My Twitter 视觉匹配工作台** | [双击启动视觉匹配工作台.cmd](../双击启动视觉匹配工作台.cmd) · [一键继续.cmd](../一键继续.cmd)<br>[工作台操作手册](tools/mike-workbench.md) | 275 项批处理与复核、SHA-1 原片 PotPlayer 核验、吸顶对比、`#provChips`、域名水印与低清缩略图门禁；`gzip + ETag/304` 与全量 POST CSRF 防护；0 云盘写入 |
| **8791 Mike 片库检索** | [双击启动片库检索.cmd](../双击启动片库检索.cmd)<br>[片库检索手册](tools/catalog-explorer.md) | 10 厂牌官方目录浏览、增量拉新（0 变更自动跳过索引重建）、`--stage` 原子热重载、多源磁力优选、`cloud_state` 筛选、追新订阅与 PotPlayer 播放 |
| **8792 PikPak 网盘管家** | [双击启动网盘管家.cmd](../双击启动网盘管家.cmd)<br>[网盘管家手册](tools/drive-manager.md)<br>`node scripts/cloud-autopilot.mjs` | `drive-state.sqlite` 全景浏览与排序、L1–L4 去重并排审计与 `safe_auto` 批量安全隔离、异步目录同步、常驻 CLI 认证状态胶囊、批量归档防呆与 `_trash/` 结算 |
| **多线程播放代理与双引擎** | [多线程预读代理与双播放引擎手册](tools/stream-proxy-playback.md)<br>`scripts/lib/stream-proxy.mjs` | 三端（8790/8791/8792）共用本地多线程 HTTP Range 预读代理（1–16 线程、2 MB Seek 并行冲刺、无限缓存窗口、停滞熔断）与 PotPlayer / mpv（uosc + thumbfast）热切换 |
| **工作区磁盘清理（安全 GC）** | `node scripts/workspace-gc.mjs`（默认 `--dry-run` 预览；`--apply` 执行） | 安全清理过期 `runs/`、`reports/`、`scratch/` 与残留临时文件，内置保护规则严格跳过活跃 SQLite 库、`labels/` 与 `twitter-match-current/` |
| **视觉精确匹配命令行字典** | [视觉精确匹配运行手册](plans/visual-matching-v2-runbook.md) | CLI 批处理命令速查（抽帧、匹配、分段、索引重建） |
| **云盘实查、整理与批量操作** | [整理流程](workflows/organization.md) · [PikPak CLI 工具](tools/pikpak-cli.md)<br>`node scripts/cloud-organize.mjs plan --scope mypack` → `apply --plan ... --yes` → `verify --plan ...`<br>`node scripts/cloud-upgrade.mjs plan --max-height 720`<br>`node scripts/cloud-cleanup.mjs` | 官方 CLI 盘点、命名规整（省略 Twitter 出处）、批量整理/低清升级/清理（先 plan 审阅后 apply）、带时间戳回读与串行归档 |
| **来源发现、研究规范与政策** | [研究流程](workflows/research.md) · [信息源指引](sources.md)<br>[来源复核政策](policies/source-review.md) · [浏览器生命周期](policies/browser-lifecycle.md) | 公开文字证据链、Edge 标签生命周期与公开页面许可边界 |
| **搜图引擎与三帧采集** | [搜图状态](status/image-search.md) · [搜图流程](workflows/image-search.md) · [批量搜图流程](workflows/image-search-batch.md)<br>[浏览器接口](tools/image-search-browser.md) · [批量工具](tools/image-search-batch.md) · [桥接器](tools/image-search-bridge.md) · [CLI 手册](tools/image-search-cli.md) | 质量帧提取、Lens/Yandex 20 槽位并发与图搜账本 |
| **并行协同、账本与恢复** | [并行流程](workflows/parallel.md) · [恢复流程](workflows/recovery.md) · [查询账本](tools/search-ledger.md)<br>[来源发现流水线 CLI](tools/research-pipeline.md) · [Bangbros 目录](tools/bangbros-catalog.md) · [Jynx 合作清单](tools/jynx-maze-mike-collaborations.md) | 多 Worker 租期、故障先回读再修复、专项数据口径 |
| **结构化模板与 Schema** | [研究结果 Schema](templates/research-result.schema.json) · [视觉结果 Schema](templates/research-visual-result.schema.json)<br>[Worker 任务包](templates/research-worker-packet.md) · [视觉复核模板](templates/visual-review.md) · [S3 扩展模板](templates/s3-key-expansion.md) | 流水线输出契约、视觉复核卡片与研究任务包规范 |

## 2. 当前生效架构与活跃方案 (Active Generation)

日常架构参考仅需关注 **V13.0–V13.2** 及未彻底核销的待确认项清单：

| 方案文档 | 状态 | 核心能力与说明 |
|---|---|---|
| [V14 第二途径：Colab Pro 云端算力加速与极限利用率方案](plans/v14-colab-cloud-acceleration-plan.md) | ✅ 脚本、双端监控与测试全部落地 (2026-12-05) | `colab-gpu-grabber.py`（官方 CLI 超时控制 + A100 显存验收 + CU 熔断 + 本地/VM 双保险自动停机）+ `gnvitop` 接入 `8793` 多卡/vLLM `/metrics` 遥测 + 路径 A Stage 5 预缩放导出/`vLLM` 高并发 `n=3` 法庭/SQLite 回填 + 路径 B `L4` BiRefNet/8B/vLLM `/score` 与 `feature_cache.sqlite` 增量合并 |
| [V14 流水线稳定性重构与「时间换精度」全面优化方案](plans/v14-stability-and-max-precision-plan.md) | ✅ P0/P1/P2 代码与测试全部完成 (2026-12-05，待按需续跑) | Stage-Major 子进程隔离 + `run.sqlite` WAL + `feature_cache.sqlite` + 35B 空闲防卡死调度 + VSC22/Chamfer/k-reciprocal + Split Conformal（α=0.5%）+ Multi-View TTA + `roma_indoor` + VLM 高清 2×2 多轮共识与 Pairwise 对决 + 8793 安全暂停/续跑 |
| [Provenance Workbench V14 架构蓝图：跨时刻同场次重识别与合集精准分段方案](plans/v14-cross-moment-scene-reid-blueprint.md) | ✅ 底座已落地并由 V14 P0–P2 方案承接 | 6 路解耦索引（`data/visual/v14/` 全量零 NaN）+ 4,754 固定影棚 IDF 降权 + ALIKED/RoMa + TransNetV2 分段 + 校准融合器与刚性护栏 + 8793 双档热切换 |
| [Provenance Workbench (V13.2) 全方位深度体检与 Wave 1–3 整改闭环](plans/deep-audit-report-20261203.md) | ✅ 已合入 `main` (2026-12-03) | 四端 `POST /api/ui-prefs` CSRF 403 守卫、8791 FTS5 特殊字符转义与 LIKE 降级、8792 窄/中屏零右边界溢出、8790 横幅/侧栏口径统一与异步预热（62ms）、8791 零破图、8793 缓存/fd/续跑与实时进度修复、启动器默认 `--no-batch` 防双批跑冲突、共享 `gzip` 与动态端口 E2E 门禁（Node 573/573、Pytest 130/130） |
| [Provenance Workbench V13.0 / V13.1 架构重构与性能优化总览](plans/v13-workbench-overhaul-summary.md) | ✅ 已合入 `main` (2026-12-02) | 0.62s 并行冷启动与零孤儿进程看门狗；8789 静态化 + Protocol v2 + 零 404 `innerHTML` 改写；8793 模块化 + 原生 `node:sqlite` + 五服务日志；8791 零变更跳过重建 + 8792 异步同步；8790 `gzip+ETag/304`（58ms 热响应）+ 全量 POST CSRF 守卫；安全磁盘 GC 工具与真实 Edge CDP 门禁 |
| [任务与资源监视工作台设计 (8793)](plans/task-monitor-workbench.md) | ✅ 已完成并由 V13 模块化 (2026-12-02) | 8793 独立遥测/档位/日志/待办工作台，V13 已前后端分离至 `apps/task-monitor/` |
| [片库检索 / 云盘整理后续优化](plans/catalog-explorer-cloud-followups.md) | ⚠️ F1–F4 主体已完成；保留待人工核销清单 | 仅留 `_trash/My Pack` 4 个待复核文件及 `pervcity:dab1d33701f5702f` 失效 URL 待定夺 |
| [仓库命名与 README 重构](plans/repo-rename-and-readme-20261201.md) | ✅ 已完成 (2026-12-01) | GitHub 仓库改名为 `provenance-workbench`；README 重构为「项目定位 + 快速开始」 |

## 3. 历史已完成方案索引（溯源用，日常无需加载）

以下文档均已并入主线，日常开发不再直接读取：

### 3.1 V5–V12 架构与阶段审计（2026-11-28 ~ 2026-12-01）
- **阶段续跑与审计交接**：[audit-wave-continuation-20261201.md](plans/audit-wave-continuation-20261201.md) · [handoff-20261130-twitter-audit.md](plans/handoff-20261130-twitter-audit.md)
- **V8 UI 与跨端体验**：[ui-ux-v8-optimization-plan.md](plans/ui-ux-v8-optimization-plan.md)
- **V7 统一 UI Kit 与缺陷收敛**：[ui-ux-v7-optimization-plan.md](plans/ui-ux-v7-optimization-plan.md) · [ui-ux-v7-tracking.md](plans/ui-ux-v7-tracking.md)
- **V6 三端协同与防呆门禁**：[ui-ux-v6-optimization-plan.md](plans/ui-ux-v6-optimization-plan.md) · [ui-ux-v6-tracking.md](plans/ui-ux-v6-tracking.md)
- **V5 全链路数据底座与网盘管家**：[system-architecture-v5-optimization-plan.md](plans/system-architecture-v5-optimization-plan.md) · [system-architecture-v5-tracking.md](plans/system-architecture-v5-tracking.md)

### 3.2 V4 本地多模态与工作台可信度时代（2026-11-11 ~ 2026-11-17）
- **V4 核心底座与闭环**：[v4-local-multimodal-pipeline-upgrade.md](plans/v4-local-multimodal-pipeline-upgrade.md) · [closed-loop-adaptive-rerun-architecture.md](plans/closed-loop-adaptive-rerun-architecture.md) · [user-notes-decision-closed-loop.md](plans/user-notes-decision-closed-loop.md)
- **工作台与片库专项收口**：[twitter-workbench-trust-and-previews.md](plans/twitter-workbench-trust-and-previews.md) · [vlm-audit-and-preview-backfill.md](plans/vlm-audit-and-preview-backfill.md) · [catalog-explorer-cloud-and-organization.md](plans/catalog-explorer-cloud-and-organization.md) · [catalog-explorer-and-mike-completion.md](plans/catalog-explorer-and-mike-completion.md) · [magnet-search-recall-upgrade.md](plans/magnet-search-recall-upgrade.md)

### 3.3 V3 补图、合集切分与算法根治（2026-11-05 ~ 2026-11-09）
- [compilation-and-pipeline-fix-plan.md](plans/compilation-and-pipeline-fix-plan.md) · [mike-catalog-full-coverage-and-pervcity-pipeline.md](plans/mike-catalog-full-coverage-and-pervcity-pipeline.md) · [pipeline-search-actor-catalog-upgrade.md](plans/pipeline-search-actor-catalog-upgrade.md) · [mike-studio-visual-pipeline-upgrade.md](plans/mike-studio-visual-pipeline-upgrade.md) · [visual-match-systemic-fix-plan.md](plans/visual-match-systemic-fix-plan.md) · [workbench-and-pipeline-optimization.md](plans/workbench-and-pipeline-optimization.md) · [twitter-pipeline-v3.md](plans/twitter-pipeline-v3.md) · [twitter-compilation-segment-matching.md](plans/twitter-compilation-segment-matching.md) · [cua-bridge-adapter.md](plans/cua-bridge-adapter.md)

### 3.4 早期归档规范与已清理说明
- [parallel-group-execution.md](plans/parallel-group-execution.md)：仍作为 [AGENTS.md](../AGENTS.md) 约定的主控串行归档规范入口保留。
- 早期 V1/V2 过程台账、旧版外网 API 方案、旧版工作台交接等 13 篇过时文档已于 `2026-11-29` 清理，现行架构与实测基线统一以 **V13.0 / V13.1** 与 [My Twitter 与全链路状态基线](status/my-twitter.md) 为准。

## 4. 维护规范与高效检索准则

1. **上下文精简铁律**：不在 `INDEX.md` 堆砌过程日志或易变运行时数字；易变指标统一更新至 [docs/status/my-twitter.md](status/my-twitter.md) 与 `state/project.json`。
2. **渐进式加载**：查流程只读 `docs/workflows/` 单篇；查工具只读 `docs/tools/` 单篇；查任务历史使用 `node scripts/workflow.mjs history <ID> --limit 8` 或 `rg -n`。
3. **主流程闭环接入铁律**：所有新功能与修复必须无缝接入生产主入口（`双击启动统一工作台.cmd`、`一键启动全部功能.cmd`、`一键继续.cmd`、`双击启动*.cmd`、`scripts/twitter-workbench-run.mjs`）。
