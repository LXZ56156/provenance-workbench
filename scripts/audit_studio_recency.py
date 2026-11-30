import sqlite3

conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

studios = ('allanal', 'analonly', 'nympho', 'pervcity', 'swallowed', 'trueanal', 'evilangel')

print("Studio       | Total  | Min Date   | Max Date   | Has Desc | Desc Rate")
print("-" * 65)

for st in studios:
    if st == 'evilangel':
        c.execute("""
            SELECT count(*), min(date), max(date),
                   sum(case when description is not null and trim(description) != '' then 1 else 0 end)
            FROM scenes WHERE studio_id = 'evilangel' AND (
                lower(series) LIKE '%meat holes%' OR lower(series) LIKE '%wet food%' OR
                lower(series) LIKE '%gag factor%' OR lower(series) LIKE '%slutty and slurpy%' OR
                lower(series) LIKE '%ass worship%' OR lower(series) LIKE '%blowjob fridays%' OR
                lower(series) LIKE '%pov junkie%' OR lower(all_actors_json) LIKE '%adriano%'
            )
        """)
        label = 'EA (Mike)'
    else:
        c.execute("""
            SELECT count(*), min(date), max(date),
                   sum(case when description is not null and trim(description) != '' then 1 else 0 end)
            FROM scenes WHERE studio_id = ?
        """, (st,))
        label = st
        
    row = c.fetchone()
    total, min_d, max_d, has_desc = row
    has_desc = has_desc or 0
    rate = f"{(has_desc / total * 100):.1f}%" if total else "0.0%"
    print(f"{label:12} | {total:6d} | {str(min_d):10} | {str(max_d):10} | {has_desc:8d} | {rate:8}")

print("\n=== 最近更新时间 (fetched_at_utc) 统计 ===")
for st in studios:
    c.execute("SELECT max(fetched_at_utc) FROM scenes WHERE studio_id = ?", (st,))
    print(f"{st:12} fetched_at: {c.fetchone()[0]}")
