#!/usr/bin/env python3
"""V14 P2 精度升级离线单元测试（纯 CPU Mock，秒级完成，不触发重型模型加载）。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "lib"))


class TestV14P2Complete(unittest.TestCase):
    def test_qwen_embed_cache_version(self) -> None:
        from lib.qwen_vl_retrieval import get_qwen_embed_cache_version

        self.assertEqual(get_qwen_embed_cache_version(Path("D:/models/qwen3-vl-embedding-2b")), "2b_bf16_v1")
        self.assertEqual(get_qwen_embed_cache_version(Path("D:/models/Qwen3-VL-Embedding-8B")), "8b_bf16_v1")

    def test_precision_rerank_math(self) -> None:
        from lib.v14_precision_rerank import (
            k_reciprocal_rerank,
            symmetric_chamfer_maxsim,
            vsc22_score_normalize,
        )

        # VSC22 去 hubness 偏置：背景均值越高，净分越低
        raw = np.array([[0.85, 0.80], [0.85, 0.80]], dtype=np.float32)
        bg_low = np.array([[0.20, 0.20], [0.60, 0.60]], dtype=np.float32)
        normed = vsc22_score_normalize(raw, bg_low, beta=0.35)
        self.assertGreater(float(normed[0, 0]), float(normed[1, 0]))

        # 对称 Chamfer/MaxSim：相同集合应为 1.0，正交集合应接近 0.0
        a = np.eye(4, dtype=np.float32)
        b = np.eye(4, dtype=np.float32)
        self.assertAlmostEqual(symmetric_chamfer_maxsim(a, b), 1.0, places=4)

        # k-reciprocal 互近邻重排
        q = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
        g = np.array(
            [
                [0.98, 0.20, 0.0, 0.0],
                [0.10, 0.99, 0.0, 0.0],
                [0.0, 0.0, 1.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
            ],
            dtype=np.float32,
        )
        kr = k_reciprocal_rerank(q, g, k1=2, k2=2)
        self.assertEqual(len(kr), 4)
        self.assertEqual(int(np.argmax(kr)), 0)

    def test_conformal_calibrator_contract(self) -> None:
        from lib.v14_conformal import fit_split_conformal, predict_conformal_set

        pos_probs = [0.95] * 25 + [0.90] * 25
        neg_probs = [0.20] * 49 + [0.76]
        cal = fit_split_conformal(pos_probs, neg_probs, alpha=0.005)
        self.assertGreaterEqual(cal["prob_threshold"], 0.76)

        ev = predict_conformal_set(
            [{"scene_id": "s1", "v14_prob": 0.96}, {"scene_id": "s2", "v14_prob": 0.40}],
            cal,
        )
        self.assertEqual(ev["routing"], "singleton_auto_eligible")
        self.assertEqual(ev["set_size"], 1)

        ev_amb = predict_conformal_set(
            [{"scene_id": "s1", "v14_prob": 0.96}, {"scene_id": "s2", "v14_prob": 0.94}],
            cal,
        )
        self.assertEqual(ev_amb["routing"], "ambiguous_pairwise_vlm")
        self.assertEqual(ev_amb["set_size"], 2)

    def test_birefnet_fallback_and_unload(self) -> None:
        from lib import scene_decoupler as sd

        with tempfile.TemporaryDirectory() as td:
            img_p = Path(td) / "sample.jpg"
            Image.fromarray(np.full((64, 64, 3), 128, dtype=np.uint8)).save(img_p)

            class FakeSess:
                def get_inputs(self):
                    return [mock.Mock(name="inp")]

                def run(self, *_a, **_kw):
                    # U2Net 形状 [1, 1, 320, 320]
                    return [np.ones((1, 1, 320, 320), dtype=np.float32)]

            with mock.patch.dict(os.environ, {"V14_SEGMENTER_BACKEND": "birefnet"}), \
                 mock.patch.object(sd, "_get_birefnet_model", return_value=None), \
                 mock.patch.object(sd, "_get_segformer_session", return_value=None), \
                 mock.patch.object(sd, "_get_u2net_session", return_value=FakeSess()), \
                 mock.patch("lib.v14_feature_cache.get_cached_masks", return_value=None), \
                 mock.patch("lib.v14_feature_cache.put_cached_masks") as put_mock:
                sd._MASK_CACHE.clear()
                res = sd.get_person_masks(img_p)
                self.assertIsNotNone(res)
                self.assertEqual(res["segmenter_backend"], "u2net")
                put_mock.assert_called_once()
                self.assertEqual(put_mock.call_args.kwargs.get("version"), "birefnet_segformer_v2")
                sd.unload_segmenters()
                self.assertIsNone(sd._BIREFNET_MODEL)
                self.assertEqual(len(sd._MASK_CACHE), 0)

    def test_vlm_court_hd_self_consistency_and_pairwise_duel(self) -> None:
        from lib.vlm_judge_client import VLMConfig, VLMJudgeClient

        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            imgs = []
            for i in range(6):
                p = td_p / f"im_{i}.jpg"
                Image.fromarray(np.full((80, 80, 3), 30 * i, dtype=np.uint8)).save(p)
                imgs.append(str(p))

            cfg = VLMConfig(
                provider="local",
                api_base="http://127.0.0.1:8080/v1",
                api_key="local",
                model="qwen3.6-35b-test",
                cache_path=td_p / "vlm_cache.sqlite",
            )
            client = VLMJudgeClient(cfg, tier="precision_max")

            # 模拟调用序列：
            # Cand 1: 1 次初审 + 2 次 Self-Consistency 复核 (EXACT_MATCH, conf=0.92)
            # Cand 2: 1 次初审 + 2 次 Self-Consistency 复核 (EXACT_MATCH, conf=0.90)
            # Pairwise Duel (Cand 1 vs Cand 2): 选 B
            exact_a = {
                "verdict": "EXACT_MATCH",
                "confidence": 0.92,
                "performer_face_hair": {"match": "yes"},
                "body_marks": {"match": "unknown", "tattoo_conflict": False},
                "set_and_lighting": {"shared_studio_set_only": False},
                "counterfactual_contradictions": [],
            }
            exact_b = {
                "verdict": "EXACT_MATCH",
                "confidence": 0.90,
                "performer_face_hair": {"match": "yes"},
                "body_marks": {"match": "unknown", "tattoo_conflict": False},
                "set_and_lighting": {"shared_studio_set_only": False},
                "counterfactual_contradictions": [],
            }
            duel_b = {
                "winner": "B",
                "confidence": 0.95,
                "decisive_anchors": ["matching lace pattern"],
                "reason": "Candidate B matches outfit and lighting exactly.",
            }
            responses = [
                (exact_a, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (exact_a, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (exact_a, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (exact_b, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (exact_b, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (exact_b, {"prompt_tokens": 100, "completion_tokens": 50}, 0.5),
                (duel_b, {"prompt_tokens": 150, "completion_tokens": 60}, 0.6),
            ]
            captured_calls = []

            def fake_chat(*, system_prompt, user_content, max_retries=3, temperature=0.1):
                captured_calls.append((temperature, [x["type"] for x in user_content]))
                return responses.pop(0)

            with mock.patch.dict(os.environ, {"VLM_PROFILE": "v14"}), \
                 mock.patch.object(client, "_chat_completion_json", side_effect=fake_chat):
                out = client.judge_candidates(
                    task_id="TW-UNIT",
                    frame_paths=imgs[:4],
                    candidates=[
                        {"scene_id": "scene_A", "title": "Title A", "studio": "s1", "previews": imgs[2:6]},
                        {"scene_id": "scene_B", "title": "Title B", "studio": "s1", "previews": imgs[1:5]},
                    ],
                    use_cache=False,
                    consistency_check=True,
                )
            self.assertEqual(len(captured_calls), 7)
            # 初审 + SC 使用 2 张独立 HD 2x2 图（text + 2 image_url）
            self.assertEqual(captured_calls[0][1], ["text", "image_url", "image_url"])
            self.assertEqual(captured_calls[1][0], 0.15)
            self.assertEqual(captured_calls[2][0], 0.25)
            # Pairwise Duel 使用 3 张独立 HD 2x2 图（Query + Cand A + Cand B）
            self.assertEqual(captured_calls[6][1], ["text", "image_url", "image_url", "image_url"])
            self.assertTrue(out["hd_multiview"])
            self.assertEqual(out["matched_scene_id"], "scene_B")
            self.assertEqual(out["self_consistency"]["vote_count"], 3)
            self.assertEqual(out["pairwise_duel"]["winner"], "B")


if __name__ == "__main__":
    unittest.main(verbosity=2)
