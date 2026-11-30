#!/usr/bin/env python3
"""Incremental updater for V4 Qwen3-VL-Embedding-2B visual index and face-index.

Scans data/catalog.sqlite for newly added `previews` rows (status='ok') not yet
present in data/visual/mike_v4_qwen_index.json or data/face-index/<studio>.npz,
computes embeddings only for the new stills, and atomically appends them.
Zero full-index rebuild required.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from typing import Callable

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
if str(ROOT / "scripts" / "lib") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts" / "lib"))

from gpu_lease import DEFAULT_LEASE_FILE, GpuLease  # noqa: E402
from qwen_vl_retrieval import (  # noqa: E402
    DEFAULT_EMBED_DIR,
    DEFAULT_EMBED_MAX_PIXELS,
    DEFAULT_V4_INDEX_BIN,
    DEFAULT_V4_INDEX_JSON,
    _smart_resize_pil,
    extract_qwen_embeddings_batch,
    is_qwen_embed_available,
    unload_embedder,
)

DEFAULT_DB = ROOT / "data" / "catalog.sqlite"
DEFAULT_FACE_DIR = ROOT / "data" / "face-index"
FACE_STUDIOS = ["trueanal", "analonly", "allanal", "nympho", "swallowed", "pervcity", "evilangel", "julesjordan", "bangbros", "dirtyauditions"]
KNOWN_MALE_PERFORMERS = {
    "mike adriano", "mick blue", "manuel ferrara", "james deen", "johnny sins",
    "mark wood", "toni ribas", "ramon nomar", "steve holmes", "alex legend",
    "chris strokes", "eric everhard", "kieran lee", "logan long", "danny mountain",
    "charles dera", "seth gamble", "van wylde", "king noire", "rocco siffredi",
    "nacho vidal", "tommy pistol", "quinton james", "jordan ash", "alex mack", "jmac",
}


def _resolve_scene_models(cast_list: list[str]) -> list[str]:
    if not cast_list:
        return []
    if len(cast_list) == 1:
        return cast_list
    females = [name for name in cast_list if name.strip().lower() not in KNOWN_MALE_PERFORMERS]
    return females if females else cast_list


def _load_face_helper():
    spec = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def update_qwen_index_incremental(
    *,
    db_path: Path = DEFAULT_DB,
    bin_path: Path = DEFAULT_V4_INDEX_BIN,
    json_path: Path = DEFAULT_V4_INDEX_JSON,
    model_dir: Path = DEFAULT_EMBED_DIR,
    studios: list[str] | None = None,
    batch_size: int = 8,
    max_pixels: int = DEFAULT_EMBED_MAX_PIXELS,
    dry_run: bool = False,
    embed_fn: Callable[[list[Image.Image]], list[np.ndarray | None]] | None = None,
    lease_file: Path = DEFAULT_LEASE_FILE,
) -> dict:
    t0 = time.time()
    existing_items: list[dict] = []
    existing_matrix: np.ndarray | None = None
    existing_keys: set[tuple[str, str]] = set()
    dim = 2048

    if bin_path.exists() and json_path.exists():
        meta = json.loads(json_path.read_text(encoding="utf-8"))
        existing_items = list(meta.get("items") or [])
        dim = int(meta.get("dim") or 2048)
        if existing_items:
            existing_matrix = np.memmap(str(bin_path), dtype=np.float32, mode="r", shape=(len(existing_items), dim))
        for item in existing_items:
            existing_keys.add((str(item.get("scene_id") or ""), str(item.get("path") or "").replace("\\", "/")))

    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    rows = conn.execute("""
        SELECT p.scene_id, p.path, p.sha256, p.width, p.height,
               s.studio_id, s.title, s.url
        FROM previews p
        JOIN scenes s ON s.id = p.scene_id
        WHERE p.status = 'ok' AND p.path IS NOT NULL
        ORDER BY s.studio_id, s.id, p.path
    """).fetchall()
    conn.close()

    studio_filter = {s.strip().lower() for s in (studios or []) if str(s).strip()}
    pending = []
    for r in rows:
        if studio_filter and str(r["studio_id"] or "").lower() not in studio_filter:
            continue
        p_rel = str(r["path"]).replace("\\", "/")
        key = (str(r["scene_id"]), p_rel)
        if key in existing_keys:
            continue
        p_abs = ROOT / p_rel if not Path(p_rel).is_absolute() else Path(p_rel)
        if not p_abs.exists():
            continue
        pending.append({
            "scene_id": r["scene_id"],
            "path": p_rel,
            "sha256": r["sha256"],
            "width": r["width"],
            "height": r["height"],
            "studio_id": r["studio_id"],
            "title": r["title"],
            "url": r["url"],
            "_abs": p_abs,
        })

    if not pending:
        return {
            "updated": False,
            "added_qwen": 0,
            "total_qwen": len(existing_items),
            "elapsed_s": round(time.time() - t0, 2),
        }
    if dry_run:
        return {
            "updated": False,
            "dry_run": True,
            "pending_qwen": len(pending),
            "total_qwen": len(existing_items),
            "elapsed_s": round(time.time() - t0, 2),
        }

    if embed_fn is None and not is_qwen_embed_available(model_dir=model_dir):
        raise FileNotFoundError(f"Qwen3-VL-Embedding 模型目录不存在: {model_dir}")

    new_vectors: list[np.ndarray] = []
    new_items: list[dict] = []

    with GpuLease("update_visual_index_incremental", "qwen_embed", lease_file=lease_file):
        try:
            for start in range(0, len(pending), batch_size):
                chunk = pending[start : start + batch_size]
                pils: list[Image.Image] = []
                meta_chunk: list[dict] = []
                for item in chunk:
                    try:
                        pils.append(_smart_resize_pil(item["_abs"], max_pixels=max_pixels))
                        meta_chunk.append(item)
                    except Exception:
                        continue
                if not pils:
                    continue
                embs = (
                    embed_fn(pils)
                    if embed_fn is not None
                    else extract_qwen_embeddings_batch(pils, max_pixels=max_pixels, model_dir=model_dir)
                )
                for item, vec in zip(meta_chunk, embs):
                    if vec is None:
                        continue
                    new_vectors.append(np.asarray(vec, dtype=np.float32))
                    new_items.append({k: v for k, v in item.items() if k != "_abs"})
        finally:
            if embed_fn is None:
                unload_embedder()

    if not new_vectors:
        return {
            "updated": False,
            "added_qwen": 0,
            "total_qwen": len(existing_items),
            "elapsed_s": round(time.time() - t0, 2),
        }

    new_mat = np.stack(new_vectors, axis=0).astype(np.float32)
    dim = int(new_mat.shape[1])
    if existing_matrix is not None and len(existing_items) > 0:
        combined_mat = np.vstack([np.array(existing_matrix, dtype=np.float32), new_mat])
        combined_items = existing_items + new_items
        try:
            existing_matrix._mmap.close()
        except Exception:
            pass
        del existing_matrix
    else:
        combined_mat = new_mat
        combined_items = new_items

    bin_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_bin = bin_path.with_name(f"{bin_path.name}.tmp-{os.getpid()}")
    tmp_json = json_path.with_name(f"{json_path.name}.tmp-{os.getpid()}")
    combined_mat.tofile(str(tmp_bin))
    meta_out = {
        "model": "Qwen/Qwen3-VL-Embedding-2B",
        "model_dir": str(model_dir),
        "dim": dim,
        "count": len(combined_items),
        "max_pixels": max_pixels,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "items": combined_items,
    }
    tmp_json.write_text(json.dumps(meta_out, ensure_ascii=False), encoding="utf-8")
    os.replace(str(tmp_bin), str(bin_path))
    os.replace(str(tmp_json), str(json_path))

    return {
        "updated": True,
        "added_qwen": len(new_items),
        "total_qwen": len(combined_items),
        "dim": dim,
        "elapsed_s": round(time.time() - t0, 2),
    }


def update_face_index_incremental(
    *,
    db_path: Path = DEFAULT_DB,
    face_dir: Path = DEFAULT_FACE_DIR,
    studios: list[str] | None = None,
    min_face_score: float = 0.55,
    min_face_size: float = 48.0,
    min_preview_width: float = 160.0,
    dry_run: bool = False,
    face_extract_fn: Callable[[Path], list[dict]] | None = None,
    lease_file: Path = DEFAULT_LEASE_FILE,
) -> dict:
    t0 = time.time()
    target_studios = studios or FACE_STUDIOS
    face_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)

    studio_pending: dict[str, list[tuple]] = {}
    studio_existing: dict[str, dict] = {}
    total_pending = 0

    for studio in target_studios:
        npz_path = face_dir / f"{studio}.npz"
        existing_paths: set[str] = set()
        if npz_path.exists():
            try:
                with np.load(npz_path, allow_pickle=False) as data:
                    studio_existing[studio] = {
                        "vectors": np.array(data["vectors"], dtype=np.float32),
                        "scene_ids": list(data["scene_ids"].tolist()),
                        "models": list(data["models"].tolist()),
                        "paths": list(data["paths"].tolist()),
                        "genders": list(data["genders"].tolist()),
                    }
                existing_paths = {str(p).replace("\\", "/") for p in studio_existing[studio]["paths"]}
            except Exception:
                studio_existing[studio] = {"vectors": np.zeros((0, 512), dtype=np.float32), "scene_ids": [], "models": [], "paths": [], "genders": []}
        else:
            studio_existing[studio] = {"vectors": np.zeros((0, 512), dtype=np.float32), "scene_ids": [], "models": [], "paths": [], "genders": []}

        rows = conn.execute("""
            SELECT p.scene_id, p.path, s.models_json, p.width
            FROM previews p
            JOIN scenes s ON s.id = p.scene_id
            WHERE s.studio_id = ? AND p.status = 'ok' AND p.path IS NOT NULL
              AND (p.width IS NULL OR p.width >= ?)
        """, (studio, min_preview_width)).fetchall()

        pending_rows = []
        for scene_id, p_path, model_json, db_width in rows:
            rel = str(p_path).replace("\\", "/")
            if rel in existing_paths:
                continue
            abs_p = ROOT / rel if not Path(rel).is_absolute() else Path(rel)
            if not abs_p.exists():
                continue
            pending_rows.append((scene_id, rel, model_json, db_width, abs_p))
        if pending_rows:
            studio_pending[studio] = pending_rows
            total_pending += len(pending_rows)

    conn.close()
    if total_pending == 0:
        return {"updated": False, "added_faces": 0, "by_studio": {}, "elapsed_s": round(time.time() - t0, 2)}
    if dry_run:
        return {
            "updated": False,
            "dry_run": True,
            "pending_previews": total_pending,
            "by_studio": {k: len(v) for k, v in studio_pending.items()},
            "elapsed_s": round(time.time() - t0, 2),
        }

    added_total = 0
    by_studio: dict[str, int] = {}

    with GpuLease("update_visual_index_incremental", "face_index", lease_file=lease_file):
        face_mod = None
        app = None
        if face_extract_fn is None:
            face_mod = _load_face_helper()
            app = face_mod.load_app()

        for studio, rows in studio_pending.items():
            ex = studio_existing[studio]
            new_vecs: list[list[float]] = []
            new_sids: list[str] = []
            new_models: list[str] = []
            new_paths: list[str] = []
            new_genders: list[int] = []

            for scene_id, rel, model_json, db_width, abs_p in rows:
                if db_width is None and face_extract_fn is None:
                    img_probe = cv2.imread(str(abs_p))
                    if img_probe is None or img_probe.shape[1] < min_preview_width:
                        continue
                items = (
                    face_extract_fn(abs_p)
                    if face_extract_fn is not None
                    else face_mod.faces_for(app, abs_p, min_face_score, min_face_size)
                )
                for item in items:
                    emb = item.get("embedding")
                    if not emb:
                        continue
                    new_vecs.append(emb)
                    new_sids.append(scene_id)
                    try:
                        cast = [name for name in json.loads(model_json or "[]") if str(name).strip()]
                    except (TypeError, ValueError):
                        cast = []
                    new_models.append(json.dumps(_resolve_scene_models(cast), ensure_ascii=False))
                    new_paths.append(rel)
                    g = item.get("gender")
                    new_genders.append(-1 if g is None else int(g))

            if new_vecs:
                new_mat = np.asarray(new_vecs, dtype=np.float32)
                base_mat = ex["vectors"]
                merged_mat = np.vstack([base_mat, new_mat]) if len(base_mat) > 0 else new_mat
                merged_sids = ex["scene_ids"] + new_sids
                merged_models = ex["models"] + new_models
                merged_paths = ex["paths"] + new_paths
                merged_genders = ex["genders"] + new_genders

                out_npz = face_dir / f"{studio}.npz"
                tmp_npz = face_dir / f"{studio}.tmp-{os.getpid()}.npz"
                np.savez_compressed(
                    tmp_npz,
                    vectors=merged_mat,
                    scene_ids=np.array(merged_sids),
                    models=np.array(merged_models),
                    paths=np.array(merged_paths),
                    genders=np.asarray(merged_genders, dtype=np.int8),
                )
                os.replace(tmp_npz, out_npz)
                added_total += len(new_vecs)
                by_studio[studio] = len(new_vecs)

        try:
            from visual_identity import unload_face_app
            unload_face_app()
        except Exception:
            pass

    return {
        "updated": added_total > 0,
        "added_faces": added_total,
        "by_studio": by_studio,
        "elapsed_s": round(time.time() - t0, 2),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Incremental Qwen3-VL + Face visual index updater")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--bin", type=Path, default=DEFAULT_V4_INDEX_BIN)
    parser.add_argument("--json-meta", type=Path, default=DEFAULT_V4_INDEX_JSON)
    parser.add_argument("--face-dir", type=Path, default=DEFAULT_FACE_DIR)
    parser.add_argument("--studios", default="")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--skip-qwen", action="store_true")
    parser.add_argument("--skip-face", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    studios = [s.strip() for s in args.studios.split(",") if s.strip()] if args.studios else None
    summary: dict = {"ok": True}
    if not args.skip_qwen:
        summary["qwen"] = update_qwen_index_incremental(
            db_path=args.db,
            bin_path=args.bin,
            json_path=args.json_meta,
            studios=studios,
            batch_size=max(1, args.batch_size),
            dry_run=args.dry_run,
        )
    if not args.skip_face:
        summary["face"] = update_face_index_incremental(
            db_path=args.db,
            face_dir=args.face_dir,
            studios=studios,
            dry_run=args.dry_run,
        )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
