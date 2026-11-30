# 本地搜图 CLI：Lens / Yandex

当前状态：PicImageSearch 库路线完成安装和接口实测，尚未通过自动结果获取验收。Lens 本地文件上传返回搜索页 URL，但库解析出 0 条结果；Yandex 文件上传收到 HTTP 502。工具保留诊断能力，不能据此声称搜图效果达标。

## 使用

安装在项目独立环境 `.venv-image-search`，本轮版本 PicImageSearch 3.12.11、Pillow 12.3.0，安装源为官方 PyPI。

只检查本地图像而不搜索、不上传：`.\.venv-image-search\Scripts\python.exe scripts/image_search.py IMAGE.jpg --inspect`。该结果可用于浏览器两阶段任务的输入身份记录。

```powershell
.\.venv-image-search\Scripts\python.exe scripts/image_search.py IMAGE.jpg --engine google_lens --engine yandex --proxy http://127.0.0.1:7897 --run image-search-2026-10-13 --worker library --limit 3
```

省略 `--engine` 会并发调用两引擎。`--timeout` 为单引擎 HTTP 超时，整体单引擎上限额外 5 秒；每引擎执行一次，不自动重试。省略 `--proxy` 时 httpx 仍可能读取环境代理，不能将其宣传为直连。

CLI 直接将原始本地文件提交给对应搜索引擎，不上传公共图床。程序记录 SHA256、字节数、尺寸及文件格式。发送原文件不代表已经核验搜索页整图边界，`full_frame_verified` 始终为 false，交给后续页面复核填写。

默认输出摘要与最多 5 条候选，完整结构化结果包保存到 `runs/<run>/workers/<worker>/<sha256前缀>-<UUID>.json`。不同 worker 使用独立文件，无共享追加日志；保存包不包含图像 base64、原始 HTML 或 Cookie。HTTP 轨迹仅保存 URL、状态码、长度、哈希和少量标题/错误正文。

## 状态与数据

结果包有 `schema_version/library/sample_role/input/retry_count/results`。每个引擎包含 `engine/status/elapsed_s/result_url/matches/http_trace/upload_attempted/full_frame_verified/error`。

| status | 含义 |
|---|---|
| result_links | 库提取到候选链接，尚未确认出处 |
| no_results_unverified | 提取为 0；可能是无命中、页面变化或 JS 页面，不能记成已证实无结果 |
| blocked_captcha | 进入验证码/流量验证，立即停止 |
| blocked_consent | 进入同意页面，本脚本不处理 UI |
| blocked_rate_limit | HTTP 429，停止并保留记录 |
| http_error | HTTP 4xx/5xx，记录状态码和正文摘要 |
| network_timeout/network_error | 网络超时或连接错误 |
| parser_error | 库解析或其他调用错误 |

退出码：0 表示至少一个引擎提取到候选；2 表示所有引擎本轮没有可用候选；1 表示输入或环境错误。Google Lens 的 `result_url` 可交给已授权浏览器控制查看；它可能携带临时搜索会话参数，不保证长期有效。候选链接不自动下载或播放目标媒体。

`--sample-role connectivity_diagnostic` 是默认值，仅用于接口诊断；仅在协调者确认样本合适后使用 `approved_existing_sample`。本轮 NASA 样本不是用户旧样本效果验收。

## 已完成的实测

详见 `runs/image-search-2026-10-13/library-report.md`。本轮仅有两种网络配置的单次测试，不能证明接口稳定。当前建议在浏览器完成样本效果复核，暂不把库结果提取接入研究自动队列。

官方项目及接口来源： https://github.com/kitUIN/PicImageSearch ，安装版本源码 `.venv-image-search/Lib/site-packages/PicImageSearch/engines/google_lens.py` 与 `engines/yandex.py`。

Lens 使用 POST `https://lens.google.com/v3/upload`，字段 `encoded_image`；Yandex 使用 POST `https://yandex.com/images/search?rpt=imageview&cbir_page=sites`，字段 `upfile`。这些是库封装的网页接口，未经本轮稳定性验收。
