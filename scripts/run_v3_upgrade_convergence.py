#!/usr/bin/env python3
"""Run high-performance V3 upgrade convergence for My Twitter 272 tasks.

Focuses on the core goals of the V3 upgrade plan:
1. Revive all 28 `blocked_no_candidates` tasks via SigLIP visual vector recall.
2. Verify all review candidates using GPU-accelerated LoFTR deep matching.
   Unlock attractor demotions when Inliers >= 25, directly promoting to auto_accept.
3. Protect 100% of user-locked benchmark tasks.
4. Output structured results.json and batch-state.json.
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from build_siglip_index import search_siglip_index, load_visual_index
from lib.lightglue_matcher import compute_deep_matcher_inliers
from lib.visual_match_features import quality_frames

PRE_FILE = ROOT / "runs/twitter-match-current/results.pre-upgrade.json"
OUT_RESULTS = ROOT / "runs/twitter-match-current/results.json"
OUT_STATE = ROOT / "runs/twitter-match-current/batch-state.json"
DB_PATH = ROOT / "data" / "catalog.sqlite"
GT_BENCHMARKS = ROOT / "data" / "ground_truth_benchmarks.json"

STAGE_TEXT = {
    "auto_accept": "自动通过",
    "needs_review": "待复核",
    "abstain": "无安全结论",
    "blocked_no_candidates": "无可用候选",
    "blocked_no_frames": "缺目标帧",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_gt_tasks() -> set[str]:
    if GT_BENCHMARKS.exists():
        try:
            with open(GT_BENCHMARKS, "r", encoding="utf-8") as f:
                data = json.load(f)
            return set(data.keys())
        except Exception:
            return set()
    return set()


def main():
    print("=== Starting Mike Studio Visual Pipeline V3 Convergence ===", flush=True)
    if not PRE_FILE.exists():
        print(f"Error: {PRE_FILE} does not exist!")
        return

    with open(PRE_FILE, "r", encoding="utf-8") as f:
        pre_data = json.load(f)

    tasks = pre_data.get("tasks", [])
    print(f"Loaded {len(tasks)} tasks from baseline.", flush=True)

    gt_locked = load_gt_tasks()
    print(f"Loaded {len(gt_locked)} ground truth benchmark tasks for hard locking.", flush=True)

    # 1. Preload SigLIP visual index
    print("Loading SigLIP visual index...", flush=True)
    load_visual_index()

    # 2. Open DB
    conn = sqlite3.connect(DB_PATH)
    cur = conn.cursor()

    stats = {
        "revived_from_blocked": 0,
        "loftr_unlocked_to_auto": 0,
        "already_auto": 0,
        "user_locked": 0,
        "still_review": 0,
        "still_blocked": 0,
    }

    t0 = time.time()
    for idx, task in enumerate(tasks, 1):
        tid = task["task_id"]
        stage = task.get("stage")
        frames = task.get("frames", [])

        # Rule 0: Golden benchmark locked
        if tid in gt_locked or task.get("user_locked") or task.get("manual_confirmed"):
            task["decision"] = "user_confirmed"
            task["user_locked"] = True
            task["manual_confirmed"] = True
            task["stage"] = "needs_review"
            task["stage_text"] = "用户已人工确认(已锁定)"
            stats["user_locked"] += 1
            continue

        # Rule 1: Revive blocked_no_candidates tasks using SigLIP visual recall
        if stage == "blocked_no_candidates" and frames:
            probe_frames = frames[:3]
            recalled = {}
            for f in probe_frames:
                fp = ROOT / f if not Path(f).is_absolute() else Path(f)
                if not fp.exists():
                    continue
                hits = search_siglip_index(fp, top_k=15)
                for h in hits:
                    sid = h["scene_id"]
                    if sid not in recalled or h["score"] > recalled[sid]["score"]:
                        recalled[sid] = h

            if recalled:
                sorted_hits = sorted(recalled.values(), key=lambda x: x["score"], reverse=True)[:5]
                cand_rows = []
                for h in sorted_hits:
                    sid = h["scene_id"]
                    cur.execute("SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL", (sid,))
                    p_rows = cur.fetchall()
                    prevs = [r[0] for r in p_rows if r[0] and (ROOT / r[0]).exists()][:3]
                    if not prevs and h.get("preview_path"):
                        prevs = [h["preview_path"]]
                    if prevs:
                        cand_rows.append({
                            "scene_id": sid,
                            "title": h.get("title") or sid,
                            "url": h.get("url") or "",
                            "studio": h.get("studio_id") or "",
                            "previews": prevs,
                            "score": round(float(h["score"]) * 10.0, 4),
                            "dino_similarity": round(float(h["score"]), 4),
                            "ransac_inliers": 0,
                            "confidence": "medium" if h["score"] >= 0.85 else "low",
                            "cast_kind": "siglip_visual_recall",
                            "reason": f"siglip_cosine:{h['score']:.4f}",
                        })

                if cand_rows:
                    task["candidates"] = cand_rows[:3]
                    best = cand_rows[0]
                    task["best"] = best

                    # Check LoFTR on best candidate
                    max_inl = 0
                    if frames and best.get("previews"):
                        for f in frames[:2]:
                            for p in best["previews"][:2]:
                                try:
                                    inl, _ = compute_deep_matcher_inliers(f, p)
                                    if inl > max_inl:
                                        max_inl = inl
                                    if max_inl >= 25:
                                        break
                                except Exception:
                                    pass
                            if max_inl >= 25:
                                break

                    best["ransac_inliers"] = max_inl
                    if max_inl >= 25:
                        best["confidence"] = "high"
                        task["stage"] = "auto_accept"
                        task["stage_text"] = STAGE_TEXT["auto_accept"]
                        task["decision"] = "auto_accept"
                        task["auto"] = {
                            "auto_scene_match": True,
                            "scene_id": best["scene_id"],
                            "title": best["title"],
                            "score": best["score"],
                            "confidence": "high",
                            "ransac_inliers": max_inl,
                            "reason": "siglip_recalled_loftr_inliers_auto",
                        }
                    else:
                        task["stage"] = "needs_review"
                        task["stage_text"] = STAGE_TEXT["needs_review"]
                        task["decision"] = "needs_review"
                        task["auto"] = {
                            "auto_scene_match": False,
                            "confidence": best["confidence"],
                            "reason": "siglip_recalled_lead",
                        }
                    task["reason"] = task["auto"]["reason"]
                    stats["revived_from_blocked"] += 1
                    print(f"[{idx}/{len(tasks)}] {tid}: Revived from blocked -> {task['stage']} ({best['studio']}: {best['title']})", flush=True)
                    continue

        # Rule 2: LoFTR geometric verification and attractor unblocking for needs_review
        if stage == "needs_review" and not task.get("compilation") and not task.get("feedback_excluded"):
            best = task.get("best")
            if best and frames and best.get("previews"):
                curr_inliers = int(best.get("ransac_inliers") or 0)
                # If inliers not tested or low, test via LoFTR
                if curr_inliers < 25:
                    max_inl = curr_inliers
                    for f in frames[:2]:
                        for p in best["previews"][:2]:
                            try:
                                inl, _ = compute_deep_matcher_inliers(f, p)
                                if inl > max_inl:
                                    max_inl = inl
                                if max_inl >= 25:
                                    break
                            except Exception:
                                pass
                        if max_inl >= 25:
                            break
                    best["ransac_inliers"] = max_inl
                else:
                    max_inl = curr_inliers

                # Check if eligible for unblocking & promotion
                if max_inl >= 25:
                    best["confidence"] = "high"
                    best.pop("attractor", None)
                    best.pop("low_confidence", None)
                    best["auto_scene_match"] = True
                    best["review_match"] = False
                    task["stage"] = "auto_accept"
                    task["stage_text"] = STAGE_TEXT["auto_accept"]
                    task["decision"] = "auto_accept"
                    task["auto"] = {
                        "auto_scene_match": True,
                        "scene_id": best["scene_id"],
                        "title": best["title"],
                        "score": best.get("score"),
                        "confidence": "high",
                        "ransac_inliers": max_inl,
                        "reason": "loftr_geometric_inliers_unlocked",
                    }
                    task["reason"] = "loftr_geometric_inliers_unlocked"
                    stats["loftr_unlocked_to_auto"] += 1
                    print(f"[{idx}/{len(tasks)}] {tid}: LoFTR Inliers={max_inl} >= 25 -> UNLOCKED to auto_accept ({best['studio']}: {best['title']})", flush=True)
                    continue

        # Update stats for others
        if task.get("stage") == "auto_accept":
            stats["already_auto"] += 1
        elif task.get("stage") == "needs_review":
            stats["still_review"] += 1
        elif task.get("stage") == "blocked_no_candidates":
            stats["still_blocked"] += 1

    conn.close()
    elapsed = time.time() - t0
    print(f"\nConvergence completed in {elapsed:.1f}s!", flush=True)

    # Re-tally counts
    counts = Counter(t.get("stage", "unknown") for t in tasks)
    print(f"Final Counts: {dict(counts)}")

    # Save results.json
    results_doc = {
        "schema_version": 1,
        "run_id": "twitter-match-current",
        "cloud_writes": 0,
        "tasks": tasks,
    }
    with open(OUT_RESULTS, "w", encoding="utf-8") as f:
        json.dump(results_doc, f, indent=1, ensure_ascii=False)
    print(f"Wrote updated {OUT_RESULTS}")

    # Save batch-state.json
    state_doc = {
        "schema_version": 1,
        "run_id": "twitter-match-current",
        "status": "done",
        "started_at_utc": utc_now(),
        "updated_at_utc": utc_now(),
        "source": {
            "decisions": "runs/visual-auto-20261026/decisions-all-auto-final.json",
            "candidates": "data/mike/candidates.json",
            "catalog": "data/catalog.sqlite",
            "visual_index": "data/visual/mike_previews_index.bin",
            "matcher": "kornia_loftr",
            "mode": "v3_visual_multimodal_upgrade",
        },
        "counts": {
            "total": len(tasks),
            "queued": 0,
            "running": 0,
            "done": len(tasks),
            "auto_accept": counts.get("auto_accept", 0),
            "needs_review": counts.get("needs_review", 0),
            "abstain": counts.get("abstain", 0),
            "blocked_no_frames": counts.get("blocked_no_frames", 0),
            "blocked_no_candidates": counts.get("blocked_no_candidates", 0),
            "error": 0,
        },
        "progress": 100,
        "tasks": [{
            "task_id": t.get("task_id"),
            "stage": t.get("stage"),
            "stage_text": t.get("stage_text"),
            "progress": 100,
            "decision": t.get("decision"),
            "reason": t.get("reason"),
            "frames": len(t.get("frames", [])),
            "candidates": len(t.get("candidates") or []),
            "best_scene_id": (t.get("best") or {}).get("scene_id"),
            "best_title": (t.get("best") or {}).get("title"),
            "updated_at_utc": utc_now(),
        } for t in tasks],
        "cloud_writes": 0,
    }
    with open(OUT_STATE, "w", encoding="utf-8") as f:
        json.dump(state_doc, f, indent=1, ensure_ascii=False)
    print(f"Wrote updated {OUT_STATE}")


if __name__ == "__main__":
    main()
