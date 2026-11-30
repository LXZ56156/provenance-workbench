import sqlite3, json, sys
from pathlib import Path
ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))
import visual_match_features as vmf

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

frames = [
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-4s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-9.150000s-e080b1a4406c.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-12s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-20s.png'
]

scenes = ['analonly:8b25cf882cd292eb', 'allanal:29d1d6fb1d8c0a2b']
for sid in scenes:
    sc = conn.execute('select * from scenes where id = ?', (sid,)).fetchone()
    previews = vmf.catalog_previews(conn, sid, limit=3)
    feat = vmf.candidate_features(frames, previews)
    title = sc['title']
    models = sc['models_json']
    print(f'Scene: {sid} | Title: {title} | Models: {models}')
    print(f'  Previews: {previews}')
    print(f'  Features: outfit={feat.get("max_outfit")} hsv={feat.get("max_outfit_hsv")}')
