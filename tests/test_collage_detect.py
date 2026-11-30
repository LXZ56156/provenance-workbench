from __future__ import annotations

import importlib.util
from pathlib import Path

import cv2
import numpy as np


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("collage_detect", ROOT / "scripts/collage-detect.py")
COLLAGE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(COLLAGE)


def write_split(path: Path, layout: str) -> None:
    height, width = 240, 320
    image = np.zeros((height, width, 3), dtype=np.uint8)
    if layout == "vertical":
        image[:, : width // 2] = (40, 40, 200)
        image[:, width // 2:] = (200, 60, 40)
    elif layout == "horizontal":
        image[: height // 2, :] = (40, 40, 200)
        image[height // 2:, :] = (200, 60, 40)
    else:
        image[: height // 2, : width // 2] = (40, 40, 200)
        image[: height // 2, width // 2:] = (200, 60, 40)
        image[height // 2:, : width // 2] = (200, 200, 40)
        image[height // 2:, width // 2:] = (40, 200, 200)
    cv2.imwrite(str(path), image)


def test_vertical_split_is_detected_and_cropped(tmp_path: Path) -> None:
    source = tmp_path / "TW-9001-12s.png"
    write_split(source, "vertical")
    out = tmp_path / "panels"
    item = COLLAGE.score_one(str(source), out)
    assert item["layout"] == "vertical"
    assert len(item["panel_paths"]) == 2
    assert all(Path(path).exists() for path in item["panel_paths"])


def test_horizontal_split_is_detected_and_cropped(tmp_path: Path) -> None:
    source = tmp_path / "TW-9002-8s.png"
    write_split(source, "horizontal")
    item = COLLAGE.score_one(str(source), tmp_path / "panels")
    assert item["layout"] == "horizontal"
    assert len(item["panel_paths"]) == 2


def test_2x2_split_produces_four_panels(tmp_path: Path) -> None:
    source = tmp_path / "TW-9003-44s.png"
    write_split(source, "2x2")
    item = COLLAGE.score_one(str(source), tmp_path / "panels")
    assert item["layout"] == "2x2"
    assert len(item["panel_paths"]) == 4


def test_uniform_frame_is_not_a_collage(tmp_path: Path) -> None:
    source = tmp_path / "TW-9004-1s.png"
    cv2.imwrite(str(source), np.full((180, 320, 3), 120, dtype=np.uint8))
    item = COLLAGE.score_one(str(source), None)
    assert item["layout"] is None
    assert item["panel_paths"] == []
