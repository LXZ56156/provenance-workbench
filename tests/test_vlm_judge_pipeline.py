from __future__ import annotations

import json
from pathlib import Path

from PIL import Image
import pytest

import sys
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.evidence_collage import build_boundary_collage, build_evidence_collage, compute_files_digest
from lib.vlm_judge_client import VLMConfig, VLMJudgeClient, _normalize_candidate_judgment


def _make_img(path: Path, color: tuple[int, int, int]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (320, 240), color).save(path, format="JPEG")
    return path


def test_evidence_collage_builds_valid_jpeg_and_digest(tmp_path: Path) -> None:
    f1 = _make_img(tmp_path / "f1.jpg", (220, 50, 90))
    f2 = _make_img(tmp_path / "f2.jpg", (50, 120, 220))
    b64, meta = build_evidence_collage([f1, f2], "Target", include_face_crops=False)
    assert b64 is not None and b64.startswith("data:image/jpeg;base64,")
    assert len(meta["frames_used"]) == 2
    assert meta["digest"] == compute_files_digest([f1, f2])

    b_b64, b_meta = build_boundary_collage(f1, f2, 2.0, 14.0)
    assert b_b64 is not None and b_b64.startswith("data:image/jpeg;base64,")
    assert len(b_meta["digest"]) == 24


def test_no_face_studio_set_guardrail_blocks_auto_accept() -> None:
    cands = [
        {"scene_id": "trueanal:a", "title": "Scene A"},
        {"scene_id": "trueanal:b", "title": "Scene B"},
    ]
    raw = {
        "target_face_visible": False,
        "unique_biometric_or_outfit_match": False,
        "studio_set_only_evidence": True,
        "matched_candidate_index": 1,
        "verdict": "EXACT_MATCH",
        "confidence": 0.92,
        "confirmed_anchors": ["背景青柠壁画一致"],
        "candidate_assessments": [
            {"index": 1, "actor_identity_match": True, "fatal_contradictions": []}
        ],
        "reason": "仅凭壁画和肤色匹配",
    }
    norm = _normalize_candidate_judgment(raw, cands)
    assert norm["verdict"] == "UNCERTAIN"
    assert norm["raw_verdict"] == "EXACT_MATCH"
    assert norm["auto_eligible"] is False
    assert norm["guardrail_triggered"] == "no_face_studio_set_guardrail"


def test_face_visible_high_confidence_passes_auto_eligible() -> None:
    cands = [
        {"scene_id": "evilangel:1", "title": "Scene 1"},
        {"scene_id": "evilangel:2", "title": "Scene 2"},
    ]
    raw = {
        "target_face_visible": True,
        "unique_biometric_or_outfit_match": True,
        "studio_set_only_evidence": False,
        "matched_candidate_index": 2,
        "verdict": "EXACT_MATCH",
        "confidence": 0.97,
        "confirmed_anchors": ["面部五官一致", "紫色比基尼与白美甲一致"],
        "candidate_assessments": [
            {"index": 1, "actor_identity_match": False, "fatal_contradictions": ["黑上衣"]},
            {"index": 2, "actor_identity_match": True, "fatal_contradictions": []},
        ],
        "reason": "人物五官与服饰细节完全吻合",
    }
    norm = _normalize_candidate_judgment(raw, cands)
    assert norm["verdict"] == "EXACT_MATCH"
    assert norm["matched_scene_id"] == "evilangel:2"
    assert norm["auto_eligible"] is True
    assert norm["guardrail_triggered"] is None


def test_vlm_client_cache_and_swap_order_consistency(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    f1 = _make_img(tmp_path / "f1.jpg", (200, 10, 10))
    p1 = _make_img(tmp_path / "p1.jpg", (200, 10, 10))
    p2 = _make_img(tmp_path / "p2.jpg", (10, 200, 10))

    cfg = VLMConfig(
        provider="deepseek",
        api_base="https://api.deepseek.com",
        api_key="test-key",
        model="deepseek-flash",
        cache_path=tmp_path / "cache.sqlite",
    )
    client = VLMJudgeClient(config=cfg)

    calls: list[int] = []

    def fake_chat(*, system_prompt: str, user_content: list[dict], max_retries: int = 3):
        calls.append(1)
        # First call returns candidate 1; reversed second call should fail consistency if it ALSO says index 1!
        return ({
            "target_face_visible": True,
            "unique_biometric_or_outfit_match": True,
            "studio_set_only_evidence": False,
            "matched_candidate_index": 1,
            "verdict": "EXACT_MATCH",
            "confidence": 0.91,  # triggers swap-order check (< 0.94)
            "confirmed_anchors": ["五官吻合"],
            "candidate_assessments": [{"index": 1, "actor_identity_match": True, "fatal_contradictions": []}],
            "reason": "test match",
        }, {"prompt_tokens": 10, "completion_tokens": 10}, 0.1)

    monkeypatch.setattr(client, "_chat_completion_json", fake_chat)

    cands = [
        {"scene_id": "s1", "title": "One", "studio": "allanal", "previews": [str(p1)]},
        {"scene_id": "s2", "title": "Two", "studio": "allanal", "previews": [str(p2)]},
    ]
    res1 = client.judge_candidates(
        task_id="TW-TEST",
        frame_paths=[f1],
        candidates=cands,
        consistency_check=True,
    )
    assert len(calls) == 2  # primary + reversed swap-order
    assert res1["auto_eligible"] is False
    assert res1["verdict"] == "UNCERTAIN"
    assert res1["guardrail_triggered"] == "swap_order_consistency_mismatch"

    # Second call hits SQLite cache with 0 API calls
    res2 = client.judge_candidates(
        task_id="TW-TEST",
        frame_paths=[f1],
        candidates=cands,
        consistency_check=True,
    )
    assert len(calls) == 2
    assert res2["_cached"] is True
    assert res2["guardrail_triggered"] == "swap_order_consistency_mismatch"


def test_batch_apply_vlm_judgment_and_exemptions() -> None:
    import importlib.util
    spec = importlib.util.spec_from_file_location("twitter_match_batch", ROOT / "scripts/twitter-match-batch.py")
    batch = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(batch)

    assert "julesjordan" in batch.MIKE_ALLOWED_STUDIOS

    entry = {
        "task_id": "TW-9999",
        "candidates": [
            {"scene_id": "evilangel:1", "title": "Wrong", "score": 8.0, "dino_similarity": 0.4,
             "previews": ["a.jpg", "b.jpg"]},
            {"scene_id": "evilangel:2", "title": "Right", "score": 6.0, "dino_similarity": 0.4,
             "previews": ["c.jpg", "d.jpg"]},
        ],
        "best": {"scene_id": "evilangel:1", "title": "Wrong", "score": 8.0},
    }
    vlm_res = {
        "source": "vlm_judge",
        "model": "deepseek-flash",
        "verdict": "EXACT_MATCH",
        "raw_verdict": "EXACT_MATCH",
        "confidence": 0.96,
        "auto_eligible": True,
        "guardrail_triggered": None,
        "matched_scene_id": "evilangel:2",
        "matched_title": "Right",
        "confirmed_anchors": ["五官与纹身一致"],
        "reason": "人物纹身完全匹配",
        "assessments": [
            {"scene_id": "evilangel:1", "actor_identity_match": False, "fatal_contradictions": ["纹身不符"]},
            {"scene_id": "evilangel:2", "actor_identity_match": True, "fatal_contradictions": []},
        ],
    }
    updated = batch.apply_vlm_judgment(entry, vlm_res, has_isolate=False)
    assert updated["stage"] == "auto_accept"
    assert updated["best"]["scene_id"] == "evilangel:2"
    assert updated["candidates"][0]["scene_id"] == "evilangel:2"
    assert updated["candidates"][1]["vlm"]["fatal_contradictions"] == ["纹身不符"]

    # Ensure legacy reclassify/attractor post-processors do not override VLM auto_accept
    results_map = {
        "TW-9999": updated,
        "TW-9998": dict(updated, task_id="TW-9998"),
        "TW-9997": dict(updated, task_id="TW-9997"),
        "TW-9996": dict(updated, task_id="TW-9996"),
    }
    assert batch.reclassify_confidence(results_map) == 0
    changed, _ = batch.suppress_attractors(results_map)
    assert changed == 0
    assert results_map["TW-9999"]["stage"] == "auto_accept"

    # Guardrail-triggered or NONE_MATCH stays in needs_review
    none_entry = {
        "task_id": "TW-9995",
        "candidates": [{"scene_id": "trueanal:1", "title": "Cand", "score": 5.0}],
        "best": {"scene_id": "trueanal:1", "title": "Cand", "score": 5.0},
    }
    none_res = {
        "source": "vlm_judge", "model": "deepseek-flash", "verdict": "NONE_MATCH",
        "confidence": 0.95, "auto_eligible": False, "matched_scene_id": None,
        "assessments": [{"scene_id": "trueanal:1", "actor_identity_match": False, "fatal_contradictions": ["发色不同"]}],
        "reason": "均不匹配",
    }
    batch.apply_vlm_judgment(none_entry, none_res, has_isolate=False)
    assert none_entry["stage"] == "needs_review"
    assert none_entry["reason"] == "vlm_none_match_catalog_gap"
    assert none_entry["best"]["low_confidence"] is True


def test_legacy_vlm_adapters_delegate_to_vlm_judge_client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from lib.vlm_compare import VLMSceneMatcher
    from lib.vlm_decision_engine import VLMDecisionEngine

    f1 = _make_img(tmp_path / "f1.jpg", (120, 40, 80))
    p1 = _make_img(tmp_path / "p1.jpg", (120, 40, 80))

    cfg = VLMConfig(
        provider="deepseek",
        api_base="https://api.deepseek.com",
        api_key="test-key",
        model="deepseek-flash",
        cache_path=tmp_path / "cache.sqlite",
    )
    client = VLMJudgeClient(config=cfg)
    monkeypatch.setattr(client, "judge_candidates", lambda **kwargs: {
        "source": "vlm_judge",
        "model": "deepseek-flash",
        "verdict": "EXACT_MATCH",
        "confidence": 0.96,
        "confirmed_anchors": ["面部五官一致"],
        "reason": "单对单一致",
        "assessments": [{
            "scene_id": "candidate_1",
            "actor_identity_match": True,
            "face_hair_makeup": "五官一致",
            "tattoo_and_marks": "无纹身",
            "outfit_and_accessories": "服饰一致",
            "background_set_trap": "实景一致",
            "fatal_contradictions": [],
        }],
    })
    monkeypatch.setattr(client, "judge_compilation_split", lambda a, b, sa, sb: {
        "same_scene": False,
        "confidence": 0.92,
        "reason": "更换演员",
    })

    matcher = VLMSceneMatcher()
    matcher._client = client
    pair_res = matcher.verify_pair(f1, p1)
    assert pair_res["match"] is True
    assert pair_res["actor_match"] is True
    assert pair_res["confidence"] == pytest.approx(0.96)

    engine = VLMDecisionEngine(client=client)
    cand_res = engine.verify_candidate(f1, p1)
    assert cand_res["decision"]["verdict"] == "EXACT_MATCH"
    assert cand_res["micro_dimensions"]["face_hair_makeup"] == "五官一致"
    split_res = engine.decide_compilation_split(f1, p1, 5.0, 12.0)
    assert split_res["same_scene"] is False


def test_v4_pairwise_cv_vlm_bidirectional_guardrails(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from lib.evidence_collage import build_pairwise_evidence_package
    from lib.vlm_judge_client import _extract_json_obj, apply_cv_vlm_guardrails, resolve_vlm_config

    f1 = _make_img(tmp_path / "f1.jpg", (210, 40, 80))
    p1 = _make_img(tmp_path / "p1.jpg", (210, 40, 80))
    p2 = _make_img(tmp_path / "p2.jpg", (40, 210, 80))

    # 1. <think> strip + JSON parse
    parsed = _extract_json_obj("<think>先比对人脸与背景...</think>\n```json\n{\"is_same_shoot\": true, \"confidence\": 0.96}\n```")
    assert parsed["is_same_shoot"] is True

    # 2. Gate 1: Cross-actor low face cosine (< 0.25) blocks auto_accept even if VLM claims 0.97 match
    gate1 = apply_cv_vlm_guardrails(
        {"scene_id": "trueanal:wrong", "face_similarity": 0.09, "fg_inliers": 2, "bg_inliers": 4},
        {"is_same_shoot": True, "confidence": 0.97, "target_face_visible": True, "unique_biometric_or_outfit_match": True},
    )
    assert gate1["verdict"] == "UNCERTAIN"
    assert gate1["auto_eligible"] is False
    assert gate1["guardrail_triggered"] == "cv_face_mismatch_veto"

    # 3. Gate 2: High bg_inliers + zero fg_inliers + weak face triggers Studio Set Trap block
    gate2 = apply_cv_vlm_guardrails(
        {"scene_id": "allanal:set", "face_similarity": None, "fg_inliers": 1, "bg_inliers": 42},
        {"is_same_shoot": True, "confidence": 0.95, "target_face_visible": False, "unique_biometric_or_outfit_match": False},
    )
    assert gate2["verdict"] == "UNCERTAIN"
    assert gate2["guardrail_triggered"] == "cv_studio_set_trap_veto"

    # 4. End-to-end 1v1 Pairwise + Gate 3 (TW-0322 / TW-0525 anti-FN rescue when VLM misses)
    cfg = VLMConfig(
        provider="local",
        api_base="http://127.0.0.1:8080/v1",
        api_key="local",
        model="qwen3.6-35b-a3b-heretic",
        cache_path=tmp_path / "v4_cache.sqlite",
    )
    client = VLMJudgeClient(config=cfg)
    seen_calls: list[int] = []

    def fake_pair_chat(*, system_prompt: str, user_content: list[dict], max_retries: int = 3):
        seen_calls.append(1)
        return ({
            "target_face_visible": True,
            "actor_identity_match": False,
            "unique_biometric_or_outfit_match": False,
            "studio_set_only_evidence": False,
            "fatal_contradictions": ["模型保守拒判"],
            "is_same_shoot": False,
            "confidence": 0.85,
            "reason": "未认出",
        }, {"prompt_tokens": 20, "completion_tokens": 15}, 0.2)

    monkeypatch.setattr(client, "_chat_completion_json", fake_pair_chat)
    pkg = build_pairwise_evidence_package([f1], {"scene_id": "trueanal:c385", "previews": [str(p1)]})
    assert len(pkg["target_images_b64"]) == 1
    assert len(pkg["candidate_images_b64"]) == 1

    res = client.judge_candidates(
        task_id="TW-RESCUE",
        frame_paths=[f1],
        candidates=[
            {"scene_id": "trueanal:decoy", "title": "Decoy", "studio": "trueanal", "previews": [str(p2)], "face_similarity": 0.15, "fg_inliers": 0, "ransac_inliers": 2},
            {"scene_id": "trueanal:c385", "title": "Gaping Tommy", "studio": "trueanal", "previews": [str(p1)], "face_similarity": 0.5806, "fg_inliers": 6, "bg_inliers": 263, "ransac_inliers": 269},
        ],
        max_candidates=2,
    )
    assert len(seen_calls) == 2
    assert res["source"] == "vlm_judge"
    assert res["pairwise"] is True
    assert res["verdict"] == "UNCERTAIN"
    assert res["guardrail_triggered"] == "cv_strong_evidence_anti_fn_override"
    assert res["matched_scene_id"] == "trueanal:c385"

    # 5. Symmetric A/B consistency test on local pairwise
    seen_calls.clear()
    def fake_match_then_flip(*, system_prompt: str, user_content: list[dict], max_retries: int = 3):
        seen_calls.append(1)
        if len(seen_calls) == 1:
            return ({
                "target_face_visible": True,
                "actor_identity_match": True,
                "unique_biometric_or_outfit_match": True,
                "studio_set_only_evidence": False,
                "fatal_contradictions": [],
                "is_same_shoot": True,
                "confidence": 0.94,
                "reason": "正向一致",
            }, {"prompt_tokens": 10, "completion_tokens": 10}, 0.1)
        return ({
            "is_same_shoot": False,
            "confidence": 0.80,
        }, {"prompt_tokens": 10, "completion_tokens": 10}, 0.1)

    monkeypatch.setattr(client, "_chat_completion_json", fake_match_then_flip)
    # Garment verification has its own dedicated call; keep this test focused on
    # the A/B swap consistency gate.
    monkeypatch.setattr(client, "_check_garment",
                        lambda **kwargs: {"garment_match": True, "differences": [],
                                          "_usage": {}, "_latency": 0.0})
    res_flip = client.judge_candidates(
        task_id="TW-FLIP",
        frame_paths=[f1],
        candidates=[
            {"scene_id": "trueanal:flip", "title": "Flip", "studio": "trueanal", "previews": [str(p1)], "face_similarity": 0.61, "fg_inliers": 12, "ransac_inliers": 20},
        ],
        use_cache=False,
        consistency_check=True,
    )
    assert len(seen_calls) == 2
    assert res_flip["verdict"] == "UNCERTAIN"
    assert res_flip["auto_eligible"] is False
    assert res_flip["guardrail_triggered"] == "swap_order_consistency_mismatch"

    # 6. Auto resolve prioritizes local VLM when available
    monkeypatch.setenv("VLM_LOCAL_URL", "http://127.0.0.1:8080/v1")
    cfg_auto = resolve_vlm_config(provider="auto")
    assert cfg_auto is not None and cfg_auto.provider == "local"

    # 7. Gate 1b & Gate 2b block weak-biometric / low-cross-modal auto_accept while preserving solid matches
    gate1b = apply_cv_vlm_guardrails(
        {"scene_id": "allanal:tw0447", "face_similarity": None, "fg_inliers": 3, "bg_inliers": 2, "qwen_rerank_score": 0.62},
        {"is_same_shoot": True, "confidence": 0.92, "target_face_visible": True, "actor_identity_match": True, "unique_biometric_or_outfit_match": True},
    )
    assert gate1b["verdict"] == "UNCERTAIN"
    assert gate1b["auto_eligible"] is False
    assert gate1b["guardrail_triggered"] == "insufficient_biometric_or_geom_for_auto"

    gate1b_noface_prop = apply_cv_vlm_guardrails(
        {"scene_id": "trueanal:tw0065", "face_similarity": None, "fg_inliers": 15, "bg_inliers": 0, "qwen_rerank_score": 0.7496},
        {"is_same_shoot": True, "confidence": 0.95, "target_face_visible": False, "actor_identity_match": True, "unique_biometric_or_outfit_match": True, "studio_set_only_evidence": False},
    )
    assert gate1b_noface_prop["verdict"] == "UNCERTAIN"
    assert gate1b_noface_prop["auto_eligible"] is False
    assert gate1b_noface_prop["guardrail_triggered"] == "insufficient_biometric_or_geom_for_auto"

    gate2b = apply_cv_vlm_guardrails(
        {"scene_id": "trueanal:tw0065", "face_similarity": 0.6207, "fg_inliers": 4, "bg_inliers": 0, "qwen_rerank_score": 0.4766, "garment_outfit_sim": 0.50},
        {"is_same_shoot": True, "confidence": 0.92, "target_face_visible": True, "actor_identity_match": True, "unique_biometric_or_outfit_match": True},
    )
    assert gate2b["verdict"] == "UNCERTAIN"
    assert gate2b["auto_eligible"] is False
    assert gate2b["guardrail_triggered"] == "low_cross_modal_support_for_auto"

    outfit_veto = apply_cv_vlm_guardrails(
        {"scene_id": "evilangel:outfit", "face_similarity": 0.68, "fg_inliers": 4, "bg_inliers": 0,
         "qwen_rerank_score": 0.75, "garment_outfit_sim": 0.10},
        {"is_same_shoot": True, "confidence": 0.95, "target_face_visible": True,
         "actor_identity_match": True, "unique_biometric_or_outfit_match": True,
         "outfit_match": False, "outfit_details": "Target 米色蕾丝内衣 vs Candidate 粉色内衣",
         "fatal_contradictions": []},
    )
    assert outfit_veto["verdict"] == "UNCERTAIN"
    assert outfit_veto["auto_eligible"] is False
    assert outfit_veto["guardrail_triggered"] == "vlm_outfit_mismatch"

    background_veto = apply_cv_vlm_guardrails(
        {"scene_id": "trueanal:background", "face_similarity": 0.68, "fg_inliers": 4, "bg_inliers": 0,
         "qwen_rerank_score": 0.75, "garment_outfit_sim": 0.60},
        {"is_same_shoot": True, "confidence": 0.95, "target_face_visible": True,
         "actor_identity_match": True, "unique_biometric_or_outfit_match": True,
         "background_match": False, "fatal_contradictions": []},
    )
    assert background_veto["verdict"] == "UNCERTAIN"
    assert background_veto["auto_eligible"] is False
    assert background_veto["guardrail_triggered"] == "vlm_background_mismatch"

    true_match = apply_cv_vlm_guardrails(
        {"scene_id": "trueanal:c385", "face_similarity": 0.5806, "fg_inliers": 7, "bg_inliers": 40, "qwen_rerank_score": 0.7834, "garment_outfit_sim": 0.52},
        {"is_same_shoot": True, "confidence": 0.92, "target_face_visible": True, "actor_identity_match": True, "unique_biometric_or_outfit_match": True},
    )
    assert true_match["verdict"] == "EXACT_MATCH"
    assert true_match["auto_eligible"] is True
    assert true_match["guardrail_triggered"] is None

    no_anchor = apply_cv_vlm_guardrails(
        {"scene_id": "evilangel:other_shoot", "face_similarity": 0.4332, "fg_inliers": 0, "bg_inliers": 0,
         "qwen_rerank_score": 0.56, "garment_outfit_sim": None},
        {"is_same_shoot": True, "confidence": 0.92, "target_face_visible": True,
         "actor_identity_match": True, "unique_biometric_or_outfit_match": True},
    )
    assert no_anchor["verdict"] == "UNCERTAIN"
    assert no_anchor["auto_eligible"] is False
    assert no_anchor["guardrail_triggered"] == "no_scene_or_outfit_anchor_for_auto"

    # 8. Geometric InsightFace false-positive filter rejects skin/buttocks blobs and accepts real faces
    from types import SimpleNamespace
    from lib.onnx_runtime import is_plausible_face_detection

    fake_skin_face = SimpleNamespace(
        det_score=0.5017,
        bbox=(333.7, 187.0, 978.2, 583.0),
        kps=[[672.3, 481.5], [678.2, 498.2], [641.5, 572.9], [636.6, 476.9], [609.9, 488.5]],
    )
    real_tilted_face = SimpleNamespace(
        det_score=0.748,
        bbox=(100.0, 100.0, 542.0, 492.0),
        kps=[[210.0, 220.0], [380.0, 230.0], [290.0, 310.0], [220.0, 380.0], [360.0, 385.0]],
    )
    assert is_plausible_face_detection(fake_skin_face) is False
    assert is_plausible_face_detection(real_tilted_face) is True

    # 9. Close-contender adaptive early-break keeps evaluating runner-up when #2 has comparable rerank/face
    calls_contend: list[int] = []

    def fake_contend_chat(*, system_prompt: str, user_content: list[dict], max_retries: int = 3):
        calls_contend.append(1)
        if len(calls_contend) == 1:
            return ({
                "target_face_visible": True, "actor_identity_match": True,
                "unique_biometric_or_outfit_match": True, "studio_set_only_evidence": False,
                "fatal_contradictions": [], "is_same_shoot": True, "confidence": 0.91, "reason": "c1",
            }, {"prompt_tokens": 10, "completion_tokens": 10}, 0.1)
        return ({
            "target_face_visible": True, "actor_identity_match": True,
            "unique_biometric_or_outfit_match": True, "studio_set_only_evidence": False,
            "fatal_contradictions": [], "is_same_shoot": True, "confidence": 0.96, "reason": "c2",
        }, {"prompt_tokens": 10, "completion_tokens": 10}, 0.1)

    monkeypatch.setattr(client, "_chat_completion_json", fake_contend_chat)
    res_contend = client.judge_candidates(
        task_id="TW-CONTEND",
        frame_paths=[f1],
        candidates=[
            {"scene_id": "trueanal:c1", "title": "C1", "studio": "trueanal", "previews": [str(p1)], "face_similarity": 0.60, "fg_inliers": 8, "qwen_rerank_score": 0.55},
            {"scene_id": "trueanal:c2", "title": "C2", "studio": "trueanal", "previews": [str(p2)], "face_similarity": 0.62, "fg_inliers": 10, "qwen_rerank_score": 0.80},
        ],
        use_cache=False,
        consistency_check=False,
    )
    assert len(calls_contend) == 2
    assert res_contend["matched_scene_id"] == "trueanal:c2"
