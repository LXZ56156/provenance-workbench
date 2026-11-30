# Mike 片库检索（官方目录检索 / catalog explorer）

> 正式名称 **Mike 片库检索**，简称“片库检索”或“片库页面”，对应 `127.0.0.1:8791`。它是独立的官方目录浏览应用，不是 8790 的视觉匹配工作台；“画廊”只指详情弹窗里的剧照画廊组件。

独立于 `8790` 视觉匹配工作台的本地检索应用。默认只读官方目录数据；云盘匹配徽标读取派生库 `data/catalog-explorer/cloud-links.sqlite`，磁力补源、云添加与 PotPlayer 播放只在详情页按单条操作执行。不向本地下载/保存完整媒体。

## 启动

双击根目录 **`双击启动片库检索.cmd`**（或运行根目录 **`一键启动全部功能.cmd`** 与 8790/8792 一并拉起）。脚本会：

1. 停止占用端口的旧服务实例。
2. 异步/按需运行 `scripts/fetch_latest_scenes.py`：通过共享 `resolvePythonExecutable()` 自动定位真实 Python 依赖环境，增量拉取 10 个官方厂牌最新影片（`detect_syndicated_studio()` 自动跳过带他厂 `- ALLANAL`/`- NYMPHO` 等后缀的跨站转播重复项），写入 `data/catalog.sqlite`。
3. 运行 `scripts/refresh-catalog-explorer.mjs`：导出 Mike 场景集合，在线同步时以 `--stage` 构建 `data/catalog-explorer/explorer.sqlite.next` 避免 Windows 文件锁冲突，并刷新来源注册表。
4. 启动 `apps/catalog-explorer/server.mjs`，监听 `127.0.0.1:8791`（支持 `--auto-sync` 与 `reloadExplorerDb()` 校验后瞬时原子替换 `.next` 热重载，无需重启服务即可生效最新片源）。

也可以手动启动：

```powershell
python -I scripts/fetch_latest_scenes.py --pages 1
node scripts/refresh-catalog-explorer.mjs
node apps/catalog-explorer/server.mjs --port 8791 --open
```

## 口径

| 范围 | 场次 | 说明 |
|---|---:|---|
| 明确 Mike 出演 | 约 1,205 | `scene_actors` / cast 字段含 `Mike Adriano` |
| Mike 生态圈（默认） | 5,255（当前实时库） | 专属厂牌（含用户指定 DirtyAuditions）+ EvilAngel 专属系列白名单 + BangBros Mike-only 目录（随全厂牌增量拉新自动增长） |
| 全部官方目录 | 24,320（当前实时库） | 顶栏切换“全部目录”（已过滤跨站转播重复后缀） |
| 高清剧照 ≥4（Mike 范围） | 3,404+ | ≥600px 不同帧，不含 100×56 分镜和 350×500 演员头像 |

- 卡片证据标签：`明确出演` / `专属厂牌` / `专属系列` / `文本命中`。
- 顶部筛选 `Mike 证据` 可切到“仅明确出演”。
- BangBros 442 场是 Mike-only 目录，纳入基线。
- DirtyAuditions 公开目录审计 289 场，公开 cast 字段未标 Mike；按用户 2026-11-16 要求纳入，跳过与 TrueAnal/AnalOnly 重复的 3 场，实际导入 **286 场**，证据等级记为“专属厂牌（用户指定）”。Cum4K 273 场公开 cast 字段无 Mike，继续排除。详见 `data/catalog-explorer/sources.json`、`source-audit/` 与 `research/catalogs/dirtyauditions.json`。

## 功能

- **搜索与历史**：标题、演员、厂牌、系列/影片、简介；支持前缀、`actor:` / `studio:` / `title:` / `desc:` 字段语法、引号短语、`-排除`；简介命中返回高亮片段；支持本地搜索历史记录、一键填入搜索、单项删除与一键清空。
- **筛选与云盘状态**：全部演员（侧栏搜索可定位）、厂牌、Mike 证据、**云盘持有状态（`cloud_state`：全部 / 未入库 / 完整片 / 仅片段 / 需洗版）**、是否有简介、是否 ≥4 张高清剧照、排序（相关度/日期/标题/高清剧照数）。
- **直达弹窗与键盘浏览**：支持 URL **`?scene=<scene_id>`** 启动自动打开详情弹窗（用于 `8790` 工作台跨端查看高清大图）；弹窗内支持 `← / →` 键盘左右切换剧照。
- **同步明细浮窗**：点击顶栏同步状态胶囊弹出 `#syncPopover`，展示最近各厂牌拉新结果与热重载状态，支持手动触发全厂牌同步。
- **追新订阅管理面板（`🔔 追新订阅`）**：左侧浏览切页提供独立追新管理视图，集中展示所有已订阅追新/洗版场次，支持直达详情 `找片源` 与一键 `取消订阅`。
- **8792 网盘管家定位联动**：详情中已匹配云盘文件的场次提供 **`📂 在 8792 网盘管家定位`**，直接跳转 `127.0.0.1:8792/?tab=browse&q=<文件名>`。
- **磁力优选 + 后台常驻 Poller + 自动归档**：融合 cilidog / bitsearch / bt4g / knaben / apibay / torrents-csv 多源召回并按分辨率/可信度评分 (`rankOptimalSource`)；云添加后由服务端常驻 Poller 后台监控就绪并自动规范命名归档至 `Actress/<主演员>/`，完成后自动刷新本地云盘状态。
- **演员页 / 厂牌页**：除范围外，继续应用 Mike 证据、简介、高清剧照筛选和排序；点击演员或卡片上的厂牌名可直接进入对应页面。
- **卡片**：本地官方高清剧照、悬停多图轮播、演员、厂牌、日期、时长、官方页按钮；轮播只使用 gallery 剧照，不混入分镜或演员头像。
- **详情**：多图画廊、简介、演员、系列/影片、官方页 / 官方预告、证据与数据来源；主画廊只展示 gallery 高清剧照与官方远程图，100×56 storyboard 和 350×500 演员头像不进入主画廊。
- **演员页**：该演员参演的全部 Mike 场次 + 合作演员。
- **厂牌页**：按厂牌浏览。
- **云盘匹配**：卡片与详情显示 `云盘/仅片段/疑似` 徽标、完整片/片段分层、文件名、体积、时长与命中证据；徽标来自 `data/catalog-explorer/cloud-links.sqlite`（当前快照见 `/api/health` 的 `cloud_links.snapshot_at`）。详情页“实时核验”只读单个文件 ID。
- **磁力补源与云添加**：详情页搜索公开磁力索引，展示 Top 候选与证据；用户点击“加入云盘”写入 `片库补全`，按 infohash 去重，云添加完成后回填规范名。支持“立即刷新”即时同步任务状态；就绪后提供醒目的“立即播放 (PotPlayer)”主按钮，且卡片徽标同步更新为云盘。
- **自动增量拉取最新影片**：每次启动服务自动增量拉取官方最新场景，提取标题、演员、真实日期与多帧高清缩略图，物化到本地检索索引中。
- **系列合集与 Scene 定位**：识别 `Split Scenes / Complete / Pack` 等合集，解析种子详情文件列表；按官方 `Scene #N`、文件数字编号（如 `50981_02_hd.mp4`）或演员名映射目标文件。合集候选显示“合集 · N 个分场 / 目标文件 / 置信度”，云添加完成后服务端定位目标文件并回填，不把整包当单片。
- **已有云盘也可升级**：即使条目已是 `云盘完整片`，详情页仍显示“搜索更高清版本”；候选按分辨率排序并标记 `更高清/同分辨率/较低分辨率`，低分辨率候选不可加入。升级会新增一份到 `片库补全`，完成后云盘匹配指向新文件，旧文件不自动删除。
- **批量升级（CLI）**：`scripts/cloud-upgrade.mjs plan` 扫描 `complete` 且 ≤720p 的托管文件，生成候选计划；审阅后 `apply --yes` 逐个云添加、等待任务 ready，并把旧文件移入 `_trash/片库补全/旧版本`。默认跳过 `My Twitter/` 与同一文件对应多个场次的条目。
- **已知源缺失**：PervCity 部分近期场次在 cilidog / bitsearch / bt4g 没有任何原始结果（如 2022-12-05 `Dakota Skye Gets An Anal Probe From Mike Adriano`，放宽标题、日期变体和 99 GB PervCity 合集包均无），搜索会明确提示 0 条，不用旧场景凑数。
- **播放**：云添加完成后可调用官方 CLI 取临时播放地址并启动 PotPlayer；签名 URL 只在内存中使用，不回传浏览器、不落盘、不写日志。
- **数据质量**：按厂牌统计官方简介、自动摘要、缺简介、高清剧照 ≥4、0 高清、无效条目、官方预告、黑图排除；0 高清按本地 + 官方远程高清剧照合计，分镜和演员头像不计入。
- **快捷键**：`/` 聚焦搜索，`Esc` 关闭详情/清空搜索。

## 数据文件

| 文件 | 说明 |
|---|---|
| `data/catalog.sqlite` | 唯一官方目录事实源；脚本只读或按补全流程写入 |
| `data/catalog-explorer/mike-scene-set.json` | Mike 场景集合与证据等级 |
| `data/catalog-explorer/explorer.sqlite` | 应用只读物化索引（场景、演员、预览、FTS5） |
| `data/catalog-explorer/enrichment.json` | 官方简介/海报/预告补全记录 |
| `data/catalog-explorer/cast-overrides.json` | catalog cast 字段为空的场次补全 |
| `data/catalog-explorer/black-previews.json` | 纯黑/空白官方预览图审计结果；构建索引时排除这些封面 |
| `data/catalog-explorer/preview-image-audit-cache.json` | 图片审计缓存；启动器增量复用未变化图片的结果 |
| `data/catalog-explorer/sources.json` | 来源注册表与新来源审计结论 |
| `data/catalog-explorer/backfill/mjedge-gallery-run.json` | mjedge 完整图组抓取/下载报告（1,682 场、10,053 帧、9,473 张高清图） |
| `data/catalog-explorer/index-report.json` | 最近一次索引构建报告 |

## 补全命令

```powershell
# 1. Mike 场景集合（authoritative Python filter）
python -I scripts/export-mike-scene-set.py

# 2. 官方简介 / 海报 / 预告
python -I scripts/enrich-mike-metadata.py --dry-run
python -I scripts/enrich-mike-metadata.py --write --reuse

# 3. 完整官方图组 + 1920×1080（TrueAnal/Nympho/AllAnal/AnalOnly/Swallowed）
node scripts/backfill-mjedge-gallery.mjs --max-frames 6 --page-concurrency 6 --concurrency 8
# 其他厂牌候选
node scripts/backfill-mike-previews.mjs --studio pervcity --concurrency 10 --delay-ms 80
node scripts/backfill-mike-previews.mjs --studio bangbros --dry-run
node scripts/backfill-mike-previews.mjs --studio dirtyauditions --concurrency 8 --delay-ms 80

# 4. 纯黑/空白预览图审计（启动器会自动增量执行）
.venv-vision/Scripts/python.exe -I scripts/audit-preview-images.py --incremental

# 5. EvilAngel storyboard（官方只提供 1 张高清图 + 100x56 分镜）
.venv-vision/Scripts/python.exe -I scripts/expand-evilangel-scrubbers.py `
  --scene-ids-file data/catalog-explorer/backfill/evilangel-needs-previews.txt --per-scene 6 --delay-ms 30

# 6. cast 缺口
python -I scripts/backfill-cast-overrides.py

# 7. 重建索引
node scripts/build-explorer-index.mjs
node scripts/build-source-registry.mjs

# 8. 云盘索引（8791 启动前或需要刷新徽标时）
node scripts/refresh-cloud-links.mjs
# 升级后快速重建：复用 Actress 扫描，只重扫 片库补全
node scripts/refresh-cloud-links.mjs --reuse-actress runs/cloud-index-refresh-<stamp> --exclude-ids <旧文件ID,...>

# 9. 低清完整片批量升级
node scripts/cloud-upgrade.mjs plan --max-height 720
# 审阅 runs/cloud-upgrade-*/plan.md 后：
node scripts/cloud-upgrade.mjs apply --plan runs/cloud-upgrade-*/plan.json --yes --limit 1
```

## 高清剧照口径

- `gallery`：宽 ≥600 的官方静态图，用于卡片主图和详情画廊；同一帧的多个尺寸变体只保留最高分辨率，低清副本不进入索引。
- `storyboard`：官方公开 storyboard 帧（EvilAngel 为 100×56），只用于素材统计，不进入主画廊，也不计入“≥4 张高清剧照”。
- `other`：演员头像、海报等非剧照素材，不进入主画廊；缺失宽高的本地图会在建索引时读取文件头补齐，EvilAngel 的 720×480 剧照会被识别为 gallery。
- `poster`：官方海报，缺本地图时兜底。
- `remote_previews`：官方公开静态图直链；构建时会按帧去重，并过滤明显低于 800px 的远程缩略图。
- mjedge 系列站（TrueAnal/Nympho/AllAnal/AnalOnly/Swallowed）的官方页 `__NEXT_DATA__.content.extra_thumbnails` 含当前场次完整图组（通常 6–9 帧）；`scripts/backfill-mjedge-gallery.mjs` 会提取最多 6 帧并下载官方 `-1920x1080.jpg`（回退 `-1280x720.jpg`），不再只保留 1–2 个尺寸变体。PervCity `contentthumbs` 官方最高只有 3x（645–1323px），作为官方上限保留。
- 纯黑/空白帧：下载的官方图会按缩略灰度均值/方差审计；`black-previews.json` 中的图片不进入索引、不作为封面，也不计入高清剧照数量。启动器会增量重扫新下载图片。
- 五个 mjedge 厂牌统一从页面 `__NEXT_DATA__.props.pageProps.content.extra_thumbnails` 取当前场次完整图组，避免把推荐位图片误当成本场图库；`backfill-mike-previews.mjs` 保留为候选不足时的补充工具。
- EvilAngel 先取 `scrubbers.trailer`，没有时回退到 `scrubbers.full` 的官方 storyboard 网格。
- PervCity 的 `contentthumbs` 是短时签名 URL，不能作为远程直链；必须走本地流式下载，前后端不暴露过期 URL。
- EvilAngel 官方页公开素材只有 1 张高清图 + 分镜网格；BangBros 公开页通常只有 1 张 poster + 预告。缺口以“官方仅提供 N 张”记录，不用生成图凑数。
- 没有官方简介时，生成结构化自动摘要（标题、演员、厂牌、系列、日期、片长），并在 UI 标注“自动摘要”；不会编造剧情。

## 验证

```powershell
node --test tests/catalog-explorer-index.test.mjs
node --test tests/catalog-explorer-api.test.mjs
node --test tests/magnet-search.test.mjs
node --test tests/cloud-collection.test.mjs
```

## 安全边界

- 仅绑定 `127.0.0.1`，不对外提供 LAN 访问。
- 只读 `explorer.sqlite`；`data/catalog.sqlite` 的写入仅发生在补全脚本，写入前备份。
- 云盘写操作（`/api/cloud/add`、`/api/cloud/play`、`/api/cloud/verify`）只接受本机同源 POST；必须校验 `Origin: http://127.0.0.1:8791` 与 `Sec-Fetch-Site: same-origin`。
- 云盘读写统一官方 `pikpak` CLI；不下载完整媒体到本地，不创建账号、不订阅、不付费。
- 签名 `play_url` 只在内存中使用，不回传浏览器、不落盘、不写日志。
- `scripts/cloud-organize.mjs` 是独立的 plan→apply→verify 整理入口；P4/P5 执行前先出计划，云端写入串行、失败即停。
- `scripts/cloud-upgrade.mjs` 的 `apply` 必须带 `--yes`；每次只处理计划内的候选，旧文件移动到 `_trash/片库补全/旧版本` 后回读确认。全部完成后停止 8791、运行 `refresh-cloud-links.mjs` 再重启，避免构建时文件被服务占用。
- 合集云添加会保存 `collection_json`（目标文件、Scene 号、置信度），任务完成后先定位目标文件再规范命名；目标不明确时返回 `COLLECTION_TARGET_MISSING`，不盲目取第一个视频。PikPak 多文件任务常停在 `99% Saving`，服务端会在目标文件大小达标后继续完成收口。
- 全厂牌磁力审计：`node scripts/audit-magnet-search.mjs --limit-per-studio 3`，结果写 `runs/magnet-search-audit-*/audit.json`；仅读搜索，不写云盘。
- `scripts/cloud-cleanup.mjs` 默认只读盘点；`apply` 必须带 `--plan`，并用 `--dry-run` 预演或 `--yes` 确认。删除前逐项目回读计划快照，索引旧版本移入 `_trash/Actress-index`。
