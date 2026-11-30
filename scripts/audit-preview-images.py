#!/usr/bin/env python3
"""Audit local public preview images for blank/black frames.

Read-only against the catalog. Pillow is only used to inspect pixels; no network
and no image modification. Results feed the explorer index so a blank official
gallery placeholder is never used as a card cover or counted as a preview.
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

try:
    from PIL import Image, ImageStat
except ImportError:
    Image = None
    ImageStat = None

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CATALOG = ROOT / "data/catalog.sqlite"
DEFAULT_OUT = ROOT / "data/catalog-explorer/black-previews.json"
DEFAULT_CACHE = ROOT / "data/catalog-explorer/preview-image-audit-cache.json"


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path, fallback):
    if not path.exists():
        return fallback
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback


def image_stats(path: Path) -> dict:
    with Image.open(path) as image:
        # JPEG draft decoding keeps the audit fast; thumbnail preserves enough
        # information to distinguish a blank frame from a dark scene.
        try:
            image.draft("L", (64, 64))
        except Exception:
            pass
        gray = image.convert("L")
        gray.thumbnail((64, 64))
        stats = ImageStat.Stat(gray)
        low, high = stats.extrema[0]
        return {
            "mean": round(float(stats.mean[0]), 3),
            "std": round(float(stats.stddev[0]), 3),
            "min": int(low),
            "max": int(high),
        }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--catalog", default=str(DEFAULT_CATALOG))
    parser.add_argument("--out", default=str(DEFAULT_OUT))
    parser.add_argument("--cache", default=str(DEFAULT_CACHE))
    parser.add_argument("--studio", default="", help="audit one studio only (diagnostic)")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--mean-max", type=float, default=8.0,
                        help="flag images whose mean grayscale is at or below this")
    parser.add_argument("--std-max", type=float, default=4.0,
                        help="flag images whose grayscale stddev is at or below this")
    parser.add_argument("--incremental", action="store_true",
                        help="reuse cached stats for unchanged image files")
    parser.add_argument("--dry-run", action="store_true",
                        help="print the audit result without writing files")
    args = parser.parse_args()
    if args.studio and not args.dry_run:
        parser.error("--studio is diagnostic only; add --dry-run so the global blacklist is not overwritten")

    if Image is None:
        print(json.dumps({"skipped": True, "reason": "Pillow is not installed; run with .venv-vision Python"}))
        return 0

    catalog = Path(args.catalog).resolve()
    out_path = Path(args.out).resolve()
    cache_path = Path(args.cache).resolve()
    preview_root = (ROOT / "data/previews").resolve()
    connection = sqlite3.connect(f"file:{catalog.as_posix()}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    clauses = ["p.status = 'ok'", "p.path IS NOT NULL", "p.path != ''"]
    params: list[str] = []
    if args.studio:
        clauses.append("s.studio_id = ?")
        params.append(args.studio)
    rows = connection.execute(
        f"""SELECT p.path, p.sha256, p.width, p.height, p.scene_id,
                   s.studio_id, s.title
            FROM previews p JOIN scenes s ON s.id = p.scene_id
            WHERE {' AND '.join(clauses)}
            ORDER BY s.studio_id, p.scene_id, p.path""",
        params,
    ).fetchall()
    connection.close()
    if args.limit > 0:
        rows = rows[: args.limit]

    cached = load_json(cache_path, {}).get("files", {}) if args.incremental else {}
    files = dict(cached)
    black_entries = []
    scanned = 0
    reused = 0
    missing = 0
    unreadable = 0
    by_studio: dict[str, dict[str, int]] = {}
    for row in rows:
        relative = str(row["path"]).replace("\\", "/")
        absolute = (ROOT / relative).resolve()
        try:
            absolute.relative_to(preview_root)
        except ValueError:
            unreadable += 1
            continue
        studio = str(row["studio_id"])
        bucket = by_studio.setdefault(studio, {"scanned": 0, "black": 0, "missing": 0, "unreadable": 0})
        if not absolute.is_file():
            missing += 1
            bucket["missing"] += 1
            continue
        stat = os.stat(absolute)
        cache_key = relative
        entry = files.get(cache_key)
        if args.incremental and entry and entry.get("size") == stat.st_size and entry.get("mtime_ns") == stat.st_mtime_ns:
            stats = {key: entry[key] for key in ("mean", "std", "min", "max")}
            reused += 1
        else:
            try:
                stats = image_stats(absolute)
            except Exception:
                unreadable += 1
                bucket["unreadable"] += 1
                files.pop(cache_key, None)
                continue
            files[cache_key] = {"size": stat.st_size, "mtime_ns": stat.st_mtime_ns, **stats}
            scanned += 1
        bucket["scanned"] += 1
        black = stats["mean"] <= args.mean_max and stats["std"] <= args.std_max
        if black:
            bucket["black"] += 1
            black_entries.append({
                "path": relative,
                "sha256": row["sha256"],
                "scene_id": row["scene_id"],
                "studio": studio,
                "title": row["title"],
                "width": row["width"],
                "height": row["height"],
                **stats,
            })

    black_entries.sort(key=lambda item: (item["studio"], item["scene_id"], item["path"]))
    result = {
        "schema_version": 1,
        "generated_at_utc": now_utc(),
        "catalog": catalog.relative_to(ROOT).as_posix(),
        "thresholds": {"mean_max": args.mean_max, "std_max": args.std_max},
        "rows": len(rows),
        "scanned": scanned,
        "reused": reused,
        "missing": missing,
        "unreadable": unreadable,
        "black": len(black_entries),
        "by_studio": by_studio,
        "black_paths": [item["path"] for item in black_entries],
        "samples": black_entries[:30],
    }
    if not args.dry_run:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        cache_path.write_text(json.dumps({
            "schema_version": 1,
            "generated_at_utc": result["generated_at_utc"],
            "files": files,
        }, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "samples"}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
