"""V14 Phase 3 单元测试（纯 CPU，不占 GPU）：合集两阶段分段、VLM 4x2 法医法庭与 v14_desktop_safe 预设。"""
from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from lib.runtime_profile import PROFILE_PRESETS, normalize_profile_name, read_runtime_profile, write_runtime_profile
from lib.v14_segmenter import (
    cluster_shots_v14,
    post_match_repair_segments,
    predictions_to_shots,
    score_frame_quality_v14,
    select_diverse_frames_fps,
)
from lib.v14_vlm_court import (
    build_4x2_evidence_collage,
    build_pairwise_duel_prompt,
    build_v14_forensic_prompt,
    parse_v14_forensic_verdict,
)


def test_predictions_to_shots_and_flash_absorption():
    fps = 10.0
    n = 120  # 12s
    single = np.zeros(n, dtype=np.float32)
    all_p = np.zeros(n, dtype=np.float32)
    # 3.0s 硬切，3.2s 极短闪切（0.2s < 0.6s 应被吸收），7.0s 渐隐切变
    single[30] = 0.80
    single[32] = 0.70
    all_p[70] = 0.30
    shots = predictions_to_shots(single, all_p, fps=fps, min_shot_seconds=0.6)
    assert len(shots) == 3
    assert shots[0]["start_seconds"] == 0.0
    assert abs(shots[1]["start_seconds"] - 3.1) <= 0.3
    assert abs(shots[2]["start_seconds"] - 7.1) <= 0.3


def test_cluster_shots_v14_must_not_link_and_must_link():
    e1 = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
    e2 = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)
    shots = [
        {"shot_id": 1, "start_seconds": 0.0, "end_seconds": 5.0, "watermark_studio": "pervcity", "bg_emb": e1, "face_embs": [e1], "frames": ["f1"]},
        {"shot_id": 2, "start_seconds": 5.0, "end_seconds": 10.0, "watermark_studio": "pervcity", "bg_emb": e1, "face_embs": [e1], "frames": ["f2"]},
        # 水印不同 → 强制 Must-Not-Link
        {"shot_id": 3, "start_seconds": 10.0, "end_seconds": 15.0, "watermark_studio": "trueanal", "bg_emb": e1, "face_embs": [e1], "frames": ["f3"]},
        # 同水印但人脸和背景完全不同 → 强制 Must-Not-Link
        {"shot_id": 4, "start_seconds": 15.0, "end_seconds": 20.0, "watermark_studio": "trueanal", "bg_emb": e2, "face_embs": [e2], "frames": ["f4"]},
    ]
    segs = cluster_shots_v14(shots, merge_threshold=0.66)
    assert len(segs) == 3
    assert segs[0]["shot_ids"] == [1, 2]
    assert segs[1]["shot_ids"] == [3]
    assert segs[2]["shot_ids"] == [4]


def test_frame_quality_and_fps_selection():
    sharp_img = np.zeros((120, 160, 3), dtype=np.uint8)
    sharp_img[20:100, 30:130] = 140
    sharp_img[::4, ::4] = 220
    q = score_frame_quality_v14(sharp_img, face_score=0.8)
    assert 0.3 < q["quality_score"] <= 1.0

    cands = [
        {"timestamp": float(i), "quality_score": 0.8, "embedding": np.array([np.cos(i * 0.5), np.sin(i * 0.5)], dtype=np.float32)}
        for i in range(10)
    ]
    picked = select_diverse_frames_fps(cands, k=4)
    assert len(picked) == 4
    assert [p["timestamp"] for p in picked] == sorted(p["timestamp"] for p in picked)


def test_post_match_repair_split_and_merge():
    # 段 1 内含 sA -> sB 跳变，段 2 也是 sB → 回切后相邻 sB 应合并为 2 段 [sA, sB]
    segs = [
        {
            "start_seconds": 0.0,
            "end_seconds": 10.0,
            "frames": ["a1", "b1"],
            "frame_matches": [
                {"timestamp": 1.0, "scene_id": "sA", "confidence": 0.92},
                {"timestamp": 6.0, "scene_id": "sB", "confidence": 0.91},
            ],
        },
        {
            "start_seconds": 10.0,
            "end_seconds": 18.0,
            "frames": ["b2"],
            "matched_scene_id": "sB",
            "match_confidence": 0.93,
        },
    ]
    repaired = post_match_repair_segments(segs, high_conf_threshold=0.80)
    assert len(repaired) == 2
    assert repaired[0]["matched_scene_id"] == "sA"
    assert repaired[1]["matched_scene_id"] == "sB"
    assert repaired[1]["end_seconds"] == 18.0


def test_v14_vlm_court_collage_and_forensic_guardrails(tmp_path: Path):
    q_paths = []
    c_paths = []
    for i in range(4):
        qp = tmp_path / f"q{i}.jpg"
        cp = tmp_path / f"c{i}.jpg"
        Image.new("RGB", (320, 180), (40 * i + 20, 80, 120)).save(qp)
        Image.new("RGB", (320, 180), (120, 40 * i + 20, 80)).save(cp)
        q_paths.append(qp)
        c_paths.append(cp)

    jpg_bytes = build_4x2_evidence_collage(q_paths, c_paths, metadata_header="trueanal | Demo Scene | Cast")
    im = Image.open(io.BytesIO(jpg_bytes))
    assert im.size == (1280, 960)

    prompt = build_v14_forensic_prompt({"studio": "trueanal", "title": "Demo", "cast": ["A", "B"], "date": "2025-01-01"})
    assert "30%" in prompt and "body_marks" in prompt
    duel = build_pairwise_duel_prompt({"scene_id": "s1", "studio": "a", "title": "A"}, {"scene_id": "s2", "studio": "b", "title": "B"})
    assert "Candidate A" in duel and "Candidate B" in duel

    # 纹身冲突一票否决
    veto_res = parse_v14_forensic_verdict(json.dumps({
        "performer_face_hair": {"match": "yes"},
        "body_marks": {"match": "no", "tattoo_conflict": True},
        "set_and_lighting": {"match": "yes", "shared_studio_set_only": False},
        "counterfactual_contradictions": [],
        "verdict": "EXACT_MATCH",
        "confidence": 0.96,
    }))
    assert veto_res["verdict"] == "REJECTED"
    assert veto_res["auto_eligible"] is False
    assert veto_res["guardrail_triggered"] == "v14_vlm_body_marks_conflict"

    # 全一致且无反证 → auto_eligible=True
    ok_res = parse_v14_forensic_verdict(json.dumps({
        "performer_face_hair": {"match": "yes"},
        "partner_consistency": {"match": "yes"},
        "outfit_accessories": {"match": "yes"},
        "body_marks": {"match": "yes", "tattoo_conflict": False},
        "set_and_lighting": {"match": "yes", "shared_studio_set_only": False},
        "counterfactual_contradictions": [],
        "verdict": "EXACT_MATCH",
        "confidence": 0.94,
    }))
    assert ok_res["auto_eligible"] is True
    assert ok_res["guardrail_triggered"] is None


def test_v14_desktop_safe_runtime_profile(tmp_path: Path, monkeypatch):
    from lib.local_vlm_server import resolve_v14_runtime_policy

    monkeypatch.delenv("PIKPAK_RUNTIME_PROFILE", raising=False)
    monkeypatch.delenv("VLM_PROFILE", raising=False)

    assert "v14_desktop_safe" in PROFILE_PRESETS
    assert "v14_idle_max" in PROFILE_PRESETS
    assert normalize_profile_name("v14_desktop_safe") == "v14_desktop_safe"
    assert normalize_profile_name("v14_idle_max") == "v14_idle_max"

    write_runtime_profile("v14_desktop_safe", root=tmp_path)
    loaded = read_runtime_profile(root=tmp_path)
    assert loaded["profile"] == "v14_desktop_safe"
    assert loaded["effective"]["cuda_mem_fraction"] == 0.70
    assert loaded["effective"]["dense_ngl"] == 99
    pol_desk = resolve_v14_runtime_policy(root=tmp_path)
    assert pol_desk["prefer_model"] == "qwen3-vl-4b-abliterated"
    assert pol_desk["ctx_size"] == 4096
    assert pol_desk["vram_cap_gb"] == 5.8

    write_runtime_profile("v14_idle_max", root=tmp_path)
    pol_idle = resolve_v14_runtime_policy(root=tmp_path)
    assert pol_idle["prefer_model"] == "qwen3.6-35b-a3b-heretic"
    assert pol_idle["ctx_size"] == 8192
    assert pol_idle["tier"] == "precision_max"
    assert pol_idle["vram_cap_gb"] == 7.5


def test_vlm_judge_client_routes_v14_profile(tmp_path: Path, monkeypatch):
    from lib.vlm_judge_client import VLMConfig, VLMJudgeClient

    qp = tmp_path / "q0.jpg"
    cp = tmp_path / "c0.jpg"
    Image.new("RGB", (160, 120), (80, 90, 100)).save(qp)
    Image.new("RGB", (160, 120), (100, 90, 80)).save(cp)

    cfg = VLMConfig(
        provider="local",
        api_base="http://127.0.0.1:8080/v1",
        api_key="local",
        model="qwen3-vl-4b-abliterated",
        cache_path=tmp_path / "vlm_cache.sqlite",
    )
    client = VLMJudgeClient(config=cfg)
    monkeypatch.setenv("VLM_PROFILE", "v14")

    def _fake_chat(*, system_prompt, user_content, max_retries=3):
        return (
            {
                "performer_face_hair": {"match": "yes", "evidence": "same"},
                "partner_consistency": {"match": "yes", "evidence": "same"},
                "outfit_accessories": {"match": "yes", "evidence": "same"},
                "body_marks": {"match": "yes", "tattoo_conflict": False, "evidence": "same"},
                "set_and_lighting": {"match": "yes", "shared_studio_set_only": False, "evidence": "same"},
                "counterfactual_contradictions": [],
                "verdict": "EXACT_MATCH",
                "confidence": 0.94,
            },
            {"prompt_tokens": 500, "completion_tokens": 80},
            0.42,
        )

    monkeypatch.setattr(client, "_chat_completion_json", _fake_chat)
    res = client.judge_candidates(
        task_id="TW-TEST",
        frame_paths=[qp],
        candidates=[{"scene_id": "trueanal:abc", "studio": "trueanal", "title": "Demo", "previews": [str(cp)]}],
        use_cache=False,
    )
    assert res["judge_mode"] == "v14_forensic_court"
    assert res["verdict"] == "EXACT_MATCH"
    assert res["auto_eligible"] is True
    assert res["matched_scene_id"] == "trueanal:abc"


def test_build_segments_v14_integration(tmp_path: Path):
    import importlib.util

    spec = importlib.util.spec_from_file_location("twitter_segment_match", ROOT / "scripts" / "twitter-segment-match.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)

    e1 = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
    e2 = np.array([0.0, 1.0, 0.0, 0.0], dtype=np.float32)
    frames = [
        {"path": "f1.jpg", "seconds": 1.0},
        {"path": "f2.jpg", "seconds": 3.0},
        {"path": "f3.jpg", "seconds": 10.0},
        {"path": "f4.jpg", "seconds": 12.0},
    ]
    segs = mod.build_segments_v14(
        "TW-SEG",
        {},
        frames,
        ["pervcity", "pervcity", "trueanal", "trueanal"],
        [{"A"}, {"A"}, {"B"}, {"B"}],
        [e1, e1, e2, e2],
        [set(), set(), set(), set()],
    )
    assert len(segs) == 2
    assert segs[0]["studios"] == {"pervcity"}
    assert segs[1]["studios"] == {"trueanal"}
