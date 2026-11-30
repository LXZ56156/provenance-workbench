#!/usr/bin/env python3
"""Selective VLM tie-breaker for the two-stage outfit reranker.

B is used only when the outfit reranker's top-2 margin is extremely small.
Otherwise the metric-only decision is kept. This is an offline evaluation.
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
    parser.add_argument("--outfit", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/rerank-outfit.json"))
    parser.add_argument("--vlm", default=str(ROOT / "runs/visual-matching-v2-20261026/vlm/eval.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/vlm/selective.json"))
    parser.add_argument("--outfit-margin", type=float, default=0.01)
    parser.add_argument("--vlm-margin", type=float, default=0.10)
    args = parser.parse_args()

    outfit = load_json(Path(args.outfit))
    vlm = load_json(Path(args.vlm))["rerank"]["vlm"]
    vlm_map = {prediction["entry_id"]: prediction for prediction in vlm["predictions"]}

    decisions = []
    correct = 0
    overrides = 0
    override_correct = 0
    for prediction in outfit["predictions"]:
        if prediction["rank"] is None or not prediction["top"]:
            continue
        top = prediction["top"][0]
        second = prediction["top"][1] if len(prediction["top"]) > 1 else {"probability": 0.0}
        margin = float(top["probability"]) - float(second["probability"])
        choice = top
        source = "outfit"
        if margin < args.outfit_margin and prediction["entry_id"] in vlm_map:
            vlm_prediction = vlm_map[prediction["entry_id"]]
            vlm_top = vlm_prediction["top"][0]
            vlm_second = (vlm_prediction["top"][1]
                          if len(vlm_prediction["top"]) > 1 else {"probability": 0.0})
            vlm_margin = float(vlm_top["probability"]) - float(vlm_second["probability"])
            if vlm_margin >= args.vlm_margin:
                choice = vlm_top
                source = "vlm_override"
                overrides += 1
                if choice["label"] == 1:
                    override_correct += 1
            else:
                source = "outfit_ambiguous_abstain"
        if choice["label"] == 1:
            correct += 1
        decisions.append({
            "entry_id": prediction["entry_id"],
            "decision": choice["scene_id"],
            "title": choice.get("title"),
            "source": source,
            "outfit_margin": round(margin, 4),
            "vlm_margin": (round(float(vlm_map[prediction["entry_id"]]["top"][0]["probability"])
                                 - float(vlm_map[prediction["entry_id"]]["top"][1]["probability"]), 4)
                           if prediction["entry_id"] in vlm_map
                           and len(vlm_map[prediction["entry_id"]]["top"]) > 1 else None),
            "label": choice["label"],
        })
    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "outfit": str(Path(args.outfit).resolve().relative_to(ROOT)),
        "vlm": str(Path(args.vlm).resolve().relative_to(ROOT)),
        "outfit_margin": args.outfit_margin,
        "vlm_margin": args.vlm_margin,
        "entries": len(decisions),
        "correct": correct,
        "top1": correct / len(decisions) if decisions else None,
        "overrides": overrides,
        "override_correct": override_correct,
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
