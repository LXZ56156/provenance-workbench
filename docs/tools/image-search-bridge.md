# 真实 Edge 一键搜图（bridge）

用 ChatGPT Edge 扩展的 `codex-browser-use` 管道控制**用户现有的 Edge 会话**，让 `ImageSearchRunner` 恢复上传、采集、全图核验和关页能力。不新开自动化浏览器实例，不复制 profile，不读取 cookie，不绕过 captcha/policy。

## 前提

- Windows；ChatGPT 桌面端已登录并连接 Edge 扩展（`codex-browser-use` 管道存在）。
- 本机已安装 `@delicious233/codex-browser-bridge` 2.0.0（MIT）：
  - 默认路径：`%LOCALAPPDATA%\PikPakTools\codex-browser-bridge\node_modules\@delicious233\codex-browser-bridge\bin\codex-browser-bridge.exe`
  - 或设置 `CODEX_BRIDGE_BIN` 指向 bridge 可执行文件。
- 同一时间只保留一组项目本地 bridge 实例；Claude Code 会话的 MCP bridge 与图搜各自独立，旧会话残留实例应先清理，避免多个实例争用同一扩展管道。
- 上传目录由 CLI 自动设为 `runs/image-search-bridge-uploads`；文件会按 SHA-256 内容寻址复制进去，并校验大小 ≤10 MB、扩展名与 magic bytes。

## 用法

先准备 metadata JSON：

```json
{
  "path": "reports/execution-2026-10-12/twitter-wave1005-frames-tw0339/TW0339-0002s.png",
  "sha256": "1b3983bc1892ee3ba1205268371bdd16199b2a8e93e9fa12d12b02a10bb2e344",
  "bytes": 1565358,
  "width": 1920,
  "height": 1080
}
```

运行：

```powershell
node scripts/image-search-bridge.mjs `
  --metadata runs/image-search-hardening-20261023/TW-0339-2s-metadata.json `
  --run tw0339-bridge-20261023-01 --worker coordinator --engines google_lens
```

可选参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--engines` | `google_lens` | 逗号分隔；当前建议只用 `google_lens` |
| `--max-collects` | 8 | 1–8 |
| `--retry-delay` | 750 | 0–10000 ms |
| `--upload-base` | `runs/image-search-bridge-uploads` | 必须与 bridge 的 `CODEX_BRIDGE_UPLOAD_BASE` 一致；CLI 会设置 |
| `--bridge-bin` | 自动查找 | 覆盖 `CODEX_BRIDGE_BIN` |
| `--out` | `runs/<run>/workers/<worker>/bridge-result.json` | 结果 JSON |

输出：`bridge-result.json`，包含 `summary` 与完整 `result`；job 写入 `state/image-search/jobs/`。

## 行为

1. `cua.listBrowsers` 读取 `codex_get_info`，确认连接的是 Edge extension。
2. `createBrowserTab` 用 `codex_create_tab` 新建 tab，再用 `codex_nav_and_wait` 打开 Lens。
3. `filechooser` 不点击上传按钮，直接对页面内 `input[name="encoded_image"]`（或第一个图片 file input）调用 `codex_file_input`，避免 OS 文件选择器。
4. 采集沿用现有 `image_search_browser.mjs` 的全图角点核验、结果解析和缩略图逻辑；DOM 查询通过 `codex_evaluate` 执行。
5. 完成或失败后按 runner 的 `tab_cleanup` 关闭本 run 创建的 tab；不触碰用户已有 tab。
6. 桥断开（`BRIDGE_CLOSED` / `BRIDGE_EXITED` / `write EOF`）时，客户端把 stderr 与退出码写入 `runs/<run>/bridge.log`；pilot 会重建 bridge 并对当前帧重试一次，仍失败才按帧错误计数（`max_errors` 约束）。

## 安全

- 全程后台：客户端强制 `CODEX_BRIDGE_NO_AUTO_FOREGROUND=1`，不调用 `codex_bring_to_front`，不激活或切换 Edge 焦点。
- 不调用 `codex_user_tabs`、不 claim 用户 tab、不读取 cookie。
- 上传路径必须在项目根目录内；staging 后校验 SHA-256，防止上传错文件或读取项目外文件。
- 遇到 captcha、policy、scope、expired：记录原状态并停止；不重试、不换帧、不换引擎绕过。
- bridge 是第三方工具，拥有广泛浏览器权限；失败不自动切换 provider。

## 故障排查

| 现象 | 处理 |
|---|---|
| `codex-browser-bridge was not found` | 安装到默认路径或设置 `CODEX_BRIDGE_BIN` |
| `not connected to an Edge extension` | 确认 ChatGPT 桌面端与 Edge 扩展已连接，管道存在 |
| `No file input appeared` | 检查页面是否加载完成；不要点击上传按钮触发 OS 选择器 |
| `CAPTCHA blocks image query` | 记录并停止；不绕过 |
| `Upload file exceeds 10 MB` | 换用完整但更小的帧，或先压缩（不得裁切查询范围） |
| `write EOF` / `BRIDGE_CLOSED` | 桥进程断开；stderr 与退出码写入 `runs/<run>/bridge.log`，图搜会对当前帧重启桥并重试一次 |
| bridge 反复断开 | 检查是否有多个 `codex-browser-bridge.exe` 实例争用同一扩展 pipe；只保留当前会话与工作台各自的实例 |

## 验收

- 单元测试：`node --test tests/cua-bridge-adapter.test.mjs`（8/8）
- 现有图搜回归：`node --test tests/image-search-runner.test.mjs tests/image-search-integration.test.mjs tests/image-search-slots.test.mjs`（28/28）
- 真实 Lens：`runs/tw0339-bridge-20261023-01/SUMMARY.md`（ready、23 matches、full_frame_verified、14.8s、无 captcha、无遗留 tab）
