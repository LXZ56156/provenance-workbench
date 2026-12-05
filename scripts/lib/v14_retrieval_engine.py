#!/usr/bin/env python3
"""V14 Phase 2 跨时刻同场次重识别（Cross-Moment Scene ReID）检索引擎。

核心能力（严格控制峰值 VRAM < 4.0 GB，按阶段串行加载与卸载）：
1. 演员/搭档共现查库（query_cast_cooccurrence）：反查 catalog.sqlite 的 all_actors_json 与
   scene_performers，打通双人/多人共现及 EvilAngel 无图场次；
2. 影棚背景 IDF 降权（compute_studio_bg_idf / load_studio_bg_idf）：按厂牌统计纯背景近邻密度，
   同厂牌 >= 15 场余弦 > 0.82 标记 shared_studio_set 并将权重衰减 80%；
3. 多路 FAISS 向量召回 + 加权 RRF 融合（DINOv3/DINOv2 纯背景 + SigLIP2 服饰 + SigLIP2 图文 + SSCD 拷贝）；
4. 跨视角几何精验证：
   - ALIKED (1024 kpts, FP16) + LightGlue + USAC_MAGSAC（RANSAC 前硬剔除四角水印点 + 前/背景内点拆分）；
   - TinyRoMa (560x560) 稠密流场跨大视角验证（Top-8 精排）。
"""
from __future__ import annotations

import gc
import json
import math
import sqlite3
from collections import defaultdict
from pathlib import Path
from typing import Any, Sequence

import cv2
import numpy as np
from PIL import Image

try:
    from .lightglue_matcher import filter_watermark_keypoints, mask_watermark_regions
    from .scene_decoupler import get_person_masks
except ImportError:
    from lightglue_matcher import filter_watermark_keypoints, mask_watermark_regions  # type: ignore
    from scene_decoupler import get_person_masks  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
V14_INDEX_DIR = ROOT / "data" / "visual" / "v14"
CATALOG_DB_PATH = ROOT / "data" / "catalog.sqlite"

# 延迟加载的 GPU 模型单实例（用完通过 unload_v14_models() 彻底释放）
_ALIKED_EXTRACTOR = None
_LIGHTGLUE_MATCHER = None
_ROMA_MODEL = None
_SIGLIP2_MODEL = None
_SIGLIP2_PROCESSOR = None
_DINO_MODEL = None
_DINO_TRANSFORM = None
_DINO_BACKBONE_NAME = ""


def _resolve(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def _l2_normalize(vec: np.ndarray) -> np.ndarray:
    arr = np.asarray(vec, dtype=np.float32)
    if arr.ndim == 1:
        norm = float(np.linalg.norm(arr))
        return arr / norm if norm > 1e-8 else arr
    norms = np.linalg.norm(arr, axis=-1, keepdims=True)
    return np.divide(arr, np.maximum(norms, 1e-8))


# ==============================================================================
# 1. 前/背景语义解耦图像构造（复用本地 SegFormer + U2Net）
# ==============================================================================
def make_decoupled_pil_images(img_path: str | Path) -> tuple[Image.Image, Image.Image, Image.Image] | None:
    """返回 (原图 RGB, 纯背景 RGB[人物区域均值填充], 纯服饰前景 RGB[背景中性灰])。"""
    p = _resolve(img_path)
    bgr = cv2.imread(str(p))
    if bgr is None:
        return None
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    full_pil = Image.fromarray(rgb)

    masks = get_person_masks(p)
    if masks is None:
        return full_pil, full_pil, full_pil

    person_mask = masks["person_mask"]
    garment_mask = masks["garment_mask"]
    bg_mask = masks["bg_mask"]

    # 纯背景图：把人物区域填为背景像素均值，屏蔽人物干扰
    bg_rgb = rgb.copy()
    if np.any(bg_mask):
        bg_mean = np.mean(rgb[bg_mask], axis=0).astype(np.uint8)
    else:
        bg_mean = np.array([128, 128, 128], dtype=np.uint8)
    bg_rgb[person_mask] = bg_mean

    # 纯服饰/人物前景图：背景置中性灰，优先聚焦 garment_mask（若服饰面积过小则退化为 person_mask）
    fg_rgb = np.full_like(rgb, 128)
    active_fg = garment_mask if float(masks.get("garment_ratio", 0.0)) >= 0.02 else person_mask
    fg_rgb[active_fg] = rgb[active_fg]

    return full_pil, Image.fromarray(bg_rgb), Image.fromarray(fg_rgb)


# ==============================================================================
# 2. 演员/搭档共现查库（打通 catalog.sqlite 与 17,683 场无图 EvilAngel）
# ==============================================================================
def _normalize_actor_name(name: str) -> str:
    return " ".join(str(name or "").strip().lower().split())


def query_cast_cooccurrence(
    actor_names: Sequence[str],
    *,
    studio_filter: Sequence[str] | None = None,
    db_path: Path | None = None,
    conn: sqlite3.Connection | None = None,
    limit: int = 40,
) -> list[dict[str, Any]]:
    """根据检出的演员/搭档集合反查 catalog.sqlite 共现场次（含 0 预览图场次）。

    返回按 (命中演员数 desc, 是否含多演员共现 desc, 厂牌匹配 desc) 排序的候选列表。
    """
    cleaned = []
    seen = set()
    for a in actor_names:
        norm = _normalize_actor_name(a)
        if norm and norm not in seen:
            seen.add(norm)
            cleaned.append(norm)
    if not cleaned:
        return []

    studio_set = {s.strip().lower() for s in (studio_filter or []) if s and s.strip()}
    owns_conn = conn is None
    if owns_conn:
        db = db_path or CATALOG_DB_PATH
        if not db.exists():
            return []
        active_conn = sqlite3.connect(str(db))
        prev_row_factory = None
    else:
        active_conn = conn
        prev_row_factory = active_conn.row_factory
    active_conn.row_factory = sqlite3.Row
    try:
        conn = active_conn
        # 1) 通过 performers + performer_aliases 解析标准 performer_id 与别名集合
        placeholders = ",".join("?" for _ in cleaned)
        perf_rows = conn.execute(
            f"""
            SELECT DISTINCT p.id, LOWER(p.name) AS pname
            FROM performers p
            LEFT JOIN performer_aliases pa ON pa.performer_id = p.id
            WHERE LOWER(p.name) IN ({placeholders}) OR LOWER(pa.alias) IN ({placeholders})
            """,
            cleaned + cleaned,
        ).fetchall()
        perf_ids = [r["id"] for r in perf_rows]

        scene_hits: dict[str, set[str]] = defaultdict(set)
        scene_meta: dict[str, dict[str, Any]] = {}

        if perf_ids:
            p_ph = ",".join("?" for _ in perf_ids)
            rows = conn.execute(
                f"""
                SELECT s.id, s.studio_id, s.title, s.url, s.date, s.all_actors_json,
                       s.description, LOWER(p.name) AS matched_actor
                FROM scene_performers sp
                JOIN scenes s ON s.id = sp.scene_id
                JOIN performers p ON p.id = sp.performer_id
                WHERE sp.performer_id IN ({p_ph})
                """,
                perf_ids,
            ).fetchall()
            for r in rows:
                sid = str(r["id"])
                scene_hits[sid].add(str(r["matched_actor"]))
                if sid not in scene_meta:
                    scene_meta[sid] = dict(r)

        # 2) 补充扫描 all_actors_json（防止部分对手戏男优未入 scene_performers）
        for actor_norm in cleaned:
            like_pat = f"%{actor_norm}%"
            rows = conn.execute(
                """
                SELECT id, studio_id, title, url, date, all_actors_json, description
                FROM scenes
                WHERE LOWER(COALESCE(all_actors_json, '')) LIKE ?
                LIMIT 300
                """,
                (like_pat,),
            ).fetchall()
            for r in rows:
                sid = str(r["id"])
                scene_hits[sid].add(actor_norm)
                if sid not in scene_meta:
                    scene_meta[sid] = dict(r)

        if not scene_hits:
            return []

        # 批量查询本地有效预览图数量与路径
        cand_sids = list(scene_hits.keys())
        previews_by_scene: dict[str, list[str]] = defaultdict(list)
        chunk_sz = 400
        for i in range(0, len(cand_sids), chunk_sz):
            sub = cand_sids[i : i + chunk_sz]
            ph = ",".join("?" for _ in sub)
            for pr in conn.execute(
                f"SELECT scene_id, path FROM previews WHERE scene_id IN ({ph}) AND status='ok' AND path IS NOT NULL",
                sub,
            ).fetchall():
                previews_by_scene[str(pr["scene_id"])].append(str(pr["path"]))

        results: list[dict[str, Any]] = []
        for sid, matched_set in scene_hits.items():
            meta = scene_meta[sid]
            studio = str(meta.get("studio_id") or "").lower()
            studio_ok = (not studio_set) or (studio in studio_set)
            n_hits = len(matched_set)
            co_occ = n_hits >= 2
            score = n_hits * 2.0 + (1.5 if co_occ else 0.0) + (0.8 if studio_ok else -0.5)
            results.append({
                "scene_id": sid,
                "studio": studio,
                "title": meta.get("title") or sid,
                "url": meta.get("url") or "",
                "date": meta.get("date") or "",
                "previews": previews_by_scene.get(sid, [])[:8],
                "has_local_previews": len(previews_by_scene.get(sid, [])) > 0,
                "cast_matched_actors": sorted(matched_set),
                "cast_match_count": n_hits,
                "cast_cooccurrence": co_occ,
                "cast_score": round(score, 4),
                "cast_kind": "v14_cast_cooccurrence",
                "reason": f"v14_cast_cooccurrence:{','.join(sorted(matched_set))}",
            })

        results.sort(
            key=lambda r: (r["cast_match_count"], r["cast_cooccurrence"], r["cast_score"], r["has_local_previews"]),
            reverse=True,
        )
        return results[:limit]
    finally:
        if owns_conn:
            active_conn.close()
        else:
            active_conn.row_factory = prev_row_factory


# ==============================================================================
# 3. 影棚陷阱 IDF 统计（同厂牌 >= 15 场纯背景余弦 > 0.82 → 衰减 80%）
# ==============================================================================
def compute_studio_bg_idf(
    embeddings: np.ndarray,
    scene_ids: Sequence[str],
    studios: Sequence[str],
    *,
    sim_threshold: float = 0.82,
    trap_min_scenes: int = 15,
) -> dict[str, dict[str, Any]]:
    """按厂牌统计每场纯背景近邻场次数，生成 studio_bg_idf 映射表。"""
    import faiss

    if len(embeddings) == 0:
        return {}
    emb = _l2_normalize(np.asarray(embeddings, dtype=np.float32))
    by_studio: dict[str, list[int]] = defaultdict(list)
    for idx, st in enumerate(studios):
        by_studio[str(st or "").lower()].append(idx)

    scene_df: dict[str, int] = {}
    scene_studio: dict[str, str] = {}
    for st, idxs in by_studio.items():
        if not idxs:
            continue
        sub_emb = np.ascontiguousarray(emb[idxs], dtype=np.float32)
        dim = sub_emb.shape[1]
        index = faiss.IndexFlatIP(dim)
        index.add(sub_emb)
        k = min(len(idxs), 120)
        sims, nbrs = index.search(sub_emb, k)
        for local_i, global_i in enumerate(idxs):
            sid = str(scene_ids[global_i])
            scene_studio[sid] = st
            nbr_scenes: set[str] = set()
            for s_val, n_local in zip(sims[local_i], nbrs[local_i]):
                if n_local < 0 or float(s_val) < sim_threshold:
                    continue
                n_sid = str(scene_ids[idxs[int(n_local)]])
                if n_sid != sid:
                    nbr_scenes.add(n_sid)
            prev = scene_df.get(sid, -1)
            if len(nbr_scenes) > prev:
                scene_df[sid] = len(nbr_scenes)

    idf_map: dict[str, dict[str, Any]] = {}
    for sid, df in scene_df.items():
        is_trap = df >= trap_min_scenes
        weight = 0.20 if is_trap else round(1.0 / (1.0 + 0.08 * max(0, df - 3)), 4)
        idf_map[sid] = {
            "studio": scene_studio.get(sid, ""),
            "studio_bg_df": int(df),
            "shared_studio_set": bool(is_trap),
            "idf_weight": float(weight),
        }
    return idf_map


_STUDIO_BG_IDF_CACHE: dict[str, tuple[float, dict[str, dict[str, Any]]]] = {}


def load_studio_bg_idf(index_dir: Path | None = None) -> dict[str, dict[str, Any]]:
    p = (index_dir or V14_INDEX_DIR) / "studio_bg_idf.json"
    if not p.exists():
        return {}
    try:
        key = str(p.resolve())
        mtime = p.stat().st_mtime
        cached = _STUDIO_BG_IDF_CACHE.get(key)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        data = json.loads(p.read_text(encoding="utf-8"))
        result = data.get("scenes", data) if isinstance(data, dict) else {}
        _STUDIO_BG_IDF_CACHE[key] = (mtime, result)
        return result
    except Exception:
        return {}


# ==============================================================================
# 4. 视觉特征提取器（DINOv3/DINOv2 纯背景 + SigLIP2 图像/文本）
# ==============================================================================
def get_dino_extractor(device: str = "cuda"):
    """优先加载 DINOv3-L，受限时优雅回退至免鉴权 DINOv2-Large / 本地 dinov2-base。"""
    global _DINO_MODEL, _DINO_TRANSFORM, _DINO_BACKBONE_NAME
    import torch

    dev = torch.device("cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu")
    if _DINO_MODEL is not None:
        cur_dev = next(_DINO_MODEL.parameters()).device
        if cur_dev.type != dev.type:
            if dev.type == "cuda":
                dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float32
                _DINO_MODEL = _DINO_MODEL.to(dev, dtype=dtype)
            else:
                _DINO_MODEL = _DINO_MODEL.to(dev)
        return _DINO_MODEL, _DINO_TRANSFORM, _DINO_BACKBONE_NAME

    import timm
    candidates = [
        "vit_large_patch16_dinov3.lvd1689m",
        "vit_large_patch14_reg4_dinov2.lvd142m",
        "vit_base_patch14_reg4_dinov2.lvd142m",
    ]
    for name in candidates:
        try:
            model = timm.create_model(name, pretrained=True, num_classes=0).eval().to(dev)
            if dev.type == "cuda":
                # DINOv3-ViT-L/16 在 FP16 下易溢出 NaN；Ada Lovelace (RTX 4060) 原生支持 BF16，动态范围同 FP32
                dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float32
                model = model.to(dtype=dtype)
            cfg = timm.data.resolve_model_data_config(model)
            transform = timm.data.create_transform(**cfg, is_training=False)
            _DINO_MODEL = model
            _DINO_TRANSFORM = transform
            _DINO_BACKBONE_NAME = name
            return _DINO_MODEL, _DINO_TRANSFORM, _DINO_BACKBONE_NAME
        except Exception:
            continue
    raise RuntimeError("No DINO backbone could be loaded via timm")


def extract_dino_embeddings_batch(pil_images: Sequence[Image.Image], *, batch_size: int = 16) -> np.ndarray:
    import torch

    if not pil_images:
        return np.zeros((0, 1), dtype=np.float32)
    model, transform, _ = get_dino_extractor("cuda")
    p0 = next(model.parameters())
    dev = p0.device
    dtype = p0.dtype
    outs: list[np.ndarray] = []
    with torch.no_grad():
        for i in range(0, len(pil_images), batch_size):
            batch = torch.stack([transform(im.convert("RGB")) for im in pil_images[i : i + batch_size]]).to(dev, dtype=dtype)
            feats = model(batch).float().cpu().numpy()
            if not np.all(np.isfinite(feats)):
                feats = np.nan_to_num(feats, nan=0.0, posinf=0.0, neginf=0.0)
            outs.append(_l2_normalize(feats))
    return np.vstack(outs)


def get_siglip2_extractor(device: str = "cuda", model_id: str = "google/siglip2-so400m-patch14-384"):
    global _SIGLIP2_MODEL, _SIGLIP2_PROCESSOR
    import torch

    dev = torch.device("cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu")
    dtype = torch.float16 if dev.type == "cuda" else torch.float32
    if _SIGLIP2_MODEL is not None:
        cur_dev = next(_SIGLIP2_MODEL.parameters()).device
        if cur_dev.type != dev.type:
            _SIGLIP2_MODEL = _SIGLIP2_MODEL.to(dev, dtype=dtype if dev.type == "cuda" else torch.float32)
        return _SIGLIP2_MODEL, _SIGLIP2_PROCESSOR

    from transformers import AutoModel, AutoProcessor

    _SIGLIP2_PROCESSOR = AutoProcessor.from_pretrained(model_id)
    _SIGLIP2_MODEL = AutoModel.from_pretrained(model_id, torch_dtype=dtype).eval().to(dev)
    return _SIGLIP2_MODEL, _SIGLIP2_PROCESSOR


def extract_siglip2_image_embeddings(pil_images: Sequence[Image.Image], *, batch_size: int = 12) -> np.ndarray:
    import torch

    if not pil_images:
        return np.zeros((0, 1), dtype=np.float32)
    model, processor = get_siglip2_extractor("cuda")
    dev = next(model.parameters()).device
    dtype = next(model.parameters()).dtype
    outs: list[np.ndarray] = []
    with torch.no_grad():
        for i in range(0, len(pil_images), batch_size):
            chunk = [im.convert("RGB") for im in pil_images[i : i + batch_size]]
            inputs = processor(images=chunk, return_tensors="pt")
            inputs = {k: v.to(dev, dtype=dtype if v.is_floating_point() else v.dtype) for k, v in inputs.items()}
            feats = model.get_image_features(**inputs)
            if not isinstance(feats, torch.Tensor):
                feats = getattr(feats, "pooler_output", feats[0])
            outs.append(_l2_normalize(feats.float().cpu().numpy()))
    return np.vstack(outs)


def extract_siglip2_text_embeddings(texts: Sequence[str], *, batch_size: int = 32) -> np.ndarray:
    import torch

    if not texts:
        return np.zeros((0, 1), dtype=np.float32)
    model, processor = get_siglip2_extractor("cuda")
    dev = next(model.parameters()).device
    outs: list[np.ndarray] = []
    with torch.no_grad():
        for i in range(0, len(texts), batch_size):
            chunk = [str(t or "")[:512] for t in texts[i : i + batch_size]]
            inputs = processor(text=chunk, padding="max_length", max_length=64, truncation=True, return_tensors="pt")
            inputs = {k: v.to(dev) for k, v in inputs.items()}
            feats = model.get_text_features(**inputs)
            if not isinstance(feats, torch.Tensor):
                feats = getattr(feats, "pooler_output", feats[0])
            outs.append(_l2_normalize(feats.float().cpu().numpy()))
    return np.vstack(outs)


# ==============================================================================
# 5. ALIKED + LightGlue (FP16) + USAC_MAGSAC & TinyRoMa 跨视角精验证
# ==============================================================================
def get_aliked_lightglue(device: str = "cuda", max_keypoints: int = 1024):
    global _ALIKED_EXTRACTOR, _LIGHTGLUE_MATCHER
    if _ALIKED_EXTRACTOR is not None and _LIGHTGLUE_MATCHER is not None:
        return _ALIKED_EXTRACTOR, _LIGHTGLUE_MATCHER

    import torch
    from lightglue import ALIKED, LightGlue

    dev = torch.device("cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu")
    _ALIKED_EXTRACTOR = ALIKED(max_num_keypoints=max_keypoints).eval().to(dev)
    _LIGHTGLUE_MATCHER = LightGlue(features="aliked").eval().to(dev)
    return _ALIKED_EXTRACTOR, _LIGHTGLUE_MATCHER


def extract_aliked_features(img_path: str | Path, *, max_side: int = 640, max_keypoints: int = 1024) -> dict[str, Any] | None:
    """提取单图 ALIKED 稀疏关键点与描述子（FP16），并预剔除四角水印区关键点。"""
    import torch

    p = _resolve(img_path)
    bgr = cv2.imread(str(p))
    if bgr is None:
        return None
    h, w = bgr.shape[:2]
    scale = min(1.0, float(max_side) / max(h, w))
    nw, nh = max(32, int(round(w * scale))), max(32, int(round(h * scale)))
    rgb = cv2.cvtColor(cv2.resize(bgr, (nw, nh)), cv2.COLOR_BGR2RGB)
    wm = mask_watermark_regions(nh, nw)
    rgb[wm == 0] = int(np.mean(rgb))

    extractor, _ = get_aliked_lightglue("cuda", max_keypoints=max_keypoints)
    dev = next(extractor.parameters()).device
    tensor = torch.from_numpy(rgb).permute(2, 0, 1).unsqueeze(0).float().to(dev) / 255.0
    with torch.no_grad(), torch.amp.autocast("cuda", dtype=torch.float16, enabled=(dev.type == "cuda")):
        feats = extractor.extract(tensor)

    kpts = feats["keypoints"][0].float().cpu().numpy()       # [N, 2]
    desc = feats["descriptors"][0].float().cpu().numpy()     # [N, D]
    scores = feats["keypoint_scores"][0].float().cpu().numpy()
    # 剔除四角水印区关键点
    if len(kpts) > 0:
        xs = np.clip(np.round(kpts[:, 0]).astype(int), 0, nw - 1)
        ys = np.clip(np.round(kpts[:, 1]).astype(int), 0, nh - 1)
        keep = wm[ys, xs] > 0
        kpts = kpts[keep]
        desc = desc[keep]
        scores = scores[keep]

    return {
        "keypoints": kpts.astype(np.float16),
        "descriptors": desc.astype(np.float16),
        "scores": scores.astype(np.float16),
        "image_size": (nw, nh),
        "orig_size": (w, h),
    }


def verify_pair_aliked_lightglue(
    img1_path: str | Path,
    img2_path: str | Path,
    *,
    cached_feat2: dict[str, Any] | None = None,
    bg_idf_weight: float = 1.0,
    max_side: int = 640,
) -> dict[str, Any]:
    """ALIKED + LightGlue + USAC_MAGSAC 跨视角稀疏精验证（带前/背景内点拆分与影棚 IDF 降权）。"""
    import torch

    empty = {
        "total_inliers": 0,
        "fg_inliers": 0,
        "bg_inliers": 0,
        "effective_inliers": 0.0,
        "fg_ratio": 0.0,
        "studio_set_trap_risk": False,
        "method": "aliked_lightglue_magsac",
    }
    f1 = extract_aliked_features(img1_path, max_side=max_side)
    f2 = cached_feat2 or load_aliked_from_lmdb(img2_path) or extract_aliked_features(img2_path, max_side=max_side)
    if not f1 or not f2 or len(f1["keypoints"]) < 4 or len(f2["keypoints"]) < 4:
        return empty

    _, matcher = get_aliked_lightglue("cuda")
    dev = next(matcher.parameters()).device

    def _to_lg(f: dict[str, Any]) -> dict[str, Any]:
        return {
            "keypoints": torch.from_numpy(f["keypoints"].astype(np.float32)).unsqueeze(0).to(dev),
            "descriptors": torch.from_numpy(f["descriptors"].astype(np.float32)).unsqueeze(0).to(dev),
            "keypoint_scores": torch.from_numpy(f["scores"].astype(np.float32)).unsqueeze(0).to(dev),
            "image_size": torch.tensor([f["image_size"]], dtype=torch.float32, device=dev),
        }

    with torch.no_grad(), torch.amp.autocast("cuda", dtype=torch.float16, enabled=(dev.type == "cuda")):
        out = matcher({"image0": _to_lg(f1), "image1": _to_lg(f2)})

    matches0 = out["matches0"][0].cpu().numpy()
    valid = matches0 > -1
    if int(np.sum(valid)) < 4:
        return empty

    pts0 = f1["keypoints"].astype(np.float32)[valid]
    pts1 = f2["keypoints"].astype(np.float32)[matches0[valid]]
    wm0 = mask_watermark_regions(f1["image_size"][1], f1["image_size"][0])
    wm1 = mask_watermark_regions(f2["image_size"][1], f2["image_size"][0])
    keep_wm = filter_watermark_keypoints(pts0, pts1, wm0, wm1)
    if int(np.sum(keep_wm)) < 4:
        return empty
    pts0, pts1 = pts0[keep_wm], pts1[keep_wm]

    ransac_flag = getattr(cv2, "USAC_MAGSAC", cv2.RANSAC)
    _, inlier_mask = cv2.findHomography(pts0, pts1, ransac_flag, 3.5)
    if inlier_mask is None:
        return empty
    inl_bool = inlier_mask.ravel().astype(bool)
    total_inl = int(np.sum(inl_bool))
    if total_inl == 0:
        return empty

    in_pts0 = pts0[inl_bool]
    in_pts1 = pts1[inl_bool]
    m1 = get_person_masks(img1_path)
    m2 = get_person_masks(img2_path)
    fg_inl = 0
    bg_inl = 0
    w1, h1 = f1["orig_size"]
    w2, h2 = f2["orig_size"]
    nw1, nh1 = f1["image_size"]
    nw2, nh2 = f2["image_size"]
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

    eff_inl = fg_inl * 1.4 + min(bg_inl, 15) * 0.25 * float(bg_idf_weight)
    trap_risk = bool((bg_inl >= 12 and fg_inl <= 3) or (bg_idf_weight <= 0.25 and fg_inl < 6))
    return {
        "total_inliers": total_inl,
        "fg_inliers": fg_inl,
        "bg_inliers": bg_inl,
        "effective_inliers": round(eff_inl, 4),
        "fg_ratio": round(fg_inl / max(1, total_inl), 4),
        "studio_set_trap_risk": trap_risk,
        "method": "aliked_lightglue_magsac",
    }


def get_tiny_roma(device: str = "cuda", variant: str | None = None):
    """加载 RoMa 稠密几何匹配器；支持通过 V14_ROMA_VARIANT=roma_indoor 升级全尺寸室内版 RoMa（560x560 防 8GB 显存冲突）。"""
    global _ROMA_MODEL
    import os
    import romatch
    import torch

    dev = torch.device("cuda" if (device == "cuda" and torch.cuda.is_available()) else "cpu")
    if _ROMA_MODEL is not None:
        try:
            cur_dev = next(_ROMA_MODEL.parameters()).device
            if cur_dev.type != dev.type:
                _ROMA_MODEL = _ROMA_MODEL.to(dev)
        except Exception:
            pass
        return _ROMA_MODEL

    want = (variant or os.environ.get("V14_ROMA_VARIANT") or "tiny_roma_v1_outdoor").strip().lower()
    if want == "roma_indoor" and hasattr(romatch, "roma_indoor"):
        try:
            _ROMA_MODEL = romatch.roma_indoor(device=dev, coarse_res=560, upsample_res=(560, 560))
            return _ROMA_MODEL
        except Exception:
            pass
    elif want == "roma_outdoor" and hasattr(romatch, "roma_outdoor"):
        try:
            _ROMA_MODEL = romatch.roma_outdoor(device=dev, coarse_res=560, upsample_res=(560, 560))
            return _ROMA_MODEL
        except Exception:
            pass
    _ROMA_MODEL = romatch.tiny_roma_v1_outdoor(device=dev)
    return _ROMA_MODEL


def verify_pair_roma(img1_path: str | Path, img2_path: str | Path, *, cert_threshold: float = 0.50) -> dict[str, Any]:
    """RoMa (560x560) 跨大视角稠密流场精验证，先读掩模再跑模型并在重型模式下归还显存，杜绝与 ONNX CUDA 争抢。"""
    import os
    import torch

    p1 = _resolve(img1_path)
    p2 = _resolve(img2_path)
    if not p1.exists() or not p2.exists():
        return {"roma_score": 0.0, "roma_high_cert_ratio": 0.0, "roma_fg_cert": 0.0}

    # 先读取/计算前景掩模（优先命中 feature_cache.sqlite），避免与 RoMa 显存叠加
    m1 = get_person_masks(p1)
    model = get_tiny_roma("cuda")
    im1 = Image.open(p1).convert("RGB")
    im2 = Image.open(p2).convert("RGB")
    try:
        warp, cert = model.match(im1, im2)
        cert_np = cert.float().cpu().numpy()
    finally:
        # 重型 roma_indoor 推理完毕立刻迁回 CPU 腾空 RTX 4060 显存，避免后续 SegFormer ONNX BFCArena OOM
        want = (os.environ.get("V14_ROMA_VARIANT") or "tiny_roma_v1_outdoor").strip().lower()
        if want in ("roma_indoor", "roma_outdoor") and _ROMA_MODEL is not None:
            try:
                _ROMA_MODEL.to("cpu")
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass

    h, w = cert_np.shape[:2]
    wm = mask_watermark_regions(h, w) > 0
    valid_cert = cert_np[wm]
    high_ratio = float(np.mean(valid_cert >= cert_threshold)) if valid_cert.size > 0 else 0.0
    mean_top = float(np.mean(np.sort(valid_cert)[-max(1, valid_cert.size // 20) :])) if valid_cert.size > 0 else 0.0

    # 结合人物前景掩模计算前景稠密流场得分
    fg_cert = mean_top
    if m1 is not None:
        pm = cv2.resize(m1["person_mask"].astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
        fg_valid = cert_np[pm & wm]
        if fg_valid.size > 0:
            fg_cert = float(np.mean(np.sort(fg_valid)[-max(1, fg_valid.size // 10) :]))

    roma_score = round(0.5 * fg_cert + 0.3 * mean_top + 0.2 * high_ratio, 4)
    return {
        "roma_score": roma_score,
        "roma_high_cert_ratio": round(high_ratio, 4),
        "roma_fg_cert": round(fg_cert, 4),
    }


# ==============================================================================
# 6. 多路 FAISS RRF 融合召回
# ==============================================================================
def fuse_rrf_rankings(
    ranked_lists: dict[str, list[tuple[str, float]]],
    *,
    weights: dict[str, float] | None = None,
    k: int = 60,
    top_n: int = 40,
) -> list[dict[str, Any]]:
    """加权 Reciprocal Rank Fusion，把多路解耦召回统一融合为 Top-N 候选。"""
    w_map = weights or {}
    scores: dict[str, float] = defaultdict(float)
    sources: dict[str, dict[str, float]] = defaultdict(dict)
    for channel, items in ranked_lists.items():
        w = float(w_map.get(channel, 1.0))
        if w <= 0:
            continue
        seen_ch: set[str] = set()
        rank = 0
        for sid, raw_sim in items:
            if not sid or sid in seen_ch:
                continue
            seen_ch.add(sid)
            rank += 1
            scores[sid] += w / float(k + rank)
            sources[sid][channel] = round(float(raw_sim), 4)

    ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)[:top_n]
    return [
        {
            "scene_id": sid,
            "v14_rrf_score": round(sc, 6),
            "v14_recall_channels": sources[sid],
        }
        for sid, sc in ranked
    ]


_ALIKED_LMDB_ENV = None
_FAISS_INDEX_CACHE: dict[str, tuple[Any, list[dict[str, Any]]]] = {}


def load_aliked_from_lmdb(preview_path: str | Path, *, index_dir: Path | None = None) -> dict[str, Any] | None:
    """从 data/visual/v14/aliked_cache 只读查询预提取的 ALIKED 关键点缓存。"""
    global _ALIKED_LMDB_ENV
    import io
    import lmdb

    cache_dir = (index_dir or V14_INDEX_DIR) / "aliked_cache"
    if not (cache_dir / "data.mdb").exists():
        return None
    try:
        if _ALIKED_LMDB_ENV is None:
            _ALIKED_LMDB_ENV = lmdb.open(str(cache_dir), readonly=True, lock=False, readahead=False)
        raw_str = str(preview_path).replace("\\", "/")
        rel_str = raw_str
        root_str = str(ROOT).replace("\\", "/").rstrip("/") + "/"
        if raw_str.lower().startswith(root_str.lower()):
            rel_str = raw_str[len(root_str):]
        with _ALIKED_LMDB_ENV.begin(write=False) as txn:
            blob = txn.get(rel_str.encode("utf-8")) or txn.get(str(preview_path).encode("utf-8"))
        if not blob:
            return None
        with np.load(io.BytesIO(blob)) as npz:
            return {
                "keypoints": npz["keypoints"],
                "descriptors": npz["descriptors"],
                "scores": npz["scores"],
                "image_size": tuple(int(x) for x in npz["image_size"]),
                "orig_size": tuple(int(x) for x in npz["orig_size"]),
            }
    except Exception:
        return None


def _load_faiss_channel(stem: str, index_dir: Path | None = None) -> tuple[Any, list[dict[str, Any]]] | None:
    import faiss

    base = index_dir or V14_INDEX_DIR
    key = f"{base}:{stem}"
    if key in _FAISS_INDEX_CACHE:
        return _FAISS_INDEX_CACHE[key]
    idx_p = base / f"{stem}.faiss"
    meta_p = base / f"{stem}_meta.json"
    if not (idx_p.exists() and meta_p.exists()):
        return None
    try:
        idx = faiss.read_index(str(idx_p))
        meta = json.loads(meta_p.read_text(encoding="utf-8"))
        rows = meta.get("rows") or []
        _FAISS_INDEX_CACHE[key] = (idx, rows)
        return idx, rows
    except Exception:
        return None


def _center_crop_pil(im: Image.Image, ratio: float = 0.80) -> Image.Image:
    """中心裁剪增强视图（Multi-View TTA，提升遮挡与裁切场景召回率）。"""
    w, h = im.size
    nw, nh = max(32, int(round(w * ratio))), max(32, int(round(h * ratio)))
    left = max(0, (w - nw) // 2)
    top = max(0, (h - nh) // 2)
    return im.crop((left, top, left + nw, top + nh))


def _get_or_extract_dino_bg_vectors(
    frame_paths: Sequence[str | Path],
    *,
    bg_imgs_cache: list[Image.Image] | None = None,
    batch_size: int = 8,
    use_tta: bool | None = None,
) -> np.ndarray:
    """优先从 feature_cache.sqlite 读取去人纯背景 DINO 向量，支持 Multi-View TTA 双视图平均归一化。"""
    import os
    try:
        from .v14_feature_cache import get_cached_embedding, put_cached_embedding
    except ImportError:
        from v14_feature_cache import get_cached_embedding, put_cached_embedding  # type: ignore

    tta_on = bool(use_tta) if use_tta is not None else (os.environ.get("V14_ENABLE_TTA", "0") == "1")
    ver = "v2_tta" if tta_on else "v1"
    vecs: list[np.ndarray | None] = [None] * len(frame_paths)
    miss_indices: list[int] = []
    miss_imgs: list[Image.Image] = []
    for idx_i, fp in enumerate(frame_paths):
        cached = get_cached_embedding(fp, kind="dinov3_bg_emb", version=ver)
        if cached is not None:
            vecs[idx_i] = cached
        else:
            dec = make_decoupled_pil_images(fp)
            if dec is not None:
                miss_indices.append(idx_i)
                miss_imgs.append(dec[1])
    if miss_imgs:
        if tta_on:
            paired = []
            for im in miss_imgs:
                paired.append(im)
                paired.append(_center_crop_pil(im, 0.80))
            raw_v = extract_dino_embeddings_batch(paired, batch_size=batch_size)
            extracted = [_l2_normalize(0.5 * (raw_v[2 * k] + raw_v[2 * k + 1])) for k in range(len(miss_imgs))]
        else:
            extracted = extract_dino_embeddings_batch(miss_imgs, batch_size=batch_size)
        for idx_i, vec in zip(miss_indices, extracted):
            vecs[idx_i] = vec
            put_cached_embedding(frame_paths[idx_i], vec, kind="dinov3_bg_emb", version=ver)
        _unload_dino_only()
    valid = [v for v in vecs if v is not None]
    return np.stack(valid, axis=0) if valid else np.zeros((0, 1), dtype=np.float32)


def _get_or_extract_siglip2_fg_vectors(
    frame_paths: Sequence[str | Path],
    *,
    fg_imgs_cache: list[Image.Image] | None = None,
    batch_size: int = 8,
    use_tta: bool | None = None,
) -> np.ndarray:
    """优先从 feature_cache.sqlite 读取纯服饰 SigLIP2 向量，支持 Multi-View TTA 双视图平均归一化。"""
    import os
    try:
        from .v14_feature_cache import get_cached_embedding, put_cached_embedding
    except ImportError:
        from v14_feature_cache import get_cached_embedding, put_cached_embedding  # type: ignore

    tta_on = bool(use_tta) if use_tta is not None else (os.environ.get("V14_ENABLE_TTA", "0") == "1")
    ver = "v2_tta" if tta_on else "v1"
    vecs: list[np.ndarray | None] = [None] * len(frame_paths)
    miss_indices: list[int] = []
    miss_imgs: list[Image.Image] = []
    for idx_i, fp in enumerate(frame_paths):
        cached = get_cached_embedding(fp, kind="siglip2_fg_emb", version=ver)
        if cached is not None:
            vecs[idx_i] = cached
        else:
            dec = make_decoupled_pil_images(fp)
            if dec is not None:
                miss_indices.append(idx_i)
                miss_imgs.append(dec[2])
    if miss_imgs:
        if tta_on:
            paired = []
            for im in miss_imgs:
                paired.append(im)
                paired.append(_center_crop_pil(im, 0.80))
            raw_v = extract_siglip2_image_embeddings(paired, batch_size=batch_size)
            extracted = [_l2_normalize(0.5 * (raw_v[2 * k] + raw_v[2 * k + 1])) for k in range(len(miss_imgs))]
        else:
            extracted = extract_siglip2_image_embeddings(miss_imgs, batch_size=batch_size)
        for idx_i, vec in zip(miss_indices, extracted):
            vecs[idx_i] = vec
            put_cached_embedding(frame_paths[idx_i], vec, kind="siglip2_fg_emb", version=ver)
        _unload_siglip2_only()
    valid = [v for v in vecs if v is not None]
    return np.stack(valid, axis=0) if valid else np.zeros((0, 1), dtype=np.float32)


def recall_v14_faiss_candidates(
    query_frames: Sequence[str | Path],
    *,
    actor_hints: Sequence[str] | None = None,
    detected_studios: Sequence[str] | None = None,
    index_dir: Path | None = None,
    db_path: Path | None = None,
    conn: sqlite3.Connection | None = None,
    top_n: int = 40,
) -> list[dict[str, Any]]:
    """V14 Stage 2 完整多路解耦召回（纯背景 DINOv3+IDF / 服饰 SigLIP2 / 图文 SigLIP2 / 演员共现）。"""
    base = index_dir or V14_INDEX_DIR
    idf_map = load_studio_bg_idf(base)
    ranked_lists: dict[str, list[tuple[str, float]]] = {}
    bg_imgs: list[Image.Image] = []
    fg_imgs: list[Image.Image] = []

    # 路 1：去人纯背景 DINOv3 + 影棚 IDF 降权 + VSC22 Score Normalization + k-reciprocal 重排
    dino_ch = _load_faiss_channel("dinov3_bg", base)
    if dino_ch is not None and query_frames:
        try:
            from .v14_precision_rerank import k_reciprocal_rerank, symmetric_chamfer_maxsim, vsc22_score_normalize
        except ImportError:
            from v14_precision_rerank import k_reciprocal_rerank, symmetric_chamfer_maxsim, vsc22_score_normalize  # type: ignore
        idx, rows = dino_ch
        q_vecs = _get_or_extract_dino_bg_vectors(list(query_frames)[:12], bg_imgs_cache=bg_imgs)
        if len(q_vecs) > 0:
            q32 = np.ascontiguousarray(q_vecs, dtype=np.float32)
            k_search = min(80, len(rows))
            sims, nbrs = idx.search(q32, k_search)
            # VSC22 Score Normalization：扣除每个查询帧在背景库尾段 Top-K 的平均 hubness 偏置，瓦解 G2 影棚陷阱
            bg_tail = sims[:, max(1, k_search // 2) :] if k_search >= 10 else sims
            norm_sims = vsc22_score_normalize(sims, bg_tail, beta=0.35)
            scene_vec_idxs: dict[str, list[int]] = defaultdict(list)
            best_by_sid: dict[str, float] = {}
            for q_i in range(len(q32)):
                for sv, nsv, ni in zip(sims[q_i], norm_sims[q_i], nbrs[q_i]):
                    if ni < 0 or ni >= len(rows):
                        continue
                    sid = str(rows[int(ni)]["scene_id"])
                    if len(scene_vec_idxs[sid]) < 6 and int(ni) not in scene_vec_idxs[sid]:
                        scene_vec_idxs[sid].append(int(ni))
                    w_idf = float((idf_map.get(sid) or {}).get("idf_weight", 1.0))
                    # 融合原始分与 VSC22 去偏分并叠加影棚 IDF 降权
                    eff = (0.55 * float(sv) + 0.45 * max(0.0, float(nsv) + 0.35)) * (0.4 + 0.6 * w_idf)
                    if eff > best_by_sid.get(sid, -1.0):
                        best_by_sid[sid] = eff
            top_sids = [sid for sid, _ in sorted(best_by_sid.items(), key=lambda kv: kv[1], reverse=True)[:80]]
            # 对 Top-80 候选执行对称 Chamfer/MaxSim 多帧集合匹配 + k-reciprocal 互近邻拓扑重排（纯 CPU）
            try:
                gal_vecs = []
                valid_sids = []
                chamfer_scores: dict[str, float] = {}
                for sid in top_sids:
                    nidxs = scene_vec_idxs.get(sid) or []
                    c_mat = np.stack([idx.reconstruct(i) for i in nidxs], axis=0)
                    chamfer_scores[sid] = symmetric_chamfer_maxsim(q32, c_mat)
                    gal_vecs.append(np.mean(c_mat, axis=0))
                    valid_sids.append(sid)
                if len(valid_sids) >= 4:
                    q_mean = np.mean(q32, axis=0)
                    kr_scores = k_reciprocal_rerank(q_mean, np.stack(gal_vecs, axis=0), k1=min(20, len(valid_sids) - 1), k2=6)
                    for sid, kr_s in zip(valid_sids, kr_scores):
                        w_idf = float((idf_map.get(sid) or {}).get("idf_weight", 1.0))
                        ch_s = chamfer_scores.get(sid, best_by_sid[sid])
                        best_by_sid[sid] = 0.50 * best_by_sid[sid] + 0.30 * (ch_s * (0.4 + 0.6 * w_idf)) + 0.20 * float(kr_s)
            except Exception:
                pass
            ranked_lists["dinov3_bg"] = sorted(best_by_sid.items(), key=lambda kv: kv[1], reverse=True)[:80]

    # 路 2 & 3：SigLIP2 前景服饰图-图 + 跨模态图-文（优先命中 feature_cache.sqlite，0 模型加载）
    outfit_ch = _load_faiss_channel("siglip2_outfit", base)
    text_ch = _load_faiss_channel("siglip2_text", base)
    if (outfit_ch is not None or text_ch is not None) and query_frames:
        q_svecs = _get_or_extract_siglip2_fg_vectors(list(query_frames)[:12], fg_imgs_cache=fg_imgs)
        if len(q_svecs) > 0:
            q_s32 = np.ascontiguousarray(q_svecs, dtype=np.float32)
            if outfit_ch is not None:
                try:
                    from .v14_precision_rerank import symmetric_chamfer_maxsim, vsc22_score_normalize
                except ImportError:
                    from v14_precision_rerank import symmetric_chamfer_maxsim, vsc22_score_normalize  # type: ignore
                idx, rows = outfit_ch
                k_o = min(80, len(rows))
                sims, nbrs = idx.search(q_s32, k_o)
                bg_tail_o = sims[:, max(1, k_o // 2) :] if k_o >= 10 else sims
                norm_sims_o = vsc22_score_normalize(sims, bg_tail_o, beta=0.25)
                outfit_vec_idxs: dict[str, list[int]] = defaultdict(list)
                best_o: dict[str, float] = {}
                for q_i in range(len(q_s32)):
                    for sv, nsv, ni in zip(sims[q_i], norm_sims_o[q_i], nbrs[q_i]):
                        if ni < 0 or ni >= len(rows):
                            continue
                        sid = str(rows[int(ni)]["scene_id"])
                        if len(outfit_vec_idxs[sid]) < 6 and int(ni) not in outfit_vec_idxs[sid]:
                            outfit_vec_idxs[sid].append(int(ni))
                        eff_o = 0.65 * float(sv) + 0.35 * max(0.0, float(nsv) + 0.25)
                        if eff_o > best_o.get(sid, -1.0):
                            best_o[sid] = eff_o
                top_o_sids = [sid for sid, _ in sorted(best_o.items(), key=lambda kv: kv[1], reverse=True)[:60]]
                try:
                    for sid in top_o_sids:
                        nidxs = outfit_vec_idxs.get(sid) or []
                        if not nidxs:
                            continue
                        c_mat = np.stack([idx.reconstruct(i) for i in nidxs], axis=0)
                        ch_o = symmetric_chamfer_maxsim(q_s32, c_mat)
                        best_o[sid] = 0.65 * best_o[sid] + 0.35 * ch_o
                except Exception:
                    pass
                ranked_lists["siglip2_outfit"] = sorted(best_o.items(), key=lambda kv: kv[1], reverse=True)[:80]
            if text_ch is not None:
                idx, rows = text_ch
                sims, nbrs = idx.search(q_s32, min(60, len(rows)))
                best_t: dict[str, float] = {}
                for q_i in range(len(q_s32)):
                    for sv, ni in zip(sims[q_i], nbrs[q_i]):
                        if ni < 0 or ni >= len(rows):
                            continue
                        sid = str(rows[int(ni)]["scene_id"])
                        if float(sv) > best_t.get(sid, -1.0):
                            best_t[sid] = float(sv)
                ranked_lists["siglip2_text"] = sorted(best_t.items(), key=lambda kv: kv[1], reverse=True)[:60]

    # 路 4：演员/搭档共现查库路
    if actor_hints:
        co_hits = query_cast_cooccurrence(
            actor_hints, studio_filter=detected_studios, db_path=db_path, conn=conn, limit=40
        )
        if co_hits:
            ranked_lists["cast_cooccurrence"] = [(h["scene_id"], float(h["cast_score"])) for h in co_hits]

    fused = fuse_rrf_rankings(
        ranked_lists,
        weights={"cast_cooccurrence": 1.6, "siglip2_outfit": 1.3, "dinov3_bg": 1.1, "siglip2_text": 0.9},
        top_n=top_n,
    )
    if not fused:
        return []

    # 从 catalog.sqlite 回补标题、厂牌、URL 与预览图
    owns_conn = conn is None
    if owns_conn:
        db = db_path or CATALOG_DB_PATH
        if not db.exists():
            return fused
        active_conn = sqlite3.connect(str(db))
        prev_row_factory = None
    else:
        active_conn = conn
        prev_row_factory = active_conn.row_factory
    active_conn.row_factory = sqlite3.Row
    try:
        sids = [r["scene_id"] for r in fused]
        ph = ",".join("?" for _ in sids)
        meta_by_sid = {
            str(r["id"]): dict(r)
            for r in active_conn.execute(f"SELECT id, studio_id, title, url, date FROM scenes WHERE id IN ({ph})", sids).fetchall()
        }
        prev_by_sid: dict[str, list[str]] = defaultdict(list)
        for pr in active_conn.execute(
            f"SELECT scene_id, path FROM previews WHERE scene_id IN ({ph}) AND status='ok' AND path IS NOT NULL", sids
        ).fetchall():
            prev_by_sid[str(pr["scene_id"])].append(str(pr["path"]))
        enriched: list[dict[str, Any]] = []
        for item in fused:
            sid = item["scene_id"]
            m = meta_by_sid.get(sid) or {}
            enriched.append({
                "scene_id": sid,
                "studio": str(m.get("studio_id") or "").lower(),
                "title": m.get("title") or sid,
                "url": m.get("url") or "",
                "date": m.get("date") or "",
                "previews": prev_by_sid.get(sid, [])[:8],
                "cast_kind": "v14_multimodal_rrf",
                "reason": "v14_rrf:" + ",".join(sorted(item["v14_recall_channels"].keys())),
                "v14_rrf_score": item["v14_rrf_score"],
                "v14_recall_channels": item["v14_recall_channels"],
            })
        return enriched
    finally:
        if owns_conn:
            active_conn.close()
        else:
            active_conn.row_factory = prev_row_factory


def _unload_dino_only() -> None:
    """将 DINO 模型切回 CPU 并清空 CUDA 显存缓存，避免逐任务销毁重载导致 Windows 虚拟内存 Commit 泄漏。"""
    global _DINO_MODEL
    try:
        if _DINO_MODEL is not None:
            _DINO_MODEL = _DINO_MODEL.to("cpu")
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _unload_siglip2_only() -> None:
    """将 SigLIP2 模型切回 CPU 并清空 CUDA 显存缓存，避免逐任务销毁重载导致 Windows 虚拟内存 Commit 泄漏。"""
    global _SIGLIP2_MODEL
    try:
        if _SIGLIP2_MODEL is not None:
            _SIGLIP2_MODEL = _SIGLIP2_MODEL.to("cpu")
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def unload_v14_models() -> None:
    """彻底释放 V14 Phase 2 所有 GPU 模型显存，确保下阶段（如 VLM 法庭）显存满余量。"""
    global _ALIKED_EXTRACTOR, _LIGHTGLUE_MATCHER, _ROMA_MODEL
    global _SIGLIP2_MODEL, _SIGLIP2_PROCESSOR, _DINO_MODEL, _DINO_TRANSFORM
    global _ALIKED_LMDB_ENV
    _ALIKED_EXTRACTOR = None
    _LIGHTGLUE_MATCHER = None
    _ROMA_MODEL = None
    _SIGLIP2_MODEL = None
    _SIGLIP2_PROCESSOR = None
    _DINO_MODEL = None
    _DINO_TRANSFORM = None
    if _ALIKED_LMDB_ENV is not None:
        try:
            _ALIKED_LMDB_ENV.close()
        except Exception:
            pass
        _ALIKED_LMDB_ENV = None
    _FAISS_INDEX_CACHE.clear()
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass
