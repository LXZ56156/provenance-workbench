#!/usr/bin/env python3
"""Train and persist the outfit-only top-3 reranker.

The saved JSON is deliberately small and dependency-free at inference time:
standardization vectors plus logistic-regression coefficients.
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
FEATURES = [
    "max_outfit",
    "max_outfit_hsv",
    "outfit_previews_60",
    "outfit_hsv_previews_60",
]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--out", default=str(ROOT / "models/outfit-reranker-v1.json"))
    parser.add_argument("--top-k", type=int, default=3)
    args = parser.parse_args()

    evaluation = load_json(Path(args.eval))
    entries: dict[str, list[dict]] = {}
    for candidate in evaluation["candidates"]:
        entries.setdefault(candidate["entry_id"], []).append(candidate)
    raw_entries = entries
    entries = {
        key: value for key, value in entries.items()
        if any(c["label"] == 1 for c in value) and any(c["label"] == 0 for c in value)
    }
    training = []
    for value in entries.values():
        value.sort(key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
        training.extend(value[: args.top_k])
    for key, value in raw_entries.items():
        if key in entries or any(c["label"] == 1 for c in value):
            continue
        value.sort(key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
        training.extend(value[: args.top_k])
    x = np.array([[c.get(feature, 0) or 0 for feature in FEATURES] for c in training], dtype=float)
    y = np.array([c["label"] for c in training])
    scaler = StandardScaler().fit(x)
    model = LogisticRegression(class_weight="balanced", max_iter=3000, C=0.1)
    model.fit(scaler.transform(x), y)
    probabilities = model.predict_proba(scaler.transform(x))[:, 1]
    predictions = (probabilities >= 0.5).astype(int)
    model_data = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": str(Path(args.eval).resolve().relative_to(ROOT)),
        "top_k": args.top_k,
        "entries": len(entries),
        "training_rows": len(training),
        "features": FEATURES,
        "mean": scaler.mean_.tolist(),
        "scale": scaler.scale_.tolist(),
        "coef": model.coef_[0].tolist(),
        "intercept": float(model.intercept_[0]),
        "in_sample_accuracy": float((predictions == y).mean()),
        "note": "Four outfit features, C=0.1, trained on benchmark top-3 plus verified wrong-only entries; small-sample, re-train after label expansion.",
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(model_data, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in model_data.items() if key not in {"mean", "scale", "coef"}},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
