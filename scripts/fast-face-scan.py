import sys
from pathlib import Path
import cv2
import numpy as np
import importlib.util
import sqlite3

ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))

spec_face = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
face_mod = importlib.util.module_from_spec(spec_face)
spec_face.loader.exec_module(face_mod)
face_app = face_mod.load_app()

target_frames = [
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-4s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-9.150000s-e080b1a4406c.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-12s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-20s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-28s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-30.500000s-88b43655ffa5.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-36s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-44s.png',
    'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-51.850000s-92f0bd778cee.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-52s.png',
    'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-59s.png'
]

# 加载全部片商的 face-index
indexes = {}
for npz_path in (ROOT / 'data/face-index').glob('*.npz'):
    data = np.load(npz_path)
    indexes[npz_path.stem] = {
        'vectors': data['vectors'],
        'scene_ids': data['scene_ids'],
        'models': data['models'],
        'paths': data['paths']
    }
print(f"Loaded {len(indexes)} studios face indices.")

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

for i, tf in enumerate(target_frames):
    img_path = ROOT / tf
    if not img_path.exists(): 
        print(f"Missing {tf}")
        continue
    faces = face_mod.faces_for(face_app, img_path, 0.40, 24.0)
    print(f"\n--- Frame {i}: {Path(tf).name} ({len(faces)} faces detected) ---", flush=True)
    for f_idx, face in enumerate(faces):
        emb = np.array(face['embedding'], dtype=np.float32)
        norm = np.linalg.norm(emb)
        if norm > 0: emb /= norm
        
        top_matches = []
        for studio, idx_data in indexes.items():
            vecs = idx_data['vectors']
            sims = np.dot(vecs, emb)
            top_5_idx = np.argsort(sims)[-3:][::-1]
            for idx in top_5_idx:
                top_matches.append({
                    'studio': studio,
                    'scene_id': str(idx_data['scene_ids'][idx]),
                    'model': str(idx_data['models'][idx]),
                    'preview': str(idx_data['paths'][idx]),
                    'sim': float(sims[idx])
                })
        top_matches.sort(key=lambda x: x['sim'], reverse=True)
        best = top_matches[0]
        
        print(f"  Face #{f_idx} (score={face['score']:.2f}, bbox={face['bbox']}): top_sim={best['sim']:.3f}", flush=True)
        for m in top_matches[:3]:
            if m['sim'] >= 0.40:
                sc = conn.execute("select title, date, studio_id from scenes where id = ?", (m['scene_id'],)).fetchone()
                title = sc['title'] if sc else 'Unknown'
                date = sc['date'] if sc else ''
                print(f"    -> [sim={m['sim']:.3f}] {m['studio']} | {m['model']} | {title} ({m['scene_id']})", flush=True)
