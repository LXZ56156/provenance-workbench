#!/usr/bin/env python3
"""Dedicated high-concurrency preview fetcher for Evil Angel Mike Adriano scenes.

Extracts official Gamma CDN static preview images for Mike Adriano scenes
and saves them to data/previews/evilangel/{sha[:2]}/{sha}.jpg, updating
the catalog.sqlite previews table with verified status='ok'.
"""
from __future__ import annotations

import argparse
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
sys.path.insert(0, str(ROOT / "scripts"))
from lib.mike_catalog_filter import is_mike_scene

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"


def fetch_and_verify_image(scene_id: str, url: str) -> dict | None:
    """Download image, verify format via Pillow, compute sha256, and return metadata."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status != 200:
                return None
            data = resp.read()
            if len(data) < 2048:
                return None
            
            # 校验图片有效性
            img = Image.open(io.BytesIO(data))
            width, height = img.size
            img_format = (img.format or "JPEG").lower()
            ext = "jpg" if img_format in ("jpeg", "jpg") else img_format

            sha = hashlib.sha256(data).hexdigest()
            out_rel = f"data/previews/evilangel/{sha[:2]}/{sha}.{ext}"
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
    except Exception:
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch Evil Angel Mike Adriano previews")
    parser.add_argument("--concurrency", type=int, default=16, help="Download concurrency (default 16)")
    parser.add_argument("--max-per-scene", type=int, default=1, help="Max preview images per scene (default 1)")
    parser.add_argument("--limit", type=int, default=0, help="Scene limit (0 = all)")
    args = parser.parse_args()

    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    # 1. 查找所有属于 Mike Adriano 的 Evil Angel 场景
    cur.execute("""
        SELECT id, studio_id, series, title, all_actors_json, movie_title, description, preview_candidates_json
        FROM scenes
        WHERE studio_id = 'evilangel'
          AND preview_candidates_json IS NOT NULL 
          AND preview_candidates_json != '[]'
    """)
    all_ea = cur.fetchall()

    mike_scenes = []
    for r in all_ea:
        sid, st, ser, tit, act, mov, desc, cjson = r
        if is_mike_scene(st, ser, tit, act, mov, desc):
            mike_scenes.append((sid, cjson))

    print(f"Evil Angel 中 Mike 关联场景总数: {len(mike_scenes)}")

    # 2. 检查哪些场景已有 status='ok' 且物理文件存在的 preview
    cur.execute("""
        SELECT p.scene_id, p.path 
        FROM previews p 
        WHERE p.scene_id LIKE 'evilangel:%' AND p.status = 'ok' AND p.path IS NOT NULL
    """)
    existing_previews = set()
    for sid, p_path in cur.fetchall():
        if (ROOT / p_path).exists():
            existing_previews.add(sid)

    print(f"已有本地物理剧照的场景数: {len(existing_previews)}")

    # 3. 筛选缺失剧照的场景
    missing_scenes = [s for s in mike_scenes if s[0] not in existing_previews]
    print(f"待补齐剧照的场景数: {len(missing_scenes)}")

    if args.limit > 0:
        missing_scenes = missing_scenes[:args.limit]
        print(f"本次限制处理: {len(missing_scenes)} 部场景")

    if not missing_scenes:
        print("所有 Evil Angel Mike 场景剧照均已 100% 具备！无需下载。")
        conn.close()
        return 0

    download_queue = []
    for sid, cjson in missing_scenes:
        try:
            urls = json.loads(cjson or "[]")
        except Exception:
            urls = []
        for u in urls[:args.max_per_scene]:
            if u and u.startswith("http"):
                download_queue.append((sid, u))
                break  # 每个场景优先拿第一张高清图

    print(f"构造下载队列，任务总数: {len(download_queue)}")

    # 4. 并发下载与流式落盘入库
    success_count = 0
    fail_count = 0
    start_time = time.time()
    buffer = []
    batch_size = 25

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

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as executor:
        future_map = {
            executor.submit(fetch_and_verify_image, sid, url): (sid, url)
            for sid, url in download_queue
        }
        for future in concurrent.futures.as_completed(future_map):
            meta = future.result()
            if meta:
                buffer.append(meta)
                success_count += 1
                if len(buffer) >= batch_size:
                    commit_buffer(buffer)
                    buffer.clear()
                    elapsed = time.time() - start_time
                    speed = success_count / elapsed if elapsed > 0 else 0
                    print(f"进度: {success_count}/{len(download_queue)} 成功 ({speed:.1f} 图/s, 已耗时 {elapsed:.1f}s)...")
            else:
                fail_count += 1

    if buffer:
        commit_buffer(buffer)

    total_time = time.time() - start_time
    print(f"\n==========================================")
    print(f"Evil Angel Mike 剧照下载任务全部完成！")
    print(f"成功: {success_count}, 失败: {fail_count}, 总耗时: {total_time:.1f}s")
    print(f"平均速度: {success_count / total_time:.1f} 图/s")
    print(f"==========================================")

    # 5. 回读验收
    cur.execute("""
        SELECT count(distinct p.scene_id) 
        FROM previews p 
        WHERE p.scene_id LIKE 'evilangel:%' AND p.status = 'ok' AND p.path IS NOT NULL
    """)
    final_with_preview = cur.fetchone()[0]
    print(f"数据库中 Evil Angel 剧照总场景数已增至: {final_with_preview}")

    conn.close()
    return 0 if fail_count == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
