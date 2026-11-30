#!/usr/bin/env python3
"""Evaluate visual matching features on the Phase 0 benchmark.

Current baseline uses SIFT + ratio test + RANSAC homography. This script adds a
stricter alternative (mutual nearest neighbour + MAGSAC++, inlier coverage,
spatial entropy and non-skin inlier ratio) so the two can be compared on the
same pairs. It writes pair/candidate features, summary metrics and a report.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_features import outfit_color_signature, outfit_similarity  # noqa: E402

SIFT = cv2.SIFT_create(nfeatures=2000, contrastThreshold=0.02, edgeThreshold=10)
FEATURE_CACHE: dict[str, dict | None] = {}
SHAPE_CACHE: dict[str, tuple[int, int]] = {}
SKIN_CACHE: dict[str, np.ndarray] = {}
OUTFIT_CACHE: dict[str, np.ndarray | None] = {}
OUTFIT_HSV_CACHE: dict[str, np.ndarray | None] = {}
QUALITY_CACHE: dict[str, float] = {}


def frame_quality(path: Path) -> float:
    """Cheap sharpness/exposure/detail score; drops black frames and title cards."""
    key = str(path)
    if key in QUALITY_CACHE:
        return QUALITY_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        QUALITY_CACHE[key] = -1.0
        return -1.0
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
    QUALITY_CACHE[key] = float(score)
    return float(score)


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def image_path(value: str) -> Path:
    path = Path(value)
    return path if path.is_absolute() else ROOT / path


def load_gray(path: Path, max_size: int = 900) -> tuple[np.ndarray | None, tuple[int, int]]:
    image = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if image is None:
        return None, (0, 0)
    height, width = image.shape
    if max(height, width) > max_size:
        scale = max_size / max(height, width)
        image = cv2.resize(image, (int(width * scale), int(height * scale)),
                           interpolation=cv2.INTER_AREA)
    return image, image.shape


def sift_feature(path: Path) -> dict | None:
    key = str(path)
    if key in FEATURE_CACHE:
        return FEATURE_CACHE[key]
    gray, shape = load_gray(path)
    if gray is None:
        FEATURE_CACHE[key] = None
        SHAPE_CACHE[key] = (0, 0)
        return None
    keypoints, desc = SIFT.detectAndCompute(gray, None)
    if desc is None:
        FEATURE_CACHE[key] = None
        SHAPE_CACHE[key] = shape
        return None
    feature = {
        "desc": desc,
        "points": np.float32([kp.pt for kp in keypoints]),
        "shape": shape,
    }
    FEATURE_CACHE[key] = feature
    SHAPE_CACHE[key] = shape
    return feature


def skin_mask(path: Path, shape: tuple[int, int]) -> np.ndarray:
    key = str(path)
    if key in SKIN_CACHE:
        return SKIN_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        mask = np.zeros(shape, dtype=np.uint8)
    else:
        image = cv2.resize(image, (shape[1], shape[0]), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(image, cv2.COLOR_BGR2HSV)
        hue, saturation, value = cv2.split(hsv)
        mask = (((hue < 25) | (hue > 160)) & (saturation > 30)
                & (saturation < 180) & (value > 50)).astype(np.uint8)
    SKIN_CACHE[key] = mask
    return mask


def global_feature(path: Path) -> dict:
    image = cv2.imread(str(path))
    if image is None:
        return {"phash": 0.0, "color": 0.0, "edge": 0.0}
    image = cv2.resize(image, (64, 64), interpolation=cv2.INTER_AREA)
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY).astype(np.float32)
    # 8x8 DCT low-frequency sign hash.
    dct = cv2.dct(gray)
    low = dct[:8, :8]
    median = np.median(low[1:])
    phash = (low > median).astype(np.uint8).flatten()
    color = image.reshape(-1, 3).mean(axis=0).astype(np.float32)
    color = color / (np.linalg.norm(color) or 1.0)
    gx = np.zeros_like(gray)
    gy = np.zeros_like(gray)
    gx[:, 1:-1] = gray[:, 2:] - gray[:, :-2]
    gy[1:-1, :] = gray[2:, :] - gray[:-2, :]
    magnitude = np.hypot(gx, gy)
    angle = (np.arctan2(gy, gx) + math.pi) / (2 * math.pi)
    hist = np.histogram(angle, bins=16, range=(0, 1), weights=magnitude)[0]
    hist = hist / (np.linalg.norm(hist) or 1.0)
    return {"phash": phash, "color": color, "edge": hist.astype(np.float32)}


def pair_global(left: Path, right: Path) -> dict:
    a = global_feature(left)
    b = global_feature(right)
    return {
        "phash": float(1 - np.count_nonzero(a["phash"] != b["phash"]) / 64),
        "color": float(np.dot(a["color"], b["color"])),
        "edge": float(np.dot(a["edge"], b["edge"])),
    }


def outfit_feature(path: Path):
    key = str(path)
    if key not in OUTFIT_CACHE:
        OUTFIT_CACHE[key] = outfit_color_signature(path)
    return OUTFIT_CACHE[key]


def pair_outfit(left: Path, right: Path) -> float:
    value = outfit_similarity(outfit_feature(left), outfit_feature(right))
    return float(value) if value is not None else 0.0


def outfit_hsv_feature(path: Path):
    """Clothing-region HSV histogram that also keeps white and black fabric."""
    key = str(path)
    if key in OUTFIT_HSV_CACHE:
        return OUTFIT_HSV_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        OUTFIT_HSV_CACHE[key] = None
        return None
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
    OUTFIT_HSV_CACHE[key] = histogram
    return histogram


def pair_outfit_hsv(left: Path, right: Path) -> float:
    a = outfit_hsv_feature(left)
    b = outfit_hsv_feature(right)
    if a is None or b is None:
        return 0.0
    return float(cv2.compareHist(a, b, cv2.HISTCMP_INTERSECT))


def homography_valid(homography, inliers: int) -> bool:
    if homography is None or inliers < 4:
        return False
    det = float(np.linalg.det(homography))
    singular = np.linalg.svd(homography, compute_uv=False)
    cond = float(singular[0] / max(singular[-1], 1e-12))
    return bool(0.02 <= det <= 50.0 and cond < 1e6)


def match_features(query: dict | None, candidate: dict | None,
                   query_path: Path, candidate_path: Path) -> dict:
    out = {
        "good": 0, "mutual_good": 0, "inliers": 0, "valid": False,
        "det": None, "cond": None, "coverage": 0.0, "bbox_coverage": 0.0,
        "entropy": 0.0, "non_skin": 0.0, "log_inliers": 0.0,
    }
    if query is None or candidate is None:
        return out
    if len(query["desc"]) < 2 or len(candidate["desc"]) < 2:
        return out
    matcher = cv2.BFMatcher(cv2.NORM_L2)
    forward = matcher.knnMatch(query["desc"], candidate["desc"], k=2)
    reverse = matcher.knnMatch(candidate["desc"], query["desc"], k=2)
    good_forward = [first for first, second in forward
                    if first.distance < 0.75 * second.distance]
    good_reverse = [first for first, second in reverse
                    if first.distance < 0.75 * second.distance]
    out["good"] = len(good_forward)
    reverse_pairs = {(match.queryIdx, match.trainIdx) for match in good_reverse}
    mutual = [match for match in good_forward
              if (match.trainIdx, match.queryIdx) in reverse_pairs]
    out["mutual_good"] = len(mutual)
    if len(mutual) >= 4:
        src = np.float32([query["points"][m.queryIdx] for m in mutual]).reshape(-1, 1, 2)
        dst = np.float32([candidate["points"][m.trainIdx] for m in mutual]).reshape(-1, 1, 2)
        homography, mask = cv2.findHomography(
            src, dst, cv2.USAC_MAGSAC, 5.0, maxIters=10000, confidence=0.999
        )
        if mask is not None:
            inliers = int(mask.sum())
            out["inliers"] = inliers
            inlier_points = src[mask.ravel() == 1].reshape(-1, 2)
        else:
            inlier_points = np.zeros((0, 2), dtype=np.float32)
        if homography is not None:
            out["det"] = float(np.linalg.det(homography))
            singular = np.linalg.svd(homography, compute_uv=False)
            out["cond"] = float(singular[0] / max(singular[-1], 1e-12))
        out["valid"] = homography_valid(homography, out["inliers"])
        if len(inlier_points) >= 4:
            height, width = query["shape"]
            normalised = inlier_points / np.float32([width, height])
            out["coverage"] = float(cv2.contourArea(
                cv2.convexHull(inlier_points.reshape(-1, 1, 2))
            ) / max(width * height, 1))
            x0, y0 = normalised.min(axis=0)
            x1, y1 = normalised.max(axis=0)
            out["bbox_coverage"] = float(max(0.0, (x1 - x0) * (y1 - y0)))
            hist, _, _ = np.histogram2d(
                np.clip(normalised[:, 0], 0, 0.999),
                np.clip(normalised[:, 1], 0, 0.999),
                bins=4, range=[[0, 1], [0, 1]],
            )
            probability = hist.ravel() / max(hist.sum(), 1)
            probability = probability[probability > 0]
            out["entropy"] = float(-(probability * np.log(probability)).sum() / math.log(16))
            mask_skin = skin_mask(query_path, (height, width))
            xs = np.clip(inlier_points[:, 0].astype(int), 0, width - 1)
            ys = np.clip(inlier_points[:, 1].astype(int), 0, height - 1)
            out["non_skin"] = float(1.0 - mask_skin[ys, xs].mean())
        out["log_inliers"] = float(math.log1p(out["inliers"]))
    return out


def aggregate(candidate_rows: list[dict]) -> dict:
    if not candidate_rows:
        return {}
    def best(key):
        values = [row[key] for row in candidate_rows if row.get(key) is not None]
        return max(values) if values else 0.0

    strong_20 = [row for row in candidate_rows if row["valid"] and row["inliers"] >= 20]
    strong_10 = [row for row in candidate_rows if row["valid"] and row["inliers"] >= 10]
    frames_20 = {row["frame"] for row in strong_20}
    previews_20 = {row["preview"] for row in strong_20}
    frames_10 = {row["frame"] for row in strong_10}
    previews_10 = {row["preview"] for row in strong_10}
    cross = {(row["frame"], row["preview"]) for row in strong_20}
    best_inlier_row = max(candidate_rows, key=lambda row: row["inliers"])
    outfit_frames_60 = {row["frame"] for row in candidate_rows if row["outfit"] >= 0.60}
    outfit_previews_60 = {row["preview"] for row in candidate_rows if row["outfit"] >= 0.60}
    outfit_hsv_frames_50 = {row["frame"] for row in candidate_rows if row["outfit_hsv"] >= 0.50}
    outfit_hsv_previews_60 = {row["preview"] for row in candidate_rows if row["outfit_hsv"] >= 0.60}
    return {
        "max_inliers": max(row["inliers"] for row in candidate_rows),
        "max_good": max(row["good"] for row in candidate_rows),
        "max_mutual_good": max(row["mutual_good"] for row in candidate_rows),
        "max_coverage": max(row["coverage"] for row in candidate_rows),
        "max_bbox_coverage": max(row["bbox_coverage"] for row in candidate_rows),
        "max_entropy": max(row["entropy"] for row in candidate_rows),
        "max_non_skin": max(row["non_skin"] for row in candidate_rows),
        "max_phash": max(row["phash"] for row in candidate_rows),
        "max_color": max(row["color"] for row in candidate_rows),
        "max_edge": max(row["edge"] for row in candidate_rows),
        "max_outfit": max(row["outfit"] for row in candidate_rows),
        "max_outfit_hsv": max(row["outfit_hsv"] for row in candidate_rows),
        "max_log_inliers": max(row["log_inliers"] for row in candidate_rows),
        "non_skin_inliers_max": max(row["inliers"] * row["non_skin"] for row in candidate_rows),
        "best_inlier_non_skin": best_inlier_row["non_skin"],
        "skin_dominated": bool(best_inlier_row["inliers"] >= 20
                               and best_inlier_row["non_skin"] < 0.50),
        "outfit_frames_60": len(outfit_frames_60),
        "outfit_previews_60": len(outfit_previews_60),
        "outfit_hsv_frames_50": len(outfit_hsv_frames_50),
        "outfit_hsv_previews_60": len(outfit_hsv_previews_60),
        "frames_hit_20": len(frames_20),
        "previews_hit_20": len(previews_20),
        "frames_hit_10": len(frames_10),
        "previews_hit_10": len(previews_10),
        "cross_pairs_20": len(cross),
        "pairs": len(candidate_rows),
        "valid_pairs": sum(1 for row in candidate_rows if row["valid"]),
        "exact_local": bool(max(row["inliers"] for row in candidate_rows) >= 20
                            and max(row["good"] for row in candidate_rows) >= 40
                            and any(row["valid"] for row in candidate_rows)),
        "cross_shot": bool(len(frames_20) >= 2 and len(previews_20) >= 2),
        "scene_score": float(
            max(row["log_inliers"] * (0.25 + row["coverage"]) * (0.5 + row["non_skin"])
                for row in candidate_rows)
        ),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--benchmark",
        default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"),
    )
    parser.add_argument(
        "--out",
        default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"),
    )
    parser.add_argument(
        "--report",
        default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/REPORT.md"),
    )
    parser.add_argument("--min-frame-quality", type=float, default=2.0)
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    pair_rows: list[dict] = []
    candidate_rows: list[dict] = []
    entry_rows: list[dict] = []

    for entry in benchmark["entries"]:
        frames = [frame for frame in entry["frames"]
                  if frame_quality(image_path(frame)) >= args.min_frame_quality]
        if not frames:
            frames = [max(entry["frames"], key=lambda frame: frame_quality(image_path(frame)))]
        frame_features = {frame: sift_feature(image_path(frame)) for frame in frames}
        candidate_aggregates = []
        for candidate in entry["candidates"]:
            rows = []
            for preview in candidate["previews"]:
                preview_feature = sift_feature(image_path(preview))
                for frame in frames:
                    features = match_features(
                        frame_features.get(frame), preview_feature,
                        image_path(frame), image_path(preview),
                    )
                    globals_ = pair_global(image_path(frame), image_path(preview))
                    row = {
                        **features, **globals_,
                        "outfit": pair_outfit(image_path(frame), image_path(preview)),
                        "outfit_hsv": pair_outfit_hsv(image_path(frame), image_path(preview)),
                        "entry_id": entry["entry_id"],
                        "kind": entry["kind"],
                        "target": entry["target"],
                        "frame": frame,
                        "preview": preview,
                        "candidate_scene_id": candidate["scene_id"],
                        "role": candidate["role"],
                        "label": 1 if candidate["role"] == "positive" else 0,
                    }
                    rows.append(row)
                    pair_rows.append(row)
            aggregate_row = {
                "entry_id": entry["entry_id"],
                "kind": entry["kind"],
                "target": entry["target"],
                "candidate_scene_id": candidate["scene_id"],
                "title": candidate.get("title"),
                "role": candidate["role"],
                "label": 1 if candidate["role"] == "positive" else 0,
                **aggregate(rows),
            }
            candidate_rows.append(aggregate_row)
            candidate_aggregates.append(aggregate_row)
        entry_rows.append({
            "entry_id": entry["entry_id"],
            "kind": entry["kind"],
            "target": entry["target"],
            "positive_scene_id": entry["positive_scene_id"],
            "candidates": candidate_aggregates,
        })

    # Pair-level AUC.
    labels = np.array([row["label"] for row in pair_rows])
    pair_metrics = {}
    for feature in ["inliers", "good", "mutual_good", "coverage", "bbox_coverage",
                    "entropy", "non_skin", "phash", "color", "edge", "outfit",
                    "outfit_hsv", "log_inliers"]:
        values = np.array([row[feature] for row in pair_rows], dtype=float)
        if labels.min() == labels.max() or np.all(values == values[0]):
            pair_metrics[feature] = None
            continue
        pair_metrics[feature] = float(roc_auc_score(labels, values))

    # Candidate-level ranking metrics.
    feature_names = ["max_inliers", "max_good", "max_mutual_good", "max_coverage",
                     "max_bbox_coverage", "max_entropy", "max_non_skin",
                     "max_phash", "max_color", "max_edge", "max_outfit",
                     "max_outfit_hsv", "non_skin_inliers_max", "best_inlier_non_skin",
                     "outfit_frames_60", "outfit_previews_60",
                     "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                     "scene_score", "cross_pairs_20", "frames_hit_20", "previews_hit_20"]
    ranking = {}
    for feature in feature_names:
        hits = 0
        total = 0
        reciprocal = 0.0
        for entry in entry_rows:
            positives = [c for c in entry["candidates"] if c["label"] == 1]
            negatives = [c for c in entry["candidates"] if c["label"] == 0]
            if not positives or not negatives:
                continue
            ranked = sorted(entry["candidates"], key=lambda c: c.get(feature, 0), reverse=True)
            rank = next((i + 1 for i, c in enumerate(ranked) if c["label"] == 1), None)
            total += 1
            if rank == 1:
                hits += 1
            if rank:
                reciprocal += 1.0 / rank
        ranking[feature] = {
            "entries": total,
            "top1": hits / total if total else None,
            "mrr": reciprocal / total if total else None,
        }

    # Logistic regression with leave-one-entry-out over entries that have negatives.
    lr_entries = [entry for entry in entry_rows
                  if any(c["label"] == 0 for c in entry["candidates"])
                  and any(c["label"] == 1 for c in entry["candidates"])]
    lr_feature_names = ["max_inliers", "max_mutual_good", "max_coverage",
                        "max_bbox_coverage", "max_entropy", "max_non_skin",
                        "max_phash", "max_color", "max_edge", "max_outfit",
                        "max_outfit_hsv", "non_skin_inliers_max", "best_inlier_non_skin",
                        "outfit_frames_60", "outfit_previews_60",
                        "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                        "frames_hit_20", "previews_hit_20", "cross_pairs_20"]
    lr_hits = 0
    lr_total = 0
    lr_predictions = []
    for held_out in lr_entries:
        train = [c for entry in lr_entries if entry is not held_out
                 for c in entry["candidates"] if c["label"] in (0, 1)]
        if len({c["label"] for c in train}) < 2:
            continue
        x_train = np.array([[c.get(name, 0) or 0 for name in lr_feature_names] for c in train], dtype=float)
        y_train = np.array([c["label"] for c in train])
        scaler = StandardScaler().fit(x_train)
        model = LogisticRegression(class_weight="balanced", max_iter=2000)
        model.fit(scaler.transform(x_train), y_train)
        test = [c for c in held_out["candidates"] if c["label"] in (0, 1)]
        x_test = scaler.transform(np.array(
            [[c.get(name, 0) or 0 for name in lr_feature_names] for c in test], dtype=float
        ))
        probabilities = model.predict_proba(x_test)[:, 1]
        ranked = sorted(zip(test, probabilities), key=lambda item: item[1], reverse=True)
        rank = next((i + 1 for i, (c, _) in enumerate(ranked) if c["label"] == 1), None)
        lr_total += 1
        if rank == 1:
            lr_hits += 1
        lr_predictions.append({
            "entry_id": held_out["entry_id"],
            "rank": rank,
            "top": [(c["candidate_scene_id"], c["label"], round(float(p), 4))
                    for c, p in ranked[:3]],
        })

    # Current gate top-1 and coverage.
    gate_hits = 0
    gate_total = 0
    gate_rows = []
    for entry in entry_rows:
        positives = [c for c in entry["candidates"] if c["label"] == 1]
        negatives = [c for c in entry["candidates"] if c["label"] == 0]
        if not positives or not negatives:
            continue
        gate_total += 1
        accepted = [c for c in entry["candidates"] if c.get("exact_local")]
        hit = bool(accepted and accepted[0]["label"] == 1)
        if hit:
            gate_hits += 1
        gate_rows.append({
            "entry_id": entry["entry_id"],
            "accepted": [c["candidate_scene_id"] for c in accepted],
            "positive": positives[0]["candidate_scene_id"],
            "hit": hit,
        })

    summary = {
        "schema_version": 1,
        "created_at_utc": now_utc(),
        "benchmark": str(Path(args.benchmark).resolve().relative_to(ROOT)),
        "stats": benchmark["stats"],
        "pair_auc": pair_metrics,
        "candidate_ranking": ranking,
        "logistic_leave_one_entry_out": {
            "entries": lr_total,
            "top1": lr_hits / lr_total if lr_total else None,
            "predictions": lr_predictions,
        },
        "current_gate": {
            "entries": gate_total,
            "top1": gate_hits / gate_total if gate_total else None,
            "rows": gate_rows,
        },
        "failures": [
            {
                "entry_id": entry["entry_id"],
                "positive": next(c["candidate_scene_id"] for c in entry["candidates"] if c["label"] == 1),
                "top3": [
                    {
                        "scene_id": c["candidate_scene_id"],
                        "label": c["label"],
                        "title": c.get("title"),
                        "max_inliers": c.get("max_inliers"),
                        "max_coverage": round(c.get("max_coverage") or 0, 3),
                        "max_non_skin": round(c.get("max_non_skin") or 0, 3),
                        "max_outfit": round(c.get("max_outfit") or 0, 3),
                        "max_color": round(c.get("max_color") or 0, 3),
                        "scene_score": round(c.get("scene_score") or 0, 3),
                    }
                    for c in sorted(entry["candidates"], key=lambda c: c.get("scene_score", 0), reverse=True)[:3]
                ],
            }
            for entry in entry_rows
            if any(c["label"] == 1 for c in entry["candidates"])
            and sorted(entry["candidates"], key=lambda c: c.get("scene_score", 0), reverse=True)[0]["label"] != 1
        ],
        "pairs": pair_rows,
        "candidates": candidate_rows,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=1)

    report_path = Path(args.report)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        "# Visual matching baseline report",
        "",
        f"- created: {summary['created_at_utc']}",
        f"- benchmark: `{summary['benchmark']}`",
        f"- entries: {benchmark['stats']['entries']} "
        f"(task {benchmark['stats']['task_entries']} / segment {benchmark['stats']['segment_entries']})",
        f"- pairs: {benchmark['stats']['pairs']} "
        f"(positive {benchmark['stats']['positive_pairs']} / negative {benchmark['stats']['negative_pairs']})",
        "",
        "## Pair-level AUC",
        "",
        "| feature | AUC |",
        "|---|---:|",
    ]
    for feature, value in pair_metrics.items():
        lines.append(f"| {feature} | {value:.4f} |" if value is not None else f"| {feature} | — |")
    lines += ["", "## Candidate-level ranking", "", "| feature | entries | top-1 | MRR |", "|---|---:|---:|---:|"]
    for feature, value in ranking.items():
        top1 = f"{value['top1']:.3f}" if value["top1"] is not None else "—"
        mrr = f"{value['mrr']:.3f}" if value["mrr"] is not None else "—"
        lines.append(f"| {feature} | {value['entries']} | {top1} | {mrr} |")
    lines += [
        "",
        "## Current gate (exact_local)",
        "",
        f"- top-1: {summary['current_gate']['top1']} on {summary['current_gate']['entries']} entries",
        "",
        "## Logistic regression (leave-one-entry-out)",
        "",
        f"- top-1: {summary['logistic_leave_one_entry_out']['top1']} on "
        f"{summary['logistic_leave_one_entry_out']['entries']} entries",
        "",
        "## Failures (positive not top-1 by scene_score)",
        "",
    ]
    for failure in summary["failures"]:
        lines.append(f"### {failure['entry_id']}")
        lines.append(f"- positive: `{failure['positive']}`")
        for row in failure["top3"]:
            lines.append(
                f"  - `{row['scene_id']}` label={row['label']} inliers={row['max_inliers']} "
                f"coverage={row['max_coverage']} non_skin={row['max_non_skin']} "
                f"score={row['scene_score']} title={row['title']}"
            )
        lines.append("")
    report_path.write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps({
        "pair_auc": pair_metrics,
        "candidate_ranking": ranking,
        "current_gate": summary["current_gate"]["top1"],
        "logistic_loo": summary["logistic_leave_one_entry_out"]["top1"],
        "failures": len(summary["failures"]),
    }, ensure_ascii=False, indent=1))
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
