"""前景/背景语义解耦、分离式几何内点与 106/5 点仿射对齐人脸对照模块。

核心能力：
1. 调用本地 `models/segformer-clothes/model.onnx` 与 `models/u2net/u2net.onnx`（CUDA 加速）
   将图像切分为：人物前景掩模 (`person_mask`)、纯服饰/发饰掩模 (`garment_mask`)、纯背景掩模 (`bg_mask`)；
2. 将 LoFTR / SIFT 几何对应内点精确拆分为 `fg_inliers`（人物/衣着/纹身同源铁证）与
   `bg_inliers`（片厂房间复用警示），彻底区分“同布景不同人”与“同一拍摄场次”；
3. 基于 5 点人脸关键点（仿射摆正 + 外扩 25% 保留发型/耳环/下颌）构建等尺度左右并排人脸对照图。
"""
from __future__ import annotations

import io
import threading
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageDraw
from skimage.transform import SimilarityTransform

try:
    from .memory_guard import bounded_dict_put
    from .onnx_runtime import create_ort_session
    from .visual_identity import face_records
except ImportError:
    from memory_guard import bounded_dict_put  # type: ignore
    from onnx_runtime import create_ort_session  # type: ignore
    from visual_identity import face_records  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
SEGFORMER_PATH = ROOT / "models/segformer-clothes/model.onnx"
U2NET_PATH = ROOT / "models/u2net/u2net.onnx"

# SegFormer clothes 18 类标签定义：
# 0=Background, 1=Hat, 2=Hair, 3=Sunglasses, 4=Upper-clothes, 5=Skirt, 6=Pants,
# 7=Dress, 8=Belt, 9=Left-shoe, 10=Right-shoe, 11=Face, 12=Left-leg, 13=Right-leg,
# 14=Left-arm, 15=Right-arm, 16=Bag, 17=Scarf
GARMENT_LABELS = (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 16, 17)

_SESSION_LOCK = threading.Lock()
_SEG_SESSION = None
_U2_SESSION = None
_BIREFNET_MODEL = None
_MASK_CACHE: dict[str, dict[str, Any]] = {}
_LOFTR_PAIR_CACHE: dict[tuple[str, str], dict[str, Any]] = {}
BIREFNET_DIR = ROOT / "models/birefnet"


def _get_birefnet_model():
    """可选 BiRefNet-V2 高精度发丝/光影前景抠图器（通过 V14_SEGMENTER_BACKEND=birefnet 启用，缺失时自动回退 U2Net）。"""
    global _BIREFNET_MODEL
    import os
    if os.environ.get("V14_SEGMENTER_BACKEND", "u2net").strip().lower() != "birefnet":
        return None
    if _BIREFNET_MODEL is not None:
        return _BIREFNET_MODEL if _BIREFNET_MODEL is not False else None
    with _SESSION_LOCK:
        if _BIREFNET_MODEL is not None:
            return _BIREFNET_MODEL if _BIREFNET_MODEL is not False else None
        try:
            import torch
            from transformers import AutoModelForImageSegmentation
            src = str(BIREFNET_DIR) if BIREFNET_DIR.exists() else "ZhengPeng7/BiRefNet"
            dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
            dtype = torch.float16 if dev.type == "cuda" else torch.float32
            mdl = AutoModelForImageSegmentation.from_pretrained(src, trust_remote_code=True, torch_dtype=dtype).eval().to(dev)
            _BIREFNET_MODEL = mdl
            return mdl
        except Exception:
            _BIREFNET_MODEL = False
            return None


def _resolve(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def _get_segformer_session():
    global _SEG_SESSION
    if _SEG_SESSION is None and SEGFORMER_PATH.exists():
        with _SESSION_LOCK:
            if _SEG_SESSION is None:
                _SEG_SESSION = create_ort_session(SEGFORMER_PATH)
    return _SEG_SESSION


def _get_u2net_session():
    global _U2_SESSION
    if _U2_SESSION is None and U2NET_PATH.exists():
        with _SESSION_LOCK:
            if _U2_SESSION is None:
                _U2_SESSION = create_ort_session(U2NET_PATH)
    return _U2_SESSION


def get_person_masks(img_path: str | Path) -> dict[str, Any] | None:
    """生成原图尺寸的人物前景掩模、纯服饰掩模与纯背景掩模（优先命中 SQLite 确定性指纹缓存）。"""
    import os

    p = _resolve(img_path)
    want_biref = os.environ.get("V14_SEGMENTER_BACKEND", "u2net").strip().lower() == "birefnet"
    cache_ver = "birefnet_segformer_v2" if want_biref else "segformer_u2net_v1"
    key = f"{cache_ver}:{p.resolve()}"
    if key in _MASK_CACHE:
        return _MASK_CACHE[key]

    try:
        from .v14_feature_cache import get_cached_masks, put_cached_masks
    except ImportError:
        try:
            from v14_feature_cache import get_cached_masks, put_cached_masks  # type: ignore
        except Exception:
            get_cached_masks = None  # type: ignore
            put_cached_masks = None  # type: ignore

    if get_cached_masks is not None:
        cached = get_cached_masks(p, version=cache_ver)
        if cached is not None:
            return bounded_dict_put(_MASK_CACHE, key, cached, max_entries=96)

    img_bgr = cv2.imread(str(p.resolve()))
    if img_bgr is None:
        return None
    h, w = img_bgr.shape[:2]
    img_rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)

    person_seg = np.zeros((h, w), dtype=bool)
    garment_mask = np.zeros((h, w), dtype=bool)

    seg_sess = _get_segformer_session()
    if seg_sess is not None:
        try:
            resized = cv2.resize(img_rgb, (512, 512), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
            normed = ((resized - mean) / std).transpose(2, 0, 1)[None, ...]
            inp_name = seg_sess.get_inputs()[0].name
            logits = seg_sess.run(None, {inp_name: normed})[0][0]  # [C, H', W']
            cls_map = np.argmax(logits, axis=0).astype(np.uint8)
            cls_full = cv2.resize(cls_map, (w, h), interpolation=cv2.INTER_NEAREST)
            person_seg = cls_full > 0
            garment_mask = np.isin(cls_full, GARMENT_LABELS)
        except Exception:
            pass

    fg_sal_mask = np.zeros((h, w), dtype=bool)
    used_biref = False
    if want_biref:
        biref_mdl = _get_birefnet_model()
        if biref_mdl is not None:
            try:
                import torch
                dev = next(biref_mdl.parameters()).device
                dtype = next(biref_mdl.parameters()).dtype
                # 512x512 平衡 RTX 4060 显存与发丝/光影边缘精度
                resized = cv2.resize(img_rgb, (512, 512), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
                normed = ((resized - mean) / std).transpose(2, 0, 1)[None, ...]
                inp = torch.from_numpy(normed).to(device=dev, dtype=dtype)
                with torch.inference_mode():
                    preds = biref_mdl(inp)
                    pred = preds[-1] if isinstance(preds, (list, tuple)) else preds
                    prob = torch.sigmoid(pred)[0, 0].float().cpu().numpy()
                prob_full = cv2.resize(prob.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
                fg_sal_mask = prob_full >= 0.50
                used_biref = True
            except Exception:
                used_biref = False

    u2_sess = None
    if not used_biref:
        u2_sess = _get_u2net_session()
        if u2_sess is not None:
            try:
                resized = cv2.resize(img_rgb, (320, 320), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
                normed = ((resized - mean) / std).transpose(2, 0, 1)[None, ...]
                inp_name = u2_sess.get_inputs()[0].name
                out = u2_sess.run(None, {inp_name: normed})[0][0, 0]
                out_min, out_max = float(out.min()), float(out.max())
                if out_max > out_min:
                    sal = (out - out_min) / (out_max - out_min)
                else:
                    sal = np.zeros_like(out)
                sal_full = cv2.resize(sal.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
                fg_sal_mask = sal_full >= 0.45
            except Exception:
                pass

    person_mask = person_seg | fg_sal_mask
    # 若两者都失败，返回 None
    if seg_sess is None and (not used_biref) and u2_sess is None:
        return None

    # 人物区域略微外扩 2% 以覆盖肢体边缘与纹身轮廓；背景掩模剥离人物安全边带
    k_size = max(5, (min(h, w) // 45) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
    person_dilated = cv2.dilate(person_mask.astype(np.uint8), kernel) > 0
    bg_mask = ~person_dilated

    res = {
        "shape": (h, w),
        "person_mask": person_dilated,
        "garment_mask": garment_mask,
        "bg_mask": bg_mask,
        "fg_ratio": round(float(person_dilated.mean()), 4),
        "garment_ratio": round(float(garment_mask.mean()), 4),
        "segmenter_backend": "birefnet" if used_biref else "u2net",
    }
    if put_cached_masks is not None:
        put_cached_masks(p, res, version=cache_ver)
    return bounded_dict_put(_MASK_CACHE, key, res, max_entries=96)


def decoupled_outfit_similarity(left_path: str | Path, right_path: str | Path) -> float | None:
    """仅基于 SegFormer 纯服饰/发饰区域掩模计算 HSV 直方图相似度（0~1，无服饰返回 None）。"""
    m1 = get_person_masks(left_path)
    m2 = get_person_masks(right_path)
    if m1 is None or m2 is None:
        return None
    if m1["garment_ratio"] < 0.015 or m2["garment_ratio"] < 0.015:
        return None

    def _hist(path: str | Path, mask: np.ndarray) -> np.ndarray | None:
        img = cv2.imread(str(_resolve(path)))
        if img is None:
            return None
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        m_u8 = mask.astype(np.uint8)
        hist = cv2.calcHist([hsv], [0, 1, 2], m_u8, [16, 6, 4], [0, 180, 0, 256, 0, 256]).flatten().astype(np.float32)
        total = float(hist.sum())
        if total <= 0:
            return None
        return hist / total

    h1 = _hist(left_path, m1["garment_mask"])
    h2 = _hist(right_path, m2["garment_mask"])
    if h1 is None or h2 is None:
        return None
    return round(float(cv2.compareHist(h1, h2, cv2.HISTCMP_INTERSECT)), 4)


def decoupled_geometry_match(
    img1_path: str | Path,
    img2_path: str | Path,
    *,
    min_confidence: float = 0.55,
    max_side: int = 640,
) -> dict[str, Any]:
    """LoFTR + RANSAC 前景/背景分离式几何匹配。

    返回 `total_inliers`、`fg_inliers`、`bg_inliers`、`fg_ratio` 与 `studio_set_trap_risk`。
    """
    p1 = str(_resolve(img1_path).resolve())
    p2 = str(_resolve(img2_path).resolve())
    ckey = (p1, p2, int(max_side))
    if ckey in _LOFTR_PAIR_CACHE:
        return _LOFTR_PAIR_CACHE[ckey]

    empty = {
        "total_inliers": 0,
        "fg_inliers": 0,
        "bg_inliers": 0,
        "fg_ratio": 0.0,
        "mean_conf": 0.0,
        "studio_set_trap_risk": False,
    }
    try:
        from .lightglue_matcher import filter_watermark_keypoints, get_loftr_matcher, mask_watermark_regions
    except ImportError:
        from lightglue_matcher import filter_watermark_keypoints, get_loftr_matcher, mask_watermark_regions  # type: ignore

    img1 = cv2.imread(p1, cv2.IMREAD_GRAYSCALE)
    img2 = cv2.imread(p2, cv2.IMREAD_GRAYSCALE)
    if img1 is None or img2 is None:
        return empty

    matcher, device = get_loftr_matcher("cuda")
    if matcher is None:
        return empty

    import torch

    h1, w1 = img1.shape
    h2, w2 = img2.shape
    s1 = max_side / max(h1, w1)
    s2 = max_side / max(h2, w2)
    nw1, nh1 = max(8, int(round(w1 * s1 / 8.0) * 8)), max(8, int(round(h1 * s1 / 8.0) * 8))
    nw2, nh2 = max(8, int(round(w2 * s2 / 8.0) * 8)), max(8, int(round(h2 * s2 / 8.0) * 8))

    r1 = cv2.resize(img1, (nw1, nh1))
    r2 = cv2.resize(img2, (nw2, nh2))
    wm1 = mask_watermark_regions(nh1, nw1)
    wm2 = mask_watermark_regions(nh2, nw2)
    r1[wm1 == 0] = int(np.mean(r1))
    r2[wm2 == 0] = int(np.mean(r2))

    t1 = torch.from_numpy(r1).unsqueeze(0).unsqueeze(0).float().to(device) / 255.0
    t2 = torch.from_numpy(r2).unsqueeze(0).unsqueeze(0).float().to(device) / 255.0

    try:
        with torch.no_grad():
            out = matcher({"image0": t1, "image1": t2})
        k0 = out.get("keypoints0")
        k1 = out.get("keypoints1")
        conf = out.get("confidence")
        if k0 is None or len(k0) < 4:
            return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, dict(empty), max_entries=128)
        conf_np = conf.cpu().numpy()
        valid = conf_np >= min_confidence
        if np.sum(valid) < 4:
            return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, dict(empty), max_entries=128)
        pts0 = k0.cpu().numpy()[valid]
        pts1 = k1.cpu().numpy()[valid]
        keep_wm = filter_watermark_keypoints(pts0, pts1, wm1, wm2)
        if np.sum(keep_wm) < 4:
            return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, dict(empty), max_entries=128)
        pts0 = pts0[keep_wm]
        pts1 = pts1[keep_wm]
        conf_kept = conf_np[valid][keep_wm]
        _, inlier_mask = cv2.findHomography(pts0, pts1, cv2.RANSAC, 3.5)
        if inlier_mask is None:
            return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, dict(empty), max_entries=128)
        inl_bool = inlier_mask.ravel().astype(bool)
        total_inl = int(np.sum(inl_bool))
        if total_inl == 0:
            return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, dict(empty), max_entries=128)

        in_pts0 = pts0[inl_bool]
        in_pts1 = pts1[inl_bool]
        mean_conf = float(np.mean(conf_kept[inl_bool]))

        # 映射回原图坐标，判定每个内点属于前景人物还是背景墙面
        m1 = get_person_masks(p1)
        m2 = get_person_masks(p2)
        fg_inl = 0
        bg_inl = 0
        sx1, sy1 = w1 / float(nw1), h1 / float(nh1)
        sx2, sy2 = w2 / float(nw2), h2 / float(nh2)
        for (x0, y0), (x1p, y1p) in zip(in_pts0, in_pts1):
            ox0 = min(w1 - 1, max(0, int(round(x0 * sx1))))
            oy0 = min(h1 - 1, max(0, int(round(y0 * sy1))))
            ox1 = min(w2 - 1, max(0, int(round(x1p * sx2))))
            oy1 = min(h2 - 1, max(0, int(round(y1p * sy2))))
            fg0 = bool(m1["person_mask"][oy0, ox0]) if m1 is not None else False
            fg1 = bool(m2["person_mask"][oy1, ox1]) if m2 is not None else False
            if fg0 and fg1:
                fg_inl += 1
            elif (not fg0) and (not fg1):
                bg_inl += 1

        fg_ratio = round(fg_inl / max(1, total_inl), 4)
        trap_risk = bool(bg_inl >= 12 and fg_inl <= 3)
        res = {
            "total_inliers": total_inl,
            "fg_inliers": fg_inl,
            "bg_inliers": bg_inl,
            "fg_ratio": fg_ratio,
            "mean_conf": round(mean_conf, 4),
            "studio_set_trap_risk": trap_risk,
        }
    except Exception:
        res = empty

    return bounded_dict_put(_LOFTR_PAIR_CACHE, ckey, res, max_entries=128)


# ArcFace 112x112 标准五官坐标基准（外扩 35% 映射到 240x240 以保留发型、眉毛、耳饰与下颌轮廓）
_ARCFACE_DST = np.array([
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
], dtype=np.float32)


def align_face_crop(img_bgr: np.ndarray, kps: np.ndarray | None, bbox: tuple[float, float, float, float], size: int = 240) -> Image.Image:
    """基于 5 点关键点仿射摆正并外扩留白，返回 RGB PIL 图像。"""
    if kps is not None and np.asarray(kps).shape == (5, 2):
        # 将 112x112 核心五官框缩放到居中、四周留白约 35% 的画布坐标
        scale = (size / 112.0) * 0.68
        shift_x = size * 0.5 - 56.0 * scale
        shift_y = size * 0.54 - 56.0 * scale  # 稍微下移，为额头与发型多留空间
        dst = _ARCFACE_DST * scale + np.array([shift_x, shift_y], dtype=np.float32)
        tform = SimilarityTransform.from_estimate(np.asarray(kps, dtype=np.float32), dst)
        M = tform.params[0:2, :]
        warped = cv2.warpAffine(img_bgr, M, (size, size), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        return Image.fromarray(cv2.cvtColor(warped, cv2.COLOR_BGR2RGB))

    # 无关键点时退化为外扩 45% BBox 裁剪
    h, w = img_bgr.shape[:2]
    x1, y1, x2, y2 = bbox
    bw, bh = x2 - x1, y2 - y1
    cx1 = max(0, int(round(x1 - bw * 0.45)))
    cy1 = max(0, int(round(y1 - bh * 0.50)))
    cx2 = min(w, int(round(x2 + bw * 0.45)))
    cy2 = min(h, int(round(y2 + bh * 0.40)))
    crop = img_bgr[cy1:cy2, cx1:cx2]
    pil = Image.fromarray(cv2.cvtColor(crop, cv2.COLOR_BGR2RGB))
    pil.thumbnail((size, size), Image.Resampling.LANCZOS)
    return pil


def build_aligned_face_pair_image(
    target_frames: list[str | Path],
    candidate_previews: list[str | Path],
    *,
    face_size: int = 240,
) -> tuple[bytes | None, dict[str, Any]]:
    """找出目标与候选最匹配（或最清晰）的左右女演员正脸，生成仿射摆正并排对照 JPEG。"""
    t_recs: list[tuple[Path, dict[str, Any]]] = []
    for raw in target_frames:
        p = _resolve(raw)
        if not p.exists():
            continue
        for rec in face_records(p, prefer_female=True):
            if rec.get("embedding") is not None:
                t_recs.append((p, rec))

    c_recs: list[tuple[Path, dict[str, Any]]] = []
    for raw in candidate_previews:
        p = _resolve(raw)
        if not p.exists():
            continue
        for rec in face_records(p, prefer_female=True):
            if rec.get("embedding") is not None:
                c_recs.append((p, rec))

    if not t_recs and not c_recs:
        return None, {"has_target_face": False, "has_cand_face": False, "best_face_cos": None}

    best_cos: float | None = None
    best_t: tuple[Path, dict[str, Any]] | None = None
    best_c: tuple[Path, dict[str, Any]] | None = None

    if t_recs and c_recs:
        best_score = -9.0
        for tp, tr in t_recs:
            for cp, cr in c_recs:
                cos = float(np.dot(tr["embedding"], cr["embedding"]))
                if cos > best_score:
                    best_score = cos
                    best_t = (tp, tr)
                    best_c = (cp, cr)
        best_cos = round(best_score, 4)
    else:
        if t_recs:
            best_t = max(t_recs, key=lambda x: x[1]["det_score"] * min(0.2, x[1]["area"] / 1e6 + 0.01))
        if c_recs:
            best_c = max(c_recs, key=lambda x: x[1]["det_score"] * min(0.2, x[1]["area"] / 1e6 + 0.01))

    if best_t is None or best_c is None:
        return None, {
            "has_target_face": best_t is not None,
            "has_cand_face": best_c is not None,
            "best_face_cos": None,
        }

    img_t = cv2.imread(str(best_t[0].resolve()))
    img_c = cv2.imread(str(best_c[0].resolve()))
    if img_t is None or img_c is None:
        return None, {"has_target_face": False, "has_cand_face": False, "best_face_cos": None}

    crop_t = align_face_crop(img_t, best_t[1].get("kps"), best_t[1]["bbox"], size=face_size)
    crop_c = align_face_crop(img_c, best_c[1].get("kps"), best_c[1]["bbox"], size=face_size)

    pad = 12
    bar_h = 28
    canvas = Image.new("RGB", (face_size * 2 + pad * 3, face_size + bar_h + pad), (18, 18, 18))
    draw = ImageDraw.Draw(canvas)
    canvas.paste(crop_t, (pad, bar_h))
    canvas.paste(crop_c, (face_size + pad * 2, bar_h))
    draw.text((pad, 6), f"Target Face ({best_t[0].name[:18]})", fill=(255, 220, 90))
    cos_txt = f"cos={best_cos:.3f}" if best_cos is not None else "N/A"
    draw.text((face_size + pad * 2, 6), f"Cand Face ({cos_txt})", fill=(130, 235, 255))

    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=92)
    return buf.getvalue(), {
        "has_target_face": True,
        "has_cand_face": True,
        "best_face_cos": best_cos,
        "target_frame": str(best_t[0]),
        "cand_preview": str(best_c[0]),
        "target_bbox": best_t[1]["bbox"],
        "cand_bbox": best_c[1]["bbox"],
    }


def unload_segmenters() -> None:
    """释放 SegFormer、U2Net ONNX 与可选 BiRefNet CUDA 会话显存及掩模缓存。"""
    global _SEG_SESSION, _U2_SESSION, _BIREFNET_MODEL
    import gc
    with _SESSION_LOCK:
        _SEG_SESSION = None
        _U2_SESSION = None
        _BIREFNET_MODEL = None
    _MASK_CACHE.clear()
    _LOFTR_PAIR_CACHE.clear()
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass
