import sqlite3
import json

conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

c.execute("SELECT id, preview_candidates_json FROM scenes WHERE studio_id = 'pervcity'")
rows = c.fetchall()

has_urls = 0
for r in rows:
    if r[1] and r[1] != '[]':
        urls = json.loads(r[1])
        if urls:
            has_urls += 1

print(f"PervCity 场景总数: {len(rows)}, 其中拥有远程 URL 的场景数: {has_urls}")
