import unittest
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.hair_features import detect_hair_conflict

class TestHairFeatures(unittest.TestCase):
    def test_black_vs_all_blonde_conflict(self):
        target = {"black", "blonde"}
        candidate = {"blonde"}
        is_conflict, delta, reason = detect_hair_conflict(target, candidate)
        self.assertTrue(is_conflict)
        self.assertLess(delta, -2.0)
        self.assertEqual(reason, "target_has_black_cand_is_all_blonde")

    def test_blonde_vs_all_black_conflict(self):
        target = {"blonde"}
        candidate = {"black"}
        is_conflict, delta, reason = detect_hair_conflict(target, candidate)
        self.assertTrue(is_conflict)
        self.assertLess(delta, -2.0)
        self.assertEqual(reason, "target_has_blonde_cand_is_all_black")

    def test_hair_match_bonus(self):
        target = {"black", "blonde"}
        candidate = {"black", "blonde"}
        is_conflict, delta, reason = detect_hair_conflict(target, candidate)
        self.assertFalse(is_conflict)
        self.assertGreater(delta, 0.0)

    def test_empty_neutral(self):
        target = set()
        candidate = {"blonde"}
        is_conflict, delta, reason = detect_hair_conflict(target, candidate)
        self.assertFalse(is_conflict)
        self.assertEqual(delta, 0.0)

if __name__ == "__main__":
    unittest.main()
