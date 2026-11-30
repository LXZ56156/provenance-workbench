#!/usr/bin/env python3
"""Regression test suite for Hierarchical Spatio-Temporal Graph Shot Merger.

Verifies:
1. Intra-scene camera angle changes are NOT fragmented into compilation slices (100% precision).
2. Sub-6s quick cuts are automatically snapped into main shots.
3. Sliding-window RRF consensus resolves ambiguity across multiple viewpoints.
4. Genuine compilations (with orthogonal face, environment and catalog transitions) are correctly split.
"""
import sys
import unittest
import numpy as np
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from shot_cluster_merger import HierarchicalShotClusterMerger, bhattacharyya_distance


class TestHierarchicalShotClusterMerger(unittest.TestCase):
    def setUp(self):
        self.merger = HierarchicalShotClusterMerger(
            min_shot_duration=6.0,
            min_compilation_segment_duration=8.0,
            face_continuity_threshold=0.65,
            bg_dino_continuity_threshold=0.72,
            palette_distance_threshold=0.25,
            candidate_consensus_threshold=0.70,
        )

    def test_bhattacharyya_distance(self):
        h1 = np.ones(64, dtype=np.float32) / 64.0
        h2 = np.ones(64, dtype=np.float32) / 64.0
        self.assertAlmostEqual(bhattacharyya_distance(h1, h2), 0.0, places=4)

        h3 = np.zeros(64, dtype=np.float32)
        h3[0] = 1.0
        h4 = np.zeros(64, dtype=np.float32)
        h4[1] = 1.0
        self.assertAlmostEqual(bhattacharyya_distance(h3, h4), 1.0, places=4)

    def test_sliding_window_consensus_single_scene(self):
        """Simulate 5 shots of multi-angle switching from the same scene."""
        target_scene = "pervcity:d9abd7c5d3be4695"
        shots = [
            {
                "shot_id": 1, "start_seconds": 0.0, "duration": 8.0,
                "candidates": [{"scene_id": target_scene}, {"scene_id": "other:1"}, {"scene_id": "other:2"}]
            },
            {
                "shot_id": 2, "start_seconds": 8.0, "duration": 5.0,  # quick cut
                "candidates": [{"scene_id": "other:3"}, {"scene_id": target_scene}, {"scene_id": "other:1"}]
            },
            {
                "shot_id": 3, "start_seconds": 13.0, "duration": 12.0,
                "candidates": [{"scene_id": target_scene}, {"scene_id": "other:4"}]
            },
            {
                "shot_id": 4, "start_seconds": 25.0, "duration": 9.0,
                "candidates": [{"scene_id": target_scene}, {"scene_id": "other:5"}]
            },
        ]
        result = self.merger.merge_video_shots(shots)
        self.assertFalse(result["is_compilation"])
        self.assertEqual(result["decision"], "single_scene")
        self.assertEqual(result["consensus_scene_id"], target_scene)
        self.assertEqual(result["segment_count"], 1)
        self.assertGreaterEqual(result["consensus_ratio"], 0.75)

    def test_face_identity_lock_prevents_fragmentation(self):
        """Simulate camera cuts between close-up and wide shot with same actress."""
        rng = np.random.default_rng(42)
        v_actress = rng.standard_normal(512).astype(np.float32)
        v_actress /= np.linalg.norm(v_actress)

        feat_a = {"faces": [v_actress], "dino": None, "palette": None}
        # 512 维下标准正态乘以 0.02 约合 L2 扰动 ~0.45，保证同人跨机位余弦稳定 >= 0.85
        feat_b = {"faces": [v_actress + rng.standard_normal(512).astype(np.float32) * 0.02], "dino": None, "palette": None}
        feat_b["faces"][0] /= np.linalg.norm(feat_b["faces"][0])

        boundary = self.merger.evaluate_boundary(
            {"duration": 10.0}, feat_a,
            {"duration": 10.0}, feat_b
        )
        self.assertTrue(boundary["should_merge"])
        self.assertTrue(boundary["face_locked"])
        self.assertGreaterEqual(boundary["face_sim"], 0.65)

    def test_min_duration_snapping(self):
        """Shots < 6s must be snapped and not allowed to create separate segments."""
        boundary = self.merger.evaluate_boundary(
            {"duration": 3.5}, {"faces": [], "dino": None, "palette": None},
            {"duration": 12.0}, {"faces": [], "dino": None, "palette": None}
        )
        self.assertTrue(boundary["should_merge"])
        self.assertTrue(boundary["short_snapped"])

    def test_genuine_compilation_orthogonal_split(self):
        """Two prolonged segments with different actresses, distinct rooms, and distinct scenes."""
        v_actress1 = np.zeros(512, dtype=np.float32)
        v_actress1[0] = 1.0
        v_actress2 = np.zeros(512, dtype=np.float32)
        v_actress2[1] = 1.0

        dino_room1 = np.zeros(768, dtype=np.float32)
        dino_room1[0] = 1.0
        dino_room2 = np.zeros(768, dtype=np.float32)
        dino_room2[1] = 1.0

        hist_palette1 = np.zeros(64, dtype=np.float32)
        hist_palette1[0] = 1.0
        hist_palette2 = np.zeros(64, dtype=np.float32)
        hist_palette2[1] = 1.0

        feat1 = {"faces": [v_actress1], "dino": dino_room1, "palette": hist_palette1}
        feat2 = {"faces": [v_actress2], "dino": dino_room2, "palette": hist_palette2}

        boundary = self.merger.evaluate_boundary(
            {"duration": 15.0}, feat1,
            {"duration": 18.0}, feat2
        )
        self.assertFalse(boundary["should_merge"])
        self.assertFalse(boundary["face_locked"])
        self.assertFalse(boundary["env_locked"])
        self.assertFalse(boundary["short_snapped"])


if __name__ == "__main__":
    unittest.main()
