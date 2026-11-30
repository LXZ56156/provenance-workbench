#!/usr/bin/env python3
"""Recover scenes by catalog actor-hint retrieval inside the watermark studio.

The original 50-candidate pool is built from noisy text search; the correct
scene can exist in the catalog without being in the pool. For each remaining
task, query the catalog for scenes of the watermark studio whose title/models
match any actor hint, then verify with outfit + face + margin.

No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import sqlite3
import sys
from collections import Counter
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import candidate_features, catalog_previews  # noqa: E402

NOISE_HINTS = {"mike adriano", "l.t.", "adriano"}
ALL_STUDIOS = ["trueanal", "analonly", "allanal", "nympho", "swallowed", "pervcity", "evilangel"]
BRAND_STUDIO = {
    "EVIL ANGEL": "evilangel",
    "TRUE ANAL": "trueanal",
    "ALL ANAL": "allanal",
    "ANAL ONLY": "analonly",
    "NYMPHO": "nympho",
    "SWALLOWED": "swallowed",
    "PERVCITY": "pervcity",
}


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


def decision_counts(decisions: list[dict]) -> dict:
    counts = {"auto_accept": 0, "abstain": 0, "blocked_no_frames": 0, "pool_incomplete": 0}
    for decision in decisions:
        key = decision.get("decision") or "unknown"
        counts[key] = counts.get(key, 0) + 1
    return counts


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
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-ocr-recovered.json"))
    parser.add_argument("--precision-report", default=str(ROOT / "runs/visual-auto-20261026/precision-filter-final2.json"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--leads", default=str(ROOT / "runs/mike-strong-match-20261025/results-sprites-v15-leads.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-final-recovered.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/catalog-hint-recovery.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.4)
    parser.add_argument("--margin", type=float, default=0.02)
    parser.add_argument("--max-candidates", type=int, default=40)
    parser.add_argument("--skip-reasons", default="visual_review_rejected",
                        help="comma-separated decision reasons that must not be re-recovered")
    parser.add_argument("--tasks", default="",
                        help="optional comma-separated task ids to limit the run")
    parser.add_argument("--allow-any-studio", action=argparse.BooleanOptionalAction, default=True,
                        help="when no watermark studio is detected, search all known studios")
    parser.add_argument("--max-scene-tasks", type=int, default=2)
    parser.add_argument("--multi-face-cosine", type=float, default=0.55)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    args = parser.parse_args()

    ocr = load_script("ocr_evidence", "scripts/ocr-evidence.py")
    face = load_script("face_evidence", "scripts/face-evidence.py")
    engine = ocr.load_engine()
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = load_json(Path(args.decisions))
    report_map = {row["task_id"]: row for row in load_json(Path(args.precision_report)).get("rows", [])}
    pool = {task["task_id"]: task for task in load_json(Path(args.candidates)).get("results", [])}
    lead_map = {}
    if Path(args.leads).exists():
        for task in load_json(Path(args.leads)).get("tasks", []):
            best = task.get("best") or {}
            lead_map[task.get("task_id")] = {
                "status": task.get("lead_status") or "",
                "scene_id": best.get("scene_id"),
            }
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
    recovered = 0
    skip_reasons = {reason.strip() for reason in args.skip_reasons.split(",") if reason.strip()}
    only_tasks = {task.strip() for task in args.tasks.split(",") if task.strip()}
    for decision in payload["decisions"]:
        if decision.get("decision") == "auto_accept":
            continue
        if decision.get("reason") in skip_reasons:
            continue
        task_id = decision["task_id"]
        if only_tasks and task_id not in only_tasks:
            continue
        frames = [path for path in (decision.get("frames") or []) if (ROOT / path).exists()]
        if not frames:
            continue
        base = {"task_id": task_id, "current": decision.get("decision"),
                "reason": decision.get("reason"), "expected": [], "hints": [],
                "scanned": [], "recovered": None}
        report = report_map.get(task_id, {})
        expected = {BRAND_STUDIO[brand] for brand in report.get("target_brands") or []
                    if brand in BRAND_STUDIO}
        if not expected:
            for path in frames[:3]:
                result = ocr.ocr_image(engine, ROOT / path)
                expected |= {BRAND_STUDIO[brand] for brand in result.get("brands") or []
                             if brand in BRAND_STUDIO}
        task = pool.get(task_id, {})
        hints = [hint for hint in task.get("actor_hints") or []
                 if hint.lower() not in NOISE_HINTS and len(hint) > 2]
        hints.sort(key=lambda hint: (-len(hint), hint.lower()))
        if not expected and args.allow_any_studio and hints:
            expected = set(ALL_STUDIOS)
        base["expected"], base["hints"] = sorted(expected), hints
        if not expected or not hints:
            rows.append(base)
            continue
        seen = set()
        shortlist = []

        def scan(studios: list[str]) -> list:
            found = []
            for studio in studios:
                for hint in hints:
                    like = "%" + hint.lower() + "%"
                    for (scene_id,) in conn.execute(
                        "select distinct s.id from scenes s join previews p on p.scene_id=s.id "
                        "where s.studio_id=? and p.status='ok' and p.path is not null and "
                        "(lower(s.models_json) like ? or lower(s.title) like ?) limit 8",
                        (studio, like, like),
                    ):
                        if scene_id in seen:
                            continue
                        seen.add(scene_id)
                        previews = catalog_previews(conn, scene_id, limit=9)
                        if len(previews) < 3:
                            continue
                        features = candidate_features(frames, previews)
                        score = fixed_score(features)
                        base["scanned"].append({"scene_id": scene_id, "hint": hint,
                                                "score": round(score, 4),
                                                "outfit": round(features.get("max_outfit") or 0, 4)})
                        if score >= args.threshold and (features.get("max_outfit") or 0) >= args.min_outfit:
                            found.append((score, scene_id, features, previews))
                        if len(base["scanned"]) >= args.max_candidates:
                            break
                    if len(base["scanned"]) >= args.max_candidates:
                        break
                if len(base["scanned"]) >= args.max_candidates:
                    break
            return found

        frame_emb = [item for path in frames for item in embed(path)]

        def evaluate(shortlist: list):
            shortlist.sort(key=lambda item: item[0], reverse=True)
            passing = []
            for score, scene_id, features, previews in shortlist[:5]:
                cosine = max_cosine(
                    frame_emb,
                    [item for path in catalog_previews(conn, scene_id, limit=4) for item in embed(path)],
                )
                for item in base["scanned"]:
                    if item["scene_id"] == scene_id:
                        item["face"] = round(cosine, 4) if cosine is not None else None
                        break
                if cosine is not None and cosine >= args.min_face_cosine:
                    passing.append((score, scene_id, features, previews, cosine))
            if not passing:
                return None
            passing.sort(key=lambda item: item[0], reverse=True)
            if len(passing) == 1 or (passing[0][0] - passing[1][0]) >= args.margin:
                return passing[0]
            return None

        chosen = evaluate(scan([studio for studio in ALL_STUDIOS if studio in expected]))
        if chosen is None and args.allow_any_studio:
            extra = [studio for studio in ALL_STUDIOS if studio not in expected]
            if extra:
                base["fallback_studios"] = extra
                chosen = evaluate(scan(extra))
        if not chosen:
            rows.append(base)
            continue
        lead = lead_map.get(task_id) or {}
        lead_status = lead.get("status") or ""
        if ("visual_confirmed" in lead_status and "weak" not in lead_status
                and lead.get("scene_id") != chosen[1]):
            base["skip"] = "lead_confirmed_mismatch"
            rows.append(base)
            continue
        score, scene_id, features, previews, cosine = chosen
        meta = scene_meta(conn, scene_id)
        decision["decision"] = "auto_accept"
        decision["reason"] = "catalog_hint_corrected"
        decision["selected"] = {
            "scene_id": scene_id,
            "title": meta.get("title"),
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
        print(f"RECOVER {task_id} -> {scene_id} score={score:.3f} face={cosine:.3f} expected={sorted(expected)}")

    scene_counts = Counter(
        decision["selected"]["scene_id"] for decision in payload["decisions"]
        if decision.get("decision") == "auto_accept" and decision.get("selected")
    )
    face_by_task = {row["task_id"]: (row.get("recovered") or {}).get("face_cosine")
                    for row in rows}
    multi_vetoed = []
    for decision in payload["decisions"]:
        if decision.get("decision") != "auto_accept" or not decision.get("selected"):
            continue
        scene_id = decision["selected"]["scene_id"]
        if scene_counts[scene_id] <= args.max_scene_tasks:
            continue
        cosine = decision["selected"].get("face_cosine")
        if cosine is None:
            cosine = face_by_task.get(decision["task_id"])
        if cosine is not None and cosine >= args.multi_face_cosine:
            continue
        decision["decision"] = "abstain"
        decision["reason"] = "multi_task_scene"
        decision["multi_task_count"] = scene_counts[scene_id]
        decision.pop("selected", None)
        multi_vetoed.append(decision["task_id"])

    out_path = Path(args.out)
    payload["counts"] = decision_counts(payload["decisions"])
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    report = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "recovered": recovered,
        "multi_task_vetoed": multi_vetoed,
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
