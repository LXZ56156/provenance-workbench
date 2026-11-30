# Cua-compatible bridge adapter（已完成）

- 状态：`complete_live_verified`
- 创建日期：2026-10-23
- 目标：让现有 `ImageSearchRunner` 在 Claude Code 中复用，通过 ChatGPT Edge 扩展 bridge 控制**用户真实的 Edge 会话**，恢复一键搜图的上传、采集、全图核验和关页能力。
- 非目标：不实现验证码绕过、不伪造浏览器指纹、不复制用户 profile、不读取 cookie、不操作用户已有标签页。
- 背景：agent-browser 新开自动化 Edge 实例会在 Lens 触发 reCAPTCHA；bridge 控制真实 Edge 会话时不触发。问题在浏览器实例，不在网络。

## 1. 方案

新增模块：

- `scripts/lib/codex-bridge-client.mjs`：MCP stdio 客户端，连接 `@delicious233/codex-browser-bridge`（`--profile full`）。
- `scripts/lib/cua-bridge-adapter.mjs`：实现 `ImageSearchRunner` 需要的 Cua 接口。
- `scripts/image-search-bridge.mjs`：一键 CLI，调用 `runner.runImage(metadata)`。
- `docs/tools/image-search-bridge.md`：安装、配置、运行和恢复说明。
- `tests/cua-bridge-adapter.test.mjs`：不依赖真实浏览器的单元测试。

## 2. Cua 接口映射

| Cua 调用 | bridge 工具 |
|---|---|
| `cua.listBrowsers` | `codex_get_info` → 单个 Edge extension |
| `cua.createBrowserTab` | `codex_create_tab` + `codex_nav_and_wait` |
| `cua.getTab` / `listTabs` | `codex_list_tabs`（只列本 session 拥有的 tab） |
| `tab.playwright.evaluate` | `codex_evaluate`（同步函数 + JSON 序列化） |
| `tab.playwright.locator` / `getByRole` | `codex_evaluate` 远程 DOM 查询 + `codex_find_element`/`codex_dom_click` |
| `tab.playwright.domSnapshot` | `codex_dom_snapshot` |
| `tab.playwright.waitForEvent('filechooser')` | 返回 `BridgeFileChooser` |
| `chooser.setFiles` | `codex_file_input`（`CODEX_BRIDGE_UPLOAD_BASE`） |
| `tab.click(point)` | `codex_evaluate` + `document.elementFromPoint` |

## 3. 安全与边界

1. 只使用 `codex_create_tab` 创建本项目 tab；不 claim 用户已有 tab。
2. 上传前把文件复制到专用 `CODEX_BRIDGE_UPLOAD_BASE`，校验 SHA-256、大小 ≤10 MB、扩展名和 magic bytes；源路径必须位于项目根目录内。
3. 不读取 cookie、不导出页面资源、不调用 `codex_user_tabs`（除非未来显式需要且单独授权）。
4. 遇到 captcha、policy、scope、expired 时按原样记录，不重试绕过。
5. bridge 是第三方 MIT 工具，拥有广泛浏览器权限；只在显式启用时使用，失败不自动切换 provider。
6. 每个 job 一个 bridge session/tab；结束调用 `codex_close_tab`，确认 tab 消失。

## 4. 验收

- [x] 单元测试覆盖：tab 创建、role 查询、evaluateAll、文件 staging、file chooser、关页。
- [x] 真实 Lens 冒烟：TW-0339 2s 帧（SHA `1b3983bc...2e344`）完成上传、采集、结果落盘。
- [x] 无 reCAPTCHA；若出现，记录并停止，不绕过。
- [x] 无遗留 tab；用户已有 tab 未被触碰。
- [x] `ImageSearchRunner` 与 `image_search_browser.mjs` 不改或只做最小兼容改动（仅新增可选 `skipEngines`）。
- [x] 0 云盘写入。

## 5. 进度

| 步骤 | 状态 | 证据 |
|---|---|---|
| bridge 上传冒烟（本地页面） | 完成 | `%TEMP%\codex-bridge-run-20261023\smoke-upload.mjs` 输出 |
| bridge 真实 Edge Lens 冒烟 | 完成 | `%TEMP%\codex-bridge-run-20261023\smoke-lens-bridge.mjs` 输出；无 captcha |
| bridge 客户端模块 | 完成 | `scripts/lib/codex-bridge-client.mjs` |
| Cua adapter 模块 | 完成 | `scripts/lib/cua-bridge-adapter.mjs` |
| CLI | 完成 | `scripts/image-search-bridge.mjs` |
| 单元测试 | 完成 | `tests/cua-bridge-adapter.test.mjs` 8/8 |
| 真实 runner 验收 | 完成 | `runs/tw0339-bridge-20261023-01/SUMMARY.md`；23 matches、full_frame_verified、14.8s、无 captcha、无遗留 tab |

## 6. 变更记录

- 2026-10-23：创建文档；完成 bridge 上传与真实 Lens 冒烟，确认不触发 reCAPTCHA。
- 2026-10-23：完成 client/adapter/CLI/单元测试；真实 `ImageSearchRunner` 验收通过（job `image-5d90efca97b9cbb7753f449461a57f8a`）。
