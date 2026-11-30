"""Hair color extraction and conflict detection for My Twitter matching.

Uses face bounding boxes (from buffalo_l) to sample the hair patch above the face,
analyzes HSV distributions, and detects obvious visual contradictions (e.g.
black-haired performer mapped to an all-blonde scene).
"""
from __future__ import annotations
from pathlib import Path
import cv2
import numpy as np

try:
    from .memory_guard import bounded_dict_put
except ImportError:
    from memory_guard import bounded_dict_put  # type: ignore

# Cache per file path
_HAIR_CACHE: dict[str, set[str]] = {}

def get_hair_palette(image_path: str | Path, face_app=None, face_mod=None) -> set[str]:
    key = str(Path(image_path).resolve())
    if key in _HAIR_CACHE:
        return set(_HAIR_CACHE[key])
    
    img = cv2.imread(key)
    if img is None:
        bounded_dict_put(_HAIR_CACHE, key, set(), max_entries=800)
        return set()
    
    h, w, _ = img.shape
    faces = []
    if face_app and face_mod:
        try:
            # Resize large image to speed up face detection on CPU
            max_dim = max(h, w)
            if max_dim > 640:
                scale = 640.0 / max_dim
                small_img = cv2.resize(img, (int(w * scale), int(h * scale)))
                small_faces = face_app.get(small_img)
                for f in small_faces:
                    score = float(f.det_score)
                    if score < 0.40: continue
                    x1, y1, x2, y2 = [v / scale for v in f.bbox]
                    if min(x2 - x1, y2 - y1) < 24.0: continue
                    faces.append({"bbox": [x1, y1, x2, y2], "score": score})
            else:
                faces = face_mod.faces_for(face_app, Path(key), 0.40, 24.0)
        except Exception:
            faces = []
    
    hairs = set()
    for face in faces:
        bbox = face.get("bbox")
        if not bbox:
            continue
        x1, y1, x2, y2 = [int(v) for v in bbox]
        fw, fh = x2 - x1, y2 - y1
        hy1 = max(0, int(y1 - fh * 0.45))
        hy2 = min(h, int(y1 + fh * 0.15))
        hx1 = max(0, int(x1 - fw * 0.15))
        hx2 = min(w, int(x2 + fw * 0.15))
        patch = img[hy1:hy2, hx1:hx2]
        if patch.size == 0:
            continue
        hsv = cv2.cvtColor(patch, cv2.COLOR_BGR2HSV)
        _, s, v = cv2.split(hsv)
        mv, ms = float(np.mean(v)), float(np.mean(s))
        if mv < 65:
            hairs.add("black")
        elif mv > 105 and ms > 30:
            hairs.add("blonde")
        elif mv < 115:
            hairs.add("brunette")
        else:
            hairs.add("light_brown")
            
    bounded_dict_put(_HAIR_CACHE, key, hairs, max_entries=800)
    return set(hairs)


def detect_hair_conflict(target_hairs: set[str], candidate_hairs: set[str]) -> tuple[bool, float, str]:
    """Check for explicit, irreconcilable hair color conflicts.
    
    Returns:
        (is_conflict, score_delta, reason)
    """
    if not target_hairs or not candidate_hairs:
        return False, 0.0, "insufficient_hair_data"
    
    # Target clearly has black/dark hair, but candidate has ONLY blonde/light
    if "black" in target_hairs and not ("black" in candidate_hairs or "brunette" in candidate_hairs):
        if "blonde" in candidate_hairs:
            return True, -2.5, "target_has_black_cand_is_all_blonde"
            
    # Target clearly has ONLY blonde hair, but candidate has ONLY black hair
    if "blonde" in target_hairs and not ("blonde" in candidate_hairs or "light_brown" in candidate_hairs):
        if "black" in candidate_hairs and "brunette" not in target_hairs:
            return True, -2.5, "target_has_blonde_cand_is_all_black"
            
    # Positive bonus for shared hair characteristics
    common = target_hairs & candidate_hairs
    if common:
        return False, 0.25, f"hair_matched_{'_'.join(sorted(common))}"
        
    return False, 0.0, "compatible"
