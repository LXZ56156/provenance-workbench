from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.visual_match_features import candidate_features, frame_quality  # noqa: E402


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


auto = load_script("visual_match_auto", "scripts/visual-match-auto.py")
galleries = load_script("expand_mj_galleries", "scripts/expand-mj-galleries.py")
evilangel = load_script("expand_evilangel_scrubbers", "scripts/expand-evilangel-scrubbers.py")
attractor = load_script("auto_attractor_suppress", "scripts/auto-attractor-suppress.py")


def write_image(path: Path, image: np.ndarray) -> str:
    cv2.imwrite(str(path), image)
    return str(path.resolve())


def test_frame_quality_prefers_textured_image(tmp_path: Path) -> None:
    black = tmp_path / "black.png"
    cv2.imwrite(str(black), np.zeros((120, 160, 3), dtype=np.uint8))
    texture = tmp_path / "texture.png"
    rng = np.random.default_rng(7)
    cv2.imwrite(str(texture), rng.integers(0, 256, (120, 160, 3), dtype=np.uint8))
    assert frame_quality(texture) > frame_quality(black)


def test_candidate_features_shape_and_counts(tmp_path: Path) -> None:
    rng = np.random.default_rng(11)
    frames = [
        write_image(tmp_path / f"frame-{index}.png", rng.integers(0, 256, (96, 128, 3), dtype=np.uint8))
        for index in range(2)
    ]
    previews = [
        write_image(tmp_path / f"preview-{index}.png", rng.integers(0, 256, (96, 128, 3), dtype=np.uint8))
        for index in range(3)
    ]
    features = candidate_features(frames, previews)
    assert features["pairs"] == 6
    assert 0.0 <= features["max_outfit"] <= 1.0
    assert np.isfinite(features["max_outfit_hsv"]) and features["max_outfit_hsv"] > 0
    assert 0 <= features["outfit_frames_60"] <= 2
    assert 0 <= features["outfit_previews_60"] <= 3
    assert 0 <= features["outfit_hsv_frames_50"] <= 2
    assert 0 <= features["outfit_hsv_previews_60"] <= 3


def test_fixed_score_is_monotonic_in_outfit() -> None:
    low = {"max_outfit": 0.2, "max_outfit_hsv": 1.0, "outfit_hsv_previews_60": 1}
    high = {"max_outfit": 0.8, "max_outfit_hsv": 1.0, "outfit_hsv_previews_60": 1}
    assert auto.fixed_score(high) > auto.fixed_score(low)


def test_pervcity_gallery_prefers_three_x() -> None:
    urls = []
    for index in range(1, 10):
        for scale in (1, 2, 3):
            urls.append(
                f"https://cdn.example/contentthumbs/09/{index:02d}/309{index:02d}-{scale}x.jpg"
            )
    html = "".join(f'<img src="{url}">' for url in urls)
    gallery = galleries.parse_pervcity_gallery(html)
    assert len(gallery) == 9
    assert all("-3x.jpg" in item["url"] for item in gallery)


def test_scrubber_cells_selects_distinct_cells() -> None:
    grid = np.zeros((560, 1000, 3), dtype=np.uint8)
    rng = np.random.default_rng(23)
    for index in range(100):
        row, col = divmod(index, 10)
        cell = rng.integers(40, 220, (56, 100, 3), dtype=np.uint8)
        cell[:, :, 0] = (cell[:, :, 0].astype(int) + index * 2) % 256
        grid[row * 56:(row + 1) * 56, col * 100:(col + 1) * 100] = cell
    cells = evilangel.scrubber_cells(
        grid,
        "https://cdn.example/videopreviews/1/1_grid_100x56-100-10.jpg",
        9,
    )
    assert 1 <= len(cells) <= 9
    assert all(cell.shape == (56, 100, 3) for cell in cells)


def test_attractor_selects_non_attractor_with_margin() -> None:
    rows = [
        {"scene_id": "evilangel:attractor", "score": 3.0, "pool_complete": True},
        {"scene_id": "trueanal:unique", "score": 2.4, "pool_complete": True},
        {"scene_id": "trueanal:other", "score": 2.0, "pool_complete": True},
    ]
    best, margin = attractor.select_best(rows, 1.2, 0.02, {"evilangel:attractor"})
    assert best["scene_id"] == "trueanal:unique"
    assert margin == pytest.approx(0.4, abs=0.001)


def test_attractor_returns_none_when_only_attractor_remains() -> None:
    rows = [{"scene_id": "evilangel:attractor", "score": 3.0, "pool_complete": True}]
    best, _ = attractor.select_best(rows, 1.2, 0.02, {"evilangel:attractor"})
    assert best is None
