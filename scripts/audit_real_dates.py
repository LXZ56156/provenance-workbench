import sqlite3
import re
from datetime import datetime

conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

def parse_date(d_str):
    if not d_str:
        return None
    # 格式1: "19th Oct 2026", "1st Jan 2020", "2nd Feb 2021", "3rd Mar 2022"
    clean = re.sub(r'(\d+)(st|nd|rd|th)', r'\1', str(d_str).strip())
    for fmt in ("%d %b %Y", "%m-%d-%Y", "%Y-%m-%d", "%B %d, %Y"):
        try:
            return datetime.strptime(clean, fmt).strftime("%Y-%m-%d")
        except ValueError:
            pass
    return None

studios = ('allanal', 'analonly', 'nympho', 'pervcity', 'swallowed', 'trueanal', 'evilangel')

print("Studio       | Total  | Real Min Date | Real Max Date | Has Desc | Desc Rate")
print("-" * 75)

for st in studios:
    if st == 'evilangel':
        c.execute("""
            SELECT id, date, description FROM scenes WHERE studio_id = 'evilangel' AND (
                lower(series) LIKE '%meat holes%' OR lower(series) LIKE '%wet food%' OR
                lower(series) LIKE '%gag factor%' OR lower(series) LIKE '%slutty and slurpy%' OR
                lower(series) LIKE '%ass worship%' OR lower(series) LIKE '%blowjob fridays%' OR
                lower(series) LIKE '%pov junkie%' OR lower(all_actors_json) LIKE '%adriano%'
            )
        """)
        label = 'EA (Mike)'
    else:
        c.execute("SELECT id, date, description FROM scenes WHERE studio_id = ?", (st,))
        label = st
        
    rows = c.fetchall()
    total = len(rows)
    dates = [parse_date(r[1]) for r in rows if r[1]]
    valid_dates = [d for d in dates if d]
    min_d = min(valid_dates) if valid_dates else "None"
    max_d = max(valid_dates) if valid_dates else "None"
    
    has_desc = sum(1 for r in rows if r[2] and r[2].strip())
    rate = f"{(has_desc / total * 100):.1f}%" if total else "0.0%"
    print(f"{label:12} | {total:6d} | {str(min_d):13} | {str(max_d):13} | {has_desc:8d} | {rate:8}")
