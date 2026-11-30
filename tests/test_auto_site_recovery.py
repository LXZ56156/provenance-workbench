from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

RECOVERED = ROOT / "runs/visual-auto-20261026/decisions-all-recovered.json"
RECOVERY_REPORT = ROOT / "runs/visual-auto-20261026/site-recovery.json"
PRECISION_REPORT = ROOT / "runs/visual-auto-20261026/precision-filter-final2.json"
OCR_RECOVERED = ROOT / "runs/visual-auto-20261026/decisions-all-ocr-recovered.json"
OCR_REPORT = ROOT / "runs/visual-auto-20261026/ocr-name-recovery.json"
CATALOG_RECOVERED = ROOT / "runs/visual-auto-20261026/decisions-all-final-recovered.json"
CATALOG_REPORT = ROOT / "runs/visual-auto-20261026/catalog-hint-recovery.json"
FACE_REVIEWED = ROOT / "runs/visual-auto-20261026/decisions-all-face-reviewed.json"
FACE_REVIEW = ROOT / "runs/visual-auto-20261026/face-actor-review.json"
LEAD_RECOVERED = ROOT / "runs/visual-auto-20261026/decisions-all-lead-recovered.json"
LEAD_REPORT = ROOT / "runs/visual-auto-20261026/lead-scene-recovery.json"
VISUAL_REVIEWED = ROOT / "runs/visual-auto-20261026/decisions-all-visual-reviewed.json"
VISUAL_REVIEW = ROOT / "runs/visual-auto-20261026/visual-review-20261026.json"


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


recovery = load_script("auto_site_fallback", "scripts/auto-site-fallback.py")
chain = load_script("visual_match_auto_chain", "scripts/visual-match-auto-chain.py")


def test_chain_dry_run_step() -> None:
    assert chain.run_step("dry", [sys.executable, "-c", "print('ok')"], True) == 0


def test_fixed_score_is_monotonic() -> None:
    low = {"max_outfit": 0.2, "max_outfit_hsv": 1.0, "outfit_hsv_previews_60": 1}
    high = {"max_outfit": 0.8, "max_outfit_hsv": 1.0, "outfit_hsv_previews_60": 1}
    assert recovery.fixed_score(high) > recovery.fixed_score(low)


@pytest.mark.skipif(not (RECOVERED.exists() and RECOVERY_REPORT.exists()),
                    reason="recovery artifacts not generated")
def test_recovered_accepts_respect_gates() -> None:
    decisions = json.loads(RECOVERED.read_text(encoding="utf-8"))["decisions"]
    report = json.loads(RECOVERY_REPORT.read_text(encoding="utf-8"))
    accepted = [row for row in decisions if row["decision"] == "auto_accept"]
    assert {row["task_id"] for row in accepted} == set(report["auto_accept"])
    for row in accepted:
        selected = row["selected"]
        assert (selected.get("features") or {}).get("max_outfit", 0) >= 0.5
        assert selected.get("scene_id")
        if selected.get("face_cosine") is not None:
            assert selected["face_cosine"] >= 0.35


@pytest.mark.skipif(not (OCR_RECOVERED.exists() and OCR_REPORT.exists()),
                    reason="ocr recovery artifacts not generated")
def test_ocr_recovery_respects_gates() -> None:
    decisions = json.loads(OCR_RECOVERED.read_text(encoding="utf-8"))["decisions"]
    report = json.loads(OCR_REPORT.read_text(encoding="utf-8"))
    accepted = {row["task_id"] for row in decisions if row["decision"] == "auto_accept"}
    assert len(accepted) == report["accepted_total"]
    for row in decisions:
        if row.get("reason") != "ocr_name_corrected":
            continue
        selected = row["selected"]
        assert (selected.get("features") or {}).get("max_outfit", 0) >= 0.5
        assert selected["face_cosine"] >= 0.4


@pytest.mark.skipif(not (CATALOG_RECOVERED.exists() and CATALOG_REPORT.exists()),
                    reason="catalog hint recovery artifacts not generated")
def test_catalog_hint_recovery_respects_gates() -> None:
    decisions = json.loads(CATALOG_RECOVERED.read_text(encoding="utf-8"))["decisions"]
    report = json.loads(CATALOG_REPORT.read_text(encoding="utf-8"))
    accepted = [row for row in decisions if row["decision"] == "auto_accept"]
    assert len(accepted) == report["accepted_total"]
    for row in accepted:
        if row.get("reason") != "catalog_hint_corrected":
            continue
        selected = row["selected"]
        assert (selected.get("features") or {}).get("max_outfit", 0) >= 0.5
        assert selected["face_cosine"] >= 0.4


@pytest.mark.skipif(not (FACE_REVIEWED.exists() and FACE_REVIEW.exists()),
                    reason="face review artifacts not generated")
def test_face_review_verdicts() -> None:
    decisions = {row["task_id"]: row for row in
                 json.loads(FACE_REVIEWED.read_text(encoding="utf-8"))["decisions"]}
    review = json.loads(FACE_REVIEW.read_text(encoding="utf-8"))
    accepted = [task for task, row in decisions.items() if row["decision"] == "auto_accept"]
    assert len(accepted) == 45
    for task_id in review["accepted"]:
        row = decisions[task_id]
        assert row["decision"] == "auto_accept"
        assert row.get("review_note") == "visual_review_accepted"
        assert row["selected"]["face_cosine"] >= 0.4
    for task_id in review["rejected"]:
        row = decisions[task_id]
        assert row["decision"] == "abstain"
        assert row["reason"] == "visual_review_rejected"


@pytest.mark.skipif(not FACE_REVIEWED.exists(), reason="reviewed artifacts not generated")
def test_known_labels_are_kept() -> None:
    decisions = {
        row["task_id"]: row for row in
        json.loads(FACE_REVIEWED.read_text(encoding="utf-8"))["decisions"]
    }
    assert decisions["TW-0204"]["decision"] == "auto_accept"
    assert decisions["TW-0204"]["selected"]["scene_id"] == "nympho:5c22b95c25f8cdf9"
    assert decisions["TW-0091"]["decision"] == "auto_accept"
    assert decisions["TW-0091"]["selected"]["scene_id"] == "trueanal:a700c766332d15eb"
    for path in sorted((ROOT / "data/mike/labels").glob("TW-*.json")):
        label = json.loads(path.read_text(encoding="utf-8"))
        if label.get("label") != "correct" or str(label.get("scene_id", "")).count(":") != 1:
            continue
        decision = decisions.get(label["task_id"])
        if not decision or decision["decision"] != "auto_accept":
            continue
        assert decision["selected"]["scene_id"] == label["scene_id"]


@pytest.mark.skipif(not (LEAD_RECOVERED.exists() and LEAD_REPORT.exists()),
                    reason="lead recovery artifacts not generated")
def test_lead_recovery_respects_gates_and_labels() -> None:
    decisions = {row["task_id"]: row for row in
                 json.loads(LEAD_RECOVERED.read_text(encoding="utf-8"))["decisions"]}
    report = json.loads(LEAD_REPORT.read_text(encoding="utf-8"))
    assert report["recovered"] == 4
    assert len([row for row in decisions.values() if row["decision"] == "auto_accept"]) == 49
    for task_id in ("TW-0076", "TW-0102", "TW-0362", "TW-0416"):
        row = decisions[task_id]
        assert row["decision"] == "auto_accept"
        assert row["reason"] == "lead_scene_corrected"
        selected = row["selected"]
        evidence = selected.get("features") or {}
        if selected["scene_id"].startswith("lead:"):
            assert selected["inliers"] >= 20
            assert evidence["dino_best"] >= 0.44
            assert evidence["outfit_best"] >= 0.57
        else:
            assert selected["score"] >= 2.0
            assert evidence["max_outfit"] >= 0.5
            assert selected["inliers"] >= 8 or (selected.get("face_cosine") or 0) >= 0.4
    for label_path in sorted((ROOT / "data/mike/labels").glob("TW-*.json")):
        label = json.loads(label_path.read_text(encoding="utf-8"))
        if label.get("pending_label") or not label.get("scene_id"):
            continue
        selected = (decisions[label["task_id"]].get("selected") or {}).get("scene_id")
        if label.get("label") == "correct":
            assert selected == label["scene_id"], label["task_id"]
        else:
            assert selected != label["scene_id"], label["task_id"]


@pytest.mark.skipif(not (VISUAL_REVIEWED.exists() and VISUAL_REVIEW.exists()),
                    reason="visual review artifacts not generated")
def test_visual_review_coverage_and_rejections() -> None:
    payload = json.loads(VISUAL_REVIEWED.read_text(encoding="utf-8"))
    decisions = {row["task_id"]: row for row in payload["decisions"]}
    review = json.loads(VISUAL_REVIEW.read_text(encoding="utf-8"))
    assert payload["counts"] == {"auto_accept": 61, "abstain": 36,
                                 "blocked_no_frames": 2, "pool_incomplete": 1}
    assert len(review["accepted"]) == 12
    assert review["rejected"] == ["TW-0424"]
    for task_id in review["accepted"]:
        row = decisions[task_id]
        assert row["decision"] == "auto_accept"
        assert row.get("review_note") in ("visual_review_accepted",
                                          "visual_review_accepted_high_face_auto")
        assert row.get("review_evidence")
        assert row["selected"]["scene_id"]
    for task_id in ("TW-0220", "TW-0237", "TW-0447", "TW-0018"):
        row = decisions[task_id]
        assert row["reason"] == "high_face_corrected"
        assert row["auto_gate"] is True
        assert row["gate_evidence"]["face_cosine"] >= 0.65
    rejected = decisions["TW-0424"]
    assert rejected["decision"] == "abstain"
    assert rejected["reason"] == "visual_review_rejected"
    assert not rejected.get("selected")
    for label_path in sorted((ROOT / "data/mike/labels").glob("TW-*.json")):
        label = json.loads(label_path.read_text(encoding="utf-8"))
        if label.get("pending_label") or not label.get("scene_id"):
            continue
        selected = (decisions[label["task_id"]].get("selected") or {}).get("scene_id")
        if label.get("label") == "correct":
            assert selected == label["scene_id"], label["task_id"]
        else:
            assert selected != label["scene_id"], label["task_id"]
