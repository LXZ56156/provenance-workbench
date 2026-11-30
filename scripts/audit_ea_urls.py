import sqlite3
import json

conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

keywords = [
    '%adriano%', '%meat holes%', '%wet food%', '%gag factor%', 
    '%slutty and slurpy%', '%ass worship%', '%blowjob fridays%', 
    '%pov junkie%', '%my dad%girlfriend%', '%slurpy%'
]
query_parts = []
for k in keywords:
    query_parts.append(f"lower(series) LIKE '{k}'")
    query_parts.append(f"lower(title) LIKE '{k}'")
    query_parts.append(f"lower(all_actors_json) LIKE '{k}'")

sql = f"SELECT id, preview_candidates_json FROM scenes WHERE studio_id = 'evilangel' AND ({' OR '.join(query_parts)})"
c.execute(sql)
rows = c.fetchall()

has_urls = 0
for r in rows:
    if r[1] and r[1] != '[]':
        urls = json.loads(r[1])
        if urls:
            has_urls += 1

print(f"Evil Angel Mike 场景总数: {len(rows)}, 其中拥有远程 URL 的场景数: {has_urls}")
