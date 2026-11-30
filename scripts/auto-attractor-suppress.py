#!/usr/bin/env python3
"""Suppress cross-task attractor scenes and re-decide from saved top-3 rows.

A scene that appears as the best match for many unrelated tasks is almost always
a generic/colorful poster or storyboard, not the true scene. This post-processor
uses only the saved decisions; no image recomputation and no cloud writes.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def select_best(rows: list[dict], threshold: float, margin: float, attractors: set[str]):
    rows = [row for row in rows
            if row.get("scene_id") not in attractors
            and row.get("pool_complete") and row.get("score", 0) >= threshold]
    rows.sort(key=lambda row: row.get("score", 0), reverse=True)
    if not rows:
        return None, 0.0
    best = rows[0]
    second = rows[1]["score"] if len(rows) > 1 else 0.0
    if best["score"] - second < margin:
        return None, best["score"] - second
    return best, best["score"] - second


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-fixed.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-suppressed.json"))
    parser.add_argument("--max-best", type=int, default=1)
    parser.add_argument("--max-top3", type=int, default=3)
    parser.add_argument("--threshold", type=float, default=1.2)
    parser.add_argument("--margin", type=float, default=0.02)
    args = parser.parse_args()

    payload = load_json(Path(args.decisions))
    decisions = payload["decisions"]

    attractors: set[str] = set()
    counts = Counter()
    changed = 0
    for _ in range(8):
        best_counts = Counter(
            row["selected"]["scene_id"] for row in decisions if row["decision"] == "auto_accept"
        )
        top3_counts = Counter(
            candidate["scene_id"]
            for row in decisions
            for candidate in row.get("top3") or []
        )
        new_attractors = {
            scene for scene, count in best_counts.items() if count > args.max_best
        } | {
            scene for scene, count in top3_counts.items() if count > args.max_top3
        }
        new_attractors -= attractors
        if not new_attractors:
            break
        attractors |= new_attractors
        for row in decisions:
            if row["decision"] != "auto_accept":
                continue
            selected = row.get("selected") or {}
            if selected.get("scene_id") not in new_attractors:
                continue
            replacement, margin = select_best(row.get("top3") or [], args.threshold,
                                              args.margin, attractors)
            changed += 1
            if replacement is None:
                row["decision"] = "abstain"
                row["reason"] = "attractor"
                row["selected_attractor"] = selected.get("scene_id")
                row.pop("selected", None)
                continue
            row["selected"] = {
                "scene_id": replacement["scene_id"],
                "title": replacement.get("title"),
                "preview_shots": replacement.get("preview_shots"),
                "pool_complete": replacement.get("pool_complete"),
                "score": replacement.get("score"),
                "probability": replacement.get("probability"),
                "margin": round(margin, 4),
                "inliers": replacement.get("inliers", 0),
            }
            row["reason"] = "attractor_replaced"

    counts = Counter(row["decision"] for row in decisions)

    result = {
        **{key: value for key, value in payload.items() if key != "decisions"},
        "attractor_suppression": {
            "max_best": args.max_best,
            "max_top3": args.max_top3,
            "attractors": sorted(attractors),
            "changed": changed,
        },
        "counts": dict(Counter(row["decision"] for row in decisions)),
        "decisions": decisions,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "decisions"},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
