#!/usr/bin/env python3
"""Local patch-level DINOv2 evidence for clothing/tattoo review.

This is an auxiliary signal, not an identity or archive decision. It compares
2x2 DINOv2 patches between target frames and public candidate previews.

Usage:
  python scripts/dino-patch-evidence.py --results runs/.../results.json \
    --out data/mike/dino-patch-evidence.json
"""
import argparse
import json
import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_features import dino_patch_similarity  # noqa: E402

MODEL = ROOT / "models/dinov2-base/model.onnx"


def relative(path):
    path = Path(path)
    try:
        return str(path.relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return str(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results", required=True)
    parser.add_argument("--out", default=str(ROOT / "data/mike/dino-patch-evidence.json"))
    parser.add_argument("--candidates", type=int, default=3)
    parser.add_argument("--frames", type=int, default=1)
    parser.add_argument("--previews", type=int, default=1)
    parser.add_argument("--grid", type=int, default=2)
    args = parser.parse_args()

    payload = json.loads((ROOT / args.results).read_text(encoding="utf-8"))
    output = {"schema_version": 1, "source": args.results, "model": "dinov2-base",
              "grid": args.grid, "cloud_writes": 0, "tasks": []}
    for task in payload.get("tasks", []):
        frame_refs = task.get("frames", [])[:args.frames]
        frames = [(ref, Image.open(ROOT / ref).convert("RGB")) for ref in frame_refs if (ROOT / ref).exists()]
        candidates = []
        for candidate in task.get("candidates", [])[:args.candidates]:
            preview_refs = (candidate.get("previews") or [])[:args.previews]
            previews = [(ref, Image.open(ROOT / ref).convert("RGB")) for ref in preview_refs if (ROOT / ref).exists()]
            scores = []
            for frame_ref, frame in frames:
                for preview_ref, preview in previews:
                    result = dino_patch_similarity(frame, preview, str(MODEL), args.grid)
                    if result:
                        scores.append({"frame": frame_ref, "preview": preview_ref, **result})
            best = max(scores, key=lambda row: row["best"]) if scores else None
            candidates.append({"scene_id": candidate.get("scene_id"), "title": candidate.get("title"),
                               "studio": candidate.get("studio"), "best": best,
                               "pairs": len(scores)})
        output["tasks"].append({"task_id": task.get("task_id"), "candidates": candidates})
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(output, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"out": args.out, "tasks": len(output["tasks"]),
                      "candidates": sum(len(task["candidates"]) for task in output["tasks"]),
                      "cloud_writes": 0}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
