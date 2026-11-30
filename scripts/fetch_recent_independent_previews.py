#!/usr/bin/env python3
"""Batch fetcher for recent independent Mike studio scene previews.

Fills the gap for 5 core independent studios (allanal, analonly, nympho, swallowed, trueanal)
bringing their preview coverage to 100.0%.
"""
from __future__ import annotations

import concurrent.futures
import datetime
import hashlib
import io
import json
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

STUDIOS = ("allanal", "analonly", "nympho", "swallowed", "trueanal")


def fetch_and_verify(scene_id: str, studio_id: str, url: str) -> dict | None:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status != 200:
                return None
            data = resp.read()
            if len(data) < 2048:
                return None
            img = Image.open(io.BytesIO(data))
            width, height = img.size
            img_format = (img.format or "JPEG").lower()
            ext = "jpg" if img_format in ("jpeg", "jpg") else img_format

            sha = hashlib.sha256(data).hexdigest()
            out_rel = f"data/previews/{studio_id}/{sha[:2]}/{sha}.{ext}"
            out_abs = ROOT / out_rel
            out_abs.parent.mkdir(parents=True, exist_ok=True)
            out_abs.write_bytes(data)

            now_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
            return {
                "id": f"preview:{scene_id}:{sha[:12]}",
                "scene_id": scene_id,
                "url": url,
                "source_url": url,
                "path": out_rel,
                "sha256": sha,
                "bytes": len(data),
                "width": width,
                "height": height,
                "content_type": f"image/{img_format}",
                "status": "ok",
                "http_status": 200,
                "attempts": 1,
                "fetched_at_utc": now_utc,
            }
    except Exception as e:
        print(f"Error fetching {url}: {e}")
        return None


def main() -> int:
    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    cur.execute(f"""
        SELECT s.id, s.studio_id, s.title, s.date, s.preview_candidates_json
        FROM scenes s
        LEFT JOIN previews p ON p.scene_id = s.id AND p.status = 'ok' AND p.path IS NOT NULL
        WHERE s.studio_id IN ({','.join(['?']*len(STUDIOS))})
          AND p.id IS NULL
          AND s.preview_candidates_json IS NOT NULL AND s.preview_candidates_json != '[]'
    """, STUDIOS)
    missing = cur.fetchall()
    print(f"5 大核心厂牌缺失剧照场景数: {len(missing)}")
    for r in missing:
        print(f"  - [{r[1]}] {r[0]} ({r[3]}): {r[2]}")

    if not missing:
        print("5 大独立厂牌预览图已 100.0% 具备！无需下载。")
        conn.close()
        return 0

    download_queue = []
    for sid, st_id, title, date, cjson in missing:
        try:
            urls = json.loads(cjson or "[]")
        except Exception:
            urls = []
        for u in urls:
            if u and u.startswith("http"):
                download_queue.append((sid, st_id, u))
                break

    print(f"待下载图片任务数: {len(download_queue)}")

    success_count = 0
    buffer = []

    def commit_buffer(buf):
        if not buf:
            return
        c_batch = conn.cursor()
        for item in buf:
            c_batch.execute("""
                INSERT INTO previews (
                    id, scene_id, url, source_url, path, sha256, bytes,
                    width, height, content_type, status, http_status, attempts, fetched_at_utc
                ) VALUES (
                    :id, :scene_id, :url, :source_url, :path, :sha256, :bytes,
                    :width, :height, :content_type, :status, :http_status, :attempts, :fetched_at_utc
                )
                ON CONFLICT(scene_id, url) DO UPDATE SET
                    path = excluded.path,
                    sha256 = excluded.sha256,
                    bytes = excluded.bytes,
                    width = excluded.width,
                    height = excluded.height,
                    content_type = excluded.content_type,
                    status = 'ok',
                    http_status = 200,
                    attempts = attempts + 1,
                    fetched_at_utc = excluded.fetched_at_utc
            """, item)
        conn.commit()

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
        future_map = {
            executor.submit(fetch_and_verify, sid, st_id, url): (sid, url)
            for sid, st_id, url in download_queue
        }
        for future in concurrent.futures.as_completed(future_map):
            meta = future.result()
            if meta:
                buffer.append(meta)
                success_count += 1

    commit_buffer(buffer)
    print(f"下载完成！成功补齐: {success_count}/{len(download_queue)}")

    # 验证最终覆盖率
    print("\n=== 5 大厂牌最终覆盖率台账 ===")
    for st in STUDIOS:
        cur.execute("SELECT count(*) FROM scenes WHERE studio_id = ?", (st,))
        total = cur.fetchone()[0]
        cur.execute("""
            SELECT count(distinct p.scene_id)
            FROM previews p
            JOIN scenes s ON s.id = p.scene_id
            WHERE s.studio_id = ? AND p.status = 'ok' AND p.path IS NOT NULL
        """, (st,))
        has_p = cur.fetchone()[0]
        pct = (has_p / total * 100) if total > 0 else 0
        print(f"[{st:10s}] 总场景: {total:4d} | 有图场景: {has_p:4d} | 覆盖率: {pct:6.2f}%")

    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
