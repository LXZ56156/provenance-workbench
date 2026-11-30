import json
import sqlite3
import cv2
import numpy as np
import onnxruntime as ort
from pathlib import Path
import os
import time
from rapidocr_onnxruntime import RapidOCR

ROOT = Path("D:/projects/PikPak")
db_path = ROOT / "data/catalog.sqlite"
conn = sqlite3.connect(db_path)
cursor = conn.cursor()

results_path = ROOT / "runs/twitter-match-current/results.json"
state_path = ROOT / "runs/twitter-match-current/batch-state.json"
gt_path = ROOT / "data/ground_truth_benchmarks.json"

# 1. 加载模型与配置
print(">>> [1/5] 初始化模型组件...", flush=True)
ocr = RapidOCR()
dinov2_sess = ort.InferenceSession("models/dinov2-base/model.onnx", providers=["CPUExecutionProvider"])
sift = cv2.SIFT_create(nfeatures=600)
flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))

KNOWN_STUDIOS = {
    "pervcity": ["pervcity", "perv city"],
    "trueanal": ["trueanal", "true anal"],
    "evilangel": ["evilangel", "evil angel", "buttman"],
    "swallowed": ["swallowed"],
    "analonly": ["analonly", "anal only"],
    "allanal": ["allanal", "all anal"],
    "nympho": ["nympho"],
    "stroke": ["stroke"]
}

PROTECTED_COMPILATIONS = {
    "TW-0007", "TW-0038", "TW-0047", "TW-0059", "TW-0070",
    "TW-0081", "TW-0141", "TW-0209", "TW-0322", "TW-0452", "TW-0568"
}

# 特征缓存 (内存级加速)
emb_cache = {}

def get_dinov2_emb(img_path):
    p_str = str(img_path)
    if p_str in emb_cache:
        return emb_cache[p_str]
    img = cv2.imread(p_str)
    if img is None:
        return None
    try:
        img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        img = cv2.resize(img, (224, 224)).astype(np.float32) / 255.0
        mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
        std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
        img = (img - mean) / std
        inp = np.transpose(img, (2, 0, 1))[np.newaxis, ...]
        out = dinov2_sess.run(["pooler_output"], {"input": inp})[0][0]
        norm = np.linalg.norm(out)
        emb = out / (norm + 1e-7)
        emb_cache[p_str] = emb
        return emb
    except Exception:
        return None

def detect_watermark(img_path):
    img = cv2.imread(str(img_path))
    if img is None: return []
    res, _ = ocr(img)
    detected = []
    for r in (res or []):
        if float(r[2]) > 0.40:
            txt = r[1].lower()
            for s_id, aliases in KNOWN_STUDIOS.items():
                for a in aliases:
                    if a in txt:
                        detected.append(s_id)
            if "@" in txt or "奶" in txt or "哥" in txt or "穴" in txt:
                detected.append("amateur_domestic")
    return list(set(detected))

def compute_ransac_inliers(img1_path, img2_path):
    img1 = cv2.imread(str(img1_path), cv2.IMREAD_GRAYSCALE)
    img2 = cv2.imread(str(img2_path), cv2.IMREAD_GRAYSCALE)
    if img1 is None or img2 is None: return 0
    kp1, des1 = sift.detectAndCompute(img1, None)
    kp2, des2 = sift.detectAndCompute(img2, None)
    if des1 is None or des2 is None or len(des1) < 10 or len(des2) < 10:
        return 0
    try:
        matches = flann.knnMatch(des1, des2, k=2)
        good = [m for m, n in matches if m.distance < 0.70 * n.distance]
        if len(good) < 8:
            return 0
        src_pts = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
        dst_pts = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        M, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 4.0)
        return int(np.sum(mask)) if mask is not None else 0
    except Exception:
        return 0

# 2. 读取人工基准清单与当前任务
print(">>> [2/5] 加载人工黄金基准与当前任务列表...", flush=True)
ground_truth = {}
if gt_path.exists():
    with open(gt_path, "r", encoding="utf-8") as f:
        ground_truth = json.load(f)

with open(results_path, "r", encoding="utf-8") as f:
    results_data = json.load(f)

tasks = results_data.get("tasks", [])
total_tasks = len(tasks)

print(f"总任务数: {total_tasks}, 人工黄金基准任务数: {len(ground_truth)}", flush=True)

# 3. 执行全量精准比对流水线
print(">>> [3/5] 开始执行高精度视觉匹配与水印硬约束过滤...", flush=True)
processed_count = 0
external_isolated_count = 0
re_ranked_count = 0

start_time = time.time()

for idx, task in enumerate(tasks, 1):
    tid = task["task_id"]

    # 门禁 A: 人工锁定的黄金基准任务，绝对保持不变
    if task.get("user_locked") or tid in ground_truth:
        continue

    # 门禁 B: 独立合集任务保持独立保护
    if task.get("compilation") or tid in PROTECTED_COMPILATIONS:
        continue

    # 门禁 C: 忽略的非目标杂牌任务
    if task.get("ignored"):
        continue

    frames = [ROOT / f for f in (task.get("frames") or []) if (ROOT / f).exists()]
    if not frames:
        task["stage"] = "blocked_no_frames"
        task["status"] = "blocked"
        continue

    # 步骤 1: 水印/台标全画幅检测
    detected_studios = []
    for f in frames[:3]:
        det = detect_watermark(f)
        detected_studios.extend(det)
    detected_studios = list(set(detected_studios))

    task["detected_studios"] = detected_studios

    # 步骤 2: 独立外部厂牌或自媒体排他性隔离
    # 如检测到 stroke, amateur_domestic 等商业库未覆盖的片商，直接标记隔离，绝不跨厂牌硬拉候选
    if "amateur_domestic" in detected_studios or "stroke" in detected_studios:
        reason_desc = "detected_stroke_external_studio" if "stroke" in detected_studios else "detected_domestic_amateur_video"
        task["stage"] = "needs_review"
        task["stage_text"] = "待复核"
        task["status"] = "needs_review"
        task["decision"] = "needs_review"
        task["reason"] = reason_desc
        task["auto"] = {"auto_scene_match": False, "reason": reason_desc}
        task["candidates"] = []
        task["best"] = None
        external_isolated_count += 1
        processed_count += 1
        continue

    # 步骤 3: 候选召回与台标过滤
    # 结合 actor_hints 与检测到的台标召回
    search_hints = task.get("actor_hints") or []
    candidate_scenes = []
    seen_ids = set()

    # 如果有检测到的商业台标，则候选严格限制在该台标内；若无台标，则跨片商
    primary_studio = detected_studios[0] if detected_studios else None

    if search_hints:
        for hint in search_hints[:3]:
            pat = f"%{hint.lower()}%"
            if primary_studio:
                cursor.execute("""
                    select id, studio_id, title, url from scenes
                    where studio_id = ? and (lower(models_json) like ? or lower(all_actors_json) like ?)
                """, (primary_studio, pat, pat))
            else:
                cursor.execute("""
                    select id, studio_id, title, url from scenes
                    where lower(models_json) like ? or lower(all_actors_json) like ?
                """, (pat, pat))
            for r in cursor.fetchall():
                if r[0] not in seen_ids:
                    seen_ids.add(r[0])
                    candidate_scenes.append(r)

    # 如果没有通过演员召回到，且有明确台标，则查该台标最近的作品
    if not candidate_scenes and primary_studio:
        cursor.execute("""
            select id, studio_id, title, url from scenes
            where studio_id = ? order by date desc limit 20
        """, (primary_studio,))
        for r in cursor.fetchall():
            if r[0] not in seen_ids:
                seen_ids.add(r[0])
                candidate_scenes.append(r)

    # 如果依然为空，则保留之前已存在的候选（过滤掉与台标冲突的）
    if not candidate_scenes:
        for old_c in (task.get("candidates") or []):
            sid = old_c.get("studio")
            if primary_studio and sid and sid != primary_studio:
                continue # 水印冲突直接排除
            candidate_scenes.append((old_c["scene_id"], old_c.get("studio", ""), old_c["title"], old_c.get("url", "")))

    if not candidate_scenes:
        task["stage"] = "blocked_no_candidates"
        task["status"] = "blocked"
        task["candidates"] = []
        task["best"] = None
        processed_count += 1
        continue

    # 步骤 4: DINOv2 全局语义特征打分 (多对多矩阵计算)
    # 提前预计算当前任务目标帧向量，避免在候选循环中重复调用
    frame_embs = []
    for f in frames[:4]:
        ef = get_dinov2_emb(f)
        if ef is not None:
            frame_embs.append((f, ef))

    if not frame_embs:
        task["stage"] = "blocked_no_frames"
        task["status"] = "blocked"
        task["candidates"] = []
        task["best"] = None
        processed_count += 1
        continue

    scored_candidates = []

    for sid, sstudio, stitle, surl in candidate_scenes[:25]:
        cursor.execute("select path from previews where scene_id = ? and path is not null", (sid,))
        preview_paths = [ROOT / r[0] for r in cursor.fetchall() if r[0] and (ROOT / r[0]).exists()]
        if not preview_paths:
            continue

        preview_embs = []
        for p in preview_paths[:6]:
            ep = get_dinov2_emb(p)
            if ep is not None:
                preview_embs.append((p, ep))

        if not preview_embs:
            continue

        max_dino = 0.0
        best_frame = None
        best_preview = None

        for f, ef in frame_embs:
            for p, ep in preview_embs:
                sim = float(np.dot(ef, ep))
                if sim > max_dino:
                    max_dino = sim
                    best_frame = f
                    best_preview = p

        # 过滤明显无关的底噪
        if max_dino < 0.50:
            continue

        # 对高语义相关的候选进行 RANSAC 几何验真
        ransac_inliers = 0
        if max_dino >= 0.70 and best_frame and best_preview:
            ransac_inliers = compute_ransac_inliers(best_frame, best_preview)

        # 综合置信度得分: DINO 语义分 (权重 8.0) + RANSAC 几何真实内点 (权重 0.1)
        final_score = round(max_dino * 8.0 + min(ransac_inliers, 40) * 0.05, 3)

        scored_candidates.append({
            "scene_id": sid,
            "title": stitle,
            "url": surl,
            "studio": sstudio,
            "previews": [str(p.relative_to(ROOT)).replace("\\", "/") for p in preview_paths[:3]],
            "score": final_score,
            "dino_similarity": round(max_dino, 4),
            "ransac_inliers": ransac_inliers,
            "watermark_aligned": (sstudio == primary_studio) if primary_studio else True
        })

    # 按高精度评分降序排序，收敛至前 1~3 个候选
    scored_candidates.sort(key=lambda x: x["score"], reverse=True)
    top_candidates = scored_candidates[:3]

    task["candidates"] = top_candidates

    if top_candidates:
        best = top_candidates[0]
        task["best"] = best

        # 极其严格的判定门槛: 
        # 1) 台标必须完全对齐或无台标；
        # 2) DINO 语义相似度必须 >= 0.82 且 RANSAC 内点 >= 15
        is_true_high_conf = (
            best["watermark_aligned"]
            and best["dino_similarity"] >= 0.82
            and best["ransac_inliers"] >= 15
        )

        if is_true_high_conf:
            task["decision"] = "auto_accept"
            task["stage"] = "auto_accept"
            task["stage_text"] = "自动确认"
            task["status"] = "auto_accepted"
            task["task_status"] = "auto_accepted"
            task["reason"] = f"dino_and_ransac_verified (dino={best['dino_similarity']}, ransac={best['ransac_inliers']})"
            task["auto"] = {
                "auto_scene_match": True,
                "scene_id": best["scene_id"],
                "title": best["title"],
                "score": best["score"],
                "reason": task["reason"],
                "audit_note": f"深度双模型验真：DINO语义分 {best['dino_similarity']}，RANSAC几何内点 {best['ransac_inliers']}"
            }
        else:
            task["decision"] = "needs_review"
            task["stage"] = "needs_review"
            task["stage_text"] = "待复核"
            task["status"] = "needs_review"
            task["task_status"] = "needs_review"
            task["reason"] = f"needs_human_review (dino={best['dino_similarity']}, ransac={best['ransac_inliers']})"
            task["auto"] = {"auto_scene_match": False, "reason": task["reason"]}
    else:
        task["best"] = None
        task["stage"] = "needs_review"
        task["stage_text"] = "待复核(无高置信候选)"
        task["decision"] = "needs_review"
        task["status"] = "needs_review"
        task["task_status"] = "needs_review"
        task["reason"] = "no_high_dino_candidates"
        task["auto"] = {"auto_scene_match": False, "reason": "no_high_dino_candidates"}

    re_ranked_count += 1
    processed_count += 1

    if processed_count % 20 == 0 or idx == total_tasks:
        elapsed = time.time() - start_time
        print(f"[{idx}/{total_tasks}] 处理进度: {processed_count} 项完成 (耗时: {elapsed:.1f}s, 隔离外厂: {external_isolated_count}, 深度重排: {re_ranked_count})", flush=True)

# 4. 统计与原子写入
print(">>> [4/5] 统计全量状态并原子写入 results.json 与 batch-state.json...", flush=True)

counts = {
    "total": len(tasks),
    "user_confirmed": len([t for t in tasks if t.get("user_locked")]),
    "auto_accept": len([t for t in tasks if t.get("stage") == "auto_accept"]),
    "needs_review": len([t for t in tasks if t.get("stage") == "needs_review"]),
    "ignored": len([t for t in tasks if t.get("ignored")]),
    "blocked": len([t for t in tasks if "blocked" in (t.get("stage") or "")])
}

temp_path = results_path.with_name(f"results.json.tmp-{os.getpid()}")
with open(temp_path, "w", encoding="utf-8") as f:
    json.dump(results_data, f, indent=2, ensure_ascii=False)
temp_path.replace(results_path)

state = {}
if state_path.exists():
    with open(state_path, "r", encoding="utf-8") as f:
        state = json.load(f)

state["counts"] = counts
state["updated_at_utc"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
state_temp = state_path.with_name(f"batch-state.json.tmp-{os.getpid()}")
with open(state_temp, "w", encoding="utf-8") as f:
    json.dump(state, f, indent=2, ensure_ascii=False)
state_temp.replace(state_path)

print(f">>> [5/5] 全量流水线执行完毕！最新统计: {counts}", flush=True)
