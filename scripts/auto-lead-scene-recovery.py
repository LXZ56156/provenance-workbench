#!/usr/bin/env python3
"""Accept user-verified Lens/Yandex leads that the candidate pool never contained.

A lead is eligible only when the independent lead verification marked it
`exact_visual_confirmed` or `exact_visual_confirmed_public_mirror`. Official
scene leads are re-checked against catalog previews (outfit + face + SIFT);
public-mirror leads must clear the recorded SIFT/dino/outfit evidence floor.
No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import math
import sqlite3
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import (  # noqa: E402
    candidate_features,
    candidate_inliers,
    catalog_previews,
)

ELIGIBLE_STATUS = {"exact_visual_confirmed", "exact_visual_confirmed_public_mirror"}
PUBLIC_MIRROR_MIN_INLIERS = 20
PUBLIC_MIRROR_MIN_DINO = 0.44
PUBLIC_MIRROR_MIN_OUTFIT = 0.57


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


def public_mirror_gate(lead: dict) -> tuple[bool, str]:
    evidence = lead.get("evidence") or {}
    inliers = max(int(evidence.get("mirror_sift_max_inliers") or 0),
                  int(evidence.get("sift_max_inliers") or 0))
    dino = float(evidence.get("dino_best") or 0)
    outfit = float(evidence.get("outfit_best") or 0)
    if inliers < PUBLIC_MIRROR_MIN_INLIERS:
        return False, f"sift_inliers={inliers}<{PUBLIC_MIRROR_MIN_INLIERS}"
    if dino < PUBLIC_MIRROR_MIN_DINO:
        return False, f"dino={dino:.3f}<{PUBLIC_MIRROR_MIN_DINO}"
    if outfit < PUBLIC_MIRROR_MIN_OUTFIT:
        return False, f"outfit={outfit:.3f}<{PUBLIC_MIRROR_MIN_OUTFIT}"
    return True, f"sift={inliers} dino={dino:.3f} outfit={outfit:.3f}"


def scene_meta(conn: sqlite3.Connection, scene_id: str) -> dict:
    row = conn.execute("select id, studio_id, url, title from scenes where id=?", (scene_id,)).fetchone()
    if not row:
        return {"scene_id": scene_id, "studio": scene_id.split(":", 1)[0], "url": None, "title": None}
    return {"scene_id": row[0], "studio": row[1], "url": row[2], "title": row[3]}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-face-reviewed.json"))
    parser.add_argument("--leads", default=str(ROOT / "data/mike/lead-verification-2026-10-25.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-lead-recovered.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/lead-scene-recovery.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.4)
    parser.add_argument("--min-sift-inliers", type=int, default=8)
    parser.add_argument("--min-face-score", type=float, default=0.55)
    parser.add_argument("--min-face-size", type=float, default=48.0)
    args = parser.parse_args()

    face = load_script("face_evidence_lead", "scripts/face-evidence.py")
    app = face.load_app()
    conn = sqlite3.connect(args.catalog)
    payload = json.loads(Path(args.decisions).read_text(encoding="utf-8"))
    leads = {item["task_id"]: item for item in
             json.loads(Path(args.leads).read_text(encoding="utf-8")).get("tasks", [])}
    embeddings: dict[str, list] = {}

    def embed(path: str) -> list:
        if path not in embeddings:
            embeddings[path] = [row["embedding"] for row in face.faces_for(
                app, ROOT / path, args.min_face_score, args.min_face_size) if row.get("embedding")]
        return embeddings[path]

    rows = []
    recovered = 0
    for decision in payload["decisions"]:
        if decision.get("decision") == "auto_accept":
            continue
        task_id = decision["task_id"]
        lead = leads.get(task_id)
        base = {"task_id": task_id, "current": decision.get("decision"),
                "reason": decision.get("reason"), "status": None, "recovered": None}
        if not lead:
            base["skip"] = "no_lead"
            rows.append(base)
            continue
        status = lead.get("status") or ""
        base["status"] = status
        if status not in ELIGIBLE_STATUS:
            base["skip"] = "lead_not_exact"
            rows.append(base)
            continue
        official_scene_id = lead.get("official_scene_id")
        evidence = lead.get("evidence") or {}
        if official_scene_id:
            previews = catalog_previews(conn, official_scene_id, limit=9)
            frames = [path for path in decision.get("frames") or [] if (ROOT / path).exists()]
            if len(previews) < 3 or not frames:
                base["skip"] = "official_previews_incomplete"
                rows.append(base)
                continue
            features = candidate_features(frames, previews)
            score = fixed_score(features)
            inliers = candidate_inliers(frames, previews)
            cosine = max_cosine(
                [item for path in frames for item in embed(path)],
                [item for path in catalog_previews(conn, official_scene_id, limit=4) for item in embed(path)],
            )
            base.update({"score": round(score, 4), "outfit": round(features.get("max_outfit") or 0, 4),
                         "sift_inliers": inliers, "face_cosine": round(cosine, 4) if cosine is not None else None})
            if score < args.threshold or (features.get("max_outfit") or 0) < args.min_outfit:
                base["skip"] = "official_visual_gate_failed"
                rows.append(base)
                continue
            if (cosine is None or cosine < args.min_face_cosine) and inliers < args.min_sift_inliers:
                base["skip"] = "no_face_or_sift"
                rows.append(base)
                continue
            if int(evidence.get("sift_max_inliers") or 0) < 10 and int(evidence.get("mirror_sift_max_inliers") or 0) < 20:
                base["skip"] = "lead_evidence_weak"
                rows.append(base)
                continue
            meta = scene_meta(conn, official_scene_id)
            selected = {
                "scene_id": official_scene_id, "title": meta.get("title"), "url": meta.get("url"),
                "studio": meta.get("studio"), "preview_shots": len(previews), "pool_complete": True,
                "score": round(score, 4),
                "probability": round(1.0 / (1.0 + math.exp(-(score - args.threshold))), 4),
                "margin": None, "inliers": inliers, "features": features,
                "face_cosine": round(cosine, 4) if cosine is not None else None,
                "lead_engine": lead.get("lead_engine"), "lead_rank": lead.get("lead_rank"),
                "lead_status": status,
            }
            gate = f"official score={score:.3f} outfit={features.get('max_outfit'):.3f} sift={inliers} face={cosine}"
        else:
            ok, gate = public_mirror_gate(lead)
            if not ok:
                base["skip"] = "public_mirror_evidence_weak"
                rows.append(base)
                continue
            if not lead.get("public_mirror_url"):
                base["skip"] = "no_mirror_url"
                rows.append(base)
                continue
            selected = {
                "scene_id": f"lead:{task_id}:{lead.get('lead_engine') or 'lens'}:{lead.get('lead_rank') or 1}",
                "title": lead.get("scene_title"), "url": lead.get("public_mirror_url"),
                "studio": lead.get("studio"), "preview_shots": 1, "pool_complete": False,
                "score": round(2.0 * float(evidence.get("outfit_best") or 0)
                               + float(evidence.get("dino_best") or 0), 4),
                "probability": None, "margin": None,
                "inliers": int(max(int(evidence.get("mirror_sift_max_inliers") or 0),
                                   int(evidence.get("sift_max_inliers") or 0))),
                "features": evidence, "face_cosine": None,
                "lead_engine": lead.get("lead_engine"), "lead_rank": lead.get("lead_rank"),
                "lead_status": status, "cast_kind": lead.get("cast_kind") or "public_mirror",
                "lead_thumbnail": lead.get("lead_thumbnail"),
            }
        decision["decision"] = "auto_accept"
        decision["reason"] = "lead_scene_corrected"
        decision["selected"] = selected
        base["recovered"] = {"scene_id": selected["scene_id"], "gate": gate}
        recovered += 1
        rows.append(base)
        print(f"RECOVER {task_id} -> {selected['scene_id']} {gate}")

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
