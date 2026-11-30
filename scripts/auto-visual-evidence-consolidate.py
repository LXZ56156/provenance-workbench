#!/usr/bin/env python3
"""Consolidate the six visually reviewed tasks into auto or abstain.

This is a post-review audit, not a new candidate search. For each task whose
final reason is `visual_review_accepted`, it checks whether an existing
deterministic rule already carried the same selected scene:

- upstream OCR-name recovery (auto_accept / ocr_name_corrected)
- upstream site fallback (auto_accept / site_fallback)
- high-face rule (face >= 0.65, matched performer in a high-confidence hint,
  score >= 1.4, outfit >= 0.4)
- no-face hint rule (no frame faces, score >= 3.0, outfit >= 0.7,
  DINO max >= 0.55, >= 9 previews, scene model in a high-confidence hint)

Tasks that fail every rule become `abstain`, with the reviewed scene kept only
as `verified_scene` for audit. No cloud writes.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HIGH_KINDS = {"task_name", "task_member", "task_blocker", "ocr_frame"}
FILENAME_REASON = {
    "decisions-all-final-recovered7.json": "ocr_name_corrected",
    "decisions-all-final-fallback.json": "site_fallback",
}


def load(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-visual-reviewed.json"))
    parser.add_argument("--features", default=str(ROOT / "scratch/six-full-features.json"))
    parser.add_argument("--face-evidence", default=str(ROOT / "runs/visual-auto-20261026/face-actor-recovery.json"))
    parser.add_argument("--ocr-decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-final-recovered7.json"))
    parser.add_argument("--site-decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-final-fallback.json"))
    parser.add_argument("--hints", default=str(ROOT / "data/mike/actor-hints.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-auto-final.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/auto-evidence-consolidate.json"))
    args = parser.parse_args()

    payload = load(Path(args.decisions))
    features = {(row["task_id"], row["scene_id"]): row for row in load(Path(args.features))}
    face_rows = {row["task_id"]: row for row in load(Path(args.face_evidence)).get("rows", [])}
    ocr = {row["task_id"]: row for row in load(Path(args.ocr_decisions)).get("decisions", [])}
    site = {row["task_id"]: row for row in load(Path(args.site_decisions)).get("decisions", [])}
    hints = {row["task_id"]: row for row in load(Path(args.hints)).get("results", [])}
    conn = sqlite3.connect(args.catalog)

    report = []
    for decision in payload["decisions"]:
        if decision.get("reason") != "visual_review_accepted":
            continue
        task_id = decision["task_id"]
        selected = decision.get("selected") or {}
        scene_id = selected.get("scene_id")
        feat = features.get((task_id, scene_id)) or {}
        high_names = []
        for actor in (hints.get(task_id) or {}).get("actors", []):
            if actor.get("mike"):
                continue
            if set(actor.get("source_kinds") or []) & HIGH_KINDS:
                high_names.append(actor["name"].lower())
        try:
            models = [str(name).lower() for name in selected.get("models") or []]
        except Exception:
            models = []
        if not models:
            row = conn.execute("select models_json from scenes where id=?", (scene_id,)).fetchone()
            if row:
                try:
                    models = [str(name).lower() for name in json.loads(row[0] or "[]")]
                except Exception:
                    models = []
        model_hits = [name for name in high_names
                      if any(name == model or name in model or model in name for model in models)]
        face_match = None
        for match in (face_rows.get(task_id) or {}).get("matches", []):
            if match.get("scene_id") == scene_id and match.get("cosine") is not None:
                face_match = float(match["cosine"])
        evidence = {
            "task_id": task_id,
            "selected_scene_id": scene_id,
            "score": feat.get("score"),
            "outfit": feat.get("outfit"),
            "dino_max": feat.get("dino_max"),
            "bg_max": feat.get("bg_max"),
            "previews": feat.get("previews"),
            "face_cosine": face_match,
            "high_confidence_hints": high_names,
            "scene_models": models,
            "model_hits": model_hits,
            "upstream_ocr": (ocr.get(task_id) or {}).get("reason"),
            "upstream_ocr_scene": ((ocr.get(task_id) or {}).get("selected") or {}).get("scene_id"),
            "upstream_site": (site.get(task_id) or {}).get("reason"),
            "upstream_site_scene": ((site.get(task_id) or {}).get("selected") or {}).get("scene_id"),
            "checks": {},
        }
        checks = evidence["checks"]
        checks["ocr_name"] = bool(
            evidence["upstream_ocr"] == "ocr_name_corrected"
            and evidence["upstream_ocr_scene"] == scene_id
        )
        checks["site_fallback"] = bool(
            evidence["upstream_site"] == "site_fallback"
            and evidence["upstream_site_scene"] == scene_id
        )
        checks["high_face"] = bool(
            face_match is not None and face_match >= 0.65 and model_hits
            and (feat.get("score") or 0) >= 1.4 and (feat.get("outfit") or 0) >= 0.4
        )
        checks["no_face_hint"] = bool(
            face_match is None and model_hits
            and (feat.get("score") or 0) >= 3.0 and (feat.get("outfit") or 0) >= 0.7
            and (feat.get("dino_max") or 0) >= 0.55 and (feat.get("previews") or 0) >= 9
        )
        reason = None
        if checks["ocr_name"]:
            reason = "ocr_name_corrected"
        elif checks["site_fallback"]:
            reason = "site_fallback"
        elif checks["high_face"]:
            reason = "high_face_corrected"
        elif checks["no_face_hint"]:
            reason = "hint_scene_corrected"
        if reason:
            decision["decision"] = "auto_accept"
            decision["reason"] = reason
            decision["auto_evidence"] = evidence
            decision["review_note"] = None
            decision["review_evidence"] = None
        else:
            decision["decision"] = "abstain"
            decision["reason"] = "visual_review_only_no_safe_auto_evidence"
            decision["verified_scene"] = decision.pop("selected", None)
            decision["auto_evidence"] = evidence
        evidence["result"] = reason or "abstain"
        report.append(evidence)

    counts = {}
    for decision in payload["decisions"]:
        counts[decision.get("decision")] = counts.get(decision.get("decision"), 0) + 1
    out = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source_decisions": Path(args.decisions).relative_to(ROOT).as_posix(),
        "counts": counts,
        "cloud_writes": 0,
        "report": report,
        "decisions": payload["decisions"],
    }
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    Path(args.report).write_text(json.dumps({
        "schema_version": 1,
        "created_at_utc": out["created_at_utc"],
        "counts": counts,
        "cloud_writes": 0,
        "results": report,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"counts": counts, "cloud_writes": 0}, ensure_ascii=False, indent=1))
    for row in report:
        print(row["task_id"], row["result"], row["checks"],
              "score", row["score"], "outfit", row["outfit"],
              "dino", row["dino_max"], "face", row["face_cosine"],
              "hits", row["model_hits"])
    print("wrote", args.out)
    print("wrote", args.report)


if __name__ == "__main__":
    main()
