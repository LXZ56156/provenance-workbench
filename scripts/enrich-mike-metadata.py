#!/usr/bin/env python3
"""Enrich Mike scenes from public official pages.

Fills missing official descriptions and records public poster/trailer URLs.
No media downloads, no login, no paywall bypass, no cloud writes.

Usage:
  python -I scripts/enrich-mike-metadata.py --dry-run
  python -I scripts/enrich-mike-metadata.py --write
  python -I scripts/enrich-mike-metadata.py --write --limit 20
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import re
import sqlite3
import sys
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "data" / "catalog.sqlite"
MIKE_SET = ROOT / "data" / "catalog-explorer" / "mike-scene-set.json"
ENRICHMENT = ROOT / "data" / "catalog-explorer" / "enrichment.json"
REPORT = ROOT / "data" / "catalog-explorer" / "description-backfill-report.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

GENERIC_PATTERNS = [
    r"^if you want to be a part of something bigger, join pervcity!",
    r"^watch .{0,120} on bangbros\.com",
    r"^the hottest .{0,120} videos",
    r"^watch .{0,120} free",
    r"^download .{0,120} free",
    r"^enjoy the hottest",
    r"^watch .{0,200}check out more",
    r"^watch .{0,200}on evilangel!",
]
INVALID_PAGE_RE = re.compile(r"\.(?:jpg|jpeg|png|webp|gif|mp4|m4v|zip)$", re.I)


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def clean_text(value: str | None, max_len: int = 6000) -> str:
    if not value:
        return ""
    text = BeautifulSoup(str(value), "html.parser").get_text(" ", strip=True)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:max_len]


def is_generic(text: str) -> bool:
    lowered = text.lower().strip()
    return any(re.search(pattern, lowered, re.I) for pattern in GENERIC_PATTERNS)


def jsonld_video_objects(html: str):
    for match in re.finditer(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', html, re.S | re.I):
        raw = match.group(1).strip()
        try:
            value = json.loads(raw)
        except Exception:
            continue
        values = value if isinstance(value, list) else [value]
        for item in values:
            if isinstance(item, dict) and item.get("@type") == "VideoObject":
                yield item
            elif isinstance(item, dict) and isinstance(item.get("@graph"), list):
                for nested in item["@graph"]:
                    if isinstance(nested, dict) and nested.get("@type") == "VideoObject":
                        yield nested


def parse_page(html: str, url: str) -> dict:
    result = {"description": "", "source": None, "images": [], "poster_url": None, "trailer_url": None}
    for video in jsonld_video_objects(html):
        desc = clean_text(video.get("description"))
        if desc and not is_generic(desc):
            result["description"] = desc
            result["source"] = "jsonld_video"
        images = video.get("thumbnailUrl") or video.get("image") or []
        if isinstance(images, str):
            images = [images]
        result["images"] = [urllib.parse.urljoin(url, image) for image in images if isinstance(image, str)]
        if result["images"]:
            result["poster_url"] = result["images"][0]
        trailer = video.get("contentUrl")
        if isinstance(trailer, str) and trailer.startswith("http"):
            result["trailer_url"] = trailer
        break

    soup = BeautifulSoup(html, "html.parser")
    if not result["description"]:
        node = soup.select_one("h3.description, .desc")
        if node:
            desc = clean_text(node.get_text(" ", strip=True))
            if desc and not is_generic(desc) and len(desc) > 15:
                result["description"] = desc
                result["source"] = "page_description"
    if not result["description"]:
        meta = soup.find("meta", attrs={"property": "og:description"}) or soup.find("meta", attrs={"name": "description"})
        if meta:
            desc = clean_text(meta.get("content"))
            if desc and not is_generic(desc) and len(desc) > 15:
                result["description"] = desc
                result["source"] = "meta_description"
    if not result["poster_url"]:
        meta = soup.find("meta", attrs={"property": "og:image"})
        if meta and meta.get("content"):
            result["poster_url"] = urllib.parse.urljoin(url, meta["content"])
            result["images"] = [result["poster_url"]]
    return result


def evilangel_algolia(page_html: str) -> tuple[str, str] | None:
    match = re.search(r"window\.env\s*=\s*(\{.*?\});", page_html, re.S)
    if not match:
        return None
    try:
        env = json.loads(match.group(1))["api"]["algolia"]
        return env["applicationID"], env["apiKey"]
    except Exception:
        return None


def algolia_scene(app_id: str, api_key: str, clip_id: str) -> dict | None:
    response = requests.post(
        f"https://{app_id}-dsn.algolia.net/1/indexes/all_scenes/query",
        headers={
            "X-Algolia-Application-Id": app_id,
            "X-Algolia-API-Key": api_key,
            "content-type": "application/json",
            "Referer": "https://www.evilangel.com/",
            "Origin": "https://www.evilangel.com",
        },
        json={
            "query": "",
            "filters": f"clip_id:{clip_id}",
            "hitsPerPage": 1,
            "attributesToRetrieve": ["clip_id", "title", "description", "movie_desc", "pictures", "trailers", "release_date"],
        },
        timeout=30,
    )
    if response.status_code != 200:
        return None
    hits = response.json().get("hits") or []
    return hits[0] if hits else None


def fetch_one(row: sqlite3.Row, state: dict) -> dict:
    scene_id = row["id"]
    url = row["url"]
    studio = row["studio_id"]
    result = {
        "scene_id": scene_id,
        "studio": studio,
        "title": row["title"],
        "official_url": url,
        "description": "",
        "description_source": None,
        "images": [],
        "poster_url": None,
        "trailer_url": None,
        "status": "ok",
        "fetched_at_utc": now_utc(),
    }
    if INVALID_PAGE_RE.search(urllib.parse.urlparse(url).path):
        result["status"] = "invalid_url"
        return result
    try:
        page = requests.get(url, headers={"user-agent": UA}, timeout=25, allow_redirects=True)
        if page.status_code in (401, 403, 410, 429):
            result["status"] = f"blocked_{page.status_code}"
            return result
        if page.status_code != 200:
            result["status"] = f"http_{page.status_code}"
            return result
        parsed = parse_page(page.text, url)
        result.update({
            "description": parsed["description"],
            "description_source": parsed["source"],
            "images": parsed["images"],
            "poster_url": parsed["poster_url"],
            "trailer_url": parsed["trailer_url"],
        })

        if studio == "evilangel":
            clip_id = row["clip_id"]
            if clip_id:
                config = state.get("evilangel_algolia")
                if config is None:
                    config = evilangel_algolia(page.text)
                    state["evilangel_algolia"] = config
                if config:
                    hit = algolia_scene(config[0], config[1], str(clip_id))
                    if hit:
                        # The Algolia scene record is the official synopsis for
                        # EvilAngel; prefer it over the generic meta description.
                        description = clean_text(hit.get("description"))
                        if description and not is_generic(description):
                            result["description"] = description
                            result["description_source"] = "algolia_description"
                        else:
                            movie_desc = clean_text(hit.get("movie_desc"))
                            if movie_desc and not is_generic(movie_desc):
                                result["description"] = movie_desc
                                result["description_source"] = "algolia_movie_desc"
                        pictures = hit.get("pictures") or {}
                        urls = []
                        if isinstance(pictures, dict):
                            for value in pictures.values():
                                if isinstance(value, str) and value.startswith("/"):
                                    urls.append(urllib.parse.urljoin("https://www.evilangel.com", value))
                        images = []
                        for value in urls:
                            if value not in images:
                                images.append(value)
                        if images:
                            result["images"] = images
                            result["poster_url"] = images[0]
                        trailers = hit.get("trailers") or {}
                        trailer_url = trailers.get("1080p") or trailers.get("720p") or trailers.get("480p") if isinstance(trailers, dict) else None
                        if isinstance(trailer_url, str):
                            result["trailer_url"] = trailer_url
    except Exception as exc:
        result["status"] = "error"
        result["error"] = str(exc)[:200]
    return result


def load_existing() -> dict:
    if not ENRICHMENT.exists():
        return {}
    try:
        payload = json.loads(ENRICHMENT.read_text(encoding="utf-8"))
    except Exception:
        return {}
    rows = payload.get("scenes") if isinstance(payload, dict) else None
    if isinstance(rows, list):
        return {row["scene_id"]: row for row in rows if row.get("scene_id")}
    return {}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--concurrency", type=int, default=8)
    parser.add_argument("--reuse", action="store_true", help="Reuse data/catalog-explorer/enrichment.json instead of re-fetching")
    args = parser.parse_args()
    if not args.dry_run and not args.write:
        parser.error("choose --dry-run or --write")
    if not CATALOG.exists() or not MIKE_SET.exists():
        raise SystemExit("catalog or Mike scene set missing; run export/build first")

    mike = json.loads(MIKE_SET.read_text(encoding="utf-8"))
    mike_ids = {row["id"] for row in mike["scenes"]}
    conn = sqlite3.connect(CATALOG)
    conn.row_factory = sqlite3.Row
    rows = conn.execute("""
        SELECT id, studio_id, url, title, clip_id
        FROM scenes
        WHERE (description IS NULL OR trim(description) = '')
          AND url IS NOT NULL AND url != ''
    """).fetchall()
    targets = [row for row in rows if row["id"] in mike_ids]
    if args.limit:
        targets = targets[: args.limit]
    print(f"targets={len(targets)} concurrency={args.concurrency}", flush=True)

    state: dict = {}
    results = []
    started = time.time()
    if args.reuse:
        cached = load_existing()
        results = [cached[row["id"]] for row in targets if row["id"] in cached]
        print(f"reused={len(results)}/{len(targets)} from {ENRICHMENT.relative_to(ROOT)}", flush=True)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(args.concurrency, 12))) as executor:
            for index, result in enumerate(executor.map(lambda row: fetch_one(row, state), targets), start=1):
                results.append(result)
                if index % 25 == 0 or index == len(targets):
                    filled = sum(1 for item in results if item.get("description"))
                    trailers = sum(1 for item in results if item.get("trailer_url"))
                    print(f"[{index}/{len(targets)}] descriptions={filled} trailers={trailers} "
                          f"errors={sum(1 for item in results if item.get('status') not in ('ok',))}", flush=True)

    existing = load_existing()
    for result in results:
        if result.get("description") or result.get("trailer_url") or result.get("images"):
            existing[result["scene_id"]] = result
    ENRICHMENT.parent.mkdir(parents=True, exist_ok=True)
    ENRICHMENT.write_text(json.dumps({
        "schema_version": 1,
        "generated_at_utc": now_utc(),
        "scenes": sorted(existing.values(), key=lambda item: item["scene_id"]),
    }, ensure_ascii=False, indent=1), encoding="utf-8")

    by_studio = {}
    for result in results:
        entry = by_studio.setdefault(result["studio"], {"targets": 0, "descriptions": 0, "trailers": 0, "errors": 0})
        entry["targets"] += 1
        if result.get("description"):
            entry["descriptions"] += 1
        if result.get("trailer_url"):
            entry["trailers"] += 1
        if result.get("status") not in ("ok",):
            entry["errors"] += 1
    report = {
        "schema_version": 1,
        "generated_at_utc": now_utc(),
        "mode": "write" if args.write else "dry_run",
        "targets": len(targets),
        "filled_descriptions": sum(1 for item in results if item.get("description")),
        "filled_trailers": sum(1 for item in results if item.get("trailer_url")),
        "filled_images": sum(1 for item in results if item.get("images")),
        "errors": sum(1 for item in results if item.get("status") not in ("ok",)),
        "elapsed_s": round(time.time() - started, 1),
        "by_studio": by_studio,
        "enrichment_ref": str(ENRICHMENT.relative_to(ROOT)).replace("\\", "/"),
        "results": results,
    }

    if args.write:
        accepted = [item for item in results if item.get("description") and item.get("description_source")]
        if accepted:
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            backup = CATALOG.with_name(f"catalog.sqlite.bak-{stamp}")
            backup_conn = sqlite3.connect(backup)
            conn.backup(backup_conn)
            backup_conn.close()
            updated = 0
            with conn:
                for item in accepted:
                    cursor = conn.execute(
                        "UPDATE scenes SET description = ? WHERE id = ? AND (description IS NULL OR trim(description) = '')",
                        (item["description"], item["scene_id"]),
                    )
                    updated += cursor.rowcount
            report["catalog_updated"] = updated
            report["catalog_backup"] = str(backup.relative_to(ROOT)).replace("\\", "/")
        else:
            report["catalog_updated"] = 0

    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    conn.close()
    print(json.dumps({key: report[key] for key in report if key != "results"}, ensure_ascii=False, indent=1))
    print(f"report={REPORT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
