# 三端应用（8790 / 8791 / 8792）UI · 体验 · 功能系统性优化方案 (V6)

> **状态**：✅ 已完成（2026-11-29 Phase 1–4 全部实现并通过自动化单测与三端实机联调，详见 [ui-ux-v6-tracking.md](ui-ux-v6-tracking.md)）  
> **目标**：围绕真实高频使用流（8790 匹配复核 → 8791 片库检索与追新补全 → 8792 网盘去重与规范归档），解决大批量操作卡点、误触风险、状态盲区与三端跨页定位断层，并确保所有改动直连生产入口。

---

## Phase 1：8792 PikPak 网盘管家核心效率与防呆升级

- [x] **U1.1 L1–L4 去重中心分页、细分筛选与 `safe_auto` 批量安全隔离**
  - `apps/drive-manager/server.mjs`：
    - `GET /api/dedup` 支持 `page`、`page_size`（默认 50，取消 200 硬截断）、`safety`（`safe_auto`/`plan_only`）、`subtype`、`q`，返回总页数与分组统计。
    - 新增 `POST /api/dedup/isolate-batch`（`localWriteAllowed` 同源校检 + `confirm: true`），支持批量传 `group_ids` 或筛选 `safety: 'safe_auto'`，严格串行移入 `_trash/` + 回读核验 + 写入 `cloud_ops_log`。
  - `apps/drive-manager/public/{index.html,app.js,style.css}`：
    - 去重工具栏增加 `safety` 筛选、`subtype` 筛选、关键字搜索框、分页控件、复选框多选及 `⚡ 批量隔离当前 safe_auto` 二次确认面板。

- [x] **U1.2 `批量命名归档` 安全防呆、筛选与确认弹窗**
  - `apps/drive-manager/public/{index.html,app.js,style.css}`：
    - 对 `parse_ok: false` 文件默认取消勾选并弱化展示“未识别厂牌/标题”；对目标目录为 `Actress/Unknown` 的条目高亮告警；
    - 增加 `仅看视频`、`仅看已成功解析` 筛选开关与常用前缀快捷切换（`My Pack` / `My Twitter` / `Pack From Shared`）；
    - 执行 `🚀 串行重命名并归档` 前弹出操作汇总确认（待处理条数、目标路径风险提示）。

- [x] **U1.3 目录浏览器排序、快照新鲜度提示、明暗主题与直达参数**
  - `apps/drive-manager/server.mjs`：`GET /api/browse` 支持 `sort`（`size_desc`/`size_asc`/`name_asc`/`height_desc`）；`GET /api/overview` 返回本地快照距今时间信息。
  - `apps/drive-manager/public/{index.html,app.js,style.css}`：支持 `?q=`、`?tab=`、`?level=` URL 参数初始化；支持表头排序；顶部显示快照年龄提示与 `◐` 明暗切换。

---

## Phase 2：8791 Mike 片库检索闭环增强

- [x] **U2.1 侧栏「云盘持有状态」筛选**
  - `apps/catalog-explorer/server.mjs`：`/api/search`、`/api/actor`、`/api/studio` 支持 `cloud_state`（`all` / `missing` / `complete` / `clip_only` / `upgrade_needed`），基于内存 `cloudLinksMap` 过滤，不改变 SQLite FTS 基线行为。
  - `apps/catalog-explorer/public/{index.html,app.js}`：侧栏增加「云盘状态」选择框并接入 URL 状态同步。

- [x] **U2.2 独立「追新订阅管理」面板**
  - `apps/catalog-explorer/server.mjs`：`GET /api/cloud/watch` 联合 `explorer.sqlite` 补充场景标题、厂牌名、日期与封面信息。
  - `apps/catalog-explorer/public/{index.html,app.js,style.css}`：左侧 `浏览` 新增 `🔔 追新订阅` 视图，支持查看全部订阅、直达详情 `找片源` 与一键 `取消订阅`。

- [x] **U2.3 `?scene=` 直达弹窗、剧照键盘切图与同步明细浮窗**
  - `apps/catalog-explorer/public/{app.js,style.css}`：支持 URL `?scene=<scene_id>` 启动自动弹出对应影片详情；弹窗剧照支持 `← / →` 键盘切图；点击同步状态胶囊可查看最近同步结果明细。

---

## Phase 3：8790 My Twitter 视觉匹配工作台效率与直达播放

- [x] **U3.1 原片 `PotPlayer` 核验与网盘定位（`sha1` 实时关联）**
  - `scripts/lib/mike-workbench.mjs`：
    - 从 `data/drive-state.sqlite` 按 `sha1`（优先 `My Twitter/` 活跃文件）为每个任务注入 `source_cloud_file`；
    - 新增 `POST /api/play-source`（同源校检 + `pikpak` CLI 获取 `play_url` 仅存服务端内存并拉起 PotPlayer）；
    - 前端渲染 `▶ PotPlayer 核验原片` 与 `📁 在 8792 定位原文件` 按钮。

- [x] **U3.2 吸顶对比工作区 + 候选卡片快捷操作按钮**
  - `scripts/lib/mike-workbench.mjs`：支持开启/折叠顶部对比吸顶条（保留当前焦点帧与判定按钮），并在每张候选卡片头增加 `✓ 确认(1)`、`✗ 否决`、`🔍 8791 补全` 快捷按钮。

- [x] **U3.3 侧栏三维归属速览芯片、`Precision-Max / Fast` 运行设置与 `?task=` 直达**
  - `scripts/lib/mike-workbench.mjs`：
    - 侧栏增加可点击的三维归属计数速览条（`本库命中 / 疑似漏录 / 外厂商业 / 业余碎片`）；
    - 运行设置增加 `Precision-Max / Fast` 模式切换与 `仅重跑当前任务筛选` 支持（`POST /api/run` 透传 `--fast` 与 `tasks` 至 `scripts/twitter-workbench-run.mjs`）；
    - 用户已标 `correct` 且已有云盘正片的任务将旧门禁告警折叠为可展开注记；支持 `?task=<task_id>` 直达选中。

---

## Phase 4：三端协同联动闭环与全量验收

- [x] **U4.1 三端双向精准直达锚点打通**
  - `8790 → 8791`：携带 `?scene=<scene_id>`（无确定 `scene_id` 时退回 `?q=`）；
  - `8791 → 8792`：详情中已匹配云盘文件时新增 `📂 在 8792 网盘管家定位`（`?q=<文件名>`）；
  - `8792 → 8790`：L3 覆盖卡片新增 `🎯 在 8790 核对原任务`（`?task=<task_id>`）。

- [x] **U4.2 自动化单测 + 实时三端联调与文档收口**
  - 补充 Node 回归用例覆盖 `8790`/`8791`/`8792` 所有新增 API 与 UI DOM；
  - 运行全部 Node + Python 测试、实时三端 HTTP + 浏览器无报错验收并更新 [ui-ux-v6-tracking.md](file:///d:/projects/PikPak/docs/plans/ui-ux-v6-tracking.md)。
