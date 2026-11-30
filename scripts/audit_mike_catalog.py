import sqlite3
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

studios = ('allanal', 'analonly', 'nympho', 'pervcity', 'swallowed', 'trueanal')

print("=== 6 大 Mike 独立厂牌本地预览图与远程 URL 覆盖率 ===")
for st in studios:
    c.execute("SELECT count(id) FROM scenes WHERE studio_id = ?", (st,))
    total_scenes = c.fetchone()[0]
    
    c.execute("""
        SELECT count(id) FROM scenes 
        WHERE studio_id = ? 
          AND preview_candidates_json IS NOT NULL 
          AND preview_candidates_json != '[]'
    """, (st,))
    with_remote_urls = c.fetchone()[0]

    c.execute("""
        SELECT count(distinct p.scene_id) 
        FROM previews p 
        JOIN scenes s ON s.id = p.scene_id
        WHERE s.studio_id = ? AND p.status = 'ok' AND p.path IS NOT NULL
    """, (st,))
    with_local_previews = c.fetchone()[0]

    c.execute("""
        SELECT p.path 
        FROM previews p 
        JOIN scenes s ON s.id = p.scene_id
        WHERE s.studio_id = ? AND p.status = 'ok' AND p.path IS NOT NULL
    """, (st,))
    paths = [p for (p,) in c.fetchall() if p]
    existing_files = sum(1 for p in paths if (ROOT / p).exists())

    print(f"[{st:10s}] 总场景: {total_scenes:4d} | 有远程URL: {with_remote_urls:4d} | 本地登记场景: {with_local_previews:4d} | 磁盘实体图片数: {existing_files:4d}")

print("\n=== 远程 URL 样本 ===")
for st in studios:
    c.execute("SELECT preview_candidates_json FROM scenes WHERE studio_id = ? AND preview_candidates_json IS NOT NULL LIMIT 1", (st,))
    row = c.fetchone()
    if row and row[0]:
        urls = json.loads(row[0])
        print(f"[{st:10s}] 候选图片数: {len(urls)}, 第一张: {urls[0] if urls else 'None'}")
