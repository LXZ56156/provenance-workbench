#!/usr/bin/env python3
"""Backfill cast names for Mike scenes whose catalog cast fields are empty.

Reads the public official scene page (or EvilAngel's public Algolia record),
extracts the main cast, and writes data/catalog-explorer/cast-overrides.json.
The catalog is not mutated; the explorer builder merges the overrides.
"""
from __future__ import annotations

import argparse
import json
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[1]
EXPLORER = ROOT / "data" / "catalog-explorer" / "explorer.sqlite"
OUT = ROOT / "data" / "catalog-explorer" / "cast-overrides.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"
GENERIC = {"pornstars", "models", "model", "see all", "more"}


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def model_links(html: str) -> list[str]:
    names = []
    for match in re.finditer(r'href="[^"]*?/models/([^"/]+)"[^>]*>([^<]+)<', html, re.I):
        name = re.sub(r"\s+", " ", match.group(2)).strip()
        if not name or name.lower() in GENERIC:
            continue
        if name not in names:
            names.append(name)
    return names


def evilangel_algolia(html: str, clip_id: str | None) -> list[str]:
    if not clip_id:
        return []
    match = re.search(r"window\.env\s*=\s*(\{.*?\});", html, re.S)
    if not match:
        return []
    try:
        env = json.loads(match.group(1))["api"]["algolia"]
    except Exception:
        return []
    response = requests.post(
        f"https://{env['applicationID']}-dsn.algolia.net/1/indexes/all_scenes/query",
        headers={
            "X-Algolia-Application-Id": env["applicationID"],
            "X-Algolia-API-Key": env["apiKey"],
            "content-type": "application/json",
            "Referer": "https://www.evilangel.com/",
            "Origin": "https://www.evilangel.com",
        },
        json={"query": "", "filters": f"clip_id:{clip_id}", "hitsPerPage": 1,
              "attributesToRetrieve": ["clip_id", "actors"]},
        timeout=30,
    )
    if response.status_code != 200:
        return []
    hits = response.json().get("hits") or []
    if not hits:
        return []
    actors = hits[0].get("actors") or []
    if isinstance(actors, dict):
        actors = [actors]
    return [actor.get("name") for actor in actors if isinstance(actor, dict) and actor.get("name")]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=0)
    args = parser.parse_args()

    db = sqlite3.connect(EXPLORER)
    db.row_factory = sqlite3.Row
    rows = db.execute("""
        SELECT s.id, s.studio_id, s.title, s.official_url
        FROM scenes s
        WHERE s.is_mike = 1 AND s.is_valid_scene = 1
          AND NOT EXISTS (SELECT 1 FROM scene_actors a WHERE a.scene_id = s.id)
        ORDER BY s.studio_id, s.id
    """).fetchall()
    if args.limit:
        rows = rows[: args.limit]
    db.close()
    catalog = sqlite3.connect(ROOT / "data" / "catalog.sqlite")
    clip_ids = {row[0]: row[1] for row in catalog.execute("SELECT id, clip_id FROM scenes")}
    catalog.close()

    existing = {}
    if OUT.exists():
        try:
            payload = json.loads(OUT.read_text(encoding="utf-8"))
            existing = {row["scene_id"]: row for row in payload.get("scenes", []) if row.get("scene_id")}
        except Exception:
            existing = {}

    for row in rows:
        try:
            response = requests.get(row["official_url"], headers={"user-agent": UA}, timeout=25)
            if response.status_code != 200:
                print(f"{row['id']} HTTP {response.status_code}")
                continue
            html = response.text
            if row["studio_id"] == "evilangel":
                actors = evilangel_algolia(html, clip_ids.get(row["id"]))
                source = "algolia_actors"
            else:
                actors = model_links(html)[:2]
                source = "page_model_links"
            if not actors:
                print(f"{row['id']} no actors")
                continue
            existing[row["id"]] = {
                "scene_id": row["id"],
                "studio": row["studio_id"],
                "title": row["title"],
                "official_url": row["official_url"],
                "actors": actors,
                "source": source,
                "fetched_at_utc": now_utc(),
            }
            print(f"{row['id']} {source} {actors}")
        except Exception as exc:
            print(f"{row['id']} ERROR {exc}")

    OUT.write_text(json.dumps({
        "schema_version": 1,
        "generated_at_utc": now_utc(),
        "scenes": sorted(existing.values(), key=lambda item: item["scene_id"]),
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"out={OUT} rows={len(existing)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
