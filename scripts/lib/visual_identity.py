"""Direct frame-to-preview identity and scene embeddings.

Both signals compare the task's own frames with a candidate's preview images,
so they do not depend on the contaminated actor-name index:

- face: InsightFace cosine between the best face pair (identity)
- DINO: DINOv2 cosine between the best global pair (scene/outfit context)

Prefers CUDAExecutionProvider when available, with automatic CPU fallback.
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

try:
    from .memory_guard import bounded_dict_put
    from .onnx_runtime import extract_face_records, get_shared_face_app
except ImportError:
    from memory_guard import bounded_dict_put  # type: ignore
    from onnx_runtime import extract_face_records, get_shared_face_app  # type: ignore

ROOT = Path(__file__).resolve().parents[2]
DINO_MODEL = ROOT / "models/dinov2-base/model.onnx"
FACE_CACHE: dict[str, list[np.ndarray]] = {}
FACE_REC_CACHE: dict[str, list[dict]] = {}
DINO_CACHE: dict[str, np.ndarray | None] = {}
_FACE_APP = None
_FACE_FAILED = False


def _face_app():
    global _FACE_APP, _FACE_FAILED
    if _FACE_APP is None and not _FACE_FAILED:
        app = get_shared_face_app(ROOT / "models/insightface")
        if app is None:
            _FACE_FAILED = True
        else:
            _FACE_APP = app
    return _FACE_APP


def unload_face_app() -> None:
    """释放模块级 InsightFace CUDA 实例缓存，腾空显存给 Reranker / VLM。"""
    global _FACE_APP, _FACE_FAILED
    _FACE_APP = None
    _FACE_FAILED = False
    try:
        from .onnx_runtime import clear_shared_face_apps
        clear_shared_face_apps()
    except Exception:
        pass


def face_records(path: str | Path, *, prefer_female: bool = False) -> list[dict]:
    """提取带性别、关键点与 512 维归一向量的完整人脸记录。"""
    key = f"{Path(path).resolve()}|pf={int(prefer_female)}"
    if key in FACE_REC_CACHE:
        return FACE_REC_CACHE[key]
    app = _face_app()
    if app is None:
        FACE_REC_CACHE[key] = []
        return []
    image = cv2.imread(str(Path(path).resolve()))
    if image is None:
        FACE_REC_CACHE[key] = []
        return []
    recs = extract_face_records(
        app, image, min_score=0.45, min_size=24.0, prefer_female=prefer_female
    )
    if len(FACE_REC_CACHE) > 500 or key not in FACE_REC_CACHE:
        return bounded_dict_put(FACE_REC_CACHE, key, recs, max_entries=500)
    return bounded_dict_put(FACE_REC_CACHE, key, recs, max_entries=500)


def face_vectors(path: str | Path, *, prefer_female: bool = False) -> list[np.ndarray]:
    key = str(Path(path).resolve())
    if not prefer_female and key in FACE_CACHE:
        return FACE_CACHE[key]
    recs = face_records(path, prefer_female=prefer_female)
    vectors = [r["embedding"].astype(np.float64) for r in recs if r.get("embedding") is not None]
    if not prefer_female:
        bounded_dict_put(FACE_CACHE, key, vectors, max_entries=500)
    return vectors


def compute_frontal_symmetry(kps) -> float:
    """Estimate frontal symmetry in [0, 1] from 5 facial landmarks (L-eye, R-eye, nose, L-mouth, R-mouth)."""
    if kps is None:
        return 0.5
    try:
        pts = np.asarray(kps, dtype=np.float32)
        if pts.shape[0] < 3:
            return 0.5
        le, re_pt, nose = pts[0][:2], pts[1][:2], pts[2][:2]
        eye_dist = float(np.linalg.norm(re_pt - le))
        if eye_dist < 1e-3:
            return 0.3
        d_left = float(np.linalg.norm(nose - le))
        d_right = float(np.linalg.norm(nose - re_pt))
        ratio = min(d_left, d_right) / max(d_left, d_right, 1e-3)
        eye_mid_x = float((le[0] + re_pt[0]) * 0.5)
        horiz_offset = abs(float(nose[0]) - eye_mid_x) / eye_dist
        score = ratio * max(0.0, 1.0 - horiz_offset)
        return round(max(0.0, min(1.0, score)), 4)
    except Exception:
        return 0.5


def cluster_target_face_proxies(
    frames: list[str | Path],
    *,
    prefer_female: bool = True,
    cos_threshold: float = 0.52,
    top_per_cluster: int = 2,
) -> list[np.ndarray]:
    """Cluster detected faces across all frames and pick top-quality frontal proxies per identity."""
    entries: list[dict] = []
    for f in frames:
        p = Path(f)
        abs_p = p if p.is_absolute() else (ROOT / p)
        if not abs_p.exists():
            continue
        for rec in face_records(abs_p, prefer_female=prefer_female):
            emb = rec.get("embedding")
            if emb is None:
                continue
            det = float(rec.get("det_score") or 0.5)
            sym = compute_frontal_symmetry(rec.get("kps"))
            bio_quality = det * (0.5 + 0.5 * sym)
            entries.append({
                "emb": np.asarray(emb, dtype=np.float64),
                "quality": bio_quality,
                "frame": str(f),
            })
    if not entries:
        return []

    n = len(entries)
    visited = [False] * n
    clusters: list[list[dict]] = []
    for i in range(n):
        if visited[i]:
            continue
        visited[i] = True
        queue = [i]
        comp = [entries[i]]
        while queue:
            cur = queue.pop(0)
            for j in range(n):
                if visited[j]:
                    continue
                if float(entries[cur]["emb"] @ entries[j]["emb"]) >= cos_threshold:
                    visited[j] = True
                    queue.append(j)
                    comp.append(entries[j])
        clusters.append(comp)

    proxies: list[np.ndarray] = []
    for comp in clusters:
        comp.sort(key=lambda item: item["quality"], reverse=True)
        for chosen in comp[:max(1, top_per_cluster)]:
            proxies.append(chosen["emb"])
    return proxies


def dino_vector(path: str | Path) -> np.ndarray | None:
    key = str(Path(path).resolve())
    if key in DINO_CACHE:
        return DINO_CACHE[key]
    if not DINO_MODEL.exists():
        return bounded_dict_put(DINO_CACHE, key, None, max_entries=500)
    try:
        from .visual_features import dino_embedding
        vector = dino_embedding(key, str(DINO_MODEL))
    except Exception:
        vector = None
    return bounded_dict_put(DINO_CACHE, key, vector, max_entries=500)


def identity_signals(frames: list[str | Path], previews: list[str | Path]) -> dict:
    frame_faces = [vector for frame in frames for vector in face_vectors(frame)]
    preview_faces = [vector for preview in previews for vector in face_vectors(preview)]
    face_best = (max(float(a @ b) for a in frame_faces for b in preview_faces)
                 if frame_faces and preview_faces else None)
    frame_dino = [vector for frame in frames if (vector := dino_vector(frame)) is not None]
    preview_dino = [vector for preview in previews if (vector := dino_vector(preview)) is not None]
    dino_best = (max(float(a @ b) for a in frame_dino for b in preview_dino)
                 if frame_dino and preview_dino else None)
    return {
        "face_best": round(face_best, 4) if face_best is not None else None,
        "face_frames": len(frame_faces),
        "face_previews": len(preview_faces),
        "dino_best": round(dino_best, 4) if dino_best is not None else None,
    }
