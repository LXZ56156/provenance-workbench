#!/usr/bin/env python3
"""V14 Stage 0 离线底库多维解耦索引构建器（增量可续跑，独立落盘 data/visual/v14/）。

严守红线：
- 只读 data/catalog.sqlite，绝不修改数据库与现有 V4 索引；
- 分阶段串行运行（Batch-by-Stage），每阶段跑完立即卸载模型释放显存，峰值 VRAM 严格 < 4.0 GB；
- 支持 --resume 增量跳过已提取项、--stages 按阶段运行、--limit N 冒烟验证。
"""
from __future__ import annotations

import argparse
import io
import json
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any

import faiss
import lmdb
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from lib.scene_decoupler import unload_segmenters
from lib.v14_retrieval_engine import (
    CATALOG_DB_PATH,
    V14_INDEX_DIR,
    compute_studio_bg_idf,
    extract_aliked_features,
    extract_dino_embeddings_batch,
    extract_siglip2_image_embeddings,
    extract_siglip2_text_embeddings,
    get_dino_extractor,
    make_decoupled_pil_images,
    unload_v14_models,
)


def _gpu_peak_mb() -> float:
    try:
        import torch
        if torch.cuda.is_available():
            return round(torch.cuda.max_memory_allocated() / 1024 / 1024, 1)
    except Exception:
        pass
    return 0.0


def _reset_gpu_peak() -> None:
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.reset_peak_memory_stats()
    except Exception:
        pass


def load_catalog_previews(db_path: Path, *, studio: str | None = None, limit: int = 0) -> list[dict[str, Any]]:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        sql = """
            SELECT p.id AS preview_id, p.scene_id, p.path, s.studio_id
            FROM previews p
            JOIN scenes s ON s.id = p.scene_id
            WHERE p.status = 'ok' AND p.path IS NOT NULL AND p.path != ''
        """
        params: list[Any] = []
        if studio:
            sql += " AND LOWER(s.studio_id) = ?"
            params.append(studio.strip().lower())
        sql += " ORDER BY s.studio_id, p.scene_id, p.id"
        if limit > 0:
            sql += f" LIMIT {int(limit)}"
        rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
        valid = []
        for r in rows:
            full_p = ROOT / r["path"] if not Path(r["path"]).is_absolute() else Path(r["path"])
            if full_p.exists():
                r["abs_path"] = str(full_p)
                valid.append(r)
        return valid
    finally:
        conn.close()


def load_catalog_scenes_for_text(db_path: Path, *, studio: str | None = None, limit: int = 0) -> list[dict[str, Any]]:
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        sql = """
            SELECT id AS scene_id, studio_id, title, date, all_actors_json, description
            FROM scenes
        """
        params: list[Any] = []
        if studio:
            sql += " WHERE LOWER(studio_id) = ?"
            params.append(studio.strip().lower())
        sql += " ORDER BY studio_id, id"
        if limit > 0:
            sql += f" LIMIT {int(limit)}"
        out = []
        for r in conn.execute(sql, params).fetchall():
            d = dict(r)
            actors = []
            try:
                raw_a = json.loads(d.get("all_actors_json") or "[]")
                if isinstance(raw_a, list):
                    actors = [str(x) for x in raw_a if x]
            except Exception:
                pass
            text = f"studio: {d.get('studio_id') or ''}. title: {d.get('title') or ''}. cast: {', '.join(actors)}. {d.get('description') or ''}"
            d["search_text"] = " ".join(text.split())[:500]
            out.append(d)
        return out
    finally:
        conn.close()


def _save_faiss_and_meta(
    index_dir: Path,
    stem: str,
    vectors: np.ndarray,
    meta_rows: list[dict[str, Any]],
    extra_meta: dict[str, Any] | None = None,
) -> None:
    index_dir.mkdir(parents=True, exist_ok=True)
    vec32 = np.ascontiguousarray(vectors, dtype=np.float32)
    idx = faiss.IndexFlatIP(vec32.shape[1])
    idx.add(vec32)
    tmp_idx = index_dir / f"{stem}.faiss.tmp"
    final_idx = index_dir / f"{stem}.faiss"
    faiss.write_index(idx, str(tmp_idx))
    tmp_idx.replace(final_idx)

    # 同步保存 FP16 原始向量便于增量 --resume 追加与 IDF 统计
    tmp_npy = index_dir / f"{stem}.fp16.tmp.npy"
    final_npy = index_dir / f"{stem}.fp16.npy"
    np.save(str(tmp_npy), vec32.astype(np.float16))
    tmp_npy.replace(final_npy)

    meta_doc = {
        "schema_version": 1,
        "count": len(meta_rows),
        "dim": int(vec32.shape[1]),
        **(extra_meta or {}),
        "rows": meta_rows,
    }
    tmp_meta = index_dir / f"{stem}_meta.tmp.json"
    final_meta = index_dir / f"{stem}_meta.json"
    tmp_meta.write_text(json.dumps(meta_doc, ensure_ascii=False), encoding="utf-8")
    tmp_meta.replace(final_meta)


def _load_existing_vectors(index_dir: Path, stem: str) -> tuple[dict[str, int], np.ndarray | None, list[dict[str, Any]]]:
    meta_path = index_dir / f"{stem}_meta.json"
    npy_path = index_dir / f"{stem}.fp16.npy"
    if not (meta_path.exists() and npy_path.exists()):
        return {}, None, []
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        rows = meta.get("rows") or []
        arr = np.load(str(npy_path)).astype(np.float32)
        if len(rows) != len(arr):
            return {}, None, []
        key_field = "path" if (rows and "path" in rows[0]) else "scene_id"
        idx_map = {str(r[key_field]): i for i, r in enumerate(rows) if key_field in r}
        return idx_map, arr, rows
    except Exception:
        return {}, None, []


def stage_dinov3_bg(previews: list[dict[str, Any]], index_dir: Path, *, resume: bool, batch_size: int, checkpoint_every: int = 2000) -> dict[str, Any]:
    _reset_gpu_peak()
    t0 = time.time()
    existing_map, existing_arr, existing_rows = _load_existing_vectors(index_dir, "dinov3_bg") if resume else ({}, None, [])
    todo = [r for r in previews if str(r["path"]) not in existing_map]

    _, _, backbone_name = get_dino_extractor("cuda")
    new_vecs: list[np.ndarray] = []
    new_rows: list[dict[str, Any]] = []
    since_ckpt = 0

    def _flush_ckpt() -> tuple[np.ndarray | None, list[dict[str, Any]]]:
        nonlocal existing_arr, existing_rows, new_vecs, new_rows, since_ckpt
        if not new_rows:
            return existing_arr, existing_rows
        merged_rows = list(existing_rows) + new_rows
        merged_vecs = np.vstack([existing_arr] + new_vecs) if existing_arr is not None else np.vstack(new_vecs)
        _save_faiss_and_meta(index_dir, "dinov3_bg", merged_vecs, merged_rows, extra_meta={"backbone": backbone_name})
        existing_arr, existing_rows = merged_vecs, merged_rows
        new_vecs, new_rows, since_ckpt = [], [], 0
        return existing_arr, existing_rows

    total_added = 0
    for i in range(0, len(todo), batch_size):
        chunk = todo[i : i + batch_size]
        bg_imgs = []
        valid_chunk = []
        for r in chunk:
            dec = make_decoupled_pil_images(r["abs_path"])
            if dec is not None:
                bg_imgs.append(dec[1])
                valid_chunk.append(r)
        if bg_imgs:
            vecs = extract_dino_embeddings_batch(bg_imgs, batch_size=batch_size)
            new_vecs.append(vecs)
            for r in valid_chunk:
                new_rows.append({"scene_id": r["scene_id"], "studio": r["studio_id"], "path": r["path"]})
            since_ckpt += len(valid_chunk)
            total_added += len(valid_chunk)
        if since_ckpt >= checkpoint_every:
            _flush_ckpt()
            print(f"[dinov3_bg] checkpoint saved at {len(existing_rows)}/{len(previews)} (peak VRAM: {_gpu_peak_mb()} MB)", flush=True)
        elif (i // batch_size) % 20 == 0:
            print(f"[dinov3_bg] processed {min(i + batch_size, len(todo))}/{len(todo)} (peak VRAM: {_gpu_peak_mb()} MB)", flush=True)

    _flush_ckpt()
    peak = _gpu_peak_mb()
    unload_v14_models()
    unload_segmenters()
    return {"stage": "dinov3_bg", "backbone": backbone_name, "total": len(existing_rows), "added": total_added, "peak_vram_mb": peak, "elapsed_s": round(time.time() - t0, 2)}


def stage_siglip2(previews: list[dict[str, Any]], scenes: list[dict[str, Any]], index_dir: Path, *, resume: bool, batch_size: int, checkpoint_every: int = 2000) -> dict[str, Any]:
    _reset_gpu_peak()
    t0 = time.time()
    # 1) 前景服饰图像向量
    ex_map, ex_arr, ex_rows = _load_existing_vectors(index_dir, "siglip2_outfit") if resume else ({}, None, [])
    todo = [r for r in previews if str(r["path"]) not in ex_map]
    new_vecs: list[np.ndarray] = []
    new_rows: list[dict[str, Any]] = []
    since_ckpt = 0
    total_added = 0

    def _flush_outfit() -> None:
        nonlocal ex_arr, ex_rows, new_vecs, new_rows, since_ckpt
        if not new_rows:
            return
        merged_rows = list(ex_rows) + new_rows
        merged_vecs = np.vstack([ex_arr] + new_vecs) if ex_arr is not None else np.vstack(new_vecs)
        _save_faiss_and_meta(index_dir, "siglip2_outfit", merged_vecs, merged_rows, extra_meta={"model": "google/siglip2-so400m-patch14-384"})
        ex_arr, ex_rows = merged_vecs, merged_rows
        new_vecs, new_rows, since_ckpt = [], [], 0

    for i in range(0, len(todo), batch_size):
        chunk = todo[i : i + batch_size]
        fg_imgs = []
        valid_chunk = []
        for r in chunk:
            dec = make_decoupled_pil_images(r["abs_path"])
            if dec is not None:
                fg_imgs.append(dec[2])
                valid_chunk.append(r)
        if fg_imgs:
            vecs = extract_siglip2_image_embeddings(fg_imgs, batch_size=batch_size)
            new_vecs.append(vecs)
            for r in valid_chunk:
                new_rows.append({"scene_id": r["scene_id"], "studio": r["studio_id"], "path": r["path"]})
            since_ckpt += len(valid_chunk)
            total_added += len(valid_chunk)
        if since_ckpt >= checkpoint_every:
            _flush_outfit()
            print(f"[siglip2_outfit] checkpoint saved at {len(ex_rows)}/{len(previews)} (peak VRAM: {_gpu_peak_mb()} MB)", flush=True)
        elif (i // batch_size) % 20 == 0:
            print(f"[siglip2_outfit] processed {min(i + batch_size, len(todo))}/{len(todo)} (peak VRAM: {_gpu_peak_mb()} MB)", flush=True)

    _flush_outfit()

    # 2) 全库场次跨模态文本向量（打通 17,683 场无图 EvilAngel 召回）
    ex_tmap, ex_tarr, ex_trows = _load_existing_vectors(index_dir, "siglip2_text") if resume else ({}, None, [])
    todo_s = [s for s in scenes if str(s["scene_id"]) not in ex_tmap]
    new_tvecs: list[np.ndarray] = []
    new_trows: list[dict[str, Any]] = []
    t_batch = 64
    for i in range(0, len(todo_s), t_batch):
        chunk = todo_s[i : i + t_batch]
        texts = [s["search_text"] for s in chunk]
        vecs = extract_siglip2_text_embeddings(texts, batch_size=t_batch)
        new_tvecs.append(vecs)
        for s in chunk:
            new_trows.append({"scene_id": s["scene_id"], "studio": s["studio_id"], "title": s["title"]})
        if (i // t_batch) % 20 == 0:
            print(f"[siglip2_text] processed {min(i + t_batch, len(todo_s))}/{len(todo_s)}", flush=True)

    all_trows = list(ex_trows) + new_trows
    if ex_tarr is not None and new_tvecs:
        all_tvecs = np.vstack([ex_tarr] + new_tvecs)
    elif new_tvecs:
        all_tvecs = np.vstack(new_tvecs)
    elif ex_tarr is not None:
        all_tvecs = ex_tarr
    else:
        all_tvecs = np.zeros((0, 1), dtype=np.float32)

    if len(all_trows) > 0:
        _save_faiss_and_meta(index_dir, "siglip2_text", all_tvecs, all_trows, extra_meta={"model": "google/siglip2-so400m-patch14-384"})

    peak = _gpu_peak_mb()
    unload_v14_models()
    unload_segmenters()
    return {
        "stage": "siglip2",
        "outfit_total": len(ex_rows),
        "outfit_added": total_added,
        "text_total": len(all_trows),
        "text_added": len(new_trows),
        "peak_vram_mb": peak,
        "elapsed_s": round(time.time() - t0, 2),
    }


def stage_aliked_cache(previews: list[dict[str, Any]], index_dir: Path, *, resume: bool) -> dict[str, Any]:
    _reset_gpu_peak()
    t0 = time.time()
    cache_dir = index_dir / "aliked_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    # 预分配 16 GB 稀疏映射空间（Windows LMDB 仅按实际写入占用磁盘）
    env = lmdb.open(str(cache_dir), map_size=16 * 1024 * 1024 * 1024)
    added = 0
    skipped = 0
    try:
        for idx, r in enumerate(previews, 1):
            key = str(r["path"]).encode("utf-8")
            if resume:
                with env.begin(write=False) as txn:
                    if txn.get(key) is not None:
                        skipped += 1
                        continue
            feat = extract_aliked_features(r["abs_path"], max_side=640, max_keypoints=1024)
            if feat is None:
                continue
            buf = io.BytesIO()
            np.savez_compressed(
                buf,
                keypoints=feat["keypoints"],
                descriptors=feat["descriptors"],
                scores=feat["scores"],
                image_size=np.asarray(feat["image_size"], dtype=np.int32),
                orig_size=np.asarray(feat["orig_size"], dtype=np.int32),
            )
            with env.begin(write=True) as txn:
                txn.put(key, buf.getvalue())
            added += 1
            if idx % 200 == 0 or idx == len(previews):
                print(f"[aliked_cache] {idx}/{len(previews)} added={added} skipped={skipped} (peak VRAM: {_gpu_peak_mb()} MB)", flush=True)
    finally:
        env.close()
    peak = _gpu_peak_mb()
    unload_v14_models()
    return {"stage": "aliked_cache", "added": added, "skipped": skipped, "peak_vram_mb": peak, "elapsed_s": round(time.time() - t0, 2)}


def stage_studio_idf(index_dir: Path) -> dict[str, Any]:
    t0 = time.time()
    _, arr, rows = _load_existing_vectors(index_dir, "dinov3_bg")
    if arr is None or not rows:
        return {"stage": "studio_idf", "status": "skipped_no_dinov3_bg"}
    sids = [str(r["scene_id"]) for r in rows]
    studios = [str(r.get("studio") or "") for r in rows]
    idf_map = compute_studio_bg_idf(arr, sids, studios, sim_threshold=0.82, trap_min_scenes=15)
    traps = sum(1 for v in idf_map.values() if v.get("shared_studio_set"))
    out_doc = {
        "schema_version": 1,
        "sim_threshold": 0.82,
        "trap_min_scenes": 15,
        "total_scenes": len(idf_map),
        "shared_studio_set_count": traps,
        "scenes": idf_map,
    }
    tmp = index_dir / "studio_bg_idf.tmp.json"
    final = index_dir / "studio_bg_idf.json"
    tmp.write_text(json.dumps(out_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(final)
    return {"stage": "studio_idf", "total_scenes": len(idf_map), "shared_studio_sets": traps, "elapsed_s": round(time.time() - t0, 2)}


def main() -> int:
    parser = argparse.ArgumentParser(description="构建 V14 离线多维解耦视觉索引（data/visual/v14/）")
    parser.add_argument("--db", type=Path, default=CATALOG_DB_PATH)
    parser.add_argument("--out-dir", type=Path, default=V14_INDEX_DIR)
    parser.add_argument("--stages", default="dinov3,siglip2,aliked,idf", help="逗号分隔的构建阶段")
    parser.add_argument("--studio", default=None, help="可选：仅处理指定厂牌")
    parser.add_argument("--limit", type=int, default=0, help="可选：仅处理前 N 条（冒烟测试）")
    parser.add_argument("--batch-size", type=int, default=12)
    parser.add_argument("--resume", action="store_true", help="增量续跑，跳过已提取记录")
    args = parser.parse_args()

    stages = [s.strip().lower() for s in args.stages.split(",") if s.strip()]
    previews = load_catalog_previews(args.db, studio=args.studio, limit=args.limit)
    scenes = load_catalog_scenes_for_text(args.db, studio=args.studio, limit=args.limit)
    print(f"[build_v14_index] previews={len(previews)}, scenes={len(scenes)}, stages={stages}, out={args.out_dir}", flush=True)

    summary: list[dict[str, Any]] = []
    if "dinov3" in stages:
        summary.append(stage_dinov3_bg(previews, args.out_dir, resume=args.resume, batch_size=args.batch_size))
    if "siglip2" in stages:
        summary.append(stage_siglip2(previews, scenes, args.out_dir, resume=args.resume, batch_size=args.batch_size))
    if "aliked" in stages:
        summary.append(stage_aliked_cache(previews, args.out_dir, resume=args.resume))
    if "idf" in stages:
        summary.append(stage_studio_idf(args.out_dir))

    print(json.dumps({"ok": True, "summary": summary}, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
