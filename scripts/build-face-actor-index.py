#!/usr/bin/env python3
"""Build per-studio face embedding indexes from catalog previews.

The index maps each detected face to its scene and model list, so a target
frame can identify the performer visually even when Twitter text hints are
wrong. Local only: no network, no cloud writes.
Enhanced with male-performer filtering to attribute female faces in 2-person scenes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
import sys
import time
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
STUDIOS = ["trueanal", "analonly", "allanal", "nympho", "swallowed", "pervcity", "evilangel", "julesjordan"]

KNOWN_MALE_PERFORMERS = {
    "mike adriano", "mick blue", "manuel ferrara", "james deen", "johnny sins",
    "mark wood", "toni ribas", "ramon nomar", "steve holmes", "alex legend",
    "chris strokes", "eric everhard", "kieran lee", "logan long", "danny mountain",
    "charles dera", "seth gamble", "van wylde", "king noire", "rocco siffredi",
    "nacho vidal", "tommy pistol", "quinton james", "jordan ash", "alex mack", "jmac"
}


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def resolve_scene_models(cast_list: list[str]) -> list[str]:
    """Isolate female performers by removing known male actors in 2-person scenes."""
    if not cast_list:
        return []
    if len(cast_list) == 1:
        return cast_list
    females = [name for name in cast_list if name.strip().lower() not in KNOWN_MALE_PERFORMERS]
    # If exactly 1 female left (e.g. 1 male + 1 female scene), attribute cleanly to her
    if len(females) == 1:
        return females
    # If multiple females, return the female candidate pool
    return females if females else cast_list


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out-dir", default=str(ROOT / "data/face-index"))
    parser.add_argument("--studios", nargs="+", default=STUDIOS)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    parser.add_argument("--min-preview-width", type=float, default=160.0,
                        help="skip storyboard cells too small for a detectable face")
    parser.add_argument("--force", action="store_true", help="rebuild existing indexes")
    args = parser.parse_args()
    face = load_script("face_evidence", "scripts/face-evidence.py")
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for studio in args.studios:
        out = out_dir / f"{studio}.npz"
        if out.exists() and not args.force:
            print(f"skip {studio}: {out}", flush=True)
            continue
        rows = conn.execute(
            "select p.scene_id, p.path, s.models_json, p.width from previews p "
            "join scenes s on s.id=p.scene_id where s.studio_id=? "
            "and p.status='ok' and p.path is not null and (p.width is null or p.width >= ?)",
            (studio, args.min_preview_width),
        ).fetchall()
        vectors, scene_ids, models, paths, genders = [], [], [], [], []
        started = time.time()
        for index, (scene_id, path, model_json, db_width) in enumerate(rows):
            abs_path = ROOT / path
            if not abs_path.exists():
                continue
            if db_width is None:
                img_probe = cv2.imread(str(abs_path))
                if img_probe is None or img_probe.shape[1] < args.min_preview_width:
                    continue
            for item in face.faces_for(app, abs_path, args.min_face_score, args.min_face_size):
                if item.get("embedding"):
                    vectors.append(item["embedding"])
                    scene_ids.append(scene_id)
                    try:
                        cast = [name for name in json.loads(model_json or "[]") if str(name).strip()]
                    except (TypeError, ValueError):
                        cast = []
                    attributed = resolve_scene_models(cast)
                    models.append(json.dumps(attributed))
                    paths.append(path)
                    g = item.get("gender")
                    genders.append(-1 if g is None else int(g))
            if (index + 1) % 250 == 0:
                print(f"{studio} {index + 1}/{len(rows)} {round(time.time() - started, 1)}s", flush=True)
        matrix = np.asarray(vectors, dtype=np.float32) if vectors else np.zeros((0, 512), dtype=np.float32)
        np.savez_compressed(out, vectors=matrix, scene_ids=np.array(scene_ids),
                            models=np.array(models), paths=np.array(paths),
                            genders=np.asarray(genders, dtype=np.int8))
        print(json.dumps({"studio": studio, "previews": len(rows), "faces": len(matrix),
                          "female_faces": sum(1 for g in genders if g == 0),
                          "seconds": round(time.time() - started, 1), "out": str(out)}), flush=True)


if __name__ == "__main__":
    main()
