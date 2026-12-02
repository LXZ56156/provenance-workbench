# Provenance Workbench (V13) 全方位深度体检报告

- **体检日期**：2026-12-03（本地实测时间）
- **审计范围**：`D:\projects\PikPak`（V13 架构：`8789` 统一保活壳层 + `8790/8791/8792/8793` 四端本地 Web 工作台 + Python/Node 流水线 + SQLite 数据底座 + PikPak CLI）
- **安全红线遵守情况**：全程 **0 云盘写入**、**0 业务源码改动**（仅生成本报告）、**0 真实数据破坏**、**0 凭据/签名 URL 泄露**；测试结束已通过看门狗回收验证，无孤儿进程残留（`8789–8793` 监听数为 `0`），`%TEMP%` 临时脚本与截图已清理。

---

## 1. 执行摘要与健康评分卡

### 1.1 六大层级健康评分卡

| 层级 | 排查维度 | 健康状态 | 核心结论 |
|---|---|---|---|
| **层级一** | 源码静态深度体检、启动器与文档一致性 | **有隐患** | 所有 `.cmd` 均为纯 ASCII + CRLF；但 4 端 `POST /api/ui-prefs` 存在跨站 CSRF 缺口，8793 缓存键依赖目录 `mtime` 且含硬编码日期，`docs/status/my-twitter.md` 统计基线滞后（记录 `blocked_no_frames: 7`，实测 `results.json` 为 `4`） |
| **层级二** | SQLite 健康度与媒体/帧引用完整性 | **正常（小瑕疵）** | 4 个核心 SQLite 库 `PRAGMA quick_check = ok`；40,810 条 `scene_previews` 0 断链 0 空文件；275 项 `results.json`（含 21 个合集分段）0 断链、0 越界时间戳、0 重复帧；仅 `state/vlm_cache.sqlite` 存在 0 表残留空库及 4 项标签锁定口径差异 |
| **层级三** | 启动器、进程生命周期与 8789 壳层通信 | **有隐患** | `workspace-launch.mjs` 冷启动 **`0.80s`**，杀死主控后 4s 内看门狗彻底回收（0 孤儿）；但 `8791.log` 存在 `spawn python ENOENT` 历史报错，CDP 启动期曾捕获 `503 /proxy/8790/api/labels` 瞬态错误 |
| **层级四** | 真实 Edge (CDP) 全流程模拟与响应式排版 | **有隐患** | `Ctrl+K`（16 项）与 `Alt+1~4` 正常工作，JS 运行时异常为 `0`；但 **8792 在 `1280×720` 与 `960×720` 视口下操作按钮右边界溢出**（`right=1347/1093`），8791 首页存在 2 个 `src=""` 破图，8790 `liveRunBanner` 存在 `0% / 0s` 与侧栏 `100% / 8h 42m` 口径分裂 |
| **层级五** | 接口性能压测、安全与磁盘治理审计 | **存在严重缺陷** | **4 端 `POST /api/ui-prefs` 跨站请求返回 `200`**（未拦 CSRF）；**8791 `/api/search?q=R%26B` 返回 `HTTP 500`**（FTS5 未过滤 `&`）；`8790 /api/results` 冷响应 **`3120 ms`**；`workspace-gc.mjs` 保护正则误写为 `^project\.json$` |
| **层级六** | 自动化测试基线与覆盖盲区 | **有隐患** | Pytest **`130 passed, 8 skipped`**（`42.78s`）；Node 测试 **`570 pass / 3 fail`**（`129.65s`），且 `studio-v13-edge-e2e.test.mjs` 会硬编码抢占并误杀在线 `8790` 服务 |

### 1.2 核心实测数据总览

| 指标项 | 实测数值 | 备注 |
|---|---|---|
| 五端冷启动耗时 (`workspace-launch.mjs`) | **`0.80 s`** | 就绪顺序：`8790 → 8793 → 8792 → 8789 → 8791` |
| 主控终止后残留监听端口 (`8789–8793`) | **`0`** | 杀死主控 PID 后 4s 实测 `netstat` 无残留 |
| `8790 /api/results` 响应 | 冷 **`3120 ms`** / 热 304 **`2.4 ms`** | 载荷 `1,302,281 B`（已启用 `gzip` + `ETag`） |
| `8791 /api/search?scope=mike&page=1` | 冷 **`9.9 ms`** / 热 **`9.4 ms`** | 载荷 `77,317 B`（未启用 `gzip` / `ETag`） |
| `8791 /api/search?scope=mike&q=R%26B` | **`HTTP 500`**（`2.0 ms`） | `fts5: syntax error near "&"` |
| `8792 /api/overview` / `/api/dedup` / `/api/browse` | `109.6 ms` / `92.8 ms` / `30.7 ms` | `/api/dedup` 载荷 `297,344 B`（未压缩） |
| `8792 /api/pikpak-auth/status` | 冷 **`1144.4 ms`** / 热 **`0.7 ms`** | 30s 内存缓存生效 |
| `8793 /api/telemetry` / `/api/pending` | `16.0 ms` / `7.9 ms` | `/api/telemetry` 全量载荷 `231,813 B`（支持 `?since=` 增量） |
| SQLite 底座规模与健康度 | 4 库全部 `quick_check=ok` | `catalog` 109.75 MB · `explorer` 82.54 MB · `drive-state` 35.78 MB · `vlm_cache` 10.90 MB |
| 媒体与帧引用断链数 | **`0`** | `40,810` 条 `scene_previews` + `275` 项 `results.json`（含 `21` 合集）全检通过 |
| Edge CDP 捕获异常 (`8789` 壳层全流程) | JS 异常 `0` · Console 错误 `1` · HTTP>=400 `1` | 瞬态 `503 /proxy/8790/api/labels` |
| Edge CDP 破图数 (`naturalWidth === 0`) | 8791 首页 **`2`** 个（`src=""` 占位） | 其余 8790/8792/8793 为 `0`；8791 详情弹窗 `8` 张剧照 `0` 破图 |
| Edge CDP 右边界溢出 (`1280×720` & `960×720`) | 8792 分别为 **`79`** / **`108`** 个元素 | `.open-folder-btn` 与 `.badge.muted` 溢出视口右边界 |
| Node 测试套件 (`node --test tests/*.test.mjs`) | **`570 pass / 3 fail`**（`129.65 s`） | `image-search-integration`、`real-edge-e2e`、`studio-v13-edge-e2e` 失败 |
| Python 测试套件 (`pytest tests/ -q`) | **`130 passed, 8 skipped`**（`42.78 s`） | `22 subtests passed` |

---

## 2. 问题总表（按 P0 → P1 → P2 → P3 排序）

| ID | 级别 | 所属层级 | 标题 | 影响范围 |
|---|---|---|---|---|
| `P0-01` | **P0** | 安全 / 静态 | 四端 `POST /api/ui-prefs` 绕过同源/CSRF 防护 | `8790 / 8791 / 8792 / 8793` |
| `P0-02` | **P0** | 后端 / 数据 | 8791 FTS5 搜索未转义 `&` 等运算符导致 HTTP 500 | `8791` `/api/search` |
| `P1-01` | **P1** | 响应式排版 | 8792 网盘管家在 `1280×720` 与 `960×720` 下操作列右边界溢出 | `8792` 浏览表格 |
| `P1-02` | **P1** | 后端 / 进程 | 8791 后台拉新/同步链路触发 `spawn python ENOENT` | `8791` `--auto-sync` / `sync-latest` |
| `P1-03` | **P1** | 状态一致性 | 8790 顶部 `liveRunBanner` 与左侧栏阶段进度/耗时显示分裂 | `8790` 运行横幅与侧栏 |
| `P1-04` | **P1** | 测试基线 | Node 自动化测试 3 项失败且 E2E 测试会误杀在线 `8790` 服务 | `tests/*.test.mjs` |
| `P1-05` | **P1** | 性能 | `8790 /api/results` 冷响应达 `3120 ms`（同步遍历大量 JSON 与磁盘 stat） | `8790` 首屏加载 |
| `P2-01` | **P2** | 媒体 / DOM | 8791 首页存在 2 个 `src=""` 占位图片导致 `naturalWidth === 0` | `8791` 详情/灯箱占位 `<img>` |
| `P2-02` | **P2** | 后端 / 缓存 | 8793 `pendingCache` 依赖目录 `mtime`、硬编码日期且文件句柄缺少 `finally` | `8793` `task-monitor.mjs` |
| `P2-03` | **P2** | 壳层 / 代理 | 8789 代理在冷加载期偶发 `503 /proxy/8790/api/labels` 且静态正则匹配偏窄 | `8789` `studio-shell` |
| `P2-04` | **P2** | 数据 / GC | `workspace-gc.mjs` 保护正则路径漏前缀、存在空库 `state/vlm_cache.sqlite` | `workspace-gc.mjs` / `state/` |
| `P2-05` | **P2** | 文档 / 口径 | `docs/status/my-twitter.md` 基线数字滞后，4 项已标 `correct` 任务未置 `user_locked` | 文档与 `results.json` |
| `P3-01` | **P3** | 性能 / 传输 | 8791/8792/8793 大载荷 JSON 接口（最高 297 KB）未启用 `gzip` / `ETag` | `8791 / 8792 / 8793` |
| `P3-02` | **P3** | 数据规范 | `drive-state.sqlite` 存在 93 条 `trashed=1` 但路径未归入 `_trash/` 的记录 | `data/drive-state.sqlite` |

---

## 3. 逐项问题详情卡片

### [P0-01] 四端 `POST /api/ui-prefs` 绕过同源/CSRF 防护
- **影响范围**：`8790`（`scripts/lib/mike-workbench.mjs:733`）、`8791`（`apps/catalog-explorer/server.mjs:1942`）、`8792`（`apps/drive-manager/server.mjs:1101`）、`8793`（`scripts/lib/task-monitor.mjs:717`）、共享处理函数（`scripts/lib/workspace-services.mjs:222`）
- **复现步骤与实测证据**：
  1. 向四个端口分别发送跨站伪造请求：`POST /api/ui-prefs`，请求头携带 `Origin: https://evil.example` 与 `Sec-Fetch-Site: cross-site`。
  2. **实测返回**：`8790/8791/8792/8793` 全部返回 `HTTP 200`（`{"ok":true,"theme":"dark","updated_at":"..."}`），并写穿 `data/ui-prefs.json`。作为对比，同批次测试的 `/api/ensure-services`、`/api/label`、`/api/cloud/verify`、`/api/pikpak-auth/login`、`/api/profile` 均正确拦截并返回 `HTTP 403`。
- **根因分析**：四个服务端均在各自的 `localWriteAllowed` / `localPostAllowed` 检查之前直接调用了 `handleUiPrefsRequest(root, req, res, pathname)`，而 `workspace-services.mjs:222` 的 `handleUiPrefsRequest` 内部未校验 `Origin`、`Host` 与 `Sec-Fetch-Site`。
- **建议修复方案**：在 `scripts/lib/workspace-services.mjs` 中为 `handleUiPrefsRequest` 增加可选参数 `{ localWriteAllowed }` 并在函数内直接对 `POST` 执行环回与同源校验（校验 `Host` 为 `127.0.0.1|localhost`、`Origin` 主机名一致、`Sec-Fetch-Site` 为 `same-origin|none` 或缺省），非同源直接返回 `403`。
- **验收标准**：跨站 `Origin: https://evil.example` + `Sec-Fetch-Site: cross-site` 请求四端 `POST /api/ui-prefs` 均返回 `HTTP 403`，同源主题切换保持 `HTTP 200`。

### [P0-02] 8791 FTS5 搜索未转义 `&` 等运算符导致 HTTP 500
- **影响范围**：`8791` Mike 片库检索（`apps/catalog-explorer/server.mjs:214-257`）
- **复现步骤与实测证据**：
  1. 查询历史日志 `runs/workspace-logs/8791.log` 可见 `Error: fts5: syntax error near "&"`（`code: 'ERR_SQLITE_ERROR'`）。
  2. **实测**：请求 `GET http://127.0.0.1:8791/api/search?scope=mike&q=R%26B`，`2.0 ms` 返回 `HTTP 500`：`{"error":"fts5: syntax error near \"&\""}`。
- **根因分析**：`cleanFtsToken`（`server.mjs:214`）仅替换 `["'^*:()\[\]{}]`，未清洗或用双引号包裹包含 `&`、`|`、`+`、`@`、`#` 等 SQLite FTS5 保留符号的普通分词，导致拼接进 `MATCH` 表达式时触发 SQL 语法错误。
- **建议修复方案**：在 `cleanFtsToken` 中剥离或规范化 FTS5 非词法符号（或对非前缀通配的普通 token 使用双引号安全包裹），同时在 `searchHandler` 中对 FTS5 查询捕获 `ERR_SQLITE_ERROR` 并降级为安全的 `LIKE` 模糊检索。
- **验收标准**：搜索 `R&B`、`A/B`、`C++`、`foo|bar` 等特殊字符均返回 `HTTP 200`，`8791.log` 无 `ERR_SQLITE_ERROR`。

### [P1-01] 8792 网盘管家在 `1280×720` 与 `960×720` 下操作列右边界溢出
- **影响范围**：`8792` 网盘管家浏览页（`apps/drive-manager/public/{style.css,app.js}`）
- **复现步骤与实测证据**：
  1. 在 Edge CDP `1280×720` 与 `960×720`（深/浅双主题）下访问 `8792` 浏览页。
  2. **实测 DOM 指标**：`1280×720` 下共有 **`79`** 个元素超出视口右边界（典型样本：`button.btn.small.secondary.open-folder-btn` 的 `right = 1347 > 1280`）；`960×720` 下共有 **`108`** 个元素溢出（`open-folder-btn` `right = 1093 > 960`，`span.badge.muted` `right = 971 > 960`）。
- **根因分析**：`8792` 文件列表表格列宽与操作按钮组在窄屏/中屏下未做响应式折叠或横向滚动容器约束，导致行末按钮冲出右侧视口。
- **建议修复方案**：为 `8792` 表格外层容器明确设置 `overflow-x: auto; max-width: 100%`，并在 `@media (max-width: 1320px)` 下压缩次要列宽或合并行末操作按钮（纯 CSS/原生 JS 调整，零第三方依赖）。
- **验收标准**：在 `1280×720` 与 `960×720` 视口下，CDP 检测 `8792` 视口右边界溢出元素数为 `0`。

### [P1-02] 8791 后台拉新/同步链路触发 `spawn python ENOENT`
- **影响范围**：`8791` `--auto-sync` 与 `/api/catalog/sync-latest`（`apps/catalog-explorer/server.mjs`、`scripts/refresh-catalog-explorer.mjs`）
- **复现步骤与实测证据**：
  1. 检查 `runs/workspace-logs/8791.log`，发现多条历史错误：`[sync-latest async] spawn python ENOENT` 与 `[auto-sync] ... refresh-catalog-explorer.mjs exit 1: failed to start python: spawnSync python ENOENT`。
- **根因分析**：子进程直接写死调用 `python`（依赖系统 `PATH`），而本机 Windows 环境中部分脚本或父环境未注入 Python 路径，未使用项目中已有的 `resolvePythonExecutable()`（`scripts/lib/workspace-services.mjs:249`）或 `.venv-vision/Scripts/python.exe`。
- **建议修复方案**：在 `catalog-explorer/server.mjs` 与 `refresh-catalog-explorer.mjs` 中统一复用 `resolvePythonExecutable({ requiredModules: [...] })` 或优先探测 `.venv-vision/Scripts/python.exe`。
- **验收标准**：重启 `8791 --auto-sync` 与手动点击「同步最新片库」时，`8791.log` 不再出现 `spawn python ENOENT`。

### [P1-03] 8790 顶部 `liveRunBanner` 与左侧栏阶段进度/耗时显示分裂
- **影响范围**：`8790` 前端状态横幅与侧栏（`apps/mike-workbench/public/app.js`）
- **复现步骤与实测证据**：
  1. 在 Edge CDP 访问 `8790`（当前最近一次流水线为中断态 `audit-wave3-b1-20261202`）。
  2. **实测渲染文本**：左侧栏 `runControlsDetails` 显示 `全自动链路已中断（可点继续） · 0s · ... 匹配暂停 100% · 8h 42m`；而顶部 `liveRunBanner` 显示 `全自动链路 · 已中断（可点继续） (0%) ... 已耗时 0s`，两者进度百分比（`0%` vs `100%`）与耗时（`0s` vs `8h 42m`）不一致。
- **根因分析**：`liveRunBanner` 与 `runControlsDetails` 分别按不同字段/兜底逻辑计算总进度与耗时（当主进程中断后 `run_state` 顶层耗时未回填或仅读取阶段内耗时，导致横幅回退为 `0% / 0s`）。
- **建议修复方案**：抽取统一的 `computeRunSummary(runState, batchState)` 纯函数，统一供左侧栏、`liveRunBanner` 与上报给 8789 壳层的 `reportBgTask` 消费。
- **验收标准**：任意运行/暂停/中断/完成状态下，8790 侧栏、顶部横幅与 8789 任务胶囊的百分比与耗时 100% 一致。

### [P1-04] Node 自动化测试 3 项失败且 E2E 测试会误杀在线 `8790` 服务
- **影响范围**：`tests/image-search-integration.test.mjs`、`tests/real-edge-e2e.test.mjs`、`tests/studio-v13-edge-e2e.test.mjs`
- **复现步骤与实测证据**：
  1. 执行 `node --test tests/*.test.mjs`，实测 `573` 项中 `570` 通过、`3` 失败（耗时 `129.65 s`）：
     - `tests/image-search-integration.test.mjs:168`：`21 !== 20`（`FIXTURE-2.png` 被重复提交 2 次）。
     - `tests/real-edge-e2e.test.mjs:14`：`TW-0007` 4s 分段专属抽帧期望 `4` 张，实际 `2` 张（`2 !== 4`）。
     - `tests/studio-v13-edge-e2e.test.mjs:27`：触发 `Failed to load resource: 503 (Service Unavailable)`。
  2. **副作用实测**：运行全量 Node 测试前 `8790`（PID 56236）在线；测试结束后 `8790` 端口变为未监听。原因是 `studio-v13-edge-e2e.test.mjs:46` 硬编码以 `--port 8790` 启动 `scripts/twitter-match-launch.mjs`，触发其 `EADDRINUSE` 强杀旧进程逻辑（`twitter-match-launch.mjs:63`），测试结束回收子进程后导致生产 `8790` 掉线。
- **根因分析**：E2E 测试未分配独立随机端口（如 `18789–18793`）且硬编码抢占生产端口；图搜集成测试存在并发窗口下的重复提交竞态；`real-edge-e2e.test.mjs` 断言与当前 `TW-0007` 真实分段帧数（2 张）已漂移。
- **建议修复方案**：E2E 测试改用环境变量注入临时端口（`STUDIO_SHELL_PORT=0` 或动态空闲端口）；排查 `image-search-integration.test.mjs` 并发去重锁；同步更新或使用 fixture 数据固定 `real-edge-e2e.test.mjs` 的 `TW-0007` 断言。
- **验收标准**：`node --test tests/*.test.mjs` 全部通过（0 fail），且执行期间不中断正在运行的 `8789–8793` 工作台。

### [P1-05] `8790 /api/results` 冷响应达 `3120 ms`
- **影响范围**：`8790` 后端（`scripts/lib/mike-workbench.mjs:115-330` `attachExternalData`）
- **复现步骤与实测证据**：
  1. 服务启动后首次请求 `GET http://127.0.0.1:8790/api/results`，实测冷响应耗时 **`3120 ms`**（返回 `1,302,281 B` gzip）；随后携带 `If-None-Match` 热请求返回 `304` 仅 **`2.4 ms`**。
- **根因分析**：`attachExternalData` 在首次请求时同步执行：打开并查询 `catalog.sqlite`、`drive-state.sqlite`、解析 `results.json`、遍历 275 个任务的 `research/items/<ID>/*.json` 与 `labels/*.json`，并对数千条路径同步调用 `fs.existsSync`。
- **建议修复方案**：在 `createMikeWorkbenchServer` 启动监听后异步预热一次 `getResultsPayload()`，并将 `results.json` 中路径存在性校验改为批量异步或惰性校验。
- **验收标准**：服务就绪后用户首屏请求 `/api/results` 延迟 `< 150 ms`。

### [P2-01] 8791 首页存在 2 个 `src=""` 占位图片导致 `naturalWidth === 0`
- **影响范围**：`8791` 前端静态模板（`apps/catalog-explorer/public/index.html`）
- **复现步骤与实测证据**：
  1. Edge CDP 打开 `8791` 首页，检测全部 `<img>`：`brokenImgs = 2`。
  2. 定向排查输出：`[{"src":"","alt":"","cls":"","card":null},{"src":"","alt":"","cls":"","card":null}]`（详情页内 8 张真实剧照全部正常，`brokenModalImgs = 0`）。
- **根因分析**：隐藏弹窗/灯箱内的占位 `<img>` 初始化写了 `src=""`，浏览器按空 URL 解析触发破图状态。
- **建议修复方案**：移除初始空 `src=""` 属性（未打开时仅在 JS 赋值真实 URL 时设置 `src`，关闭时 `removeAttribute('src')`）。
- **验收标准**：`8791` 首页及详情页全周期 `[...document.querySelectorAll('img')].filter(i => i.complete && i.naturalWidth === 0).length === 0`。

### [P2-02] 8793 `pendingCache` 依赖目录 `mtime`、硬编码日期且文件句柄缺少 `finally`
- **影响范围**：`8793` 后端（`scripts/lib/task-monitor.mjs:205, 425, 699`）
- **复现步骤与实测证据**：
  1. 代码审计发现三处隐患：`line 699` 使用 `statSig(path.join(root, 'data', 'twitter-match', 'labels'))` 作为缓存键（Windows NTFS 原地覆盖已有 `.json` 文件不会更新父目录 `mtimeMs`）；`line 425` 硬编码了 `if (!upd || upd < '2026-11-29')` 作为旧管线待重跑截止日；`line 205` `readLogTail` 的 `fs.openSync` / `fs.readSync` / `fs.closeSync` 未包裹 `try...finally`。
- **根因分析**：Windows 文件系统特性差异与早期迭代遗留的硬编码阈值。
- **建议修复方案**：`pendingCache` 增加 5s TTL 或扫描子文件最新 `mtime`；将 `'2026-11-29'` 提取为可配置参数或基于最近一次全量基线时间戳计算；`readLogTail` 用 `try...finally { fs.closeSync(fd); }` 保护。
- **验收标准**：原地修改单个 label 文件后 5s 内 `/api/pending` 返回最新统计；`readLogTail` 异常时不泄漏 fd。

### [P2-03] 8789 代理在冷加载期偶发 `503 /proxy/8790/api/labels`
- **影响范围**：`8789` 壳层代理（`apps/studio-shell/server.mjs:78-140`）
- **复现步骤与实测证据**：
  1. CDP 全流程首次加载 `8789` 时捕获 `1` 条网络错误与控制台错误：`503 http://127.0.0.1:8789/proxy/8790/api/labels`（随后单点重测 `/proxy/8790/api/labels` 恢复 `HTTP 200`）。
  2. 另外静态审计发现 `server.mjs:122` 仅重写双引号 `href="/(shared|style.css|app.js|favicon.ico)`，对单引号或其它根路径资源不会改写。
- **根因分析**：8790 冷加载首屏并发请求 `/api/results`（3.1s）与 `/api/labels` 时上游短时未及时响应或被取消触发了代理 `error` 分支返回 503。
- **建议修复方案**：在 `proxyRequest` 中对幂等 `GET /api/*` 连接被拒/reset 增加 1 次 150ms 短退避重试，并放宽 HTML 静态路径正则同时支持单双引号。
- **验收标准**：`8789` 冷启动加载四端过程中 `Network.responseReceived` `status >= 400` 数量为 `0`。

### [P2-04] `workspace-gc.mjs` 保护正则漏前缀且存在残留空库 `state/vlm_cache.sqlite`
- **影响范围**：`scripts/workspace-gc.mjs:31`、`state/vlm_cache.sqlite`
- **复现步骤与实测证据**：
  1. `node scripts/workspace-gc.mjs`（Dry-Run）当前输出 `candidates=0 files=0 reclaimable=0 MB`，但静态检查发现 `PROTECTED_PATTERNS` 第 31 行为 `/^project\.json$/i`，缺少 `state/` 前缀（实际文件为 `state/project.json`）。
  2. SQLite 体检发现根目录下存在 `state/vlm_cache.sqlite`（`0.00 MB`，`tables: {}` 空库），而真实缓存库在 `state/vlm-cache/vlm_cache.sqlite`（`10.90 MB`，`3666` 行）。
- **根因分析**：目录重构后遗留的旧路径正则与空库占位文件。
- **建议修复方案**：将保护正则修正为 `/^state\/project\.json$/i`，并确认无旧脚本引用后清理空库 `state/vlm_cache.sqlite`。
- **验收标准**：`workspace-gc` 单测新增 `state/project.json` 保护用例并通过。

### [P2-05] `docs/status/my-twitter.md` 基线数字滞后与 4 项标签锁口径差异
- **影响范围**：`docs/status/my-twitter.md:30`、`runs/twitter-match-current/results.json`
- **复现步骤与实测证据**：
  1. `docs/status/my-twitter.md` 记录 `blocked_no_frames: 7`，但实测 `results.json` 与 `8793 /api/pending` 均为 `4`（`TW-0495, TW-0496, TW-0497, TW-0516`）。
  2. `data/twitter-match/labels/` 中有 `46` 个 `correct` 标签，其中 `4` 项（`TW-0011, TW-0170, TW-0429, TW-0441`）在 `results.json` 中仍标记为 `needs_review` 且 `user_locked` 为空（8793 待办已通过读取 `labels/` 正确过滤它们）。
- **根因分析**：`results.json` 重新生成或部分标签写入后未同步刷新文档基线及 `user_locked` 标记。
- **建议修复方案**：更新 `docs/status/my-twitter.md` 基线表数字，并在下轮结果合并时确保 `labels/*.json` 的 `correct` 结论同步回写 `user_locked: true`。
- **验收标准**：文档、`results.json`、`8790` 与 `8793` 四处统计口径完全一致。

### [P3-01] 8791/8792/8793 大载荷 JSON 接口未启用 `gzip` / `ETag`
- **影响范围**：`8791 /api/search`（77 KB）、`8791 /api/facets`（94 KB）、`8792 /api/dedup`（297 KB）、`8793 /api/telemetry`（232 KB）
- **实测证据**：`audit_api_perf_sec` 实测上述接口 `enc=null, etag=false`，每次轮询或切换 Tab 均传输未压缩 JSON。
- **建议修复方案**：将 `8790` 已验证稳定的 `zlib.gzipSync`（>16 KB 且请求头含 `gzip`）复用至 `workspace-services.mjs` 共享响应工具中。
- **验收标准**：大载荷 JSON 响应携带 `content-encoding: gzip`，传输体积下降 70%+。

### [P3-02] `drive-state.sqlite` 存在 93 条 `trashed=1` 但路径未归入 `_trash/` 的记录
- **影响范围**：`data/drive-state.sqlite`（`cloud_files` 表）
- **实测证据**：只读查询 `SELECT COUNT(*) FROM cloud_files WHERE path NOT LIKE '_trash/%' AND trashed = 1` 返回 `93`（`scene_cloud` 孤儿引用为 `0`、`trashed=1` 映射为 `0`）。
- **建议修复方案**：在 `syncLiveCloudTree` 增量对账时核查这部分条目是否已在云端移入系统回收站或需统一标记说明，避免网盘统计与路径视图产生理解偏差。
- **验收标准**：`cloud_files` 中 `trashed=1` 记录的路径来源在文档或 UI 中有明确区分。

---

## 4. 系统性可做优化建议（非 Bug 类 · 收益/成本四象限）

### 4.1 高收益 / 低成本（Quick Wins，优先落地）
1. **抽取统一 HTTP/JSON/CSRF 共享中间件 (`scripts/lib/workspace-services.mjs`)**：当前 `localWriteAllowed`、`readJsonBody`、静态文件服务与 `gzip + ETag` 在 5 个服务中各自实现了一遍；收拢为共享工具可一次性消灭 `/api/ui-prefs` 漏校 CSRF 与大载荷未压缩问题。
2. **8790 `/api/results` 启动异步预热**：在 `createMikeWorkbenchServer` 监听后立即后台预热 `attachExternalData`，将用户首屏冷等待从 `3.12 s` 降至 `< 100 ms`。
3. **E2E 测试端口隔离**：`studio-v13-edge-e2e.test.mjs` 与 `real-edge-e2e.test.mjs` 统一使用动态空闲端口（`18789–18793` 或 `port: 0`），彻底避免测试误杀正在运行的生产工作台。

### 4.2 高收益 / 中高成本（Strategic Improvements）
1. **四端运行态单一事实源**：将 8790 侧栏、8790 顶部 `liveRunBanner`、8789 后台胶囊与 8793 任务监视器的状态计算逻辑统一为共享纯函数（`run_state` + `batch_state`），消除“中断态进度百分比与耗时分裂”。
2. **8792 浏览表窄屏响应式与虚拟列表**：针对 `1280×720` / `960×720` 溢出问题，为表格增加横向滚动隔离与次要列折叠；大目录（>500 条）可引入原生轻量分页/增量渲染减少重排。

### 4.3 低收益 / 低成本（Hygiene & Polish）
1. **清理空库与过时文档数字**：移除无表空库 `state/vlm_cache.sqlite`，更新 `docs/status/my-twitter.md` 中的 275 项分布基线，保持文档与实测一致。
2. **消除 `8791` 隐藏占位图 `src=""`**：避免浏览器发起无意义的空 `src` 解析并保持 `naturalWidth === 0` 巡检指标纯净。

### 4.4 暂不建议（低收益 / 高成本）
- **引入前端构建工具或第三方 UI 框架**：当前零构建、原生 JS + `ui-kit.css` 冷启动仅 `0.80 s`，维护成本低，引入打包器会违背零依赖红线且得不偿失。

---

## 5. 测试盲区盘点与分期整改路线图

### 5.1 本次审计暴露的自动化测试盲区
1. **安全盲区**：现有单测只测了 `/api/label`、`/api/cloud/verify` 等业务路由的 CSRF，漏测了共享挂载的 `POST /api/ui-prefs`。
2. **输入边界盲区**：`8791` 搜索单测未覆盖 FTS5 保留运算符（`&`、`|`、`+`）输入，导致线上 500 潜伏。
3. **跨视口溢出盲区**：`studio-v13-edge-e2e.test.mjs` 仅校验 `documentElement.scrollWidth <= clientWidth`，未校验内部横向容器被 `overflow` 遮挡后子按钮溢出右边界（导致 `8792` `79/108` 个按钮溢出逃逸）。
4. **破图与端口冲突盲区**：未将 `naturalWidth === 0` 全页巡检及“测试进程不抢占 8789–8793”纳入门禁。

### 5.2 分期整改路线图

- **Wave 1 — 止血与安全修复（优先）**
  1. 修复 `[P0-01]`：在 `workspace-services.mjs` 的 `handleUiPrefsRequest` 内强制执行环回 + 同源 CSRF 校验（4 端联动生效）。
  2. 修复 `[P0-02]`：强化 `8791` `cleanFtsToken` 运算符转义与 `ERR_SQLITE_ERROR` 降级兜底。
  3. 修复 `[P1-02]`：`8791` 同步脚本改用 `resolvePythonExecutable()` 消除 `spawn python ENOENT`。
  4. 修复 `[P2-04]`：`workspace-gc.mjs` 修正 `^state\/project\.json$`。

- **Wave 2 — 体验、排版与状态一致性**
  1. 修复 `[P1-01]`：`8792` 浏览表格在 `1280×720` / `960×720` 下消除右边界溢出。
  2. 修复 `[P1-03]` & `[P2-05]`：统一 `8790` 顶部横幅与侧栏的进度/耗时计算，同步 4 项已标 `correct` 任务的 `user_locked` 与文档基线。
  3. 修复 `[P2-01]` & `[P2-02]`：清除 `8791` 空 `src=""` 破图，修复 `8793` `pendingCache` 键、硬编码日期与 `readLogTail` 句柄保护。

- **Wave 3 — 性能与自动化测试门禁**
  1. 修复 `[P1-05]` & `[P3-01]`：为 `8790 /api/results` 增加启动异步预热，为 `8791/8792/8793` 大载荷 JSON 统一启用共享 `gzip`。
  2. 修复 `[P1-04]` & `[P2-03]`：隔离 E2E 测试端口（不抢占生产 `8789–8793`），修复 `image-search-integration.test.mjs` 重复提交竞态与 `real-edge-e2e.test.mjs` 分段帧断言，并在 CDP 门禁中新增 CSRF、FTS5 特殊字符、子元素右边界溢出与 `naturalWidth === 0` 断言。

---

## 6. 整改闭环与实机验收记录（2026-12-03）

本报告中的 **Wave 1 → Wave 2 → Wave 3** 全部修复项及实机运行期发现的 `8793` 续跑 / 双批跑冲突问题已全部落地并合入 `main`：

- **Wave 1–3 主修复**（提交 `40e2af3`）：
  - `[P0-01]` 四端 `POST /api/ui-prefs` 环回与同源 CSRF 403 校验（`workspace-services.mjs` + 四端服务端）。
  - `[P0-02]` `8791` FTS5 特殊字符清洗/双引号包裹 + `ERR_SQLITE_ERROR` `LIKE` 降级兜底。
  - `[P1-01]` `8792` 浏览表 `table-layout: fixed` + 响应式列宽收紧，消除 `1280×720` / `960×720` 右边界溢出。
  - `[P1-02]` `resolvePythonExecutable()` 优先探测 `.venv-vision/Scripts/python.exe`。
  - `[P1-03]` `8790` 抽取共享 `computeRunSummary()`，统一侧栏、顶部横幅与壳层进度/耗时口径。
  - `[P1-04]` `WorkflowStore.locked()` 增加进程内 FIFO 队列修复 20 并发重复提交竞态；E2E 改为动态空闲端口并补齐 CSRF、FTS5、`naturalWidth === 0`、1280/960 子元素溢出门禁。
  - `[P1-05]` & `[P3-01]` `8790 /api/results` 启动异步预热（实测 `62 ms`）；共享 `sendJsonCompressed` 接入 `8791 /api/search|facets`、`8792 /api/dedup`、`8793 /api/telemetry`。
  - `[P2-01]` `8791` 移除空 `src=""` 占位 `<img>`，改为按需挂载并在关闭灯箱/速览时卸载。
  - `[P2-02]` `8793` `readLogTail` `try...finally` 关闭 `fd`、`pendingCache` 扫描 `labels/*.json` + 5s TTL、移除 `'2026-11-29'` 硬编码。
  - `[P2-03]` `8789` 幂等 `GET /api/*` 150ms 短退避重试 + 单双引号静态路径改写 + `STUDIO_PORT_MAP` 测试隔离。
  - `[P2-04]` `workspace-gc.mjs` 修正 `/^state\/project\.json$/i`，清理 0 字节空库 `state/vlm_cache.sqlite`。
  - `[P2-05]` 同步 `docs/status/my-twitter.md` 275 项实测基线；`twitter-match-batch.py` 补齐 `user_locked: true` 回写。
- **续跑与启动器并发加固**（提交 `a15296e`、`4687db5`）：
  - 收窄 `twitter-workbench-run.mjs` 的 `SCAN_MISSING` 检查至仅 `ingest` 阶段；`8793 /api/resume` 捕获启动期 350ms 秒退并透传错误码；`8790 /api/resume` 保留 `target_tasks`。
  - `workspace-launch.mjs` 默认向 `8790` 传入 `--no-batch`，杜绝自启后台批跑与 `8793` 续跑并发撞车；`8793` `parseLiveProgress` 仅解析最后一段 `--- <timestamp> ---` 之后的本轮日志。
- **最终实机验收数据**：
  - `node --test tests/*.test.mjs`：**573 pass / 0 fail**（在线 `8789–8793` 零中断）。
  - `pytest tests/ -q`：**130 passed, 8 skipped, 22 subtests passed**（0 fail）。
  - 真实 Edge CDP（`1920×1080` / `1280×720` / `960×720` × 深浅双主题，24 组合）：控制台/网络/JS 报错 **`0`**、破图 **`0`**、视口右边界溢出 **`0`**；四端 CSRF 均返回 **`403`**；`8791 /api/search?q=R%26B` 返回 **`200`**；`8790 /api/results` 预热响应 **`62 ms`**。
