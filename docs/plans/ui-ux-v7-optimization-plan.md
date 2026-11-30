# 三端应用（8790 / 8791 / 8792）V7 功能完善 · 体验升级 · 视觉 UI 统一重构方案

> **状态**：✅ 已完成（2026-11-29 Phase 1–4 全部实现并通过自动化单测与三端实机 Edge 无头联调，详见 [ui-ux-v7-tracking.md](ui-ux-v7-tracking.md)）  
> **目标**：修复实查发现的功能缺陷与跨端数据断层，建立三端统一共享的视觉设计语言、毛玻璃导航顶栏与反馈交互组件（告别原生 `confirm` 与割裂样式），并对三端核心高频操作体验进行深度进化，直连生产主入口。

---

## Phase 1：底层 Bug 修复与跨端数据实时一致性

- [x] **V7-1.1 `8791` Mike 片库检索缺陷修复**
  - `apps/catalog-explorer/public/app.js`：修复等价场次按钮调用未定义 `openDetail` 导致的 `ReferenceError`（统一改为 `openScene`）；统一追新订阅状态字段 `fulfilled` → `satisfied`，修正统计计数与中文状态标签。
  - `apps/catalog-explorer/public/index.html` & `app.js`：移除侧栏底脚硬编码 `5,247 场`，改为从 `/api/health` 或 `/api/facets` 动态渲染真实库规模。

- [x] **V7-1.2 `8790` 备注解析别名补全**
  - `scripts/lib/notes_parser.py`：`STUDIO_ALIASES` 补全 `anal only`、`analonly` 等厂牌别名，并补充对应单测。

- [x] **V7-1.3 `8792` PikPak 网盘管家查询截断与异常防护修复**
  - `apps/drive-manager/server.mjs`：
    - `queryBrowse` 移除 SQL 层前置 `LIMIT 3000` 再内存过滤导致的全局漏项缺陷，改用 SQL 条件与安全上限联合查询并缓存去重/场景映射；
    - `handleOrganizePreview` 返回真实 `total` 总数并支持自定义 `limit` / 分页提示；
    - `handleIsolateBatch` 支持按 `q` 关键词筛选隔离当前匹配项；
    - `handleOrganizeExecute` 支持部分成功明细返回（避免中途异常丢失已完成状态）。
  - `apps/drive-manager/public/app.js`：
    - 为 `restoreTrashBtn`、`purgeTrashBtn`、`runAutopilotBtn`、`runAuditBtn`、`dismiss-btn` 等写操作补充完整 `try/catch` 错误提示与按钮禁用 loading 态；
    - 批量归档完成后自动移除已完成行或刷新列表，避免已归档文件残留在勾选列表。

- [x] **V7-1.4 云盘幽灵记录回收与 `8792 ↔ 8791` 实时缓存同步**
  - `scripts/cloud-autopilot.mjs`：`syncLiveCloudTree` 在扫描指定目录完成后，自动对比并清理/标记 `drive-state.sqlite` 中该目录内远端已不存在的幽灵记录。
  - `apps/catalog-explorer/server.mjs`：新增同源接口 `POST /api/cloud/reload-index`（仅从 `drive-state.sqlite` 重载 `cloudByScene` 与 `cloudMeta`，轻量无阻塞）。
  - `apps/drive-manager/server.mjs`：在隔离至 `_trash/`、恢复、永久清理或规范归档后，同步清理/更新 `scene_cloud` 记录，并异步通知 `8791`（若在线）触发 `/api/cloud/reload-index`。

---

## Phase 2：统一三端设计系统、共享导航外壳与反馈组件

- [x] **V7-2.1 共享 UI Kit（`apps/shared/`）建设**
  - 新增 `apps/shared/ui-kit.css` 与 `apps/shared/ui-kit.js`，由 `8790` / `8791` / `8792` 三个本地服务端统一挂载 `/shared/*` 静态路由（无外部网络依赖）。
  - **统一“影院暗金 + 琥珀高亮”双主题设计 Token**：统一暗色/亮色 CSS 变量、圆角、边框、阴影、按钮阶梯、`tabular-nums` 等宽数字、自定义滚动条与卡片 hover 微交互。
  - **统一分级 Toast & Styled Modal 确认框架**：淘汰三端所有原生 `window.confirm()`，提供带操作明细、风险告警与可选口令校验（如 `8792` 永久删除二次校验 `DELETE`）的统一弹窗组件。
  - **统一 Skeleton 骨架屏**：为网格卡片、任务列表、表格加载态提供 shimmer 骨架屏样式。

- [x] **V7-2.2 统一 56px 毛玻璃 Sticky 顶栏与全端服务自拉起**
  - 新增公共后端模块 `scripts/lib/workspace-services.mjs`（统一端口探活、后台无窗按需拉起 `8790` / `8791` / `8792`），为 `8791` 和 `8792` 也补齐 `GET /api/services-status` 与 `POST /api/ensure-services`。
  - 三端顶栏统一渲染：**应用标识 + 三端切换胶囊（带实时绿/红在线灯 `●`，未启动自动后台拉起再跳转） + `🚀 一键全套` + `◐` 统一明暗切换（支持跨端记住主题偏好）**。
  - `8790` 告别左侧 `300px` `<h1>` 挤占，获得独立全宽顶栏与手动明暗切换。

---

## Phase 3：三端核心交互与功能深度进化

- [x] **V7-3.1 `8790` My Twitter 视觉匹配工作台效率与闭环升级**
  - 左侧栏搜索框增加 `×` 清除按钮与 `/` 全局快捷键聚焦；新增组合快捷筛选（如「疑似漏录且未标」）；优化 `renderList` 减少闪烁。
  - 吸顶对比区采用紧凑自适应高度（`clamp(220px, 32vh, 340px)`），保证吸顶状态下仍可同屏浏览下方候选画廊。
  - **挖掘重跑机会抽屉**：替换原生 `confirm`，展示每条建议的突破原因标签、得分与复选框，支持自由勾选并一键启动重跑。
  - **审批草稿预览抽屉**：点击「生成审批草稿」后直接弹窗列出待归档任务、被拦截项及失败检查原因，并支持一键复制核验命令。
  - 备注框增加**智能指令快捷芯片**（`+ 业余/自拍`、`+ 合集/多段`、`+ 排除厂牌`、`+ 标准格式模板`），直连 `notes_parser.py`。

- [x] **V7-3.2 `8791` Mike 片库检索视觉与搜索工作流升级**
  - 搜索框右侧增加 `语法 ?` 弹出轻量快捷语法条，支持点击插入 `actor:`、`studio:`、`desc:`、`""`、`-` 前缀。
  - 详情弹窗主画廊支持点击放大进入**全屏高清缩放灯箱**（滚轮缩放 100%–400%、拖动平移、`←/→` 切图、`Esc` 退出）。
  - 详情页新增一键 **`📋 复制规范片名`**（`片商-场次标题-演员-日期`）；磁力补源面板增加各检索源响应耗时与命中数明细胶囊。
  - 卡片网格加载时展示骨架屏过渡；追新订阅视图补全按状态快速过滤（全部 / 巡检中 / 已满足 / 已取消）。

- [x] **V7-3.3 `8792` PikPak 网盘管家全表端体验与去重升级**
  - **浏览视图升级**：支持全向表头排序（名称 `A↔Z`、大小 `↓↔↑`、分辨率 `↓↔↑`）、可点击路径面包屑下钻、`Shift` 区间范围勾选，以及 URL 双向状态同步（刷新保留 Tab / 筛选 / 排序 / 页码）。
  - **去重中心升级**：卡片高亮显示分辨率与容量节省对比（如 `1080p vs 720p · 省 X GB`），批量隔离/归档操作弹窗展示风险文件清单与实时进度反馈。
  - **批量命名归档升级**：展示真实截断/总条数提示，支持「批量改写选中目标目录」工具条与执行后自动刷新。

---

## Phase 4：全端联调、自动化测试与文档收口

- [x] **V7-4.1 自动化回归测试与新增单测**
  - 补充并运行 `drive-manager`、`drive-dedup`、`cloud-autopilot`、`catalog-explorer-*`、`mike-workbench`、`twitter-match-workbench`、`test_notes_parser.py` 等全部相关测试。
- [x] **V7-4.2 三端实机浏览器交互与明暗/窄屏验收**
  - 实机启动 `8790`、`8791`、`8792` 验证零控制台报错、零请求失败、明暗双主题与 `764px` 窄屏零溢出，并更新 [ui-ux-v7-tracking.md](ui-ux-v7-tracking.md)、[docs/status/my-twitter.md](../status/my-twitter.md) 与 [README.md](../../README.md)。

---

## Phase 5：桌面入口与三端运行稳定性加固（2026-11-29 补丁）

- [x] **V7-5.1 桌面快捷方式与批处理编码/健康探活加固**
  - 创建桌面统一快捷方式 `D:\OneDrive\桌面\PikPak 三端工作台.lnk`；将 `一键启动全部功能.cmd`、`双击启动网盘管家.cmd`、`一键继续.cmd`、`pikpak-mode.cmd` 统一转为 Windows CRLF，消除 `chcp 65001` 中文指令截断乱码。
  - 为 `8790`、`8792` 新增零 DB 轻量 `GET /api/health`；`scripts/lib/workspace-services.mjs` 与 `scripts/workspace-launch.mjs` 统一探活 `/api/health` 并关闭短连接复用（`agent: false`），切断 `/api/services-status` 自递归请求风暴。
- [x] **V7-5.2 三端典型顽疾闭环根治**
  - `8790`：`twitter-match-launch.mjs` 启动检查已完成批次跳过无谓重跑，`twitter-match-batch.py` 无待处理任务不写 `running`，`mike-workbench.mjs` `/api/batch-state` 自动自愈失活锁的已完成状态（告别假卡死“运行中 100%”）。
  - `8791`：`apps/catalog-explorer/server.mjs` 实现 `resolvePythonExecutable()`，自动扫描并校验 `bs4, PIL` 依赖命中 `Python313\python.exe`，规避 `python.cmd` 与 `WindowsApps` 空壳导致的 `spawn python ENOENT`。
  - `8792`：`apps/drive-manager/server.mjs` `buildOverview()` 融合 `last_delta_scan_at` / `cloud_links_updated_at` / `last_full_scan_at` / `snapshot_at` 最新时间戳并优化前端 `#snapshotPill` 文案与时间明细悬浮提示。
