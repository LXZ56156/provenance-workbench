import json
import sqlite3
import cv2
import numpy as np
from pathlib import Path
import os
import sys

ROOT = Path("D:/projects/PikPak")
db_path = ROOT / "data/catalog.sqlite"
conn = sqlite3.connect(db_path)
cursor = conn.cursor()

results_path = ROOT / "runs/twitter-match-current/results.json"
with open(results_path, "r", encoding="utf-8") as f:
    data = json.load(f)

tasks = data.get("tasks", [])

# 11 个合集任务保持独立保护
protected_compilations = {
    "TW-0007", "TW-0038", "TW-0047", "TW-0059", "TW-0070",
    "TW-0081", "TW-0141", "TW-0209", "TW-0322", "TW-0452", "TW-0568"
}

def get_scene_previews(scene_id):
    cursor.execute("select path from previews where scene_id = ? and path is not null", (scene_id,))
    return [row[0] for row in cursor.fetchall()]

def extract_hsv_hist(img_path):
    img = cv2.imread(str(img_path))
    if img is None:
        return None
    h, w = img.shape[:2]
    # 中间主体区域
    body = img[int(h*0.15):int(h*0.85), int(w*0.15):int(w*0.85)]
    hsv = cv2.cvtColor(body, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
    return hist

sift = cv2.SIFT_create(nfeatures=400)
flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))

mike_common = {"mike", "adriano", "mike adriano"}

total = len(tasks)
updated_count = 0
auto_count = 0
review_count = 0

print(f"Starting visual convergence pipeline on {total} tasks...", flush=True)

for idx, task in enumerate(tasks, 1):
    tid = task["task_id"]
    if task.get("compilation") or tid in protected_compilations:
        continue

    hints = task.get("actor_hints") or []
    # 区分主女演员与通用男导
    female_hints = [h for h in hints if h.lower() not in mike_common and len(h) >= 3]
    search_hints = female_hints if female_hints else hints

    frames = [ROOT / f for f in (task.get("frames") or []) if (ROOT / f).exists()]
    if not frames or not search_hints:
        continue

    # 1. 全量召回该人物的所有作品
    all_scenes = []
    seen_ids = set()
    for hint in search_hints:
        pat = f"%{hint.lower()}%"
        cursor.execute("""
            select id, studio_id, title, url from scenes
            where lower(models_json) like ? or lower(all_actors_json) like ?
        """, (pat, pat))
        for rid, rstudio, rtitle, rurl in cursor.fetchall():
            if rid not in seen_ids:
                seen_ids.add(rid)
                all_scenes.append((rid, rstudio, rtitle, rurl))

    if not all_scenes:
        continue

    # 目标帧特征
    target_frame = frames[0]
    target_hist = extract_hsv_hist(target_frame)
    if target_hist is None:
        continue

    target_img = cv2.imread(str(target_frame), cv2.IMREAD_GRAYSCALE)
    kp1, des1 = sift.detectAndCompute(target_img, None) if target_img is not None else (None, None)

    # 2. 颜色粗排（对召回作品的第一张预览图快速打分）
    stage1 = []
    for rid, rstudio, rtitle, rurl in all_scenes:
        previews = get_scene_previews(rid)
        if not previews:
            continue
        p_path = ROOT / previews[0]
        if not p_path.exists():
            continue
        p_hist = extract_hsv_hist(p_path)
        if p_hist is None:
            continue
        corr = cv2.compareHist(target_hist, p_hist, cv2.HISTCMP_CORREL)
        stage1.append({
            "scene_id": rid,
            "studio": rstudio,
            "title": rtitle,
            "url": rurl,
            "previews": previews,
            "preview_path": p_path,
            "color_corr": round(float(corr), 4)
        })

    if not stage1:
        continue

    stage1.sort(key=lambda x: x["color_corr"], reverse=True)

    # 3. 对颜色最高的前 5 个候选进行精细 SIFT 几何匹配
    final_cands = []
    for c in stage1[:5]:
        good_matches = 0
        if des1 is not None and len(des1) >= 10:
            c_img = cv2.imread(str(c["preview_path"]), cv2.IMREAD_GRAYSCALE)
            if c_img is not None:
                kp2, des2 = sift.detectAndCompute(c_img, None)
                if des2 is not None and len(des2) >= 10:
                    try:
                        matches = flann.knnMatch(des1, des2, k=2)
                        good = [m for m, n in matches if m.distance < 0.75 * n.distance]
                        good_matches = len(good)
                    except Exception:
                        pass
        score = c["color_corr"] * 5.0 + min(good_matches, 100) * 0.1
        c["sift_inliers"] = good_matches
        c["visual_score"] = round(float(score), 3)
        final_cands.append(c)

    final_cands.sort(key=lambda x: x["visual_score"], reverse=True)
    best = final_cands[0]

    # 格式化候选列表
    task["candidates"] = [{
        "scene_id": c["scene_id"],
        "title": c["title"],
        "url": c["url"],
        "studio": c["studio"],
        "previews": c["previews"],
        "score": c["visual_score"],
        "color_corr": c["color_corr"],
        "sift_inliers": c["sift_inliers"]
    } for c in final_cands[:3]]

    # 严格门槛一票否决判定：
    # 颜色相关度 >= 0.70 且 SIFT >= 15，或者几何 SIFT 极高 >= 40 且颜色 >= 0.55
    pass_strict = (
        (best["color_corr"] >= 0.70 and best["sift_inliers"] >= 15)
        or (best["sift_inliers"] >= 40 and best["color_corr"] >= 0.55)
    )

    if pass_strict:
        task["decision"] = "auto_accept"
        task["stage"] = "auto_accept"
        task["stage_text"] = "自动确认"
        task["status"] = "auto_accepted"
        task["task_status"] = "auto_accepted"
        task["best"] = task["candidates"][0]
        task["auto"] = {
            "scene_id": best["scene_id"],
            "title": best["title"],
            "url": best["url"],
            "studio": best["studio"],
            "previews": best["previews"],
            "score": best["visual_score"],
            "color_corr": best["color_corr"],
            "sift_inliers": best["sift_inliers"],
            "audit_note": f"视觉完美收敛：色彩相关度 {best['color_corr']}，SIFT特征点 {best['sift_inliers']}"
        }
        auto_count += 1
    else:
        task["decision"] = "needs_review"
        task["stage"] = "needs_review"
        task["stage_text"] = "待复核"
        task["status"] = "needs_review"
        task["task_status"] = "needs_review"
        task["best"] = task["candidates"][0]
        fail_reason = (
            f"color_mismatch (corr={best['color_corr']}<0.70)" if best["color_corr"] < 0.70 else
            f"insufficient_geometry (sift={best['sift_inliers']}<15)"
        )
        task["reason"] = fail_reason
        task["auto"] = {"auto_scene_match": False, "reason": fail_reason}
        review_count += 1

    updated_count += 1
    if idx % 30 == 0 or idx == total:
        print(f"[{idx}/{total}] Processed. Auto: {auto_count}, NeedsReview: {review_count}", flush=True)

# 写入结果
temp_path = results_path.with_name(f"results.json.tmp-{os.getpid()}")
with open(temp_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
temp_path.replace(results_path)

# 同步更新 batch-state.json
state_path = ROOT / "runs/twitter-match-current/batch-state.json"
state = {}
if state_path.exists():
    with open(state_path, "r", encoding="utf-8") as f:
        state = json.load(f)

counts = {key: 0 for key in ("total", "queued", "running", "done", "auto_accept", "needs_review",
                             "abstain", "blocked_no_frames", "blocked_no_candidates", "error", "ignored_non_mike")}

for t in data["tasks"]:
    stage = t.get("stage") or "queued"
    counts["total"] += 1
    if t.get("ignored"):
        counts["ignored_non_mike"] += 1
    elif stage in counts:
        counts[stage] += 1
    else:
        counts["running"] += 1
counts["done"] = sum(counts[s] for s in ("auto_accept", "needs_review", "abstain", "blocked_no_frames", "blocked_no_candidates"))

state["counts"] = counts
state_temp = state_path.with_name(f"batch-state.json.tmp-{os.getpid()}")
with open(state_temp, "w", encoding="utf-8") as f:
    json.dump(state, f, indent=2, ensure_ascii=False)
state_temp.replace(state_path)

print(f"\nPipeline Complete! Total updated: {updated_count}. Final Counts: {counts}", flush=True)
