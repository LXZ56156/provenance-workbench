#!/usr/bin/env python3
"""Compute local DINOv3 ViT-B/16 embeddings for benchmark frames/previews via timm."""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import timm
import torch
from PIL import Image
from timm.data import create_transform, resolve_data_config

ROOT = Path(__file__).resolve().parents[1]


def load_paths(path: Path) -> list[str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    paths = set()
    for entry in data["entries"]:
        paths.update(entry.get("frames") or [])
        for candidate in entry.get("candidates") or []:
            paths.update(candidate.get("previews") or [])
    return sorted(item for item in paths if (ROOT / item).exists())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--out", default=str(ROOT / "data/eval/dinov3-embeddings.npz"))
    parser.add_argument("--model", default="vit_base_patch16_dinov3")
    parser.add_argument("--batch-size", type=int, default=32)
    args = parser.parse_args()

    paths = load_paths(Path(args.benchmark))
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = timm.create_model(args.model, pretrained=True).eval().to(device)
    transform = create_transform(**resolve_data_config({}, model=model))
    vectors, kept = [], []
    started = time.time()
    with torch.no_grad():
        for start in range(0, len(paths), args.batch_size):
            batch = paths[start:start + args.batch_size]
            tensors, valid = [], []
            for path in batch:
                try:
                    tensors.append(transform(Image.open(ROOT / path).convert("RGB")))
                    valid.append(path)
                except Exception:
                    continue
            if not tensors:
                continue
            tensor = torch.stack(tensors).to(device)
            features = model.forward_features(tensor)
            embedding = model.forward_head(features)
            embedding = embedding / embedding.norm(dim=-1, keepdim=True)
            vectors.append(embedding.float().cpu().numpy())
            kept.extend(valid)
            if start % (args.batch_size * 5) == 0:
                print(f"{start + len(batch)}/{len(paths)}", flush=True)
    matrix = np.concatenate(vectors, axis=0) if vectors else np.zeros((0, 768), dtype=np.float32)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out_path, paths=np.array(kept), vectors=matrix)
    print(json.dumps({"model": args.model, "device": device, "requested": len(paths),
                      "embedded": len(kept), "dim": int(matrix.shape[1]) if matrix.size else 0,
                      "seconds": round(time.time() - started, 2), "out": str(out_path)},
                     ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
