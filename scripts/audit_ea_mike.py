import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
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

sql = f"SELECT id, series, title FROM scenes WHERE studio_id = 'evilangel' AND ({' OR '.join(query_parts)})"
c.execute(sql)
ea_scenes = c.fetchall()
scene_ids = [s[0] for s in ea_scenes]

print(f"Evil Angel Mike 命中场景数: {len(scene_ids)}")

# 查 previews
c.execute(f"SELECT distinct scene_id FROM previews WHERE scene_id IN ({','.join(['?']*len(scene_ids))}) AND status='ok' AND path IS NOT NULL", scene_ids)
with_local = set(r[0] for r in c.fetchall())

c.execute(f"SELECT path FROM previews WHERE scene_id IN ({','.join(['?']*len(scene_ids))}) AND status='ok' AND path IS NOT NULL", scene_ids)
paths = [r[0] for r in c.fetchall() if r[0]]
existing_files = sum(1 for p in paths if (ROOT / p).exists())

print(f"本地登记有图场景数: {len(with_local)} / {len(scene_ids)}")
print(f"磁盘物理图片数: {existing_files}")
