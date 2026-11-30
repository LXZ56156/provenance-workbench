#!/usr/bin/env python3
"""Recover fixed-gate decisions with site-aware verification (local only).

The fixed visual gate ranks scenes by outfit colour. Two systematic false
negatives remain in the precision filter:

* Distributor watermarks: a clip downloaded from EvilAngel.com can show a
  PervCity scene, so ``site_mismatch`` alone must not veto an otherwise
  face-corroborated match.
* Same-actress hard negatives: sister sites host different scenes of the same
  performer. Face cosine alone cannot separate them, so when the watermark is
  site-specific the full candidate pool is scanned for a same-site scene that
  passes outfit, face and actor-metadata checks.

Rules applied to every fixed-gate ``auto_accept``:
1. ``lead_confirmed`` -> abstain.
2. ``max_outfit < 0.5`` -> abstain.
3. face present and < 0.25 -> try same-site correction, else abstain.
4. site mismatch -> same-site correction; else accept only with face >= 0.4.
5. site match -> accept unless actor metadata contradicts with no face evidence.
6. a scene used by more than two tasks keeps only face >= 0.4 tasks.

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
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-final.json"))
    parser.add_argument("--precision-report", default=str(ROOT / "runs/visual-auto-20261026/precision-filter-final2.json"))
    parser.add_argument("--face-cosines", default=str(ROOT / "runs/visual-auto-20261026/face-cosines-final.json"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--leads", default=str(ROOT / "runs/mike-strong-match-20261025/results-sprites-v15-leads.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-recovered.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/site-recovery.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.25)
    parser.add_argument("--site-face-cosine", type=float, default=0.35)
    parser.add_argument("--correction-face-cosine", type=float, default=0.4)
    parser.add_argument("--max-scene-tasks", type=int, default=2)
    parser.add_argument("--multi-face-cosine", type=float, default=0.55)
    parser.add_argument("--actor-override-face", type=float, default=0.6)
    parser.add_argument("--actor-override-outfit", type=float, default=0.6)
    parser.add_argument("--max-correction-candidates", type=int, default=20)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    args = parser.parse_args()

    face = load_script("face_evidence", "scripts/face-evidence.py")
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = load_json(Path(args.decisions))
    precision = load_json(Path(args.precision_report))
    report_map = {row["task_id"]: row for row in precision.get("rows", [])}
    face_map = {row["task_id"]: row.get("max_cosine")
                for row in load_json(Path(args.face_cosines)).get("rows", [])}
    candidate_payload = load_json(Path(args.candidates))
    task_map = {task["task_id"]: task for task in candidate_payload.get("results", [])}
    lead_status = {}
    if Path(args.leads).exists():
        lead_status = {
            task["task_id"]: task.get("lead_status") or ""
            for task in load_json(Path(args.leads)).get("tasks", [])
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

    def face_cosine(frames: list[str], scene_id: str) -> float | None:
        previews = catalog_previews(conn, scene_id, limit=4)
        return max_cosine(
            [item for path in frames for item in embed(path)],
            [item for path in previews for item in embed(path)],
        )

    rows = []
    accepted = 0
    for decision in payload["decisions"]:
        if decision.get("decision") != "auto_accept" or not decision.get("selected"):
            continue
        task_id = decision["task_id"]
        selected = decision["selected"]
        scene_id = selected["scene_id"]
        features = selected.get("features") or {}
        report = report_map.get(task_id, {})
        expected = set(report.get("expected_studios") or [])
        original_face = face_map.get(task_id)
        base = {
            "task_id": task_id,
            "scene_id": scene_id,
            "score": selected.get("score"),
            "max_outfit": features.get("max_outfit"),
            "face_cosine": original_face,
            "expected_studios": sorted(expected),
            "site_mismatch": bool(expected) and scene_id.split(":", 1)[0] not in expected,
            "action": None,
            "reason": None,
            "corrected_to": None,
            "correction": None,
        }
        if "visual_confirmed" in lead_status.get(task_id, ""):
            base["action"], base["reason"] = "abstain", "lead_confirmed"
            decision["decision"] = "abstain"
            decision["reason"] = "lead_confirmed"
            decision.pop("selected", None)
            rows.append(base)
            continue
        if (features.get("max_outfit") or 0) < args.min_outfit:
            base["action"], base["reason"] = "abstain", "weak_outfit"
            decision["decision"] = "abstain"
            decision["reason"] = "weak_outfit"
            decision.pop("selected", None)
            rows.append(base)
            continue

        face_problem = original_face is not None and original_face < args.min_face_cosine
        task = task_map.get(task_id, {})
        hints = [hint for hint in task.get("actor_hints") or []
                 if hint.lower() not in NOISE_HINTS and len(hint) > 2]
        candidate = next(
            (item for item in task.get("candidates") or [] if item.get("scene_id") == scene_id),
            None,
        )
        hits = [hit.lower() for hit in (candidate or {}).get("actor_hits") or []]
        actor_conflict = bool(hints and candidate is not None and not hits)
        override_ok = (original_face is not None
                       and original_face >= args.actor_override_face
                       and (features.get("max_outfit") or 0) >= args.actor_override_outfit)
        need_correction = face_problem or base["site_mismatch"] or (actor_conflict and not override_ok)
        correction = None
        if need_correction and expected:
            shortlist = []
            for candidate in task.get("candidates") or []:
                cand_id = candidate.get("scene_id")
                if cand_id == scene_id or cand_id.split(":", 1)[0] not in expected:
                    continue
                hits = [hit for hit in candidate.get("actor_hits") or []
                        if hit.lower() not in NOISE_HINTS]
                if hints and not hits:
                    continue
                previews = catalog_previews(conn, cand_id, limit=9)
                if len(previews) < 3:
                    continue
                feats = candidate_features(decision.get("frames") or [], previews)
                score = fixed_score(feats)
                base.setdefault("scanned", []).append({
                    "scene_id": cand_id, "score": round(score, 4),
                    "max_outfit": round(feats.get("max_outfit") or 0, 4),
                    "hits": hits,
                })
                if score >= args.threshold and (feats.get("max_outfit") or 0) >= args.min_outfit:
                    shortlist.append((score, cand_id, feats, previews, candidate))
                if len(base["scanned"]) >= args.max_correction_candidates:
                    break
            shortlist.sort(key=lambda item: item[0], reverse=True)
            base["correction_attempts"] = []
            for score, cand_id, feats, previews, candidate in shortlist[:3]:
                cosine = face_cosine(decision.get("frames") or [], cand_id)
                base["correction_attempts"].append({
                    "scene_id": cand_id, "score": round(score, 4),
                    "max_outfit": round(feats.get("max_outfit") or 0, 4),
                    "face_cosine": round(cosine, 4) if cosine is not None else None,
                })
                if cosine is not None and cosine >= args.correction_face_cosine:
                    correction = {
                        "scene_id": cand_id, "score": score, "features": feats,
                        "previews": previews, "face_cosine": cosine,
                        "candidate": candidate,
                    }
                    break
            if correction:
                meta = scene_meta(conn, correction["scene_id"])
                decision["decision"] = "auto_accept"
                decision["reason"] = "site_corrected"
                decision["fallback_from"] = scene_id
                decision["selected"] = {
                    "scene_id": correction["scene_id"],
                    "title": meta.get("title") or correction["candidate"].get("title"),
                    "url": meta.get("url") or correction["candidate"].get("url"),
                    "studio": meta.get("studio"),
                    "preview_shots": len(correction["previews"]),
                    "pool_complete": len(correction["previews"]) >= 3,
                    "score": round(correction["score"], 4),
                    "probability": round(1.0 / (1.0 + math.exp(-(correction["score"] - args.threshold))), 4),
                    "margin": None,
                    "inliers": 0,
                    "features": correction["features"],
                    "face_cosine": round(correction["face_cosine"], 4),
                }
                base["action"], base["reason"] = "accept", "site_corrected"
                base["corrected_to"] = correction["scene_id"]
                base["correction"] = {
                    "score": round(correction["score"], 4),
                    "face_cosine": round(correction["face_cosine"], 4),
                    "max_outfit": correction["features"].get("max_outfit"),
                    "title": meta.get("title"),
                }
                accepted += 1
                rows.append(base)
                continue

        if actor_conflict and not override_ok:
            base["action"], base["reason"] = "abstain", "actor_mismatch"
            decision["decision"] = "abstain"
            decision["reason"] = "actor_mismatch"
            decision.pop("selected", None)
            rows.append(base)
            continue
        if face_problem:
            base["action"], base["reason"] = "abstain", "face_mismatch_uncorrected"
            decision["decision"] = "abstain"
            decision["reason"] = "face_mismatch_uncorrected"
            decision.pop("selected", None)
            rows.append(base)
            continue
        if base["site_mismatch"]:
            if original_face is not None and original_face >= args.site_face_cosine:
                base["action"], base["reason"] = "accept", "distributor_watermark"
                decision["selected"]["face_cosine"] = round(original_face, 4)
                accepted += 1
            else:
                base["action"], base["reason"] = "abstain", "site_uncorroborated"
                decision["decision"] = "abstain"
                decision["reason"] = "site_uncorroborated"
                decision.pop("selected", None)
            rows.append(base)
            continue

        base["action"], base["reason"] = "accept", "site_match"
        if original_face is not None and not decision["selected"].get("face_cosine"):
            decision["selected"]["face_cosine"] = round(original_face, 4)
        accepted += 1
        rows.append(base)

    scene_counts = Counter(
        decision["selected"]["scene_id"]
        for decision in payload["decisions"]
        if decision.get("decision") == "auto_accept" and decision.get("selected")
    )
    multi_vetoed = []
    face_by_task = {
        row["task_id"]: (row.get("correction") or {}).get("face_cosine")
        or row.get("face_cosine")
        for row in rows
    }
    for decision in payload["decisions"]:
        if decision.get("decision") != "auto_accept" or not decision.get("selected"):
            continue
        scene_id = decision["selected"]["scene_id"]
        if scene_counts[scene_id] <= args.max_scene_tasks:
            continue
        cosine = face_by_task.get(decision["task_id"])
        if cosine is not None and cosine >= args.multi_face_cosine:
            continue
        decision["decision"] = "abstain"
        decision["reason"] = "multi_task_scene"
        decision["multi_task_count"] = scene_counts[scene_id]
        decision.pop("selected", None)
        multi_vetoed.append(decision["task_id"])

    final_accepts = [
        decision["task_id"] for decision in payload["decisions"]
        if decision.get("decision") == "auto_accept"
    ]
    counts = Counter(decision.get("decision") for decision in payload["decisions"])
    report_payload = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "threshold": args.threshold,
        "min_outfit": args.min_outfit,
        "min_face_cosine": args.min_face_cosine,
        "site_face_cosine": args.site_face_cosine,
        "correction_face_cosine": args.correction_face_cosine,
        "multi_face_cosine": args.multi_face_cosine,
        "counts": dict(counts),
        "multi_task_vetoed": multi_vetoed,
        "auto_accept": final_accepts,
        "rows": rows,
    }
    out_path = Path(args.out)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    report_path = Path(args.report)
    report_path.write_text(json.dumps(report_payload, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in report_payload.items() if key != "rows"},
                     ensure_ascii=False, indent=1))
    for row in rows:
        if row["action"] == "accept" and row["reason"] != "site_match":
            print(f"ACCEPT {row['task_id']} {row['reason']}: {row['scene_id']} "
                  f"face={row['face_cosine']} -> {row['corrected_to']}")
        elif row["action"] == "abstain" and row["reason"] in {"site_uncorroborated", "face_mismatch_uncorrected"}:
            print(f"ABSTAIN {row['task_id']} {row['reason']} face={row['face_cosine']} {row['scene_id']}")
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
