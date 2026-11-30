#!/usr/bin/env python3
"""Expand EvilAngel scene previews from the official public trailer scrubber.

The scrubber is a static storyboard JPEG referenced by the public scene page /
Algolia scene record. No video is downloaded or played. Cells are cropped into
normal preview rows; no cloud writes.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import cv2
import numpy as np
import requests

ROOT = Path(__file__).resolve().parents[1]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
CLIP_RE = re.compile(r"/(\d+)/?$")
GRID_RE = re.compile(r"_grid_(\d+)x(\d+)-(\d+)-(\d+)\.jpg", re.I)


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def algolia_config(page_url: str) -> tuple[str, str]:
    response = requests.get(page_url, headers={"user-agent": UA}, timeout=30)
    response.raise_for_status()
    match = re.search(r"window\.env\s*=\s*(\{.*?\});", response.text, re.S)
    if not match:
        raise RuntimeError("window.env not found")
    env = json.loads(match.group(1))["api"]["algolia"]
    return env["applicationID"], env["apiKey"]


def scene_hit(app_id: str, api_key: str, clip_id: str) -> dict | None:
    url = f"https://{app_id}-dsn.algolia.net/1/indexes/all_scenes/query"
    response = requests.post(
        url,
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
            "attributesToRetrieve": ["clip_id", "title", "scrubbers"],
        },
        timeout=30,
    )
    response.raise_for_status()
    hits = response.json().get("hits") or []
    return hits[0] if hits else None


def scrubber_cells(grid: np.ndarray, url: str, limit: int) -> list[np.ndarray]:
    match = GRID_RE.search(urlparse(url).path)
    if not match:
        return []
    cell_w, cell_h, count, cols = (int(value) for value in match.groups())
    rows = math.ceil(count / cols)
    if grid.shape[0] < rows * cell_h or grid.shape[1] < cols * cell_w:
        return []
    valid = []
    for index in range(count):
        row, col = divmod(index, cols)
        cell = grid[row * cell_h:(row + 1) * cell_h, col * cell_w:(col + 1) * cell_w]
        if cell.size == 0:
            continue
        gray = cv2.cvtColor(cell, cv2.COLOR_BGR2GRAY)
        if float(gray.mean()) < 25 or float(gray.std()) < 8:
            continue
        valid.append(cell)
    if not valid:
        return []
    positions = np.linspace(0, len(valid) - 1, min(limit, len(valid))).astype(int)
    selected = []
    hashes = []
    for position in positions:
        cell = valid[int(position)]
        small = cv2.resize(cv2.cvtColor(cell, cv2.COLOR_BGR2GRAY), (9, 8))
        bits = small[:, 1:] > small[:, :-1]
        digest = int("".join("1" if bit else "0" for bit in bits.flatten()), 2)
        if any(bin(digest ^ previous).count("1") <= 3 for previous in hashes):
            continue
        hashes.append(digest)
        selected.append(cell)
    return selected


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--scene-ids", nargs="*", default=[])
    parser.add_argument("--scene-ids-file", default="",
                        help="newline-delimited scene ids, merged with --scene-ids")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--per-scene", type=int, default=9)
    parser.add_argument("--delay-ms", type=int, default=300)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/gallery-expand/evilangel-scrubbers.json"))
    args = parser.parse_args()

    conn = sqlite3.connect(args.catalog)
    if args.scene_ids_file:
        file_ids = [line.strip() for line in Path(args.scene_ids_file).read_text(encoding="utf-8").splitlines()
                    if line.strip()]
        args.scene_ids = sorted(set(args.scene_ids) | set(file_ids))
    if args.scene_ids:
        scene_ids = args.scene_ids
    else:
        payload = load_json(Path(args.candidates))
        scene_ids = sorted({
            candidate["scene_id"]
            for task in payload.get("results", [])
            for candidate in task.get("candidates", [])
            if candidate.get("scene_id", "").startswith("evilangel:")
        })
    if args.limit > 0:
        scene_ids = scene_ids[: args.limit]
    rows = []
    for scene_id in scene_ids:
        row = conn.execute("select id,url from scenes where id=?", (scene_id,)).fetchone()
        if row:
            rows.append(row)

    app_id = api_key = None
    report = {
        "schema_version": 1,
        "created_at_utc": now_utc(),
        "studio": "evilangel",
        "dry_run": args.dry_run,
        "scenes": len(rows),
        "scrubber_scenes": 0,
        "downloaded": 0,
        "skipped_existing": 0,
        "blocked": 0,
        "failed": 0,
        "cloud_writes": 0,
        "full_media_saved": False,
        "results": [],
    }
    for scene_id, scene_url in rows:
        match = CLIP_RE.search(urlparse(scene_url).path)
        if not match:
            report["failed"] += 1
            report["results"].append({"scene_id": scene_id, "status": "no_clip_id", "url": scene_url})
            continue
        clip_id = match.group(1)
        try:
            if app_id is None:
                app_id, api_key = algolia_config(scene_url)
            hit = scene_hit(app_id, api_key, clip_id)
            if not hit:
                report["failed"] += 1
                report["results"].append({"scene_id": scene_id, "status": "no_hit", "clip_id": clip_id})
                continue
            scrubbers = hit.get("scrubbers") or {}
            sprite_url = (scrubbers.get("trailer") or {}).get("url") or (scrubbers.get("full") or {}).get("url")
            if not sprite_url:
                report["results"].append({"scene_id": scene_id, "status": "skipped",
                                          "reason": "no_trailer_scrubber", "clip_id": clip_id})
                continue
            report["scrubber_scenes"] += 1
            if args.dry_run:
                report["results"].append({"scene_id": scene_id, "status": "dry_run",
                                          "clip_id": clip_id, "sprite_url": sprite_url})
                continue
            existing = conn.execute(
                "select count(*) from previews where scene_id=? and status='ok' and path is not null",
                (scene_id,),
            ).fetchone()[0]
            if existing >= args.per_scene + 1:
                report["skipped_existing"] += 1
                report["results"].append({"scene_id": scene_id, "status": "skipped",
                                          "reason": "previews_already_expanded", "clip_id": clip_id})
                continue
            response = requests.get(sprite_url, headers={"user-agent": UA}, timeout=30)
            if response.status_code in (401, 403, 410, 429):
                report["blocked"] += 1
                report["results"].append({"scene_id": scene_id, "status": "blocked",
                                          "http_status": response.status_code, "sprite_url": sprite_url})
                continue
            if not response.ok:
                report["failed"] += 1
                report["results"].append({"scene_id": scene_id, "status": "sprite_failed",
                                          "http_status": response.status_code, "sprite_url": sprite_url})
                continue
            grid = cv2.imdecode(np.frombuffer(response.content, np.uint8), cv2.IMREAD_COLOR)
            if grid is None:
                report["failed"] += 1
                report["results"].append({"scene_id": scene_id, "status": "decode_failed",
                                          "sprite_url": sprite_url})
                continue
            cells = scrubber_cells(grid, sprite_url, args.per_scene)
            if not cells:
                report["failed"] += 1
                report["results"].append({"scene_id": scene_id, "status": "no_cells",
                                          "sprite_url": sprite_url})
                continue
            inserted = 0
            for index, cell in enumerate(cells):
                ok, encoded = cv2.imencode(".jpg", cell, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
                if not ok:
                    continue
                content = encoded.tobytes()
                sha = hashlib.sha256(content).hexdigest()
                path = ROOT / "data/previews/evilangel" / sha[:2] / f"{sha}.jpg"
                path.parent.mkdir(parents=True, exist_ok=True)
                if not path.exists():
                    path.write_bytes(content)
                url = f"sprite:{sprite_url}#cell={index}"
                preview_id = "preview:" + scene_id + ":sprite" + str(index)
                conn.execute(
                    "insert or ignore into previews "
                    "(id,scene_id,url,source_url,path,sha256,bytes,width,height,content_type,status,http_status,attempts,fetched_at_utc) "
                    "values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (preview_id, scene_id, url, scene_url, path.relative_to(ROOT).as_posix(),
                     sha, len(content), cell.shape[1], cell.shape[0], "image/jpeg", "ok", 200, 1, now_utc()),
                )
                inserted += 1
            conn.commit()
            report["downloaded"] += inserted
            report["results"].append({"scene_id": scene_id, "status": "ok", "clip_id": clip_id,
                                      "sprite_url": sprite_url, "cells": inserted})
        except Exception as error:
            report["failed"] += 1
            report["results"].append({"scene_id": scene_id, "status": "scene_failed",
                                      "clip_id": clip_id, "error": str(error)[:200]})
        time.sleep(max(0, args.delay_ms) / 1000)

    conn.close()
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key != "results"},
                     ensure_ascii=False, indent=1))
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
