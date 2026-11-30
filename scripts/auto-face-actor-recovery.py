#!/usr/bin/env python3
"""Recover scenes by visual performer identification (local only).

Twitter text hints are often wrong. This script matches target-frame faces
against a per-studio face index built from catalog previews, derives the
performer(s) from the matched scenes, retrieves their scenes, and verifies the
best one with outfit + face + margin.

No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import sqlite3
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import candidate_features, catalog_previews  # noqa: E402

NOISE_HINTS = {"mike adriano", "l.t.", "adriano"}
BRAND_STUDIO = {
    "EVIL ANGEL": "evilangel",
    "TRUE ANAL": "trueanal",
    "ALL ANAL": "allanal",
    "ANAL ONLY": "analonly",
    "NYMPHO": "nympho",
    "SWALLOWED": "swallowed",
    "PERVCITY": "pervcity",
}
ALL_STUDIOS = ["trueanal", "analonly", "allanal", "nympho", "swallowed", "pervcity", "evilangel"]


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
        return {"scene_id": scene_id, "studio": scene_id.split(":", 1)[0], "url": None, "title": None}
    return {"scene_id": row[0], "studio": row[1], "url": row[2], "title": row[3]}


KNOWN_MALE_PERFORMERS = {
    "mike adriano", "mick blue", "manuel ferrara", "james deen", "johnny sins",
    "mark wood", "toni ribas", "ramon nomar", "steve holmes", "alex legend",
    "chris strokes", "eric everhard", "kieran lee", "logan long", "danny mountain",
    "charles dera", "seth gamble", "van wylde", "king noire", "rocco siffredi",
    "nacho vidal", "tommy pistol", "quinton james", "jordan ash", "alex mack", "jmac"
}

def single_cast_models(raw: str | None) -> list[str]:
    """Attribute female faces safely in single-performer and 2-person (male+female) scenes."""
    try:
        names = [str(name) for name in json.loads(str(raw or "[]")) if str(name).strip()]
    except (TypeError, ValueError):
        return []
    if len(names) == 1:
        return names
    females = [name for name in names if name.lower() not in NOISE_HINTS and name.lower() not in KNOWN_MALE_PERFORMERS]
    return females[:1] if len(females) == 1 else females


class FaceIndex:
    def __init__(self, path: Path):
        data = np.load(path, allow_pickle=True)
        self.vectors = data["vectors"].astype(np.float32)
        self.scene_ids = [str(item) for item in data["scene_ids"]]
        self.models = list(data["models"])

    def top_scenes(self, query: np.ndarray, limit: int = 8) -> list[tuple[float, str, list]]:
        if not len(self.vectors) or not len(query):
            return []
        scores = query @ self.vectors.T
        best = scores.max(axis=0)
        order = np.argsort(best)[::-1]
        seen = set()
        rows = []
        for index in order:
            scene_id = self.scene_ids[index]
            if scene_id in seen:
                continue
            seen.add(scene_id)
            model_list = single_cast_models(self.models[index])
            rows.append((float(best[index]), scene_id, model_list))
            if len(rows) >= limit:
                break
        return rows


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-final-recovered7.json"))
    parser.add_argument("--precision-report", default=str(ROOT / "runs/visual-auto-20261026/precision-filter-final2.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--index-dir", default=str(ROOT / "data/face-index"))
    parser.add_argument("--leads", default=str(ROOT / "runs/mike-strong-match-20261025/results-sprites-v15-leads.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-face-recovered.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/face-actor-recovery.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.55)
    parser.add_argument("--min-id-cosine", type=float, default=0.55)
    parser.add_argument("--margin", type=float, default=0.05)
    parser.add_argument("--max-performers", type=int, default=3)
    parser.add_argument("--max-per-performer", type=int, default=12)
    parser.add_argument("--max-scene-tasks", type=int, default=2)
    parser.add_argument("--multi-face-cosine", type=float, default=0.55)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    parser.add_argument("--high-face-cosine", type=float, default=0.70,
                        help="very high identity match; allows a single-preview scene to be accepted")
    parser.add_argument("--high-face-min-score", type=float, default=1.4)
    parser.add_argument("--high-face-min-outfit", type=float, default=0.4)
    parser.add_argument("--high-face-min-width", type=float, default=320.0)
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--skip-reasons", default="visual_review_rejected",
                        help="comma-separated decision reasons that must not be re-recovered")
    parser.add_argument("--tasks", default="",
                        help="optional comma-separated task ids to limit the run")
    args = parser.parse_args()

    ocr = load_script("ocr_evidence", "scripts/ocr-evidence.py")
    face = load_script("face_evidence", "scripts/face-evidence.py")
    engine = ocr.load_engine()
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = load_json(Path(args.decisions))
    pool = {}
    if Path(args.candidates).exists():
        for task in load_json(Path(args.candidates)).get("results", []):
            pool[task.get("task_id")] = task.get("actor_hints") or []
    report_map = {row["task_id"]: row for row in load_json(Path(args.precision_report)).get("rows", [])}
    lead_map = {}
    if Path(args.leads).exists():
        for task in load_json(Path(args.leads)).get("tasks", []):
            best = task.get("best") or {}
            lead_map[task.get("task_id")] = {"status": task.get("lead_status") or "",
                                             "scene_id": best.get("scene_id")}
    indexes: dict[str, FaceIndex] = {}
    embeddings: dict[str, list] = {}

    def index_for(studio: str) -> FaceIndex | None:
        if studio not in indexes:
            path = Path(args.index_dir) / f"{studio}.npz"
            if not path.exists():
                return None
            indexes[studio] = FaceIndex(path)
        return indexes[studio]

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
        frame_vectors = [item for path in frames for item in embed(path)]
        base = {"task_id": task_id, "current": decision.get("decision"),
                "reason": decision.get("reason"), "expected": [], "performers": [],
                "matches": [], "recovered": None}
        if not frame_vectors:
            base["skip"] = "no_frame_faces"
            rows.append(base)
            continue
        report = report_map.get(task_id, {})
        expected = {BRAND_STUDIO[brand] for brand in report.get("target_brands") or []
                    if brand in BRAND_STUDIO}
        if not expected:
            for path in frames[:3]:
                result = ocr.ocr_image(engine, ROOT / path)
                expected |= {BRAND_STUDIO[brand] for brand in result.get("brands") or []
                             if brand in BRAND_STUDIO}
        studios = [studio for studio in ALL_STUDIOS if studio in expected] if expected else ALL_STUDIOS
        base["expected"] = studios
        query = np.asarray(frame_vectors, dtype=np.float32)
        performer_scores = defaultdict(float)
        scene_matches = []
        for studio in studios:
            index = index_for(studio)
            if index is None:
                continue
            for cosine, scene_id, models in index.top_scenes(query, limit=6):
                if cosine < args.min_id_cosine:
                    continue
                scene_matches.append({"scene_id": scene_id, "cosine": round(cosine, 4), "models": models})
                for model in models:
                    if model and model.lower() not in NOISE_HINTS:
                        performer_scores[model] += cosine
        base["matches"] = scene_matches[:8]
        hints = pool.get(task_id) or []
        task_text = ((decision.get("task_name") or "") + " " + " ".join(hints)).lower()
        high_shortlist = []
        for match in scene_matches[:3]:
            if match["cosine"] < args.high_face_cosine:
                continue
            matched = [name for name in match.get("models") or [] if name]
            if not matched:
                continue
            previews = catalog_previews(conn, match["scene_id"], limit=9)
            if not previews:
                continue
            high_res = conn.execute(
                "select count(*) from previews where scene_id=? and status='ok' and width>=?",
                (match["scene_id"], args.high_face_min_width),
            ).fetchone()[0]
            if not high_res:
                continue
            features = candidate_features(frames, previews)
            score = fixed_score(features)
            if score < args.high_face_min_score or (features.get("max_outfit") or 0) < args.high_face_min_outfit:
                continue
            high_shortlist.append((score, match["scene_id"], matched[0], features, previews, match["cosine"]))
        performers = [name for name, _ in sorted(performer_scores.items(), key=lambda item: item[1], reverse=True)]
        base["performers"] = performers[: args.max_performers]
        if not performers:
            base["skip"] = "no_performer_match"
            rows.append(base)
            continue
        seen = set()
        shortlist = []
        for performer in performers[: args.max_performers]:
            like = "%" + performer.lower() + "%"
            for (scene_id,) in conn.execute(
                "select distinct s.id from scenes s join previews p on p.scene_id=s.id "
                "where s.studio_id in (" + ",".join("?" * len(studios)) + ") "
                "and p.status='ok' and p.path is not null and lower(s.models_json) like ? limit ?",
                (*studios, like, args.max_per_performer),
            ):
                if scene_id in seen:
                    continue
                seen.add(scene_id)
                previews = catalog_previews(conn, scene_id, limit=9)
                if len(previews) < 3:
                    continue
                features = candidate_features(frames, previews)
                score = fixed_score(features)
                if score < args.threshold or (features.get("max_outfit") or 0) < args.min_outfit:
                    continue
                cosine = max_cosine(frame_vectors,
                                    [item for path in catalog_previews(conn, scene_id, limit=4)
                                     for item in embed(path)])
                base["matches"].append({"scene_id": scene_id, "performer": performer,
                                        "score": round(score, 4),
                                        "outfit": round(features.get("max_outfit") or 0, 4),
                                        "face": round(cosine, 4) if cosine is not None else None})
                if cosine is not None and cosine >= args.min_face_cosine:
                    shortlist.append((score, scene_id, performer, features, previews, cosine))
        shortlist.sort(key=lambda item: item[0], reverse=True)
        chosen = None
        chosen_reason = "face_actor_corrected"
        if shortlist:
            if len(shortlist) == 1 or (shortlist[0][0] - shortlist[1][0]) >= args.margin:
                chosen = shortlist[0]
        if not chosen and high_shortlist:
            high_shortlist.sort(key=lambda item: item[0], reverse=True)
            if len(high_shortlist) == 1 or (high_shortlist[0][0] - high_shortlist[1][0]) >= args.margin:
                chosen = high_shortlist[0]
                chosen_reason = "high_face_corrected"
        if not chosen:
            base["skip"] = "no_verified_performer_scene"
            rows.append(base)
            continue
        score, scene_id, performer, features, previews, cosine = chosen
        lead = lead_map.get(task_id) or {}
        lead_status = lead.get("status") or ""
        if ("visual_confirmed" in lead_status and "weak" not in lead_status
                and lead.get("scene_id") != scene_id):
            base["skip"] = "lead_confirmed_mismatch"
            rows.append(base)
            continue
        meta = scene_meta(conn, scene_id)
        decision["decision"] = "auto_accept"
        decision["reason"] = chosen_reason
        decision["selected"] = {
            "scene_id": scene_id,
            "title": meta.get("title"),
            "url": meta.get("url"),
            "studio": meta.get("studio"),
            "preview_shots": len(previews),
            "pool_complete": len(previews) >= 3,
            "score": round(score, 4),
            "probability": round(1.0 / (1.0 + math.exp(-(score - args.threshold))), 4),
            "margin": None,
            "inliers": 0,
            "features": features,
            "face_cosine": round(cosine, 4),
            "identified_performer": performer,
        }
        base["recovered"] = {"scene_id": scene_id, "performer": performer,
                             "score": round(score, 4), "face_cosine": round(cosine, 4),
                             "reason": chosen_reason}
        recovered += 1
        rows.append(base)
        print(f"RECOVER {task_id} -> {scene_id} performer={performer} reason={chosen_reason} "
              f"score={score:.3f} face={cosine:.3f}")

    scene_counts = Counter(
        decision["selected"]["scene_id"] for decision in payload["decisions"]
        if decision.get("decision") == "auto_accept" and decision.get("selected")
    )
    multi_vetoed = []
    for decision in payload["decisions"]:
        if decision.get("decision") != "auto_accept" or not decision.get("selected"):
            continue
        scene_id = decision["selected"]["scene_id"]
        if scene_counts[scene_id] <= args.max_scene_tasks:
            continue
        cosine = decision["selected"].get("face_cosine")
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
