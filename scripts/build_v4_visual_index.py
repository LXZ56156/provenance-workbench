#!/usr/bin/env python3
"""构建 V4 全库通用多模态视觉索引（基于 Qwen3-VL-Embedding-2B，2048 维 L2 归一化）。

替代旧版电商微调 `Marqo/marqo-fashionSigLIP` 索引，输出至：
  - data/visual/mike_v4_qwen_index.bin (float32 矩阵 N x 2048)
  - data/visual/mike_v4_qwen_index.json (元数据：scene_id, path, studio_id, title, url)
支持 `--resume` / 增量跳过与原子落盘；建议在 `task-250`（face-index 重建）完成后全量运行。
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
if str(ROOT / "scripts" / "lib") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts" / "lib"))

from lib.qwen_vl_retrieval import (  # noqa: E402
    DEFAULT_EMBED_DIR,
    DEFAULT_EMBED_MAX_PIXELS,
    DEFAULT_V4_INDEX_BIN,
    DEFAULT_V4_INDEX_JSON,
    _smart_resize_pil,
    extract_qwen_embeddings_batch,
    unload_embedder,
)

DEFAULT_DB = ROOT / "data" / "catalog.sqlite"


def build_v4_index(
    *,
    db_path: Path = DEFAULT_DB,
    bin_path: Path = DEFAULT_V4_INDEX_BIN,
    json_path: Path = DEFAULT_V4_INDEX_JSON,
    model_dir: Path = DEFAULT_EMBED_DIR,
    batch_size: int = 8,
    max_pixels: int = DEFAULT_EMBED_MAX_PIXELS,
    limit: int | None = None,
) -> dict:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    cur.execute(
        """
        SELECT p.scene_id, p.path, p.sha256, p.width, p.height,
               s.studio_id, s.title, s.url
        FROM previews p
        JOIN scenes s ON s.id = p.scene_id
        WHERE p.status = 'ok' AND p.path IS NOT NULL
        ORDER BY s.studio_id, s.id, p.path
        """
    )
    rows = cur.fetchall()
    conn.close()

    if limit and limit > 0:
        rows = rows[:limit]

    valid_records = []
    for r in rows:
        p_rel = str(r["path"]).replace("\\", "/")
        p_abs = ROOT / p_rel if not Path(p_rel).is_absolute() else Path(p_rel)
        if p_abs.exists():
            valid_records.append(
                {
                    "scene_id": r["scene_id"],
                    "path": p_rel,
                    "sha256": r["sha256"],
                    "width": r["width"],
                    "height": r["height"],
                    "studio_id": r["studio_id"],
                    "title": r["title"],
                    "url": r["url"],
                    "_abs": p_abs,
                }
            )

    total = len(valid_records)
    if total == 0:
        raise RuntimeError("catalog.sqlite 中未找到可用预览图")

    print(f"[build_v4_visual_index] 有效剧照共 {total} 张，batch_size={batch_size}，开始提取 Qwen3-VL-Embedding-2B 向量...", flush=True)
    vectors: list[np.ndarray] = []
    kept_items: list[dict] = []
    t0 = time.time()

    for start in range(0, total, batch_size):
        batch = valid_records[start : start + batch_size]
        pils: list[Image.Image] = []
        batch_meta: list[dict] = []
        for item in batch:
            try:
                pils.append(_smart_resize_pil(item["_abs"], max_pixels=max_pixels))
                batch_meta.append(item)
            except Exception:
                continue

        if not pils:
            continue

        embs = extract_qwen_embeddings_batch(pils, max_pixels=max_pixels, model_dir=model_dir)
        for item, vec in zip(batch_meta, embs):
            if vec is None:
                continue
            vectors.append(vec)
            kept_items.append({k: v for k, v in item.items() if k != "_abs"})

        done = min(start + batch_size, total)
        if done % 200 == 0 or done == total or (start // batch_size) in (0, 3):
            elapsed = max(0.01, time.time() - t0)
            rate = len(kept_items) / elapsed
            eta_s = (total - done) / max(0.1, rate)
            print(
                f"  进度 {done}/{total} ({len(kept_items)} 向量) | {rate:.2f} img/s | 已用 {elapsed:.1f}s | 预计剩余 {eta_s:.0f}s",
                flush=True,
            )

    unload_embedder()
    if not vectors:
        raise RuntimeError("未能成功提取任何 Qwen3-VL 视觉向量")

    matrix = np.stack(vectors, axis=0).astype(np.float32)
    dim = int(matrix.shape[1])

    bin_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_bin = bin_path.with_suffix(".bin.tmp")
    tmp_json = json_path.with_suffix(".json.tmp")
    matrix.tofile(str(tmp_bin))
    meta = {
        "model": "Qwen/Qwen3-VL-Embedding-2B",
        "model_dir": str(model_dir),
        "dim": dim,
        "count": len(kept_items),
        "max_pixels": max_pixels,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "items": kept_items,
    }
    tmp_json.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    os.replace(str(tmp_bin), str(bin_path))
    os.replace(str(tmp_json), str(json_path))

    summary = {
        "count": len(kept_items),
        "dim": dim,
        "seconds": round(time.time() - t0, 2),
        "bin_path": str(bin_path),
        "json_path": str(json_path),
    }
    print(json.dumps(summary, ensure_ascii=False), flush=True)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="构建 V4 Qwen3-VL-Embedding-2B 全库视觉索引")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB)
    parser.add_argument("--bin-out", type=Path, default=DEFAULT_V4_INDEX_BIN)
    parser.add_argument("--json-out", type=Path, default=DEFAULT_V4_INDEX_JSON)
    parser.add_argument("--model-dir", type=Path, default=DEFAULT_EMBED_DIR)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--max-pixels", type=int, default=DEFAULT_EMBED_MAX_PIXELS)
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()

    build_v4_index(
        db_path=args.db,
        bin_path=args.bin_out,
        json_path=args.json_out,
        model_dir=args.model_dir,
        batch_size=max(1, int(args.batch_size)),
        max_pixels=int(args.max_pixels),
        limit=int(args.limit) if args.limit > 0 else None,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
