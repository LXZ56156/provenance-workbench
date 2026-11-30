from __future__ import annotations

import importlib.util
import json
import sqlite3
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("twitter_match_batch", ROOT / "scripts/twitter-match-batch.py")
BATCH = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(BATCH)


def write_task(root: Path, task_id: str, status: str, members: list[dict] | None = None) -> None:
    directory = root / "state/tasks"
    directory.mkdir(parents=True, exist_ok=True)
    payload = {"task_id": task_id, "status": status, "members": members or []}
    (directory / f"{task_id}.json").write_text(json.dumps(payload), encoding="utf-8")


def test_discovery_skips_complete_archived_and_final_names(tmp_path: Path) -> None:
    write_task(tmp_path, "TW-0001", "complete")
    write_task(tmp_path, "TW-0002", "archived")
    write_task(tmp_path, "TW-0003", "hold")
    write_task(tmp_path, "TW-0004", "hold", [{"path": "My Twitter/found/x-TwitterClip-y.mp4"}])
    write_task(tmp_path, "TW-0005", "blocked")

    assert [task["task_id"] for task in BATCH.discover_tasks(tmp_path)] == ["TW-0003", "TW-0005"]


def test_discovery_skips_ignored_tasks(tmp_path: Path) -> None:
    write_task(tmp_path, "TW-0003", "hold")
    ignore = tmp_path / "data/twitter-match/ignore"
    ignore.mkdir(parents=True)
    (ignore / "TW-0003.json").write_text(json.dumps({"task_id": "TW-0003"}), encoding="utf-8")
    assert BATCH.discover_tasks(tmp_path) == []


def test_frame_index_reads_only_run_frames_with_task_prefix(tmp_path: Path) -> None:
    for relative in (
        "runs/a/frames/TW-9100-1s.png",
        "runs/a/frames/sub/TW-9101-2s.png",
        "reports/TW-9102-1s.png",
        "runs/a/frames/XX-1.png",
        "runs/a/frames/TW9103-1s.png",
    ):
        target = tmp_path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x")

    index = BATCH.build_frame_index(tmp_path)
    assert sorted(index) == ["TW-9100", "TW-9101"]
    assert index["TW-9100"] == ["runs/a/frames/TW-9100-1s.png"]


def test_summarize_counts_terminal_and_running_stages() -> None:
    tasks = [
        {"stage": "auto_accept"},
        {"stage": "needs_review"},
        {"stage": "blocked_no_frames"},
        {"stage": "error"},
        {"stage": "queued"},
        {"stage": "scoring"},
    ]
    state = BATCH.summarize(
        tasks, run_id="test", status="running", started_at="now", source={})
    assert state["counts"] == {
        "total": 6, "queued": 1, "running": 1, "done": 4,
        "auto_accept": 1, "needs_review": 1, "abstain": 0,
        "blocked_no_frames": 1, "blocked_no_candidates": 0, "error": 1,
    }
    assert state["progress"] == 67
    assert state["cloud_writes"] == 0


def test_review_entry_never_auto_accepts_unvalidated_tasks() -> None:
    task = {"task_id": "TW-9999", "status": "hold", "metadata": {"name": "x.mp4"}}
    high = [{"scene_id": "a:1", "title": "A", "previews": ["x"], "score": 3.0}]
    entry = BATCH.review_entry(task, ["frame.png"], high, threshold=2.0, source="research")
    assert entry["stage"] == "needs_review"
    assert entry["auto"]["auto_scene_match"] is False
    assert entry["best"]["review_match"] is True

    low = [{"scene_id": "a:1", "title": "A", "previews": ["x"], "score": 1.0}]
    assert BATCH.review_entry(task, ["frame.png"], low, threshold=2.0, source="research")["stage"] == "abstain"
    assert BATCH.review_entry(task, ["frame.png"], [], threshold=2.0, source="research")["stage"] == "blocked_no_candidates"


def test_review_entry_auto_accepts_only_high_confidence() -> None:
    task = {"task_id": "TW-9995", "status": "hold", "metadata": {"name": "x.mp4"}}
    rows = [{"scene_id": "a:1", "title": "A", "previews": ["x"], "score": 2.8,
             "confidence": "high"}]
    entry = BATCH.review_entry(task, ["frame.png"], rows, threshold=2.0, source="mike_pool")
    assert entry["stage"] == "auto_accept"
    assert entry["auto"]["auto_scene_match"] is True
    assert entry["auto"]["confidence"] == "high"
    assert entry["best"]["auto_scene_match"] is True


def test_review_entry_abstains_when_geometry_gate_fails() -> None:
    task = {"task_id": "TW-9997", "status": "hold", "metadata": {"name": "x.mp4"}}
    rows = [{"scene_id": "a:1", "title": "A", "previews": ["x"], "score": 2.8,
             "confidence": "low",
             "visual": {"auto_confirm_eligible": False,
                        "signals": {"sift_inliers": 6, "sift_good": 12, "edge": 0.6}}}]
    entry = BATCH.review_entry(task, ["frame.png"], rows, threshold=2.0, source="mike_pool")
    assert entry["stage"] == "needs_review"
    assert entry["best"]["scene_id"] == "a:1"
    assert entry["reason"] == "mike_pool_low_confidence_lead"
    assert entry["candidates"][0]["low_confidence"] is True


def test_task_feedback_excludes_exact_and_same_series_titles() -> None:
    feedback = {"events": [{"scene_id": "allanal:bad",
                            "title": "BTS-Viewer Discretion Is Advised"}]}
    assert BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:bad"})
    assert BATCH.feedback_excludes_row(feedback, {"title": "Viewer Discretion Is Advised, Scene #01"})
    assert not BATCH.feedback_excludes_row(feedback, {"title": "Gia's Anal Feast with Sera & Natalie"})


def test_task_feedback_later_correct_supersedes_wrong(tmp_path: Path) -> None:
    feedback_dir = tmp_path / "state/search-feedback"
    feedback_dir.mkdir(parents=True)
    (feedback_dir / "TW-9100.json").write_text(json.dumps({"events": [
        {"label": "wrong", "scene_id": "allanal:wrong", "title": "Wrong One"},
        {"label": "wrong", "scene_id": "allanal:fixed", "title": "Fixed Later"},
        {"label": "correct", "scene_id": "allanal:fixed", "title": "Fixed Later"},
    ]}), encoding="utf-8")
    feedback = BATCH.load_task_feedback(tmp_path, "TW-9100")
    assert BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:wrong"})
    assert not BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:fixed"})
    labels_dir = tmp_path / "data/twitter-match/labels"
    labels_dir.mkdir(parents=True)
    (labels_dir / "TW-9100.json").write_text(json.dumps({
        "label": "correct", "scene_id": "allanal:wrong", "candidate_title": "Wrong One",
    }), encoding="utf-8")
    feedback = BATCH.load_task_feedback(tmp_path, "TW-9100")
    assert not BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:wrong"})


def test_task_feedback_ignores_segment_events_and_blocks_partial(tmp_path: Path) -> None:
    feedback_dir = tmp_path / "state/search-feedback"
    feedback_dir.mkdir(parents=True)
    (feedback_dir / "TW-9101.json").write_text(json.dumps({"events": [
        {"label": "wrong", "scene_id": "allanal:task", "title": "Task Wide"},
        {"label": "wrong", "scene_id": "allanal:seg", "title": "Segment Only",
         "segment_start_seconds": 12},
        {"label": "partial", "scene_id": "allanal:maybe", "title": "Maybe"},
    ]}), encoding="utf-8")
    feedback = BATCH.load_task_feedback(tmp_path, "TW-9101")
    assert BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:task"})
    assert not BATCH.feedback_excludes_row(feedback, {"scene_id": "allanal:seg"})
    assert [event["scene_id"] for event in feedback["blocking"]] == ["allanal:maybe"]


def test_decision_with_feedback_rejects_a_rejected_selected_scene() -> None:
    decision = {
        "decision": "auto_accept", "reason": "face_actor_corrected",
        "selected": {"scene_id": "pervcity:bad", "title": "Bad"},
        "top3": [{"scene_id": "pervcity:other", "title": "Other"}],
    }
    feedback = {"events": [{"scene_id": "pervcity:bad"}], "blocking": []}
    filtered, selected_excluded, removed = BATCH.filter_decision_feedback(decision, feedback)
    assert selected_excluded is True
    assert filtered["selected"] == {}
    assert [row["scene_id"] for row in filtered["top3"]] == ["pervcity:other"]
    assert removed == 1
    assert BATCH.decision_with_feedback(None, {}, decision, feedback, [], 9) is None


def test_blocklist_and_bts_are_filtered(tmp_path: Path) -> None:
    config = tmp_path / "config"
    config.mkdir()
    (config / "performer-blocklist.json").write_text(json.dumps({
        "performers": ["Ana Foxxx"],
    }), encoding="utf-8")
    assert BATCH.load_performer_blocklist(tmp_path) == ["Ana Foxxx"]
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, models_json text, all_actors_json text)")
    conn.execute("insert into scenes values ('pervcity:a', '[\"Ana Foxxx\", \"Mike Adriano\"]', '[]')")
    conn.execute("insert into scenes values ('pervcity:b', '[\"Alyssa Cole\"]', '[]')")
    assert BATCH.row_blocked_by_performer(conn, {"scene_id": "pervcity:a"}, ["Ana Foxxx"])
    assert not BATCH.row_blocked_by_performer(conn, {"scene_id": "pervcity:b"}, ["Ana Foxxx"])
    assert BATCH.row_is_bts({"title": "BTS-Viewer Discretion Is Advised"})
    assert BATCH.row_is_bts({"title": "Behind The Scenes with Alyssa"})
    assert not BATCH.row_is_bts({"title": "Anal Rides for Nicoluva and Rebel"})


def test_decision_with_feedback_rejects_blocklisted_auto_scene() -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, models_json text, all_actors_json text)")
    conn.execute("insert into scenes values ('pervcity:bad', '[\"Ana Foxxx\", \"Mike Adriano\"]', '[]')")
    decision = {"decision": "auto_accept", "selected": {"scene_id": "pervcity:bad"}, "top3": []}
    feedback = {"events": [], "correct": [], "blocking": []}
    assert BATCH.decision_with_feedback(
        conn, {}, decision, feedback, [], 9, blocklist=["Ana Foxxx"]) is None


def test_face_decision_on_multi_cast_scene_is_not_auto_reused(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: [])
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, studio_id text, url text, title text, models_json text, all_actors_json text)")
    conn.execute("insert into scenes values ('pervcity:multi','pervcity','https://x/multi','Multi','[\"Ana Foxxx\", \"Mike Adriano\"]','[]')")
    conn.execute("insert into scenes values ('pervcity:solo','pervcity','https://x/solo','Solo','[\"Alyssa Cole\"]','[]')")
    feedback = {"events": [], "correct": [], "blocking": []}
    multi = {"decision": "auto_accept", "reason": "face_actor_corrected",
             "selected": {"scene_id": "pervcity:multi", "studio": "pervcity"}, "top3": []}
    assert BATCH.decision_with_feedback(
        conn, {}, multi, feedback, [], 9, blocklist=[]) is None
    solo = {"decision": "auto_accept", "reason": "face_actor_corrected",
            "selected": {"scene_id": "pervcity:solo", "studio": "pervcity"}, "top3": []}
    assert BATCH.decision_with_feedback(
        conn, {}, solo, feedback, [], 9, blocklist=[]) is not None


def test_decision_with_feedback_blocks_on_partial(tmp_path: Path) -> None:
    decision = {"decision": "auto_accept", "selected": {"scene_id": "a:1"}, "top3": []}
    feedback = {"events": [], "blocking": [{"scene_id": "a:2"}]}
    assert BATCH.decision_with_feedback(None, {}, decision, feedback, [], 9) is None


def test_rows_from_research_falls_back_to_catalog_candidates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    item = tmp_path / "research/items/TW-9100"
    item.mkdir(parents=True)
    (item / "candidates.json").write_text(json.dumps({"candidates": []}), encoding="utf-8")
    (item / "catalog-candidates.json").write_text(json.dumps({"candidates": [{
        "candidate_id": "catalog-1", "tier": "catalog",
        "official_url": "https://example.com/scene", "title": "Scene",
        "tier_reasons": ["runtime_exact:0s"],
    }]}), encoding="utf-8")
    conn = sqlite3.connect(":memory:")
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: ["preview.jpg"])
    rows = BATCH.rows_from_research(
        tmp_path, "TW-9100", conn, {"example.com/scene": "site:scene"}, 10, 9)
    assert len(rows) == 1
    assert rows[0]["scene_id"] == "site:scene"
    assert rows[0]["cast_kind"] == "research_catalog"


def test_rows_from_research_reads_official_page_leads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    item = tmp_path / "research/items/TW-9105"
    item.mkdir(parents=True)
    (item / "candidates.json").write_text(json.dumps({"candidates": []}), encoding="utf-8")
    (item / "official-page-leads.json").write_text(json.dumps({
        "ranked_official": [{
            "url": "https://tour.swallowed.com/scenes/test-scene",
            "title": "Test Official Scene",
            "platform_id": "swallowed",
            "scene_id": "swallowed:12345",
        }]
    }), encoding="utf-8")
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, studio_id text, url text, title text)")
    conn.execute("insert into scenes values ('swallowed:12345', 'swallowed', 'https://tour.swallowed.com/scenes/test-scene', 'Test Official Scene')")
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: ["preview.jpg"])
    rows = BATCH.rows_from_research(
        tmp_path, "TW-9105", conn, {"tour.swallowed.com/scenes/test-scene": "swallowed:12345"}, 10, 9)
    assert len(rows) == 1
    assert rows[0]["scene_id"] == "swallowed:12345"
    assert rows[0]["cast_kind"] == "research_official_page"
    assert rows[0]["studio"] == "swallowed"


def test_confidence_tier_uses_face_and_dino_agreement() -> None:
    assert BATCH.confidence_tier({
        "identity": {"face_best": 0.55, "dino_best": 0.7},
        "outfit_best": 0.7, "visual": {},
    }) == "high"
    assert BATCH.confidence_tier({
        "identity": {"face_best": 0.47, "dino_best": 0.66},
        "outfit_best": 0.80,
        "visual": {"auto_confirm_eligible": True, "signals": {"sift_inliers": 136}},
    }) == "high"
    assert BATCH.confidence_tier({
        "identity": {"face_best": 0.60, "dino_best": 0.8},
        "outfit_best": 0.5, "visual": {},
    }) == "medium"
    assert BATCH.confidence_tier({
        "identity": {"face_best": 0.55, "dino_best": 0.4},
        "outfit_best": 0.7, "visual": {},
    }) == "medium"
    assert BATCH.confidence_tier({
        "identity": {"face_best": 0.1, "dino_best": 0.8},
        "outfit_best": 0.9, "visual": {},
    }) == "low"
    assert BATCH.confidence_tier({
        "identity": {"face_best": None, "dino_best": 0.4},
        "outfit_best": 0.5, "visual": {},
    }) == "low"


def test_reclassify_demotes_an_auto_row_below_the_new_high_bar() -> None:
    results = {"TW-9400": {
        "stage": "auto_accept", "decision": "auto_accept", "reason": "face_actor_corrected",
        "best": {"scene_id": "a:1", "confidence": "high",
                 "identity": {"face_best": 0.52, "dino_best": 0.80},
                 "visual": {"signals": {"sift_inliers": 7}}, "outfit_best": 0.50},
        "candidates": [{"scene_id": "a:1",
                        "identity": {"face_best": 0.52, "dino_best": 0.80},
                        "visual": {"signals": {"sift_inliers": 7}}, "outfit_best": 0.50}],
    }}
    assert BATCH.reclassify_confidence(results) == 1
    assert results["TW-9400"]["stage"] == "needs_review"
    assert results["TW-9400"]["best"]["confidence"] == "medium"


def test_high_confidence_rows_are_promoted_but_feedback_rows_are_not() -> None:
    results = {
        "TW-9300": {"stage": "needs_review", "reason": "mike_pool_outfit_threshold",
                    "best": {"scene_id": "a:1", "confidence": "high"}, "feedback_excluded": 0},
        "TW-9301": {"stage": "needs_review", "reason": "mike_pool_outfit_threshold",
                    "best": {"scene_id": "a:2", "confidence": "high"}, "feedback_excluded": 2},
    }
    assert BATCH.promote_high_confidence(results) == 1
    assert results["TW-9300"]["stage"] == "auto_accept"
    assert results["TW-9301"]["stage"] == "needs_review"


def test_cross_task_attractor_is_demoted() -> None:
    results = {}
    for task_id in ("TW-9200", "TW-9201", "TW-9202", "TW-9203"):
        results[task_id] = {
            "stage": "auto_accept", "decision": "auto_accept",
            "best": {"scene_id": "evilangel:attractor", "score": 3.2},
            "candidates": [
                {"scene_id": "evilangel:attractor", "score": 3.2},
                {"scene_id": f"evilangel:{task_id[-1]}", "score": 2.1},
            ],
        }
    changed, attractors = BATCH.suppress_attractors(results)
    assert changed == 4
    assert attractors == 1
    for row in results.values():
        assert row["best"]["scene_id"] != "evilangel:attractor"
        assert row["stage"] == "needs_review"
        assert row["candidates"][0]["scene_id"] != "evilangel:attractor"


def test_weak_leads_expand_research_rows(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    item = tmp_path / "research/items/TW-9102"
    item.mkdir(parents=True)
    (item / "candidates.json").write_text(json.dumps({
        "candidates": [],
        "weak_leads": [{"candidate_id": "weak-1", "tier": "D",
                        "official_url": "https://example.com/weak", "title": "Weak Scene",
                        "preview_images": [], "tier_reasons": ["runtime_exact:0s"]}],
    }), encoding="utf-8")
    conn = sqlite3.connect(":memory:")
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: ["preview.jpg"])
    rows = BATCH.rows_from_research(
        tmp_path, "TW-9102", conn,
        {BATCH.normalize_url("https://example.com/weak"): "site:weak"}, 10, 9)
    assert [row["scene_id"] for row in rows] == ["site:weak"]
    assert rows[0]["cast_kind"] == "research_D"


def test_performer_hints_read_external_and_weak_leads(tmp_path: Path) -> None:
    item = tmp_path / "research/items/TW-9103"
    item.mkdir(parents=True)
    (item / "pipeline.json").write_text(json.dumps({"keys": {"performers": ["A"]}}), encoding="utf-8")
    (item / "image-text-candidates.json").write_text(json.dumps({
        "external_leads": [{"performers": ["B", "C"]}],
        "context_performers": ["D"],
    }), encoding="utf-8")
    (item / "candidates.json").write_text(json.dumps({
        "weak_leads": [
            {"tier": "C", "performers": ["E"], "reasons": ["title_match"]},
            {"tier": "D", "performers": ["NoiseRuntime"], "reasons": ["runtime_exact:0s"]},
        ],
    }), encoding="utf-8")
    hints = BATCH.load_performer_hints(tmp_path, "TW-9103")
    assert set(hints) == {"A", "B", "C", "D", "E"}


def test_rows_from_research_prefers_image_text_leads_over_catalog_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    item = tmp_path / "research/items/TW-9101"
    item.mkdir(parents=True)
    (item / "candidates.json").write_text(json.dumps({"candidates": []}), encoding="utf-8")
    (item / "image-text-candidates.json").write_text(json.dumps({"catalog_candidates": [{
        "candidate_id": "image-text-1", "tier": "A",
        "official_url": "https://example.com/text-scene", "title": "Text Scene",
        "tier_reasons": ["performer_specific:Madison Morgan"],
    }]}), encoding="utf-8")
    (item / "catalog-candidates.json").write_text(json.dumps({"candidates": [{
        "candidate_id": "catalog-1", "tier": "catalog",
        "official_url": "https://example.com/catalog-scene", "title": "Catalog Scene",
        "tier_reasons": ["runtime_exact:0s"],
    }]}), encoding="utf-8")
    conn = sqlite3.connect(":memory:")
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: ["preview.jpg"])
    rows = BATCH.rows_from_research(
        tmp_path, "TW-9101", conn,
        {"example.com/text-scene": "site:text", "example.com/catalog-scene": "site:catalog"}, 10, 9)
    assert len(rows) == 1
    assert rows[0]["scene_id"] == "site:text"
    assert rows[0]["cast_kind"] == "research_A"


def test_decision_auto_is_blocked_when_confidence_is_low(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: [])
    monkeypatch.setattr(BATCH, "attach_visual_identity",
                        lambda rows, frames: [row.update({"confidence": "low"}) or row for row in rows])
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, studio_id text, url text, title text)")
    conn.execute("insert into scenes values ('trueanal:selected','trueanal','https://x/s','Selected')")
    decision = {"decision": "auto_accept", "reason": "face_actor_corrected",
                "selected": {"scene_id": "trueanal:selected", "title": "Selected"}, "top3": []}
    task = {"task_id": "TW-9996", "status": "hold", "metadata": {"name": "x.mp4"}}
    entry = BATCH.decision_result_entry(conn, task, decision, ["frame.png"], 9)
    assert entry["stage"] == "needs_review"
    assert entry["auto"]["auto_scene_match"] is False
    assert entry["auto"]["reason"] == "auto_blocked_low_confidence"
    assert entry["best"]["low_confidence"] is True


def test_decision_entry_keeps_the_corrected_scene_first(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    conn = sqlite3.connect(":memory:")
    conn.execute("create table scenes (id text primary key, studio_id text, url text, title text)")
    conn.execute("insert into scenes values ('trueanal:selected', 'trueanal', 'https://x/selected', 'Selected')")
    conn.execute("insert into scenes values ('pervcity:top1', 'pervcity', 'https://x/top1', 'Top 1')")
    monkeypatch.setattr(BATCH, "existing_previews", lambda *args, **kwargs: [])
    monkeypatch.setattr(BATCH, "load_performer_hints", lambda *args, **kwargs: [])
    monkeypatch.setattr(BATCH, "attach_visual_identity",
                        lambda rows, frames: [row.update({"confidence": "high"}) or row for row in rows])
    decision = {
        "decision": "auto_accept",
        "reason": "face_actor_corrected",
        "selected": {"scene_id": "trueanal:selected", "title": "Selected", "score": 3.1,
                     "features": {"max_outfit": 0.7}},
        "top3": [{"scene_id": "pervcity:top1", "title": "Top 1", "score": 2.2}],
    }
    task = {"task_id": "TW-9998", "status": "hold", "metadata": {"name": "x.mp4"}}
    entry = BATCH.decision_result_entry(conn, task, decision, ["frame.png"], 9)
    assert entry["stage"] == "auto_accept"
    assert entry["best"]["scene_id"] == "trueanal:selected"
    assert entry["candidates"][0]["scene_id"] == "trueanal:selected"
    assert entry["auto"]["auto_scene_match"] is True


def test_apply_vlm_judgment_flags_note_ground_truth_conflict() -> None:
    entry = {
        "task_id": "TW-9200",
        "stage": "auto_accept",
        "candidates": [
            {"scene_id": "evilangel:gt", "title": "Note GT", "previews": ["a.jpg", "b.jpg"],
             "score": 10.0, "user_ground_truth": True,
             "vlm": {"verdict": "REJECTED", "fatal_contradictions": ["服饰款式明显不同"]}},
            {"scene_id": "pervcity:other", "title": "VLM match", "previews": ["c.jpg", "d.jpg"],
             "score": 5.0},
        ],
        "best": None,
        "auto": {},
    }
    vlm_res = {
        "source": "vlm_judge", "verdict": "EXACT_MATCH", "confidence": 0.92,
        "auto_eligible": True, "matched_scene_id": "pervcity:other",
        "matched_title": "VLM match",
        "assessments": [{"scene_id": "evilangel:gt"}, {"scene_id": "pervcity:other"}],
    }
    out = BATCH.apply_vlm_judgment(entry, vlm_res)
    assert out["stage"] == "needs_review"
    assert out["decision"] == "needs_review"
    assert out["reason"] == "user_gt_conflicts_with_vlm"
    assert out["best"]["scene_id"] == "evilangel:gt"
    assert out["best"]["auto_scene_match"] is False
    assert out["conflict"]["vlm_matched"]["scene_id"] == "pervcity:other"
    assert out["conflict"]["candidate_vlm"]["verdict"] == "REJECTED"
    assert "candidate_vlm_rejected" in out["conflict"]["signals"]


def test_apply_vlm_judgment_blocks_auto_when_matched_previews_too_few() -> None:
    entry = {
        "task_id": "TW-9201",
        "stage": "needs_review",
        "candidates": [
            {"scene_id": "evilangel:only", "title": "Only one still", "previews": ["a.jpg"],
             "score": 9.0},
        ],
        "best": None,
        "auto": {},
    }
    vlm_res = {
        "source": "vlm_judge", "verdict": "EXACT_MATCH", "confidence": 0.95,
        "auto_eligible": True, "matched_scene_id": "evilangel:only",
        "matched_title": "Only one still",
        "assessments": [{"scene_id": "evilangel:only"}],
    }
    out = BATCH.apply_vlm_judgment(entry, vlm_res)
    assert out["stage"] == "needs_review"
    assert out["reason"] == "vlm_exact_match_insufficient_previews"
    assert out["auto"]["auto_scene_match"] is False
    assert out["auto"]["preview_count"] == 1
    assert out["best"]["auto_scene_match"] is False
