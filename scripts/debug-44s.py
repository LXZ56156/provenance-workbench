import sqlite3, json, sys
from pathlib import Path
from collections import Counter
ROOT = Path('.').resolve()
sys.path.insert(0, 'scripts')
import importlib.util
spec = importlib.util.spec_from_file_location('seg_match', 'scripts/twitter-segment-match.py')
seg_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seg_mod)

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

task_id = 'TW-0007'
frame = {'path': 'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-44s.png', 'seconds': 44.0}

payload = seg_mod.read_json(ROOT / 'research/items' / task_id / 'image-text-candidates.json', {}) or {}
title_cache = {}
leads_by_sha = {}
for lead in payload.get('external_leads') or []:
    names = {str(v) for v in lead.get('performers') or []}
    for source in lead.get('sources') or []:
        sha = source.get('frame_sha256')
        if sha: leads_by_sha.setdefault(str(sha), []).append((str(lead.get('title') or ''), names))
        p = source.get('frame_path')
        if p: leads_by_sha.setdefault(f'path:{p}', []).append((str(lead.get('title') or ''), names))

f_leads = leads_by_sha.get('path:' + frame['path'], [])
sha = seg_mod.frame_sha(frame['path'])
f_leads = f_leads + leads_by_sha.get(sha, [])
print('f_leads count:', len(f_leads))
for t, ns in f_leads:
    print('  Lead:', t, '|', ns)
