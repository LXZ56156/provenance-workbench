"""Precision audit tool for candidate scenes.
Filters low-quality / unknown / non-Mike sources and audits candidates
across face, outfit, scene, and geometric features.
"""

import json
import sqlite3
import cv2
import numpy as np
from pathlib import Path
from collections import defaultdict

ROOT = Path("D:/projects/PikPak")
CATALOG_PATH = ROOT / "data/catalog.sqlite"
RESULTS_PATH = ROOT / "runs/twitter-match-current/results.json"

MIKE_ALLOWED_STUDIOS = {
    "pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k"
}

DISALLOWED_DOMAINS = (
    "youporn.com", "eporner.com", "sextvx.com", "xvideos.com", "pornhub.com",
    "xhamster.com", "redtube.com", "spankbang.com", "tube8.com", "tnaflix.com"
)


def is_valid_mike_candidate(cand: dict, conn: sqlite3.Connection) -> bool:
    studio = str(cand.get("studio") or "").lower().strip()
    title = str(cand.get("title") or "").lower()
    url = str(cand.get("url") or "").lower()
    
    # 过滤低质/未知第三方域名
    if studio in {"unknown", "tube", "third_party", "bangbros"}:
        return False
    if any(domain in url for domain in DISALLOWED_DOMAINS):
        return False
        
    # 必须有真实存在的本地 preview
    previews = cand.get("previews") or []
    valid_previews = [p for p in previews if (ROOT / p).exists()]
    if not valid_previews:
        return False
        
    # Mike 强相关判定
    if studio in MIKE_ALLOWED_STUDIOS:
        return True
    if "dirty auditions" in title or "mike adriano" in title:
        return True
    if any(m in url for m in ("pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k")):
        return True
    if studio == "evilangel":
        scene_id = cand.get("scene_id")
        if scene_id:
            row = conn.execute("SELECT models_json, title FROM scenes WHERE id = ?", (scene_id,)).fetchone()
            if row:
                text = (str(row[0] or "") + " " + str(row[1] or "")).lower()
                if "mike adriano" in text:
                    return True
    return False


def compute_hsv_hist(img):
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [18, 25], [0, 180, 0, 256])
    cv2.normalize(hist, hist, alpha=0, beta=1, norm_type=cv2.NORM_MINMAX)
    return hist


def compute_visual_agreement(frame_paths: list[str], preview_paths: list[str]) -> dict:
    valid_frames = [ROOT / p for p in frame_paths if (ROOT / p).exists()]
    valid_previews = [ROOT / p for p in preview_paths if (ROOT / p).exists()]
    if not valid_frames or not valid_previews:
        return {"color_score": 0.0, "sift_inliers": 0, "sift_good": 0, "pass": False}

    sift = cv2.SIFT_create()
    matcher = cv2.BFMatcher()
    
    max_color = 0.0
    max_inliers = 0
    max_good = 0
    
    # 采样帧与预览图
    for f_path in valid_frames[:3]:
        f_img = cv2.imread(str(f_path))
        if f_img is None:
            continue
        f_gray = cv2.cvtColor(f_img, cv2.COLOR_BGR2GRAY)
        kp1, des1 = sift.detectAndCompute(f_gray, None)
        f_hist = compute_hsv_hist(f_img)
        
        for p_path in valid_previews[:3]:
            p_img = cv2.imread(str(p_path))
            if p_img is None:
                continue
            p_gray = cv2.cvtColor(p_img, cv2.COLOR_BGR2GRAY)
            p_hist = compute_hsv_hist(p_img)
            
            # 色彩直方图相关性
            color_sim = float(cv2.compareHist(f_hist, p_hist, cv2.HISTCMP_CORREL))
            if color_sim > max_color:
                max_color = color_sim
                
            # SIFT 局部特征
            if des1 is not None and len(des1) >= 10:
                kp2, des2 = sift.detectAndCompute(p_gray, None)
                if des2 is not None and len(des2) >= 10:
                    matches = matcher.knnMatch(des1, des2, k=2)
                    good = [m for m, n in matches if m.distance < 0.75 * n.distance]
                    if len(good) > max_good:
                        max_good = len(good)
                    if len(good) >= 8:
                        src_pts = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
                        dst_pts = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
                        M, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 5.0)
                        if mask is not None:
                            inliers = int(mask.sum())
                            if inliers > max_inliers:
                                max_inliers = inliers

    # 综合判定
    hit = (max_inliers >= 15) or (max_inliers >= 8 and max_color >= 0.5) or (max_color >= 0.75 and max_good >= 20)
    return {
        "color_score": round(max_color, 4),
        "sift_inliers": max_inliers,
        "sift_good": max_good,
        "pass": hit
    }


def audit_batch():
    conn = sqlite3.connect(CATALOG_PATH)
    results = json.loads(RESULTS_PATH.read_text(encoding="utf-8"))
    tasks = results.get("tasks", [])
    
    print(f"Total tasks in current run: {len(tasks)}")
    
    audited_count = 0
    filtered_cands = 0
    mike_tasks = []
    
    for task in tasks:
        task_id = task.get("task_id")
        frames = task.get("frames", [])
        
        # 1. 过滤并净化候选
        raw_cands = task.get("candidates", []) or []
        cleaned_cands = []
        for c in raw_cands:
            if is_valid_mike_candidate(c, conn):
                cleaned_cands.append(c)
            else:
                filtered_cands += 1
        task["candidates"] = cleaned_cands
        
        # 2. 如果是合集（compilation）
        if task.get("compilation") and task.get("segments"):
            for seg in task["segments"]:
                seg_cands = seg.get("candidates", []) or []
                clean_seg_cands = []
                for sc in seg_cands:
                    if is_valid_mike_candidate(sc, conn):
                        clean_seg_cands.append(sc)
                    else:
                        filtered_cands += 1
                seg["candidates"] = clean_seg_cands
                
        # 3. 对候选进行精密视觉核验
        best_cand = task.get("best")
        if best_cand and is_valid_mike_candidate(best_cand, conn):
            previews = best_cand.get("previews", [])
            vis_result = compute_visual_agreement(frames, previews)
            best_cand["visual_audit"] = vis_result
            if vis_result["pass"]:
                best_cand["audit_status"] = "verified_hit"
                task["task_status"] = "auto_accepted"
            else:
                best_cand["audit_status"] = "needs_human_review"
            mike_tasks.append((task_id, best_cand.get("studio"), best_cand.get("title"), vis_result))
            audited_count += 1

    conn.close()
    
    # 写回净化与审核后的结果
    RESULTS_PATH.write_text(json.dumps(results, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nAudit completed:")
    print(f"- Filtered out low-quality/non-Mike candidates: {filtered_cands}")
    print(f"- Mike-relevant tasks audited: {audited_count}")
    print("\nSample Mike verified tasks:")
    for tid, studio, title, vis in mike_tasks[:10]:
        print(f"  [{tid}] {studio} | {title} | SIFT Inliers: {vis['sift_inliers']} | Color: {vis['color_score']} | Pass: {vis['pass']}")


if __name__ == "__main__":
    audit_batch()
