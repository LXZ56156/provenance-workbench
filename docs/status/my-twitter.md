# My Twitter 与全链路系统状态基线（2026-11-29）

> 本页汇总当前活跃流水线、共享数据底座与三端应用（`8790 / 8791 / 8792`）的**最新实测基线**。  
> 历史轮次调试详情请按任务 ID 读取 [archive/](../../archive/) 或使用 `node scripts/workflow.mjs history <ID> --limit 8`；不要将 V1–V4 的旧统计数字视为当前现状。

---

## 1. 一键入口与三端应用

- **全套一键启动**：双击桌面快捷方式 `PikPak 三端工作台.lnk` 或根目录 [一键启动全部功能.cmd](file:///d:/projects/PikPak/一键启动全部功能.cmd)（等价 `node scripts/workspace-launch.mjs`），全部 `.cmd` 均按 UTF-8 CRLF 编码；默认由当前命令行窗口前台托管全部三端服务（`127.0.0.1`），关闭网页标签页不会停止，关闭该黑色命令行窗口（或按 `Ctrl+C`）即立即停止全部三端服务（支持 `--detach` 切回无窗后台驻留）。工作台顶栏亦内置 `🚀 一键拉起全套` 与三端联动锚点。
- **My Twitter 视觉匹配工作台 (`8790`)**：[双击启动视觉匹配工作台.cmd](file:///d:/projects/PikPak/双击启动视觉匹配工作台.cmd) · 手册：[mike-workbench.md](../tools/mike-workbench.md)
- **Mike 片库检索 (`8791`)**：[双击启动片库检索.cmd](file:///d:/projects/PikPak/双击启动片库检索.cmd) · 手册：[catalog-explorer.md](../tools/catalog-explorer.md)
- **PikPak 网盘管家 (`8792`)**：[双击启动网盘管家.cmd](file:///d:/projects/PikPak/双击启动网盘管家.cmd) · 手册：[drive-manager.md](../tools/drive-manager.md)
- **My Twitter 离线批跑入口**：[一键继续.cmd](file:///d:/projects/PikPak/一键继续.cmd) → `node scripts/twitter-workbench-run.mjs`（默认 `--precision-max`）。

---

## 2. 最新全量基线实测（2026-11-29）

### 2.1 My Twitter 批处理与三维来源分类（275 项）

数据来源：[batch-state.json](file:///d:/projects/PikPak/runs/twitter-match-current/batch-state.json) & [results.json](file:///d:/projects/PikPak/runs/twitter-match-current/results.json)

| 维度 | 类别 | 数量 | 说明 |
|---|---|---:|---|
| **批次裁决** | 总任务 (`done`) | **275** | `queued: 0 / running: 0 / abstain: 0 / error: 0` |
| | `auto_accept` | **94** | 高置信自动建议（非自动归档；含低清缩略图与域名水印双重护栏） |
| | `needs_review` | **174** | 待人工复核（含 `TW-0180` 等域名水印冲突与 `<240px` 缩略图降级项） |
| | `blocked_no_frames` | **7** | 无有效抽帧（规则受限或缺少视频帧） |
| | `blocked_no_candidates` | **0** | 0 项完全无候选 |
| **三维来源分类** | 本库命中 (`in_catalog_matched`) | **117** | 命中官方目录且来源自洽 |
| | 疑似本地厂牌漏录 (`suspected_local_studio`) | **116** | 高度疑似 Mike/签约厂牌但未在本地精确闭合，可直达 8791 查库 |
| | 外部商业厂牌 (`external_commercial_studio`) | **4** | 识别到外厂商业片商或独立个人收费域名水印（如 `RoxyRaye.com` 等） |
| | 业余或零碎片段 (`amateur_or_miscellaneous`) | **31** | 非商业厂牌自拍、剪辑碎片或合集未归因 |
| | 缺失 (`blocked_no_frames`) | **7** | 无帧未能进入分类 |

### 2.2 共享数据底座与网盘去重状态

| 数据源 | 核心实测规模 | 说明 |
|---|---|---|
| [data/catalog.sqlite](file:///d:/projects/PikPak/data/catalog.sqlite) | **10 厂牌 / 24,320 场 / 9,271+ 演员 / 42,565 预览** | 官方目录唯一事实源（已清理 23 条跨站转播后缀重复行） |
| [explorer.sqlite](file:///d:/projects/PikPak/data/catalog-explorer/explorer.sqlite) | **24,320 场（Mike 生态圈 5,255 场）** | 8791 原子热重载检索索引（`375` 组等价场次 / `750` 场） |
| [cloud-links.sqlite](file:///d:/projects/PikPak/data/catalog-explorer/cloud-links.sqlite) | **4,874 云盘视频 / 777 零错配 `scene_cloud` 映射** | 含演员硬门禁、`complete > clip` 优先级与 `movie_title+actor` 精确匹配（全库 `actorMis: 0, sceneNumMis: 0`），同步写入 `drive-state.sqlite` |
| [data/drive-state.sqlite](file:///d:/projects/PikPak/data/drive-state.sqlite) | **活跃 46,563 对象 / 回收站 8 对象 / 1,556 去重簇** | 8792 网盘管家与 `cloud-autopilot` 实时写穿镜像；其中 L1 `safe_auto` **384 组（124.94 GB）**、L1 `needs_review` 147 组（676.40 GB）、L1 `plan_only` 953 组（333.43 GB）、L2 10 组、L3 36 组、L4 open 12 组 |

---

## 3. 当前主架构核心能力（V5 + V6 + Post-V6）

1. **8790 Precision-Max 视觉与 VLM 级联仲裁**
   - 镜头切变 + 14/16 帧密集采样、取消 8/12/36 截断、LoFTR `max_side=960` 与 Qwen3-VL-Reranker-2B（Top-30）精排；工作台可选 `Precision-Max` / `Fast` 模式及仅重跑当前筛选任务。
   - GPU 互斥租约（`runs/.gpu-lease.json`）下级联运行 9B 初筛 + `Qwen3.6-35B-A3B-Abliterated-Heretic`（1280px 原图对称 1v1 复核）。
   - **三维来源分类与域名水印 / 低清预览双重硬门禁（2026-11-29 加固）**：
     - [provenance_classifier.py](file:///d:/projects/PikPak/scripts/lib/provenance_classifier.py) 自动识别外厂与演员个人站域名水印（如 `RoxyRaye.com`），输出 `watermark_text` 与 `watermark_conflict`；即使未手动锁定的 `auto_accept` 任务命中矛盾水印也会强制退回 `needs_review`（代表案例：`TW-0180` 已自动降级并标注 `RoxyRaye.com (个人站)`）。
     - [twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py) 针对 `<240px`（如 `100×56` 分镜网格图）候选实施低清降权，禁止单靠低清缩略图 `auto_accept`；支持 `--refresh-provenance` 在不重跑 VLM 的情况下全量刷新 `results.json` 与 `batch-state.json`。
2. **8791 Mike 片库检索全厂牌自动闭环**
   - 覆盖 10 个官方厂牌自动增量拉新（含 `detect_syndicated_studio()` 自动跳过跨站转播重复项；PervCity 流式落盘、EvilAngel Algolia、BangBros、DirtyAuditions、JulesJordan）+ 共享 `resolvePythonExecutable()` 自动定位可用 Python 依赖环境 + `--stage` (`explorer.sqlite.next`) 避免 Windows 锁冲突 + `reloadExplorerDb()` 内存原子热切换 + `#syncPopover` 同步明细。
   - 多源磁力优选（cilidog / bitsearch / bt4g / knaben / apibay / torrents-csv）、后台常驻任务 Poller、下载完成后自动规范归档至 `Actress/<主演员>/`、`🔔 追新订阅` 视图与 PotPlayer 内存临时地址播放。
3. **8792 PikPak 网盘管家与 L1–L4 去重守护**
   - 全盘浏览排序、严格区分目录/视频/图片/其他文件（禁止非视频误显播放键与 `规范` 徽标，对 `.mp4` 结尾真目录明示 `📁 云盘目录(后缀.mp4)`）、语义化片库关联跳转（`🎬 片库：<标题>` / `🔎 疑似片库：<标题>` / `🔍 搜片库`）、单目录实时增量同步（`buildOverview()` 融合 `last_delta_scan_at` / `last_full_scan_at` / `cloud_links_updated_at` 展示实时快照鲜度）、L1–L4 并排审计分页与 `safe_auto` 批量安全隔离（移入 `_trash/去重隔离/` 并回读确认）、批量规范命名归档防呆（`parse_ok: false` 默认不勾选、`Actress/Unknown` 告警）、`_trash/` 恢复与二次确认清理。
   - CLI 守护 [cloud-autopilot.mjs](file:///d:/projects/PikPak/scripts/cloud-autopilot.mjs) 支持 `--delta` / `--full` / `--offline` 与安全 `--apply`。
4. **三端直达协同闭环（V6）**
   - `8790` 按 SHA-1 实时关联 `source_cloud_file`，支持 `▶ PotPlayer 核验原片`、`📁 在 8792 定位原文件`、吸顶对比条、`#provChips` 速览芯片与 `🔍 去片库看大图`（`?scene=` 直达 8791 弹窗）。
   - `8791` 详情支持 `←/→` 键盘切图、`📂 在 8792 网盘管家定位`（`?tab=browse&q=`）；`8792` L3 覆盖卡片支持 `🎯 在 8790 核对原任务`（`?task=`）。

---

## 4. 关键规范与边界

- **云盘操作铁律**：所有云盘读写统一走官方 `pikpak` CLI；任何清理优先隔离至 `_trash/` 并回读验证；本地服务仅监听 `127.0.0.1`，写请求校验 `Origin` + `Sec-Fetch-Site: same-origin`；PotPlayer 签名 URL 只驻留内存，不落盘不回传。
- **My Twitter 归档命名**：不写 `@账号`/推特出处，按 `片商-场次标题-演员-TwitterClip-日期-分辨率`；复核与 `archive-approval.json` 确认由主控串行执行并回读验证。
- **人工备注与黄金基准**：人工标签（`data/twitter-match/labels/*.json`、`data/ground_truth_benchmarks.json`）在各轮重跑与 `--refresh-provenance` 中受 `user_locked` 物理锁定保护。

---

## 5. 架构演进里程碑索引

| 代际 | 时间 | 核心变化 | 主方案 / 台账 |
|---|---|---|---|
| **V8** | 2026-11-30 | 三端全面视觉 UI 与跨端体验升级：Studio Obsidian/Warm Editorial 设计体系与线性 SVG 图标、单行 56px 顶栏、`/api/ui-prefs` 跨端口主题同步与 `Ctrl+K` 跨端命令面板；8790 视觉优先决策焦距条与 `···` 菜单；8791 封面零重叠、导航前置与 `8791 → 8790` 反向任务关联；8792 上下文批量操作条、去重忽略一键撤销与启动脚本修复 | [ui-ux-v8-optimization-plan.md](../plans/ui-ux-v8-optimization-plan.md) |
| **V7** | 2026-11-29 | 8790/8791/8792 缺陷修复与云盘缓存实时同步；共享 UI Kit/毛玻璃顶栏/明暗主题/Styled Modal；8790 抽屉闭环与快捷备注、8791 灯箱与语法助手、8792 全向排序/面包屑/Shift 连选 | [ui-ux-v7-optimization-plan.md](../plans/ui-ux-v7-optimization-plan.md) · [追踪台账](../plans/ui-ux-v7-tracking.md) |
| **V6** | 2026-11-29 | 三端 UI 效率与防呆重构、SHA-1 原片 PotPlayer 核验、三端双向直达、一键全套启动器 + 域名水印/低清图门禁 | [ui-ux-v6-optimization-plan.md](../plans/ui-ux-v6-optimization-plan.md) · [追踪台账](../plans/ui-ux-v6-tracking.md) |
| **V5** | 2026-11-28 | `drive-state.sqlite`、`Precision-Max` + 35B-Heretic 级联、三维来源分类、L1–L4 去重、`cloud-autopilot`、`8792` 网盘管家 | [system-architecture-v5-optimization-plan.md](../plans/system-architecture-v5-optimization-plan.md) · [追踪台账](../plans/system-architecture-v5-tracking.md) |
| **V4** | 2026-11-11 ~ 11-14 | 本地混合卸载无审查 VLM、前后景语义/几何解耦、人工备注四层闭环、预览图与信任度修复 | [v4-local-multimodal-pipeline-upgrade.md](../plans/v4-local-multimodal-pipeline-upgrade.md) · [user-notes-decision-closed-loop.md](../plans/user-notes-decision-closed-loop.md) |
| **V3 & 前期** | 2026-10-25 ~ 11-09 | 5 大独立厂牌 + EA 96 系列 + PervCity 流式剧照补齐、合集切分修复、智能质量抽帧、图搜 Bridge 2.0 | [mike-catalog-full-coverage-and-pervcity-pipeline.md](../plans/mike-catalog-full-coverage-and-pervcity-pipeline.md) · [visual-matching-v2-runbook.md](../plans/visual-matching-v2-runbook.md) |
