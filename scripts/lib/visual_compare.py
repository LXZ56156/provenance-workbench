"""Shared direct frame-to-preview comparison used by the CLIs."""
import numpy as np

from .memory_guard import bounded_dict_put
from .visual_features import global_features as _raw_global_features
from .visual_features import global_similarity, sift_match
from .visual_features import sift_features as _raw_sift_features

GATE = {"min_sift_inliers": 20, "min_sift_good": 40, "min_edge": 0.74}

_GLOBAL_CACHE = {}
_SIFT_CACHE = {}

def global_features(path):
    k = str(path)
    if k not in _GLOBAL_CACHE:
        bounded_dict_put(_GLOBAL_CACHE, k, _raw_global_features(path), max_entries=600)
    return _GLOBAL_CACHE[k]

def sift_features(path):
    k = str(path)
    if k not in _SIFT_CACHE:
        bounded_dict_put(_SIFT_CACHE, k, _raw_sift_features(path), max_entries=256)
    return _SIFT_CACHE[k]


def compare(frames, candidate_images):
    best = None
    for candidate_image in candidate_images:
        candidate_global = global_features(candidate_image)
        candidate_sift = sift_features(candidate_image)
        rows = []
        for frame in frames:
            rows.append({**global_similarity(global_features(frame), candidate_global),
                         **sift_match(sift_features(frame), candidate_sift)})
        current = {
            "phash": float(np.mean([row["phash"] for row in rows])),
            "dhash": float(np.mean([row["dhash"] for row in rows])),
            "color": float(np.mean([row["color"] for row in rows])),
            "edge": float(np.mean([row["edge"] for row in rows])),
            "sift_good": max(row["good"] for row in rows),
            "sift_inliers": max(row["inliers"] for row in rows),
        }
        if best is None or (current["sift_inliers"] * 4 + current["sift_good"]) > (best["sift_inliers"] * 4 + best["sift_good"]):
            best = current
    if best is None:
        raise ValueError("no candidate images")
    eligible = (best["sift_inliers"] >= GATE["min_sift_inliers"] and best["sift_good"] >= GATE["min_sift_good"]
                and best["edge"] >= GATE["min_edge"])
    return {"signals": {key: round(value, 4) for key, value in best.items()},
            "score": 4 * best["sift_inliers"] + best["sift_good"],
            "auto_confirm_eligible": eligible, "gate": GATE}
