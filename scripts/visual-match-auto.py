#!/usr/bin/env python3
"""End-to-end local visual match pipeline: frames -> candidates -> outfit -> gate.

Reads existing local task candidates and frames; writes only local decision JSON.
No cloud writes, no archive approvals.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import (  # noqa: E402
    candidate_features,
    candidate_inliers,
    catalog_previews,
    quality_frames,
)

FRAME_RE = re.compile(r"^(TW-\d+)-", re.I)


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def sigmoid(value: float) -> float:
    return 1.0 / (1.0 + math.exp(-max(-60.0, min(60.0, value))))


def score_candidate(model: dict, features: dict) -> float:
    x = np.array([features.get(name, 0) or 0 for name in model["features"]], dtype=float)
    z = float(((x - np.array(model["mean"])) / np.array(model["scale"])) @ np.array(model["coef"])
              + model["intercept"])
    return sigmoid(z)


def fixed_score(features: dict) -> float:
    """Hand-weighted outfit score; stable across small labeled samples."""
    return (2.0 * (features.get("max_outfit") or 0)
            + 0.5 * (features.get("max_outfit_hsv") or 0)
            + 0.05 * (features.get("outfit_hsv_previews_60") or 0))


def candidate_score(args, model: dict, features: dict) -> float:
    if args.scorer == "fixed":
        return fixed_score(features)
    return score_candidate(model, features)


def decision_value(args, score: float) -> float:
    """Map a raw fixed score into a comparable probability-like value."""
    return sigmoid(score - args.threshold) if args.scorer == "fixed" else score


def geometry_tiebreak(args, frames: list[str], ranked: list[dict]) -> tuple[list[dict], float]:
    """Use SIFT inliers only when the outfit scores are nearly tied."""
    if not args.geometry_tiebreak or len(ranked) < 2:
        return ranked, 0.0
    initial_margin = ranked[0]["score"] - ranked[1]["score"]
    if initial_margin >= args.geometry_margin:
        return ranked, initial_margin
    for row in ranked[:3]:
        row["inliers"] = candidate_inliers(frames, row["previews"])
        row["score"] += args.geometry_weight * min(row["inliers"], args.geometry_cap)
        if args.scorer == "fixed":
            row["probability"] = decision_value(args, row["score"])
    return sorted(ranked, key=lambda row: row["score"], reverse=True), initial_margin


def build_frame_index() -> dict[str, list[str]]:
    index: dict[str, list[str]] = {}
    for path in ROOT.glob("runs/**/frames/**/*.png"):
        match = FRAME_RE.match(path.name)
        if not match:
            continue
        task_id = match.group(1).upper()
        index.setdefault(task_id, []).append(path.relative_to(ROOT).as_posix())
    return index


def run_benchmark(args, model: dict) -> dict:
    benchmark = load_json(Path(args.benchmark))
    decisions = []
    counts = {"auto_accept": 0, "abstain": 0, "blocked_no_frames": 0, "pool_incomplete": 0}
    top1_correct = 0
    evaluated = 0
    for entry in benchmark.get("entries", []):
        expected = entry.get("positive_scene_id")
        if not expected:
            continue
        frames = quality_frames(entry.get("frames") or [], maximum=args.max_frames)
        base = {
            "entry_id": entry.get("entry_id"),
            "kind": entry.get("kind"),
            "target": entry.get("target"),
            "expected_scene_id": expected,
            "frames": frames,
            "frame_count": len(frames),
            "cloud_writes": 0,
        }
        if not frames:
            counts["blocked_no_frames"] += 1
            decisions.append({**base, "decision": "blocked_no_frames",
                              "reason": "no_quality_frames", "top3": []})
            continue
        scored = []
        for candidate in entry.get("candidates") or []:
            previews = [path for path in candidate.get("previews") or []
                        if (ROOT / path).exists()]
            if not previews:
                continue
            features = candidate_features(frames, previews)
            score = candidate_score(args, model, features)
            scored.append({
                "scene_id": candidate.get("scene_id") or candidate.get("candidate_scene_id"),
                "title": candidate.get("title"),
                "previews": previews,
                "preview_shots": len(previews),
                "pool_complete": len(previews) >= 3,
                "features": features,
                "score": score,
                "probability": decision_value(args, score),
            })
        if not scored:
            counts["abstain"] += 1
            decisions.append({**base, "decision": "abstain", "reason": "no_usable_candidates",
                              "top3": []})
            continue
        scored.sort(key=lambda row: row["features"].get("outfit_hsv_frames_50", 0), reverse=True)
        top3 = scored[:3]
        ranked = sorted(top3, key=lambda row: row["score"] if args.scorer == "fixed"
                        else row["probability"], reverse=True)
        ranked, _ = geometry_tiebreak(args, frames, ranked)
        best = ranked[0]
        runner_up = ranked[1]["score"] if len(ranked) > 1 and args.scorer == "fixed" else (
            ranked[1]["probability"] if len(ranked) > 1 else 0.0)
        margin = best["score"] - runner_up if args.scorer == "fixed" else best["probability"] - runner_up
        evaluated += 1
        if best["scene_id"] == expected:
            top1_correct += 1
        if not best["pool_complete"]:
            counts["pool_incomplete"] += 1
            decision, reason = "pool_incomplete", "top_candidate_has_less_than_3_shots"
        elif ((best["score"] if args.scorer == "fixed" else best["probability"]) >= args.threshold
              and margin >= args.margin):
            counts["auto_accept"] += 1
            decision, reason = "auto_accept", "threshold_and_margin_met"
        else:
            counts["abstain"] += 1
            decision = "abstain"
            reason = ("low_score" if args.scorer == "fixed" and best["score"] < args.threshold
                      else "low_probability" if args.scorer != "fixed" and best["probability"] < args.threshold
                      else "low_margin")
        decisions.append({
            **base,
            "decision": decision,
            "reason": reason,
            "selected": {
                "scene_id": best["scene_id"],
                "title": best["title"],
                "preview_shots": best["preview_shots"],
                "pool_complete": best["pool_complete"],
                "score": round(best["score"], 4),
                "probability": round(best["probability"], 4),
                "margin": round(margin, 4),
                "inliers": best.get("inliers", 0),
                "features": best["features"],
            },
            "selected_matches_expected": best["scene_id"] == expected,
            "top3": [
                {
                    "scene_id": row["scene_id"],
                    "score": round(row["score"], 4),
                    "probability": round(row["probability"], 4),
                    "inliers": row.get("inliers", 0),
                    "preview_shots": row["preview_shots"],
                    "pool_complete": row["pool_complete"],
                }
                for row in ranked
            ],
        })
    accepted = [row for row in decisions if row["decision"] == "auto_accept"]
    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model": str(Path(args.model).resolve().relative_to(ROOT)),
        "benchmark": str(Path(args.benchmark).resolve().relative_to(ROOT)),
        "threshold": args.threshold,
        "margin": args.margin,
        "entries": len(decisions),
        "evaluated": evaluated,
        "top1_accuracy": (top1_correct / evaluated) if evaluated else None,
        "counts": counts,
        "auto_precision": (
            sum(1 for row in accepted if row["selected_matches_expected"]) / len(accepted)
            if accepted else None
        ),
        "auto_coverage": (len(accepted) / evaluated) if evaluated else None,
        "cloud_writes": 0,
        "decisions": decisions,
    }
    return result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--benchmark", default=None,
                        help="evaluate entries from a benchmark JSON instead of candidates.json")
    parser.add_argument("--model", default=str(ROOT / "models/outfit-reranker-v2.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions.json"))
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--max-candidates", type=int, default=50)
    parser.add_argument("--max-frames", type=int, default=6)
    parser.add_argument("--max-previews", type=int, default=9)
    parser.add_argument("--scorer", choices=("fixed", "logistic"), default="fixed")
    parser.add_argument("--tasks", default="", help="optional comma-separated task ids")
    parser.add_argument("--threshold", type=float, default=1.2)
    parser.add_argument("--margin", type=float, default=0.02)
    parser.add_argument("--geometry-tiebreak", action=argparse.BooleanOptionalAction, default=True)
    parser.add_argument("--geometry-margin", type=float, default=0.05)
    parser.add_argument("--geometry-weight", type=float, default=0.002)
    parser.add_argument("--geometry-cap", type=float, default=30.0)
    args = parser.parse_args()

    model = load_json(Path(args.model))
    if args.benchmark:
        result = run_benchmark(args, model)
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps({key: value for key, value in result.items() if key != "decisions"},
                         ensure_ascii=False, indent=1))
        print(f"wrote {out_path}")
        return
    candidates_data = load_json(Path(args.candidates))
    conn = sqlite3.connect(args.catalog)
    frame_index = build_frame_index()
    tasks = candidates_data.get("results", [])
    only_tasks = {task.strip() for task in args.tasks.split(",") if task.strip()}
    if only_tasks:
        tasks = [task for task in tasks if task.get("task_id") in only_tasks]
    if args.limit > 0:
        tasks = tasks[: args.limit]

    decisions = []
    counts = {"auto_accept": 0, "abstain": 0, "blocked_no_frames": 0, "pool_incomplete": 0}
    for index, task in enumerate(tasks, 1):
        if index % 10 == 0:
            print(f"progress {index}/{len(tasks)}", flush=True)
        task_id = task.get("task_id")
        frames = quality_frames(frame_index.get(task_id, []), maximum=args.max_frames)
        base = {
            "task_id": task_id,
            "task_name": task.get("task_name"),
            "duration_seconds": task.get("duration_seconds"),
            "frames": frames,
            "frame_count": len(frames),
            "cloud_writes": 0,
        }
        if not frames:
            counts["blocked_no_frames"] += 1
            decisions.append({**base, "decision": "blocked_no_frames",
                              "reason": "no_quality_frames", "candidates": []})
            continue
        scored = []
        for candidate in (task.get("candidates") or [])[: args.max_candidates]:
            scene_id = candidate.get("scene_id")
            previews = catalog_previews(conn, scene_id, limit=args.max_previews)
            if not previews:
                previews = [p for p in (candidate.get("local_previews") or [])
                            if (ROOT / p).exists()][: args.max_previews]
            if not previews:
                continue
            features = candidate_features(frames, previews)
            score = candidate_score(args, model, features)
            scored.append({
                "scene_id": scene_id,
                "title": candidate.get("title"),
                "url": candidate.get("url"),
                "studio": candidate.get("studio"),
                "previews": previews,
                "preview_shots": len(previews),
                "pool_complete": len(previews) >= 3,
                "features": features,
                "score": score,
                "probability": decision_value(args, score),
            })
        if not scored:
            counts["abstain"] += 1
            decisions.append({**base, "decision": "abstain", "reason": "no_usable_candidates",
                              "candidates": []})
            continue
        scored.sort(key=lambda row: row["features"].get("outfit_hsv_frames_50", 0), reverse=True)
        top3 = scored[:3]
        ranked = sorted(top3, key=lambda row: row["score"] if args.scorer == "fixed"
                        else row["probability"], reverse=True)
        ranked, _ = geometry_tiebreak(args, frames, ranked)
        best = ranked[0]
        runner_up = ranked[1]["score"] if len(ranked) > 1 and args.scorer == "fixed" else (
            ranked[1]["probability"] if len(ranked) > 1 else 0.0)
        margin = best["score"] - runner_up if args.scorer == "fixed" else best["probability"] - runner_up
        if not best["pool_complete"]:
            counts["pool_incomplete"] += 1
            decision, reason = "pool_incomplete", "top_candidate_has_less_than_3_shots"
        elif ((best["score"] if args.scorer == "fixed" else best["probability"]) >= args.threshold
              and margin >= args.margin):
            counts["auto_accept"] += 1
            decision, reason = "auto_accept", "threshold_and_margin_met"
        else:
            counts["abstain"] += 1
            decision = "abstain"
            reason = ("low_score" if args.scorer == "fixed" and best["score"] < args.threshold
                      else "low_probability" if args.scorer != "fixed" and best["probability"] < args.threshold
                      else "low_margin")
        decisions.append({
            **base,
            "decision": decision,
            "reason": reason,
            "selected": {
                "scene_id": best["scene_id"],
                "title": best["title"],
                "url": best["url"],
                "studio": best["studio"],
                "preview_shots": best["preview_shots"],
                "pool_complete": best["pool_complete"],
                "score": round(best["score"], 4),
                "probability": round(best["probability"], 4),
                "margin": round(margin, 4),
                "inliers": best.get("inliers", 0),
                "features": best["features"],
            },
            "top3": [
                {
                    "scene_id": row["scene_id"],
                    "title": row["title"],
                    "score": round(row["score"], 4),
                    "probability": round(row["probability"], 4),
                    "inliers": row.get("inliers", 0),
                    "preview_shots": row["preview_shots"],
                    "pool_complete": row["pool_complete"],
                }
                for row in ranked
            ],
        })

    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model": str(Path(args.model).resolve().relative_to(ROOT)),
        "candidates": str(Path(args.candidates).resolve().relative_to(ROOT)),
        "threshold": args.threshold,
        "margin": args.margin,
        "tasks": len(decisions),
        "counts": counts,
        "cloud_writes": 0,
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
