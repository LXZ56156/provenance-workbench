#!/usr/bin/env python3
"""Apply cheap precision vetoes to auto-accepted decisions.

Vetoes:
- weak_outfit: max_outfit < 0.5 (the HSV-only score is too permissive)
- brand_mismatch: target watermark brand group differs from candidate studio group
- face_mismatch: clear faces on both sides with max cosine < 0.25
- unverified_replacement: attractor replacement without saved outfit features

No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


BRAND_GROUP = {
    "EVIL ANGEL": "evilangel",
    "TRUE ANAL": "mike",
    "ALL ANAL": "mike",
    "ANAL ONLY": "mike",
    "NYMPHO": "mike",
    "SWALLOWED": "mike",
    "PERVCITY": "mike",
    "MIKE ADRIANO": "mike",
    "BANGBROS": "external",
}
BRAND_STUDIO = {
    "EVIL ANGEL": "evilangel",
    "TRUE ANAL": "trueanal",
    "ALL ANAL": "allanal",
    "ANAL ONLY": "analonly",
    "NYMPHO": "nympho",
    "SWALLOWED": "swallowed",
    "PERVCITY": "pervcity",
}
MIKE_STUDIOS = {"trueanal", "allanal", "analonly", "nympho", "swallowed", "pervcity"}


def studio_group(scene_id: str) -> str:
    studio = (scene_id or "").split(":", 1)[0]
    if studio == "evilangel":
        return "evilangel"
    if studio in MIKE_STUDIOS:
        return "mike"
    return "external"


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-suppressed-best2.json"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--leads", default=str(ROOT / "runs/mike-strong-match-20261025/results-sprites-v15-leads.json"))
    parser.add_argument("--face-cosines", default=str(ROOT / "runs/visual-auto-20261026/face-cosines.json"))
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-precision.json"))
    parser.add_argument("--report", default=str(ROOT / "runs/visual-auto-20261026/precision-filter.json"))
    parser.add_argument("--min-outfit", type=float, default=0.5)
    parser.add_argument("--min-face-cosine", type=float, default=0.25)
    parser.add_argument("--max-scene-tasks", type=int, default=2)
    args = parser.parse_args()

    ocr = load_script("ocr_evidence", "scripts/ocr-evidence.py")
    engine = ocr.load_engine()
    payload = load_json(Path(args.decisions))
    face_rows = {row["task_id"]: row for row in load_json(Path(args.face_cosines)).get("rows", [])}
    candidate_payload = load_json(Path(args.candidates))
    task_map = {task["task_id"]: task for task in candidate_payload.get("results", [])}
    noise = {"mike adriano", "l.t.", "adriano"}
    lead_status = {}
    if Path(args.leads).exists():
        lead_payload = load_json(Path(args.leads))
        lead_status = {
            task["task_id"]: task.get("lead_status") or ""
            for task in lead_payload.get("tasks", [])
        }
    conn = sqlite3.connect(str(ROOT / "data/catalog.sqlite"))

    rows = []
    counts = {"auto_accept": 0, "vetoed": 0}
    for decision in payload["decisions"]:
        if decision["decision"] != "auto_accept" or not decision.get("selected"):
            continue
        counts["auto_accept"] += 1
        scene_id = decision["selected"]["scene_id"]
        features = decision["selected"].get("features") or {}
        reasons = []
        if "visual_confirmed" in lead_status.get(decision["task_id"], ""):
            reasons.append("lead_confirmed")
        if not features:
            reasons.append("unverified_replacement")
        elif (features.get("max_outfit") or 0) < args.min_outfit:
            reasons.append("weak_outfit")
        target_brands = set()
        for path in decision.get("frames", [])[:4]:
            target_brands |= set(ocr.ocr_image(engine, ROOT / path)["brands"])
        target_groups = {BRAND_GROUP[brand] for brand in target_brands if brand in BRAND_GROUP}
        candidate_group = studio_group(scene_id)
        if target_groups and candidate_group not in target_groups:
            reasons.append("brand_mismatch")
        expected_studios = {
            BRAND_STUDIO[brand] for brand in target_brands if brand in BRAND_STUDIO
        }
        candidate_studio = (scene_id or "").split(":", 1)[0]
        if expected_studios and candidate_studio not in expected_studios:
            reasons.append("site_mismatch")
        face = face_rows.get(decision["task_id"], {})
        cosine = face.get("max_cosine")
        if cosine is not None and cosine < args.min_face_cosine:
            reasons.append("face_mismatch")
        task = task_map.get(decision["task_id"], {})
        hints = [
            hint for hint in task.get("actor_hints") or []
            if hint.lower() not in noise and len(hint) > 2
        ]
        candidate = next(
            (row for row in task.get("candidates") or []
             if row.get("scene_id") == scene_id),
            None,
        )
        if hints and candidate is not None:
            hits = [hit for hit in candidate.get("actor_hits") or [] if hit.lower() not in noise]
            if not hits:
                reasons.append("actor_mismatch")
        row = {
            "task_id": decision["task_id"],
            "scene_id": scene_id,
            "score": decision["selected"].get("score"),
            "margin": decision["selected"].get("margin"),
            "max_outfit": features.get("max_outfit"),
            "target_brands": sorted(target_brands),
            "expected_studios": sorted(expected_studios),
            "candidate_group": candidate_group,
            "face_cosine": cosine,
            "actor_hits": (candidate or {}).get("actor_hits"),
            "lead_status": lead_status.get(decision["task_id"]),
            "vetoes": reasons,
        }
        if reasons:
            counts["vetoed"] += 1
            decision["decision"] = "abstain"
            decision["reason"] = "precision_veto"
            decision["precision_vetoes"] = reasons
            decision.pop("selected", None)
        rows.append(row)

    scene_counts = Counter(
        decision["selected"]["scene_id"]
        for decision in payload["decisions"]
        if decision["decision"] == "auto_accept" and decision.get("selected")
    )
    for decision in payload["decisions"]:
        if decision["decision"] != "auto_accept" or not decision.get("selected"):
            continue
        scene_id = decision["selected"]["scene_id"]
        if scene_counts[scene_id] > args.max_scene_tasks:
            counts["vetoed"] += 1
            decision["decision"] = "abstain"
            decision["reason"] = "multi_task_scene"
            decision["multi_task_count"] = scene_counts[scene_id]
            decision.pop("selected", None)

    result = {
        "decisions": str(Path(args.decisions).resolve().relative_to(ROOT)),
        "min_outfit": args.min_outfit,
        "min_face_cosine": args.min_face_cosine,
        "max_scene_tasks": args.max_scene_tasks,
        "counts": counts,
        "remaining_auto_accept": sum(1 for d in payload["decisions"] if d["decision"] == "auto_accept"),
        "rows": rows,
    }
    out_path = Path(args.out)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    report_path = Path(args.report)
    report_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"}, ensure_ascii=False, indent=1))
    for row in rows:
        if row["vetoes"]:
            print(f"{row['task_id']} {row['vetoes']} outfit={row['max_outfit']} "
                  f"face={row['face_cosine']} brands={row['target_brands']} {row['scene_id'][:35]}")
    print(f"wrote {out_path} and {report_path}")


if __name__ == "__main__":
    main()
