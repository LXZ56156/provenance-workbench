"""Shared local visual-match features used by the auto pipeline.

No network, no cloud writes. The functions here mirror the benchmark evaluator
so training and production use the same feature definitions.
"""
from __future__ import annotations

import math
import re
import sqlite3
from pathlib import Path

import cv2
import numpy as np

try:
    from .memory_guard import bounded_dict_put
    from .visual_features import outfit_color_signature, outfit_similarity, sift_features, sift_match
except ImportError:  # direct script import
    from memory_guard import bounded_dict_put  # type: ignore
    from visual_features import outfit_color_signature, outfit_similarity, sift_features, sift_match

ROOT = Path(__file__).resolve().parents[2]
QUALITY_CACHE: dict[str, float] = {}
OUTFIT_CACHE: dict[str, np.ndarray | None] = {}
_FACE_APP = None
_FACE_APP_FAILED = False


def _face_info(image) -> tuple[int, float]:
    """Detection-only InsightFace pass; shares CUDA/CPU runtime helper."""
    global _FACE_APP, _FACE_APP_FAILED
    if _FACE_APP is None and not _FACE_APP_FAILED:
        try:
            try:
                from .onnx_runtime import get_shared_face_app
            except ImportError:
                from onnx_runtime import get_shared_face_app  # type: ignore
            app = get_shared_face_app(ROOT / "models/insightface")
            if app is None:
                _FACE_APP_FAILED = True
            else:
                _FACE_APP = app
        except Exception:
            _FACE_APP_FAILED = True
    if _FACE_APP is None:
        return 0, 0.0
    try:
        faces = _FACE_APP.get(image)
    except Exception:
        return 0, 0.0
    height, width = image.shape[:2]
    area = float(height * width) or 1.0
    count = 0
    largest = 0.0
    for face in faces:
        if float(getattr(face, "det_score", 0)) < 0.5:
            continue
        x1, y1, x2, y2 = [float(value) for value in face.bbox]
        if min(x2 - x1, y2 - y1) < 24:
            continue
        count += 1
        largest = max(largest, (x2 - x1) * (y2 - y1) / area)
    return count, largest
SHOT_RE = re.compile(r"/(\d+)(?:-c\d+x\d+|-1920x1080|-1280x720|-1200x0)?\.(?:jpg|jpeg|png|webp)$", re.I)


def frame_quality(path: Path) -> float:
    key = str(path)
    if key in QUALITY_CACHE:
        return QUALITY_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        return bounded_dict_put(QUALITY_CACHE, key, -1.0, max_entries=1000)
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
    score = (math.log1p(max(0.0, sharpness)) * max(0.0, 1.0 - dark_fraction)
             * exposure * (0.5 + 0.5 * detail))
    face_count, face_ratio = _face_info(image)
    score *= 1.0 + min(face_count, 2) * 0.25
    if face_ratio > 0.45:
        score *= 0.7
    return bounded_dict_put(QUALITY_CACHE, key, float(score), max_entries=1000)


def quality_frames(paths: list[str], minimum: float = 2.0, maximum: int = 6,
                   score_limit: int = 24) -> list[str]:
    existing = [path for path in paths if (ROOT / path).exists()]
    if not existing:
        return []
    # Deduplicate frames by extracted timestamp to avoid repeated identical still frames
    seen_times: dict[float | str, str] = {}
    time_re = re.compile(r'-([\d.]+)s-[a-f0-9]+\.png$', re.IGNORECASE)
    for p in existing:
        m = time_re.search(Path(p).name)
        t_key = round(float(m.group(1)), 2) if m else p
        if t_key not in seen_times:
            seen_times[t_key] = p
        else:
            prev_p = seen_times[t_key]
            if frame_quality(ROOT / p) > frame_quality(ROOT / prev_p):
                seen_times[t_key] = p
    existing = list(seen_times.values())
    if len(existing) > score_limit:
        step = (len(existing) - 1) / (score_limit - 1)
        existing = [existing[round(index * step)] for index in range(score_limit)]
    kept = [path for path in existing if frame_quality(ROOT / path) >= minimum]
    if not kept:
        kept = [max(existing, key=lambda path: frame_quality(ROOT / path))]
    kept.sort(key=lambda path: frame_quality(ROOT / path), reverse=True)
    return kept[:maximum]


def outfit_hsv_feature(path: Path) -> np.ndarray | None:
    key = str(path)
    if key in OUTFIT_CACHE:
        return OUTFIT_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        return bounded_dict_put(OUTFIT_CACHE, key, None, max_entries=800)
    height, width = image.shape[:2]
    if width > 480:
        image = cv2.resize(image, (480, round(480 * height / width)),
                           interpolation=cv2.INTER_AREA)
    hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
    hue, saturation, value = cv2.split(hsv)
    ycc = cv2.cvtColor(image, cv2.COLOR_BGR2YCrCb)
    luminance, cr, cb = cv2.split(ycc)
    skin_hsv = (((hue < 25) | (hue > 160)) & (saturation > 30)
                & (saturation < 180) & (value > 50))
    skin_ycc = ((cr > 133) & (cr < 173) & (cb > 77) & (cb < 127) & (luminance > 40))
    skin = (skin_hsv | skin_ycc).astype(np.uint8)
    kernel_size = max(9, (min(image.shape[:2]) // 8) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    near_skin = cv2.dilate(skin, kernel) > 0
    clothing = (near_skin & (skin == 0)).astype(np.uint8)
    histogram = cv2.calcHist(
        [hsv], [0, 1, 2], clothing, [12, 4, 4], [0, 180, 0, 256, 0, 256]
    )
    histogram = cv2.normalize(histogram, histogram).flatten().astype(np.float32)
    return bounded_dict_put(OUTFIT_CACHE, key, histogram, max_entries=800)


def pair_outfit_hsv(left: Path, right: Path) -> float:
    a = outfit_hsv_feature(left)
    b = outfit_hsv_feature(right)
    if a is None or b is None:
        return 0.0
    return float(cv2.compareHist(a, b, cv2.HISTCMP_INTERSECT))


def pair_outfit(left: Path, right: Path) -> float:
    return outfit_similarity(outfit_color_signature(left), outfit_color_signature(right)) or 0.0


def pair_inliers(left: Path, right: Path) -> int:
    """Valid SIFT/RANSAC inliers; used only as a near-tie breaker."""
    result = sift_match(sift_features(left), sift_features(right))
    return int(result["inliers"]) if result["valid"] else 0


def candidate_inliers(frames: list[str], previews: list[str]) -> int:
    best = 0
    for frame in frames:
        for preview in previews:
            best = max(best, pair_inliers(ROOT / frame, ROOT / preview))
    return best


def candidate_features(frames: list[str], previews: list[str]) -> dict:
    """The six outfit features used by the trained reranker."""
    hsv_values = []
    outfit_values = []
    frame_hsv = {frame: 0.0 for frame in frames}
    preview_hsv = {preview: 0.0 for preview in previews}
    frame_outfit = {frame: 0.0 for frame in frames}
    preview_outfit = {preview: 0.0 for preview in previews}
    for frame in frames:
        for preview in previews:
            hsv = pair_outfit_hsv(ROOT / frame, ROOT / preview)
            outfit = pair_outfit(ROOT / frame, ROOT / preview)
            hsv_values.append(hsv)
            outfit_values.append(outfit)
            frame_hsv[frame] = max(frame_hsv[frame], hsv)
            preview_hsv[preview] = max(preview_hsv[preview], hsv)
            frame_outfit[frame] = max(frame_outfit[frame], outfit)
            preview_outfit[preview] = max(preview_outfit[preview], outfit)
    if not hsv_values:
        return {
            "max_outfit": 0.0, "max_outfit_hsv": 0.0,
            "outfit_frames_60": 0, "outfit_previews_60": 0,
            "outfit_hsv_frames_50": 0, "outfit_hsv_previews_60": 0,
            "pairs": 0,
        }
    return {
        "max_outfit": float(max(outfit_values)),
        "max_outfit_hsv": float(max(hsv_values)),
        "outfit_frames_60": sum(1 for value in frame_outfit.values() if value >= 0.60),
        "outfit_previews_60": sum(1 for value in preview_outfit.values() if value >= 0.60),
        "outfit_hsv_frames_50": sum(1 for value in frame_hsv.values() if value >= 0.50),
        "outfit_hsv_previews_60": sum(1 for value in preview_hsv.values() if value >= 0.60),
        "pairs": len(hsv_values),
    }


def shot_index(url: str) -> int | None:
    match = SHOT_RE.search(url or "")
    return int(match.group(1)) if match else None


def catalog_previews(conn: sqlite3.Connection, scene_id: str, limit: int = 9) -> list[str]:
    rows = conn.execute(
        "select url, path, width, height from previews where scene_id=? and status='ok' "
        "and path is not null",
        (scene_id,),
    ).fetchall()
    by_shot: dict[int, tuple[int, int, str]] = {}
    remaining: list[tuple[int, int, str]] = []
    for url, path, width, height in rows:
        index = shot_index(url)
        candidate = (int(width or 0), int(height or 0), path)
        if index is None:
            remaining.append(candidate)
            continue
        current = by_shot.get(index)
        if current is None or candidate[:2] > current[:2]:
            by_shot[index] = candidate
    ordered = [by_shot[index] for index in sorted(by_shot)]
    ordered.extend(sorted(remaining, key=lambda item: item[:2], reverse=True))
    # Storyboard cells are often 100x56 thumbnails. They are useless for a
    # side-by-side visual check and add noise to outfit matching, so prefer
    # full-size scene stills; fall back to the raw list when nothing is large.
    large = [item for item in ordered if item[0] >= 240]
    if large:
        ordered = large
    return [path for _, _, path in ordered[:limit]]
