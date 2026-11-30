#!/usr/bin/env python3
"""Build the DirtyAuditions catalog JSON from the public sitemap audit.

The audit already contains the public scene title, description, models and
static image URLs. Three scenes republished from TrueAnal/AnalOnly are skipped
so the explorer keeps one primary source per scene.
"""
from __future__ import annotations

import argparse
import html
import json
import re
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AUDIT = ROOT / "data/catalog-explorer/source-audit/dirtyauditions.json"
CATALOG = ROOT / "data/catalog.sqlite"
OUT = ROOT / "research/catalogs/dirtyauditions.json"
IMAGE_RE = re.compile(r"\.(?:jpg|jpeg|webp|png)(?:\?|$)", re.I)


def clean_actor(value: str) -> str:
    return re.sub(r"\s+", " ", str(value or "").replace(",", " ")).strip()


def clean_images(values) -> list[str]:
    result = []
    seen = set()
    for value in values or []:
        if not isinstance(value, str) or not IMAGE_RE.search(value):
            continue
        lower = value.lower()
        if any(token in lower for token in ("/assets/", "favicon", "instagram", "logo", "model_thumb")):
            continue
        if value not in seen:
            seen.add(value)
            result.append(value)
    return result


def runtime_text(seconds) -> str | None:
    try:
        total = int(seconds)
    except (TypeError, ValueError):
        return None
    if total <= 0:
        return None
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()

    payload = json.loads(AUDIT.read_text(encoding="utf-8"))
    db = sqlite3.connect(f"file:{CATALOG.as_posix()}?mode=ro", uri=True)
    existing_slugs = {row[0] for row in db.execute("SELECT slug FROM scenes WHERE slug IS NOT NULL")}
    db.close()

    scenes = []
    skipped = []
    for row in payload.get("rows", []):
        slug = row.get("slug")
        if slug and slug in existing_slugs:
            skipped.append({"title": row.get("title"), "slug": slug, "reason": "duplicate_slug_in_catalog"})
            continue
        actors = []
        for actor in row.get("actors") or []:
            name = clean_actor(actor)
            if name and name not in actors:
                actors.append(name)
        images = clean_images(row.get("images"))
        scenes.append({
            "url": row.get("url"),
            "slug": slug,
            "title": row.get("title"),
            "models": actors,
            "date": row.get("date"),
            "runtime": runtime_text(row.get("duration_seconds")),
            "description": html.unescape(row.get("description") or "") or None,
            "preview_images": images,
            "catalog_page": None,
        })

    catalog = {
        "site": "dirtyauditions",
        "source_url": "https://dirtyauditions.com/scenes",
        "sitemap": payload.get("sitemap"),
        "scene_count": len(scenes),
        "scenes": scenes,
        "crawled_at_utc": payload.get("generated_at_utc"),
        "fetched_via": "public sitemap audit",
        "quality": {
            "audit_scenes": payload.get("scenes"),
            "audit_mike_scenes": payload.get("mike_scenes"),
            "audit_with_description": payload.get("with_description"),
            "audit_with_4plus_images": payload.get("with_4plus_images"),
            "duplicates_skipped": len(skipped),
            "duplicates": skipped,
        },
    }
    if args.write:
        OUT.parent.mkdir(parents=True, exist_ok=True)
        OUT.write_text(json.dumps(catalog, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(json.dumps({
        "out": OUT.relative_to(ROOT).as_posix(),
        "written": args.write,
        "audit_scenes": payload.get("scenes"),
        "import_scenes": len(scenes),
        "duplicates_skipped": len(skipped),
        "duplicates": skipped,
        "scenes_with_4plus_images": sum(1 for scene in scenes if len(scene["preview_images"]) >= 4),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
