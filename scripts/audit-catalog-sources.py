#!/usr/bin/env python3
"""Audit public catalog sources for Mike Adriano appearances.

Reads the official public video sitemap, fetches each scene page, extracts
cast/description/images, and records whether Mike Adriano appears. Public
static pages only; no media downloads, no account access, no catalog writes.

Output: data/catalog-explorer/source-audit/<source>.json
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
OUT_DIR = ROOT / "data" / "catalog-explorer" / "source-audit"
CATALOG = ROOT / "data" / "catalog.sqlite"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

SOURCES = {
    "cum4k": {
        "sitemap": "https://cum4k.com/sitemap.xml",
        "video_prefix": "/video/",
    },
    "dirtyauditions": {
        "sitemap": "https://www.dirtyauditions.com/sitemap.xml",
        "video_prefix": "/scenes/",
    },
}

SUFFIXES = ("-nympho", "-allanal", "-analonly", "-trueanal", "-swallowed", "-pervcity", "-bangbros")


def norm(value: str) -> str:
    text = (value or "").lower().strip()
    for suffix in SUFFIXES:
        if text.endswith(suffix):
            text = text[: -len(suffix)]
            break
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def parse_duration(value: str | None) -> int | None:
    text = (value or "").strip()
    if not text:
        return None
    match = re.match(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$", text)
    if match:
        return int(match.group(1) or 0) * 3600 + int(match.group(2) or 0) * 60 + int(match.group(3) or 0)
    match = re.match(r"^(\d+):(\d+)(?::(\d+))?$", text)
    if match:
        if match.group(3) is None:
            return int(match.group(1)) * 60 + int(match.group(2))
        return int(match.group(1)) * 3600 + int(match.group(2)) * 60 + int(match.group(3))
    return None


def jsonld_objects(html: str):
    for match in re.finditer(r'<script[^>]+application/ld\+json[^>]*>(.*?)</script>', html, re.S | re.I):
        try:
            value = json.loads(match.group(1).strip())
        except Exception:
            continue
        if isinstance(value, dict):
            yield value
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, dict):
                    yield item


def parse_cum4k(html: str, url: str) -> dict:
    row = {"url": url, "source": "cum4k"}
    for value in jsonld_objects(html):
        if value.get("@type") != "VideoObject":
            continue
        row["title"] = value.get("name")
        row["description"] = value.get("description") or ""
        row["date"] = (value.get("uploadDate") or value.get("datePublished") or "")[:10] or None
        row["duration_seconds"] = parse_duration(value.get("duration"))
        actors = value.get("actor") or []
        if isinstance(actors, dict):
            actors = [actors]
        row["actors"] = [a.get("name") for a in actors if isinstance(a, dict) and a.get("name")]
        images = value.get("thumbnailUrl") or []
        if isinstance(images, str):
            images = [images]
        row["images"] = [i for i in images if isinstance(i, str)]
        row["trailer_url"] = value.get("contentUrl") or None
        break
    row.setdefault("title", "")
    row.setdefault("description", "")
    row.setdefault("actors", [])
    row.setdefault("images", [])
    row["mike"] = any("mike adriano" in (name or "").lower() for name in row["actors"])
    return row


def parse_dirtyauditions(html: str, url: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    row = {"url": url, "source": "dirtyauditions"}
    title = soup.select_one("h1.title")
    row["title"] = title.get_text(" ", strip=True) if title else ""
    models = soup.select_one("h2.models")
    actors = []
    if models:
        for anchor in models.select("a"):
            name = anchor.get_text(" ", strip=True)
            if name:
                actors.append(name)
    row["actors"] = actors
    desc = soup.select_one(".desc")
    row["description"] = desc.get_text(" ", strip=True) if desc else ""
    duration = soup.select_one(".total-time")
    row["duration_seconds"] = parse_duration(duration.get_text(" ", strip=True) if duration else None)
    images = []
    for img in soup.select("img[data-src], img[data-fancybox], img[src]"):
        value = img.get("data-src") or img.get("data-fancybox") or img.get("src")
        if value and re.search(r"\.(?:jpg|jpeg|webp|png)(?:\?|$)", value, re.I):
            images.append(urllib.parse.urljoin(url, value))
    # Keep order, drop obvious UI assets.
    seen = set()
    clean = []
    for image in images:
        if image in seen or re.search(r"logo|icon|favicon|sprite|flag|avatar", image, re.I):
            continue
        seen.add(image)
        clean.append(image)
    row["images"] = clean[:12]
    row["date"] = None
    row["mike"] = any("mike adriano" in (name or "").lower() for name in actors)
    return row


PARSERS = {"cum4k": parse_cum4k, "dirtyauditions": parse_dirtyauditions}


def sitemap_urls(source: str) -> list[str]:
    config = SOURCES[source]
    response = requests.get(config["sitemap"], headers={"user-agent": UA}, timeout=30)
    response.raise_for_status()
    text = response.text
    # Follow a sitemap index if present.
    nested = re.findall(r"<loc>([^<]+\.xml)</loc>", text)
    if nested:
        urls = []
        for child in nested:
            if "video" not in child.lower() and "sitemap-" in child.lower() and not any(
                token in child.lower() for token in ("video", "scenes", "movies")
            ):
                continue
            child_response = requests.get(child, headers={"user-agent": UA}, timeout=30)
            if child_response.ok:
                urls.extend(re.findall(r"<loc>([^<]+)</loc>", child_response.text))
    else:
        urls = re.findall(r"<loc>([^<]+)</loc>", text)
    prefix = config["video_prefix"]
    return sorted({url for url in urls if prefix in url})


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", choices=sorted(SOURCES), action="append", required=True)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--concurrency", type=int, default=8)
    args = parser.parse_args()

    catalog = sqlite3.connect(CATALOG)
    catalog_titles = {norm(row[0]) for row in catalog.execute("select title from scenes where title is not null")}
    catalog_slugs = {row[0] for row in catalog.execute("select slug from scenes where slug is not null and slug!=''")}

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for source in args.source:
        urls = sitemap_urls(source)
        if args.limit:
            urls = urls[: args.limit]
        parser_fn = PARSERS[source]
        rows = []
        started = time.time()

        def work(url: str):
            try:
                response = requests.get(url, headers={"user-agent": UA}, timeout=25)
                if response.status_code != 200:
                    return {"url": url, "source": source, "error": f"HTTP {response.status_code}"}
                row = parser_fn(response.text, url)
                row["slug"] = urllib.parse.urlparse(url).path.rstrip("/").split("/")[-1]
                row["catalog_title_match"] = norm(row.get("title", "")) in catalog_titles
                row["catalog_slug_match"] = row["slug"] in catalog_slugs
                return row
            except Exception as exc:
                return {"url": url, "source": source, "error": str(exc)[:200]}

        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(args.concurrency, 12))) as executor:
            for index, row in enumerate(executor.map(work, urls), start=1):
                rows.append(row)
                if index % 25 == 0 or index == len(urls):
                    print(f"[{source}] {index}/{len(urls)} mike={sum(1 for r in rows if r.get('mike'))} "
                          f"errors={sum(1 for r in rows if r.get('error'))}", flush=True)

        mike_rows = [r for r in rows if r.get("mike")]
        summary = {
            "schema_version": 1,
            "source": source,
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sitemap": SOURCES[source]["sitemap"],
            "scenes": len(rows),
            "mike_scenes": len(mike_rows),
            "with_description": sum(1 for r in rows if (r.get("description") or "").strip()),
            "with_4plus_images": sum(1 for r in rows if len(r.get("images") or []) >= 4),
            "catalog_title_match": sum(1 for r in rows if r.get("catalog_title_match")),
            "catalog_slug_match": sum(1 for r in rows if r.get("catalog_slug_match")),
            "errors": sum(1 for r in rows if r.get("error")),
            "elapsed_s": round(time.time() - started, 1),
            "mike_samples": mike_rows[:20],
            "rows": rows,
        }
        out = OUT_DIR / f"{source}.json"
        out.write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps({key: summary[key] for key in summary if key not in ("rows", "mike_samples")},
                         ensure_ascii=False, indent=1))
        print(f"out={out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
