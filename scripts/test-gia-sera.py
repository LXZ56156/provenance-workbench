import sqlite3, sys
from pathlib import Path
ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))
import visual_match_features as vmf
from lib.visual_compare import compare as compare_visual

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row
sid = 'allanal:48896c92d34f5dad'
previews = vmf.catalog_previews(conn, sid, limit=3)
print('Previews for Atm 3 Way With Gia and Sera:', previews, flush=True)

frames = [
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-36s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-44s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-51.850000s-92f0bd778cee.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-52s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-59s.png'
]

for f in frames:
    if not Path(f).exists(): continue
    res = compare_visual([f], previews)
    sig = res['signals']
    score = res['score']
    print(f"Frame {Path(f).name}: score={score} sift_good={sig['sift_good']} inliers={sig['sift_inliers']} color={sig['color']:.3f} edge={sig['edge']:.3f}", flush=True)
