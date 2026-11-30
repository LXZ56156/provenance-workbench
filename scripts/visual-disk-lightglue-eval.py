#!/usr/bin/env python3
"""Evaluate DISK + LightGlue geometry on the visual matching benchmark.

DISK requires dimensions divisible by 16. Features are cached per image; the
matcher runs on GPU when available. Geometry is evaluated with MAGSAC++.
"""
from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from kornia.feature import DISK, LightGlueMatcher, laf_from_center_scale_ori
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
QUALITY_CACHE: dict[str, float] = {}
FEATURE_CACHE: dict[str, dict | None] = {}
SKIN_CACHE: dict[str, np.ndarray] = {}


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def frame_quality(path: Path) -> float:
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


def quality_frames(frames: list[str], minimum: float) -> list[str]:
    kept = [frame for frame in frames if frame_quality(ROOT / frame) >= minimum]
    if kept:
        return kept
    return [max(frames, key=lambda frame: frame_quality(ROOT / frame))]


def disk_feature(path: Path, extractor: DISK, device: str) -> dict | None:
    key = str(path)
    if key in FEATURE_CACHE:
        return FEATURE_CACHE[key]
    image = cv2.imread(str(path))
    if image is None:
        FEATURE_CACHE[key] = None
        return None
    height, width = image.shape[:2]
    scale = min(1.0, 896 / max(height, width))
    width = max(16, int(width * scale) // 16 * 16)
    height = max(16, int(height * scale) // 16 * 16)
    image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
    tensor = torch.from_numpy(cv2.cvtColor(image, cv2.COLOR_BGR2RGB)).float()
    tensor = tensor.permute(2, 0, 1).unsqueeze(0).to(device) / 255.0
    with torch.no_grad():
        features = extractor(tensor)[0]
    feature = {
        "keypoints": features.keypoints,
        "descriptors": features.descriptors,
        "shape": (height, width),
    }
    FEATURE_CACHE[key] = feature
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
        ycc = cv2.cvtColor(image, cv2.COLOR_BGR2YCrCb)
        luminance, cr, cb = cv2.split(ycc)
        mask = ((((hue < 25) | (hue > 160)) & (saturation > 30)
                 & (saturation < 180) & (value > 50))
                | ((cr > 133) & (cr < 173) & (cb > 77) & (cb < 127) & (luminance > 40)))
        mask = mask.astype(np.uint8)
    SKIN_CACHE[key] = mask
    return mask


def homography_valid(homography, inliers: int) -> bool:
    if homography is None or inliers < 4:
        return False
    det = float(np.linalg.det(homography))
    singular = np.linalg.svd(homography, compute_uv=False)
    cond = float(singular[0] / max(singular[-1], 1e-12))
    return bool(0.02 <= det <= 50.0 and cond < 1e6)


def match_pair(query: dict, candidate: dict, query_path: Path,
               matcher: LightGlueMatcher, device: str) -> dict:
    empty = {"good": 0, "inliers": 0, "valid": False, "coverage": 0.0,
             "entropy": 0.0, "non_skin": 0.0, "det": None}
    if query is None or candidate is None:
        return empty
    kp1, kp2 = query["keypoints"], candidate["keypoints"]
    if kp1.shape[0] < 4 or kp2.shape[0] < 4:
        return empty
    laf1 = laf_from_center_scale_ori(
        kp1.unsqueeze(0), torch.ones(1, kp1.shape[0], 1, 1, device=device),
        torch.zeros(1, kp1.shape[0], 1, device=device),
    )
    laf2 = laf_from_center_scale_ori(
        kp2.unsqueeze(0), torch.ones(1, kp2.shape[0], 1, 1, device=device),
        torch.zeros(1, kp2.shape[0], 1, device=device),
    )
    with torch.no_grad():
        scores, indices = matcher(query["descriptors"], candidate["descriptors"],
                                  laf1, laf2, hw1=query["shape"], hw2=candidate["shape"])
    if indices.numel() < 8:
        return {**empty, "good": int(indices.shape[0])}
    points1 = kp1[indices[:, 0]].cpu().numpy()
    points2 = kp2[indices[:, 1]].cpu().numpy()
    try:
        homography, mask = cv2.findHomography(
            points1, points2, cv2.USAC_MAGSAC, 5.0, maxIters=10000, confidence=0.999
        )
    except cv2.error:
        return {**empty, "good": int(indices.shape[0])}
    inliers = int(mask.sum()) if mask is not None else 0
    result = {**empty, "good": int(indices.shape[0]), "inliers": inliers,
              "valid": homography_valid(homography, inliers)}
    if homography is not None:
        result["det"] = float(np.linalg.det(homography))
    if mask is not None and inliers >= 4:
        inlier_points = points1[mask.ravel() == 1]
        height, width = query["shape"]
        coverage = float(cv2.contourArea(
            cv2.convexHull(inlier_points.reshape(-1, 1, 2))
        ) / max(width * height, 1))
        result["coverage"] = coverage
        normalised = inlier_points / np.float32([width, height])
        hist, _, _ = np.histogram2d(
            np.clip(normalised[:, 0], 0, 0.999), np.clip(normalised[:, 1], 0, 0.999),
            bins=4, range=[[0, 1], [0, 1]],
        )
        probability = hist.ravel() / max(hist.sum(), 1)
        probability = probability[probability > 0]
        result["entropy"] = float(-(probability * np.log(probability)).sum() / math.log(16))
        skin = skin_mask(query_path, (height, width))
        xs = np.clip(inlier_points[:, 0].astype(int), 0, width - 1)
        ys = np.clip(inlier_points[:, 1].astype(int), 0, height - 1)
        result["non_skin"] = float(1.0 - skin[ys, xs].mean())
    return result


def aggregate(rows: list[dict]) -> dict:
    if not rows:
        return {}
    strong = [row for row in rows if row["valid"] and row["inliers"] >= 20]
    frames = {row["frame"] for row in strong}
    previews = {row["preview"] for row in strong}
    best = max(rows, key=lambda row: row["inliers"])
    return {
        "lg_max_inliers": max(row["inliers"] for row in rows),
        "lg_max_good": max(row["good"] for row in rows),
        "lg_max_coverage": max(row["coverage"] for row in rows),
        "lg_max_non_skin": max(row["non_skin"] for row in rows),
        "lg_frames_hit_20": len(frames),
        "lg_previews_hit_20": len(previews),
        "lg_cross_pairs_20": len({(row["frame"], row["preview"]) for row in strong}),
        "lg_best_non_skin": best["non_skin"],
        "lg_skin_dominated": bool(best["inliers"] >= 20 and best["non_skin"] < 0.5),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/lightglue/eval.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-matching-v2-20261026/lightglue/REPORT.md"))
    parser.add_argument("--min-frame-quality", type=float, default=2.0)
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    base_eval = load_json(Path(args.eval))
    base_candidates = defaultdict(dict)
    for candidate in base_eval["candidates"]:
        base_candidates[candidate["entry_id"]][candidate["candidate_scene_id"]] = candidate

    device = "cuda" if torch.cuda.is_available() else "cpu"
    extractor = DISK.from_pretrained("depth").eval().to(device)
    matcher = LightGlueMatcher("disk", {"depth_confidence": -1, "width_confidence": -1}).eval().to(device)

    pair_rows = []
    candidate_rows = []
    entry_rows = []
    for entry in benchmark["entries"]:
        frames = quality_frames(entry["frames"], args.min_frame_quality)
        frame_features = {frame: disk_feature(ROOT / frame, extractor, device) for frame in frames}
        aggregates = []
        for candidate in entry["candidates"]:
            rows = []
            for preview in candidate.get("previews") or []:
                preview_feature = disk_feature(ROOT / preview, extractor, device)
                for frame in frames:
                    result = match_pair(frame_features.get(frame), preview_feature,
                                        ROOT / frame, matcher, device)
                    row = {**result, "entry_id": entry["entry_id"],
                           "candidate_scene_id": candidate["scene_id"],
                           "frame": frame, "preview": preview,
                           "label": 1 if candidate["role"] == "positive" else 0}
                    rows.append(row)
                    pair_rows.append(row)
            base = base_candidates[entry["entry_id"]].get(candidate["scene_id"], {})
            aggregate_row = {
                **base,
                "entry_id": entry["entry_id"],
                "candidate_scene_id": candidate["scene_id"],
                "title": candidate.get("title"),
                "label": 1 if candidate["role"] == "positive" else 0,
                **aggregate(rows),
            }
            candidate_rows.append(aggregate_row)
            aggregates.append(aggregate_row)
        entry_rows.append({"entry_id": entry["entry_id"], "kind": entry["kind"],
                           "candidates": aggregates})
    entry_rows = [
        entry for entry in entry_rows
        if any(c["label"] == 1 for c in entry["candidates"])
        and any(c["label"] == 0 for c in entry["candidates"])
    ]

    labels = np.array([row["label"] for row in pair_rows])
    pair_auc = {}
    for feature in ["inliers", "good", "coverage", "entropy", "non_skin"]:
        values = np.array([row[feature] for row in pair_rows], dtype=float)
        pair_auc[feature] = (float(roc_auc_score(labels, values))
                             if labels.min() != labels.max() and not np.all(values == values[0])
                             else None)

    ranking = {}
    for feature in ["lg_max_inliers", "lg_max_good", "lg_max_coverage",
                    "lg_max_non_skin", "lg_frames_hit_20", "lg_previews_hit_20",
                    "lg_cross_pairs_20"]:
        hits = total = 0
        mrr = 0.0
        for entry in entry_rows:
            if not any(c["label"] == 1 for c in entry["candidates"]):
                continue
            ranked = sorted(entry["candidates"], key=lambda c: c.get(feature, 0), reverse=True)
            rank = next((i + 1 for i, c in enumerate(ranked) if c["label"] == 1), None)
            total += 1
            if rank == 1:
                hits += 1
            if rank:
                mrr += 1.0 / rank
        ranking[feature] = {"entries": total, "top1": hits / total if total else None,
                            "mrr": mrr / total if total else None}

    proposal = {}
    for entry in entry_rows:
        ranked = sorted(entry["candidates"], key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
        proposal[entry["entry_id"]] = ranked[:3]
    proposal_recall = sum(1 for values in proposal.values()
                          if any(c["label"] == 1 for c in values)) / max(len(proposal), 1)

    feature_sets = {
        "outfit": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                   "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60"],
        "lightglue": ["lg_max_inliers", "lg_max_good", "lg_max_coverage",
                      "lg_max_non_skin", "lg_frames_hit_20", "lg_previews_hit_20",
                      "lg_cross_pairs_20"],
        "combined": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                     "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                     "lg_max_inliers", "lg_max_coverage", "lg_max_non_skin",
                     "lg_frames_hit_20", "lg_previews_hit_20", "lg_cross_pairs_20"],
        "all": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                "max_inliers", "max_non_skin", "frames_hit_20", "previews_hit_20",
                "lg_max_inliers", "lg_max_coverage", "lg_max_non_skin",
                "lg_frames_hit_20", "lg_previews_hit_20", "lg_cross_pairs_20"],
    }
    rerank = {}
    for name, features in feature_sets.items():
        hits = 0
        predictions = []
        for held_out, test in proposal.items():
            train = [c for key, values in proposal.items() if key != held_out for c in values]
            if len({c["label"] for c in train}) < 2:
                continue
            x_train = np.array([[c.get(feature, 0) or 0 for feature in features]
                                for c in train], dtype=float)
            y_train = np.array([c["label"] for c in train])
            scaler = StandardScaler().fit(x_train)
            model = LogisticRegression(class_weight="balanced", max_iter=3000)
            model.fit(scaler.transform(x_train), y_train)
            x_test = scaler.transform(np.array(
                [[c.get(feature, 0) or 0 for feature in features] for c in test], dtype=float
            ))
            probabilities = model.predict_proba(x_test)[:, 1]
            ranked = sorted(zip(test, probabilities), key=lambda item: item[1], reverse=True)
            rank = next((i + 1 for i, (c, _) in enumerate(ranked) if c["label"] == 1), None)
            if rank == 1:
                hits += 1
            predictions.append({
                "entry_id": held_out, "rank": rank,
                "top": [{"scene_id": c["candidate_scene_id"], "label": c["label"],
                         "title": c.get("title"), "probability": round(float(p), 4)}
                        for c, p in ranked],
            })
        rerank[name] = {"top1": hits / len(predictions) if predictions else None,
                        "entries": len(predictions), "predictions": predictions}

    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "benchmark": str(Path(args.benchmark).relative_to(ROOT)),
        "pair_auc": pair_auc,
        "ranking": ranking,
        "proposal_recall": proposal_recall,
        "rerank": rerank,
        "candidates": candidate_rows,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    lines = [
        "# DISK + LightGlue geometry evaluation",
        "",
        f"- created: {result['created_at_utc']}",
        f"- proposal recall (outfit top-3): {proposal_recall:.3f}",
        "",
        "## Pair-level AUC",
        "",
        "| feature | AUC |",
        "|---|---:|",
    ]
    for feature, value in pair_auc.items():
        lines.append(f"| {feature} | {value:.4f} |" if value is not None else f"| {feature} | — |")
    lines += ["", "## Candidate ranking", "", "| feature | entries | top-1 | MRR |", "|---|---:|---:|---:|"]
    for feature, value in ranking.items():
        lines.append(f"| {feature} | {value['entries']} | {value['top1']:.3f} | {value['mrr']:.3f} |")
    lines += ["", "## Top-3 reranker", "", "| feature set | top-1 |", "|---|---:|"]
    for name, value in rerank.items():
        lines.append(f"| {name} | {value['top1']:.3f} |")
    report_path = Path(args.report)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps({
        "pair_auc": pair_auc,
        "ranking": ranking,
        "proposal_recall": proposal_recall,
        "rerank": {name: value["top1"] for name, value in rerank.items()},
    }, ensure_ascii=False, indent=1))
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
