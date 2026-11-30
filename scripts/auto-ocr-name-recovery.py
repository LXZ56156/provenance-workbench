#!/usr/bin/env python3
"""Recover scenes by OCR performer names in target frames (local only).

Twitter task text is noisy; target frames often carry readable performer names
or titles. This script OCRs the first frames, matches extracted text against
catalog scene metadata inside the watermark studio, then verifies candidates
with outfit + face before accepting. It never replaces an existing accept.

No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import re
import sqlite3
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import candidate_features, catalog_previews  # noqa: E402

BRAND_STUDIO = {
    "EVIL ANGEL": "evilangel",
    "TRUE ANAL": "trueanal",
    "ALL ANAL": "allanal",
    "ANAL ONLY": "analonly",
    "NYMPHO": "nympho",
    "SWALLOWED": "swallowed",
    "PERVCITY": "pervcity",
}
BAD_TEXT = re.compile(r"https?://|www\.|\.com|\.net|t\.me|@\w|^\W+$", re.I)


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def fixed_score(features: dict) -> float:
    return (2.0 * (features.get("max_outfit") or 0)
            + 0.5 * (features.get("max_outfit_hsv") or 0)
            + 0.05 * (features.get("outfit_hsv_previews_60") or 0))


def max_cosine(left: list, right: list) -> float | None:
    if not left or not right:
        return None
    return max(float(np.dot(np.asarray(a), np.asarray(b))) for a in left for b in right)


def scene_meta(conn: sqlite3.Connection, scene_id: str) -> dict:
    row = conn.execute(
        "select id, studio_id, url, title from scenes where id=?", (scene_id,)
    ).fetchone()
    if not row:
        return {"scene_id": scene_id, "studio": (scene_id or "").split(":", 1)[0],
                "url": None, "title": None}
    return {"scene_id": row[0], "studio": row[1], "url": row[2], "title": row[3]}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-recovered.json"))
    parser.add_argument("--precision-report", default=str(ROOT / "runs/visual-auto-20261026/precision-filter-final2.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-ocr-recovered.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/ocr-name-recovery.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.4)
    parser.add_argument("--margin", type=float, default=0.02)
    parser.add_argument("--max-frames", type=int, default=4)
    parser.add_argument("--max-candidates", type=int, default=20)
    parser.add_argument("--min-ocr-score", type=float, default=0.65)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    args = parser.parse_args()

    ocr = load_script("ocr_evidence", "scripts/ocr-evidence.py")
    face = load_script("face_evidence", "scripts/face-evidence.py")
    engine = ocr.load_engine()
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = load_json(Path(args.decisions))
    precision = load_json(Path(args.precision_report))
    report_map = {row["task_id"]: row for row in precision.get("rows", [])}
    ocr_cache: dict[str, list[str]] = {}
    embeddings: dict[str, list] = {}

    def ocr_lines(path: str) -> list[str]:
        if path in ocr_cache:
            return ocr_cache[path]
        result = ocr.ocr_image(engine, ROOT / path)
        lines = []
        for item in result.get("items") or []:
            text = str(item.get("text") or "").strip()
            if float(item.get("score") or 0) < args.min_ocr_score:
                continue
            if len(text) < 4 or BAD_TEXT.search(text):
                continue
            lines.append(text)
        # join adjacent boxes so split names like YOSITHE + MUFFINSELLER match
        for left, right in zip(lines, lines[1:]):
            lines.append(f"{left} {right}")
        ocr_cache[path] = lines
        return lines

    def embed(path: str) -> list:
        if path not in embeddings:
            embeddings[path] = [
                row["embedding"] for row in face.faces_for(
                    app, ROOT / path, args.min_face_score, args.min_face_size
                ) if row.get("embedding")
            ]
        return embeddings[path]

    rows = []
    recovered = 0
    for decision in payload["decisions"]:
        if decision.get("decision") == "auto_accept":
            continue
        task_id = decision["task_id"]
        frames = [path for path in (decision.get("frames") or [])[: args.max_frames]
                  if (ROOT / path).exists()]
        if not frames:
            continue
        base = {"task_id": task_id, "current": decision.get("decision"),
                "reason": decision.get("reason"), "ocr_lines": [], "matches": [],
                "recovered": None}
        precision_row = report_map.get(task_id, {})
        expected = {BRAND_STUDIO[brand] for brand in precision_row.get("target_brands") or []
                    if brand in BRAND_STUDIO}
        if not expected:
            for path in frames:
                result = ocr.ocr_image(engine, ROOT / path)
                expected |= {BRAND_STUDIO[brand] for brand in result.get("brands") or []
                             if brand in BRAND_STUDIO}
        if not expected:
            base["skip"] = "no_expected_studio"
            rows.append(base)
            continue
        lines = []
        for path in frames:
            lines.extend(ocr_lines(path))
        lines = list(dict.fromkeys(lines))
        base["ocr_lines"] = lines[:20]
        seen = set()
        shortlist = []
        for line in lines:
            like = "%" + line.lower() + "%"
            for studio in expected:
                for scene_id, title in conn.execute(
                    "select s.id, s.title from scenes s where s.studio_id=? and "
                    "(lower(s.title) like ? or lower(s.models_json) like ? "
                    "or lower(s.all_actors_json) like ?) limit 12",
                    (studio, like, like, like),
                ):
                    if scene_id in seen:
                        continue
                    seen.add(scene_id)
                    previews = catalog_previews(conn, scene_id, limit=9)
                    if len(previews) < 3:
                        continue
                    features = candidate_features(frames, previews)
                    score = fixed_score(features)
                    base["matches"].append({
                        "scene_id": scene_id, "title": title, "ocr": line,
                        "score": round(score, 4),
                        "outfit": round(features.get("max_outfit") or 0, 4),
                        "face": None,
                    })
                    if score >= args.threshold and (features.get("max_outfit") or 0) >= args.min_outfit:
                        shortlist.append((score, scene_id, title, features, previews))
        shortlist.sort(key=lambda item: item[0], reverse=True)
        passing = []
        for score, scene_id, title, features, previews in shortlist[:3]:
            cosine = max_cosine(
                [item for path in frames for item in embed(path)],
                [item for path in catalog_previews(conn, scene_id, limit=4) for item in embed(path)],
            )
            for match in base["matches"]:
                if match["scene_id"] == scene_id:
                    match["face"] = round(cosine, 4) if cosine is not None else None
                    break
            if cosine is not None and cosine >= args.min_face_cosine:
                passing.append((score, scene_id, title, features, previews, cosine))
        chosen = None
        if passing:
            passing.sort(key=lambda item: item[0], reverse=True)
            if len(passing) == 1 or (passing[0][0] - passing[1][0]) >= args.margin:
                chosen = passing[0]
        if not chosen:
            base["skip"] = "no_verified_match"
            rows.append(base)
            continue
        score, scene_id, title, features, previews, cosine = chosen
        meta = scene_meta(conn, scene_id)
        previous = decision.get("selected") or {}
        decision["decision"] = "auto_accept"
        decision["reason"] = "ocr_name_corrected"
        if previous:
            decision["fallback_from"] = previous.get("scene_id")
        decision["selected"] = {
            "scene_id": scene_id,
            "title": meta.get("title") or title,
            "url": meta.get("url"),
            "studio": meta.get("studio"),
            "preview_shots": len(previews),
            "pool_complete": True,
            "score": round(score, 4),
            "probability": round(1.0 / (1.0 + math.exp(-(score - args.threshold))), 4),
            "margin": None,
            "inliers": 0,
            "features": features,
            "face_cosine": round(cosine, 4),
        }
        base["recovered"] = {"scene_id": scene_id, "score": round(score, 4),
                             "face_cosine": round(cosine, 4)}
        recovered += 1
        rows.append(base)
        print(f"RECOVER {task_id} -> {scene_id} score={score:.3f} face={cosine:.3f} ocr={base['matches'][:1]}")

    out_path = Path(args.out)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    report = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "recovered": recovered,
        "accepted_total": sum(1 for d in payload["decisions"] if d.get("decision") == "auto_accept"),
        "rows": rows,
    }
    report_path = Path(args.report)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "rows"},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
