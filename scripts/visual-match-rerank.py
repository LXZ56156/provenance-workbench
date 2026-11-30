#!/usr/bin/env python3
"""Two-stage reranker: propose top-K with outfit HSV, rerank with geometry/semantic features.

The proposal stage is deliberately cheap and high-recall. The reranker is
evaluated leave-one-entry-out so no entry contributes to its own prediction.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]

FEATURE_SETS = {
    "outfit": [
        "max_outfit",
        "max_outfit_hsv",
        "outfit_frames_60",
        "outfit_previews_60",
        "outfit_hsv_frames_50",
        "outfit_hsv_previews_60",
    ],
    "all": [
        "max_inliers",
        "max_mutual_good",
        "max_coverage",
        "max_bbox_coverage",
        "max_non_skin",
        "max_phash",
        "max_color",
        "max_outfit",
        "max_outfit_hsv",
        "non_skin_inliers_max",
        "best_inlier_non_skin",
        "outfit_frames_60",
        "outfit_previews_60",
        "outfit_hsv_frames_50",
        "outfit_hsv_previews_60",
        "frames_hit_20",
        "previews_hit_20",
        "cross_pairs_20",
        "scene_score",
    ],
}


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/rerank.json"))
    parser.add_argument("--top-k", type=int, default=3)
    parser.add_argument("--feature-set", choices=sorted(FEATURE_SETS), default="outfit")
    parser.add_argument("--include-negative-entries", action="store_true",
                        help="add verified wrong-only entries as extra training negatives")
    args = parser.parse_args()
    features = FEATURE_SETS[args.feature_set]

    evaluation = load_json(Path(args.eval))
    entries: dict[str, list[dict]] = {}
    for candidate in evaluation["candidates"]:
        entries.setdefault(candidate["entry_id"], []).append(candidate)
    raw_entries = entries
    entries = {
        key: value for key, value in entries.items()
        if any(c["label"] == 1 for c in value) and any(c["label"] == 0 for c in value)
    }
    negative_rows = []
    if args.include_negative_entries:
        for key, value in raw_entries.items():
            if key in entries or any(c["label"] == 1 for c in value):
                continue
            value.sort(key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
            negative_rows.extend(value[: args.top_k])
    for value in entries.values():
        value.sort(key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)

    proposal = {key: value[: args.top_k] for key, value in entries.items()}
    proposal_hits = sum(1 for value in proposal.values() if any(c["label"] == 1 for c in value))
    proposal_top1 = sum(1 for value in proposal.values() if value and value[0]["label"] == 1)

    predictions = []
    hits = 0
    for held_out, test in proposal.items():
        train = [c for key, value in proposal.items() if key != held_out for c in value]
        train.extend(negative_rows)
        if len({c["label"] for c in train}) < 2:
            continue
        x_train = np.array([[c.get(name, 0) or 0 for name in features] for c in train], dtype=float)
        y_train = np.array([c["label"] for c in train])
        scaler = StandardScaler().fit(x_train)
        model = LogisticRegression(class_weight="balanced", max_iter=3000)
        model.fit(scaler.transform(x_train), y_train)
        x_test = scaler.transform(np.array(
            [[c.get(name, 0) or 0 for name in features] for c in test], dtype=float
        ))
        probabilities = model.predict_proba(x_test)[:, 1]
        ranked = sorted(zip(test, probabilities), key=lambda item: item[1], reverse=True)
        rank = next((i + 1 for i, (c, _) in enumerate(ranked) if c["label"] == 1), None)
        if rank == 1:
            hits += 1
        predictions.append({
            "entry_id": held_out,
            "rank": rank,
            "top": [
                {
                    "scene_id": c["candidate_scene_id"],
                    "label": c["label"],
                    "title": c.get("title"),
                    "probability": round(float(p), 4),
                }
                for c, p in ranked
            ],
        })

    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": str(Path(args.eval).resolve().relative_to(ROOT)),
        "top_k": args.top_k,
        "feature_set": args.feature_set,
        "features": features,
        "entries": len(proposal),
        "proposal_recall": proposal_hits / len(proposal) if proposal else None,
        "proposal_top1": proposal_top1 / len(proposal) if proposal else None,
        "rerank_top1": hits / len(predictions) if predictions else None,
        "predictions": predictions,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "predictions"},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
