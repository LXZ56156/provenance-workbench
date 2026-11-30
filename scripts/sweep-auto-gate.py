#!/usr/bin/env python3
"""Sweep auto-gate thresholds over saved decisions and optional labels."""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all.json"))
    parser.add_argument("--labels", default=str(ROOT / "data/mike/labels"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/gate-sweep.json"))
    args = parser.parse_args()

    payload = load_json(Path(args.decisions))
    labels = {}
    for path in sorted(Path(args.labels).glob("TW-*.json")):
        if path.name.endswith(".segments.json"):
            continue
        label = load_json(path)
        if label.get("scene_id") and label.get("label") in {"correct", "wrong"}:
            labels[label["task_id"]] = label

    eligible = [row for row in payload["decisions"] if row.get("selected")]
    sweeps = []
    for threshold in (0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5):
        for margin in (0.0, 0.01, 0.02, 0.05, 0.1):
            accepted = [row for row in eligible
                        if row["selected"]["probability"] >= threshold
                        and row["selected"]["margin"] >= margin
                        and row["decision"] != "pool_incomplete"]
            labeled = [row for row in accepted if row["task_id"] in labels]
            correct = sum(
                1 for row in labeled
                if labels[row["task_id"]]["scene_id"] == row["selected"]["scene_id"]
            )
            sweeps.append({
                "threshold": threshold,
                "margin": margin,
                "accepted": len(accepted),
                "coverage": len(accepted) / len(eligible) if eligible else None,
                "labeled_accepted": len(labeled),
                "labeled_correct": correct,
                "labeled_precision": (correct / len(labeled)) if labeled else None,
            })
    result = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "eligible": len(eligible),
        "labeled_tasks": len(labels),
        "sweeps": sweeps,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    for row in sweeps:
        print(f"t={row['threshold']:.2f} m={row['margin']:.2f} "
              f"accepted={row['accepted']}/{len(eligible)} ({row['coverage']:.3f}) "
              f"labeled={row['labeled_correct']}/{row['labeled_accepted']} "
              f"p={row['labeled_precision']}")
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
