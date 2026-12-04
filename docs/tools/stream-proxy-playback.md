# 本地多线程预读代理与双播放引擎手册 (Stream Proxy & Playback)

本手册说明 8790 / 8791 / 8792 三端共用的本地多线程 HTTP Range 预读代理，以及 **PotPlayer / mpv** 双播放引擎切换与配置方式。

## 1. 模块与接入点

| 角色 | 文件路径 | 说明 |
|---|---|---|
| 核心代理与播放器启动 | `scripts/lib/stream-proxy.mjs` | `StreamProxy`、`resolvePlayTarget`、`findMpvExecutable`、`buildPlayerLaunch` |
| 偏好持久化 | `scripts/lib/workspace-services.mjs` | `GET/POST /api/ui-prefs` 读写 `data/ui-prefs.json`（含 `player / enabled / threads / chunk_mb / buffer_mb`） |
| 共享前端设置控件 | `apps/shared/ui-kit.js` | 顶栏 `⚡` 按钮、设置弹窗、多标签页 `localStorage` 同步 |
| 播放接入入口 | `scripts/lib/mike-workbench.mjs`（8790）<br>`apps/catalog-explorer/server.mjs`（8791）<br>`apps/drive-manager/server.mjs`（8792） | 分别在 `/api/play-source`、`/api/cloud/play`、`/api/play` 接入；签名直链仅驻留服务端内存，不返回前端或落盘 |
| 自动化测试 | `tests/stream-proxy.test.mjs` | 覆盖并发预读、Seek 回跳、无限缓存、点击即预热、卡死熔断重连、三连跳反向预读（`node --test tests/stream-proxy.test.mjs`） |

## 2. 界面配置与参数说明

点击三端页面顶栏的 **`⚡ N线程`**（切换 mpv 后显示 **`⚡ mpv · N线程`**）按钮即可调整，保存后下次点播立即生效，无需重启服务：

- **播放引擎（`player`）**：`potplayer`（默认）或 `mpv`（极速跟手跳转、低缓冲延迟）。
- **启用本地多线程预读代理（`enabled`）**：关闭或线程数设为 `1` 时回退原直连模式。
- **并发线程数（`threads`）**：`1–16` 可调；推荐日常 **6 线程**（高延迟节点开 16 线程易触发 CDN 并发限流与隧道拥塞，6 线程可持续稳跑）。
- **单分片大小（`chunk_mb`）**：`2 / 4 / 8 / 16 MB`，默认 4 MB，大体积高码率视频可选 8 MB。
- **内存滑动窗口上限（`buffer_mb`）**：`128 / 256 / 512 / 1024 MB` 或 **`0`（不限，整片持续预读）**。选「不限」时不再淘汰已缓存分片，会从当前播放点持续预读至片尾并回绕补齐；空闲旧会话在超过 5 分钟无活跃读取或新开无限会话且旧读取断开时自动释放。

## 3. 核心加速与防卡顿机制

- **点击即预热（`prewarm()`）**：注册播放会话的瞬间即在后台完成 `bytes=0-0` 探测，并同步开拉首分片、尾分片（MP4 `moov` / MKV `Cues` 索引）与初始窗口，缩短起播等待。
- **边下边吐（Progressive Streaming）**：分片收到首批 TCP 数据包即推送给播放器，无需等待整片下完。
- **Seek 2 MB 并行冲刺 + 512 KB 反向预读（`seekSpans`）**：跨窗口未命中缓存时，跳过网格头无效前置字节，将首片残段按 2 MB 并行切分冲刺，同时并行预读 `start - 512 KB` 应对播放器回退探针，大幅压缩首帧等待。
- **即时抢占与主读锁定**：`preemptForSeek()` 取消旧后台分片时立刻归还并发槽位；`primaryReader` 锁定防止旧连接与 `start=0` 读头探针反抢预读窗口。
- **慢分片停滞熔断**：正在等待的紧急分片连续 **4 秒**（后台分片 **10 秒**）无新数据包即自动掐断换新连接重试（最多 3 次），配合持久化 HTTP/HTTPS Keep-Alive 连接池。
- **诊断日志**：`data/stream-proxy-trace.jsonl` 自动滚动记录最近 200 条请求的 Range 偏移、首字节耗时（`firstByteMs`）、传输字节与总耗时，不记录视频文件名和签名直链。

## 4. 双播放引擎与 mpv 配置

- **PotPlayer**：默认路径 `D:\Soft\PotPlayer\PotPlayerMini64.exe`。推荐开启 `F5 → 播放 → 时间跨度 → 如可能则按关键帧定位`，并将音频渲染器设为内置 `WASAPI` / `DirectSound`。
- **mpv**：自动按顺序查找 `MPV_EXE` 环境变量、`C:\Program Files\MPV Player\mpv.exe`、`%LOCALAPPDATA%\Microsoft\WinGet\Links\mpv.exe` 等路径（本机已安装 `shinchiro.mpv 0.42.0`）。
  - 启动参数：`--force-window=immediate`、`--hwdec=auto-safe`、`--hr-seek=no`、`--cache=yes`、`--cache-pause-initial=no`、`--cache-pause-wait=0.5`、`--demuxer-max-bytes=256MiB`、`--demuxer-max-back-bytes=128MiB`、`--demuxer-readahead-secs=30`、`--keep-open=yes`。
  - **进度条与悬停缩略图（`%APPDATA%\mpv\`）**：已安装 `uosc`（底部现代进度条 + 缓冲区间显示）与 `thumbfast`（`script-opts/thumbfast.conf` 开启 `network=yes`、`hwdec=yes`，支持未缓存完时悬停缩略图预览）；`mpv.conf` 设为 `osc=no`、`osd-bar=no`、`border=yes` 避免旧界面重叠。
