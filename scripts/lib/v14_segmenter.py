#!/usr/bin/env python3
"""V14 合集两阶段精准分段引擎（P3-T1）。

完整实现蓝图第 4 节四步规格：
1. TransNetV2 高召回镜头切变（single_frame_pred >= 0.35 或 all_frame_pred >= 0.25，吸收 < 0.6s 闪切）；
2. 跨镜头 6 维图聚类合并（允许跨 1-2 镜头连接应对 A-B-A 正反打；防粘连 Must-Not-Link + 防过切 Must-Link >= 0.66）；
3. 分段代表帧质量打分 Q(f) = 0.30*Sharpness + 0.25*Face + 0.25*Entropy + 0.20*Lighting + FPS 多样性精选 4-6 帧；
4. 匹配后验回修（相邻同 scene_id 合并 + 单段内多 scene_id 跳变二次回切）。
"""
from __future__ import annotations

import math
import subprocess
from pathlib import Path
from typing import Any, Sequence

import cv2
import numpy as np


def _cosine_sim(a: np.ndarray | None, b: np.ndarray | None) -> float | None:
    if a is None or b is None:
        return None
    va = np.asarray(a, dtype=np.float32).ravel()
    vb = np.asarray(b, dtype=np.float32).ravel()
    if va.size == 0 or vb.size == 0 or va.size != vb.size:
        return None
    na, nb = float(np.linalg.norm(va)), float(np.linalg.norm(vb))
    if na < 1e-8 or nb < 1e-8:
        return None
    return float(np.dot(va, vb) / (na * nb))


# ==============================================================================
# Step 1: TransNetV2 高召回镜头切变 + 吸收 < 0.6s 闪切
# ==============================================================================
def predictions_to_shots(
    single_frame_pred: np.ndarray,
    all_frame_pred: np.ndarray,
    *,
    fps: float = 25.0,
    single_thr: float = 0.35,
    all_thr: float = 0.25,
    min_shot_seconds: float = 0.6,
) -> list[dict[str, Any]]:
    """将 TransNetV2 逐帧切变概率转为原子镜头区间，吸收 < min_shot_seconds 的闪切/黑屏。"""
    n = int(len(single_frame_pred))
    if n == 0:
        return []
    safe_fps = max(1.0, float(fps))
    is_cut = (np.asarray(single_frame_pred) >= single_thr) | (np.asarray(all_frame_pred) >= all_thr)

    # 将连续的切变触发帧折叠为切变中心点
    cuts: list[int] = []
    in_run = False
    run_start = 0
    for i, flag in enumerate(is_cut):
        if flag and not in_run:
            in_run = True
            run_start = i
        elif not flag and in_run:
            in_run = False
            cuts.append((run_start + i - 1) // 2)
    if in_run:
        cuts.append((run_start + n - 1) // 2)

    # 切分成原始区间 [start_f, end_f]
    raw_bounds: list[tuple[int, int]] = []
    prev = 0
    for c in cuts:
        if c > prev:
            raw_bounds.append((prev, c))
            prev = c + 1
    if prev < n:
        raw_bounds.append((prev, n - 1))
    if not raw_bounds:
        raw_bounds = [(0, n - 1)]

    # 吸收 < min_shot_seconds 的极短闪切/黑屏镜头
    min_frames = max(1, int(round(min_shot_seconds * safe_fps)))
    merged: list[list[int]] = []
    for s, e in raw_bounds:
        if not merged:
            merged.append([s, e])
            continue
        if (e - s + 1) < min_frames:
            merged[-1][1] = e
        elif (merged[-1][1] - merged[-1][0] + 1) < min_frames:
            merged[-1][1] = e
        else:
            merged.append([s, e])

    return [
        {
            "shot_id": idx + 1,
            "start_frame": int(s),
            "end_frame": int(e),
            "start_seconds": round(s / safe_fps, 3),
            "end_seconds": round((e + 1) / safe_fps, 3),
            "duration_seconds": round((e - s + 1) / safe_fps, 3),
        }
        for idx, (s, e) in enumerate(merged)
    ]


def detect_shots_transnetv2(
    video_path: str | Path,
    *,
    single_thr: float = 0.35,
    all_thr: float = 0.25,
    min_shot_seconds: float = 0.6,
    device: str = "cuda",
) -> dict[str, Any]:
    """使用 FFmpeg 解码 48x27 RGB 帧流并运行 TransNetV2 检出原子镜头。"""
    import torch
    from transnetv2_pytorch import TransNetV2

    vp = Path(video_path)
    if not vp.exists():
        return {"ok": False, "error": f"video_not_found:{vp}", "shots": [], "is_compilation_candidate": False}

    # 读取源视频 fps
    cap = cv2.VideoCapture(str(vp))
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 25.0)
    if fps <= 0.1 or math.isnan(fps):
        fps = 25.0
    cap.release()

    cmd = [
        "ffmpeg", "-v", "error", "-i", str(vp),
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "48x27", "-",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0 or not proc.stdout:
        return {"ok": False, "error": "ffmpeg_decode_failed", "shots": [], "is_compilation_candidate": False}

    frame_bytes = 48 * 27 * 3
    n_frames = len(proc.stdout) // frame_bytes
    if n_frames == 0:
        return {"ok": False, "error": "empty_video", "shots": [], "is_compilation_candidate": False}
    frames_np = np.frombuffer(proc.stdout[: n_frames * frame_bytes], dtype=np.uint8).reshape(n_frames, 27, 48, 3)

    dev = torch.device("cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu")
    model = TransNetV2(device=str(dev)).eval()
    try:
        with torch.no_grad():
            inp = torch.from_numpy(frames_np).to(dev)
            single_pred, all_pred = model.predict_frames(inp)
        s_np = single_pred.detach().cpu().numpy().ravel() if hasattr(single_pred, "detach") else np.asarray(single_pred).ravel()
        a_np = all_pred.detach().cpu().numpy().ravel() if hasattr(all_pred, "detach") else np.asarray(all_pred).ravel()
    finally:
        del model
        if dev.type == "cuda":
            torch.cuda.empty_cache()

    shots = predictions_to_shots(
        s_np, a_np, fps=fps, single_thr=single_thr, all_thr=all_thr, min_shot_seconds=min_shot_seconds
    )
    return {
        "ok": True,
        "fps": round(fps, 3),
        "total_frames": n_frames,
        "duration_seconds": round(n_frames / fps, 3),
        "shots": shots,
        "is_compilation_candidate": len(shots) >= 3,
    }


# ==============================================================================
# Step 2: 跨镜头 6 维图聚类合并（防粘连 Must-Not-Link + 防过切 Must-Link）
# ==============================================================================
def compute_shot_pair_relation(
    shot_a: dict[str, Any],
    shot_b: dict[str, Any],
    *,
    merge_threshold: float = 0.66,
) -> tuple[bool, bool, float]:
    """返回 (must_not_link, must_link, fused_similarity)。

    shot 字典支持可选特征键：
    - watermark_studio: str | None
    - bg_emb: np.ndarray (去人纯背景 DINOv3)
    - sscd_emb: np.ndarray (SSCD 全局指纹)
    - outfit_emb: np.ndarray (服饰 SigLIP2)
    - face_embs: list[np.ndarray] (检出人脸集合)
    """
    wm_a = str(shot_a.get("watermark_studio") or "").strip().lower()
    wm_b = str(shot_b.get("watermark_studio") or "").strip().lower()
    if wm_a and wm_b and wm_a != wm_b:
        return True, False, 0.0

    bg_sim = _cosine_sim(shot_a.get("bg_emb"), shot_b.get("bg_emb"))
    sscd_sim = _cosine_sim(shot_a.get("sscd_emb"), shot_b.get("sscd_emb"))
    outfit_sim = _cosine_sim(shot_a.get("outfit_emb"), shot_b.get("outfit_emb"))

    faces_a = shot_a.get("face_embs") or []
    faces_b = shot_b.get("face_embs") or []
    face_sim: float | None = None
    if faces_a and faces_b:
        sims = [_cosine_sim(fa, fb) for fa in faces_a for fb in faces_b]
        valid_sims = [s for s in sims if s is not None]
        if valid_sims:
            face_sim = max(valid_sims)

    # 防粘连硬断开（Must-Not-Link）：双方清晰人脸最大相似度 < 0.25 且纯背景相似度 < 0.55
    if face_sim is not None and face_sim < 0.25 and (bg_sim is None or bg_sim < 0.55):
        return True, False, round(max(0.0, bg_sim or 0.0) * 0.3, 4)

    # 加权融合可用维度
    weighted_sum = 0.0
    weight_total = 0.0
    if bg_sim is not None:
        weighted_sum += max(0.0, bg_sim) * 0.35
        weight_total += 0.35
    if face_sim is not None:
        weighted_sum += max(0.0, face_sim) * 0.30
        weight_total += 0.30
    if outfit_sim is not None:
        weighted_sum += max(0.0, outfit_sim) * 0.20
        weight_total += 0.20
    if sscd_sim is not None:
        weighted_sum += max(0.0, sscd_sim) * 0.15
        weight_total += 0.15

    fused = (weighted_sum / weight_total) if weight_total > 0 else 0.0
    if wm_a and wm_b and wm_a == wm_b:
        fused = min(1.0, fused + 0.04)
    return False, (fused >= merge_threshold), round(fused, 4)


def cluster_shots_v14(
    shots: Sequence[dict[str, Any]],
    *,
    max_bridge_gap: int = 2,
    merge_threshold: float = 0.66,
) -> list[dict[str, Any]]:
    """跨镜头 6 维图聚类合并（允许跨 1-2 个镜头连边应对正反打切机位，输出时间有序逻辑分段）。"""
    n = len(shots)
    if n == 0:
        return []

    parent = list(range(n))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(x: int, y: int) -> None:
        rx, ry = find(x), find(y)
        if rx != ry:
            parent[max(rx, ry)] = min(rx, ry)

    blocked_pairs: set[tuple[int, int]] = set()
    for i in range(n):
        for j in range(i + 1, min(n, i + 1 + max_bridge_gap)):
            mnl, ml, _ = compute_shot_pair_relation(shots[i], shots[j], merge_threshold=merge_threshold)
            if mnl:
                blocked_pairs.add((i, j))
            elif ml:
                # 若两个簇之间存在任何相邻 Must-Not-Link 冲突则禁止跨接合并
                ri, rj = find(i), find(j)
                if ri != rj:
                    has_conflict = any(
                        (find(a) == ri and find(b) == rj) or (find(a) == rj and find(b) == ri)
                        for (a, b) in blocked_pairs
                    )
                    if not has_conflict:
                        union(i, j)

    # 按时间顺序将同一簇的连续或跨正反打镜头归并为逻辑分段
    segments: list[dict[str, Any]] = []
    for idx, sh in enumerate(shots):
        cid = find(idx)
        if segments and segments[-1]["cluster_id"] == cid:
            seg = segments[-1]
            seg["end_seconds"] = sh["end_seconds"]
            seg["shot_ids"].append(sh.get("shot_id", idx + 1))
            seg["frames"].extend(sh.get("frames") or [])
        else:
            segments.append({
                "segment_index": len(segments) + 1,
                "cluster_id": cid,
                "start_seconds": sh["start_seconds"],
                "end_seconds": sh["end_seconds"],
                "shot_ids": [sh.get("shot_id", idx + 1)],
                "frames": list(sh.get("frames") or []),
            })
    return segments


# ==============================================================================
# Step 3: 分段代表帧质量打分 Q(f) + FPS 多样性精选
# ==============================================================================
def score_frame_quality_v14(img_bgr: np.ndarray, *, face_score: float = 0.0) -> dict[str, float]:
    """Q(f) = 0.30*Sharpness + 0.25*FaceScore + 0.25*ContextEntropy + 0.20*Lighting。"""
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    sharpness = min(1.0, math.log1p(max(0.0, lap_var)) / math.log1p(400.0))

    hist = cv2.calcHist([gray], [0], None, [32], [0, 256]).ravel()
    probs = hist / max(1.0, float(hist.sum()))
    nz = probs[probs > 0]
    entropy = float(-(nz * np.log2(nz)).sum()) / 5.0  # 32 bins max entropy = 5.0
    entropy = min(1.0, max(0.0, entropy))

    mean_luma = float(np.mean(gray))
    # 亮度在 70~190 最佳，过黑(<25)或过曝(>235)惩罚
    if mean_luma < 25.0:
        lighting = mean_luma / 25.0 * 0.2
    elif mean_luma > 235.0:
        lighting = max(0.0, (255.0 - mean_luma) / 20.0 * 0.3)
    else:
        lighting = 1.0 - abs(mean_luma - 128.0) / 160.0

    f_norm = min(1.0, max(0.0, float(face_score)))
    q = 0.30 * sharpness + 0.25 * f_norm + 0.25 * entropy + 0.20 * lighting
    return {
        "quality_score": round(q, 4),
        "sharpness": round(sharpness, 4),
        "face_score": round(f_norm, 4),
        "context_entropy": round(entropy, 4),
        "lighting": round(lighting, 4),
    }


def select_diverse_frames_fps(
    candidates: Sequence[dict[str, Any]],
    *,
    k: int = 5,
    min_quality: float = 0.28,
) -> list[dict[str, Any]]:
    """过滤低质帧后，使用 Farthest Point Sampling (FPS) 选出视角最多样的 k 帧。"""
    filtered = [c for c in candidates if float(c.get("quality_score", 0.0)) >= min_quality]
    pool = filtered if len(filtered) >= min(k, len(candidates)) else list(candidates)
    if len(pool) <= k:
        return sorted(pool, key=lambda x: float(x.get("timestamp", 0.0)))

    # 首个种子选质量分最高的帧
    best_first = max(range(len(pool)), key=lambda i: float(pool[i].get("quality_score", 0.0)))
    selected_idx = [best_first]

    def _dist(a: dict[str, Any], b: dict[str, Any]) -> float:
        sim = _cosine_sim(a.get("embedding"), b.get("embedding"))
        if sim is not None:
            return max(0.0, 1.0 - sim)
        return abs(float(a.get("timestamp", 0.0)) - float(b.get("timestamp", 0.0)))

    while len(selected_idx) < k:
        best_next = None
        best_min_d = -1.0
        for idx in range(len(pool)):
            if idx in selected_idx:
                continue
            min_d = min(_dist(pool[idx], pool[s]) for s in selected_idx)
            if min_d > best_min_d:
                best_min_d = min_d
                best_next = idx
        if best_next is None:
            break
        selected_idx.append(best_next)

    chosen = [pool[i] for i in selected_idx]
    chosen.sort(key=lambda x: float(x.get("timestamp", 0.0)))
    return chosen


# ==============================================================================
# Step 4: 匹配后验回修（相邻同 scene_id 合并 + 段内跳变二次回切）
# ==============================================================================
def post_match_repair_segments(
    segments: Sequence[dict[str, Any]],
    *,
    high_conf_threshold: float = 0.80,
) -> list[dict[str, Any]]:
    """匹配后验回修：
    1. 单段内若 frame_matches 出现高置信度的不同 scene_id 跳变，则按跳变时间戳二次回切；
    2. 相邻两段若高置信度命中同一 scene_id，则自动合并。
    """
    # 1) 段内跳变二次回切
    split_list: list[dict[str, Any]] = []
    for seg in segments:
        f_matches = [
            fm for fm in (seg.get("frame_matches") or [])
            if fm.get("scene_id") and float(fm.get("confidence", 0.0)) >= high_conf_threshold
        ]
        f_matches.sort(key=lambda x: float(x.get("timestamp", 0.0)))
        unique_sids = []
        for fm in f_matches:
            if not unique_sids or unique_sids[-1] != fm["scene_id"]:
                unique_sids.append(fm["scene_id"])
        if len(unique_sids) >= 2:
            # 按首次发生 scene_id 跳变的位置切分
            runs: list[list[dict[str, Any]]] = []
            for fm in f_matches:
                if not runs or runs[-1][0]["scene_id"] != fm["scene_id"]:
                    runs.append([fm])
                else:
                    runs[-1].append(fm)
            seg_start = float(seg.get("start_seconds", 0.0))
            seg_end = float(seg.get("end_seconds", seg_start))
            for r_idx, run in enumerate(runs):
                sub_start = seg_start if r_idx == 0 else float(run[0].get("timestamp", seg_start))
                sub_end = seg_end if r_idx == len(runs) - 1 else float(runs[r_idx + 1][0].get("timestamp", seg_end))
                sub = dict(seg)
                sub["start_seconds"] = round(sub_start, 3)
                sub["end_seconds"] = round(max(sub_start, sub_end), 3)
                sub["matched_scene_id"] = run[0]["scene_id"]
                sub["match_confidence"] = max(float(x.get("confidence", 0.0)) for x in run)
                sub["repaired_action"] = "post_match_split"
                split_list.append(sub)
        else:
            split_list.append(dict(seg))

    # 2) 相邻同 scene_id 自动合并
    merged: list[dict[str, Any]] = []
    for seg in split_list:
        sid = seg.get("matched_scene_id") or (seg.get("match") or {}).get("scene_id")
        conf = float(seg.get("match_confidence") or (seg.get("match") or {}).get("v14_prob") or 0.0)
        if merged:
            prev = merged[-1]
            p_sid = prev.get("matched_scene_id") or (prev.get("match") or {}).get("scene_id")
            p_conf = float(prev.get("match_confidence") or (prev.get("match") or {}).get("v14_prob") or 0.0)
            if sid and p_sid and sid == p_sid and conf >= high_conf_threshold and p_conf >= high_conf_threshold:
                prev["end_seconds"] = max(float(prev.get("end_seconds", 0.0)), float(seg.get("end_seconds", 0.0)))
                prev["frames"] = list(dict.fromkeys((prev.get("frames") or []) + (seg.get("frames") or [])))
                prev["repaired_action"] = "post_match_merge"
                continue
        merged.append(seg)

    for idx, seg in enumerate(merged, 1):
        seg["segment_index"] = idx
    return merged
