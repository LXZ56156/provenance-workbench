#!/usr/bin/env python3
"""Evaluate VLM attribute agreement on the visual matching benchmark.

The VLM never decides alone: its structured attributes are added as features to
the same outfit-based top-3 reranker used by the metric-only pipeline.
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
from sklearn.preprocessing import StandardScaler

ROOT = Path(__file__).resolve().parents[1]
QUALITY_CACHE: dict[str, float] = {}
COLOR_GROUPS = {
    "black": {"black", "dark", "charcoal"},
    "white": {"white", "cream", "ivory"},
    "red": {"red", "crimson", "burgundy", "maroon"},
    "pink": {"pink", "rose", "magenta"},
    "purple": {"purple", "violet", "lavender"},
    "blue": {"blue", "navy", "cyan", "teal"},
    "green": {"green", "lime", "olive", "mint"},
    "yellow": {"yellow", "gold", "golden", "mustard"},
    "orange": {"orange", "peach", "coral"},
    "brown": {"brown", "tan", "beige", "chocolate"},
    "grey": {"grey", "gray", "silver"},
}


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
    return kept or [max(frames, key=lambda frame: frame_quality(ROOT / frame))]


def color_group(value) -> str | None:
    if not isinstance(value, str):
        return None
    word = value.strip().lower()
    if not word or word == "null":
        return None
    for group, members in COLOR_GROUPS.items():
        if any(member in word for member in members):
            return group
    return word


def color_score(left, right) -> float | None:
    a, b = color_group(left), color_group(right)
    if a is None or b is None:
        return None
    return 1.0 if a == b else 0.0


def object_set(value) -> set[str]:
    if not isinstance(value, list):
        return set()
    words = set()
    for item in value:
        if not isinstance(item, str):
            continue
        for token in item.lower().replace("-", " ").split():
            if len(token) >= 3 and token not in {"the", "and", "with", "item"}:
                words.add(token.rstrip("s"))
    return words


def room_score(left, right) -> float | None:
    a, b = object_set(left), object_set(right)
    if not a or not b:
        return None
    return len(a & b) / len(a | b)


def tattoo_score(left, right) -> float | None:
    if not isinstance(left, bool) or not isinstance(right, bool):
        return None
    return 1.0 if left == right else 0.0


def attribute_score(target: dict, candidate: dict) -> dict:
    parts = []
    for key in ("upper_color", "lower_color", "glove_color"):
        value = color_score(target.get(key), candidate.get(key))
        if value is not None:
            parts.append((value, 0.6 / 3))
    room = room_score(target.get("room_objects"), candidate.get("room_objects"))
    if room is not None:
        parts.append((room, 0.3))
    tattoo = tattoo_score(target.get("tattoo_visible"), candidate.get("tattoo_visible"))
    if tattoo is not None:
        parts.append((tattoo, 0.1))
    if not parts:
        return {"score": 0.0, "dimensions": 0}
    weight = sum(item[1] for item in parts)
    return {"score": sum(value * weight for value, weight in parts) / weight,
            "dimensions": len(parts)}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--attributes", default=str(ROOT / "data/eval/vlm-attributes.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/vlm/eval.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-matching-v2-20261026/vlm/REPORT.md"))
    parser.add_argument("--min-frame-quality", type=float, default=2.0)
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    base_eval = load_json(Path(args.eval))
    attributes = load_json(Path(args.attributes))["attributes"]
    base_candidates = defaultdict(dict)
    for candidate in base_eval["candidates"]:
        base_candidates[candidate["entry_id"]][candidate["candidate_scene_id"]] = candidate

    candidate_rows = []
    entry_rows = []
    for entry in benchmark["entries"]:
        frames = quality_frames(entry["frames"], args.min_frame_quality)
        aggregates = []
        for candidate in entry["candidates"]:
            frame_scores = []
            for frame in frames:
                if frame not in attributes:
                    continue
                for preview in (candidate.get("previews") or []):
                    if preview not in attributes:
                        continue
                    result = attribute_score(attributes[frame], attributes[preview])
                    if result["dimensions"]:
                        frame_scores.append(result["score"])
            if not frame_scores:
                continue
            base = base_candidates[entry["entry_id"]].get(candidate["scene_id"], {})
            row = {
                **base,
                "entry_id": entry["entry_id"],
                "candidate_scene_id": candidate["scene_id"],
                "title": candidate.get("title"),
                "label": 1 if candidate["role"] == "positive" else 0,
                "vlm_max": max(frame_scores),
                "vlm_mean": float(np.mean(frame_scores)),
                "vlm_pairs": len(frame_scores),
                "vlm_frames_60": sum(1 for score in frame_scores if score >= 0.60),
                "vlm_frames_80": sum(1 for score in frame_scores if score >= 0.80),
                "vlm_previews_60": sum(1 for score in frame_scores if score >= 0.60),
            }
            candidate_rows.append(row)
            aggregates.append(row)
        entry_rows.append({"entry_id": entry["entry_id"], "kind": entry["kind"],
                           "candidates": aggregates})
    entry_rows = [
        entry for entry in entry_rows
        if any(c["label"] == 1 for c in entry["candidates"])
        and any(c["label"] == 0 for c in entry["candidates"])
    ]

    ranking = {}
    for feature in ["vlm_max", "vlm_mean", "vlm_frames_60", "vlm_frames_80", "vlm_previews_60"]:
        hits = total = 0
        mrr = 0.0
        for entry in entry_rows:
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
        "vlm": ["vlm_max", "vlm_mean", "vlm_frames_60", "vlm_frames_80", "vlm_previews_60"],
        "combined": ["max_outfit", "max_outfit_hsv", "outfit_frames_60",
                     "outfit_previews_60", "outfit_hsv_frames_50", "outfit_hsv_previews_60",
                     "vlm_max", "vlm_mean", "vlm_frames_60", "vlm_frames_80", "vlm_previews_60"],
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
            predictions.append({"entry_id": held_out, "rank": rank,
                                "top": [{"scene_id": c["candidate_scene_id"], "label": c["label"],
                                         "title": c.get("title"), "probability": round(float(p), 4)}
                                        for c, p in ranked]})
        rerank[name] = {"top1": hits / len(predictions) if predictions else None,
                        "entries": len(predictions), "predictions": predictions}

    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "benchmark": str(Path(args.benchmark).resolve().relative_to(ROOT)),
        "attributes": str(Path(args.attributes).resolve().relative_to(ROOT)),
        "ranking": ranking,
        "proposal_recall": proposal_recall,
        "rerank": rerank,
        "candidates": candidate_rows,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    lines = [
        "# VLM attribute evaluation",
        "",
        f"- created: {result['created_at_utc']}",
        f"- attributes: `{result['attributes']}`",
        f"- proposal recall (outfit top-3): {proposal_recall:.3f}",
        "",
        "## Candidate ranking",
        "",
        "| feature | entries | top-1 | MRR |",
        "|---|---:|---:|---:|",
    ]
    for feature, value in ranking.items():
        lines.append(f"| {feature} | {value['entries']} | {value['top1']:.3f} | {value['mrr']:.3f} |")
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
    print(json.dumps({"ranking": ranking, "proposal_recall": proposal_recall,
                      "rerank": {name: value["top1"] for name, value in rerank.items()}},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
