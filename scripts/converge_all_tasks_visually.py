import json
import sqlite3
import cv2
import numpy as np
from pathlib import Path
import os

ROOT = Path("D:/projects/PikPak")
db_path = ROOT / "data/catalog.sqlite"
conn = sqlite3.connect(db_path)
cursor = conn.cursor()

results_path = ROOT / "runs/twitter-match-current/results.json"
state_path = ROOT / "runs/twitter-match-current/batch-state.json"

with open(results_path, "r", encoding="utf-8") as f:
    data = json.load(f)

tasks = data.get("tasks", [])

# 11 个合集任务保持独立保护
protected_compilations = {
    "TW-0007", "TW-0038", "TW-0047", "TW-0059", "TW-0070",
    "TW-0081", "TW-0141", "TW-0209", "TW-0322", "TW-0452", "TW-0568"
}

def extract_hsv_hist(img_path):
    img = cv2.imread(str(img_path))
    if img is None:
        return None
    h, w = img.shape[:2]
    body = img[int(h*0.1):int(h*0.9), int(w*0.1):int(w*0.9)]
    hsv = cv2.cvtColor(body, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 16], [0, 180, 0, 256])
    cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
    return hist

sift = cv2.SIFT_create(nfeatures=400)
flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))

def compute_visual_score(frame_paths, preview_paths):
    valid_frames = [f for f in frame_paths if f.exists()]
    valid_previews = [p for p in preview_paths if p.exists()]
    if not valid_frames or not valid_previews:
        return {"color_corr": 0, "sift": 0, "score": 0}

    max_corr = -1.0
    for f in valid_frames[:2]:
        h1 = extract_hsv_hist(f)
        if h1 is None: continue
        for p in valid_previews[:3]:
            h2 = extract_hsv_hist(p)
            if h2 is None: continue
            corr = cv2.compareHist(h1, h2, cv2.HISTCMP_CORREL)
            if corr > max_corr:
                max_corr = corr

    max_good = 0
    for f in valid_frames[:2]:
        img1 = cv2.imread(str(f), cv2.IMREAD_GRAYSCALE)
        if img1 is None: continue
        kp1, des1 = sift.detectAndCompute(img1, None)
        if des1 is None or len(des1) < 10: continue
        for p in valid_previews[:2]:
            img2 = cv2.imread(str(p), cv2.IMREAD_GRAYSCALE)
            if img2 is None: continue
            kp2, des2 = sift.detectAndCompute(img2, None)
            if des2 is None or len(des2) < 10: continue
            try:
                matches = flann.knnMatch(des1, des2, k=2)
                good = [m for m, n in matches if m.distance < 0.70 * n.distance]
                if len(good) > max_good:
                    max_good = len(good)
            except:
                pass

    score = max(0, max_corr) * 5.0 + min(max_good, 100) * 0.1
    return {
        "color_corr": round(float(max_corr), 3),
        "sift": max_good,
        "score": round(float(score), 2)
    }

converged_count = 0
for task in tasks:
    tid = task["task_id"]
    if task.get("compilation") or tid in protected_compilations:
        continue

    cands = task.get("candidates") or []
    if not cands:
        continue

    frames = [ROOT / f for f in (task.get("frames") or []) if (ROOT / f).exists()]
    if not frames:
        continue

    # 对候选重新计算纯视觉得分并收敛
    scored = []
    for c in cands:
        prevs = [ROOT / p for p in (c.get("previews") or []) if (ROOT / p).exists()]
        if not prevs:
            continue
        v = compute_visual_score(frames, prevs)
        c["score"] = v["score"]
        c["color_corr"] = v["color_corr"]
        c["sift_inliers"] = v["sift"]
        scored.append(c)

    scored.sort(key=lambda x: x["score"], reverse=True)
    # 严格收敛到前 1~3 个候选
    final_cands = scored[:3]
    task["candidates"] = final_cands
    if final_cands:
        task["best"] = final_cands[0]
    converged_count += 1

# 写入 results.json
temp_path = results_path.with_name(f"results.json.tmp-{os.getpid()}")
with open(temp_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
temp_path.replace(results_path)

# 同步 batch-state.json
state = {}
if state_path.exists():
    with open(state_path, "r", encoding="utf-8") as f:
        state = json.load(f)

counts = {key: 0 for key in ("total", "queued", "running", "done", "auto_accept", "needs_review",
                             "abstain", "blocked_no_frames", "blocked_no_candidates", "error", "ignored_non_mike")}

for t in tasks:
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

print(f"Convergence complete! {converged_count} tasks visually converged to Top 1-3 candidates.")
print(f"Current counts: {counts}")
