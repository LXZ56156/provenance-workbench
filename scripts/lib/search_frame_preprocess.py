"""Image preprocessing for Lens and Yandex queries.

Performs:
1. Black border cropping (removes letterboxing / pillarboxing).
2. Saliency / center crop for focusing on main subject.
3. Corner watermark masking / inpainting for search query only.
Does NOT modify or overwrite original archival frames.
"""
from __future__ import annotations

import cv2
import numpy as np
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

def crop_black_borders(img: np.ndarray, tol: int = 15) -> np.ndarray:
    """Crop solid black or dark gray borders from edges."""
    if img is None or img.size == 0:
        return img
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if len(img.shape) == 3 else img
    mask = gray > tol
    coords = np.argwhere(mask)
    if coords.size == 0:
        return img
    y0, x0 = coords.min(axis=0)
    y1, x1 = coords.max(axis=0) + 1
    # Only crop if borders are substantial (at least 2% of dimension)
    h, w = gray.shape
    if (y1 - y0) < 0.98 * h or (x1 - x0) < 0.98 * w:
        return img[y0:y1, x0:x1]
    return img

def mask_corner_watermarks(img: np.ndarray) -> np.ndarray:
    """Mask lower-right and upper-right common watermark spots with neutral blur."""
    if img is None or img.size == 0:
        return img
    out = img.copy()
    h, w = out.shape[:2]
    # Lower-right corner (typical for studio logos and twitter handles)
    lr_y, lr_x = int(h * 0.82), int(w * 0.72)
    lr_region = out[lr_y:h, lr_x:w]
    if lr_region.size > 0:
        blurred = cv2.GaussianBlur(lr_region, (25, 25), 0)
        out[lr_y:h, lr_x:w] = blurred

    # Upper-right corner (typical for twitter account avatars)
    ur_h, ur_x = int(h * 0.18), int(w * 0.82)
    ur_region = out[0:ur_h, ur_x:w]
    if ur_region.size > 0:
        blurred = cv2.GaussianBlur(ur_region, (25, 25), 0)
        out[0:ur_h, ur_x:w] = blurred

    return out

def prepare_clean_search_image(input_frame_path: str | Path,
                               output_clean_path: str | Path | None = None) -> Path:
    """Reads an original frame, crops black borders, suppresses watermark noise,
    and saves as an optimized clean search JPEG.
    """
    in_p = Path(input_frame_path)
    if not in_p.is_absolute():
        in_p = ROOT / in_p
    img = cv2.imread(str(in_p))
    if img is None:
        raise ValueError(f"Cannot read frame image: {in_p}")

    # 1. Remove letterboxing
    cropped = crop_black_borders(img)

    # 2. Neutralize corner watermarks for cleaner visual search
    cleaned = mask_corner_watermarks(cropped)

    # 3. Save clean query frame
    if output_clean_path is None:
        out_p = in_p.parent / f"{in_p.stem}_clean_search.jpg"
    else:
        out_p = Path(output_clean_path)
        if not out_p.is_absolute():
            out_p = ROOT / out_p
    out_p.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(out_p), cleaned, [cv2.IMWRITE_JPEG_QUALITY, 92])
    return out_p
