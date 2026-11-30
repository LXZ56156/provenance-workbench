"""Tests for the shared direct visual comparison and batch CLI."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_compare import GATE, compare  # noqa: E402


def fixture_image(path, seed=0):
    image = np.zeros((240, 320, 3), dtype=np.uint8)
    image[:] = (40 + seed, 60, 90)
    for index in range(12):
        x = 20 + (index * 23) % 280
        y = 20 + (index * 41) % 190
        cv2.rectangle(image, (x, y), (x + 30, y + 24), (200, 120 + index * 5, 30), -1)
        cv2.putText(image, f"F{index}", (x, y + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (255, 255, 255), 1)
    cv2.imwrite(str(path), image)
    return path


class VisualCompareTest(unittest.TestCase):
    def test_identical_image_passes_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            image = fixture_image(Path(directory) / "one.png")
            result = compare([image], [image])
        self.assertTrue(result["auto_confirm_eligible"])
        self.assertGreaterEqual(result["signals"]["sift_inliers"], GATE["min_sift_inliers"])
        self.assertGreaterEqual(result["signals"]["sift_good"], GATE["min_sift_good"])
        self.assertGreaterEqual(result["signals"]["edge"], GATE["min_edge"])

    def test_batch_cli_returns_one_row_per_candidate(self):
        with tempfile.TemporaryDirectory() as directory:
            first = fixture_image(Path(directory) / "one.png", 1)
            second = fixture_image(Path(directory) / "two.png", 2)
            payload = {"frames": [str(first)], "candidates": [
                {"id": "same", "images": [str(first)]},
                {"id": "other", "images": [str(second)]},
            ]}
            completed = subprocess.run([sys.executable, "-I", str(ROOT / "scripts/visual-compare-batch.py")],
                input=json.dumps(payload), text=True, capture_output=True, timeout=60, cwd=ROOT)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        result = json.loads(completed.stdout)
        self.assertEqual(len(result["results"]), 2)
        self.assertEqual(result["results"][0]["id"], "same")
        self.assertTrue(result["results"][0]["auto_confirm_eligible"])
        self.assertEqual(result["results"][1]["id"], "other")
        self.assertIn("signals", result["results"][1])
        self.assertIsNotNone(result["results"][1]["signals"])


if __name__ == "__main__":
    unittest.main()
