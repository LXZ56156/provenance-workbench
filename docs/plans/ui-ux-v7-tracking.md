# V7 三端应用功能完善 · 体验升级 · 视觉 UI 统一重构追踪台账

- **关联方案**：[ui-ux-v7-optimization-plan.md](file:///d:/projects/PikPak/docs/plans/ui-ux-v7-optimization-plan.md)
- **启动时间**：2026-11-29T03:44:00+08:00
- **总体状态**：✅ 已完成（Phase 1–4 全部交付并通过自动化回归与三端实机 Edge 联调）
- **收口时间**：2026-11-29T03:56:00+08:00

---

## 阶段进度总览

| 阶段 | 子项 | 状态 | 涉及文件 | 验证摘要 |
| :--- | :--- | :--- | :--- | :--- |
| Phase 1 | V7-1.1 8791 等价跳转 / 追新状态 / 动态基线修复 | 已完成 | `apps/catalog-explorer/*` | `openDetail`→`openScene`、`satisfied` 映射、`/api/health` 动态统计全部通过 |
| Phase 1 | V7-1.2 8790 备注厂牌别名补全 | 已完成 | `scripts/lib/notes_parser.py` | 补全 `anal only`/`analonly`；`test_notes_parser.py` 8/8 通过 |
| Phase 1 | V7-1.3 8792 浏览全量查询 / 归档与异常处理 | 已完成 | `apps/drive-manager/*` | 突破 3000 行截断限制、归档预览总数提示、异常捕获与 loading 防连击实测通过 |
| Phase 1 | V7-1.4 云盘幽灵回收 & 8792↔8791 状态实时同步 | 已完成 | `scripts/cloud-autopilot.mjs`, `apps/*` | 增量幽灵回收 + `cloud_links_updated_at` 热重载单测通过 |
| Phase 2 | V7-2.1 共享 UI Kit（双主题 Token / Toast / Modal / 骨架屏） | 已完成 | `apps/shared/*` | 暗金/暖纸双主题、分级 Toast、Styled Modal（`DELETE` 二次校验）、骨架屏全通 |
| Phase 2 | V7-2.2 统一 56px 毛玻璃顶栏 & 全端服务自拉起 | 已完成 | `scripts/lib/workspace-services.mjs`, 三端 | 三端 `/shared/*` + `/api/services-status` + `/api/ensure-services` + `/favicon.ico` 200 |
| Phase 3 | V7-3.1 8790 顶栏释放 / 抽屉闭环 / 备注指令芯片 / 吸顶优化 | 已完成 | `scripts/lib/mike-workbench.mjs` | 挖掘重跑/审批草稿可视化抽屉、备注快捷指令芯片、`🎯 高潜待审`、`764px` 零溢出 |
| Phase 3 | V7-3.2 8791 语法助手 / 灯箱缩放 / 规范片名复制 / 骨架屏 | 已完成 | `apps/catalog-explorer/public/*` | `#syntaxPopover`、`#galleryLightbox` 滚轮缩放灯箱、复制规范片名、追新过滤实测通过 |
| Phase 3 | V7-3.3 8792 全向排序 / 面包屑 / Shift 连选 / URL 同步 / 去重卡片 | 已完成 | `apps/drive-manager/*` | 6 向排序、路径面包屑、Shift 连选、URL 状态同步、批量改写目标目录实测通过 |
| Phase 4 | V7-4.1 全量自动化测试与新增用例 | 已完成 | `tests/ui-ux-v7.test.mjs`, `tests/*` | Node 62/62 + `real-edge-e2e` 1/1 + `test_notes_parser.py` 8/8 全绿 |
| Phase 4 | V7-4.2 三端实机浏览器 + 明暗 + 窄屏联调收口 | 已完成 | `docs/*` | Edge 实机 1440px 与 764px 三端 0 控制台报错、0 请求失败、0 横向溢出 |

---

## 执行日志

- `2026-11-29 03:44`：完成 V7 方案与追踪台账落盘，登记至 `docs/INDEX.md`。
- `2026-11-29 03:46`：Phase 1 完成，修复 8791/8790/8792 缺陷与跨端同步；16 项 Node 测试 + 7 项 pytest 通过。
- `2026-11-29 03:51`：Phase 2 & 3 完成，抽离 `apps/shared/ui-kit.{css,js}` 与 `scripts/lib/workspace-services.mjs`，完成三端统一顶栏、Styled Modal、Toast、骨架屏与核心交互升级；48/48 Node 测试通过。
- `2026-11-29 03:53`：解决隔离测试目录 `/shared/*` 回退路径与 `/favicon.ico` 404；Edge 无头实机（1440×900 与 764×708，明暗双主题）`consoleErrs: []`、`failedReqs: []`、`overflow: false` 全面通过。
- `2026-11-29 03:55`：运行 V7 专项与三端核心回归集（Node 62/62 + `real-edge-e2e` 1/1 + `test_notes_parser.py` 8/8）全部通过；0 云盘误写。
- `2026-11-29 04:05`：创建桌面快捷方式 `D:\OneDrive\桌面\PikPak 三端工作台.lnk`；修复 `一键启动全部功能.cmd` 等 4 个批处理脚本 Unix LF 导致的 `cmd.exe` UTF-8 中文乱码报错，统一转为 Windows CRLF。
- `2026-11-29 04:10`：消除 `/api/services-status` 对 `8790` 自递归探活导致 `8792` 被 `/api/overview` 并发洪峰打满的故障：在 `8790`/`8792` 补齐轻量 `GET /api/health` 并在 `workspace-services.mjs` 与 `workspace-launch.mjs` 统一探测 `/api/health`（`/api/services-status` 耗时由 ~782ms 降至 14ms）。
- `2026-11-29 04:26`：完成三端运行顽疾闭环修复并通过 `17/17` Node 回归与 `py_compile` 检查：
  - `8790`：`twitter-match-launch.mjs` 跳过已完成批次启动空跑，`twitter-match-batch.py` 无待办不回写 `running`，`mike-workbench.mjs` `/api/batch-state` 在 `.batch.lock` 进程已退出且 `done >= total` 时自动自愈为 `complete`。
  - `8791`：`apps/catalog-explorer/server.mjs` 新增 `resolvePythonExecutable()`，跳过 `python.cmd` 与 0 字节 `WindowsApps\python.exe` 占位，经 `import bs4, PIL` 校验命中真实 `Python313\python.exe`，消除 `spawn python ENOENT`。
  - `8792`：`apps/drive-manager/server.mjs` `buildOverview()` 综合 `last_delta_scan_at` / `last_full_scan_at` / `cloud_links_updated_at` / `snapshot_at` 计算最新同步时间并补齐前端悬浮明细，解决一键同步后仍显示“12天前”的问题。
- `2026-11-29 04:43`：全面修复跨端 `scene_cloud` 错配（555/1269 错配 → **779/779 全库 `actorMis: 0, sceneNumMis: 0`**）与跳转语义不清缺陷：
  - `scripts/build-cloud-links.mjs` 新增演员矛盾硬门禁、防厂牌+纯数字误匹配、年际冲突拦截（>365 天）、`Scene #N` 与卷号隔离、`movie_title + actor` 精确通道，以及 `complete > clip` 绝对优先级与 `--sync-drive-state` 双库同步（`Mandy Muse - Slut Auditions 3 Scene 02` 精确命中 `evilangel:709d2363ce2794f9` `complete`）。
  - `apps/drive-manager/{server.mjs,public/app.js}` `queryBrowse` 联合 `explorer.sqlite` 返回 `scene_title`/`scene_studio`/`scene_actors`/`catalog_search_q`，淘汰孤立 `8791` 徽标，改为 `🎬 片库：<标题>` / `🔎 疑似片库：<标题>` / `🔍 搜片库`（全目录 `?scope=all&q=`）并附完整悬浮说明；同步修复 `cloud-autopilot.mjs` CLI `val()` 默认值导致的 `null` 路径异常与 `8790` `scope=all` 兜底搜索。26/26 Node 回归全通。
- `2026-11-29 04:55`：修复 `8792` 文件夹与非视频文件渲染缺陷，并消除 `8791` 在线同步 `PATH` 与 Windows 文件锁隐患：
  - `8792`：区分 `folder` / `video` / `image` / `other`，禁止文件夹与 `.jpg`/`.zip` 误挂 `规范` 或 `▶ 播放`（前端新增 `isPlayableItem()` 兼容回退，`/api/play` 拦截非视频返回 `400`，对 `.mp4` 结尾的真目录标注 `📁 云盘目录(后缀.mp4)`）；`handleOrganizePreview` 过滤文件夹。
  - `8791`：将 `resolvePythonExecutable()` 抽离至公共 `workspace-services.mjs` 供 `server.mjs` 与 `refresh-catalog-explorer.mjs` 统一复用（后者亦改为 `process.execPath`）；`build-explorer-index.mjs` / `build-source-registry.mjs` / `server.mjs` 引入 `--stage` (`explorer.sqlite.next`) 与 `reloadExplorerDb()` 瞬时校验原子切换，实测在剥离 `PATH`（仅保留 `System32`）且 `8791` 在线锁库下跑通全链与 `7/7` 回归。
- `2026-11-29 14:14`：根治跨站转播场次标签错配（`Messy Mischief - ALLANAL` 误标 `AnalOnly` 等 23 条）：
  - `scripts/fetch_latest_scenes.py` 新增 `detect_syndicated_studio()` 自动跳过带他厂 `- ALLANAL` / `- NYMPHO` 等跨站转播重复项，并在 `build-explorer-index.mjs` `invalidReason()` 增加 `cross_site_syndicated_repost` 兜底拦截；清理 `catalog.sqlite` 23 条冗余行并重映射 `results.json` 2 处候选，全链重建后 `explorer.sqlite`（`24,320` / Mike `5,255`）与 `scene_cloud`（`777`）跨站后缀残留为 `0`；`test_fetch_latest_scenes.py` `2/2` 与 Node `15/15` 全通。
