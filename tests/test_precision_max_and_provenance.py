"""Regression tests for Phase 2 (P2.2, P2.3, P2.4):
- dense frame scoring / shot cuts
- frontal symmetry & cross-frame face proxy clustering
- cascaded VLM escalation rules & raw precision_max mode
- 3D provenance classification (4 states) & temporal watermark OCR helpers
- twitter-match-batch --precision-max CLI flags
"""
from __future__ import annotations

import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.gpu_lease import GpuLease, acquire_gpu_lease, read_gpu_lease, release_gpu_lease
from lib.provenance_classifier import (
    build_studio_background_fingerprints,
    classify_task_provenance,
    match_studio_background,
    temporal_watermark_ocr,
)
from lib.smart_frame_extractor import compute_histogram_diff, score_frame_quality
from lib.visual_identity import cluster_target_face_proxies, compute_frontal_symmetry
from lib.vlm_judge_client import VLMConfig, VLMJudgeClient, should_escalate_to_heavy_vlm


class TestPhase2PrecisionAndProvenance(unittest.TestCase):
    def test_gpu_lease_acquire_and_release(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            lease_file = Path(tmp) / ".gpu-lease.json"
            lease = acquire_gpu_lease("owner-a", "embed", lease_file=lease_file, wait_timeout_s=0)
            self.assertEqual(lease["holder"], "owner-a")
            self.assertEqual(read_gpu_lease(lease_file)["holder"], "owner-a")
            with self.assertRaises(TimeoutError):
                acquire_gpu_lease("owner-b", "vlm", lease_file=lease_file, wait_timeout_s=0)
            release_gpu_lease("owner-a", lease_file=lease_file)
            self.assertIsNone(read_gpu_lease(lease_file))

            with GpuLease("owner-c", stage="test", lease_file=lease_file):
                self.assertEqual(read_gpu_lease(lease_file)["holder"], "owner-c")
            self.assertIsNone(read_gpu_lease(lease_file))

    def test_shot_cut_histogram_diff_and_frame_quality(self) -> None:
        img1 = np.zeros((180, 320, 3), dtype=np.uint8)
        img1[:, :, 0] = 220
        img1[20:160, 40:280, 1] = 80
        img2 = img1.copy()
        img3 = np.zeros((180, 320, 3), dtype=np.uint8)
        img3[:, :, 2] = 230
        cv2.rectangle(img3, (30, 30), (290, 150), (0, 220, 180), -1)

        same_diff = compute_histogram_diff(img1, img2)
        cut_diff = compute_histogram_diff(img1, img3)
        self.assertLess(same_diff, 0.1)
        self.assertGreater(cut_diff, 0.5)

        _, _, _, q_score = score_frame_quality(img3)
        self.assertGreater(q_score, 0.0)

    def test_frontal_symmetry_and_face_clustering(self) -> None:
        sym_kps = np.array(
            [
                [40.0, 50.0],
                [80.0, 50.0],
                [60.0, 70.0],
                [45.0, 92.0],
                [75.0, 92.0],
            ],
            dtype=np.float32,
        )
        side_kps = np.array(
            [
                [40.0, 50.0],
                [70.0, 50.0],
                [69.5, 70.0],
                [45.0, 92.0],
                [68.0, 92.0],
            ],
            dtype=np.float32,
        )
        self.assertGreater(compute_frontal_symmetry(sym_kps), 0.9)
        self.assertLess(compute_frontal_symmetry(side_kps), 0.35)

        emb_a1 = np.array([1.0, 0.0, 0.0], dtype=np.float64)
        emb_a2 = np.array([0.99, 0.14, 0.0], dtype=np.float64)
        emb_a2 /= np.linalg.norm(emb_a2)
        emb_b = np.array([0.0, 1.0, 0.0], dtype=np.float64)

        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "f1.jpg"
            p2 = Path(tmp) / "f2.jpg"
            p1.write_bytes(b"1")
            p2.write_bytes(b"2")

            def fake_records(frame_path, *, prefer_female=True):
                if Path(frame_path).name == "f1.jpg":
                    return [{"embedding": emb_a1, "det_score": 0.9, "kps": sym_kps}]
                if Path(frame_path).name == "f2.jpg":
                    return [
                        {"embedding": emb_a2, "det_score": 0.85, "kps": side_kps},
                        {"embedding": emb_b, "det_score": 0.88, "kps": sym_kps},
                    ]
                return []

            with mock.patch("lib.visual_identity.face_records", side_effect=fake_records):
                proxies = cluster_target_face_proxies([p1, p2], top_per_cluster=1)
            self.assertEqual(len(proxies), 2)

    def test_vlm_escalation_rules(self) -> None:
        self.assertTrue(should_escalate_to_heavy_vlm({"verdict": "UNCERTAIN", "confidence": 0.4}, {})[0])
        self.assertTrue(should_escalate_to_heavy_vlm({"verdict": "EXACT_MATCH", "confidence": 0.68}, {})[0])
        self.assertTrue(
            should_escalate_to_heavy_vlm(
                {"verdict": "NONE_MATCH", "confidence": 0.85},
                {"best": {"face_similarity": 0.50, "dino_similarity": 0.68}},
            )[0]
        )
        self.assertFalse(
            should_escalate_to_heavy_vlm(
                {"verdict": "EXACT_MATCH", "confidence": 0.95, "auto_eligible": True},
                {"best": {"face_similarity": 0.55}},
            )[0]
        )

    def test_vlm_client_tier_switch(self) -> None:
        client = VLMJudgeClient(
            VLMConfig(
                provider="local",
                api_base="http://127.0.0.1:8080/v1",
                api_key="local",
                model="qwen3.5-9b-uncensored",
            )
        )
        with mock.patch("lib.local_vlm_server.discover_local_vlm_assets", return_value={"name": "qwen3.6-35b-a3b-heretic"}):
            client.switch_tier("precision_max")
        self.assertEqual(client.tier, "precision_max")
        self.assertEqual(client.config.model, "qwen3.6-35b-a3b-heretic")
        self.assertEqual(client.config.max_tokens, 4096)

        with mock.patch("lib.local_vlm_server.ensure_local_vlm_server", return_value={"base_url": "http://127.0.0.1:8080/v1"}) as ens_mock:
            client._ensure_local_backend_ready()
            ens_mock.assert_called_once()
            self.assertEqual(ens_mock.call_args.kwargs.get("ctx_size"), 16384)

    def test_provenance_four_states_and_bg_fingerprints(self) -> None:
        # 1. in_catalog_matched
        p1 = classify_task_provenance(
            {"task_id": "TW-1"},
            {
                "stage": "auto_accept",
                "auto": {"auto_scene_match": True, "studio": "TrueAnal", "scene_id": "trueanal:1"},
                "best": {"studio": "TrueAnal", "scene_id": "trueanal:1", "score": 11.2},
            },
        )
        self.assertEqual(p1["provenance_class"], "in_catalog_matched")

        # 2. suspected_local_studio (via watermark or studio bg)
        p2 = classify_task_provenance(
            {"task_id": "TW-2"},
            {"watermarks": ["swallowed"], "best": {"studio": "Swallowed", "score": 6.1}},
        )
        self.assertEqual(p2["provenance_class"], "suspected_local_studio")
        self.assertEqual(p2["detected_studio"], "Swallowed")

        # 3. external_commercial_studio
        p3 = classify_task_provenance(
            {"task_id": "TW-3"},
            {"watermarks": ["isolate:blacked"], "best": {"score": 3.2}},
        )
        self.assertEqual(p3["provenance_class"], "external_commercial_studio")
        self.assertEqual(p3["detected_studio"], "Blacked")

        # 4a. amateur_creator
        p4a = classify_task_provenance(
            {"task_id": "TW-4a", "metadata": {"duration_seconds": 120}},
            {"best": {"score": 1.2}},
        )
        self.assertEqual(p4a["provenance_class"], "amateur_or_miscellaneous")
        self.assertEqual(p4a["sub_class"], "amateur_creator")

        # 4b. miscellaneous_fragment (short clip <=20s)
        p4b = classify_task_provenance(
            {"task_id": "TW-4b", "metadata": {"duration_seconds": 8}},
            {"best": {"score": 1.2}},
        )
        self.assertEqual(p4b["provenance_class"], "amateur_or_miscellaneous")
        self.assertEqual(p4b["sub_class"], "miscellaneous_fragment")

        # Temporal OCR + studio BG index build/match roundtrip
        with tempfile.TemporaryDirectory() as tmp:
            img_path = Path(tmp) / "bg1.jpg"
            frame = np.full((120, 160, 3), 128, dtype=np.uint8)
            frame[:, :80, 2] = 240
            cv2.imwrite(str(img_path), frame)
            db_path = Path(tmp) / "cat.sqlite"
            conn = sqlite3.connect(str(db_path))
            conn.execute("CREATE TABLE scenes (id TEXT, studio_id TEXT)")
            conn.execute("CREATE TABLE previews (scene_id TEXT, status TEXT, path TEXT)")
            conn.execute("INSERT INTO scenes VALUES ('s1', 'trueanal')")
            conn.execute("INSERT INTO previews VALUES ('s1', 'ok', ?)", (str(img_path),))
            conn.commit()
            conn.close()
            npz_path = Path(tmp) / "bg.npz"
            fake_emb = np.ones(16, dtype=np.float32) / 4.0
            with mock.patch("lib.provenance_classifier._extract_background_dino", return_value=fake_emb):
                built = build_studio_background_fingerprints(
                    catalog_path=db_path, out_path=npz_path, per_studio_limit=5
                )
                self.assertEqual(built["count"], 1)
                import lib.provenance_classifier as pc
                pc._BG_INDEX_CACHE = None
                bg_hits = match_studio_background([img_path], fp_path=npz_path, min_similarity=0.5)
                self.assertIsNotNone(bg_hits)
                self.assertEqual(bg_hits["studio_id"], "trueanal")

            ocr_res = temporal_watermark_ocr([img_path], ocr_fn=lambda _img: [([[0, 0]], "BLACKED.COM", 0.92)])
            self.assertIn("Blacked", ocr_res["external_hits"])

            # External creator domain watermark (e.g. RoxyRaye.com) vetoes conflicting auto_accept
            p_creator = classify_task_provenance(
                {"task_id": "TW-0180", "metadata": {"name": "SloppyGoon - Roxy Raye.mp4"}},
                {
                    "task_id": "TW-0180",
                    "stage": "auto_accept",
                    "actor_hints": ["Roxy Raye"],
                    "auto": {"auto_scene_match": True, "scene_id": "evilangel:1"},
                    "best": {"scene_id": "evilangel:1", "studio": "evilangel", "score": 0.9},
                    "frames": [str(img_path)],
                },
                ocr_fn=lambda _img: [([[0, 0]], "RoxyRaye.com", 0.95)],
            )
            self.assertEqual(p_creator["provenance_class"], "amateur_or_miscellaneous")
            self.assertEqual(p_creator["sub_class"], "creator_site")
            self.assertEqual(p_creator["watermark_conflict"], True)
            self.assertEqual(p_creator["watermark_text"], "RoxyRaye.com")

    def test_twitter_match_batch_precision_max_cli_help(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "twitter-match-batch.py"), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0)
        self.assertIn("--precision-max", proc.stdout)
        self.assertIn("--fast", proc.stdout)
        self.assertIn("--refresh-provenance", proc.stdout)


if __name__ == "__main__":
    unittest.main()
