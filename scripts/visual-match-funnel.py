#!/usr/bin/env python3
"""Funnel report for the visual matching benchmark.

Separates candidate-pool loss from ranking/verification loss:
  catalog scene -> preview count -> present in candidate list -> rank.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/funnel.json"))
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    evaluation = load_json(Path(args.eval))
    candidates_by_entry = defaultdict(list)
    for candidate in evaluation["candidates"]:
        candidates_by_entry[candidate["entry_id"]].append(candidate)
    conn = sqlite3.connect(args.catalog)

    rows = []
    for entry in benchmark["entries"]:
        positive = entry.get("positive_scene_id")
        if not positive:
            continue
        scene = conn.execute(
            "select id, studio_id, title from scenes where id=?", (positive,)
        ).fetchone()
        preview_count = conn.execute(
            "select count(*) from previews where scene_id=? and status='ok'", (positive,)
        ).fetchone()[0]
        candidates = candidates_by_entry.get(entry["entry_id"], [])
        positive_row = next((c for c in candidates if c["label"] == 1), None)
        in_candidates = positive_row is not None
        rank_outfit = None
        rank_gate = None
        if candidates:
            ranked = sorted(candidates, key=lambda c: c.get("outfit_hsv_frames_50", 0), reverse=True)
            rank_outfit = next((i + 1 for i, c in enumerate(ranked) if c["label"] == 1), None)
            gate = [c for c in candidates if c.get("exact_local")]
            if gate:
                gate_sorted = sorted(gate, key=lambda c: c.get("max_inliers", 0), reverse=True)
                rank_gate = next((i + 1 for i, c in enumerate(gate_sorted) if c["label"] == 1), None)
        rows.append({
            "entry_id": entry["entry_id"],
            "kind": entry["kind"],
            "target": entry["target"],
            "positive_scene_id": positive,
            "evidence_kind": entry.get("evidence_kind"),
            "scene_in_catalog": scene is not None,
            "studio": scene[1] if scene else None,
            "title": scene[2] if scene else None,
            "preview_count": preview_count,
            "has_3_previews": preview_count >= 3,
            "has_5_previews": preview_count >= 5,
            "candidate_count": len(candidates),
            "positive_in_candidates": in_candidates,
            "rank_outfit_hsv_frames_50": rank_outfit,
            "rank_gate": rank_gate,
        })

    summary = {
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "entries": len(rows),
        "scene_in_catalog": sum(1 for row in rows if row["scene_in_catalog"]),
        "has_3_previews": sum(1 for row in rows if row["has_3_previews"]),
        "has_5_previews": sum(1 for row in rows if row["has_5_previews"]),
        "positive_in_candidates": sum(1 for row in rows if row["positive_in_candidates"]),
        "top1_outfit": sum(1 for row in rows if row["rank_outfit_hsv_frames_50"] == 1),
        "top3_outfit": sum(1 for row in rows if row["rank_outfit_hsv_frames_50"] in (1, 2, 3)),
        "top1_gate": sum(1 for row in rows if row["rank_gate"] == 1),
        "by_kind": {},
        "by_studio": {},
        "missing": [row for row in rows if not row["scene_in_catalog"]],
    }
    for key in ("kind", "studio"):
        grouped = defaultdict(list)
        for row in rows:
            grouped[row.get(key) or "unknown"].append(row)
        summary[f"by_{key}"] = {
            group: {
                "entries": len(items),
                "has_3_previews": sum(1 for item in items if item["has_3_previews"]),
                "has_5_previews": sum(1 for item in items if item["has_5_previews"]),
                "positive_in_candidates": sum(1 for item in items if item["positive_in_candidates"]),
                "top1_outfit": sum(1 for item in items if item["rank_outfit_hsv_frames_50"] == 1),
            }
            for group, items in grouped.items()
        }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"summary": summary, "rows": rows}, ensure_ascii=False, indent=1),
                        encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=1))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
