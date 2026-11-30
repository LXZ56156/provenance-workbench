#!/usr/bin/env python3
"""Compare auto-pipeline decisions with user task labels (local only)."""
from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all.json"))
    parser.add_argument("--labels", default=str(ROOT / "data/mike/labels"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/label-eval.json"))
    args = parser.parse_args()

    payload = load_json(Path(args.decisions))
    decisions = {row["task_id"]: row for row in payload["decisions"]}
    labels = {}
    for path in sorted(Path(args.labels).glob("TW-*.json")):
        if path.name.endswith(".segments.json"):
            continue
        label = load_json(path)
        if label.get("scene_id") and label.get("label") in {"correct", "wrong"}:
            labels[label["task_id"]] = label

    rows = []
    counts = Counter()
    for task_id, label in sorted(labels.items()):
        decision = decisions.get(task_id)
        if not decision:
            counts["not_in_auto"] += 1
            continue
        expected = label["scene_id"]
        selected = (decision.get("selected") or {}).get("scene_id")
        top3 = [row.get("scene_id") for row in decision.get("top3") or []]
        row = {
            "task_id": task_id,
            "label": label["label"],
            "expected_scene_id": expected,
            "decision": decision["decision"],
            "reason": decision.get("reason"),
            "selected_scene_id": selected,
            "selected_matches_label": bool(selected and selected == expected),
            "expected_in_top3": expected in top3,
            "selected_score": (decision.get("selected") or {}).get("score"),
            "selected_probability": (decision.get("selected") or {}).get("probability"),
            "selected_margin": (decision.get("selected") or {}).get("margin"),
        }
        if label["label"] == "correct":
            row["verdict"] = "correct" if row["selected_matches_label"] else "known_wrong"
        elif row["selected_matches_label"]:
            row["verdict"] = "known_wrong"
        else:
            row["verdict"] = "unknown"
        rows.append(row)
        counts[decision["decision"]] += 1
        if decision["decision"] == "auto_accept":
            counts["auto_accept_" + row["verdict"]] += 1
        if expected in top3:
            counts["expected_in_top3"] += 1

    accepted = counts["auto_accept"]
    known = counts["auto_accept_correct"] + counts["auto_accept_known_wrong"]
    result = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "labeled_tasks": len(labels),
        "evaluated_tasks": len(rows),
        "counts": dict(counts),
        "auto_precision_known": (counts["auto_accept_correct"] / known) if known else None,
        "auto_known_labeled": known,
        "auto_unknown": counts["auto_accept_unknown"],
        "auto_coverage": (accepted / len(rows)) if rows else None,
        "rows": rows,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"},
                     ensure_ascii=False, indent=1))
    for row in rows:
        flag = "OK" if row["selected_matches_label"] else "--"
        print(f"{row['task_id']} {row['label']:7s} {row['decision']:15s} {flag} "
              f"p={row['selected_probability']} m={row['selected_margin']} "
              f"expected_in_top3={row['expected_in_top3']}")
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
