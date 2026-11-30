"""Content-neutral local triage for saved image-search thumbnails.

This reports perceptual-hash similarity and relative sharpness only. It never
fetches thumbnails, opens a browser, or confirms a source/performer/scene.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps


def read_image(path: Path) -> tuple[Image.Image, str, int]:
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    with Image.open(path) as opened:
        image = ImageOps.exif_transpose(opened).convert("RGB")
    return image, digest, len(raw)


def phash(image: Image.Image) -> int:
    gray = ImageOps.grayscale(image)
    contained = ImageOps.contain(gray, (32, 32), method=Image.Resampling.LANCZOS)
    canvas = Image.new("L", (32, 32), 0)
    canvas.paste(contained, ((32 - contained.width) // 2, (32 - contained.height) // 2))
    values = np.asarray(canvas, dtype=np.float64)
    coords = np.arange(32, dtype=np.float64)
    frequencies = coords[:, None]
    positions = coords[None, :]
    basis = np.cos(np.pi * (2 * positions + 1) * frequencies / 64)
    basis[0, :] *= math.sqrt(1 / 32)
    basis[1:, :] *= math.sqrt(2 / 32)
    low = (basis @ values @ basis.T)[:8, :8]
    threshold = float(np.median(low.flatten()[1:]))
    result = 0
    for value in low.flatten():
        result = (result << 1) | int(value > threshold)
    return result


def sharpness(image: Image.Image) -> float:
    gray = ImageOps.grayscale(image)
    scaled = ImageOps.contain(gray, (256, 256), method=Image.Resampling.LANCZOS)
    values = np.asarray(scaled, dtype=np.float64)
    if min(values.shape) < 3:
        return 0.0
    center = values[1:-1, 1:-1]
    laplacian = values[:-2, 1:-1] + values[2:, 1:-1] + values[1:-1, :-2] + values[1:-1, 2:] - 4 * center
    return float(np.var(laplacian))


def resolve_path(value: str, base: Path) -> Path:
    path = Path(value)
    return path if path.is_absolute() else (base / path).resolve()


def analyze(item: dict, base: Path) -> dict:
    frame_path = resolve_path(item["frame_path"], base)
    thumb_path = resolve_path(item["thumbnail_path"], base)
    frame, frame_sha, frame_bytes = read_image(frame_path)
    thumb, thumb_sha, thumb_bytes = read_image(thumb_path)
    distance = (phash(frame) ^ phash(thumb)).bit_count()
    similarity = 1 - distance / 64
    frame_sharp = sharpness(frame)
    thumb_sharp = sharpness(thumb)
    ratio = thumb_sharp / frame_sharp if frame_sharp > 0 else None
    if similarity >= 0.95:
        band = "very_high_similarity"
    elif similarity >= 0.85:
        band = "possible_similarity"
    else:
        band = "low_similarity"
    short_edge = min(thumb.size)
    likely_low_detail = short_edge <= 240 and ratio is not None and ratio < 0.35
    return {
        "task_id": item.get("task_id"),
        "engine": item.get("engine"),
        "rank": item.get("rank"),
        "candidate_url": item.get("candidate_url"),
        "frame": {"path": str(frame_path), "sha256": frame_sha, "bytes": frame_bytes,
                  "width": frame.width, "height": frame.height},
        "thumbnail": {"path": str(thumb_path), "sha256": thumb_sha, "bytes": thumb_bytes,
                       "width": thumb.width, "height": thumb.height},
        "comparison": {
            "phash_hamming_distance_64": distance,
            "phash_similarity": round(similarity, 4),
            "similarity_band": band,
            "aspect_ratio_delta": round(abs(frame.width / frame.height - thumb.width / thumb.height), 5),
            "frame_laplacian_variance": round(frame_sharp, 4),
            "thumbnail_laplacian_variance": round(thumb_sharp, 4),
            "thumbnail_to_frame_sharpness_ratio": round(ratio, 4) if ratio is not None else None,
            "likely_low_detail_thumbnail": likely_low_detail,
            "requires_visual_review_before_archive": True,
            "source_confirmed": False,
            "performer_confirmed": False
        }
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Rank saved image-search thumbnails by local pHash similarity and relative sharpness.")
    parser.add_argument("manifest", help="JSON with schema_version=1 and items containing frame_path and thumbnail_path")
    parser.add_argument("--output", help="Write report JSON to this path; defaults to stdout")
    args = parser.parse_args()
    manifest_path = Path(args.manifest).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != 1 or not isinstance(manifest.get("items"), list):
        raise ValueError("Invalid thumbnail triage manifest")
    results = [analyze(item, manifest_path.parent) for item in manifest["items"]]
    results.sort(key=lambda row: (row["comparison"]["phash_similarity"], -row["comparison"]["thumbnail_laplacian_variance"]), reverse=True)
    report = {
        "schema_version": 1,
        "generated_at_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "method": "local pHash (64 bits) and Laplacian-variance sharpness comparison; no network access",
        "items": results,
        "limits": "Scores are triage hints. Resizing, cropping, compression, similar scenes, or repeated frames can change scores. No score establishes a scene, identity, age, or source."
    }
    encoded = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        Path(args.output).write_text(encoded, encoding="utf-8")
    else:
        print(encoded, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
