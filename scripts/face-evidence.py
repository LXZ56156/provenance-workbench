#!/usr/bin/env python3
"""Local face evidence for Mike candidate review.

Uses InsightFace buffalo_l ONNX models on CPU. Detects faces in target frames
and public candidate previews, stores normalized embeddings, and reports the
best cosine similarity per candidate. No network, no full-media download.

Usage:
  python scripts/face-evidence.py --results runs/.../results.json --out data/mike/face-evidence.json
"""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
MODEL_ROOT = ROOT / "models/insightface"


def relative(path):
    path = Path(path)
    try:
        return str(path.relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return str(path)


def load_app():
    import sys
    lib_dir = str(ROOT / "scripts/lib")
    if lib_dir not in sys.path:
        sys.path.insert(0, lib_dir)
    from onnx_runtime import get_shared_face_app
    app = get_shared_face_app(MODEL_ROOT)
    if app is None:
        raise RuntimeError("Failed to initialize InsightFace app")
    return app


def faces_for(app, path, min_score, min_size):
    image = cv2.imread(str(path))
    if image is None:
        return []
    rows = []
    for face in app.get(image):
        x1, y1, x2, y2 = [float(v) for v in face.bbox]
        if float(face.det_score) < min_score or min(x2 - x1, y2 - y1) < min_size:
            continue
        embedding = None
        if face.embedding is not None:
            vector = np.asarray(face.embedding, dtype=np.float64)
            norm = np.linalg.norm(vector)
            embedding = [round(float(v / norm), 6) for v in vector] if norm else None
        raw_gender = getattr(face, "gender", None)
        rows.append({
            "bbox": [round(x1, 1), round(y1, 1), round(x2, 1), round(y2, 1)],
            "score": round(float(face.det_score), 4),
            "gender": int(raw_gender) if raw_gender is not None else None,
            "embedding": embedding,
        })
    return rows


def cosine(left, right):
    if not left or not right:
        return None
    return float(np.dot(np.asarray(left), np.asarray(right)))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results", required=True)
    parser.add_argument("--out", default=str(ROOT / "data/mike/face-evidence.json"))
    parser.add_argument("--max-images", type=int, default=0)
    parser.add_argument("--min-score", type=float, default=0.55)
    parser.add_argument("--min-size", type=float, default=48.0)
    parser.add_argument("--no-embeddings", action="store_true")
    args = parser.parse_args()

    app = load_app()
    payload = json.loads((ROOT / args.results).read_text(encoding="utf-8"))
    output = {"schema_version": 1, "source": args.results, "model": "buffalo_l",
              "providers": ["CPUExecutionProvider"], "cloud_writes": 0, "tasks": []}
    cache = {}

    def scan(path):
        key = str(path)
        if key not in cache:
            faces = faces_for(app, path, args.min_score, args.min_size) if path.exists() else []
            if args.no_embeddings:
                faces = [{k: v for k, v in face.items() if k != "embedding"} for face in faces]
            cache[key] = {"path": relative(path), "faces": faces}
        return cache[key]

    for task in payload.get("tasks", []):
        frames = task.get("frames", [])
        if args.max_images > 0:
            frames = frames[:args.max_images]
        frame_rows = [scan(ROOT / ref) for ref in frames]
        frame_embeddings = [face["embedding"] for row in frame_rows for face in row["faces"] if face.get("embedding")]
        candidates = []
        for candidate in task.get("candidates", []):
            previews = candidate.get("previews", [])
            if args.max_images > 0:
                previews = previews[:args.max_images]
            preview_rows = [scan(ROOT / ref) for ref in previews]
            preview_embeddings = [face["embedding"] for row in preview_rows for face in row["faces"] if face.get("embedding")]
            scores = [cosine(a, b) for a in frame_embeddings for b in preview_embeddings]
            scores = [score for score in scores if score is not None]
            candidates.append({
                "scene_id": candidate.get("scene_id"), "title": candidate.get("title"),
                "previews": preview_rows,
                "best_face_cosine": round(max(scores), 4) if scores else None,
                "frame_faces": len(frame_embeddings), "preview_faces": len(preview_embeddings),
            })
        output["tasks"].append({"task_id": task.get("task_id"), "frames": frame_rows,
                                "candidates": candidates})
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(output, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"out": args.out, "tasks": len(output["tasks"]), "images": len(cache),
                      "cloud_writes": 0}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
