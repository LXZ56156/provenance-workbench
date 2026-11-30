# PikPak 网盘管家 (`127.0.0.1:8792`)

> 正式名称 **PikPak 网盘管家**，简称“网盘管家”，对应 `127.0.0.1:8792`。基于 `data/drive-state.sqlite` 实时镜像与官方 `pikpak` CLI 提供全景浏览、L1–L4 去重审计、批量命名归档与回收站结算，不要与 `8790`（工作台）或 `8791`（片库检索）混称。

## 1. 启动方式

- **独立启动**：双击根目录 [双击启动网盘管家.cmd](file:///d:/projects/PikPak/双击启动网盘管家.cmd)（等价 `node scripts/drive-manager-launch.mjs` 或 `node apps/drive-manager/server.mjs --port 8792`）。
- **全套一键启动**：双击根目录 [一键启动全部功能.cmd](file:///d:/projects/PikPak/一键启动全部功能.cmd)，或直接在 `8790` 工作台点击顶栏 **`🚀 一键拉起全套`** 自动后台拉起。

## 2. 核心功能与防呆机制

### 2.1 目录浏览器（`?tab=browse&q=<关键词>`）
- 毫秒级搜索全盘文件（当前实库镜像 `46,563` 个活跃对象），支持点击列头按 **大小 / 名称 / 分辨率高度** 升降序排列，以及搜索关键词状态条与 `× 清除` 快捷按钮。
- 顶部展示本地快照新鲜度提示（综合 `last_delta_scan_at` / `last_full_scan_at` / `cloud_links_updated_at` 取最新时间），支持单目录调用 `POST /api/sync-folder` 实时写穿刷新。
- **语义化类型与片库跳转**：严格区分 `folder` / `video` / `image` / `other`（文件夹与 `.jpg`/`.zip` 等非视频不再误显 `规范` 或 `▶ 播放`，`/api/play` 亦返回 `400` 拦截；对 `.mp4` 结尾的云盘目录标注 `📁 云盘目录(后缀.mp4)` 与 `📂 打开`）；联合 `explorer.sqlite` 展示 `🎬 片库：<标题>`、`🔎 疑似片库：<标题>` 或 `🔍 搜片库`（`&scope=all&q=`），悬停可查看厂牌、场次名、演员与匹配度。
- 仅对视频文件支持一键 `▶ PotPlayer 播放`（签名直链仅保留在服务端内存，不落盘不回传），右上角提供 `◐` 明暗主题切换。

### 2.2 L1–L4 四级去重审计中心（`?tab=dedup&level=L1`）
- **去重分级**：
  - **L1（SHA-1 精确重复）**：自动按 `co-star-links` 豁免 `Actress/` 合法多人合作副本（`whitelisted`）；区分 `safe_auto`（如 `My Pack` / 暂存区已有更优正式副本）、`plan_only`、`needs_review`。
  - **L2（同场分辨率与版本重复）**：识别低清或旧版副本与高清正片并存。
  - **L3（My Twitter 已覆盖片段）**：支持直接显示 `🎯 工作台核对 <task_id>` 跳转按钮（`http://127.0.0.1:8790/?task=<task_id>`）。
  - **L4（空目录 / Sample / 垃圾文件）**：严格保护 `Illustrations`、`Hegre-Art.com`、`iPhone`、`⚪'s games` 等白名单目录。
- **V6 效率与安全防呆**：
  - `GET /api/dedup` 支持 `page`、`page_size`（默认 50）、`safety`（`safe_auto`/`plan_only`/`needs_review`）、`subtype` 与关键字 `q` 过滤；
  - 支持复选框多选或点击 **`⚡ 批量隔离当前 safe_auto`** 弹窗二次确认（`POST /api/dedup/isolate-batch`），严格串行移入 `_trash/去重隔离/` 并执行回读核验与 ops log 审计，**绝不直接永久删除**。

### 2.3 批量命名归档助手（`Organize`）
- 联合 `explorer.sqlite` 与 `scripts/lib/name-parse.mjs` 预览批量改名与移入 `Actress/` 方案。
- **防呆保护**：`parse_ok: false`（未识别厂牌/标题）的条目默认**不勾选**；目标目录落入 `Actress/Unknown` 的条目高亮告警；提供“仅看视频”“仅看已成功解析”与常用目录预设胶囊（`My Pack` / `My Twitter` / `Pack From Shared`）；执行前弹出汇总确认弹窗并串行回读。

### 2.4 回收站结算（`_trash/`）与 CLI 守护
- 支持在 UI 查看所有已隔离对象、一键 **还原到原路径**，或执行 **二次口令确认永久清除**。
- 命令行自动守护入口：[scripts/cloud-autopilot.mjs](file:///d:/projects/PikPak/scripts/cloud-autopilot.mjs)：

```powershell
# 离线零云盘请求审计当前镜像
node scripts/cloud-autopilot.mjs --offline

# 增量扫描高变动目录并审计（仅干跑）
node scripts/cloud-autopilot.mjs --delta --dry-run

# 仅执行安全自治操作（空目录 + L1 safe_auto 隔离至 _trash/）
node scripts/cloud-autopilot.mjs --delta --apply
```

## 3. 安全与测试

- 仅监听 `127.0.0.1`，所有 `POST` 写操作强制校验 `Origin`（`127.0.0.1` / `localhost`）与 `Sec-Fetch-Site: same-origin`。
- 相关测试：`node --test tests/drive-state.test.mjs tests/drive-dedup.test.mjs tests/cloud-autopilot.test.mjs tests/drive-manager.test.mjs`。
