# Provenance Workbench V13.0 / V13.1 架构重构与性能优化总览（2026-12-02）

> 对应主分支提交区间：`3c3b384..73e75c6`（原特性分支 `feat/v13.0-workbench-overhaul` 已 fast-forward 合并至 `main`）。  
> 技术红线：零构建、零第三方 npm 依赖（纯 HTML/CSS/ESM + Node.js v24 内置模块 + 既有 Python 3.13 虚拟环境）；8790 默认 0 云盘写入；PikPak 签名 URL 与凭证绝不落盘、不写日志、不回传前端。

## 1. 五端服务拓扑与进程生命周期治理（M1）

- **并行极速冷启动**（`scripts/workspace-launch.mjs`、`scripts/lib/workspace-services.mjs`）：
  - 用单次批量 `netstat`（`findListeningPidsByPorts` / `inspectListeningPortsBatch`）替代逐端口串行探测，并并行拉起 `8789` + `8790–8793` 五端，冷启动从 ~12s 降至 **`0.62s`**。
  - 健康检查严格校验 `HTTP 200` 且返回 JSON `{ ok: true }`。
- **零孤儿进程看门狗**（`scripts/lib/process-watchdog.mjs`）：
  - 写入租约清单 `runs/.workspace-supervisor.json`；五端服务启动时均挂载 `startParentWatchdog()`，父进程关闭（含 Windows 控制台右上角 `X` / `CTRL_CLOSE_EVENT` / `Ctrl+C`）后子进程自动优雅退出；接管时先校验 `isOwnedProcess` 防误杀无关进程。
- **Windows 原子写与日志轮转**（`scripts/lib/fs-atomic.mjs`）：
  - `writeJsonAtomic` 内置 Windows `EPERM/EBUSY` 退避重试；服务日志 `runs/workspace-logs/*.log` 超过 5 MB 自动轮转截断。

## 2. 8789 统一保活壳层与 Protocol v2（M2）

- **彻底静态化**（`apps/studio-shell/public/{index.html,shell.css,shell.js,proxy-bridge.js}`）：移除内联模板拼接。
- **PostMessage Protocol v2**（`proto: 'studio-v2'`）：
  - 严格校验 `ev.origin === location.origin`；新增 `frame:ready` 握手与冷启动 `pendingDeepLinks` 队列，彻底解决冷启动跨端深链丢失。
  - `8789` 单点每 8 秒探活并广播 `services:status`，消除 4 个 iframe 重复轮询。
- **零 404 反向代理改写**（`apps/studio-shell/public/proxy-bridge.js`、`apps/studio-shell/server.mjs`）：
  - 统一改写 `fetch`、`XMLHttpRequest`、`EventSource`、`history.pushState/replaceState`、`HTMLImageElement.src`、`setAttribute`，以及 `Element.prototype.innerHTML` / `insertAdjacentHTML` 中的 `/media/` 与 `/api/` 路径（彻底消除 `8791` 详情弹窗破图 404）。
  - 对 `/api/*` 代理保留 `accept-encoding`，使上游 `gzip` 压缩直通浏览器。
- **共享 UI Kit 升级**（`apps/shared/ui-kit.{css,js}`）：
  - 响应式顶栏在 `1920×1080` / `1280×720` / `960×720` 三档零溢出不换行；服务全在线时自动隐藏冗余唤醒按钮。
  - 统一 `openBgTaskDrawer` 任务详情弹窗与双模式 `promptPikPakAuth`（浏览器 OAuth + 设备码一键复制）。

## 3. 8793 模块化与 8791 / 8792 同步闭环（M3–M4）

- **8793 任务与资源监视器前后端分离**（`apps/task-monitor/{server.mjs,public/{index.html,style.css,app.js}}`）：
  - 移除 `scripts/lib/task-monitor.mjs` 中 600+ 行硬编码 HTML，保留全部导出以兼容既有测试。
  - VLM 缓存统计改用原生 Node 24 `node:sqlite`；PowerShell 遥测探测支持 `pwsh -> powershell.exe` 降级与 `probe_warning` 提示；支持查看 `svc_8789..8793` 五服务日志及单服务重启；待办队列自动过滤已人工标注任务。
- **8791 零变化跳过重建与实时分段进度**（`apps/catalog-explorer/server.mjs`、`scripts/refresh-catalog-explorer.mjs`）：
  - 当 `new_scenes + downloaded_previews + updated_dates + healed === 0` 且非 `--force` 时自动跳过 `explorer.sqlite` 重建。
  - `syncState` 暴露真实 `[STAGE i/N]` 进度、实时日志流与心跳；`reloadExplorerDb` 采用备份安全的原子替换。
- **8792 异步目录同步与认证状态**（`apps/drive-manager/server.mjs`、`scripts/cloud-autopilot.mjs`、`scripts/lib/pikpak-cli.mjs`）：
  - `POST /api/sync-folder` 支持异步 Job 进度追踪与取消，完成后自动失效 `foldersCache`；顶层统一捕获 `isAuthError` 返回 `401 + auth_required: true`；顶栏常驻 `dmAuthPill` 认证状态胶囊；`checkPikPakAuth` 增加 30 秒内存缓存（支持 `?fresh=1` 穿透）。

## 4. V13.1 性能、安全与维护工具

| 优化项 | 核心实现 | 实测效果 |
|---|---|---|
| `8790 /api/results` | 多文件 `mtime` 缓存 + `zlib.gzipSync(level:4)` + `ETag/304`，所有 POST 结束前同步失效 | 热响应 **`3,383.6 ms → 58 ms`**，`304` 仅 **`9 ms`** |
| `8792 /api/browse` | `getBrowseMeta()` 基于 SQLite `data_version:total_changes` 缓存 `dupIds`/`sceneMap` | 热响应 **`98.6 ms → 32 ms`** |
| `8793 /api/pending` & `telemetry` | `mtime` 缓存 + `?since=<iso>` 增量历史拉取 | `/api/pending` **`157.7 ms → 16 ms`** |
| `8790` POST CSRF 防护 | `localPostAllowed` 统一拦截跨站浏览器 POST（覆盖 9 个原未设防路由） | 跨站请求返回 `403`，兼容 `8789` 代理与本地单测 |
| 安全磁盘清理 | 新增 `scripts/workspace-gc.mjs`（默认 `--dry-run`，严格保护活跃 DB/labels/current） | 实机安全释放 **`9,110.16 MB`**（44,038 文件，`failed=0`） |

## 5. 测试门禁

- **新增单测**：`tests/studio-v13-unit.test.mjs`（覆盖原子写、日志轮转、看门狗、设备码登录、8789 静态文件、8793 服务日志与标签过滤、8792 异步同步、8790 gzip/ETag/304 与 CSRF 403、`workspace-gc` 保护规则）。
- **新增真实 Edge CDP 端到端测试**：`tests/studio-v13-edge-e2e.test.mjs`（拉起真实 5 服务与 Edge，校验三档分辨率零溢出、双主题同步、跨端深链与返回面包屑、`8791` 弹窗 `0` 破图、`0` 本地 `4xx/5xx`、`8790 /api/results < 500ms`）。
- **回归基线**：14 个 Node 测试文件 100% 通过 + Python `pytest tests/` 137 passed, 1 skipped, 22 subtests passed。
