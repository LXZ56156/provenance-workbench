# 片库检索云盘匹配、磁力补源与云盘整理方案

> 状态：✅ 已完成（2026-11-17；P0–P5 全部完成；P4 My Pack 归档 123/132=93.2%，11 个 hold 已全部处置为归档/重复隔离，My Pack 剩余 0；P5 根目录整理 6 项、排除目录未变；片库详情已支持“已有云盘仍搜索更高清版本”）
> 适用应用：**Mike 片库检索**（`127.0.0.1:8791`，`双击启动片库检索.cmd`）
> 关联文档：[官方目录检索与 Mike 全量补全方案](catalog-explorer-and-mike-completion.md)、[云盘整理工作流](../workflows/organization.md)、[PikPak CLI](../tools/pikpak-cli.md)、[片库检索说明](../tools/catalog-explorer.md)

本文档包含三件事，共用一条底座：

| 编号 | 任务 | 入口 | 云盘写入 |
|---|---|---|---|
| A | 片库条目 → **云盘是否已有该视频** | 8791 卡片徽标 / 详情 | 只读 |
| B | 云盘没有 → **磁力狗搜索 → 云添加 → PotPlayer 播放** | 8791 详情 | 写（单条、串行） |
| C | **云盘整理**：My Pack、My Twitter、根目录 | 独立命令 / 双击脚本 | 写（批量、可回滚） |

---

## 1. 目的与边界

### 1.1 目的

1. 浏览片库时立刻知道某场次是否已在云盘，避免重复下载；片段与完整片必须区分。
2. 云盘没有的场次，一键找到质量最高的**真正匹配**片源，加入云盘并直接播放。
3. 把 My Pack 中的完整片归档到 Actress，清理空目录/仅封面目录，整理根目录；My Twitter 的片段按规则重命名。

### 1.2 边界

- 片库检索仍只绑定 `127.0.0.1`；新增写操作只允许本机发起，需校验 `Origin`/`Sec-Fetch-Site`。
- 云盘读写统一官方 `pikpak` CLI（v0.5.3），不引入第三方云盘通道。
- 签名 `play_url` 只在内存中使用，不落盘、不回传浏览器、不写日志。
- 磁力搜索只查询公开索引页，不创建账号、不订阅、不付费。
- 只对 `My Pack`、`My Twitter`、根目录执行整理；`Actress` 为最终落盘地，本次**不移动、不重命名、不删除**其既有内容。

---

## 2. 实测现状（2026-11-17）

### 2.1 片库与应用

| 项 | 事实 |
|---|---|
| 技术栈 | 原生 `node:http` + `node:sqlite`，**零 npm 依赖、无 package.json** |
| 数据 | `data/catalog-explorer/explorer.sqlite`：`scenes` 24,313 行、Mike 5,247 行、`scene_fts` FTS5 |
| 重建 | 每次启动 `refresh-catalog-explorer.mjs` 整体重建 explorer.sqlite |
| 路由 | 手工分发，当前**只允许 GET/HEAD**；无 POST body 解析 |
| 序列化 | `server.mjs:155 sceneRow()` 被列表/详情/演员/厂牌共用，是最佳注入点 |
| 前端 | `public/app.js` 单 IIFE；`api()` 只支持 GET；详情 `openScene()` 在 599–676 行 |
| 文档边界 | `docs/tools/catalog-explorer.md:121` 当前写明"不调用云盘、不写 PikPak、不播放完整媒体"，实现后必须改写 |

### 2.2 云盘

| 目录 | 对象 | 视频 | 体积 | 说明 |
|---|---:|---:|---:|---|
| 根目录 | 25 项 | — | — | 见 §6.4 |
| `My Pack` | 290 | **132** | 505.4 GB | 70 个子目录；规范命名仅 11/132 |
| `My Twitter` | 619 | **613** | 243.8 GB | `found/` 298（其中 281 带 `TwitterClip`）、根下 313 为推文原名 |
| `Actress` | — | 2,520 | 8,368 GB | 380 个演员目录；命名 `片商-标题-演员-日期-分辨率` |

- 云盘索引：`reports/drive-index.csv`（47,877 行，4,791 视频，92% 有 `duration_seconds`），**快照 2026-10-29**，已过期；`My Pack` live 扫描已完成于 `runs/cloud-organize-baseline-20261117/`。
- `My Pack` 的 132 个视频中大量为 torrent 内部文件名（`Scene_01_1080p.mp4`、`28711_04_1080p.mp4`），**必须结合父目录名解析**，不能只看文件名。
- `My Pack` 当前有 18 个"仅图片"目录（screenlists / Contact Sheet / Week 系列封面）+ 1 个其他，0 个完全空目录（10-29 后已清过一批）。
- `pikpak` CLI 已有：`ls / get / task add|get|ls / rename / mv / mkdir / play`；PotPlayer 路径 `D:\Soft\PotPlayer\PotPlayerMini64.exe`。

### 2.3 磁力源（本机实测，2026-11-17）

| 源 | 端点 | 结果 | seeders | 用途 |
|---|---|---|---|---|
| 磁力狗 | 发布页 `xn--tfr036ez7d.xyz` + 轮换子域 | 发布页 200；搜索 200；20 条/页 | 无 | **主源** |
| BitSearch | `bitsearch.eu/api/v1/search` | 200 | 有 | 备源（补做种数） |
| BT4G | `bt4gprx.com/search?page=rss` | 200 | 无 | 备源（RSS 直出 magnet） |
| Knaben | `api.knaben.org/v2/search` | 200 | 有 | 备源 |
| apibay | `apibay.org/q.php` | 200 | 有 | 备源 |
| Torrents-CSV | `torrents-csv.com/service/search` | 200 | 有 | 备源 |

- 磁力狗搜索域名由发布页 `CONFIG` + `hash32/seededCode` 每 30 分钟轮换；`磁力引擎/server/sources/cilidog.ts:42-123` 已实现，可直接移植为纯 JS。
- 用 3 条真实片库标题实测：`CONNIE PERIGNON Blowbang Titty Fuck`、`FRECKLEMONADE Blowbang`、`LUNA LUXE Slobber Soaked Blowbang` → **3/3 命中**，每条返回 2160p/1080p/720p 多版本，日期可与片库互验。
- 风险：磁力狗有 Cloudflare 前置，历史上出现过 403；必须保留降级链。

---

## 3. 共同底座

### 3.1 云盘索引

不新建扫描器，复用现有能力：

```powershell
# 全盘索引刷新（已有命令，只读扫描 + 对账写 CSV）
node scripts/pikpak-scan.mjs --run runs/<runId>/<scan> --recursive --max-pages 2000
node scripts/pikpak-reconcile.mjs --run runs/<runId>/<scan> --apply
```

- 索引事实源：`reports/drive-index.csv`
- 应用读取：构建期转成 `data/catalog-explorer/cloud-links.sqlite` 的 `cloud_files` 表，运行时不读 CSV、不调 CLI。
- 每次构建写入 `meta.snapshot_at`（取 CSV 的 `indexed_at` 或 mtime），UI 显示"云盘索引：YYYY-MM-DD"。

### 3.2 名称解析引擎

新建 `scripts/lib/name-parse.mjs`，纯函数、零依赖：

| 函数 | 作用 |
|---|---|
| `normalizeName(s)` | NFKD 去重音、小写、分隔符归一（`.` `_` `-` `&` → 空格）、去扩展名 |
| `stripNoise(s)` | 去 `@handle`、`TwitterClip`、`x264/x265/HEVC/XXX/WEB-DL`、分辨率 token、站点水印串 |
| `parseDate(s)` | 识别 `2024.12.07` / `24.12.07` / `2024-12-07` / `07.12.2024` / `Post2026.10.16` |
| `parseResolution(s)` | `2160p/4K → 2160`、`1080p`、`720p`、`544p` |
| `parseName(name, {parentName})` | 返回 `{studio, title, actors, date, resolution, isClip, confidence}` |
| `buildArchiveName(parsed)` | `片商-场次标题-演员-日期-分辨率`；My Twitter 片段追加 `TwitterClip`；**不写 @ 出处** |

- 演员/片商别名复用 `data/catalog.sqlite` 的 `performers`、`performer_aliases`、`studios`，避免另建词表。
- 解析优先级：`父目录名` 提供片商/档期上下文，`文件名` 提供 scene/演员；两者拼接后再匹配。

### 3.3 匹配存储

新建 `data/catalog-explorer/cloud-links.sqlite`（**不能写 explorer.sqlite**，它每次启动重建）：

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE cloud_files (
  file_id TEXT PRIMARY KEY,          -- 大小写敏感
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  parent_id TEXT,
  size INTEGER,
  duration INTEGER,                  -- 秒，来自 params.duration
  width INTEGER, height INTEGER,
  parsed_json TEXT,                  -- parseName 结果
  snapshot_at TEXT NOT NULL
);
CREATE INDEX idx_cloud_files_path ON cloud_files(path);

CREATE TABLE scene_cloud (
  scene_id TEXT PRIMARY KEY,         -- 片库 scenes.id
  file_id TEXT NOT NULL,
  tier TEXT NOT NULL,                -- complete | clip | likely
  score REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  source TEXT NOT NULL,              -- index | live | download
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_scene_cloud_file ON scene_cloud(file_id);

CREATE TABLE cloud_tasks (
  scene_id TEXT PRIMARY KEY,
  task_id TEXT,
  status TEXT NOT NULL,              -- queued | downloading | rename_pending | ready | failed
  magnet TEXT,
  info_hash TEXT,
  file_id TEXT,
  file_name TEXT,
  expected_name TEXT,                -- 规范名（下载完成后 rename）
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

- 服务启动时把 `scene_cloud` 载入 `Map<scene_id, {tier, file_id, ...}>`，`sceneRow()` 注入 `cloud` 字段。
- 写入只发生在：构建脚本、云添加轮询完成、手动"刷新索引"；运行时读内存。

---

## 4. 功能 A：匹配云盘视频

### 4.1 构建流程

新建 `scripts/build-cloud-links.mjs`：

```
reports/drive-index.csv ──┐
                          ├─→ 视频行过滤（mp4/mkv/avi/mov/wmv/m4v）
explorer.sqlite scenes ───┘   ↓
                          token 倒排 → 候选对 → 打分 → 分层 → scene_cloud + cloud_files
```

- **不做 N×M 全比较**。对云盘文件名与片库标题分别建 token 倒排，只在共享 token ≥ 2 时比较，实测数据量（4,791 视频 × 24,313 场景）应在 30 秒内完成。
- 增量：`cloud-links.sqlite` 记录 `drive_index_mtime + explorer mtime`；两者未变则跳过重建。

### 4.2 匹配规则

输入（片库）：`title`、`movie_title`、`series`、`studio_name`、`actors_json`、`date_iso`、`runtime`（文本解析为秒，覆盖率 91.3%）。

输入（云盘）：`name`、`path`、`duration`、`width/height`、`size`。

**硬闸门**（任一不满足 → 不入 `scene_cloud`）：

1. 标题 token 覆盖率 `≥ 0.75`（去掉虚词与通用词）；
2. 至少一项强证据：演员命中 / 片商命中 / 日期一致（±1 天）；
3. 若云盘文件名含日期且与片库日期相差 > 30 天，则标题覆盖率必须 `≥ 0.95` 才放行（防止同名不同期）。

**分层**：

| tier | 条件 | UI |
|---|---|---|
| `complete` | 覆盖率 ≥ 0.85 + 强证据 ≥ 2 项 + 时长吻合（差 ≤ 120s，或片库无时长时云盘 ≥ 900s） | 绿色徽标「云盘」 |
| `clip` | 覆盖率 ≥ 0.85 + 强证据 ≥ 2 项，但时长 < 片库时长 × 0.7（或片库无时长且云盘 < 600s） | 橙色「仅片段」 |
| `likely` | 覆盖率 0.75–0.85，或强证据仅 1 项 | 灰色「疑似」 |

- 一个 scene 只保留最高分一条；`evidence_json` 记录命中的 token、演员、片商、日期、时长差，供详情页展示。
- 不做模糊的"可能相关"：`likely` 不算命中，只是提示。

### 4.3 服务端接入

| 位置 | 改动 |
|---|---|
| `server.mjs:37` 附近 | 打开 `cloud-links.sqlite`（只读）并载入内存 Map；文件不存在时降级为空 Map，应用照常启动 |
| `server.mjs:155 sceneRow()` | 追加 `cloud: cloudByScene.get(row.id) ?? null`（列表/详情/演员/厂牌一次生效） |
| `server.mjs:371` | `/api/health` 增加 `cloud_links: {snapshot_at, scenes_matched}` |
| 新路由 | `GET /api/cloud/status?ids=id1,id2`（批量，最多 100） |

### 4.4 前端接入

| 位置 | 改动 |
|---|---|
| `app.js:266` 附近 | 新增 `cloudBadge(item)`：`complete` → `云盘`、`clip` → `片段`、`likely` → `疑似`、无 → 不显示 |
| `app.js:307` 卡片徽标行 | 插入 `cloudBadge(item)` |
| `app.js:631` 详情徽标行 | 插入 `cloudBadge(scene)` |
| `openScene()` 新增「云盘」区块 | 展示匹配到的文件名、时长、分辨率、大小、路径；`complete/clip` 提供「PotPlayer 播放」；`likely` 提供「实时核验」 |
| `style.css` | `.badge.cloud` / `.badge.cloud.clip` / `.badge.cloud.likely` |

### 4.5 实时核验（单条）

`POST /api/cloud/verify {scene_id}`：

- 用 `scene_cloud.file_id` 调 `pikpak get <id> --raw -F json`，确认文件存在、时长/宽高未变；
- 不存在或已变化 → 标记 `stale`，清除该条 `scene_cloud` 记录并提示；
- 结果写回 `cloud-links.sqlite`（单行更新，不重建）。

---

## 5. 功能 B：磁力补源 → 云添加 → 播放

### 5.1 搜索模块

新建 `scripts/lib/magnet-search.mjs`（零依赖，`node:https` + 正则）：

| 部分 | 实现 |
|---|---|
| 域名解析 | 移植 `cilidog.ts:42-123`：抓发布页 `CONFIG`，`hash32 + seededCode(salt\|host\|slot\|index, codeLength)`，缓存 10 分钟 |
| 搜索 | `GET {base}/search?q=...`，正则解析 `h2 a[href=/hash/{40hex}.html]`、`大小：`、`添加时间：` |
| 结果 | `{info_hash, title, size_bytes, added_at, magnet, source:'cilidog', source_url}` |
| 降级 | 磁力狗 403/解析失败 → `bitsearch`（JSON，含 seeders）→ `bt4g`（RSS，含 magnet） |
| 缓存 | 同一 query 10 分钟内复用；单次请求超时 20s；并发上限 3 |
| 安全 | 磁力链接必须是 `magnet:?xt=urn:btih:<40hex>`；拒绝其他 scheme |

### 5.2 查询构造

由后端按 `scene_id` 生成，不接受前端任意查询词：

1. 主查询：`title` 去标点（保留词与数字）；
2. 若 token < 3 或结果 < 3：追加 `studio_name`；
3. 若仍不足：用第一女演员 + 片商二次查询；
4. 合并去重（infohash），每个 query 最多取 1 页（20 条）。

### 5.3 质量闸门与排序

**硬闸门**（不满足直接丢弃）：

- 标题 token 覆盖率 ≥ 0.85；
- 且（演员命中 或 片商命中 或 日期一致）；
- 排除 `compilation / collection / sample / trailer / behind the scenes / BTS`（片库条目本身是合集时除外）；
- 排除体积 < 200 MB（除非片库时长 < 5 分钟）。

**排序**（降序）：

1. 分辨率：2160 > 1080 > 720 > 其他；
2. 同分辨率：文件体积大者优先（码率更高）；
3. 日期一致 + 演员命中数；
4. 来源可信：cilidog > bitsearch > bt4g；
5. 无 seeders 的源不扣分，但 UI 标注「无做种数据」。

返回 Top 5，第一条标「最佳」。每条显示：标题、分辨率、大小、日期、来源、匹配证据（命中 token/演员/日期）。

### 5.4 云添加

新建 `scripts/lib/pikpak-downloads.mjs`（窄白名单，参考 `pikpak-archive.mjs:62-80`）：

```js
writeCli(['task', 'add', magnet, '-p', folderId, '-F', 'json'])   // 返回 task_id
writeCli(['task', 'get', taskId, '-F', 'json'])                   // 轮询
writeCli(['rename', fileId, expectedName])                        // 完成后规范命名
```

流程：

1. 确保目标目录存在：`片库补全`（根目录下；首次 `mkdir`，ID 记入 `meta`）。
2. `task add` → 写 `cloud_tasks`（`status=queued`）。
3. 前端每 3 秒 `GET /api/cloud/task?scene_id=...`，后端按需调 `task get`（同 task 5 秒内不重复查）。
4. 完成后：取 `file_id`，按 §3.2 生成 `expected_name`，`rename` 到规范名（`片商-场次标题-演员-日期-分辨率`，不带 TwitterClip）。
5. 回读 `get <file_id>` 确认名称/大小/时长 → `status=ready`，写入 `scene_cloud`（`tier=complete`, `source=download`）。
6. 失败（超时 30 分钟 / 任务报错）→ `status=failed` + `error_code`，保留 magnet 供重试。

### 5.5 播放

`POST /api/cloud/play {scene_id}`：

1. 取 `file_id`（来自 `scene_cloud` 或 `cloud_tasks`）；
2. `pikpak get <fileId> --url-type play -F json` → `play_url`；
3. `spawn(POTPLAYER, [play_url], {detached:true, stdio:'ignore', windowsHide:true})`；
4. `play_url` 不写日志、不返回响应体；仅返回 `{ok:true}`。

配置：`config/catalog-explorer.json`

```json
{
  "potplayer_exe": "D:\\Soft\\PotPlayer\\PotPlayerMini64.exe",
  "cloud_add_folder_name": "片库补全",
  "magnet": { "primary": "cilidog", "fallbacks": ["bitsearch", "bt4g"] }
}
```

### 5.6 UI 流程（详情页）

```
[云盘: 未匹配]
  → 点「找片源」
  → 面板列出 Top 5（最佳置顶，含证据）
  → 点「加入云盘」
  → 进度条（轮询 task）
  → 完成后按钮变「PotPlayer 播放」
```

- 已有 `complete` 匹配时直接显示「播放」，不再搜。
- `clip` 匹配时显示「仅片段」+「找完整片源」。

---

## 6. 任务 C：云盘整理

### 6.1 原则

- **规则引擎执行，agent 不逐项介入**；只对 `hold` 项生成待确认清单。
- 全部动作先生成计划（`plan.json` + 可读报告），确认后串行执行，每步回读。
- 删除只允许：空目录、仅图片目录（用户明确）、明确标记 `待删除` 的内容；其余一律不删。
- `Actress` 既有内容不改；新归档只新增文件，同名冲突 `hold`。
- 幂等：目标已存在且 `size + duration` 一致 → 跳过；内容不同 → `hold`。

### 6.2 My Pack（132 视频 / 505.4 GB）

**目标**：完整片归档到 `Actress/<演员>/<规范名>.mp4`，清空 My Pack。

> 实施口径（2026-11-17）：归档使用云端 `mv` 到 Actress 后 `rename`，不复制 505GB；仅图片/封面目录移入 `_trash/My Pack/image-only` 观察，未物理删除。

处置矩阵：

| 类型 | 数量（今日） | 动作 |
|---|---:|---|
| 完整片（时长 ≥ 15 分钟或匹配到官方场次） | ~120 | 解析 → 反查 `catalog.sqlite` → 规范命名 → 复制到 Actress → 删除源 |
| 短片段（< 15 分钟且未匹配官方场次） | 少量 | `hold`，人工确认是否保留 |
| 仅图片目录 | 18 | **删除**（screenlists / Contact Sheet / Week 封面） |
| 其他非视频文件 | 1 目录 | 按内容判定，默认 `hold` |
| 空目录 | 0（当前） | 无需处理；执行后产生的空目录一并删除 |

解析流程（每个视频）：

1. `parentName + name` → `parseName`；
2. 用 `title` 在 `scene_fts` 检索，取 top 3 候选；
3. 用 `twitter-image-text.mjs` 的 `scoreScene` 打分（演员/片商/日期/时长）；
4. 唯一高分（≥ 阈值）→ 得到 `studio + title + actors + date`；
5. 生成规范名；多演员按 §6.5 策略处理；
6. 无候选或分数不足 → `hold`。

**来源目录清理**：归档完成后，`My Pack` 下所有子目录应被清空；删除空目录，My Pack 保留为空目录，作为磁力默认落点（不再用于本次归档）。

### 6.3 My Twitter（613 视频 / 243.8 GB）

| 子集 | 数量 | 动作 |
|---|---:|---|
| `found/` 已找到出处 | 298（281 带 `TwitterClip` + `@handle`） | 重命名为 `片商-场次标题-演员-TwitterClip-日期-分辨率`，**去掉 `@出处`**；原地保留在 `found/` |
| 根下推文原名 | 313 | **本方案不强行重命名**（尚无出处）；统一移入 `My Twitter/to-find/`，保持原文件名与子目录 |
| `x.com_*` 目录 | 2 目录 / 4 视频 | 随根下规则移入 `to-find/` |

- 找出处仍由既有 My Twitter 视觉/文字流水线负责（8790 工作台、`一键继续.cmd`）；本方案只做"已确认出处"的重命名与"未确认"的归集。
- 重命名后若目标名冲突：`size + duration` 一致 → 跳过；不同 → `_2` 后缀并记入报告（不覆盖）。

### 6.4 根目录

当前 25 项，处置建议：

| 目录 | 建议 | 依据 |
|---|---|---|
| `Actress` | 不动 | 最终落盘地 |
| `My Pack` | 清空（§6.2 后保留为空目录） | 本方案 |
| `My Twitter` | 整理（§6.3） | 本方案 |
| `Japanese` | 保留为分类；收纳日本 AV 单部 | 现有分类 |
| `FC2-PPV-3788088`、`FC2-PPV-4566405`、`PPPE-062-C`、`SOD-SDMU-968-…`、`トビジオっ！NEWS` | 移入 `Japanese/` | 日本 AV 单部 |
| `Animation`、`Illustrations`、`杂` | 保留 | 独立分类 |
| `Hard-Degenerate (Degen)`、`Vixen BTS 2020` | **本轮不动**（2026-11-17 确认，标记 hold） | 见 §10 |
| `Veronica.Avluv` | 移入 `Actress/Veronica.Avluv/` | 演员目录 |
| `My Instagram`、`My Pornhub`、`My Telegram`、`My Twitter-Gallery` | 保留 | 来源目录 |
| `iPhone`、`种子`、`Pack From Shared`、`Hegre`、`Hegre-Art.com`、`⚪'s games` | 不动 | 既有排除目录 |

### 6.5 空间策略（多人片）— 已确认

现状：Actress 8.37 TB；双人/多人片按"分别存一份"会在归档时放大体积。**用户 2026-11-17 确认采用：主演员一份 + 索引**。

- **单人片**：`Actress/<演员>/<规范名>.mp4` 一份。
- **多人片**：只在**第一女演员**目录存一份；其余演员目录不复制。
- 关联关系写入 `Actress/_index/co-star-links.json`（`file_id → [演员…]`），供片库检索与后续查询；不占媒体空间。
- 第一女演员判定：片库 `actors` 中 `role` 为女演员的第一位；无法判定时按标题中出现的顺序。
- 历史已复制的多份**不动**（用户 2026-11-17 明确 Actress 不改）。
- `plan` 对多人片生成 `co_star_links` 记录；`apply` 只执行一次复制，不重复。

### 6.6 命令与执行

新建 `scripts/cloud-organize.mjs`：

```powershell
# 1) 刷新索引（只读）
node scripts/pikpak-scan.mjs --run runs/<runId>/organize --parent <root|MyPack> --recursive
node scripts/pikpak-reconcile.mjs --run runs/<runId>/organize --apply

# 2) 生成计划（只读，不写云盘）
node scripts/cloud-organize.mjs plan --scope mypack,mytwitter,root
# 输出：data/cloud-organize/plan-<ts>.json + 报告-<ts>.md

# 3) 执行（串行、每步回读、失败即停）
node scripts/cloud-organize.mjs apply --plan data/cloud-organize/plan-<ts>.json --yes

# 4) 校验（对比计划与实际）
node scripts/cloud-organize.mjs verify --plan data/cloud-organize/plan-<ts>.json
```

- `apply` 复用 `pikpak-archive.mjs` 的 `rename/mv` 白名单 + 写后回读 + 事务日志（`data/cloud-organize/log-<ts>.jsonl`）。
- 每次写操作前记录 `before`（file_id/name/parent），失败可从日志逆操作。
- 删除走 `pikpak rm`，仅对 `plan` 中标记 `delete_safe: true` 的目录；执行前打印清单并二次确认。

---

## 7. 执行顺序

| 阶段 | 内容 | 风险 | 前置 |
|---|---|---|---|
| **P0** | 底座：`name-parse.mjs`、`cloud-links.sqlite` 构建、测试 | 低（只读） | 无 |
| **P1** | 功能 A：匹配 + 徽标 + 详情云盘区块 | 低（只读） | P0 |
| **P2** | 功能 B：磁力搜索 + 云添加 + 播放 + 规范性命名 | 中（写云盘单条） | P1 |
| **P3** | My Twitter 整理：found 去 @ 重命名、根下归集 | 中（批量重命名） | P0 |
| **P4** | My Pack 整理：反查 → 归档 Actress → 隔离图片目录 | 高（复制/移动/删除） | P0、P3 验证通过 |
| **P5** | 根目录整理 + 文档口径同步 | 中 | P4 |

每阶段完成即跑测试并贴结果；P3/P4 执行前必须出 `plan` 报告并经用户确认清单。

---

## 8. 验收标准

| 阶段 | 命令 | 指标 |
|---|---|---|
| P0 | `node --test tests/name-parse.test.mjs tests/cloud-links.test.mjs` | 全绿；全量构建 < 30s；解析单测覆盖日期/分辨率/多演员/去 @ |
| P1 | `node --test tests/catalog-explorer-api.test.mjs tests/cloud-links-api.test.mjs` | 全绿；启动新增 < 5s；`complete` 抽检 30 条精度 ≥ 95%；`clip` 不误报为 `complete` |
| P2 | `node --test tests/magnet-search.test.mjs` | 全绿；20 条真实场次批量搜索：Top1 正确 ≥ 80%、Top3 含正确 ≥ 95%；端到端 3 条（搜索→添加→规范名→播放）成功 |
| P3 | `node scripts/cloud-organize.mjs verify --plan …` | found 298 个全部去 @；冲突 0 覆盖；`to-find` 归集 313+4 |
| P4 | `node scripts/cloud-organize.mjs verify --plan …` | 132 视频中可解析 ≥ 85%（实测归档 123/132=93.2%，hold 0）；归档后 Actress 回读一致；仅图片/封面目录 23 个隔离到 `_trash`（18 计划 + 5 补漏）；My Pack 剩余对象 0 |
| P5 | 同上 | 根目录条目符合 §6.4；排除目录未变更（对比 file_id 清单） |

---

## 9. 风险与回滚

| 风险 | 处理 |
|---|---|
| 磁力狗 403 / 域名算法变更 | 自动降级 bitsearch → bt4g；仍失败则详情页提示「源不可用」，不影响片库浏览 |
| 磁力结果误匹配 | 硬闸门 + 证据展示；用户点击"加入云盘"前可看到命中证据；Top5 而非单条 |
| 云盘索引过期 | UI 显示快照日期；详情「实时核验」单条校正；启动时提示刷新 |
| 云添加重复 | 同一 `scene_id` 已有 `ready` 或 `downloading` 时不重复 `task add`；以 infohash 去重 |
| 批量重命名/移动出错 | `plan` 先行 + `apply` 串行 + 每步回读 + `log.jsonl` 可逆；失败即停 |
| 误删 | 只删空目录/仅图片目录；删除前列清单二次确认；`rm` 前回读目录内容为空 |
| 签名 URL 泄漏 | 只在内存；不写日志/响应；`docs/tools/pikpak-cli.md:34` 合同保持 |
| 本地页面伪造请求 | POST 校验 `Origin: http://127.0.0.1:8791` 与 `Sec-Fetch-Site: same-origin`；拒绝跨源 |

---

## 10. 已确认决策（2026-11-17）

1. **多人片空间策略**：✅ 主演员目录一份 + `Actress/_index/co-star-links.json` 索引（§6.5）。
2. **根目录两个片商目录**：✅ `Hard-Degenerate (Degen)`、`Vixen BTS 2020` 本轮不动（hold）。
3. **My Pack "待删除"目录**：默认先移到 `_trash/` 观察，不直接删除；确认无误后再清空。

---

## 11. 文档同步清单（实现后执行）

- [x] `docs/tools/catalog-explorer.md`：改写"不调用云盘、不写 PikPak、不播放完整媒体"的边界，补充新功能与配置
- [x] `README.md`：入口表补充"云盘匹配/磁力补源/云盘整理"
- [x] `docs/INDEX.md`：本文档状态从"待执行"更新为"进行中/已完成"
- [x] `scripts/build-explorer-index.mjs:564`、`refresh-catalog-explorer.mjs:39`、`server.mjs:388`：`cloud_writes` 口径注明"构建期为 0，运行时按操作记录"
- [x] `state/project.json`：P0 开工时登记 `catalog_explorer_cloud` 指针与当前阶段
