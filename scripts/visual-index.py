#!/usr/bin/env python3
"""Build and query the local visual index.

Examples:
  python scripts/visual-index.py build --db data/catalog.sqlite --out data/visual/index
  python scripts/visual-index.py query --index data/visual/index --image frame.png --top 10
"""
import argparse
import json
import sqlite3
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lib.visual_features import dino_embedding, global_features, global_similarity, sift_features, sift_match

ROOT = Path(__file__).resolve().parents[1]
GATE = {"min_sift_inliers": 20, "min_sift_good": 40, "min_edge": 0.74}


def build(args):
    db = sqlite3.connect(args.db)
    db.row_factory = sqlite3.Row
    rows = db.execute("""
      SELECT p.scene_id, p.path, p.sha256, p.width, p.height,
             s.studio_id, s.title, s.url, s.models_json, s.runtime, s.runtime_seconds, s.date
      FROM previews p JOIN scenes s ON s.id = p.scene_id
      WHERE p.status = 'ok' AND p.path IS NOT NULL
      ORDER BY s.studio_id, s.id
    """).fetchall()
    if args.limit:
        rows = rows[:args.limit]
    items, globals_, dinos = [], [], []
    model = Path(args.model).resolve() if args.model and Path(args.model).exists() else None
    for index, row in enumerate(rows):
        path = Path(row["path"])
        absolute = path if path.is_absolute() else ROOT / path
        if not absolute.exists():
            continue
        features = global_features(absolute)
        items.append({"scene_id": row["scene_id"], "studio_id": row["studio_id"], "title": row["title"],
                      "url": row["url"], "models": json.loads(row["models_json"] or "[]"),
                      "runtime": row["runtime"], "runtime_seconds": row["runtime_seconds"], "date": row["date"],
                      "path": str(path).replace("\\", "/"), "sha256": row["sha256"],
                      "width": row["width"], "height": row["height"]})
        globals_.append(features)
        dinos.append(dino_embedding(absolute, model) if model else None)
        if (index + 1) % 200 == 0:
            print(json.dumps({"indexed": index + 1, "total": len(rows)}), file=sys.stderr)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out.with_suffix(".npz"),
        phash=np.stack([row["phash"] for row in globals_]),
        dhash=np.stack([row["dhash"] for row in globals_]),
        color=np.stack([row["color"] for row in globals_]),
        edge=np.stack([row["edge"] for row in globals_]),
        dino=np.stack([row for row in dinos]).astype(np.float32) if model else np.zeros((0, 0), dtype=np.float32))
    metadata = {"schema_version": 1, "built_at_utc": __import__("datetime").datetime.utcnow().isoformat() + "Z",
                "model": str(model) if model else None, "count": len(items), "gate": GATE, "items": items}
    out.with_suffix(".json").write_text(json.dumps(metadata, indent=2), encoding="utf-8")
    print(json.dumps({"index": str(out), "count": len(items), "model": metadata["model"]}, indent=2))


def query(args):
    base = Path(args.index)
    metadata = json.loads(base.with_suffix(".json").read_text(encoding="utf-8"))
    arrays = np.load(base.with_suffix(".npz"))
    items = metadata["items"]
    candidates = [index for index, item in enumerate(items) if not args.studio or item["studio_id"] in args.studio]
    if not candidates:
        raise SystemExit("no indexed candidates for the requested studio filter")
    frame_paths = [Path(path).resolve() for path in args.image]
    queries = [global_features(path) for path in frame_paths]
    model = Path(args.model).resolve() if args.model and Path(args.model).exists() else None
    query_dinos = [dino_embedding(path, model) for path in frame_paths] if model else []
    scores = []
    for index in candidates:
        best = None
        for frame in queries:
            current = global_similarity(frame, {
                "phash": arrays["phash"][index], "dhash": arrays["dhash"][index],
                "color": arrays["color"][index], "edge": arrays["edge"][index],
            })
            if best is None or current["edge"] + current["phash"] > best["edge"] + best["phash"]:
                best = current
        if query_dinos and arrays["dino"].size:
            best["dino"] = max(float(np.dot(frame, arrays["dino"][index])) for frame in query_dinos)
        scores.append((index, best))
    scores.sort(key=lambda pair: (pair[1].get("dino", 0) * 0.2 + pair[1]["edge"] * 0.5 + pair[1]["phash"] * 0.3), reverse=True)
    recall = scores[:max(args.recall, args.top)]
    query_sift = [(path, sift_features(path)) for path in frame_paths]
    ranked = []
    for index, global_score in recall:
        item = items[index]
        image = ROOT / item["path"] if not Path(item["path"]).is_absolute() else Path(item["path"])
        candidate_sift = sift_features(image)
        matches = [sift_match(descriptor, candidate_sift) for _, descriptor in query_sift]
        good = max(match["good"] for match in matches)
        inliers = max(match["inliers"] for match in matches)
        signals = {**global_score, "sift_good": good, "sift_inliers": inliers}
        eligible = (inliers >= GATE["min_sift_inliers"] and good >= GATE["min_sift_good"]
                    and signals.get("edge", 0) >= GATE["min_edge"])
        ranked.append({"score": 4 * inliers + good, "auto_confirm_eligible": eligible, "signals": signals,
                       "scene": item})
    ranked.sort(key=lambda row: row["score"], reverse=True)
    output = {"schema_version": 1, "index": str(base), "images": [str(path) for path in frame_paths],
              "gate": GATE, "recall_pool": len(recall), "results": ranked[:args.top],
              "note": "Visual scores only; auto-confirm additionally requires a unique official text candidate and complete age/authorization evidence."}
    print(json.dumps(output, indent=2))


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    build_parser = sub.add_parser("build")
    build_parser.add_argument("--db", default=str(ROOT / "data/catalog.sqlite"))
    build_parser.add_argument("--out", default=str(ROOT / "data/visual/index"))
    build_parser.add_argument("--model", default=str(ROOT / "models/dinov2-base/model.onnx"))
    build_parser.add_argument("--limit", type=int, default=0)
    build_parser.set_defaults(func=build)
    query_parser = sub.add_parser("query")
    query_parser.add_argument("--index", default=str(ROOT / "data/visual/index"))
    query_parser.add_argument("--image", action="append", required=True)
    query_parser.add_argument("--studio", action="append", default=None)
    query_parser.add_argument("--top", type=int, default=10)
    query_parser.add_argument("--recall", type=int, default=50)
    query_parser.add_argument("--model", default=str(ROOT / "models/dinov2-base/model.onnx"))
    query_parser.set_defaults(func=query)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
