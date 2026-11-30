# 片库检索 / 云盘整理后续优化（追踪）

> 状态：✅ F1–F2 完成，F3 清理已核销主力，F4 全厂牌增量抓取已由 [V5 Phase 1](system-architecture-v5-optimization-plan.md) 接入启动器（仅剩 `_trash/My Pack` 4 个待复核项与 `pervcity:dab1d33701f5702f` 失效 URL 需人工定夺）
> 主线：Mike 片库检索（8791）+ 云盘整理；**不包含 My Twitter 主线**。
> 目标：把 P0–P5 完成后的“索引过期、升级不批量、清理未收口、Mike 全量补全第 5 步未完成”按优先级收口。

## 优先级与验收

| 阶段 | 内容 | 优先级 | 验收 |
|---|---|---|---|
| F1 | 云盘索引实时刷新：P4/升级后自动/半自动重建 `cloud-links.sqlite` | P0 | `/api/health` 的 `snapshot_at` 为最新；新归档/升级文件出现在 8791 徽标；构建 < 5 分钟 |
| F2 | 升级工作流：低清完整片批量找高清、替换、旧版本隔离 | P1 | 720p 场次能列出 1080p 候选；加入后任务完成；旧文件移入 `_trash/片库补全/旧版本`；索引自动刷新 |
| F3 | 清理与索引收口：`_trash` 重复/图片目录、`co-star-links` 多版本 | P2 | `_trash/My Pack` 只剩明确待删项；`Actress/_index/co-star-links.json` 单一当前版本 |
| F4 | Mike 全量补全第 5 步：官方链接全量校验、增量新场次 | P3 | 链接校验报告 100% 覆盖；新增场次 7 天内可见；测试全绿 |

## 执行记录

### F1 云盘索引实时刷新（完成 2026-11-17）

- 现状问题：`cloud-links.sqlite` 由 `reports/drive-index.csv`（快照 2026-10-29）+ explorer 构建；P4 归档和升级后的新文件不会自动进入索引。
- 实现：`scripts/refresh-cloud-links.mjs`
  1. 递归扫描 `Actress` + `片库补全` 的元数据（不下载媒体）。
  2. 生成 `reports/drive-index-live.csv`，与旧 CSV 中未被这两个根覆盖的行合并。
  3. 调用 `buildCloudLinks` 重建 `data/catalog-explorer/cloud-links.sqlite`。
  4. 支持 `--reuse runs/cloud-index-refresh-...` 复用扫描结果；`--reuse-actress runs/...` 只复用 Actress 扫描并重扫 `片库补全`（升级后快速重建）；`--exclude-ids` 剔除已删除文件。
- 首次结果：
  - 扫描 Actress 22,426 个对象 / 698 个目录；片库补全当前为空。
  - 合并 46,567 行；云盘视频 4,877；场景匹配 **1,099**（原 990）。
  - 分层：complete 478 / clip 79 / likely 542。
  - 快照：`2026-11-16T19:09:44.040Z`；8791 已重启并加载。
  - 产物：`runs/cloud-index-refresh-20261116T190238/summary.json`、`reports/drive-index-live.csv`。
- 验收：P4 新归档（Scarlett Hampton、Anal Maniac、Maria/Sadie）可在 `cloud_files` 查到；8791 `/api/health` 返回新快照；测试全绿。

### F2 升级工作流（进行中 2026-11-17）

- 范围：`complete` 且当前云盘高度 `>0 && <=720`，且当前文件位于 `Actress/` 或 `片库补全/` 的托管文件；不自动改 `My Twitter/`。
- 目标文件按 `file_id` 去重；同一文件被多个场次引用时先跳过（`shared_current_file`），避免一次升级只修好其中一个场次。
- 新增 `scripts/cloud-upgrade.mjs`：
  1. `plan`：读 `cloud-links.sqlite` + `explorer.sqlite`，逐场调用 8791 的 `/api/cloud/search`（`upgrade:true`），只收 `higher_resolution` 候选，生成 `runs/cloud-upgrade-*/plan.json` + `plan.md`。
  2. `apply --plan ... --yes [--limit N]`：调用 `/api/cloud/add`（`upgrade:true`），轮询 `/api/cloud/task` 直至 ready/failed；ready 后用官方 CLI 把旧文件移入 `_trash/片库补全/旧版本`，移动后回读确认。
  3. 状态写入 `apply-state.json`，支持中断后续跑；不保存 magnet、签名 URL 或 token。
  4. 全部任务结束后提示执行 `refresh-cloud-links.mjs` 重建索引；重建成功前不宣称索引已刷新。
- 验收：720p（及以下）托管场次能列出 1080p+ 候选；试跑 1–2 项完成添加、下载、改名、旧文件隔离与回读；失败项有明确错误码且可续跑；测试全绿。
- 首轮扫描（2026-11-17）：38 个可检查场次；5 个有更高清候选（Violet Myers 480→1080、Ashley & Erin 720→1080、Zoe & Erin 720→1080、Jynx Maze 720→1080、Karla Kush 720→1080）；33 个无更高清；6 个跳过（5 个 `My Twitter/` 外部路径、1 个同文件多场次）。
- 产物：`runs/cloud-upgrade-20261116T191303/plan.json`、`plan.md`、`summary.json`。
- 当前状态：**5/5 全部 ready，0 失败，5 个旧文件全部移入 `_trash/片库补全/旧版本`**；8791 的 `scene_cloud` 已逐一验证指向 1080p 新文件。新文件：
  - `片库补全/Dirty Auditions-Violet's Verifiably Good Pussy-Violet Myers-1080p.mp4`
  - `片库补全/AllAnal-Ashley & Erin’s Gorgeous Gapes-Ashley Lane&Erin Everheart-2021.11.06-1080p.mp4`
  - `片库补全/AllAnal-Zoe & Erin’s Anal Bang-Erin Everheart&Zoe Sparx-2021.05.26-1080p.mp4`
  - `片库补全/Bang Bros-Jynx Maze does ATM baby!-Jynx Maze-2012.06.18-1080p.mp4`
  - `片库补全/PervCity-Karla Kush Is An Anal Squirt Fountain-Karla Kush&Tommy Pistol-2019.09.26-1080p.mp4`
- 索引：最终快照 `2026-11-16T19:46:08.676Z`；cloud videos 4,874；scenes matched 1,099；5 个场景全部 `complete/1080p`。
- 速度优化：第二次重建使用 `refresh-cloud-links.mjs --reuse-actress runs/cloud-index-refresh-20261116T193336 --exclude-ids ...`，复用上次 Actress 扫描、只重扫 `片库补全`，重建 3.5 秒（全量 Actress 重扫约 12 分钟）。
- 测试：除真实 Edge E2E 外全量 **523 passed / 0 failed**（`runs/catalog-explorer-upgrade-20261117/tests-final-2.txt`）；磁力召回优化落地后最终全量为 **532 passed / 0 failed**（`runs/magnet-search-recall-full-tests-final3.txt`）。

### F3 清理与索引收口（盘点完成，待确认 2026-11-17）

- 只读盘点脚本：`scripts/cloud-cleanup.mjs`（不删除、不移动）。
- `_trash/My Pack`：3 个精确重复文件（Omitome Betty、TrueAnal Emma、TrueAnal Jillian）；`image-only` 目录 24 个子目录 / 81 个文件 / 52.6 MB，无视频；4 个无法证明重复的文件保留复核（Marley Brinx、Omitome Misspelled Part 1、nympho Emma、16003_05）；另有 2 个唯一文件保留。
- `_trash/待删除/待删除`：182.8 MB（3 张 screenlist JPG + 2 个 sample）；需确认后删除。
- `Actress/_index`：canonical 为 `co-star-links.json`，最新为 `co-star-links-20261117b.json`；计划把 canonical 与旧 `-20261117.json` 移入 `_trash/Actress-index`，再将 b 重命名为 canonical。
- 产物：`runs/cloud-cleanup-20261116T193036/plan.json`、`plan.md`。
- 执行入口：先 `node scripts/cloud-cleanup.mjs apply --plan ... --scope all --dry-run`，确认后 `--yes`。删除前逐项回读校验计划快照；索引旧版本先移入 `_trash/Actress-index` 再重命名。
- 预演：2026-11-17 `--dry-run` 通过（8 个动作，0 写入，`runs/cloud-cleanup-20261116T193036/apply-summary.json`）。
- 执行（2026-11-17）：删除 4 项（TrueAnal Emma 重复、TrueAnal Jillian 重复、`image-only`、`_trash/待删除/待删除`），Omitome Betty 已在回收站（跳过）；2 个旧 co-star 索引移入 `_trash/Actress-index`；b 版重命名为 `co-star-links.json`。My Pack 剩余 4 个待复核文件（Marley Brinx、Omitome Misspelled Part 1、nympho Emma、16003_05）。
- 索引：重建时通过 `--exclude-ids` 剔除 3 个已删除 My Pack 文件 ID；最终索引快照 `2026-11-16T19:46:08.676Z` 中这些 ID 已不存在，TrueAnal Emma/Jillian 场景已回退到 `Actress/` 下的 1080p 副本。
- 状态：**清理完成**；`Actress/_index` 只剩 `co-star-links.json`（6,767 B），旧 2 版在 `_trash/Actress-index`；`_trash/My Pack` 只剩 4 个待复核文件，`_trash/待删除` 为空。

### F4 Mike 全量补全第 5 步（链接校验完成，增量待接入 2026-11-17）

- 全量官方链接校验（域名 + HTTP 状态 + 失效记录）：`scripts/check-official-links.mjs --concurrency 8 --delay-ms 80` 已完成 **5,245/5,245**，5244 ok、1 个 `missing_404`；耗时 525 秒；结果 `data/catalog-explorer/link-check.json`，日志 `runs/official-link-check-20261117.log`。
- 唯一失效：`pervcity:dab1d33701f5702f`（Stephanie Love Live，2024-06-19）的 `official_url` 为 `https://pervcity.com/undefined`；需要按官方页证据修正或标记无效，暂不自动改库。
- 增量新场次抓取、去重、补全、重建索引：已有 `scripts/fetch_latest_scenes.py`（5 个 mjedge 厂牌）与 `scripts/refresh-catalog-explorer.mjs`；尚未把增量抓取接入启动器，列为 F4 剩余项。手动运行顺序：
  ```powershell
  python -I scripts/fetch_latest_scenes.py --pages 2
  node scripts/refresh-catalog-explorer.mjs
  ```
  本轮未自动执行，因为会改变 5,245 场官方目录基线与既有测试计数；需要先确认是否作为每周任务运行。
- 继续记录官方素材上限：EvilAngel 1/1,237、BangBros 0/442、DirtyAuditions 124/286。
- 验收：链接校验报告 100% 覆盖（已达成）；新增场次 7 天内可见（待接入）；测试全绿。
