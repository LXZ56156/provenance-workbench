#!/usr/bin/env python3
"""Batch offline preview fetcher for Mike Adriano ecosystem scenes.

Downloads official public static preview images for Mike scenes (6 dedicated
studios + Evil Angel Mike series) to ensure 100% offline coverage.
Uses bounded concurrency (max 6 workers) and 4s timeout.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.mike_catalog_filter import is_mike_scene, MIKE_DEDICATED_STUDIOS

USER_AGENT = "PikPakMikePreviewFetcher/1.0 (+local research; public static previews only)"


def fetch_one_image(scene_id: str, studio_id: str, url: str) -> tuple[str, str, str, str, int] | None:
    """Fetch single static image and return (scene_id, url, rel_path, sha, bytes) or None."""
    headers = {"User-Agent": USER_AGENT}
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=4) as resp:
            if resp.status == 200:
                data = resp.read()
                if len(data) < 2048:
                    return None
                sha = hashlib.sha256(data).hexdigest()
                out_rel = f"data/previews/{studio_id}/{sha[:2]}/{sha}.jpg"
                out_abs = ROOT / out_rel
                out_abs.parent.mkdir(parents=True, exist_ok=True)
                out_abs.write_bytes(data)
                return (scene_id, url, out_rel, sha, len(data))
    except Exception:
        return None
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch Mike studio previews")
    parser.add_argument("--max-per-scene", type=int, default=3, help="Max preview images per scene (default 3)")
    parser.add_argument("--concurrency", type=int, default=6, help="Concurrent download workers")
    parser.add_argument("--limit", type=int, default=0, help="Limit scenes to process (0 = all)")
    args = parser.parse_args()

    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    # 1. 查找所有 Mike 目标场景
    cur.execute("""
        SELECT id, studio_id, series, title, all_actors_json, preview_candidates_json
        FROM scenes
        WHERE preview_candidates_json IS NOT NULL AND preview_candidates_json != '[]'
    """)
    all_scenes = cur.fetchall()

    target_scenes = []
    for row in all_scenes:
        s_id, st_id, ser, tit, act, cand_json = row
        if is_mike_scene(st_id, ser, tit, act):
            target_scenes.append((s_id, st_id, cand_json))

    print(f"找到 Mike 关联目标场景数: {len(target_scenes)}")
    if args.limit > 0:
        target_scenes = target_scenes[:args.limit]

    # 2. 检查现有已下载图片数
    cur.execute("SELECT scene_id, count(id) FROM previews WHERE status='ok' AND path IS NOT NULL GROUP BY scene_id")
    existing_counts = dict(cur.fetchall())

    download_queue = []
    for s_id, st_id, cand_json in target_scenes:
        current_cnt = existing_counts.get(s_id, 0)
        needed = args.max_per_scene - current_cnt
        if needed <= 0:
            continue
        try:
            urls = json.loads(cand_json or "[]")
        except Exception:
            urls = []
        # 挑选尚未下载过的 url
        for url in urls[:args.max_per_scene]:
            if not url or not url.startswith("http"):
                continue
            download_queue.append((s_id, st_id, url))

    print(f"待补充下载的图片任务数: {len(download_queue)}")
    if not download_queue:
        print("所有目标场景预览图已完全就绪，无需下载。")
        return 0

    # 3. 多线程并发下载
    success_count = 0
    start_time = time.time()
    batch_size = 50
    buffer = []

    def commit_buffer(buf):
        if not buf:
            return
        cur_batch = conn.cursor()
        for item in buf:
            scene_id, url, out_rel, sha, b_len = item
            prev_id = f"preview:{scene_id}:{sha[:12]}"
            cur_batch.execute("""
                INSERT INTO previews (id, scene_id, url, path, sha256, bytes, status, attempts)
                VALUES (?, ?, ?, ?, ?, ?, 'ok', 1)
                ON CONFLICT(scene_id, url) DO UPDATE SET path=excluded.path, status='ok'
            """, (prev_id, scene_id, url, out_rel, sha, b_len))
        conn.commit()

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as executor:
        futures = {
            executor.submit(fetch_one_image, s_id, st_id, url): (s_id, url)
            for s_id, st_id, url in download_queue
        }
        for future in concurrent.futures.as_completed(futures):
            res = future.result()
            if res:
                buffer.append(res)
                success_count += 1
                if len(buffer) >= batch_size:
                    commit_buffer(buffer)
                    buffer.clear()
                    print(f"已下载 {success_count}/{len(download_queue)} 张图片... ({time.time() - start_time:.1f}s)")

    if buffer:
        commit_buffer(buffer)

    print(f"\n下载完成！成功补齐图片数: {success_count}/{len(download_queue)}, 总耗时: {time.time() - start_time:.1f}s")
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
