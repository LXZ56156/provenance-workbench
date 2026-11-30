#!/usr/bin/env python3
"""PervCity stream-and-save preview harvester and catalog synchronizer.

Crawls PervCity category/update pages, extracts fresh signed CDN image URLs,
and immediately downloads the high-res images to disk in a single stream pipeline,
bypassing HTTP 410 expiration. Automatically synchronizes scenes and previews tables.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import datetime
import hashlib
import io
import json
import re
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path
from bs4 import BeautifulSoup
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"


def fetch_image_stream(scene_id: str, url: str) -> dict | None:
    """Download single fresh preview image, verify with Pillow, and compute hash."""
    headers = {
        "User-Agent": USER_AGENT,
        "Referer": "https://pervcity.com/",
    }
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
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
            out_rel = f"data/previews/pervcity/{sha[:2]}/{sha}.{ext}"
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
        return None


def fetch_page_html(page_num: int) -> str | None:
    url = f"https://pervcity.com/categories/updates_{page_num}_d.html"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                if resp.status == 200:
                    return resp.read().decode("utf-8", errors="ignore")
        except Exception:
            time.sleep(1)
    return None


def parse_page_cards(html: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    blocks = soup.find_all("div", class_="videoBlock")
    cards = []
    for b in blocks:
        pic_div = b.find("div", class_="videoPic")
        if not pic_div:
            continue
        a = pic_div.find("a")
        if not a or not a.get("href"):
            continue
        href = a.get("href").strip()
        if not href.startswith("http"):
            href = f"https://pervcity.com/{href.lstrip('/')}"
        slug = href.split("/trailers/")[-1] if "/trailers/" in href else href.split("/")[-1]
        scene_id = f"pervcity:{hashlib.sha256(href.encode()).hexdigest()[:16]}"

        img = pic_div.find("img")
        preview_urls = []
        if img:
            for attr in ("src0_3x", "src0_2x", "src0_1x", "src"):
                val = img.get(attr)
                if val and val.startswith("http") and val not in preview_urls:
                    preview_urls.append(val)

        # 尝试提取标题与演员
        title = None
        models = []
        text_div = b.find("div", class_="videoText") or b
        p_title = text_div.find("p", class_="profileText")
        if p_title:
            title = p_title.get_text(strip=True)
        if not title:
            title = slug.replace(".html", "").replace("-", " ")

        cards.append({
            "scene_id": scene_id,
            "url": href,
            "slug": slug,
            "title": title,
            "models": models,
            "preview_urls": preview_urls,
        })
    return cards


def main() -> int:
    parser = argparse.ArgumentParser(description="PervCity stream-and-save preview harvester")
    parser.add_argument("--max-pages", type=int, default=35, help="Number of pages to crawl (default 35, use 135 for all)")
    parser.add_argument("--all", action="store_true", help="Crawl all 133+ pages")
    parser.add_argument("--concurrency", type=int, default=10, help="Image download concurrency (default 10)")
    args = parser.parse_args()

    max_pages = 135 if args.all else args.max_pages

    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    # 查出当前 pervcity 已有 ok preview 且文件存在的 scene_id
    cur.execute("""
        SELECT p.scene_id, p.path
        FROM previews p
        WHERE p.scene_id LIKE 'pervcity:%' AND p.status = 'ok' AND p.path IS NOT NULL
    """)
    existing_ok_scenes = set()
    for sid, p_path in cur.fetchall():
        if (ROOT / p_path).exists():
            existing_ok_scenes.add(sid)

    print(f"当前数据库中 PervCity 已有物理剧照场景数: {len(existing_ok_scenes)}")
    print(f"准备流式抓取并落盘: 1 ~ {max_pages} 页...")

    total_downloaded = 0
    total_scenes_updated = 0
    start_time = time.time()

    executor = concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency)

    try:
        for page in range(1, max_pages + 1):
            p_start = time.time()
            html = fetch_page_html(page)
            if not html:
                print(f"[Page {page:3d}/{max_pages}] 获取失败，跳过。")
                continue

            cards = parse_page_cards(html)
            if not cards:
                print(f"[Page {page:3d}/{max_pages}] 未解析到卡片，可能到达尾页。")
                break

            # 筛选出需要下载图片的场景
            download_tasks = []
            now_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()

            for c in cards:
                sid = c["scene_id"]
                # 更新或插入 scene 记录
                cur.execute("SELECT id FROM scenes WHERE id = ?", (sid,))
                exists = cur.fetchone()
                cand_json = json.dumps(c["preview_urls"])

                if exists:
                    cur.execute("""
                        UPDATE scenes 
                        SET preview_candidates_json = ?
                        WHERE id = ?
                    """, (cand_json, sid))
                else:
                    cur.execute("""
                        INSERT INTO scenes (
                            id, studio_id, url, slug, title, preview_candidates_json, fetched_at_utc
                        ) VALUES (?, 'pervcity', ?, ?, ?, ?, ?)
                    """, (sid, c["url"], c["slug"], c["title"], cand_json, now_utc))
                total_scenes_updated += 1

                # 如果本地还没有这张剧照，立即加入流式下载
                if sid not in existing_ok_scenes and c["preview_urls"]:
                    best_url = c["preview_urls"][0]
                    download_tasks.append((sid, best_url))

            conn.commit()

            # 并发执行本页的流式下载
            page_downloaded = 0
            if download_tasks:
                futures = {
                    executor.submit(fetch_image_stream, sid, u): (sid, u)
                    for sid, u in download_tasks
                }
                for f in concurrent.futures.as_completed(futures):
                    res = f.result()
                    if res:
                        cur.execute("""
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
                        """, res)
                        existing_ok_scenes.add(res["scene_id"])
                        page_downloaded += 1
                        total_downloaded += 1
                conn.commit()

            p_elapsed = time.time() - p_start
            print(f"[Page {page:3d}/{max_pages}] 解析 {len(cards)} 部 | 本页新下剧照: {page_downloaded:2d} | 耗时: {p_elapsed:.1f}s | 累计新下: {total_downloaded}")

    finally:
        executor.shutdown(wait=True)

    # 更新 config/studios.json 中的 preview 配置
    studios_json_path = ROOT / "config" / "studios.json"
    if studios_json_path.exists():
        try:
            with open(studios_json_path, "r", encoding="utf-8") as f:
                studios_cfg = json.load(f)
            updated = False
            for s in studios_cfg.get("studios", []):
                if s.get("id") == "pervcity":
                    prev = s.setdefault("preview", {})
                    prev["enabled"] = True
                    prev.pop("blocked_reason", None)
                    prev.pop("resume_condition", None)
                    prev["last_stream_harvest_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
                    updated = True
                    break
            if updated:
                with open(studios_json_path, "w", encoding="utf-8") as f:
                    json.dump(studios_cfg, f, indent=2, ensure_ascii=False)
                print("\n[配置更新] 已成功将 config/studios.json 中 PervCity 的 preview.enabled 设为 true 并清除阻断状态！")
        except Exception as e:
            print(f"更新 studios.json 异常: {e}")

    # 最终回读台账
    cur.execute("SELECT count(*) FROM scenes WHERE studio_id = 'pervcity'")
    final_total_scenes = cur.fetchone()[0]
    cur.execute("""
        SELECT count(distinct p.scene_id)
        FROM previews p
        JOIN scenes s ON s.id = p.scene_id
        WHERE s.studio_id = 'pervcity' AND p.status = 'ok' AND p.path IS NOT NULL
    """)
    final_with_previews = cur.fetchone()[0]
    pct = (final_with_previews / final_total_scenes * 100) if final_total_scenes > 0 else 0

    print("\n==========================================")
    print("PervCity 即抓即存流式落盘完成！")
    print(f"本次新下载落盘剧照数: {total_downloaded}")
    print(f"PervCity 总场景数: {final_total_scenes}")
    print(f"本地具备剧照场景数: {final_with_previews}")
    print(f"最新本地剧照覆盖率: {pct:.2f}%")
    print(f"总耗时: {time.time() - start_time:.1f}s")
    print("==========================================")

    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
