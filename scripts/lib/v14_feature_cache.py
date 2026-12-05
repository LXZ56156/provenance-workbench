#!/usr/bin/env python3
"""V14 确定性特征指纹缓存仓库（SQLite WAL）。

按 `(frame_key, mtime_ns, size_bytes, kind, version)` 持久化压缩存储：
- `seg_masks`: SegFormer + U2Net 人物/服饰/背景掩码（packbits + zlib，单帧 ~5-12 KB，100% 无损）；
- `qwen3_vl_emb`: Qwen3-VL-Embedding 向量（float32 raw bytes）；
- `dinov3_bg_emb`: DINOv3 去人纯背景向量；
- `siglip2_fg_emb`: SigLIP2 纯服饰前景向量；
- `geom_pair`: 几何匹配对结果 JSON。

核心收益：
1. Stage 1 独立子进程算完所有掩码写入缓存后退出（ONNX CUDA Commit 归零），后续 Stage 2b/2c/3
   读取掩码 100% 命中缓存、0 次加载 ONNX 会话，彻底根除 ONNX 反复销毁重建导致的 0xC0000005；
2. 后续调整融合权重、Conformal 阈值或重跑 VLM 法庭时，视觉/几何前置特征 100% 秒级复用。
"""
from __future__ import annotations

import json
import sqlite3
import threading
import zlib
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CACHE_DB = ROOT / "data" / "visual" / "v14" / "feature_cache.sqlite"

_LOCAL = threading.local()


def _normalize_path(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def frame_fingerprint(path: str | Path) -> tuple[str, int, int] | None:
    """返回 (normalized_abs_path, mtime_ns, size_bytes)；文件不存在返回 None。"""
    p = _normalize_path(path)
    try:
        st = p.stat()
        key = str(p.resolve()).replace("\\", "/")
        return key, int(st.st_mtime_ns), int(st.st_size)
    except OSError:
        return None


def _get_conn(db_path: Path | None = None) -> sqlite3.Connection:
    target = str((db_path or DEFAULT_CACHE_DB).resolve())
    conns: dict[str, sqlite3.Connection] = getattr(_LOCAL, "conns", {})
    conn = conns.get(target)
    if conn is not None:
        return conn
    Path(target).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(target, timeout=30.0)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS features (
            frame_key TEXT NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            meta_json TEXT NOT NULL,
            blob BLOB NOT NULL,
            PRIMARY KEY (frame_key, kind, version)
        );
        CREATE TABLE IF NOT EXISTS kv_json (
            cache_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY (cache_key, kind, version)
        );
        """
    )
    conn.commit()
    conns[target] = conn
    _LOCAL.conns = conns
    return conn


def get_cached_masks(
    img_path: str | Path,
    *,
    version: str = "segformer_u2net_v1",
    db_path: Path | None = None,
) -> dict[str, Any] | None:
    fp = frame_fingerprint(img_path)
    if fp is None:
        return None
    key, mtime_ns, size_bytes = fp
    try:
        conn = _get_conn(db_path)
        row = conn.execute(
            "SELECT mtime_ns, size_bytes, meta_json, blob FROM features "
            "WHERE frame_key=? AND kind='seg_masks' AND version=?",
            (key, version),
        ).fetchone()
        if row is None or int(row[0]) != mtime_ns or int(row[1]) != size_bytes:
            return None
        meta = json.loads(row[2])
        h, w = int(meta["h"]), int(meta["w"])
        p_len = int(meta["p_len"])
        raw = zlib.decompress(row[3])
        n_bits = h * w
        p_packed = np.frombuffer(raw[:p_len], dtype=np.uint8)
        g_packed = np.frombuffer(raw[p_len:], dtype=np.uint8)
        person_mask = np.unpackbits(p_packed)[:n_bits].reshape((h, w)).astype(bool)
        garment_mask = np.unpackbits(g_packed)[:n_bits].reshape((h, w)).astype(bool)
        return {
            "shape": (h, w),
            "person_mask": person_mask,
            "garment_mask": garment_mask,
            "bg_mask": ~person_mask,
            "fg_ratio": float(meta["fg_ratio"]),
            "garment_ratio": float(meta["garment_ratio"]),
        }
    except Exception:
        return None


def put_cached_masks(
    img_path: str | Path,
    masks: dict[str, Any],
    *,
    version: str = "segformer_u2net_v1",
    db_path: Path | None = None,
) -> bool:
    fp = frame_fingerprint(img_path)
    if fp is None or masks is None:
        return False
    key, mtime_ns, size_bytes = fp
    try:
        h, w = int(masks["shape"][0]), int(masks["shape"][1])
        p_bytes = np.packbits(np.asarray(masks["person_mask"], dtype=np.uint8).ravel()).tobytes()
        g_bytes = np.packbits(np.asarray(masks["garment_mask"], dtype=np.uint8).ravel()).tobytes()
        blob = zlib.compress(p_bytes + g_bytes, level=3)
        meta = json.dumps(
            {
                "h": h,
                "w": w,
                "p_len": len(p_bytes),
                "fg_ratio": float(masks.get("fg_ratio", 0.0)),
                "garment_ratio": float(masks.get("garment_ratio", 0.0)),
            }
        )
        conn = _get_conn(db_path)
        conn.execute(
            "INSERT INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
            "VALUES (?, ?, ?, 'seg_masks', ?, ?, ?) "
            "ON CONFLICT(frame_key, kind, version) DO UPDATE SET "
            "mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes, "
            "meta_json=excluded.meta_json, blob=excluded.blob",
            (key, mtime_ns, size_bytes, version, meta, sqlite3.Binary(blob)),
        )
        conn.commit()
        return True
    except Exception:
        return False


def get_cached_embedding(
    img_path: str | Path,
    *,
    kind: str,
    version: str = "v1",
    db_path: Path | None = None,
) -> np.ndarray | None:
    fp = frame_fingerprint(img_path)
    if fp is None:
        return None
    key, mtime_ns, size_bytes = fp
    try:
        conn = _get_conn(db_path)
        row = conn.execute(
            "SELECT mtime_ns, size_bytes, meta_json, blob FROM features "
            "WHERE frame_key=? AND kind=? AND version=?",
            (key, kind, version),
        ).fetchone()
        if row is None or int(row[0]) != mtime_ns or int(row[1]) != size_bytes:
            return None
        meta = json.loads(row[2])
        dtype = np.dtype(meta.get("dtype", "float32"))
        shape = tuple(int(x) for x in meta["shape"])
        return np.frombuffer(row[3], dtype=dtype).reshape(shape).copy()
    except Exception:
        return None


def put_cached_embedding(
    img_path: str | Path,
    vec: np.ndarray,
    *,
    kind: str,
    version: str = "v1",
    db_path: Path | None = None,
) -> bool:
    fp = frame_fingerprint(img_path)
    if fp is None or vec is None:
        return False
    key, mtime_ns, size_bytes = fp
    try:
        arr = np.ascontiguousarray(vec, dtype=np.float32)
        meta = json.dumps({"dtype": "float32", "shape": list(arr.shape)})
        conn = _get_conn(db_path)
        conn.execute(
            "INSERT INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
            "VALUES (?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(frame_key, kind, version) DO UPDATE SET "
            "mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes, "
            "meta_json=excluded.meta_json, blob=excluded.blob",
            (key, mtime_ns, size_bytes, kind, version, meta, sqlite3.Binary(arr.tobytes())),
        )
        conn.commit()
        return True
    except Exception:
        return False


def get_cached_json(
    cache_key: str,
    *,
    kind: str,
    version: str = "v1",
    db_path: Path | None = None,
) -> Any:
    try:
        conn = _get_conn(db_path)
        row = conn.execute(
            "SELECT payload_json FROM kv_json WHERE cache_key=? AND kind=? AND version=?",
            (cache_key, kind, version),
        ).fetchone()
        return json.loads(row[0]) if row is not None else None
    except Exception:
        return None


def put_cached_json(
    cache_key: str,
    payload: Any,
    *,
    kind: str,
    version: str = "v1",
    db_path: Path | None = None,
) -> bool:
    try:
        conn = _get_conn(db_path)
        conn.execute(
            "INSERT INTO kv_json(cache_key, kind, version, payload_json) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(cache_key, kind, version) DO UPDATE SET payload_json=excluded.payload_json",
            (cache_key, kind, version, json.dumps(payload, ensure_ascii=False)),
        )
        conn.commit()
        return True
    except Exception:
        return False
