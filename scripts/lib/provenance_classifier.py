"""三维来源属性分类引擎（Stage: Provenance Classification）。

将任务归入四态结果之一：
  1. `in_catalog_matched`: 本地 10 厂牌精确命中且门禁通过
  2. `suspected_local_studio`: 疑属本地目录厂商（OCR 水印 / 背景布景指纹库 / VLM 制式探针命中，疑似目录漏录）
  3. `external_commercial_studio`: 外部商业厂牌（时序叠加增强 OCR / 商业视觉线索 / VLM 识别出具体外部厂牌）
  4. `amateur_or_miscellaneous`: 个人业余或零碎作品（细分 `amateur_creator` 与 `miscellaneous_fragment`）
"""
from __future__ import annotations

import os
import re
import sqlite3
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_BG_FINGERPRINT_NPZ = ROOT / "data" / "visual" / "studio_bg_fingerprints.npz"

LOCAL_STUDIOS_10 = {
    "trueanal": "TrueAnal",
    "allanal": "AllAnal",
    "analonly": "AnalOnly",
    "nympho": "Nympho",
    "swallowed": "Swallowed",
    "pervcity": "PervCity",
    "evilangel": "Evil Angel",
    "bangbros": "Bang Bros",
    "dirtyauditions": "Dirty Auditions",
    "julesjordan": "Jules Jordan Video",
}

EXTERNAL_COMMERCIAL_STUDIOS = {
    "vixen": "Vixen",
    "blacked": "Blacked",
    "blackedraw": "Blacked Raw",
    "tushy": "Tushy",
    "tushyraw": "Tushy Raw",
    "deeper": "Deeper",
    "slayed": "Slayed",
    "brazzers": "Brazzers",
    "realitykings": "Reality Kings",
    "mofos": "Mofos",
    "twistys": "Twistys",
    "digitalplayground": "Digital Playground",
    "teamskeet": "TeamSkeet",
    "naughtyamerica": "Naughty America",
    "kink": "Kink",
    "dorcel": "Dorcel",
    "legalporno": "LegalPorno",
    "private": "Private",
    "hustler": "Hustler",
    "adulttime": "Adult Time",
    "puretaboo": "Pure Taboo",
    "pornpros": "PornPros",
    "dogfart": "Dogfart",
    "newsensations": "New Sensations",
    "wicked": "Wicked",
    "zerotolerance": "Zero Tolerance",
    "spizoo": "Spizoo",
    "score": "Score",
    "nubiles": "Nubiles",
    "passionhd": "Passion HD",
    "exotic4k": "Exotic4K",
}

AMATEUR_PLATFORMS = {
    "onlyfans": "OnlyFans",
    "fansly": "Fansly",
    "manyvids": "ManyVids",
    "loyalfans": "LoyalFans",
    "fanvue": "Fanvue",
    "justforfans": "JustForFans",
    "patreon": "Patreon",
    "clips4sale": "Clips4Sale",
    "iwantclips": "IWantClips",
}

_OCR_INSTANCE = None
_BG_INDEX_CACHE: tuple[np.ndarray, list[str]] | None = None


def _get_ocr():
    global _OCR_INSTANCE
    if _OCR_INSTANCE is None:
        from rapidocr_onnxruntime import RapidOCR
        _OCR_INSTANCE = RapidOCR()
    return _OCR_INSTANCE


def _resolve_img(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


_IGNORED_GENERIC_DOMAINS = {
    "twitter.com", "x.com", "t.co", "t.me", "youtube.com", "youtu.be",
    "instagram.com", "tiktok.com", "facebook.com", "reddit.com", "google.com",
}


def _match_brand_tokens(text: str) -> list[tuple[str, str, str]]:
    """Return list of (category, key, display_name) matched from OCR text."""
    raw = str(text or "").strip()
    low = re.sub(r"\s+", "", raw.lower())
    raw_low = raw.lower()
    hits: list[tuple[str, str, str]] = []
    matched_bases: set[str] = set()
    for k, name in LOCAL_STUDIOS_10.items():
        n_compact = name.lower().replace(" ", "")
        if k in low or n_compact in low:
            hits.append(("local", k, name))
            matched_bases.update({k, n_compact})
    for k, name in EXTERNAL_COMMERCIAL_STUDIOS.items():
        n_compact = name.lower().replace(" ", "")
        if k in low or n_compact in low:
            hits.append(("external", k, name))
            matched_bases.update({k, n_compact})
    for k, name in AMATEUR_PLATFORMS.items():
        n_compact = name.lower().replace(" ", "")
        if k in low or n_compact in low:
            hits.append(("amateur", k, name))
            matched_bases.update({k, n_compact})
    if re.search(r"@[a-z0-9_]{3,}", raw_low):
        m = re.search(r"(@[a-z0-9_]{3,})", raw_low)
        if m:
            hits.append(("amateur_handle", m.group(1), m.group(1)))
    for m in re.finditer(r"\b([A-Za-z0-9][A-Za-z0-9-]{2,}\.(?:com|net|org|tv|xxx|club|io|me))\b", raw):
        dom_raw = m.group(1)
        dom_low = dom_raw.lower()
        base = dom_low.split(".", 1)[0].replace("-", "")
        if dom_low in _IGNORED_GENERIC_DOMAINS:
            continue
        if any(mb in base or base in mb for mb in matched_bases if mb):
            continue
        hits.append(("external_domain", dom_low, dom_raw))
    return hits


def temporal_watermark_ocr(
    frame_paths: list[str | Path],
    *,
    ocr_fn: Callable[[np.ndarray], list] | None = None,
) -> dict[str, Any]:
    """Multi-frame temporal median corner stacking + 2x upscale + CLAHE + OCR."""
    imgs: list[np.ndarray] = []
    target_size = (640, 360)
    for fp in frame_paths[:16]:
        p = _resolve_img(fp)
        if not p.exists():
            continue
        im = cv2.imread(str(p))
        if im is not None:
            imgs.append(cv2.resize(im, target_size, interpolation=cv2.INTER_AREA))
    if not imgs:
        return {"raw_texts": [], "local_hits": [], "external_hits": [], "amateur_hits": [], "domain_hits": []}

    # Temporal median eliminates moving scene foreground while preserving static corner watermarks
    stack = np.stack(imgs, axis=0)
    median_frame = np.median(stack, axis=0).astype(np.uint8)
    h, w = median_frame.shape[:2]
    cw, ch = int(w * 0.34), int(h * 0.22)
    crops = [
        ("top_left", median_frame[0:ch, 0:cw]),
        ("top_right", median_frame[0:ch, w - cw : w]),
        ("bottom_left", median_frame[h - ch : h, 0:cw]),
        ("bottom_right", median_frame[h - ch : h, w - cw : w]),
        ("bottom_center", median_frame[h - ch : h, int(w * 0.25) : int(w * 0.75)]),
    ]

    if ocr_fn is None:
        ocr = _get_ocr()
        def _run_ocr(crop):
            res, _ = ocr(crop)
            return res or []
    else:
        _run_ocr = ocr_fn

    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(4, 4))
    raw_texts: list[str] = []
    local_hits: list[str] = []
    external_hits: list[str] = []
    amateur_hits: list[str] = []
    domain_hits: list[str] = []

    for region_name, crop in crops:
        up = cv2.resize(crop, (crop.shape[1] * 2, crop.shape[0] * 2), interpolation=cv2.INTER_CUBIC)
        region_hit = False
        for variant_idx in range(2):
            if variant_idx == 0:
                variant = up
            else:
                if region_hit:
                    break
                lab = cv2.cvtColor(up, cv2.COLOR_BGR2LAB)
                l_ch, a_ch, b_ch = cv2.split(lab)
                l_eq = clahe.apply(l_ch)
                variant = cv2.cvtColor(cv2.merge([l_eq, a_ch, b_ch]), cv2.COLOR_LAB2BGR)
            try:
                rows = _run_ocr(variant)
            except Exception:
                rows = []
            for r in rows:
                try:
                    conf = float(r[2])
                    txt = str(r[1]).strip()
                except Exception:
                    continue
                if conf < 0.35 or len(txt) < 3:
                    continue
                if txt not in raw_texts:
                    raw_texts.append(txt)
                for cat, _k, display in _match_brand_tokens(txt):
                    region_hit = True
                    if cat == "local" and display not in local_hits:
                        local_hits.append(display)
                    elif cat == "external" and display not in external_hits:
                        external_hits.append(display)
                    elif cat in {"amateur", "amateur_handle"} and display not in amateur_hits:
                        amateur_hits.append(display)
                    elif cat == "external_domain" and not any(x.lower() == display.lower() for x in domain_hits):
                        domain_hits.append(display)

    return {
        "raw_texts": raw_texts[:20],
        "local_hits": local_hits,
        "external_hits": external_hits,
        "amateur_hits": amateur_hits,
        "domain_hits": domain_hits,
    }


def _extract_background_dino(img_path: str | Path) -> np.ndarray | None:
    """Compute DINOv2 embedding with center performer zone masked by ambient border mean."""
    p = _resolve_img(img_path)
    img = cv2.imread(str(p))
    if img is None:
        return None
    h, w = img.shape[:2]
    # Mask center-foreground zone unless SegFormer mask is explicitly supplied
    masked = img.copy()
    try:
        from .scene_decoupler import get_person_masks
        masks = get_person_masks(p)
        if masks and "person_mask" in masks:
            pm = masks["person_mask"]
            if pm.shape[:2] == (h, w) and float(np.mean(~pm)) >= 0.20:
                bg_mean = np.mean(img[~pm], axis=0).astype(np.uint8)
                masked[pm] = bg_mean
    except Exception:
        # Fallback center mask
        x1, x2 = int(w * 0.25), int(w * 0.75)
        y1, y2 = int(h * 0.15), int(h * 0.90)
        border = np.concatenate([img[:, :x1].reshape(-1, 3), img[:, x2:].reshape(-1, 3)], axis=0)
        bg_mean = np.mean(border, axis=0).astype(np.uint8) if len(border) else np.array([128, 128, 128], dtype=np.uint8)
        masked[y1:y2, x1:x2] = bg_mean

    try:
        from .onnx_runtime import create_ort_session
        model_path = ROOT / "models" / "dinov2-base" / "model.onnx"
        if not model_path.exists():
            return None
        sess = create_ort_session(model_path, intra_threads=4)
        rgb = cv2.cvtColor(cv2.resize(masked, (224, 224)), cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
        mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
        std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
        inp = np.transpose((rgb - mean) / std, (2, 0, 1))[None, ...]
        out = sess.run(["pooler_output"], {"input": inp})[0][0]
        norm = float(np.linalg.norm(out))
        return (out / (norm + 1e-7)).astype(np.float32)
    except Exception:
        return None


def build_studio_background_fingerprints(
    *,
    catalog_path: Path = ROOT / "data" / "catalog.sqlite",
    out_path: Path = DEFAULT_BG_FINGERPRINT_NPZ,
    per_studio_limit: int = 30,
) -> dict[str, Any]:
    """Build or refresh studio fixed-room background fingerprint index."""
    if not catalog_path.exists():
        return {"built": False, "reason": "catalog_missing"}
    conn = sqlite3.connect(catalog_path)
    vecs: list[np.ndarray] = []
    studios: list[str] = []
    for studio_id in LOCAL_STUDIOS_10:
        rows = conn.execute("""
            SELECT p.path FROM previews p
            JOIN scenes s ON s.id = p.scene_id
            WHERE s.studio_id = ? AND p.status = 'ok' AND p.path IS NOT NULL
            ORDER BY p.rowid DESC LIMIT ?
        """, (studio_id, per_studio_limit)).fetchall()
        for (rel,) in rows:
            emb = _extract_background_dino(rel)
            if emb is not None:
                vecs.append(emb)
                studios.append(studio_id)
    conn.close()
    if not vecs:
        return {"built": False, "count": 0}
    mat = np.stack(vecs, axis=0).astype(np.float32)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(f"{out_path.stem}.tmp-{os.getpid()}.npz")
    np.savez_compressed(tmp, vectors=mat, studios=np.array(studios))
    os.replace(tmp, out_path)
    return {"built": True, "count": len(studios), "out": str(out_path)}


def match_studio_background(
    frame_paths: list[str | Path],
    *,
    fp_path: Path = DEFAULT_BG_FINGERPRINT_NPZ,
    min_similarity: float = 0.78,
) -> dict[str, Any] | None:
    """Match target video background frames against cached local studio room fingerprints."""
    global _BG_INDEX_CACHE
    if not fp_path.exists():
        return None
    if _BG_INDEX_CACHE is None:
        try:
            with np.load(fp_path, allow_pickle=False) as data:
                _BG_INDEX_CACHE = (np.array(data["vectors"], dtype=np.float32), list(data["studios"].tolist()))
        except Exception:
            return None
    mat, studios = _BG_INDEX_CACHE
    if len(studios) == 0:
        return None

    best_studio = None
    best_sim = -1.0
    for fp in frame_paths[:4]:
        emb = _extract_background_dino(fp)
        if emb is None:
            continue
        sims = mat @ emb
        idx = int(np.argmax(sims))
        sim = float(sims[idx])
        if sim > best_sim:
            best_sim = sim
            best_studio = studios[idx]
    if best_studio and best_sim >= min_similarity:
        return {
            "studio_id": best_studio,
            "studio_name": LOCAL_STUDIOS_10.get(best_studio, best_studio),
            "similarity": round(best_sim, 4),
        }
    return None


def _domain_matches_actor(domain: str, actor_hints: list[str] | None, task_name: str | None) -> bool:
    base = re.sub(r"[^a-z0-9]", "", domain.lower().split(".", 1)[0])
    if len(base) < 4:
        return False
    for actor in actor_hints or []:
        ac = re.sub(r"[^a-z0-9]", "", str(actor or "").lower())
        if len(ac) >= 4 and (ac in base or base in ac):
            return True
    name_c = re.sub(r"[^a-z0-9]", "", str(task_name or "").lower())
    if "sloppygoon" in name_c or "onlyfans" in name_c or "fansly" in name_c:
        return True
    return False


def classify_task_provenance(
    task: dict[str, Any],
    entry: dict[str, Any],
    *,
    frame_paths: list[str | Path] | None = None,
    watermarks: list[str] | None = None,
    vlm_client: Any = None,
    bg_fp_path: Path = DEFAULT_BG_FINGERPRINT_NPZ,
    ocr_fn: Callable[[np.ndarray], list] | None = None,
) -> dict[str, Any]:
    """Classify a task into one of the 4 provenance classes with actionable routing."""
    stage = entry.get("stage")
    auto_ok = bool((entry.get("auto") or {}).get("auto_scene_match"))
    vlm = entry.get("vlm") or {}
    best = entry.get("best") or {}
    frames = frame_paths if frame_paths is not None else (entry.get("frames") or [])
    actor_hints = entry.get("actor_hints") or task.get("actor_hints") or []
    task_name = entry.get("task_name") or (task.get("metadata") or {}).get("name") or ""

    # Gather enhanced temporal OCR early so external watermarks can veto stale/false matches
    ocr_res = temporal_watermark_ocr(frames, ocr_fn=ocr_fn) if frames else {
        "raw_texts": [], "local_hits": [], "external_hits": [], "amateur_hits": [], "domain_hits": []
    }
    existing_wm = [str(w) for w in (watermarks or entry.get("watermarks") or [])]
    for w in existing_wm:
        clean = w.replace("isolate:", "")
        for cat, _k, display in _match_brand_tokens(clean):
            if cat == "local" and display not in ocr_res["local_hits"]:
                ocr_res["local_hits"].append(display)
            elif cat == "external" and display not in ocr_res["external_hits"]:
                ocr_res["external_hits"].append(display)
            elif cat in {"amateur", "amateur_handle"} and display not in ocr_res["amateur_hits"]:
                ocr_res["amateur_hits"].append(display)
            elif cat == "external_domain" and not any(x.lower() == display.lower() for x in ocr_res["domain_hits"]):
                ocr_res["domain_hits"].append(display)

    best_studio_key = str(best.get("studio") or "").lower().replace(" ", "")
    external_or_domain = bool(ocr_res["external_hits"] or ocr_res["domain_hits"] or ocr_res["amateur_hits"])
    local_matches_best = any(
        best_studio_key and (best_studio_key in lh.lower().replace(" ", "") or lh.lower().replace(" ", "") in best_studio_key)
        for lh in ocr_res["local_hits"]
    )
    watermark_conflict = bool(
        best.get("scene_id")
        and external_or_domain
        and not local_matches_best
        and not entry.get("user_locked")
    )

    wm_display = ", ".join(
        [*ocr_res["domain_hits"], *ocr_res["external_hits"], *ocr_res["amateur_hits"], *ocr_res["local_hits"]][:2]
    ) or None

    # 1. Exact local catalog match (unless corner watermark clearly proves an external site/studio)
    if (stage == "auto_accept" or auto_ok or entry.get("user_locked")) and best.get("scene_id") and not watermark_conflict:
        studio_key = str(best.get("studio") or "").lower()
        return {
            "provenance_class": "in_catalog_matched",
            "sub_class": "exact_matched",
            "detected_studio": LOCAL_STUDIOS_10.get(studio_key, best.get("studio") or "Local"),
            "confidence": float(vlm.get("confidence") or 0.95),
            "watermark_text": wm_display,
            "watermark_conflict": False,
            "evidence": [f"matched:{best.get('scene_id')}", f"stage:{stage}"],
            "recommended_route": "Actress/",
            "bg_fingerprint_match": None,
        }

    bg_match = match_studio_background(frames, fp_path=bg_fp_path) if frames else None
    evidence: list[str] = []
    if watermark_conflict:
        evidence.append(f"watermark_conflict:{wm_display}≠{best.get('studio') or '?'}")
    if ocr_res["local_hits"]:
        evidence.extend([f"ocr_local:{x}" for x in ocr_res["local_hits"]])
    if ocr_res["external_hits"]:
        evidence.extend([f"ocr_external:{x}" for x in ocr_res["external_hits"]])
    if ocr_res["domain_hits"]:
        evidence.extend([f"ocr_domain:{x}" for x in ocr_res["domain_hits"]])
    if ocr_res["amateur_hits"]:
        evidence.extend([f"ocr_amateur:{x}" for x in ocr_res["amateur_hits"]])
    if bg_match:
        evidence.append(f"bg_fingerprint:{bg_match['studio_id']}({bg_match['similarity']})")

    # Check collage / miscellaneous layout
    if entry.get("compilation_reason") == "collage_frames" or entry.get("collage_layouts"):
        evidence.append("collage_layout")
        return {
            "provenance_class": "amateur_or_miscellaneous",
            "sub_class": "miscellaneous_fragment",
            "detected_studio": ocr_res["amateur_hits"][0] if ocr_res["amateur_hits"] else (ocr_res["domain_hits"][0] if ocr_res["domain_hits"] else None),
            "confidence": 0.90,
            "watermark_text": wm_display,
            "watermark_conflict": watermark_conflict,
            "evidence": evidence,
            "recommended_route": "My Twitter/业余与零碎/",
            "bg_fingerprint_match": bg_match,
        }

    # Check explicit external commercial watermark
    if ocr_res["external_hits"] and not ocr_res["local_hits"]:
        ext_studio = ocr_res["external_hits"][0]
        return {
            "provenance_class": "external_commercial_studio",
            "sub_class": "external_studio",
            "detected_studio": ext_studio,
            "confidence": 0.90,
            "watermark_text": wm_display,
            "watermark_conflict": watermark_conflict,
            "evidence": evidence,
            "recommended_route": f"My Twitter/外部厂牌/{ext_studio}/",
            "bg_fingerprint_match": bg_match,
        }

    # Check explicit domain watermark (e.g. RoxyRaye.com personal site or unlisted 3rd-party studio)
    if ocr_res["domain_hits"] and not ocr_res["local_hits"]:
        dom = ocr_res["domain_hits"][0]
        if _domain_matches_actor(dom, actor_hints, task_name):
            return {
                "provenance_class": "amateur_or_miscellaneous",
                "sub_class": "creator_site",
                "detected_studio": f"{dom} (个人站)",
                "confidence": 0.92,
                "watermark_text": wm_display or dom,
                "watermark_conflict": watermark_conflict,
                "evidence": evidence,
                "recommended_route": f"My Twitter/个人站与第三方/{dom}/",
                "bg_fingerprint_match": bg_match,
            }
        return {
            "provenance_class": "external_commercial_studio",
            "sub_class": "external_site_domain",
            "detected_studio": dom,
            "confidence": 0.88,
            "watermark_text": wm_display or dom,
            "watermark_conflict": watermark_conflict,
            "evidence": evidence,
            "recommended_route": f"My Twitter/外部厂牌/{dom}/",
            "bg_fingerprint_match": bg_match,
        }

    # Check amateur platform watermark
    if ocr_res["amateur_hits"] and not ocr_res["local_hits"]:
        am_name = ocr_res["amateur_hits"][0]
        return {
            "provenance_class": "amateur_or_miscellaneous",
            "sub_class": "amateur_creator",
            "detected_studio": am_name,
            "confidence": 0.88,
            "watermark_text": wm_display or am_name,
            "watermark_conflict": watermark_conflict,
            "evidence": evidence,
            "recommended_route": "My Twitter/业余与零碎/",
            "bg_fingerprint_match": bg_match,
        }

    # Check strong local studio clues (OCR local hit or high BG fingerprint)
    if ocr_res["local_hits"] or (bg_match and bg_match["similarity"] >= 0.82):
        loc_studio = ocr_res["local_hits"][0] if ocr_res["local_hits"] else bg_match["studio_name"]
        return {
            "provenance_class": "suspected_local_studio",
            "sub_class": "catalog_gap",
            "detected_studio": loc_studio,
            "confidence": 0.82 if ocr_res["local_hits"] else float(bg_match["similarity"]),
            "evidence": evidence,
            "recommended_route": f"trigger_catalog_sync:{loc_studio}",
            "bg_fingerprint_match": bg_match,
        }

    # Ask VLM provenance probe when available
    if vlm_client is not None and getattr(vlm_client, "enabled", False) and frames:
        try:
            probe = vlm_client.judge_provenance(
                task_id=str(task.get("task_id") or entry.get("task_id") or ""),
                frame_paths=frames,
                watermarks=existing_wm + ocr_res["raw_texts"][:4],
                actor_hints=entry.get("actor_hints") or task.get("actor_hints"),
                bg_match=bg_match,
            )
            pclass = probe.get("provenance_class")
            if pclass in {"suspected_local_studio", "external_commercial_studio", "amateur_or_miscellaneous"}:
                det_studio = probe.get("detected_studio")
                evidence.extend([f"vlm_probe:{c}" for c in (probe.get("visual_cues") or [])])
                if probe.get("reason"):
                    evidence.append(f"vlm_reason:{probe['reason']}")
                route = (
                    f"trigger_catalog_sync:{det_studio or 'local'}" if pclass == "suspected_local_studio"
                    else (f"My Twitter/外部厂牌/{det_studio or '未知厂牌'}/" if pclass == "external_commercial_studio" else "My Twitter/业余与零碎/")
                )
                return {
                    "provenance_class": pclass,
                    "sub_class": probe.get("sub_class") or "vlm_classified",
                    "detected_studio": det_studio,
                    "confidence": float(probe.get("confidence") or 0.75),
                    "evidence": evidence,
                    "recommended_route": route,
                    "bg_fingerprint_match": bg_match,
                }
        except Exception:
            pass

    # Fallback based on best local candidate strength
    if best.get("scene_id") and float(best.get("dino_similarity") or 0.0) >= 0.58:
        studio_key = str(best.get("studio") or "").lower()
        loc_name = LOCAL_STUDIOS_10.get(studio_key, best.get("studio") or "Local")
        evidence.append(f"dino_candidate:{best.get('dino_similarity')}")
        return {
            "provenance_class": "suspected_local_studio",
            "sub_class": "catalog_gap",
            "detected_studio": loc_name,
            "confidence": 0.65,
            "evidence": evidence,
            "recommended_route": f"trigger_catalog_sync:{loc_name}",
            "bg_fingerprint_match": bg_match,
        }

    meta_dur = float((task.get("metadata") or {}).get("duration_seconds") or 0)
    sub = "miscellaneous_fragment" if (meta_dur > 0 and meta_dur <= 20) else "amateur_creator"
    if meta_dur > 0 and meta_dur <= 20:
        evidence.append(f"short_clip:{meta_dur}s")
    return {
        "provenance_class": "amateur_or_miscellaneous",
        "sub_class": sub,
        "detected_studio": None,
        "confidence": 0.55,
        "evidence": evidence or ["no_commercial_studio_signal"],
        "recommended_route": "My Twitter/业余与零碎/",
        "bg_fingerprint_match": bg_match,
    }
