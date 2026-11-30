#!/usr/bin/env python3
"""Compute face-identity agreement for auto-accepted decisions (local only).

A low cosine between the target frames and the chosen scene previews is a strong
cross-performer veto; missing faces never veto.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import catalog_previews  # noqa: E402


def load_face_module():
    spec = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def max_cosine(left: list, right: list) -> float | None:
    if not left or not right:
        return None
    return max(float(np.dot(np.asarray(a), np.asarray(b))) for a in left for b in right)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-suppressed-best2.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/face-cosines.json"))
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    parser.add_argument("--veto-cosine", type=float, default=0.55)
    parser.add_argument("--apply", action="store_true",
                        help="mark accepted decisions below veto-cosine as abstain")
    args = parser.parse_args()

    face = load_face_module()
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = load_json(Path(args.decisions))
    embeddings: dict[str, list] = {}

    def embed(path: str) -> list:
        if path not in embeddings:
            embeddings[path] = [
                row["embedding"] for row in face.faces_for(
                    app, ROOT / path, args.min_face_score, args.min_face_size
                ) if row.get("embedding")
            ]
        return embeddings[path]

    rows = []
    for decision in payload["decisions"]:
        if decision["decision"] != "auto_accept" or not decision.get("selected"):
            continue
        scene_id = decision["selected"]["scene_id"]
        frames = decision.get("frames") or []
        previews = catalog_previews(conn, scene_id, limit=4)
        frame_embeddings = [embedding for path in frames for embedding in embed(path)]
        preview_embeddings = [embedding for path in previews for embedding in embed(path)]
        cosine = max_cosine(frame_embeddings, preview_embeddings)
        row = {
            "task_id": decision["task_id"],
            "scene_id": scene_id,
            "score": decision["selected"].get("score"),
            "margin": decision["selected"].get("margin"),
            "frame_faces": len(frame_embeddings),
            "preview_faces": len(preview_embeddings),
            "max_cosine": round(cosine, 4) if cosine is not None else None,
        }
        if cosine is not None and cosine < args.veto_cosine:
            row["veto"] = True
            if args.apply:
                decision["decision"] = "abstain"
                decision["reason"] = "face_veto"
                decision["face_cosine"] = row["max_cosine"]
                decision.pop("selected", None)
        rows.append(row)

    result = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "veto_cosine": args.veto_cosine,
        "applied": args.apply,
        "rows": rows,
        "vetoed": sum(1 for row in rows if row.get("veto")),
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    if args.apply:
        decision_path = Path(args.decisions)
        decision_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    for row in sorted(rows, key=lambda item: (item["max_cosine"] is None, item["max_cosine"] or 0)):
        print(f"{row['task_id']} cosine={row['max_cosine']} faces={row['frame_faces']}/{row['preview_faces']} "
              f"score={row['score']} {row['scene_id'][:35]}")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
