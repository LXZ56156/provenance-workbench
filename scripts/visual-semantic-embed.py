#!/usr/bin/env python3
"""Compute local FashionSigLIP image embeddings for benchmark frames/previews.

No network beyond the initial Hugging Face model download; no cloud writes.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import open_clip
import torch
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def load_benchmark_paths(path: Path) -> list[str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    paths = set()
    for entry in data["entries"]:
        paths.update(entry.get("frames") or [])
        for candidate in entry.get("candidates") or []:
            paths.update(candidate.get("previews") or [])
    return sorted(path for path in paths if (ROOT / path).exists())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--out", default=str(ROOT / "data/eval/fashion-siglip-embeddings.npz"))
    parser.add_argument("--model", default="hf-hub:Marqo/marqo-fashionSigLIP")
    parser.add_argument("--batch-size", type=int, default=32)
    args = parser.parse_args()

    paths = load_benchmark_paths(Path(args.benchmark))
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, _, preprocess = open_clip.create_model_and_transforms(args.model)
    model.eval().to(device)
    vectors = []
    kept = []
    started = time.time()
    with torch.no_grad():
        for start in range(0, len(paths), args.batch_size):
            batch_paths = paths[start:start + args.batch_size]
            images = []
            valid_paths = []
            for path in batch_paths:
                try:
                    images.append(preprocess(Image.open(ROOT / path).convert("RGB")))
                    valid_paths.append(path)
                except Exception:
                    continue
            if not images:
                continue
            tensor = torch.stack(images).to(device)
            embedding = model.encode_image(tensor)
            embedding = embedding / embedding.norm(dim=-1, keepdim=True)
            vectors.append(embedding.float().cpu().numpy())
            kept.extend(valid_paths)
            if start % (args.batch_size * 5) == 0:
                print(f"{start + len(batch_paths)}/{len(paths)}", flush=True)
    matrix = np.concatenate(vectors, axis=0) if vectors else np.zeros((0, 768), dtype=np.float32)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out_path, paths=np.array(kept), vectors=matrix)
    print(json.dumps({
        "model": args.model,
        "device": device,
        "requested": len(paths),
        "embedded": len(kept),
        "dim": int(matrix.shape[1]) if matrix.size else 0,
        "seconds": round(time.time() - started, 2),
        "out": str(out_path),
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
