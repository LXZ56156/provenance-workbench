#!/usr/bin/env python3
"""Deep learning local feature matcher powered by Kornia LoFTR (Transformer-based).

Replaces legacy CPU SIFT+RANSAC with SOTA neural feature matching.
End-to-end transformer attention matching without needing rigid corner detectors.
Robust against severe dynamic blur, aspect ratio changes, skin reflections,
and video compression artifacts.
"""
from __future__ import annotations

from pathlib import Path
import cv2
import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[2]

_LOFTR_MATCHER = None
_DEVICE = None


def get_loftr_matcher(device_str: str = "cuda"):
    """Lazy load LoFTR outdoor model on specified device."""
    global _LOFTR_MATCHER, _DEVICE
    if _LOFTR_MATCHER is None:
        if device_str == "cuda" and torch.cuda.is_available():
            _DEVICE = torch.device("cuda")
        else:
            _DEVICE = torch.device("cpu")
        try:
            from kornia.feature import LoFTR
            _LOFTR_MATCHER = LoFTR(pretrained="outdoor").to(_DEVICE).eval()
        except Exception:
            _LOFTR_MATCHER = None
    return _LOFTR_MATCHER, _DEVICE


def mask_watermark_regions(h: int, w: int) -> np.ndarray:
    """Create mask that suppresses all four corner watermark hotspots."""
    mask = np.ones((h, w), dtype=np.uint8) * 255
    # 屏蔽右下角台标高发区 (高 > 0.82, 宽 > 0.72)
    mask[int(h * 0.82):, int(w * 0.72):] = 0
    # 屏蔽左下角台标高发区 (高 > 0.82, 宽 < 0.28)
    mask[int(h * 0.82):, :int(w * 0.28)] = 0
    # 屏蔽右上角台标高发区 (高 < 0.18, 宽 > 0.75)
    mask[:int(h * 0.18), int(w * 0.75):] = 0
    # 屏蔽左上角台标高发区 (高 < 0.16, 宽 < 0.25)
    mask[:int(h * 0.16), :int(w * 0.25)] = 0
    return mask


def filter_watermark_keypoints(
    pts0: np.ndarray,
    pts1: np.ndarray,
    mask0: np.ndarray,
    mask1: np.ndarray,
) -> np.ndarray:
    """返回两端关键点均不在四角水印掩码区内的布尔掩码（RANSAC 前硬过滤）。"""
    if len(pts0) == 0:
        return np.zeros((0,), dtype=bool)
    h0, w0 = mask0.shape[:2]
    h1, w1 = mask1.shape[:2]
    x0 = np.clip(np.round(pts0[:, 0]).astype(int), 0, w0 - 1)
    y0 = np.clip(np.round(pts0[:, 1]).astype(int), 0, h0 - 1)
    x1 = np.clip(np.round(pts1[:, 0]).astype(int), 0, w1 - 1)
    y1 = np.clip(np.round(pts1[:, 1]).astype(int), 0, h1 - 1)
    return (mask0[y0, x0] > 0) & (mask1[y1, x1] > 0)


def compute_deep_matcher_inliers(
    img1_path: str | Path,
    img2_path: str | Path,
    min_confidence: float = 0.55,
    max_side: int = 640,
) -> tuple[int, float]:
    """Compute RANSAC inliers and average confidence using LoFTR.
    
    Returns:
        (inlier_count, confidence)
    """
    p1 = str(ROOT / img1_path if not Path(img1_path).is_absolute() else img1_path)
    p2 = str(ROOT / img2_path if not Path(img2_path).is_absolute() else img2_path)

    img1 = cv2.imread(p1, cv2.IMREAD_GRAYSCALE)
    img2 = cv2.imread(p2, cv2.IMREAD_GRAYSCALE)
    if img1 is None or img2 is None:
        return 0, 0.0

    matcher, device = get_loftr_matcher("cuda")
    if matcher is None:
        return 0, 0.0

    h1, w1 = img1.shape
    h2, w2 = img2.shape

    # 等比缩放至最长边 max_side，且尺寸需为 8 的倍数（LoFTR 特征图下采样要求）
    s1 = max_side / max(h1, w1)
    s2 = max_side / max(h2, w2)
    new_w1 = int(round(w1 * s1 / 8.0) * 8)
    new_h1 = int(round(h1 * s1 / 8.0) * 8)
    new_w2 = int(round(w2 * s2 / 8.0) * 8)
    new_h2 = int(round(h2 * s2 / 8.0) * 8)

    img1_res = cv2.resize(img1, (new_w1, new_h1))
    img2_res = cv2.resize(img2, (new_w2, new_h2))

    # 水印中性遮蔽 (用全图均值填充水印区域，杜绝同厂牌水印带来的虚假高内点)
    mask1 = mask_watermark_regions(new_h1, new_w1)
    mask2 = mask_watermark_regions(new_h2, new_w2)
    mean1 = int(np.mean(img1_res))
    mean2 = int(np.mean(img2_res))
    img1_res[mask1 == 0] = mean1
    img2_res[mask2 == 0] = mean2

    # 转为 PyTorch 张量: (B, 1, H, W), [0, 1]
    t1 = torch.from_numpy(img1_res).unsqueeze(0).unsqueeze(0).float().to(device) / 255.0
    t2 = torch.from_numpy(img2_res).unsqueeze(0).unsqueeze(0).float().to(device) / 255.0

    try:
        with torch.no_grad():
            out = matcher({"image0": t1, "image1": t2})
            kpts0 = out.get("keypoints0")  # [N, 2]
            kpts1 = out.get("keypoints1")  # [N, 2]
            conf = out.get("confidence")   # [N]

        if kpts0 is None or len(kpts0) < 4:
            return 0, 0.0

        conf_np = conf.cpu().numpy()
        kpts0_np = kpts0.cpu().numpy()
        kpts1_np = kpts1.cpu().numpy()

        # 置信度门限过滤
        valid = conf_np >= min_confidence
        if np.sum(valid) < 4:
            return 0, 0.0

        pts0 = kpts0_np[valid]
        pts1 = kpts1_np[valid]
        keep_wm = filter_watermark_keypoints(pts0, pts1, mask1, mask2)
        if np.sum(keep_wm) < 4:
            return 0, 0.0
        pts0 = pts0[keep_wm]
        pts1 = pts1[keep_wm]

        # RANSAC 单应矩阵验真 (阈值 3.5 像素)
        _, inlier_mask = cv2.findHomography(pts0, pts1, cv2.RANSAC, 3.5)
        inlier_count = int(np.sum(inlier_mask)) if inlier_mask is not None else 0
        mean_conf = float(np.mean(conf_np[valid][keep_wm])) if inlier_count > 0 else 0.0

        return inlier_count, mean_conf
    except Exception:
        return 0, 0.0


def unload_loftr_matcher() -> None:
    """释放 LoFTR 模型显存，供本地 VLM 独占 RTX 4060 显存。"""
    global _LOFTR_MATCHER, _DEVICE
    if _LOFTR_MATCHER is not None:
        _LOFTR_MATCHER = None
    _DEVICE = None
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass


# 兼容接口名
compute_lightglue_inliers = compute_deep_matcher_inliers
