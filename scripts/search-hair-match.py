import sqlite3
import cv2
import numpy as np
import sys
from pathlib import Path

ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))

import visual_match_features as vmf
import importlib.util

spec_face = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
face_mod = importlib.util.module_from_spec(spec_face)
spec_face.loader.exec_module(face_mod)
face_app = face_mod.load_app()

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

# Seg 4.0s 的目标帧：Frame 0 (4s) 和 Frame 1 (9.15s)
target_frames = [
  'runs/visual-auto-20261026/extra-frames/frames/TW-0007/TW-0007-4s.png',
  'runs/twitter-workbench-frames-current/workers/auto/frames/TW-0007/TW-0007-9.150000s-e080b1a4406c.png'
]

def get_hair_palette(img_path):
    img = cv2.imread(str(img_path))
    if img is None: return set()
    h, w, _ = img.shape
    faces = face_mod.faces_for(face_app, img_path, 0.40, 24.0)
    hairs = set()
    for face in faces:
        bbox = face.get("bbox")
        if not bbox: continue
        x1, y1, x2, y2 = [int(v) for v in bbox]
        fw, fh = x2 - x1, y2 - y1
        hy1 = max(0, int(y1 - fh * 0.45))
        hy2 = min(h, int(y1 + fh * 0.15))
        hx1 = max(0, int(x1 - fw * 0.15))
        hx2 = min(w, int(x2 + fw * 0.15))
        patch = img[hy1:hy2, hx1:hx2]
        if patch.size == 0: continue
        hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
        _, s, v = cv2.split(hsv)
        mv, ms = np.mean(v), np.mean(s)
        if mv > 105 and ms > 30:
            hairs.add("blonde")
        elif mv < 65:
            hairs.add("black")
        elif mv < 110:
            hairs.add("brunette")
        else:
            hairs.add("light_brown")
    return hairs

target_hairs = set()
for tf in target_frames:
    target_hairs.update(get_hair_palette(ROOT / tf))
print(f"Target Seg 4s hair palette: {target_hairs}")

# 在 allanal / analonly 中寻找包含黑发女演员的场景
cur = conn.execute("""
    select s.id, s.studio_id, s.title, s.models_json, s.url 
    from scenes s 
    where s.studio_id in ('allanal', 'analonly', 'trueanal')
    order by s.date desc
""")
all_scenes = cur.fetchall()

compatible_scenes = []
print(f"Scanning {len(all_scenes)} scenes for hair compatibility...")
for sc in all_scenes:
    previews = vmf.catalog_previews(conn, sc['id'], limit=2)
    if not previews: continue
    cand_hairs = set()
    for p in previews:
        cand_hairs.update(get_hair_palette(ROOT / p))
    # 必须包含 black，且与 target_hairs 有交集
    if "black" in cand_hairs and ("blonde" in cand_hairs or "light_brown" in cand_hairs or "brunette" in cand_hairs):
        feat = vmf.candidate_features(target_frames, previews)
        outfit = float(feat.get('max_outfit') or 0)
        hsv = float(feat.get('max_outfit_hsv') or 0)
        score = 2.0 * outfit + 0.5 * hsv
        compatible_scenes.append((score, outfit, sc['title'], sc['studio_id'], sc['models_json'], sc['id'], cand_hairs))

compatible_scenes.sort(key=lambda x: x[0], reverse=True)
print(f"\nTop 10 Hair-Compatible Scenes for Seg 4s:")
for cs in compatible_scenes[:10]:
    print(f"Score {cs[0]:.3f} (outfit={cs[1]:.3f}) | {cs[3]} | {cs[2]} | models: {cs[4]} | hairs: {cs[6]}")
