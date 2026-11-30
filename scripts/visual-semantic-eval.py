#!/usr/bin/env python3
"""Evaluate FashionSigLIP semantic similarity on the visual matching benchmark.

Uses the same frame-quality filter as visual-match-eval.py, then reports:
  - pair-level AUC for FashionSigLIP cosine;
  - candidate ranking by semantic score;
  - top-3 proposal + leave-one-entry-out reranker with outfit/semantic features.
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
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
QUALITY_CACHE: dict[str, float] = {}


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


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--embeddings", default=str(ROOT / "data/eval/fashion-siglip-embeddings.npz"))
    parser.add_argument("--model-name", default="FashionSigLIP")
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/semantic/eval.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-matching-v2-20261026/semantic/REPORT.md"))
    parser.add_argument("--min-frame-quality", type=float, default=2.0)
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    base_eval = load_json(Path(args.eval))
    embedding_data = np.load(args.embeddings, allow_pickle=True)
    vectors = {path: vector for path, vector in zip(embedding_data["paths"], embedding_data["vectors"])}

    base_candidates = defaultdict(dict)
    for candidate in base_eval["candidates"]:
        base_candidates[candidate["entry_id"]][candidate["candidate_scene_id"]] = candidate

    pair_rows = []
    candidate_rows = []
    entry_rows = []
    for entry in benchmark["entries"]:
        frames = quality_frames(entry["frames"], args.min_frame_quality)
        frame_vectors = [(frame, vectors[frame]) for frame in frames if frame in vectors]
        if not frame_vectors:
            continue
        aggregates = []
        for candidate in entry["candidates"]:
            preview_vectors = [(preview, vectors[preview])
                               for preview in candidate.get("previews") or [] if preview in vectors]
            if not preview_vectors:
                continue
            sims = []
            frame_best = {frame: 0.0 for frame, _ in frame_vectors}
            preview_best = {preview: 0.0 for preview, _ in preview_vectors}
            for frame, frame_vector in frame_vectors:
                for preview, preview_vector in preview_vectors:
                    cosine = float(np.dot(frame_vector, preview_vector))
                    sims.append(cosine)
                    frame_best[frame] = max(frame_best[frame], cosine)
                    preview_best[preview] = max(preview_best[preview], cosine)
                    pair_rows.append({
                        "entry_id": entry["entry_id"],
                        "candidate_scene_id": candidate["scene_id"],
                        "frame": frame,
                        "preview": preview,
                        "label": 1 if candidate["role"] == "positive" else 0,
                        "cosine": cosine,
                    })
            values = np.array(sims, dtype=float)
            best = float(values.max())
            top3 = float(np.sort(values)[-3:].mean()) if len(values) >= 3 else float(values.mean())
            base = base_candidates[entry["entry_id"]].get(candidate["scene_id"], {})
            row = {
                **base,
                "entry_id": entry["entry_id"],
                "candidate_scene_id": candidate["scene_id"],
                "title": candidate.get("title"),
                "label": 1 if candidate["role"] == "positive" else 0,
                "emb_max": best,
                "emb_mean": float(values.mean()),
                "emb_top3_mean": top3,
                "emb_frames_50": sum(1 for value in frame_best.values() if value >= 0.50),
                "emb_frames_60": sum(1 for value in frame_best.values() if value >= 0.60),
                "emb_previews_50": sum(1 for value in preview_best.values() if value >= 0.50),
                "emb_previews_60": sum(1 for value in preview_best.values() if value >= 0.60),
                "emb_frame_count": len(frame_vectors),
            }
            candidate_rows.append(row)
            aggregates.append(row)
        entry_rows.append({
            "entry_id": entry["entry_id"],
            "kind": entry["kind"],
            "candidates": aggregates,
        })

    entry_rows = [
        entry for entry in entry_rows
        if any(c["label"] == 1 for c in entry["candidates"])
        and any(c["label"] == 0 for c in entry["candidates"])
    ]

    labels = np.array([row["label"] for row in pair_rows])
    pair_auc = None
    if labels.min() != labels.max():
        pair_auc = float(roc_auc_score(labels, np.array([row["cosine"] for row in pair_rows])))

    def evaluate(feature: str) -> dict:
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
        return {"entries": total, "top1": hits / total if total else None,
                "mrr": reciprocal / total if total else None}

    ranking = {feature: evaluate(feature) for feature in
               ["emb_max", "emb_mean", "emb_top3_mean", "emb_frames_50", "emb_frames_60",
                "emb_previews_50", "emb_previews_60"]}

    # Proposal: top-3 by outfit_hsv_frames_50 from the base eval, then rerank.
    for row in candidate_rows:
        base = base_candidates[row["entry_id"]].get(row["candidate_scene_id"], {})
        row["outfit_hsv_frames_50"] = base.get("outfit_hsv_frames_50", 0)
        row["outfit_hsv_previews_60"] = base.get("outfit_hsv_previews_60", 0)
        row["max_outfit"] = base.get("max_outfit", 0)
        row["max_outfit_hsv"] = base.get("max_outfit_hsv", 0)
        row["outfit_frames_60"] = base.get("outfit_frames_60", 0)
        row["outfit_previews_60"] = base.get("outfit_previews_60", 0)
        row["max_inliers"] = base.get("max_inliers", 0)
        row["max_non_skin"] = base.get("max_non_skin", 0)
        row["frames_hit_20"] = base.get("frames_hit_20", 0)
        row["previews_hit_20"] = base.get("previews_hit_20", 0)
        row["cross_pairs_20"] = base.get("cross_pairs_20", 0)
    proposal = {}
    for entry in entry_rows:
        ranked = sorted(entry["candidates"], key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
        proposal[entry["entry_id"]] = ranked[:3]
    proposal_recall = sum(1 for values in proposal.values()
                          if any(c["label"] == 1 for c in values)) / max(len(proposal), 1)

    feature_sets = {
        "outfit": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                   "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60"],
        "embedding": ["emb_max", "emb_mean", "emb_top3_mean", "emb_frames_50",
                    "emb_frames_60", "emb_previews_50", "emb_previews_60"],
        "combined": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                     "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                     "emb_max", "emb_mean", "emb_top3_mean", "emb_frames_50",
                     "emb_frames_60", "emb_previews_50", "emb_previews_60"],
        "all": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                "emb_max", "emb_mean", "emb_top3_mean", "emb_frames_50",
                "emb_frames_60", "emb_previews_50", "emb_previews_60",
                "max_inliers", "max_non_skin", "frames_hit_20", "previews_hit_20",
                "cross_pairs_20"],
    }
    rerank = {}
    for name, features in feature_sets.items():
        hits = 0
        predictions = []
        for held_out, test in proposal.items():
            train = [c for key, values in proposal.items() if key != held_out for c in values]
            if len({c["label"] for c in train}) < 2:
                continue
            x_train = np.array([[c.get(feature, 0) or 0 for feature in features] for c in train], dtype=float)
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
                "entry_id": held_out,
                "rank": rank,
                "top": [{"scene_id": c["candidate_scene_id"], "label": c["label"],
                         "title": c.get("title"), "probability": round(float(p), 4)}
                        for c, p in ranked],
            })
        rerank[name] = {"top1": hits / len(predictions) if predictions else None,
                        "entries": len(predictions), "predictions": predictions}

    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model": args.model_name,
        "benchmark": str(Path(args.benchmark).resolve().relative_to(ROOT)),
        "embeddings": str(Path(args.embeddings).resolve().relative_to(ROOT)),
        "pair_auc": pair_auc,
        "ranking": ranking,
        "proposal_recall": proposal_recall,
        "rerank": rerank,
        "candidates": candidate_rows,
        "pairs": pair_rows,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")

    lines = [
        f"# {args.model_name} semantic evaluation",
        "",
        f"- created: {result['created_at_utc']}",
        f"- pair AUC: {pair_auc:.4f}" if pair_auc is not None else "- pair AUC: n/a",
        f"- proposal recall (outfit top-3): {proposal_recall:.3f}",
        "",
        "## Candidate ranking",
        "",
        "| feature | entries | top-1 | MRR |",
        "|---|---:|---:|---:|",
    ]
    for feature, value in ranking.items():
        lines.append(f"| {feature} | {value['entries']} | "
                     f"{value['top1']:.3f} | {value['mrr']:.3f} |")
    lines += ["", "## Top-3 reranker", "", "| feature set | top-1 |", "|---|---:|"]
    for name, value in rerank.items():
        lines.append(f"| {name} | {value['top1']:.3f} |")
    lines += ["", "## Reranker misses", ""]
    for name, value in rerank.items():
        lines.append(f"### {name}")
        for prediction in value["predictions"]:
            if prediction["rank"] != 1:
                lines.append(f"- `{prediction['entry_id']}` rank={prediction['rank']}")
        lines.append("")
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
