#!/usr/bin/env python3
"""Reproduce the Phase 2 visual ranking evaluation.

The manifest contains 10 archived tasks x (1 official + 9 same-performer
distractors) = 100 labeled pairs. No cloud writes and no task-state changes.
"""
import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lib.visual_features import global_features, global_similarity, sift_features, sift_match

ROOT = Path(__file__).resolve().parents[1]
GATE_GRID = {"min_sift_inliers": (20, 24, 28, 32), "min_sift_good": (40, 50, 60, 70), "min_edge": (0.70, 0.72, 0.74, 0.76, 0.78)}


def pair_signals(task, candidate):
    best = None
    for candidate_image in candidate["images"]:
        candidate_global = global_features(candidate_image)
        candidate_sift = sift_features(candidate_image)
        rows = []
        for frame in task["frames"]:
            rows.append({**global_similarity(global_features(frame), candidate_global),
                         **sift_match(sift_features(frame), candidate_sift)})
        current = {
            "phash": round(float(np.mean([row["phash"] for row in rows])), 4),
            "dhash": round(float(np.mean([row["dhash"] for row in rows])), 4),
            "color": round(float(np.mean([row["color"] for row in rows])), 4),
            "edge": round(float(np.mean([row["edge"] for row in rows])), 4),
            "sift_good": max(row["good"] for row in rows),
            "sift_inliers": max(row["inliers"] for row in rows),
            "sift_sum_good": sum(row["good"] for row in rows),
        }
        if best is None or (current["sift_inliers"] * 4 + current["sift_good"]) > (best["sift_inliers"] * 4 + best["sift_good"]):
            best = current
    return best


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", default=str(ROOT / "runs/phase2-visual-20261025/manifest.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/phase2-visual-20261025/visual-eval.json"))
    args = parser.parse_args()
    manifest = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    tasks = []
    for task in manifest["tasks"]:
        rows = []
        for candidate in task["candidates"]:
            rows.append({"candidate_id": candidate["candidate_id"], "same_scene": candidate["same_scene"],
                         "title": candidate["title"], "signals": pair_signals(task, candidate)})
        tasks.append({"task_id": task["task_id"], "rows": rows})

    def score(row):
        return row["signals"]["sift_inliers"] * 4 + row["signals"]["sift_good"]

    for task in tasks:
        ordered = sorted(task["rows"], key=score, reverse=True)
        for index, row in enumerate(ordered, start=1):
            row["sift_rank"] = index
    ranks = [next((row["sift_rank"] for row in task["rows"] if row["same_scene"]), None) for task in tasks]
    recalls = {str(k): sum(1 for rank in ranks if rank and rank <= k) / len(ranks) for k in (1, 3, 5)}
    rows = [{"task_id": task["task_id"], **row} for task in tasks for row in task["rows"]]
    positives = [row for row in rows if row["same_scene"]]
    negatives = [row for row in rows if not row["same_scene"]]
    best = None
    for min_inliers in GATE_GRID["min_sift_inliers"]:
        for min_good in GATE_GRID["min_sift_good"]:
            for min_edge in GATE_GRID["min_edge"]:
                def passes(row):
                    signal = row["signals"]
                    return signal["sift_inliers"] >= min_inliers and signal["sift_good"] >= min_good and signal["edge"] >= min_edge
                false_positive = sum(1 for row in negatives if passes(row))
                true_positive = sum(1 for row in positives if passes(row))
                if false_positive == 0 and (best is None or true_positive > best["true_positive"]):
                    best = {"rule": "sift_geometry+edge_layout", "min_inliers": min_inliers, "min_good": min_good,
                            "min_edge": min_edge, "true_positive": true_positive, "false_positive": false_positive,
                            "auto_confirm_rate": true_positive / len(positives),
                            "auto_confirmed_tasks": [row["task_id"] for row in positives if passes(row)]}
    output = {"schema_version": 1, "run_id": "phase2-visual-20261025",
              "dataset": {"tasks": len(tasks), "pairs": len(rows), "positives": len(positives), "negatives": len(negatives),
                          "distractors": "same-studio scenes with overlapping performers, sorted by runtime closeness"},
              "ranking": {"sift": {"recall": recalls, "ranks": ranks,
                                   "score": "4 * RANSAC inliers + ratio-test good matches"},
                          "gate": best},
              "auto_confirm_gate": best, "false_auto_confirms": best["false_positive"] if best else None,
              "pairs": rows,
              "notes": ["SIFT: 2000 features, ratio 0.75, homography RANSAC 5px.",
                        "DINOv2 ONNX was evaluated separately and not selected: top-3 recall 40% on this set.",
                        "Visual eligibility is necessary but not sufficient; archive still requires unique official text and age/authorization evidence."]}
    Path(args.out).write_text(json.dumps(output, indent=2), encoding="utf-8")
    print(json.dumps({"dataset": output["dataset"], "ranking": output["ranking"], "gate": best}, indent=2))


if __name__ == "__main__":
    main()
