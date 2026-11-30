#!/usr/bin/env python3
"""Unit tests for smart_frame_extractor."""
import unittest
import numpy as np
import cv2
import tempfile
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.smart_frame_extractor import (
    compute_dhash,
    hamming_distance,
    auto_crop_letterbox,
    score_frame_quality,
    extract_smart_frames,
)


class TestSmartFrameExtractor(unittest.TestCase):
    def test_dhash_and_hamming(self):
        # 黑色图 vs 白色图
        img_black = np.zeros((32, 32), dtype=np.uint8)
        img_white = np.ones((32, 32), dtype=np.uint8) * 255
        h_b = compute_dhash(img_black)
        h_w = compute_dhash(img_white)
        self.assertEqual(len(h_b), 16)
        self.assertEqual(len(h_w), 16)

        # 同一张图
        grad = np.tile(np.linspace(0, 255, 32, dtype=np.uint8), (32, 1))
        h_g1 = compute_dhash(grad)
        h_g2 = compute_dhash(grad.copy())
        dist = hamming_distance(h_g1, h_g2)
        self.assertEqual(dist, 0)

    def test_auto_crop_letterbox(self):
        # 创建带有明显上下黑边的图像 (高度 100, 上下各 15 像素黑边)
        h, w = 100, 100
        img = np.ones((h, w, 3), dtype=np.uint8) * 180
        img[:15, :] = 0
        img[85:, :] = 0

        cropped = auto_crop_letterbox(img)
        self.assertEqual(cropped.shape[0], 70)
        self.assertEqual(cropped.shape[1], 100)

    def test_score_frame_quality(self):
        # 纯黑图应该被惩罚
        black = np.zeros((100, 100, 3), dtype=np.uint8)
        _, _, _, score_black = score_frame_quality(black)
        self.assertLess(score_black, 10.0)

        # 丰富纹理清晰图应该高分
        rich = np.random.randint(0, 255, (200, 200, 3), dtype=np.uint8)
        sharp, face, bright, score_rich = score_frame_quality(rich)
        self.assertGreater(sharp, 100.0)
        self.assertGreater(score_rich, 50.0)

    def test_synthetic_video_extraction(self):
        # 生成一个 5 秒的合成测试视频，包含一个清晰段落和一个模糊段落
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp_dir = Path(tmpdir)
            video_file = tmp_dir / "test_synth.mp4"
            fourcc = cv2.VideoWriter_fourcc(*"mp4v")
            fps = 10.0
            writer = cv2.VideoWriter(str(video_file), fourcc, fps, (320, 240))

            for frame_idx in range(50):  # 5秒, 50帧
                sec = frame_idx / fps
                frame = np.ones((240, 320, 3), dtype=np.uint8) * 128
                # 在第 2~4 秒加入高对比度图案与文字
                if 2.0 <= sec <= 4.0:
                    cv2.putText(frame, f"ACTION {sec:.1f}s", (50, 120), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (255, 0, 0), 2)
                    cv2.rectangle(frame, (80, 50), (240, 180), (0, 255, 0), 3)
                else:
                    # 极度模糊/纯色
                    pass
                writer.write(frame)
            writer.release()

            out_dir = tmp_dir / "out_frames"
            manifest = extract_smart_frames(video_file, out_dir, "SYNTH-01", max_probe=2, max_verify=5)
            self.assertEqual(manifest["task_id"], "SYNTH-01")
            self.assertGreaterEqual(len(manifest["probe_frames"]), 1)
            self.assertGreaterEqual(len(manifest["verify_frames"]), 1)
            # 验证选中的探针帧实体文件确实存在
            for p in manifest["probe_frames"]:
                self.assertTrue((ROOT / p).exists())


if __name__ == "__main__":
    unittest.main()
