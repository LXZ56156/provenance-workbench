#!/usr/bin/env python3
"""Smart frame extractor and quality-aware keyframe selector.

Replaces rigid 15/50/85% sampling with:
1. Scene-aware / Shot-adaptive frame generation
2. Multi-metric quality scoring (Laplacian sharpness, brightness/contrast, edge density, face prominence)
3. Perceptual hash (dHash) deduplication
4. Two-tier output:
   - probe_frames (3~5 high-information golden frames for Lens/VLM)
   - verify_frames (15~25 dense frames covering distinct shots for LightGlue)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import TypedDict

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]


class ExtractedFrame(TypedDict):
    path: str
    second: float
    sharpness: float
    face_score: float
    brightness: float
    composite_score: float
    dhash: str


def compute_histogram_diff(img1_bgr: np.ndarray, img2_bgr: np.ndarray) -> float:
    """Compute HSV histogram distance in [0, 1] for shot-boundary detection."""
    try:
        hsv1 = cv2.cvtColor(cv2.resize(img1_bgr, (160, 90)), cv2.COLOR_BGR2HSV)
        hsv2 = cv2.cvtColor(cv2.resize(img2_bgr, (160, 90)), cv2.COLOR_BGR2HSV)
        h1 = cv2.calcHist([hsv1], [0, 1], None, [24, 16], [0, 180, 0, 256])
        h2 = cv2.calcHist([hsv2], [0, 1], None, [24, 16], [0, 180, 0, 256])
        cv2.normalize(h1, h1, 0, 1, cv2.NORM_MINMAX)
        cv2.normalize(h2, h2, 0, 1, cv2.NORM_MINMAX)
        corr = float(cv2.compareHist(h1, h2, cv2.HISTCMP_CORREL))
        return max(0.0, min(1.0, 1.0 - corr))
    except Exception:
        return 0.0


def compute_dhash(img_gray: np.ndarray, hash_size: int = 8) -> str:
    """Calculate 64-bit difference hash (dHash) for fast visual deduplication."""
    resized = cv2.resize(img_gray, (hash_size + 1, hash_size), interpolation=cv2.INTER_AREA)
    diff = resized[:, 1:] > resized[:, :-1]
    return hex(int("".join(["1" if b else "0" for b in diff.flatten()]), 2))[2:].zfill(16)


def hamming_distance(h1: str, h2: str) -> int:
    """Compute Hamming distance between two hex hashes."""
    try:
        val1 = int(h1, 16)
        val2 = int(h2, 16)
        return bin(val1 ^ val2).count("1")
    except Exception:
        return 64


def auto_crop_letterbox(img: np.ndarray, threshold: int = 20) -> np.ndarray:
    """Auto-detect and crop top/bottom letterbox black bars."""
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    row_means = np.mean(gray, axis=1)
    non_black_rows = np.where(row_means > threshold)[0]
    if len(non_black_rows) > 0:
        top = non_black_rows[0]
        bottom = non_black_rows[-1] + 1
        # 仅当黑边明显（占高度 4% 以上）才裁剪
        h = img.shape[0]
        if (top > 0.04 * h) or (h - bottom > 0.04 * h):
            return img[top:bottom, :]
    return img


def score_frame_quality(img_bgr: np.ndarray, face_cascade: cv2.CascadeClassifier | None = None) -> tuple[float, float, float, float]:
    """Calculate (sharpness, face_score, brightness, composite_score)."""
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    h, w = gray.shape

    # 1. 亮度与对比度
    brightness = float(np.mean(gray))
    std_dev = float(np.std(gray))
    # 惩罚极暗 (<25) 或过曝 (>235)
    brightness_penalty = 1.0
    if brightness < 25 or brightness > 235 or std_dev < 15:
        brightness_penalty = 0.1
    elif brightness < 45 or brightness > 210:
        brightness_penalty = 0.5

    # 2. 清晰度 (Laplacian 方差)
    laplacian_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    sharpness = min(laplacian_var, 1500.0)

    # 3. 边缘丰富度 (Canny edge density)
    edges = cv2.Canny(gray, 80, 180)
    edge_density = float(np.sum(edges > 0)) / (h * w)

    # 4. 人脸显著度 (Face Prominence)
    face_score = 0.0
    if face_cascade is not None:
        try:
            # 缩放加速检测
            scale = 480.0 / max(h, w)
            small_gray = cv2.resize(gray, (0, 0), fx=scale, fy=scale)
            faces = face_cascade.detectMultiScale(small_gray, scaleFactor=1.15, minNeighbors=4, minSize=(30, 30))
            if len(faces) > 0:
                # 寻找最大人脸
                max_face_area = max(fw * fh for (fx, fy, fw, fh) in faces) / (small_gray.shape[0] * small_gray.shape[1])
                face_score = min(max_face_area * 10.0, 3.0)  # 人脸显著度加成
        except Exception:
            face_score = 0.0

    # 5. 综合加权得分
    composite = (sharpness * 0.4 + edge_density * 400.0 * 0.3 + face_score * 150.0) * brightness_penalty
    return sharpness, face_score, brightness, composite


def extract_smart_frames(
    video_path: str | Path,
    out_dir: str | Path,
    task_id: str,
    max_probe: int = 4,
    max_verify: int = 18,
    precision_max: bool = False,
) -> dict:
    """Extract and select smart frames from video (shot-cut + quality aware)."""
    if precision_max:
        max_probe = max(max_probe, 6)
        max_verify = max(max_verify, 16)
    v_path = str(video_path)
    o_dir = Path(out_dir)
    o_dir.mkdir(parents=True, exist_ok=True)

    cap = cv2.VideoCapture(v_path)
    if not cap.isOpened():
        raise RuntimeError(f"Cannot open video: {v_path}")

    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration = total_frames / fps if fps > 0 else 0.0

    if duration <= 0:
        cap.release()
        raise RuntimeError(f"Invalid video duration: {duration}")

    # 加载 OpenCV 轻量级人脸检测器 (默认级联)
    face_cascade = None
    try:
        cascade_path = cv2.data.haarcascades + "haarcascade_frontalface_default.xml"
        if os.path.exists(cascade_path):
            face_cascade = cv2.CascadeClassifier(cascade_path)
    except Exception:
        face_cascade = None

    # 1. 决定候选帧时间点 (分段自适应)
    # 对于短视频 (< 90s)，每 2.5s 采 1 个候选
    # 对于中长视频 (90s ~ 600s)，采 35~50 个候选
    # 对于长视频 (> 600s)，采 60 个候选，避开片头片尾
    candidates_sec: list[float] = []
    if duration <= 90:
        step = max(2.0, duration / 25.0)
        t = 1.0
        while t < duration - 1.0:
            candidates_sec.append(t)
            t += step
    elif duration <= 600:
        count = 35
        # 略微跳过开头 3% 与末尾 5%
        start_t = duration * 0.03
        end_t = duration * 0.95
        step = (end_t - start_t) / count
        candidates_sec = [start_t + i * step for i in range(count)]
    else:
        count = 50
        start_t = duration * 0.02
        end_t = duration * 0.96
        step = (end_t - start_t) / count
        candidates_sec = [start_t + i * step for i in range(count)]

    # 2. 抽取并评估候选帧（同步记录镜头切变直方图差异）
    scored_pool: list[ExtractedFrame] = []
    prev_raw = None
    shot_cuts_detected = 0

    for sec in candidates_sec:
        frame_idx = int(sec * fps)
        cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
        ret, frame = cap.read()
        if not ret or frame is None:
            continue

        cropped = auto_crop_letterbox(frame)
        sharpness, face_score, brightness, comp_score = score_frame_quality(cropped, face_cascade)

        # 过滤极度模糊或无意义的帧 (sharpness < 25)
        if sharpness < 25.0:
            continue

        hist_diff = compute_histogram_diff(prev_raw, cropped) if prev_raw is not None else 1.0
        is_shot_cut = hist_diff >= 0.35
        if is_shot_cut and prev_raw is not None:
            shot_cuts_detected += 1
            comp_score *= 1.15
        prev_raw = cropped

        gray_small = cv2.cvtColor(cropped, cv2.COLOR_BGR2GRAY)
        dhash = compute_dhash(gray_small)

        scored_pool.append({
            "path": "",
            "second": sec,
            "sharpness": sharpness,
            "face_score": face_score,
            "brightness": brightness,
            "composite_score": comp_score,
            "dhash": dhash,
            "shot_cut": is_shot_cut,
            "hist_diff": round(hist_diff, 4),
            "_raw_img": cropped,
        })

    cap.release()

    if not scored_pool:
        raise RuntimeError("No valid clear frames extracted from video.")

    # 3. 感知哈希聚类与去重 (Deduplication)
    # 按综合得分从高到低排序，贪心挑选互相区分的帧
    scored_pool.sort(key=lambda x: x["composite_score"], reverse=True)

    distinct_pool: list[ExtractedFrame] = []
    for item in scored_pool:
        is_duplicate = False
        for chosen in distinct_pool:
            dist = hamming_distance(item["dhash"], chosen["dhash"])
            # 汉明距离 <= 8 (约 87% 相似) 视为相似冗余帧
            if dist <= 8:
                is_duplicate = True
                break
        if not is_duplicate:
            distinct_pool.append(item)

    # 4. 选出【黄金探针帧】(Probe Frames, 3~5 张)
    # 要求：时间分布尽量分散（覆盖视频不同阶段），且人脸/清晰度综合得分最高
    distinct_pool.sort(key=lambda x: x["second"])  # 恢复时间轴顺序
    
    # 将时间轴分成 max_probe 个区间，每个区间取得分最高者
    probe_items: list[ExtractedFrame] = []
    bucket_size = duration / max_probe
    for b in range(max_probe):
        b_start = b * bucket_size
        b_end = (b + 1) * bucket_size
        in_bucket = [item for item in distinct_pool if b_start <= item["second"] < b_end]
        if in_bucket:
            best_in_b = max(in_bucket, key=lambda x: x["composite_score"])
            probe_items.append(best_in_b)
        elif distinct_pool:
            # 兜底：取距离区间中心最近的
            center = (b_start + b_end) / 2.0
            closest = min(distinct_pool, key=lambda x: abs(x["second"] - center))
            if closest not in probe_items:
                probe_items.append(closest)

    # 5. 选出【本地比对验证池】(Verify Frames, 15~25 张)
    # 覆盖主要镜头转场与动作
    verify_items: list[ExtractedFrame] = []
    if len(distinct_pool) <= max_verify:
        verify_items = list(distinct_pool)
    else:
        # 按时间等间隔挑选不同片段
        step = len(distinct_pool) / float(max_verify)
        for i in range(max_verify):
            idx = int(i * step)
            verify_items.append(distinct_pool[idx])

    # 6. 将选定的帧落盘保存
    probe_paths = []
    for item in probe_items:
        sec_tag = f"{item['second']:.2f}s".replace(".", "_")
        f_name = f"{task_id}-probe-{sec_tag}.png"
        f_path = o_dir / f_name
        cv2.imwrite(str(f_path), item["_raw_img"])
        try:
            rel = str(f_path.relative_to(ROOT)).replace("\\", "/")
        except ValueError:
            rel = str(f_path).replace("\\", "/")
        item["path"] = rel
        probe_paths.append(rel)

    verify_paths = []
    for item in verify_items:
        sec_tag = f"{item['second']:.2f}s".replace(".", "_")
        f_name = f"{task_id}-verify-{sec_tag}.png"
        f_path = o_dir / f_name
        if not f_path.exists():
            cv2.imwrite(str(f_path), item["_raw_img"])
        try:
            rel = str(f_path.relative_to(ROOT)).replace("\\", "/")
        except ValueError:
            rel = str(f_path).replace("\\", "/")
        item["path"] = rel
        verify_paths.append(rel)

    # 清理内存中的 raw_img
    for item in scored_pool:
        item.pop("_raw_img", None)

    manifest = {
        "task_id": task_id,
        "video_duration_seconds": round(duration, 2),
        "total_frames_sampled": len(candidates_sec),
        "valid_clear_frames": len(scored_pool),
        "distinct_scenes_found": len(distinct_pool),
        "probe_frames": probe_paths,
        "verify_frames": verify_paths,
    }

    manifest_path = o_dir / f"{task_id}-frames-manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="Smart Keyframe Extractor")
    parser.add_argument("video_path", type=str, help="Path to video file")
    parser.add_argument("--out-dir", type=str, default="runs/smart_frames", help="Output directory")
    parser.add_argument("--task-id", type=str, default="TEST-01", help="Task ID identifier")
    parser.add_argument("--probe-count", type=int, default=4, help="Number of probe frames (default 4)")
    parser.add_argument("--verify-count", type=int, default=18, help="Number of verify frames (default 18)")
    args = parser.parse_args()

    manifest = extract_smart_frames(
        video_path=args.video_path,
        out_dir=args.out_dir,
        task_id=args.task_id,
        max_probe=args.probe_count,
        max_verify=args.verify_count,
    )
    print(json.dumps(manifest, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
