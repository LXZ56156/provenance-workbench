import json
import sqlite3
import cv2
import numpy as np
import onnxruntime as ort
from pathlib import Path
from rapidocr_onnxruntime import RapidOCR

ROOT = Path("D:/projects/PikPak")
db_path = ROOT / "data/catalog.sqlite"
conn = sqlite3.connect(db_path)
cursor = conn.cursor()

ocr = RapidOCR()
sess = ort.InferenceSession("models/dinov2-base/model.onnx", providers=["CPUExecutionProvider"])
sift = cv2.SIFT_create(nfeatures=600)
flann = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))

KNOWN_STUDIOS = ["pervcity", "nympho", "trueanal", "evilangel", "swallowed", "analonly", "allanal", "stroke"]

# 特征缓存，避免重复计算
emb_cache = {}

def get_dinov2_emb(img_path):
    p_str = str(img_path)
    if p_str in emb_cache:
        return emb_cache[p_str]
    img = cv2.imread(p_str)
    if img is None:
        return None
    img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    img = cv2.resize(img, (224, 224)).astype(np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    img = (img - mean) / std
    inp = np.transpose(img, (2, 0, 1))[np.newaxis, ...]
    out = sess.run(["pooler_output"], {"input": inp})[0][0]
    norm = np.linalg.norm(out)
    emb = out / (norm + 1e-7)
    emb_cache[p_str] = emb
    return emb

def detect_watermark(img_path):
    img = cv2.imread(str(img_path))
    if img is None: return []
    res, _ = ocr(img)
    studios = []
    for r in (res or []):
        if float(r[2]) > 0.45:
            txt = r[1].lower()
            for s in KNOWN_STUDIOS:
                if s in txt or (len(s) > 5 and s[:5] in txt):
                    studios.append(s)
    return list(set(studios))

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

# 读取基准测试集
with open("data/ground_truth_benchmarks.json", "r", encoding="utf-8") as f:
    gt_data = json.load(f)

with open("runs/twitter-match-current/results.json", "r", encoding="utf-8") as f:
    current_tasks = {t["task_id"]: t for t in json.load(f).get("tasks", [])}

print(f"=== 开始在 {len(gt_data)} 个用户人工确认黄金基准上进行端到端测试 ===\n", flush=True)

results_summary = []

for tid, gt in gt_data.items():
    if gt.get("is_compilation"):
        continue # 合集后续单独分段评测
    t = current_tasks.get(tid)
    if not t:
        continue
    frames = [ROOT / f for f in (t.get("frames") or []) if (ROOT / f).exists()]
    if not frames:
        continue

    # 1. 检测视频原帧的水印台标
    detected_studios = []
    for f in frames[:3]:
        st = detect_watermark(f)
        detected_studios.extend(st)
    detected_studios = list(set(detected_studios))

    # 2. 获取黄金正解的作品预览图
    cursor.execute("select path from previews where scene_id = ?", (gt["scene_id"],))
    true_previews = [ROOT / r[0] for r in cursor.fetchall() if (ROOT / r[0]).exists()]

    # 3. 计算对正解候选的 DINOv2 相似度与 RANSAC 几何匹配
    true_dino_max = 0.0
    true_ransac_max = 0
    for f in frames:
        ef = get_dinov2_emb(f)
        if ef is None: continue
        for p in true_previews:
            ep = get_dinov2_emb(p)
            if ep is None: continue
            sim = float(np.dot(ef, ep))
            if sim > true_dino_max:
                true_dino_max = sim
            if sim > 0.60:
                inliers = compute_ransac_inliers(f, p)
                if inliers > true_ransac_max:
                    true_ransac_max = inliers

    # 4. 如果有之前的假阳性候选，计算对比假阳性的得分
    # 查找任务候选池中的其他负样本候选
    other_cands = [c for c in (t.get("candidates") or []) if c.get("scene_id") != gt["scene_id"]]
    false_dino_max = 0.0
    false_ransac_max = 0
    false_cand_title = None

    if other_cands:
        false_cand = other_cands[0]
        false_cand_title = false_cand.get("title")
        cursor.execute("select path from previews where scene_id = ?", (false_cand.get("scene_id"),))
        false_previews = [ROOT / r[0] for r in cursor.fetchall() if (ROOT / r[0]).exists()]
        for f in frames:
            ef = get_dinov2_emb(f)
            if ef is None: continue
            for p in false_previews:
                ep = get_dinov2_emb(p)
                if ep is None: continue
                sim = float(np.dot(ef, ep))
                if sim > false_dino_max:
                    false_dino_max = sim
                if sim > 0.60:
                    inliers = compute_ransac_inliers(f, p)
                    if inliers > false_ransac_max:
                        false_ransac_max = inliers

    expected_studio = gt.get("studio")
    watermark_matched = (expected_studio in detected_studios) if (expected_studio and detected_studios) else None

    results_summary.append({
        "task_id": tid,
        "true_title": gt["title"],
        "expected_studio": expected_studio,
        "detected_studios": detected_studios,
        "watermark_match": watermark_matched,
        "true_dino": round(true_dino_max, 4),
        "true_ransac": true_ransac_max,
        "false_title": false_cand_title,
        "false_dino": round(false_dino_max, 4),
        "false_ransac": false_ransac_max,
        "margin": round(true_dino_max - false_dino_max, 4) if other_cands else 1.0
    })

    print(f"[{tid}] {gt['title'][:35]} | True DINO: {true_dino_max:.3f} (RANSAC: {true_ransac_max}) vs False DINO: {false_dino_max:.3f} | Margin: {true_dino_max - false_dino_max:+.3f} | Watermark: {detected_studios}", flush=True)

# 保存评测日志
with open("runs/ground_truth_pipeline_eval.json", "w", encoding="utf-8") as f:
    json.dump(results_summary, f, indent=2, ensure_ascii=False)

print("\n=== 评测完成！结果已写入 runs/ground_truth_pipeline_eval.json ===", flush=True)
