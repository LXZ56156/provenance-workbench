#!/usr/bin/env python3
"""Local multi-frame / multi-gallery Mike candidate matching.

This is an evidence generator, not an archive decision. It compares every
candidate gallery image against every task frame, records per-frame consistency,
and labels a candidate strong only when the official cast is confirmed and the
local match is consistent. Site-prior candidates are always review-only.

Usage:
  python scripts/mike-strong-match.py --input runs/.../input.json --out runs/.../results.json
"""
import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_features import (DCT, dino_embedding, dino_embedding_image, global_features,
                                 global_similarity, outfit_color_signature, outfit_similarity,
                                 sift_features, sift_match)  # noqa: E402

GATE = {
    "min_sift_inliers": 20,
    "min_sift_good": 40,
    "min_edge_best": 0.74,
    "min_edge_mean": 0.72,
    "min_frames_hit": 2,
    "min_sprite_score": 0.78,
    "min_sprite_frames": 2,
    "min_verified_frames": 2,
    "min_global_phash": 0.65,
    "min_global_color": 0.45,
    # Sprite cells are 100x56 thumbnails: a true same-frame pair scores ~0.59,
    # while unrelated scenes score ~0.20. This is a scene-level guard, not an
    # exact-frame score.
    "min_dino": 0.52,
}
SPRITE_CACHE = {}
SPRITE_SIFT_CACHE = {}
SPRITE_DINO_CACHE = {}
DINO_MODEL = ROOT / "models/dinov2-base/model.onnx"
SIFT = cv2.SIFT_create(nfeatures=2000, contrastThreshold=0.02, edgeThreshold=10)


def sift_array(image):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    keypoints, descriptor = SIFT.detectAndCompute(gray, None)
    if descriptor is None:
        return None
    return {"desc": descriptor, "points": np.float32([keypoint.pt for keypoint in keypoints])}


def sprite_sift_cells(path, cell_width=100, cell_height=56):
    key = str(path)
    if key in SPRITE_SIFT_CACHE:
        return SPRITE_SIFT_CACHE[key]
    image = cv2.imread(key)
    if image is None:
        SPRITE_SIFT_CACHE[key] = []
        return []
    height, width = image.shape[:2]
    columns, rows_count = width // cell_width, height // cell_height
    cells = []
    for row in range(rows_count):
        for column in range(columns):
            crop = image[row * cell_height:(row + 1) * cell_height,
                         column * cell_width:(column + 1) * cell_width]
            upscaled = cv2.resize(crop, (400, 224), interpolation=cv2.INTER_CUBIC)
            cells.append(sift_array(upscaled))
    SPRITE_SIFT_CACHE[key] = cells
    return cells


def sprite_cells(path, cell_width=100, cell_height=56):
    key = str(path)
    if key in SPRITE_CACHE:
        return SPRITE_CACHE[key]
    image = cv2.imread(key)
    if image is None:
        SPRITE_CACHE[key] = []
        return []
    height, width = image.shape[:2]
    columns, rows_count = width // cell_width, height // cell_height
    if columns < 2 or rows_count < 2:
        SPRITE_CACHE[key] = []
        return []
    cells = []
    for row in range(rows_count):
        for column in range(columns):
            crop = image[row * cell_height:(row + 1) * cell_height,
                         column * cell_width:(column + 1) * cell_width]
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            small = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float64)
            low = (DCT @ small @ DCT.T)[:8, :8]
            phash = (low > np.median(low[1:])).astype(np.uint8).flatten()
            dhash_image = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA).astype(np.int16)
            dhash = (dhash_image[:, 1:] > dhash_image[:, :-1]).astype(np.uint8).flatten()
            rgb = cv2.cvtColor(cv2.resize(crop, (64, 64), interpolation=cv2.INTER_AREA),
                               cv2.COLOR_BGR2RGB).astype(np.float64) / 255.0
            color = []
            for rows in np.array_split(rgb, 4, axis=0):
                for cell in np.array_split(rows, 4, axis=1):
                    color.extend(cell.reshape(-1, 3).mean(axis=0))
            color = np.asarray(color, dtype=np.float64)
            color -= color.mean()
            norm = np.linalg.norm(color)
            color = (color / norm if norm else color).astype(np.float32)
            edge_image = cv2.resize(gray, (128, 128), interpolation=cv2.INTER_AREA).astype(np.float64) / 255.0
            gx = np.zeros_like(edge_image)
            gy = np.zeros_like(edge_image)
            gx[:, 1:-1] = edge_image[:, 2:] - edge_image[:, :-2]
            gy[1:-1, :] = edge_image[2:, :] - edge_image[:-2, :]
            magnitude = np.hypot(gx, gy)
            angle = np.minimum(((np.arctan2(gy, gx) + np.pi) / (2 * np.pi) * 8).astype(int), 7)
            edge = []
            for row_indices in np.array_split(np.arange(128), 4):
                for column_indices in np.array_split(np.arange(128), 4):
                    hist = np.bincount(angle[np.ix_(row_indices, column_indices)].ravel(),
                                       weights=magnitude[np.ix_(row_indices, column_indices)].ravel(), minlength=8)
                    edge.extend(hist)
            edge = np.asarray(edge, dtype=np.float64)
            norm = np.linalg.norm(edge)
            edge = (edge / norm if norm else edge).astype(np.float32)
            cells.append({"phash": phash, "dhash": dhash, "color": color, "edge": edge})
    SPRITE_CACHE[key] = cells
    return cells


def sprite_dino(sprite_image, sprite_path, index, cell_width=100, cell_height=56):
    key = (str(sprite_path), index)
    if key in SPRITE_DINO_CACHE:
        return SPRITE_DINO_CACHE[key]
    if sprite_image is None or not DINO_MODEL.exists():
        SPRITE_DINO_CACHE[key] = None
        return None
    columns = sprite_image.shape[1] // cell_width
    row, column = divmod(index, columns)
    crop = sprite_image[row * cell_height:(row + 1) * cell_height,
                        column * cell_width:(column + 1) * cell_width]
    upscaled = cv2.resize(crop, (400, 224), interpolation=cv2.INTER_CUBIC)
    vector = dino_embedding_image(upscaled, str(DINO_MODEL))
    SPRITE_DINO_CACHE[key] = vector
    return vector


def sprite_signal(frames, sprite_path):
    cells = sprite_cells(sprite_path)
    if not cells:
        return None
    cell_sifts = sprite_sift_cells(sprite_path)
    sprite_image = cv2.imread(str(sprite_path))
    best_by_frame = []
    frame_inliers = []
    frame_good = []
    cells_hit = set()
    cell_best = {}
    verified_cells = []
    invalid_geometry_pairs = 0
    valid_geometry_pairs = 0
    for frame in frames:
        frame_global = global_features(frame)
        scored = []
        for index, cell in enumerate(cells):
            phash = 1 - np.count_nonzero(frame_global["phash"] != cell["phash"]) / 64
            dhash = 1 - np.count_nonzero(frame_global["dhash"] != cell["dhash"]) / 64
            color = max(0.0, float(np.dot(frame_global["color"], cell["color"])))
            edge = max(0.0, float(np.dot(frame_global["edge"], cell["edge"])))
            score = 0.35 * phash + 0.35 * dhash + 0.15 * color + 0.15 * edge
            scored.append((score, index))
        scored.sort(reverse=True)
        frame_sift = sift_features(frame)
        frame_dino = dino_embedding(frame, str(DINO_MODEL)) if DINO_MODEL.exists() else None
        best_inliers, best_good = 0, 0
        frame_verified = None
        for _, index in scored[:10]:
            cell_sift = cell_sifts[index] if index < len(cell_sifts) else None
            match = sift_match(frame_sift, cell_sift)
            if not match["valid"]:
                if match["inliers"] >= 15:
                    invalid_geometry_pairs += 1
                continue
            valid_geometry_pairs += 1
            cell = cells[index]
            phash = 1 - np.count_nonzero(frame_global["phash"] != cell["phash"]) / 64
            color = max(0.0, float(np.dot(frame_global["color"], cell["color"])))
            cell_dino = None
            if frame_dino is not None and match["inliers"] >= 15:
                cell_dino = sprite_dino(sprite_image, sprite_path, index)
            dino = float(np.dot(frame_dino, cell_dino)) if frame_dino is not None and cell_dino is not None else None
            if match["inliers"] > best_inliers:
                best_inliers, best_good = match["inliers"], match["good"]
            row = {"index": index, "inliers": match["inliers"], "good": match["good"],
                   "phash": float(phash), "color": color, "dino": dino}
            if match["inliers"] >= 15:
                cells_hit.add(index)
            previous = cell_best.get(index)
            if previous is None or match["inliers"] > previous["inliers"]:
                cell_best[index] = row
            verified = bool(match["inliers"] >= GATE["min_sift_inliers"]
                            and match["good"] >= GATE["min_sift_good"]
                            and phash >= GATE["min_global_phash"]
                            and color >= GATE["min_global_color"]
                            and dino is not None and dino >= GATE["min_dino"])
            if verified and (frame_verified is None or match["inliers"] > frame_verified["inliers"]):
                frame_verified = row
        if frame_verified:
            verified_cells.append({**frame_verified, "frame": str(frame)})
        best_by_frame.append(scored[0][0])
        frame_inliers.append(best_inliers)
        frame_good.append(best_good)
    hits = sum(1 for score in best_by_frame if score >= GATE["min_sprite_score"])
    return {"best": max(best_by_frame) if best_by_frame else 0.0,
            "mean": sum(best_by_frame) / len(best_by_frame) if best_by_frame else 0.0,
            "hits": hits, "frames": best_by_frame,
            "sift_inliers": max(frame_inliers) if frame_inliers else 0,
            "sift_good": max(frame_good) if frame_good else 0,
            "sift_frames_hit_15": sum(1 for value in frame_inliers if value >= 15),
            "sift_frames_hit_20": sum(1 for value in frame_inliers if value >= 20),
            "sift_cells_hit": len(cells_hit),
            "verified_frames": len(verified_cells),
            "verified_best_inliers": max((row["inliers"] for row in verified_cells), default=0),
            "verified_best_dino": max((row["dino"] for row in verified_cells
                                       if row.get("dino") is not None), default=0.0),
            "dino_available": DINO_MODEL.exists(),
            "verified_cells": verified_cells,
            "valid_geometry_pairs": valid_geometry_pairs,
            "invalid_geometry_pairs": invalid_geometry_pairs,
            "matched_cells": sorted(cell_best.values(), key=lambda row: row["inliers"], reverse=True)[:10]}


def match_candidate(frames, images):
    frame_globals = [global_features(frame) for frame in frames]
    frame_sifts = [sift_features(frame) for frame in frames]
    dino_available = DINO_MODEL.exists()
    frame_dinos = [dino_embedding(frame, str(DINO_MODEL)) if dino_available else None
                   for frame in frames]
    frame_outfits = [outfit_color_signature(frame) for frame in frames]
    best = None
    best_dino = None
    best_outfit = None
    frames_hit = [0] * len(frames)
    frame_outfit_best = [0.0] * len(frames)
    images_hit = 0
    for image in images:
        image_global = global_features(image)
        image_sift = sift_features(image)
        image_dino = dino_embedding(image, str(DINO_MODEL)) if dino_available else None
        image_outfit = outfit_color_signature(image)
        rows = []
        for index, frame in enumerate(frames):
            similarity = global_similarity(frame_globals[index], image_global)
            match = sift_match(frame_sifts[index], image_sift)
            dino = (float(np.dot(frame_dinos[index], image_dino))
                    if frame_dinos[index] is not None and image_dino is not None else None)
            outfit = outfit_similarity(frame_outfits[index], image_outfit)
            if outfit is not None:
                frame_outfit_best[index] = max(frame_outfit_best[index], outfit)
            rows.append({**similarity, **match, "dino": dino, "outfit": outfit})
            if dino is not None and (best_dino is None or dino > best_dino["dino"]):
                best_dino = {"dino": dino, "frame": str(frames[index]), "image": str(image),
                             "inliers": match["inliers"], "good": match["good"],
                             "valid": match["valid"]}
            if outfit is not None and (best_outfit is None or outfit > best_outfit["outfit"]):
                best_outfit = {"outfit": outfit, "frame": str(frames[index]),
                               "image": str(image), "inliers": match["inliers"],
                               "good": match["good"], "valid": match["valid"]}
            if match["valid"] and match["inliers"] >= 15:
                frames_hit[index] = max(frames_hit[index], match["inliers"])
        top = max(rows, key=lambda row: ((4 * row["inliers"] + row["good"]) if row["valid"] else 0))
        score = (4 * top["inliers"] + top["good"]) if top["valid"] else 0
        if any(row["valid"] and row["inliers"] >= 15 for row in rows):
            images_hit += 1
        if best is None or score > best["score"]:
            best = {
                "score": score,
                "inliers": top["inliers"],
                "good": top["good"],
                "valid": top["valid"],
                "det": top["det"],
                "edge_best": max(row["edge"] for row in rows),
                "edge_mean": sum(row["edge"] for row in rows) / len(rows),
                "phash": max(row["phash"] for row in rows),
                "color": max(row["color"] for row in rows),
                "dino": top["dino"],
                "image": str(image),
            }
    if best is None:
        return None
    frames_at_15 = sum(1 for value in frames_hit if value >= 15)
    frames_at_20 = sum(1 for value in frames_hit if value >= 20)
    dino_value = best_dino["dino"] if best_dino else None
    outfit_value = best_outfit["outfit"] if best_outfit else None
    geometry_evidence = images_hit >= 1 or frames_at_15 >= 1
    dimensions = {
        "exact_local": bool(best["valid"] and best["inliers"] >= GATE["min_sift_inliers"]
                            and best["good"] >= GATE["min_sift_good"]),
        "edge_layout": best["edge_best"] >= GATE["min_edge_best"] and best["edge_mean"] >= GATE["min_edge_mean"],
        "frame_consistency": frames_at_15 >= GATE["min_frames_hit"],
        "multi_image": images_hit >= 2,
        # DINO is a scene/outfit check on gallery previews, not an exact-frame
        # gate. It catches same-room/same-actress matches whose SIFT inliers
        # come from background or skin rather than the target scene.
        "semantic_match": bool(dino_value is not None and dino_value >= GATE["min_dino"]),
    }
    return {
        "best": best,
        "dino_best": dino_value,
        "dino_pair": best_dino,
        # Clothing colour around the skin is the signal SIFT lacks: close-up
        # skin/pose can produce 70+ inliers for a different scene, while the
        # bikini/fishnet/glove colour still differs.
        "outfit_best": outfit_value,
        "outfit_pair": best_outfit,
        # A single lucky frame/preview pair can inflate outfit_best. Count how
        # many target frames agree with the same candidate outfit.
        "outfit_frames_hit_50": sum(1 for value in frame_outfit_best if value >= 0.50),
        "outfit_frames_hit_60": sum(1 for value in frame_outfit_best if value >= 0.60),
        "frame_outfit_best": [round(value, 4) for value in frame_outfit_best],
        # Low semantic similarity despite geometric hits is a strong sign that
        # the inliers came from the set or the performer, not this scene.
        "visual_mismatch": bool(geometry_evidence
                                and ((dino_value is not None and dino_value < 0.45)
                                     or (outfit_value is not None and outfit_value < 0.30))),
        "frames_hit_15": frames_at_15,
        "frames_hit_20": frames_at_20,
        "images_hit": images_hit,
        "dimensions": dimensions,
        "frame_inliers": frames_hit,
    }


def save_sprite_cells(sprite_path, matched_cells, output_dir, task_id, scene_id, limit=6):
    image = cv2.imread(str(sprite_path))
    if image is None or not matched_cells:
        return []
    height, width = image.shape[:2]
    cell_width, cell_height = 100, 56
    columns, rows_count = width // cell_width, height // cell_height
    safe_scene = str(scene_id).replace(":", "_").replace("/", "_")
    folder = output_dir / str(task_id) / safe_scene
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for row in matched_cells[:limit]:
        index = row["index"]
        grid_row, grid_column = divmod(index, columns)
        if grid_row >= rows_count:
            continue
        crop = image[grid_row * cell_height:(grid_row + 1) * cell_height,
                     grid_column * cell_width:(grid_column + 1) * cell_width]
        upscaled = cv2.resize(crop, (400, 224), interpolation=cv2.INTER_CUBIC)
        file = folder / f"cell-{index:03d}-in{row['inliers']}-good{row['good']}.jpg"
        cv2.imwrite(str(file), upscaled)
        paths.append(str(file.relative_to(ROOT)).replace("\\", "/"))
    return paths


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--evidence-dir", default=str(ROOT / "runs/mike-strong-match-20261025/evidence"))
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()
    evidence_dir = Path(args.evidence_dir)
    if not evidence_dir.is_absolute():
        evidence_dir = ROOT / evidence_dir
    payload = json.loads(Path(args.input).read_text(encoding="utf-8"))
    items = payload.get("items", [])
    if args.limit > 0:
        items = items[:args.limit]
    output = {"schema_version": 1, "source": args.input, "experimental": True, "gate": GATE,
              "note": "Local evidence only; no cloud archive. site_prior is never strong.", "tasks": []}
    for task in items:
        frames = [ROOT / ref if not Path(ref).is_absolute() else Path(ref) for ref in task.get("frames", [])]
        frames = [Path(frame) for frame in frames if Path(frame).exists()]
        candidates = []
        for candidate in task.get("candidates", []):
            images = [ROOT / ref if not Path(ref).is_absolute() else Path(ref) for ref in candidate.get("previews", [])]
            images = [Path(image) for image in images if Path(image).exists()]
            if not frames or not images:
                candidates.append({**candidate, "error": "missing_frames_or_previews", "strong_eligible": False})
                continue
            signal = match_candidate(frames, images)
            sprite = None
            if candidate.get("sprite_path"):
                sprite_path = ROOT / candidate["sprite_path"] if not Path(candidate["sprite_path"]).is_absolute() else Path(candidate["sprite_path"])
                if sprite_path.exists():
                    sprite = sprite_signal(frames, sprite_path)
                    sprite["evidence_paths"] = save_sprite_cells(sprite_path, sprite.get("matched_cells", []),
                        evidence_dir, task.get("task_id"), candidate.get("scene_id"))
            cast_confirmed = candidate.get("cast_kind") in ("actor_field", "model_field")
            local_strong = bool(signal["dimensions"]["exact_local"]
                                and signal["dimensions"]["edge_layout"]
                                and signal["dimensions"]["frame_consistency"])
            sprite_strong = bool(sprite and sprite["hits"] >= GATE["min_sprite_frames"]
                                 and sprite["best"] >= 0.80)
            sprite_local = bool(sprite
                                and sprite["verified_frames"] >= GATE["min_verified_frames"]
                                and sprite["verified_best_inliers"] >= GATE["min_sift_inliers"])
            strong = bool(cast_confirmed and (local_strong or sprite_local))
            candidates.append({
                **candidate,
                "signals": signal,
                "sprite": sprite,
                "dino_best": signal["dino_best"],
                "outfit_best": signal["outfit_best"],
                "outfit_frames_hit_50": signal["outfit_frames_hit_50"],
                "outfit_frames_hit_60": signal["outfit_frames_hit_60"],
                "visual_mismatch": signal["visual_mismatch"],
                "dimensions": {**signal["dimensions"], "scene_fingerprint": sprite_strong,
                               "sprite_verified": sprite_local,
                               "sprite_geometry_valid": bool(sprite and sprite["valid_geometry_pairs"] > 0)},
                "cast_confirmed": cast_confirmed,
                "strong_eligible": strong,
                "review_only": not cast_confirmed,
                "review_match": bool(signal["dimensions"]["exact_local"]
                                     and signal["dimensions"]["frame_consistency"]
                                     and signal["dimensions"]["multi_image"]),
                # A one-frame segment cannot satisfy frame_consistency, but an
                # exact local match across multiple previews is still reviewable.
                "segment_review": bool(signal["dimensions"]["exact_local"]
                                       and signal["dimensions"]["multi_image"]),
                # Single-frame clips still provide a valid exact local match;
                # mark it reviewable without pretending it is multi-frame strong.
                "single_frame_review": bool(signal["dimensions"]["exact_local"]
                                            and signal["dimensions"]["edge_layout"]),
                "reason": "strong_sprite_verified_and_confirmed_cast" if strong and sprite_local
                          else "strong_local_and_confirmed_cast" if strong
                          else ("site_prior_review_only" if not cast_confirmed
                                else "no_verified_sprite_match" if sprite is not None
                                else "local_evidence_insufficient"),
            })
        candidates.sort(key=lambda row: (row.get("strong_eligible", False),
                                         row.get("review_match", False),
                                         row.get("segment_review", False),
                                         row.get("single_frame_review", False),
                                         bool((row.get("signals") or {}).get("dimensions", {}).get("exact_local")),
                                         (row.get("sprite") or {}).get("verified_frames", 0),
                                         bool(row.get("sprite")),
                                         row.get("dino_best") or 0,
                                         (row.get("signals") or {}).get("best", {}).get("score", 0)),
                                    reverse=True)
        frame_refs = []
        for frame in frames:
            try:
                frame_refs.append(str(frame.relative_to(ROOT)).replace("\\", "/"))
            except ValueError:
                frame_refs.append(str(frame))
        output["tasks"].append({
            "task_id": task.get("task_id"),
            "frames": frame_refs,
            "frame_count": len(frames),
            "mike_hint": task.get("mike_hint", False),
            "actor_hints": task.get("actor_hints", []),
            "candidates": candidates,
            "best": candidates[0] if candidates else None,
            "strong_local": bool(candidates and candidates[0].get("strong_eligible")),
        })
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(output, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({"output": args.out, "tasks": len(output["tasks"]),
                      "strong_local": sum(1 for task in output["tasks"] if task["strong_local"]),
                      "cloud_writes": 0}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
