#!/usr/bin/env python3
"""Detect multi-panel stills (2x2, left/right, top/bottom) and crop panels.

Reads JSON from stdin: {"paths": [...], "out_dir": "..."} and prints one item
per input image. A split line is a narrow vertical/horizontal discontinuity
that spans most of the frame; the old detector required both axes at once, so
left/right and top/bottom splits were never recognised. When ``out_dir`` is
given, each detected panel is saved as ``<stem>-p<N>.png`` so the image-search
runner can query panels individually. Local only; no network.
"""
import json
import sys
from pathlib import Path

import cv2
import numpy as np

RATIO_MIN = 2.5
LINE_FRACTION_MIN = 0.5
MIN_PANEL = 64


def split_signal(profile: np.ndarray, border: float) -> tuple[int, float, float]:
    """Return (position, ratio, line_fraction) for the strongest centered line."""
    length = len(profile)
    lo, hi = int(length * 0.25), int(length * 0.75)
    if hi <= lo:
        return length // 2, 0.0, 0.0
    position = lo + int(np.argmax(profile[lo:hi]))
    ratio = float(profile[position]) / (float(border) + 1e-6)
    return position, ratio, 0.0


def line_fraction(gradient: np.ndarray, index: int, axis: str, threshold: float) -> float:
    line = gradient[:, index] if axis == "x" else gradient[index, :]
    return float((line > threshold).mean())


def panel_boxes(width: int, height: int, split_x: int | None,
                split_y: int | None) -> list[tuple[int, int, int, int]]:
    if split_x is not None and split_y is not None:
        return [
            (0, 0, split_x, split_y),
            (split_x, 0, width - split_x, split_y),
            (0, split_y, split_x, height - split_y),
            (split_x, split_y, width - split_x, height - split_y),
        ]
    if split_x is not None:
        return [(0, 0, split_x, height), (split_x, 0, width - split_x, height)]
    if split_y is not None:
        return [(0, 0, width, split_y), (0, split_y, width, height - split_y)]
    return []


def score_one(path: str, out_dir: Path | None) -> dict:
    image = cv2.imread(str(path))
    if image is None:
        return {"path": path, "valid": False, "is_collage": False, "reason": "unreadable"}
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    height, width = gray.shape
    gx = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3))
    gy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    col_profile = gx.mean(axis=0)
    row_profile = gy.mean(axis=1)
    border_x = float(np.concatenate([col_profile[:max(1, width // 10)],
                                     col_profile[-max(1, width // 10):]]).mean())
    border_y = float(np.concatenate([row_profile[:max(1, height // 10)],
                                     row_profile[-max(1, height // 10):]]).mean())
    split_x, sx, _ = split_signal(col_profile, border_x)
    split_y, sy, _ = split_signal(row_profile, border_y)
    frac_x = line_fraction(gx, split_x, "x", max(8.0, border_x * 2))
    frac_y = line_fraction(gy, split_y, "y", max(8.0, border_y * 2))
    pos_x = split_x / float(width or 1)
    pos_y = split_y / float(height or 1)
    # Both axes: a grid. One axis only: require a near-centre line that spans
    # almost the whole frame; otherwise a door/bedpost edge in a normal scene
    # is misread as a two-panel split (TW-0018/TW-0102 were false positives).
    both = bool(sx >= RATIO_MIN and frac_x >= LINE_FRACTION_MIN
                and sy >= RATIO_MIN and frac_y >= LINE_FRACTION_MIN)
    vertical = bool(both or (sx >= 4.0 and frac_x >= 0.8 and 0.4 <= pos_x <= 0.6))
    horizontal = bool(both or (sy >= 4.0 and frac_y >= 0.8 and 0.4 <= pos_y <= 0.6))
    boxes = panel_boxes(width, height, split_x if vertical else None,
                        split_y if horizontal else None)
    boxes = [box for box in boxes if box[2] >= MIN_PANEL and box[3] >= MIN_PANEL]
    layout = ("2x2" if vertical and horizontal
              else "vertical" if vertical else "horizontal" if horizontal else None)
    panel_paths = []
    panels = []
    if out_dir is not None and boxes:
        out_dir.mkdir(parents=True, exist_ok=True)
        stem = Path(path).stem
        for index, (x, y, w, h) in enumerate(boxes, 1):
            crop = image[y:y + h, x:x + w]
            target = out_dir / f"{stem}-p{index}.png"
            if cv2.imwrite(str(target), crop):
                panel_paths.append(str(target))
                panels.append({"index": index, "x": int(x), "y": int(y),
                               "width": int(w), "height": int(h), "path": str(target)})
    return {"path": path, "valid": True, "is_collage": bool(layout),
            "layout": layout, "score": round(min(sx, sy), 3),
            "sx": round(sx, 3), "sy": round(sy, 3),
            "cross_score": round(float(sx * sy), 3),
            "frac_x": round(frac_x, 3), "frac_y": round(frac_y, 3),
            "split_x": split_x, "split_y": split_y,
            "width": int(width), "height": int(height),
            "panels": panels, "panel_paths": panel_paths}


def main():
    try:
        payload = json.load(sys.stdin)
        paths = payload.get("paths", [])
        if not isinstance(paths, list):
            raise ValueError("paths must be a list")
        out_dir = Path(payload["out_dir"]) if payload.get("out_dir") else None
        items = [score_one(str(Path(value)), out_dir) for value in paths]
        print(json.dumps({"schema_version": 1, "items": items}, ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({"schema_version": 1, "error": str(error)[:500], "items": []},
                         ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
