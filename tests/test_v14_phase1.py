"""V14 Phase 1 单元测试：四角水印屏蔽、loftr_auto 护栏、校准融合器与只读评测基准。"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from eval_v14_benchmark import compute_boundary_f1
from lib.lightglue_matcher import filter_watermark_keypoints, mask_watermark_regions
from lib.v14_calibrated_scorer import (
    apply_v14_scoring_and_guardrails,
    evaluate_v14_guardrails,
    load_calibrated_model,
)


def _load_batch_module():
    spec = importlib.util.spec_from_file_location("twitter_match_batch", ROOT / "scripts" / "twitter-match-batch.py")
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def test_four_corner_watermark_mask_and_keypoint_filter():
    h, w = 200, 400
    mask = mask_watermark_regions(h, w)
    # 四角均被置 0
    assert mask[5, 5] == 0            # 左上
    assert mask[5, w - 5] == 0        # 右上
    assert mask[h - 5, 5] == 0        # 左下
    assert mask[h - 5, w - 5] == 0    # 右下
    # 中心前景区域保留 255
    assert mask[h // 2, w // 2] == 255

    pts0 = np.array([[5, 5], [5, h - 5], [w // 2, h // 2]], dtype=np.float32)
    pts1 = np.array([[w // 2, h // 2], [w // 2, h // 2], [w // 2, h // 2]], dtype=np.float32)
    keep = filter_watermark_keypoints(pts0, pts1, mask, mask)
    assert keep.tolist() == [False, False, True]


def test_review_entry_blocks_low_face_loftr_auto_like_tw0177():
    mod = _load_batch_module()
    task = {"task_id": "TW-0177", "status": "hold", "metadata": {"name": "clip.mp4"}}
    fake_cand = {
        "scene_id": "analonly:cda8d1dabd537022",
        "title": "Fake Studio Match",
        "previews": ["p1.jpg"],
        "score": 40.6,
        "confidence": "medium",
        "ransac_inliers": 42,
        "fg_inliers": 42,
        "bg_inliers": 0,
        "face_similarity": 0.3013,
        "studio_set_trap_risk": False,
    }
    entry = mod.review_entry(task, ["f1.png"], [fake_cand], threshold=2.2, source="research_candidates", engine="v13")
    assert entry["stage"] == "needs_review"
    assert entry["auto"]["auto_scene_match"] is False


def test_v14_guardrails_block_conflicts_and_allow_strong_consistent_match():
    # G1 人脸冲突
    ok, reasons = evaluate_v14_guardrails(
        {"face_similarity": 0.30, "fg_inliers": 40, "bg_inliers": 0, "garment_outfit_sim": 0.70, "watermark_aligned": True},
        prob_best=0.92,
        prob_runner_up=0.40,
    )
    assert not ok and any(r.startswith("G1_") for r in reasons)

    # G2 同厂牌摄影棚陷阱
    ok, reasons = evaluate_v14_guardrails(
        {"face_similarity": 0.52, "fg_inliers": 2, "bg_inliers": 18, "studio_set_trap_risk": True, "watermark_aligned": True},
        prob_best=0.90,
        prob_runner_up=0.50,
    )
    assert not ok and any(r.startswith("G2_") for r in reasons)

    # G5 Margin 不足
    ok, reasons = evaluate_v14_guardrails(
        {"face_similarity": 0.60, "fg_inliers": 25, "bg_inliers": 2, "garment_outfit_sim": 0.75, "watermark_aligned": True},
        prob_best=0.86,
        prob_runner_up=0.80,
    )
    assert not ok and any(r.startswith("G5_") for r in reasons)

    # 全维度一致且 Margin 充裕 → 允许 auto_accept
    ok, reasons = evaluate_v14_guardrails(
        {"face_similarity": 0.56, "fg_inliers": 32, "bg_inliers": 5, "garment_outfit_sim": 0.78, "watermark_aligned": True},
        prob_best=0.95,
        prob_runner_up=0.42,
    )
    assert ok and reasons == []


def test_v14_scorer_fixes_tw0155_ranking_inversion():
    model = load_calibrated_model()
    entry = {
        "task_id": "TW-0155",
        "stage": "auto_accept",
        "compilation": False,
        "candidates": [
            {
                "scene_id": "pervcity:6c5f0e7dd5f8c380",
                "title": "Fake #1",
                "score": 46.0126,
                "dino_similarity": 0.731,
                "face_similarity": 0.4577,
                "garment_outfit_sim": 0.7849,
                "outfit_hsv_best": 1.142,
                "ransac_inliers": 13,
                "fg_inliers": 13,
                "bg_inliers": 0,
                "qwen_rerank_score": 0.6616,
                "v4_embed_sim": 0.70,
                "watermark_aligned": True,
            },
            {
                "scene_id": "pervcity:b0a53468ffbb9a56",
                "title": "True GT",
                "score": 20.8861,
                "dino_similarity": 0.8471,
                "face_similarity": 0.3594,
                "garment_outfit_sim": 0.453,
                "outfit_hsv_best": 2.1214,
                "ransac_inliers": 60,
                "fg_inliers": 2,
                "bg_inliers": 5,
                "qwen_rerank_score": 0.851,
                "v4_embed_sim": 0.9294,
                "watermark_aligned": True,
            },
        ],
    }
    res = apply_v14_scoring_and_guardrails(entry, model=model)
    assert res["best"]["scene_id"] == "pervcity:b0a53468ffbb9a56"
    assert res["auto"]["scene_id"] == "pervcity:b0a53468ffbb9a56"


def test_compute_boundary_f1():
    gt = [{"start_seconds": 4.0}, {"start_seconds": 12.0}, {"start_seconds": 20.0}]
    pred = [{"start_seconds": 4.5}, {"start_seconds": 11.2}, {"start_seconds": 25.0}]
    res = compute_boundary_f1(pred, gt, tolerance_s=2.0)
    assert res["evaluated"] is True
    assert res["matched"] == 2
    assert round(res["f1"], 4) == round(2 / 3, 4)


def test_promote_high_confidence_disabled_under_v14():
    mod = _load_batch_module()
    sample = {
        "TW-0177": {
            "task_id": "TW-0177",
            "stage": "needs_review",
            "decision": "needs_review",
            "best": {"scene_id": "s1", "title": "S1", "score": 30.0, "confidence": "medium", "ransac_inliers": 42},
        },
        "TW-0249": {
            "task_id": "TW-0249",
            "stage": "needs_review",
            "decision": "needs_review",
            "best": {"scene_id": "s2", "title": "S2", "score": 25.0, "confidence": "high", "ransac_inliers": 5},
        },
    }
    import copy
    v14_rows = copy.deepcopy(sample)
    assert mod.promote_high_confidence(v14_rows, engine="v14") == 0
    assert v14_rows["TW-0177"]["stage"] == "needs_review"
    assert v14_rows["TW-0249"]["stage"] == "needs_review"

    v13_rows = copy.deepcopy(sample)
    assert mod.promote_high_confidence(v13_rows, engine="v13") == 2
    assert v13_rows["TW-0177"]["auto"]["reason"] == "loftr_geometric_inliers_promoted"
    assert v13_rows["TW-0249"]["auto"]["reason"] == "high_confidence_promoted"


def test_check_pause_flag_with_explicit_run_id(tmp_path: Path):
    from lib.runtime_profile import check_pause_flag

    flag_dir = tmp_path / "runs" / "v14-full-eval"
    flag_dir.mkdir(parents=True)
    assert check_pause_flag(run_id="v14-full-eval", root=tmp_path) is False
    (flag_dir / "pause.flag").write_text('{"requested": true}\n', encoding="utf-8")
    assert check_pause_flag(run_id="v14-full-eval", root=tmp_path) is True
    assert check_pause_flag(root=tmp_path) is False
