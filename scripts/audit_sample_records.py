import sqlite3

conn = sqlite3.connect('data/catalog.sqlite')
c = conn.cursor()

studios = ('allanal', 'analonly', 'nympho', 'pervcity', 'swallowed', 'trueanal')
for st in studios:
    c.execute('SELECT id, title, date, url, description FROM scenes WHERE studio_id = ? LIMIT 1', (st,))
    r = c.fetchone()
    desc = (r[4] or "None").replace("\n", " ")
    print(f"[{st}] ID: {r[0]} | Title: {r[1]} | Date: {r[2]}")
    print(f"      URL: {r[3]}")
    print(f"      Desc: {desc[:100]}...")
