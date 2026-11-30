#!/usr/bin/env python3
"""EXPERIMENTAL, not adopted: rules C/D produced false positives (TW-0455/0468).

Recover scenes corroborated by independent signals (local only).

A candidate must combine scene-level visual evidence with a second, independent
identity/text signal. Four tiers are supported:

A. hinted performer appears in scene models + face >= 0.53 + score/outfit
B. hinted performer appears in scene models + target OCR + face >= 0.4
C. task-name performer appears in scene models + scene title contains the
   performer's first name + score/outfit
D. task-name performer appears in scene models + very high score/outfit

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
from collections import Counter
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import (  # noqa: E402
    candidate_features,
    candidate_inliers,
    catalog_previews,
)

NOISE = {"mike adriano", "l.t.", "adriano", "john stagliano", "johnny", "mike",
         "fan mike adriano feed", "feed we"}
NAME_RE = re.compile(r"([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})")


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def fixed_score(features: dict) -> float:
    return (2.0 * (features.get("max_outfit") or 0)
            + 0.5 * (features.get("max_outfit_hsv") or 0)
            + 0.05 * (features.get("outfit_hsv_previews_60") or 0))


def decision_counts(decisions: list[dict]) -> dict:
    counts = {"auto_accept": 0, "abstain": 0, "blocked_no_frames": 0, "pool_incomplete": 0}
    for decision in decisions:
        key = decision.get("decision") or "unknown"
        counts[key] = counts.get(key, 0) + 1
    return counts


def scene_meta(conn: sqlite3.Connection, scene_id: str) -> dict:
    row = conn.execute("select id, studio_id, url, title from scenes where id=?", (scene_id,)).fetchone()
    if not row:
        return {"scene_id": scene_id, "studio": scene_id.split(":", 1)[0], "url": None, "title": None}
    return {"scene_id": row[0], "studio": row[1], "url": row[2], "title": row[3]}


def task_name_performers(task_name: str) -> list[str]:
    tail = task_name.split(" - ", 1)[1] if " - " in task_name else task_name
    found = []
    for match in NAME_RE.finditer(tail):
        name = match.group(1)
        if name.lower() not in NOISE and len(name) > 4:
            found.append(name)
    return found


def norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", value.lower()).strip()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-visual-reviewed.json"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--face-report", default=str(ROOT / "runs/visual-auto-20261026/face-actor-recovery2.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--ocr-text", default=str(ROOT / "runs/visual-auto-20261026/ocr-frame-text.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-corroborated.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/corroborated-recovery.json"))
    parser.add_argument("--margin", type=float, default=0.03)
    parser.add_argument("--max-performer-scenes", type=int, default=40)
    args = parser.parse_args()

    ocr = load_script("ocr_evidence_corroborated", "scripts/ocr-evidence.py")
    engine = ocr.load_engine()
    conn = sqlite3.connect(args.catalog)
    payload = json.loads(Path(args.decisions).read_text(encoding="utf-8"))
    hints = {}
    for task in json.loads(Path(args.candidates).read_text(encoding="utf-8")).get("results", []):
        hints[task.get("task_id")] = [h for h in task.get("actor_hints") or []
                                      if h.lower() not in NOISE and len(h) > 2]
    face_rows = {}
    if Path(args.face_report).exists():
        for row in json.loads(Path(args.face_report).read_text(encoding="utf-8")).get("rows", []):
            face_rows[row["task_id"]] = row.get("matches") or []
    ocr_cache = json.loads(Path(args.ocr_text).read_text(encoding="utf-8")) if Path(args.ocr_text).exists() else {}
    ocr_live: dict[str, str] = {}

    def target_ocr(task_id: str, frames: list[str]) -> str:
        cached = ocr_cache.get(task_id)
        if cached:
            return " ".join(str(item) for item in cached)
        if task_id not in ocr_live:
            texts = []
            for path in frames[:6]:
                try:
                    texts.append(ocr.ocr_image(engine, ROOT / path).get("text") or "")
                except Exception:
                    continue
            ocr_live[task_id] = " ".join(texts)
        return ocr_live[task_id]

    rows = []
    recovered = 0
    for decision in payload["decisions"]:
        if decision.get("decision") != "abstain" or decision.get("reason") == "visual_review_rejected":
            continue
        task_id = decision["task_id"]
        frames = [path for path in decision.get("frames") or [] if (ROOT / path).exists()]
        task_hints = hints.get(task_id) or []
        name_candidates = task_name_performers(decision.get("task_name") or "")
        base = {"task_id": task_id, "reason": decision.get("reason"), "hints": task_hints,
                "task_names": name_candidates, "scanned": [], "accepted": None}
        if not frames:
            rows.append(base)
            continue
        scene_candidates = {}
        for match in face_rows.get(task_id) or []:
            scene_id = match.get("scene_id")
            if not scene_id:
                continue
            entry = scene_candidates.setdefault(scene_id, {"scene_id": scene_id, "models": set(),
                                                            "face": None})
            entry["models"].update(match.get("models") or [])
            if match.get("cosine") is not None:
                entry["face"] = max(entry["face"] or 0, float(match["cosine"]))
        for name in name_candidates:
            like = "%" + name.lower() + "%"
            for (scene_id,) in conn.execute(
                "select id from scenes where lower(models_json) like ? limit ?",
                (like, args.max_performer_scenes),
            ):
                entry = scene_candidates.setdefault(scene_id, {"scene_id": scene_id, "models": set(),
                                                                "face": None})
                entry.setdefault("name", name)
        passing = []
        for scene_id, entry in scene_candidates.items():
            previews = catalog_previews(conn, scene_id, limit=9)
            if not previews:
                continue
            features = candidate_features(frames, previews)
            score = fixed_score(features)
            outfit = features.get("max_outfit") or 0
            meta = scene_meta(conn, scene_id)
            models = {norm(model) for model in entry["models"] if model}
            if not models:
                row = conn.execute("select models_json from scenes where id=?", (scene_id,)).fetchone()
                if row:
                    try:
                        models = {norm(model) for model in json.loads(row[0])}
                    except Exception:
                        models = set()
            hint_match = [name for name in task_hints if norm(name) in models]
            name_match = [name for name in name_candidates if norm(name) in models]
            face = entry.get("face")
            ocr_text = target_ocr(task_id, frames) if (hint_match and face is not None and face >= 0.4) else ""
            rule = None
            if hint_match and face is not None and face >= 0.53 and score >= 2.2 and outfit >= 0.43:
                rule = "A_hint_face"
            elif (hint_match and face is not None and face >= 0.4 and score >= 2.0 and outfit >= 0.5
                  and any(norm(name) in norm(ocr_text) for name in hint_match)):
                rule = "B_hint_ocr_face"
            elif name_match and score >= 2.3 and outfit >= 0.54:
                first = name_match[0].split()[0]
                if first.lower() in (meta.get("title") or "").lower():
                    rule = "C_name_title"
            elif name_match and score >= 3.0 and outfit >= 0.65:
                rule = "D_name_high_score"
            base["scanned"].append({"scene_id": scene_id, "score": round(score, 4),
                                    "outfit": round(outfit, 4),
                                    "face": round(face, 4) if face is not None else None,
                                    "rule": rule})
            if rule:
                passing.append((score, scene_id, rule, entry, features, previews, meta, face))
        passing.sort(key=lambda item: item[0], reverse=True)
        if not passing:
            rows.append(base)
            continue
        if len(passing) > 1 and (passing[0][0] - passing[1][0]) < args.margin:
            base["skip"] = "margin"
            rows.append(base)
            continue
        score, scene_id, rule, entry, features, previews, meta, face = passing[0]
        decision["decision"] = "auto_accept"
        decision["reason"] = "corroborated_scene"
        decision["selected"] = {
            "scene_id": scene_id, "title": meta.get("title"), "url": meta.get("url"),
            "studio": meta.get("studio"), "preview_shots": len(previews),
            "pool_complete": len(previews) >= 3, "score": round(score, 4),
            "probability": round(1.0 / (1.0 + math.exp(-(score - 2.0))), 4),
            "margin": None, "inliers": candidate_inliers(frames, previews),
            "features": features, "face_cosine": round(face, 4) if face is not None else None,
        }
        decision["corroboration_rule"] = rule
        base["accepted"] = {"scene_id": scene_id, "rule": rule, "score": round(score, 4),
                            "outfit": round(features.get("max_outfit") or 0, 4),
                            "face": round(face, 4) if face is not None else None}
        recovered += 1
        rows.append(base)
        print(f"RECOVER {task_id} -> {scene_id} rule={rule} score={score:.3f} "
              f"outfit={features.get('max_outfit'):.3f} face={face}")

    payload["counts"] = decision_counts(payload["decisions"])
    out_path = Path(args.out)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    report = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "recovered": recovered,
        "accepted_total": sum(1 for d in payload["decisions"] if d.get("decision") == "auto_accept"),
        "auto_accept": [d["task_id"] for d in payload["decisions"] if d.get("decision") == "auto_accept"],
        "rows": rows,
    }
    report_path = Path(args.report)
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "rows"},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
