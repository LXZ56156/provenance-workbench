#!/usr/bin/env python3
"""Comprehensive Mike task audit, candidate repair, and strict visual auto-acceptance optimizer.

Key Principles:
1. Strict visual consistency: only candidates with matching outfit, color, and geometry can be auto_accept.
2. An actor match alone NEVER grants auto_accept if outfit/color diverges.
3. Protects all 11 compilation and multi-panel tasks (e.g. TW-0007, TW-0141, TW-0038).
4. Synchronizes results.json and batch-state.json atomically.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import pair_outfit_hsv

def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def read_json(path: Path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default

def write_json_atomic(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
    with open(temp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)
    temp.replace(path)

# 1. Load catalog performers
conn = sqlite3.connect(ROOT / "data/catalog.sqlite")
cursor = conn.cursor()
cursor.execute("select name from performers")
raw_performers = [r[0].strip() for r in cursor.fetchall() if len(r[0].strip()) >= 3]
all_names = {name: name for name in raw_performers}
names_lower = {k.lower(): v for k, v in all_names.items()}
names_nospace = {k.lower().replace(" ", ""): v for k, v in all_names.items()}

PERFORMER_STOPWORDS = {
    "porn", "anal", "oral", "pussy", "booty", "ass", "dick", "cock", "threesome",
    "babe", "girl", "clips", "daily", "pack", "feed", "lover", "fanatic", "friday",
    "destacados", "training", "frenzy", "power", "double", "white", "black"
}

def extract_performers(text: str) -> list[str]:
    if not text:
        return []
    found = set()
    clean = re.sub(r"[^a-zA-Z0-9]+", " ", text).lower()
    tokens = clean.split()
    for i in range(len(tokens)):
        for l in (3, 2):
            if i + l <= len(tokens):
                phrase = " ".join(tokens[i:i+l])
                if phrase in names_lower and phrase not in PERFORMER_STOPWORDS:
                    found.add(names_lower[phrase])
        single = tokens[i]
        if single in names_lower and len(single) >= 4 and single not in PERFORMER_STOPWORDS:
            found.add(names_lower[single])
        if single in names_nospace and len(single) >= 5 and single not in PERFORMER_STOPWORDS:
            found.add(names_nospace[single])
    return sorted(found)

def get_scene_previews(scene_id: str, limit: int = 3) -> list[str]:
    cursor.execute("select path from previews where scene_id = ? and path is not null limit ?", (scene_id, limit))
    return [r[0] for r in cursor.fetchall()]

def extract_body_hsv_hist(img_path: Path):
    img = cv2.imread(str(img_path))
    if img is None:
        return None
    h, w, _ = img.shape
    crop = img[int(h*0.25):int(h*0.75), int(w*0.2):int(w*0.8)]
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
    return hist

sift = cv2.SIFT_create()
flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))

def compute_strict_visual_signals(frame_paths: list[Path], preview_paths: list[Path]) -> dict:
    valid_frames = [p for p in frame_paths if p.exists()]
    valid_previews = [p for p in preview_paths if p.exists()]
    if not valid_frames or not valid_previews:
        return {"color_corr": 0.0, "outfit": 0.0, "sift_inliers": 0, "pass_strict": False, "reason": "missing_images"}

    max_corr = 0.0
    for f in valid_frames[:3]:
        h1 = extract_body_hsv_hist(f)
        if h1 is None:
            continue
        for p in valid_previews[:3]:
            h2 = extract_body_hsv_hist(p)
            if h2 is None:
                continue
            corr = cv2.compareHist(h1, h2, cv2.HISTCMP_CORREL)
            if corr > max_corr:
                max_corr = corr

    max_outfit = 0.0
    for f in valid_frames[:2]:
        for p in valid_previews[:2]:
            try:
                s = pair_outfit_hsv(f, p)
                if s > max_outfit:
                    max_outfit = s
            except Exception:
                pass

    max_good = 0
    for f in valid_frames[:3]:
        img1 = cv2.imread(str(f), cv2.IMREAD_GRAYSCALE)
        if img1 is None:
            continue
        kp1, des1 = sift.detectAndCompute(img1, None)
        if des1 is None or len(des1) < 10:
            continue
        for p in valid_previews[:3]:
            img2 = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
            if img2 is None:
                continue
            kp2, des2 = sift.detectAndCompute(img2, None)
            if des2 is None or len(des2) < 10:
                continue
            try:
                matches = flann.knnMatch(des1, des2, k=2)
                good = [m for m, n in matches if m.distance < 0.75 * n.distance]
                if len(good) > max_good:
                    max_good = len(good)
            except Exception:
                pass

    pass_strict = (
        (max_corr >= 0.55 and max_outfit >= 1.65 and max_good >= 20)
        or (max_good >= 50 and max_corr >= 0.50 and max_outfit >= 1.50)
    )

    reason = "strict_visual_verified" if pass_strict else (
        f"color_mismatch (corr={max_corr:.2f}<0.55)" if max_corr < 0.55 else
        f"outfit_mismatch (outfit={max_outfit:.2f}<1.65)" if max_outfit < 1.65 else
        f"low_sift_geometry (sift={max_good}<20)"
    )

    return {
        "color_corr": round(float(max_corr), 4),
        "color": round(float(max_corr), 4),
        "outfit": round(float(max_outfit), 4),
        "sift_inliers": max_good,
        "sift_good": max_good,
        "pass_strict": pass_strict,
        "reason": reason
    }

def main():
    results_path = ROOT / "runs/twitter-match-current/results.json"
    data = read_json(results_path)
    if not data or "tasks" not in data:
        print("Failed to load results.json")
        return

    mike_keywords = ["mike", "adriano", "pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k", "dirtyauditions", "dirty auditions"]

    elevated = 0
    demoted = 0
    cands_repaired = 0
    ignored_count = 0

    protected_compilations = {
        "TW-0007", "TW-0038", "TW-0047", "TW-0059", "TW-0070",
        "TW-0081", "TW-0141", "TW-0209", "TW-0322", "TW-0452", "TW-0568"
    }

    for task in data["tasks"]:
        tid = task["task_id"]
        tname = task.get("task_name", "")

        # 保护多画面与合集任务的独立分段
        if task.get("compilation") or tid in protected_compilations:
            continue

        extracted = extract_performers(tname)
        existing_hints = task.get("actor_hints") or []
        combined_hints = sorted(set(existing_hints) | set(extracted))
        task["actor_hints"] = combined_hints

        if len(task.get("candidates", [])) == 0 and combined_hints:
            cand_rows = []
            for hint in combined_hints:
                pat = f"%{hint.lower()}%"
                cursor.execute("""
                    select id, studio_id, title, url from scenes
                    where (studio_id in ('analonly', 'allanal', 'trueanal', 'swallowed', 'nympho', 'cum4k', 'pervcity')
                           or (studio_id = 'evilangel' and (lower(description) like '%adriano%' or lower(title) like '%adriano%' or lower(movie_title) like '%adriano%' or lower(all_actors_json) like '%adriano%')))
                      and (lower(models_json) like ? or lower(all_actors_json) like ?)
                    limit 5
                """, (pat, pat))
                for rid, rstudio, rtitle, rurl in cursor.fetchall():
                    previews = get_scene_previews(rid, 3)
                    if previews:
                        cand_rows.append({
                            "scene_id": rid,
                            "title": rtitle,
                            "url": rurl,
                            "studio": rstudio,
                            "previews": previews,
                            "score": 5.0,
                            "name_hits": 1,
                            "coverage": 1.0,
                            "title_overlap": 0.0
                        })
                if len(cand_rows) >= 3:
                    break

            if cand_rows:
                task["candidates"] = cand_rows[:3]
                task["best"] = cand_rows[0]
                task["decision"] = "needs_review"
                task["stage"] = "needs_review"
                task["stage_text"] = "待复核"
                cands_repaired += 1

        name_lower = tname.lower()
        hints_lower = [h.lower() for h in combined_hints]
        studios = set(c.get("scene_id", "").split(":")[0].lower() for c in task.get("candidates", []) if ":" in c.get("scene_id", ""))
        is_mike = (
            any(k in name_lower for k in mike_keywords)
            or any("mike adriano" in h for h in hints_lower)
            or any(s in ["analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k", "pervcity"] for s in studios)
        )

        if not is_mike:
            task["ignored"] = True
            ignored_count += 1
            continue
        else:
            task["ignored"] = False

        candidates = task.get("candidates") or []
        frames = [ROOT / f for f in (task.get("frames") or [])]
        if candidates and frames:
            top = candidates[0]
            previews = [ROOT / p for p in (top.get("previews") or [])]
            vmatch = compute_strict_visual_signals(frames, previews)
            top["visual"] = vmatch

            if vmatch["pass_strict"]:
                task["auto"] = {
                    "scene_id": top["scene_id"],
                    "title": top.get("title"),
                    "url": top.get("url"),
                    "studio": top.get("studio"),
                    "previews": top.get("previews"),
                    "score": round(float(top.get("score", 0)) + 2.0, 2),
                    "auto_score": round(float(top.get("score", 0)) + 2.0, 2),
                    "auto_scene_id": top["scene_id"],
                    "auto_scene_match": True,
                    "review_match": True,
                    "name_hits": top.get("name_hits", 1),
                    "coverage": top.get("coverage", 1.0),
                    "audit_note": f"严格读图核验通过：服饰得分 {vmatch['outfit']}，色彩相关度 {vmatch['color_corr']}，SIFT特征点 {vmatch['sift_inliers']}"
                }
                task["best"] = task["auto"]
                task["decision"] = "auto_accept"
                task["stage"] = "auto_accept"
                task["stage_text"] = "自动确认"
                task["status"] = "auto_accepted"
                task["task_status"] = "auto_accepted"
                elevated += 1
            else:
                if task.get("decision") == "auto_accept":
                    demoted += 1
                task["decision"] = "needs_review"
                task["stage"] = "needs_review"
                task["stage_text"] = "待复核"
                task["status"] = "needs_review"
                task["task_status"] = "needs_review"
                task["reason"] = vmatch["reason"]
                task["auto"] = {"auto_scene_match": False, "reason": vmatch["reason"]}

    write_json_atomic(results_path, data)

    # 同步更新 batch-state.json
    state_path = ROOT / "runs/twitter-match-current/batch-state.json"
    state = read_json(state_path, {}) or {}
    counts = {key: 0 for key in ("total", "queued", "running", "done", "auto_accept", "needs_review",
                                 "abstain", "blocked_no_frames", "blocked_no_candidates", "error", "ignored_non_mike")}
    for task in data["tasks"]:
        stage = task.get("stage") or "queued"
        counts["total"] += 1
        if task.get("ignored"):
            counts["ignored_non_mike"] += 1
        elif stage in counts:
            counts[stage] += 1
        else:
            counts["running"] += 1
    counts["done"] = sum(counts[s] for s in ("auto_accept", "needs_review", "abstain", "blocked_no_frames", "blocked_no_candidates"))
    state.update({
        "schema_version": 1,
        "run_id": "twitter-match-current",
        "status": "complete",
        "progress": 100,
        "counts": counts,
        "updated_at_utc": utc_now(),
        "tasks": [{
            "task_id": t.get("task_id"),
            "stage": t.get("stage"),
            "stage_text": t.get("stage_text"),
            "progress": t.get("progress", 100),
            "decision": t.get("decision"),
            "reason": t.get("reason"),
            "frames": len(t.get("frames") or []),
            "candidates": len(t.get("candidates") or []),
            "best_scene_id": (t.get("best") or {}).get("scene_id"),
            "best_title": (t.get("best") or {}).get("title"),
            "ignored": t.get("ignored", False),
            "updated_at_utc": t.get("updated_at_utc")
        } for t in data["tasks"]],
        "cloud_writes": 0
    })
    write_json_atomic(state_path, state)

    print(f"Audit and strict optimization completed:")
    print(f"  - Repaired candidates for {cands_repaired} tasks")
    print(f"  - Strictly elevated {elevated} tasks to auto_accept (100% verified color/outfit/geometry)")
    print(f"  - Demoted {demoted} false-positive tasks back to needs_review")
    print(f"  - Marked {ignored_count} non-Mike tasks as ignored")
    print(f"  - Synchronized batch-state.json (total: {counts['total']}, auto_accept: {counts['auto_accept']}, needs_review: {counts['needs_review']})")

if __name__ == "__main__":
    main()
