from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("twitter_segment_match", ROOT / "scripts/twitter-segment-match.py")
SEGMENTS = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(SEGMENTS)


def frame(seconds: int) -> dict:
    return {"path": f"runs/x/TW-0007-{seconds}s.png", "seconds": float(seconds)}


def test_timestamp_and_brand_parsing() -> None:
    assert SEGMENTS.frame_seconds("TW-0007-12.5s-abc.png") == 12.5
    assert SEGMENTS.frame_seconds("TW-0007-12s.png") == 12
    assert SEGMENTS.frame_seconds("no-timestamp.png") is None
    assert SEGMENTS.brand_from_text("ALLANALCOM") == "allanal"
    assert SEGMENTS.brand_from_text("AHALLONLY.CON") == "analonly"
    assert SEGMENTS.brand_from_text("AHALONLY.COM") == "analonly"
    assert SEGMENTS.brand_from_text("unreadable") is None


def test_segments_split_on_brand_or_disjoint_names() -> None:
    frames = [frame(4), frame(12), frame(28), frame(36)]
    segments = SEGMENTS.build_segments(
        frames,
        ["analonly", "analonly", "allanal", "allanal"],
        [set(), {"Rissa May"}, {"Chanel Camryn"}, {"Gia Paige"}],
        [None, np.array([1.0, 0.0]), np.array([0.0, 1.0]), np.array([-1.0, 0.0])],
    )
    assert len(segments) == 3
    assert segments[0]["frames"] == [frames[0]["path"], frames[1]["path"]]
    assert segments[1]["frames"] == [frames[2]["path"]]
    assert segments[2]["frames"] == [frames[3]["path"]]
    assert segments[0]["studios"] == {"analonly"}
    assert segments[1]["studios"] == {"allanal"}


def test_adjacent_segments_with_the_same_scene_are_merged() -> None:
    segments = [
        {"frames": ["a"], "start_seconds": 4, "end_seconds": 4, "performers": {"A"}, "studios": {"analonly"},
         "match": {"scene_id": "analonly:1"}},
        {"frames": ["b"], "start_seconds": 8, "end_seconds": 8, "performers": {"A"}, "studios": {"analonly"},
         "match": {"scene_id": "analonly:1"}},
        {"frames": ["c"], "start_seconds": 12, "end_seconds": 12, "performers": {"B"}, "studios": {"allanal"},
         "match": {"scene_id": "allanal:2"}},
    ]
    merged = SEGMENTS.merge_adjacent(segments)
    assert len(merged) == 2
    assert merged[0]["frames"] == ["a", "b"]
    assert merged[0]["performers"] == ["A"]
    assert merged[1]["frames"] == ["c"]


def test_legacy_feedback_events_without_segment_start_stay_task_wide(tmp_path: Path, monkeypatch) -> None:
    labels = tmp_path / "data/twitter-match/labels"
    labels.mkdir(parents=True)
    (labels / "TW-0007.segments.json").write_text(json.dumps({
        "schema_version": 1, "task_id": "TW-0007", "segments": {
            "4": {"label": "wrong", "audit_title": "New Wrong Candidate"},
        },
    }), encoding="utf-8")
    feedback_dir = tmp_path / "state/search-feedback"
    feedback_dir.mkdir(parents=True)
    (feedback_dir / "TW-0007.json").write_text(json.dumps({
        "schema_version": 1, "task_id": "TW-0007", "events": [
            {"label": "wrong", "scope": "segment", "title": "Old Wrong Candidate"},
            {"label": "wrong", "scope": "segment", "title": "Scoped Wrong", "segment_start_seconds": 12},
            {"label": "wrong", "scope": "segment", "title": "Fixed Later"},
            {"label": "correct", "scope": "segment", "title": "Fixed Later"},
        ],
    }), encoding="utf-8")
    monkeypatch.setattr(SEGMENTS, "ROOT", tmp_path)
    feedback = SEGMENTS.load_segment_feedback("TW-0007")
    task_wide = feedback[SEGMENTS.TASK_WIDE_FEEDBACK_KEY]["wrong"]
    assert SEGMENTS.feedback_excludes({"title": "Old Wrong Candidate"}, task_wide)
    assert SEGMENTS.feedback_excludes({"title": "New Wrong Candidate"}, feedback[4.0]["wrong"])
    assert SEGMENTS.feedback_excludes({"title": "Scoped Wrong"}, feedback[12.0]["wrong"])
    assert not SEGMENTS.feedback_excludes({"title": "Old Wrong Candidate"}, feedback[12.0]["wrong"])
    assert not SEGMENTS.feedback_excludes({"title": "Fixed Later"}, task_wide)


def test_segment_blocklist_and_bts_filter() -> None:
    assert SEGMENTS.row_quality_blocked(
        {"models": ["Ana Foxxx", "Mike Adriano"], "title": "Scene"}, ["Ana Foxxx"])
    assert not SEGMENTS.row_quality_blocked(
        {"models": ["Alyssa Cole", "Mike Adriano"], "title": "Scene"}, ["Ana Foxxx"])
    assert SEGMENTS.row_quality_blocked({"models": [], "title": "BTS-Extra"}, [])
    assert not SEGMENTS.row_quality_blocked({"studio": "trueanal", "models": [], "title": "Anal Scene"}, [])


def test_segment_feedback_boundary_tolerance_and_blocking(tmp_path: Path, monkeypatch) -> None:
    labels = tmp_path / "data/twitter-match/labels"
    labels.mkdir(parents=True)
    (labels / "TW-0007.segments.json").write_text(json.dumps({
        "schema_version": 1, "task_id": "TW-0007", "segments": {
            "20": {"label": "partial", "audit_title": "Maybe This One"},
            "44": {"label": "wrong", "audit_title": "Wrong One"},
        },
    }), encoding="utf-8")
    monkeypatch.setattr(SEGMENTS, "ROOT", tmp_path)
    feedback = SEGMENTS.load_segment_feedback("TW-0007")
    near = SEGMENTS.feedback_for_start(feedback, 21.4)
    assert [row["title"] for row in near["blocking"]] == ["Maybe This One"]
    near_wrong = SEGMENTS.feedback_for_start(feedback, 45.0)
    assert SEGMENTS.feedback_excludes({"title": "Wrong One"}, near_wrong["wrong"])
    assert SEGMENTS.feedback_for_start(feedback, 60.0)["blocking"] == []


def test_segment_feedback_filters_the_rejected_candidate(tmp_path: Path, monkeypatch) -> None:
    labels = tmp_path / "data/twitter-match/labels"
    labels.mkdir(parents=True)
    (labels / "TW-0007.segments.json").write_text(json.dumps({
        "schema_version": 1, "task_id": "TW-0007", "segments": {
            "4": {"label": "wrong", "audit_title": "Rebel, Sera and Natalie Get Down and Dirty"},
            "28": {"label": "wrong", "auto_scene_id": "allanal:bad", "audit_title": "Bad scene"},
            "12": {"label": "correct", "audit_title": "Rissa and Anissa like to share"},
        },
    }), encoding="utf-8")
    monkeypatch.setattr(SEGMENTS, "ROOT", tmp_path)
    feedback = SEGMENTS.load_segment_feedback("TW-0007")
    assert SEGMENTS.feedback_excludes({"title": "Rebel, Sera and Natalie Get Down and Dirty"},
                                      feedback[4.0]["wrong"])
    assert SEGMENTS.feedback_excludes({"scene_id": "allanal:bad"}, feedback[28.0]["wrong"])
    assert SEGMENTS.feedback_excludes({"title": "Viewer Discretion Is Advised, Scene #01"},
                                      [{"title": "BTS-Viewer Discretion Is Advised"}])
    assert not SEGMENTS.feedback_excludes({"title": "Rissa and Anissa like to share"},
                                          feedback[12.0]["wrong"])


def test_should_split_uses_female_faces_and_sensitive_mode(monkeypatch) -> None:
    frames = [frame(0), frame(10), frame(20)]
    calls: list[bool] = []

    def fake_face_vectors(path, prefer_female=False):
        calls.append(bool(prefer_female))
        name = Path(path).name
        if "-0s." in name:
            return [np.array([1.0, 0.0], dtype=np.float32)]
        if "-10s." in name:
            return [np.array([0.0, 1.0], dtype=np.float32)]
        return [np.array([0.0, 1.0], dtype=np.float32)]

    monkeypatch.setattr(SEGMENTS, "face_vectors", fake_face_vectors)
    monkeypatch.setattr(SEGMENTS, "_vlm_split_check", lambda f, p, c, default: default)
    dino = [np.array([1.0, 0.0]), np.array([0.85, 0.52]), np.array([0.55, 0.83])]
    assert SEGMENTS.should_split(1, frames, [None, None, None], [set(), set(), set()], dino, sensitive=True) is True
    assert all(calls), "should_split must filter prefer_female=True so male actors do not lock splits"
    # Even with same female face similarity=1.0 between 10s and 20s, face continuity locks split
    assert SEGMENTS.should_split(2, frames, [None, None, None], [set(), set(), set()], dino, sensitive=True) is False
