#!/usr/bin/env python3
"""Export the Mike Adriano scene set with evidence levels.

Single source of truth: scripts/lib/mike_catalog_filter.py.
BangBros is included because its active catalog contains only Mike scenes
(see docs/tools/bangbros-catalog.md), even though the generic filter does not
list it as a dedicated studio. DirtyAuditions was explicitly requested by the
user on 2026-11-16; its public cast fields do not label Mike, so it is included
at the dedicated-site level, not as explicit cast.

Output: data/catalog-explorer/mike-scene-set.json
No cloud writes, no catalog mutations.
"""
from __future__ import annotations

import json
import sqlite3
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "lib"))
from mike_catalog_filter import (  # noqa: E402
    MIKE_DEDICATED_STUDIOS,
    MIKE_EA_DEDICATED_SERIES,
    MIKE_EA_EXCLUDED_SERIES,
    MIKE_EA_SERIES_KEYWORDS,
    is_mike_scene,
)

OUT_DIR = ROOT / "data" / "catalog-explorer"
OUT_FILE = OUT_DIR / "mike-scene-set.json"
CATALOG = ROOT / "data" / "catalog.sqlite"


def contains_mike(text: str | None) -> bool:
    return "mike adriano" in (text or "").lower()


def evilangel_evidence(row: sqlite3.Row) -> list[str]:
    series = (row["series"] or "").lower().strip()
    title = (row["title"] or "").lower().strip()
    movie_title = (row["movie_title"] or "").lower().strip()
    actors = " ".join([row["all_actors_json"] or "", row["models_json"] or ""]).lower()
    description = (row["description"] or "").lower().strip()
    evidence: list[str] = []
    if series and series in MIKE_EA_DEDICATED_SERIES and series not in MIKE_EA_EXCLUDED_SERIES:
        evidence.append("ea_series_whitelist")
    if any("adriano" in text for text in (series, title, movie_title, actors, description)):
        evidence.append("ea_text_adriano")
    if any(keyword in series or keyword in title or keyword in movie_title for keyword in MIKE_EA_SERIES_KEYWORDS):
        evidence.append("ea_series_keyword")
    return evidence


def main() -> int:
    if not CATALOG.exists():
        raise SystemExit(f"catalog not found: {CATALOG}")

    db = sqlite3.connect(CATALOG)
    db.row_factory = sqlite3.Row
    rows = db.execute("""
        SELECT id, studio_id, url, title, date, runtime, runtime_seconds,
               models_json, all_actors_json, description, series, movie_title
        FROM scenes
    """).fetchall()

    scenes: list[dict] = []
    by_studio = Counter()
    by_evidence = Counter()
    explicit_count = 0

    for row in rows:
        studio = (row["studio_id"] or "").lower()
        actors = " ".join([row["all_actors_json"] or "", row["models_json"] or ""])
        evidence: list[str] = []

        if contains_mike(actors):
            evidence.append("explicit_cast")
        if studio in MIKE_DEDICATED_STUDIOS:
            evidence.append("dedicated_studio")
        if studio == "bangbros":
            evidence.append("bangbros_mike_catalog")
        if studio == "evilangel":
            evidence.extend(evilangel_evidence(row))

        # Keep the authoritative boolean in sync with the filter module.
        # BangBros is included explicitly; everything else must pass is_mike_scene.
        is_mike = studio == "bangbros" or is_mike_scene(
            studio, row["series"], row["title"], actors, row["movie_title"], row["description"]
        )
        if not is_mike:
            continue

        evidence = sorted(set(evidence)) or ["filter_match"]
        if "explicit_cast" in evidence:
            level = "explicit"
            confidence = "confirmed"
            explicit_count += 1
        elif "dedicated_studio" in evidence or "bangbros_mike_catalog" in evidence:
            level = "dedicated_site"
            confidence = "site_prior"
        elif "ea_series_whitelist" in evidence:
            level = "series"
            confidence = "series_prior"
        else:
            level = "text"
            confidence = "text_match"

        scenes.append({
            "id": row["id"],
            "studio": studio,
            "title": row["title"],
            "date": row["date"],
            "runtime": row["runtime"],
            "runtime_seconds": row["runtime_seconds"],
            "series": row["series"],
            "movie_title": row["movie_title"],
            "official_url": row["url"],
            "mike_cast": contains_mike(actors),
            "evidence": evidence,
            "evidence_level": level,
            "confidence": confidence,
        })
        by_studio[studio] += 1
        for item in evidence:
            by_evidence[item] += 1

    catalog_stat = CATALOG.stat()
    payload = {
        "schema_version": 1,
        "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": str(CATALOG.relative_to(ROOT)).replace("\\", "/"),
        "source_mtime_ns": catalog_stat.st_mtime_ns,
        "source_bytes": catalog_stat.st_size,
        "filter_module": "scripts/lib/mike_catalog_filter.py",
        "includes_bangbros": True,
        "total_catalog_scenes": len(rows),
        "mike_scenes": len(scenes),
        "explicit_cast_scenes": explicit_count,
        "by_studio": dict(sorted(by_studio.items(), key=lambda item: (-item[1], item[0]))),
        "by_evidence": dict(sorted(by_evidence.items(), key=lambda item: (-item[1], item[0]))),
        "scenes": scenes,
    }
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    OUT_FILE.write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({
        "out": str(OUT_FILE.relative_to(ROOT)).replace("\\", "/"),
        "total_catalog_scenes": len(rows),
        "mike_scenes": len(scenes),
        "explicit_cast_scenes": explicit_count,
        "by_studio": payload["by_studio"],
        "by_evidence": payload["by_evidence"],
    }, ensure_ascii=False, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
