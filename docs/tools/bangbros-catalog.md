# Bangbros 官方目录（Mike-only）

## 范围

- **只收录演员表明确含 `Mike Adriano` 的 Bangbros 公开视频目录场次**（用户 2026-11-13 要求）；当前 **442 场**（2009–2016），不含其余 11,062 场。
- 目录文件：`research/catalogs/bangbros.json`；全量抓取备份：`research/catalogs/bangbros-all.json`（11,504 场，仅用于恢复，不导入）。
- 数据库：`data/catalog.sqlite` 的 `studios` / `scenes` / `performer` 关联 / `previews`，由 `node scripts/catalog-sync.mjs --site bangbros` 导入。

## 抓取

- 脚本：`scripts/catalog-crawl-bangbros-http.mjs`（纯 HTTP 抓取公开 SSR 页面，不依赖浏览器会话）。
- 站点目录：第 1 页 `https://bangbros.com/videos`，之后 `https://bangbros.com/videos/page/{N}/`；每页约 24 场。
- 命令：

```bash
node scripts/catalog-crawl-bangbros-http.mjs \
  --output research/catalogs/bangbros.json \
  --max-pages 500 --concurrency 2 \
  --require-model "Mike Adriano"
```

- 解析字段：`url` / `slug` / `title` / `models` / `date` / `preview_images`（列表海报）/ `catalog_page`。
- 质量口径：`pages_with_scenes`、`empty_pages`、`error_pages`、`duplicate_or_missing_pages`；`filter` 记录 `require_model`、`matched`、`scanned`。
- 2026-11-12 抓取结果：500 页、11,504 场、480 页有数据、20 页空、0 错误；过滤后 442 场。

## 导入与预览

```bash
node scripts/catalog-sync.mjs --site bangbros
node scripts/catalog-previews.mjs --site bangbros --scenes-file scratch/bb-target-scenes.txt --limit 2
```

- `catalog-sync` 会删除该厂牌下不在目录清单中的旧场景；重新导入裁剪版时，非 Mike 场次会被移除。
- 预览图按需下载，落盘 `data/previews/bangbros/<sha 前2位>/<sha>.jpg`，`previews.path` 为工作台 `/api/image` 使用的相对路径。
- 目标场次示例：`bangbros:ccd4188eb8704cf3`（Anal and ATM，2012-10-17）、`bangbros:1b4443850a6d25c5`（Anal Ass Action! Feat. Krissy Lynn，2011-04-04）。

## 检索

```sql
-- 某演员在 Bangbros 的合作场次
SELECT id, title, date FROM scenes
WHERE studio_id='bangbros' AND models_json LIKE '%Krissy Lynn%';
```

FTS5：

```sql
SELECT scene_id FROM scene_search
WHERE scene_search MATCH '"Krissy Lynn"' AND studio_id='bangbros';
```

## TW-0170 候选重建（2026-11-13）

- 演员提示来源：`research/items/TW-0170/image-text-candidates.json#consensus_performers`（Krissy Lynn，标注从 `official-page-leads.json.bak` 恢复）。
- 旧官方线索：`research/items/TW-0170/official-page-leads.json`（已从 `.bak` 恢复；被 `--fresh` 覆盖的空版本保留为 `.empty-20261113.json`）。
- 工作台候选追加至 `runs/twitter-match-current/results.json`（备份 `.bak-before-bangbros-20261113`）：Anal and ATM、Anal Ass Action! Feat. Krissy Lynn；`task.actor_hints` 同步为 `["Krissy Lynn"]`。
- 未重跑整条匹配链路，避免覆盖现有 results；后续重跑时演员提示通道可从这份 Mike-only 目录召回 Krissy 场次。

## 边界

- 只读取公开静态目录与海报，不下载/播放完整媒体，不创建账户、不付费、不写云盘。
- 站点改版或海报 URL 失效后需重新抓取；全量备份只用于恢复，不作为导入源。
