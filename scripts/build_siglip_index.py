#!/usr/bin/env python3
"""Build and query local SigLIP 768-dim visual index for Mike previews.

Offline, zero-network, GPU-accelerated (RTX 4060 CUDA) indexer for 14,700+ previews.
Outputs:
  - data/visual/mike_previews_index.bin (flat float32 binary matrix, ~42MB)
  - data/visual/mike_previews_index.json (metadata list: scene_id, path, studio_id)

Sub-5ms latency for Top-20 cosine similarity search.
"""
from __future__ import annotations

# 缓存/临时目录重定向必须在 torch/insightface/cv2 之前生效。
import sys as _cache_sys
from pathlib import Path as _CachePath

_cache_root = _CachePath(__file__).resolve().parents[1]
if str(_cache_root / "scripts") not in _cache_sys.path:
    _cache_sys.path.insert(0, str(_cache_root / "scripts"))
from lib.cache_paths import configure_cache_env as _configure_cache_env  # noqa: E402

_configure_cache_env()

import argparse
import json
import os
import sqlite3
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torchvision.transforms as T
from PIL import Image
from safetensors import safe_open

ROOT = Path(__file__).resolve().parents[1]
HF_HOME = Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface"))
WEIGHTS_PATH = HF_HOME / "hub" / "models--Marqo--marqo-fashionSigLIP" / "snapshots" / "c56244cc94f92419e8369fa71efdaf403b124ce8" / "open_clip_model.safetensors"
DEFAULT_BIN = ROOT / "data" / "visual" / "mike_previews_index.bin"
DEFAULT_JSON = ROOT / "data" / "visual" / "mike_previews_index.json"
DEFAULT_DB = ROOT / "data" / "catalog.sqlite"

_MODEL = None
_DEVICE = None
_TRANSFORM = None
_INDEX_MATRIX = None
_INDEX_ITEMS = None


def get_device() -> torch.device:
    global _DEVICE
    if _DEVICE is None:
        _DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    return _DEVICE


def get_siglip_extractor():
    """Lazy load offline SigLIP model."""
    global _MODEL, _TRANSFORM
    if _MODEL is None:
        import timm
        device = get_device()
        model = timm.create_model('vit_base_patch16_siglip_224', pretrained=False, num_classes=0)
        state_dict = {}
        with safe_open(str(WEIGHTS_PATH), framework="pt", device="cpu") as f:
            for k in f.keys():
                if k.startswith("visual.trunk."):
                    state_dict[k.replace("visual.trunk.", "")] = f.get_tensor(k)
        model.load_state_dict(state_dict, strict=False)
        model = model.to(device).eval()
        _MODEL = model

        _TRANSFORM = T.Compose([
            T.Resize((224, 224), interpolation=T.InterpolationMode.BICUBIC),
            T.ToTensor(),
            T.Normalize(mean=[0.5, 0.5, 0.5], std=[0.5, 0.5, 0.5]),
        ])
    return _MODEL, _TRANSFORM


def extract_siglip_embedding(img_path_or_pil: str | Path | Image.Image) -> np.ndarray | None:
    """Extract L2-normalized 768-dim float32 SigLIP feature vector."""
    try:
        model, transform = get_siglip_extractor()
        device = get_device()
        if isinstance(img_path_or_pil, (str, Path)):
            p = str(ROOT / img_path_or_pil if not Path(img_path_or_pil).is_absolute() else img_path_or_pil)
            img = Image.open(p).convert("RGB")
        else:
            img = img_path_or_pil.convert("RGB")
        tensor = transform(img).unsqueeze(0).to(device)
        with torch.no_grad():
            feat = model(tensor)
            feat = feat / feat.norm(dim=-1, keepdim=True)
        return feat.cpu().numpy()[0].astype(np.float32)
    except Exception:
        return None


def load_visual_index(bin_path: Path = DEFAULT_BIN, json_path: Path = DEFAULT_JSON):
    """Load or memory-map the binary index and metadata."""
    global _INDEX_MATRIX, _INDEX_ITEMS
    if _INDEX_MATRIX is not None and _INDEX_ITEMS is not None:
        return _INDEX_MATRIX, _INDEX_ITEMS

    if not bin_path.exists() or not json_path.exists():
        return None, None

    with json_path.open("r", encoding="utf-8") as f:
        meta = json.load(f)
    items = meta.get("items", [])
    count = len(items)
    dim = meta.get("dim", 768)

    # Use memmap for instant zero-copy loading
    matrix = np.memmap(str(bin_path), dtype=np.float32, mode="r", shape=(count, dim))
    _INDEX_MATRIX = matrix
    _INDEX_ITEMS = items
    return _INDEX_MATRIX, _INDEX_ITEMS


def search_siglip_index(
    query_vector_or_path: np.ndarray | str | Path,
    top_k: int = 20,
    studio_filter: str | list[str] | None = None,
    bin_path: Path = DEFAULT_BIN,
    json_path: Path = DEFAULT_JSON,
) -> list[dict[str, Any]]:
    """Search visual index for top_k most similar previews. Latency < 5ms."""
    matrix, items = load_visual_index(bin_path, json_path)
    if matrix is None or items is None or len(items) == 0:
        return []

    if isinstance(query_vector_or_path, (str, Path)):
        q_vec = extract_siglip_embedding(query_vector_or_path)
    else:
        q_vec = query_vector_or_path

    if q_vec is None:
        return []

    # Cosine similarity matrix multiplication
    scores = np.dot(matrix, q_vec)

    # Filter by studio if requested
    if studio_filter:
        studios = {studio_filter} if isinstance(studio_filter, str) else set(studio_filter)
        mask = np.array([item["studio_id"] in studios for item in items], dtype=bool)
        scores[~mask] = -1.0

    # Fast Top-K selection via argpartition
    k = min(top_k, len(scores))
    top_indices = np.argpartition(scores, -k)[-k:]
    top_indices = top_indices[np.argsort(-scores[top_indices])]

    results = []
    seen_scenes = set()
    for idx in top_indices:
        score = float(scores[idx])
        if score <= 0:
            continue
        item = items[idx]
        scene_id = item["scene_id"]
        # Include top matches with preview path & scene info
        results.append({
            "scene_id": scene_id,
            "studio_id": item["studio_id"],
            "title": item.get("title", ""),
            "url": item.get("url", ""),
            "preview_path": item["path"],
            "score": round(score, 4),
            "is_first_for_scene": scene_id not in seen_scenes,
        })
        seen_scenes.add(scene_id)

    return results


def build_index(
    db_path: Path = DEFAULT_DB,
    bin_path: Path = DEFAULT_BIN,
    json_path: Path = DEFAULT_JSON,
    batch_size: int = 64,
    limit: int | None = None,
) -> None:
    """Build binary SigLIP visual index for all preview images in catalog."""
    print(f"Connecting to database: {db_path}...")
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()

    query = """
    SELECT p.scene_id, p.path, p.sha256, p.width, p.height,
           s.studio_id, s.title, s.url
    FROM previews p
    JOIN scenes s ON s.id = p.scene_id
    WHERE p.status = 'ok' AND p.path IS NOT NULL
    ORDER BY s.studio_id, s.id
    """
    cur.execute(query)
    rows = cur.fetchall()
    conn.close()

    if limit:
        rows = rows[:limit]

    print(f"Found {len(rows)} previews in DB. Filtering valid disk files...")
    valid_records = []
    for r in rows:
        p_rel = r["path"]
        p_abs = ROOT / p_rel if not Path(p_rel).is_absolute() else Path(p_rel)
        if p_abs.exists():
            valid_records.append({
                "scene_id": r["scene_id"],
                "path": str(p_rel).replace("\\", "/"),
                "sha256": r["sha256"],
                "width": r["width"],
                "height": r["height"],
                "studio_id": r["studio_id"],
                "title": r["title"],
                "url": r["url"],
                "_abs": p_abs,
            })

    total = len(valid_records)
    print(f"Total valid previews on disk: {total}")
    if total == 0:
        print("No preview images found to index!")
        return

    model, transform = get_siglip_extractor()
    device = get_device()
    print(f"SigLIP Model loaded on {device}. Starting batch extraction (batch_size={batch_size})...")

    vectors = []
    kept_items = []
    start_time = time.time()

    for i in range(0, total, batch_size):
        batch = valid_records[i : i + batch_size]
        tensors = []
        batch_items = []
        for item in batch:
            try:
                img = Image.open(item["_abs"]).convert("RGB")
                tensors.append(transform(img))
                batch_items.append(item)
            except Exception:
                continue

        if not tensors:
            continue

        tensor_batch = torch.stack(tensors).to(device)
        with torch.no_grad():
            feat = model(tensor_batch)
            feat = feat / feat.norm(dim=-1, keepdim=True)
        vectors.append(feat.cpu().numpy().astype(np.float32))

        for it in batch_items:
            clean_it = dict(it)
            clean_it.pop("_abs", None)
            kept_items.append(clean_it)

        if (i + len(batch)) % (batch_size * 10) == 0 or (i + len(batch)) == total:
            elapsed = time.time() - start_time
            done = i + len(batch)
            rate = done / elapsed if elapsed > 0 else 0
            eta = (total - done) / rate if rate > 0 else 0
            print(f"Progress: {done}/{total} ({done/total*100:.1f}%) | Speed: {rate:.1f} img/s | ETA: {eta:.0f}s", flush=True)

    matrix = np.concatenate(vectors, axis=0)
    print(f"\nExtraction complete! Matrix shape: {matrix.shape}, dtype: {matrix.dtype}")

    bin_path.parent.mkdir(parents=True, exist_ok=True)
    # Save flat binary file
    matrix.tofile(str(bin_path))
    file_mb = bin_path.stat().st_size / (1024 * 1024)
    print(f"Saved binary matrix to: {bin_path} ({file_mb:.2f} MB)")

    # Save metadata JSON
    meta = {
        "schema_version": 1,
        "built_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "model": "vit_base_patch16_siglip_224",
        "weights": "Marqo/marqo-fashionSigLIP",
        "dim": int(matrix.shape[1]),
        "count": len(kept_items),
        "items": kept_items,
    }
    with json_path.open("w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2, ensure_ascii=False)
    print(f"Saved metadata to: {json_path} ({len(kept_items)} items)")


def main():
    parser = argparse.ArgumentParser(description="Build and query SigLIP visual index.")
    subparsers = parser.add_subparsers(dest="command")

    # Build command
    build_p = subparsers.add_parser("build", help="Build visual index")
    build_p.add_argument("--db", default=str(DEFAULT_DB))
    build_p.add_argument("--bin", default=str(DEFAULT_BIN))
    build_p.add_argument("--json", default=str(DEFAULT_JSON))
    build_p.add_argument("--batch-size", type=int, default=64)
    build_p.add_argument("--limit", type=int, default=None)

    # Query command
    query_p = subparsers.add_parser("query", help="Query visual index")
    query_p.add_argument("--image", required=True, help="Path to query image")
    query_p.add_argument("--bin", default=str(DEFAULT_BIN))
    query_p.add_argument("--json", default=str(DEFAULT_JSON))
    query_p.add_argument("--top", type=int, default=20)
    query_p.add_argument("--studio", default=None, help="Optional studio filter")

    args = parser.parse_args()
    if args.command == "build":
        build_index(
            db_path=Path(args.db),
            bin_path=Path(args.bin),
            json_path=Path(args.json),
            batch_size=args.batch_size,
            limit=args.limit,
        )
    elif args.command == "query":
        t0 = time.time()
        results = search_siglip_index(
            query_vector_or_path=Path(args.image),
            top_k=args.top,
            studio_filter=args.studio,
            bin_path=Path(args.bin),
            json_path=Path(args.json),
        )
        elapsed_ms = (time.time() - t0) * 1000
        print(f"Search completed in {elapsed_ms:.2f} ms! Found {len(results)} results:")
        for r in results[:10]:
            print(f"  [{r['score']:.4f}] {r['studio_id']}: {r['title']} ({r['scene_id']}) -> {r['preview_path']}")


if __name__ == "__main__":
    main()
