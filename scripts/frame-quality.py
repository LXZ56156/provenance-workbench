#!/usr/bin/env python3
"""Score local stills for sharpness, exposure and detail.

Reads JSON from stdin: {"paths": ["..."]}. Local only; no network, no writes to
the source frames. The caller decides how many top frames to keep.
"""
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np

_FACE_APP = None
_FACE_APP_FAILED = False


def face_app():
    """Detection-only InsightFace app (no recognition embeddings)."""
    global _FACE_APP, _FACE_APP_FAILED
    if _FACE_APP is not None or _FACE_APP_FAILED:
        return _FACE_APP
    try:
        from insightface.app import FaceAnalysis
        app = FaceAnalysis(name="buffalo_l",
                           root=str(Path(__file__).resolve().parents[1] / "models/insightface"),
                           providers=["CPUExecutionProvider"],
                           allowed_modules=["detection"])
        app.prepare(ctx_id=-1, det_size=(640, 640))
        _FACE_APP = app
    except Exception:
        _FACE_APP_FAILED = True
    return _FACE_APP


def face_info(image):
    """Return (face_count, largest_face_area_ratio).

    Sharpness alone favours extreme genital close-ups: those frames have no
    face and cannot establish performer identity or scene context. A modest
    face bonus plus a close-up penalty keeps at least one comparable frame in
    the selected set. OpenCV 5 removed Haar cascades, so use the local
    InsightFace detector that the rest of the pipeline already ships.
    """
    app = face_app()
    if app is None:
        return 0, 0.0
    try:
        faces = app.get(image)
    except Exception:
        return 0, 0.0
    height, width = image.shape[:2]
    area = float(height * width) or 1.0
    largest = 0.0
    count = 0
    for face in faces:
        if float(getattr(face, "det_score", 0)) < 0.5:
            continue
        x1, y1, x2, y2 = [float(v) for v in face.bbox]
        if min(x2 - x1, y2 - y1) < 24:
            continue
        count += 1
        largest = max(largest, (x2 - x1) * (y2 - y1) / area)
    return count, largest


def score_one(path):
    image = cv2.imread(str(path))
    if image is None:
        return {"path": path, "score": -1.0, "valid": False, "reason": "unreadable"}
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    brightness = float(gray.mean())
    dark_fraction = float((gray < 16).mean())
    histogram = np.bincount(gray.ravel(), minlength=256).astype(np.float64)
    probabilities = histogram / max(1.0, histogram.sum())
    nonzero = probabilities[probabilities > 0]
    entropy = float(-(nonzero * np.log2(nonzero)).sum())
    exposure = min(1.5, max(0.5, brightness / 128.0))
    detail = min(1.0, entropy / 8.0)
    score = math.log1p(max(0.0, sharpness)) * max(0.0, 1.0 - dark_fraction) * exposure * (0.5 + 0.5 * detail)
    face_count, face_ratio = face_info(image)
    score *= 1.0 + min(face_count, 2) * 0.25
    if face_ratio > 0.45:
        score *= 0.7
    return {"path": path, "score": round(float(score), 6), "valid": True,
            "sharpness": round(sharpness, 3), "brightness": round(brightness, 3),
            "dark_fraction": round(dark_fraction, 6), "entropy": round(entropy, 4),
            "face_count": int(face_count), "face_ratio": round(float(face_ratio), 4),
            "width": int(image.shape[1]), "height": int(image.shape[0])}


def main():
    try:
        payload = json.load(sys.stdin)
        paths = payload.get("paths", [])
        if not isinstance(paths, list):
            raise ValueError("paths must be a list")
        items = [score_one(str(Path(value))) for value in paths]
        print(json.dumps({"schema_version": 1, "items": items}, ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({"schema_version": 1, "error": str(error)[:500], "items": []}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
