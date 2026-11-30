#!/usr/bin/env python3
"""Apply a conservative auto-accept gate to two-stage reranker predictions.

This is an offline evaluation: it never writes cloud state or archive approvals.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--rerank", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/rerank-outfit.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/gate.json"))
    parser.add_argument("--threshold", type=float, default=0.70)
    parser.add_argument("--margin", type=float, default=0.05)
    args = parser.parse_args()

    data = load_json(Path(args.rerank))
    decisions = []
    accepted = 0
    correct = 0
    for prediction in data["predictions"]:
        top = prediction["top"][0]
        second = prediction["top"][1] if len(prediction["top"]) > 1 else {"probability": 0.0}
        score = float(top["probability"])
        margin = score - float(second["probability"])
        auto = score >= args.threshold and margin >= args.margin
        if auto:
            accepted += 1
            if top["label"] == 1:
                correct += 1
        decisions.append({
            "entry_id": prediction["entry_id"],
            "decision": "auto_accept" if auto else "abstain",
            "reason": ("threshold_and_margin_met" if auto
                       else "low_probability" if score < args.threshold
                       else "low_margin"),
            "scene_id": top["scene_id"],
            "title": top.get("title"),
            "probability": round(score, 4),
            "margin": round(margin, 4),
            "label": top["label"],
        })
    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": str(Path(args.rerank).resolve().relative_to(ROOT)),
        "threshold": args.threshold,
        "margin": args.margin,
        "entries": len(decisions),
        "accepted": accepted,
        "correct": correct,
        "precision": correct / accepted if accepted else None,
        "coverage": accepted / len(decisions) if decisions else None,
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
