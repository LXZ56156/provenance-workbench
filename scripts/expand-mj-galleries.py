#!/usr/bin/env python3
"""Expand public static galleries for TrueAnal-family scene pages.

Only public HTML and static images are used. No login, paywall, video, or cloud
writes. Existing preview rows are reused by URL; new files are content-addressed.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import requests
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
IMAGE_RE = re.compile(r"https?://[^\"'\s<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\"'\s<>]*)?", re.I)
GALLERY_RE = re.compile(r"/([^/]+)/(\d+)(?:-c\d+x\d+|-c\d+x0|-1920x1080|-1280x720|-1200x0)?\.(?:jpg|jpeg|png|webp)$", re.I)
PERVCITY_RE = re.compile(r"/contentthumbs/([^/]+)/(\d+)/(\d+)-(\d)x\.(?:jpg|jpeg|png|webp)$", re.I)


def parse_pervcity_gallery(html: str) -> list[dict]:
    groups: dict[tuple[str, str], dict[int, list[tuple[int, str]]]] = {}
    for raw in IMAGE_RE.findall(html or ""):
        parsed = urlparse(raw)
        match = PERVCITY_RE.search(parsed.path)
        if not match:
            continue
        prefix, index, _, scale = match.groups()
        if not 1 <= int(index) <= 999:
            continue
        key = (parsed.netloc, f"{parsed.path.split('/contentthumbs/')[0]}/contentthumbs/{prefix}")
        groups.setdefault(key, {}).setdefault(int(index), []).append((int(scale), raw))
    if not groups:
        return []
    _, indices = max(groups.items(), key=lambda item: len(item[1]))
    if len(indices) < 3:
        return []
    return [
        {"index": index, "url": sorted(set(indices[index]), reverse=True)[0][1]}
        for index in sorted(indices)
    ]



def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_gallery(html: str, page_url: str) -> list[dict]:
    groups: dict[tuple[str, str], dict[int, list[str]]] = {}
    for raw in IMAGE_RE.findall(html or ""):
        parsed = urlparse(raw)
        match = GALLERY_RE.search(parsed.path)
        if not match:
            continue
        prefix, index = match.group(1), int(match.group(2))
        if index < 1 or index > 40:
            continue
        key = (parsed.netloc, f"{parsed.path.rsplit('/', 1)[0]}/{prefix}")
        groups.setdefault(key, {}).setdefault(index, []).append(raw)
    if not groups:
        return parse_pervcity_gallery(html)
    key, indices = max(groups.items(), key=lambda item: len(item[1]))
    if len(indices) < 3:
        return []

    def rank(url: str) -> int:
        if "1920x1080" in url:
            return 0
        if "1280x720" in url:
            return 1
        if re.search(r"-\d+x\d+\.", url):
            return 3
        return 2

    gallery = []
    for index in sorted(indices):
        url = sorted(set(indices[index]), key=rank)[0]
        gallery.append({"index": index, "url": url})
    return gallery


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--studio", default="trueanal")
    parser.add_argument("--scene-ids", nargs="*", default=[])
    parser.add_argument("--candidates", default=None,
                        help="restrict scenes to candidate scene_ids in this mike candidates JSON")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--per-scene", type=int, default=10)
    parser.add_argument("--delay-ms", type=int, default=500)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--out", default=str(ROOT / "runs/visual-matching-v2-20261026/gallery-expand/report.json"))
    args = parser.parse_args()

    conn = sqlite3.connect(args.catalog)
    if args.candidates:
        with Path(args.candidates).open(encoding="utf-8") as handle:
            payload = json.load(handle)
        scene_ids = sorted({
            candidate["scene_id"]
            for task in payload.get("results", [])
            for candidate in task.get("candidates", [])
            if candidate.get("scene_id", "").startswith(args.studio + ":")
        })
        if args.limit > 0:
            scene_ids = scene_ids[: args.limit]
        placeholders = ",".join("?" for _ in scene_ids)
        rows = conn.execute(
            f"select id,url,studio_id from scenes where id in ({placeholders})", scene_ids
        ).fetchall() if scene_ids else []
    elif args.scene_ids:
        placeholders = ",".join("?" for _ in args.scene_ids)
        rows = conn.execute(
            f"select id,url,studio_id from scenes where id in ({placeholders})", args.scene_ids
        ).fetchall()
    else:
        rows = conn.execute(
            "select id,url,studio_id from scenes where studio_id=? order by id", (args.studio,)
        ).fetchall()
    if args.limit > 0:
        rows = rows[: args.limit]

    report = {
        "schema_version": 1,
        "created_at_utc": now_utc(),
        "studio": args.studio,
        "dry_run": args.dry_run,
        "scenes": len(rows),
        "gallery_scenes": 0,
        "new_urls": 0,
        "downloaded": 0,
        "skipped_existing": 0,
        "blocked": 0,
        "failed": 0,
        "cloud_writes": 0,
        "full_media_saved": False,
        "results": [],
    }

    for scene_id, scene_url, studio_id in rows:
        try:
            response = requests.get(scene_url, headers={"user-agent": UA}, timeout=30)
            if response.status_code in (401, 403, 410, 429):
                report["blocked"] += 1
                report["results"].append({"scene_id": scene_id, "status": "blocked",
                                          "http_status": response.status_code})
                time.sleep(max(0, args.delay_ms) / 1000)
                continue
            if not response.ok:
                report["failed"] += 1
                report["results"].append({"scene_id": scene_id, "status": "failed",
                                          "http_status": response.status_code})
                time.sleep(max(0, args.delay_ms) / 1000)
                continue
            gallery = parse_gallery(response.text, response.url)
            if not gallery:
                report["results"].append({"scene_id": scene_id, "status": "skipped",
                                          "reason": "gallery_not_found"})
                time.sleep(max(0, args.delay_ms) / 1000)
                continue
            report["gallery_scenes"] += 1
            existing = {
                row[0] for row in conn.execute(
                    "select url from previews where scene_id=? and status='ok'", (scene_id,)
                )
            }
            existing_count = len(existing)
            for item in gallery:
                if existing_count >= args.per_scene:
                    break
                url = item["url"]
                if url in existing:
                    report["skipped_existing"] += 1
                    continue
                report["new_urls"] += 1
                if args.dry_run:
                    continue
                try:
                    image_response = requests.get(url, headers={"user-agent": UA}, timeout=30)
                    if image_response.status_code in (401, 403, 410, 429):
                        report["blocked"] += 1
                        break
                    if not image_response.ok:
                        report["failed"] += 1
                        continue
                    content = image_response.content
                    if len(content) > 12 * 1024 * 1024:
                        continue
                    image = Image.open(io.BytesIO(content)).convert("RGB")
                    width, height = image.size
                    if width < 300 or height < 200:
                        continue
                    sha = hashlib.sha256(content).hexdigest()
                    path = ROOT / "data/previews" / studio_id / sha[:2] / f"{sha}.jpg"
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if not path.exists():
                        path.write_bytes(content)
                    preview_id = "preview:" + scene_id + ":" + hashlib.sha1(url.encode()).hexdigest()[:12]
                    conn.execute(
                        "insert or ignore into previews "
                        "(id,scene_id,url,source_url,path,sha256,bytes,width,height,content_type,status,http_status,attempts,fetched_at_utc) "
                        "values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (preview_id, scene_id, url, scene_url, path.relative_to(ROOT).as_posix(),
                         sha, len(content), width, height, "image/jpeg", "ok", 200, 1, now_utc()),
                    )
                    conn.commit()
                    existing.add(url)
                    existing_count += 1
                    report["downloaded"] += 1
                except Exception as error:
                    report["failed"] += 1
                    report["results"].append({"scene_id": scene_id, "status": "image_failed",
                                              "url": url, "error": str(error)[:200]})
                time.sleep(max(0, args.delay_ms) / 1000)
            report["results"].append({
                "scene_id": scene_id,
                "status": "ok",
                "gallery_images": len(gallery),
                "existing_before": existing_count - report["downloaded"],
            })
        except Exception as error:
            report["failed"] += 1
            report["results"].append({"scene_id": scene_id, "status": "scene_failed",
                                      "error": str(error)[:200]})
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
