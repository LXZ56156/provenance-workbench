"""Tests for the Mike sprite slicing and local match primitives."""
import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_features import homography_valid  # noqa: E402

SPEC = importlib.util.spec_from_file_location("mike_strong_match", ROOT / "scripts" / "mike-strong-match.py")
MATCHER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MATCHER)


def image(path, seed=0):
    value = np.zeros((224, 400, 3), dtype=np.uint8)
    value[:] = (30 + seed, 60, 90)
    for index in range(20):
        x = 10 + (index * 37) % 370
        y = 10 + (index * 53) % 200
        cv2.rectangle(value, (x, y), (x + 28, y + 20), (180, 80 + index * 4, 40), -1)
    cv2.imwrite(str(path), value)
    return path


class MikeStrongMatchTest(unittest.TestCase):
    def test_sprite_cells_infer_grid_from_100x56_cells(self):
        with tempfile.TemporaryDirectory() as directory:
            sprite = Path(directory) / "sprite.jpg"
            cv2.imwrite(str(sprite), np.zeros((560, 1000, 3), dtype=np.uint8))
            cells = MATCHER.sprite_cells(sprite)
        self.assertEqual(len(cells), 100)

    def test_identical_image_has_exact_local_dimension(self):
        with tempfile.TemporaryDirectory() as directory:
            path = image(Path(directory) / "one.png")
            result = MATCHER.match_candidate([path], [path])
        self.assertGreaterEqual(result["best"]["inliers"], 20)
        self.assertGreaterEqual(result["best"]["good"], 40)
        self.assertTrue(result["best"]["valid"])
        self.assertTrue(result["dimensions"]["exact_local"])

    def test_degenerate_homography_is_rejected(self):
        collapsed = np.array([[1e-5, 0, 0], [0, 1e-5, 0], [0, 0, 1]], dtype=np.float64)
        self.assertFalse(homography_valid(collapsed, 43))
        reflected = np.array([[-1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=np.float64)
        self.assertFalse(homography_valid(reflected, 43))
        identity = np.eye(3, dtype=np.float64)
        self.assertTrue(homography_valid(identity, 43))


if __name__ == "__main__":
    unittest.main()
