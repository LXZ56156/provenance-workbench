#!/usr/bin/env python3
"""Backfill official scene descriptions from public HTML og:description meta tags.

Fills in missing description fields for TrueAnal, Swallowed, Nympho, AllAnal,
AnalOnly and Evil Angel Mike scenes.
Local-first, read-only public meta tags, bounded concurrency.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import html
import re
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"


def fetch_description(url: str) -> str | None:
    """Fetch description from HTML meta tags."""
    if not url or not url.startswith("http"):
        return None
    headers = {"User-Agent": USER_AGENT}
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=5) as resp:
            # 只读前 128KB 即可覆盖 HTML head 中的 meta 标签
            raw = resp.read(131072)
            text = raw.decode("utf-8", errors="ignore")

            # 1. 寻找 og:description
            m = re.findall(r'<meta\s+property=["\']og:description["\']\s+content=["\'](.*?)["\']', text, re.I | re.S)
            if not m:
                # 2. 寻找 name="description"
                m = re.findall(r'<meta\s+name=["\']description["\']\s+content=["\'](.*?)["\']', text, re.I | re.S)

            if m:
                desc = html.unescape(m[0].strip())
                # 过滤明显无意义或占位符
                if len(desc) > 15 and not re.match(r'^(watch|download|free preview)\b', desc, re.I):
                    return desc
                elif len(desc) > 30:
                    return desc
    except Exception:
        return None
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Backfill missing official scene descriptions")
    parser.add_argument("--concurrency", type=int, default=10, help="Concurrent workers")
    parser.add_argument("--limit", type=int, default=0, help="Max scenes to process (0 = all)")
    args = parser.parse_args()

    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    # 查出所有 description 为空且有 url 的 Mike 场景
    cur.execute("""
        SELECT id, studio_id, title, url
        FROM scenes
        WHERE (description IS NULL OR trim(description) = '')
          AND url IS NOT NULL AND url != ''
          AND (
            studio_id IN ('swallowed', 'trueanal', 'nympho', 'allanal', 'analonly')
            OR (
                studio_id = 'evilangel' AND (
                    lower(series) LIKE '%meat holes%' OR lower(series) LIKE '%wet food%' OR
                    lower(series) LIKE '%gag factor%' OR lower(series) LIKE '%slutty and slurpy%' OR
                    lower(series) LIKE '%ass worship%' OR lower(series) LIKE '%blowjob fridays%' OR
                    lower(series) LIKE '%pov junkie%' OR lower(all_actors_json) LIKE '%adriano%'
                )
            )
          )
    """)
    missing_scenes = cur.fetchall()
    print(f"待补齐官方简介的场景数: {len(missing_scenes)}")

    if args.limit > 0:
        missing_scenes = missing_scenes[:args.limit]

    if not missing_scenes:
        print("所有目标场景官方简介均已就绪，无需补齐。")
        return 0

    success_count = 0
    start_time = time.time()
    batch = []

    def commit_batch(b):
        if not b:
            return
        c_batch = conn.cursor()
        c_batch.executemany("UPDATE scenes SET description = ? WHERE id = ?", b)
        conn.commit()

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as executor:
        future_map = {
            executor.submit(fetch_description, url): (s_id, url)
            for s_id, st_id, title, url in missing_scenes
        }

        for future in concurrent.futures.as_completed(future_map):
            s_id, url = future_map[future]
            desc = future.result()
            if desc:
                batch.append((desc, s_id))
                success_count += 1
                if len(batch) >= 25:
                    commit_batch(batch)
                    batch.clear()
                    print(f"已回填 {success_count}/{len(missing_scenes)} 条简介... ({time.time() - start_time:.1f}s)")

    if batch:
        commit_batch(batch)

    print(f"\n官方简介回填完毕！成功回填: {success_count}/{len(missing_scenes)}, 耗时: {time.time() - start_time:.1f}s")
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
