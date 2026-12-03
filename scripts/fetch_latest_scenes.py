#!/usr/bin/env python3
"""Incremental fetcher for latest Mike Adriano studio scenes across all 10 studios.

Supports unified adapters for:
  - mjedge (5): trueanal, swallowed, nympho, allanal, analonly
  - pervcity: streaming fetch & immediate preview persistence (prevents HTTP 410)
  - evilangel: public Algolia latest scenes filtered via mike_catalog_filter + Gamma CDN previews
  - bangbros: public video index filtered for Mike Adriano + media-public previews
  - dirtyauditions: public /scenes (with sitemap fallback) & deduplication against mjedge slugs
  - julesjordan: public MikeAdriano model/search pages + high-res thumbs
"""
from __future__ import annotations

import argparse
import hashlib
import html
import io
import json
import re
import sqlite3
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts" / "lib") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts" / "lib"))

from mike_catalog_filter import is_mike_scene  # noqa: E402

try:
    from bs4 import BeautifulSoup
except ImportError:
    BeautifulSoup = None

try:
    from PIL import Image
except ImportError:
    Image = None

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

MJEDGE_URLS = {
    "trueanal": "https://tour.trueanal.com/scenes",
    "swallowed": "https://tour.swallowed.com/scenes",
    "nympho": "https://tour.nympho.com/scenes",
    "allanal": "https://tour.allanal.com/scenes",
    "analonly": "https://tour.analonly.com/scenes",
}

ALL_STUDIOS = [
    "trueanal",
    "swallowed",
    "nympho",
    "allanal",
    "analonly",
    "pervcity",
    "evilangel",
    "bangbros",
    "dirtyauditions",
    "julesjordan",
]

STUDIO_META = {
    "trueanal": ("TrueAnal", "https://tour.trueanal.com/scenes", "tour_scenes"),
    "allanal": ("AllAnal", "https://tour.allanal.com/scenes", "tour_scenes"),
    "analonly": ("AnalOnly", "https://tour.analonly.com/scenes", "tour_scenes"),
    "nympho": ("Nympho", "https://tour.nympho.com/scenes", "tour_scenes"),
    "swallowed": ("Swallowed", "https://tour.swallowed.com/scenes", "tour_scenes"),
    "pervcity": ("PervCity", "https://pervcity.com/categories/updates_1_d.html", "category_pages"),
    "evilangel": ("Evil Angel", "https://www.evilangel.com/en/videos", "algolia_public_index"),
    "bangbros": ("Bang Bros", "https://bangbros.com/videos", "video_index_pages"),
    "dirtyauditions": ("Dirty Auditions", "https://dirtyauditions.com/scenes", "public_sitemap"),
    "julesjordan": ("Jules Jordan Video", "https://www.julesjordan.com/trial/models/MikeAdriano.html", "model_scenes"),
}


def sha256_hex(val: str) -> str:
    return hashlib.sha256(val.encode("utf-8")).hexdigest()


def scene_id_for(studio_id: str, url: str) -> str:
    return f"{studio_id}:{sha256_hex(url)[:16]}"


def default_http_get(url: str, timeout: int = 8, headers: dict | None = None) -> bytes:
    req_headers = {"User-Agent": USER_AGENT}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def default_http_post_json(url: str, payload: dict, timeout: int = 10, headers: dict | None = None) -> dict:
    req_headers = {"User-Agent": USER_AGENT, "Content-Type": "application/json", "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=req_headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="ignore"))


def fetch_html(url: str, timeout: int = 8, http_get=default_http_get, headers: dict | None = None) -> str:
    return http_get(url, timeout=timeout, headers=headers).decode("utf-8", errors="ignore")


def normalize_date(raw_date: str | None) -> str | None:
    if not raw_date:
        return None
    val = str(raw_date).strip()
    m = re.match(r"^(\d{4})[/-](\d{1,2})[/-](\d{1,2})", val)
    if m:
        return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m_mdy = re.match(r"^(\d{1,2})-(\d{1,2})-(\d{4})$", val)
    if m_mdy:
        return f"{m_mdy.group(3)}-{int(m_mdy.group(1)):02d}-{int(m_mdy.group(2)):02d}"
    months = {
        "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
        "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12,
        "jan": 1, "feb": 2, "mar": 3, "apr": 4, "jun": 6, "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
    }
    m_eng = re.search(r"(\d+)(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})", val)
    if m_eng:
        d = int(m_eng.group(1))
        mon = months.get(m_eng.group(2).lower())
        y = int(m_eng.group(3))
        if mon:
            return f"{y:04d}-{mon:02d}-{d:02d}"
    m_us = re.search(r"([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})", val)
    if m_us:
        mon = months.get(m_us.group(1).lower())
        d = int(m_us.group(2))
        y = int(m_us.group(3))
        if mon:
            return f"{y:04d}-{mon:02d}-{d:02d}"
    return val


def seconds_to_runtime(seconds) -> str | None:
    try:
        total = int(float(seconds))
    except (TypeError, ValueError):
        return None
    if total <= 0:
        return None
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


SYNDICATED_TITLE_SUFFIX_RE = re.compile(r"\s+-\s+(allanal|analonly|nympho|swallowed|trueanal)\s*$", re.I)
SYNDICATED_SLUG_SUFFIX_RE = re.compile(r"-(allanal|analonly|nympho|swallowed|trueanal)$", re.I)


def detect_syndicated_studio(studio_id: str, title: str | None, slug: str | None) -> str | None:
    """Detect cross-site syndicated reposts like '... - ALLANAL' hosted on analonly."""
    sid = (studio_id or "").strip().lower()
    m_title = SYNDICATED_TITLE_SUFFIX_RE.search(str(title or "").strip())
    if m_title:
        tag = m_title.group(1).lower()
        if tag != sid:
            return tag
    m_slug = SYNDICATED_SLUG_SUFFIX_RE.search(str(slug or "").strip())
    if m_slug:
        tag = m_slug.group(1).lower()
        if tag != sid:
            return tag
    return None


def clean_scene_title(raw_title: str | None, slug: str) -> str:
    nav_placeholders = {"our scenes", "scenes", "view all", "all scenes"}
    if not raw_title or raw_title.strip().lower() in nav_placeholders:
        clean_slug = re.sub(r"-(?:allanal|analonly|nympho|swallowed|trueanal)$", "", slug or "", flags=re.I)
        return clean_slug.replace("-", " ").title()
    return raw_title.strip()


def extract_model_names(raw_models) -> list[str]:
    if not raw_models:
        return []
    result = []
    for item in raw_models:
        if isinstance(item, dict):
            name = item.get("name") or item.get("model") or item.get("actor")
            if name and isinstance(name, str) and name.strip():
                result.append(name.strip())
        elif isinstance(item, str) and item.strip():
            result.append(item.strip())
    return list(dict.fromkeys(result))


_PERFORMERS_CACHE = None


def get_known_performers(conn: sqlite3.Connection) -> list[str]:
    global _PERFORMERS_CACHE
    if _PERFORMERS_CACHE is not None:
        return _PERFORMERS_CACHE
    cur = conn.cursor()
    try:
        rows = cur.execute("SELECT name FROM performers WHERE LENGTH(name) >= 4").fetchall()
        names = [r[0].strip() for r in rows if r[0] and len(r[0].strip().split()) >= 2]
        names.sort(key=lambda x: -len(x))
        _PERFORMERS_CACHE = names
    except Exception:
        _PERFORMERS_CACHE = []
    return _PERFORMERS_CACHE


def extract_performers_fallback(title: str, slug: str, desc: str | None, conn: sqlite3.Connection) -> list[str]:
    known = get_known_performers(conn)
    text = f"{title} {(slug or '').replace('-', ' ')} {desc or ''}"
    text_lower = text.lower()
    matched = []
    for name in known:
        pattern = r"\b" + re.escape(name.lower()) + r"\b"
        if re.search(pattern, text_lower):
            if not any(name.lower() in other.lower() for other in matched):
                matched.append(name)
    return matched


def ensure_studio_row(conn: sqlite3.Connection, studio_id: str):
    name, source_url, source_kind = STUDIO_META.get(studio_id, (studio_id, "", "incremental"))
    now_iso = datetime.now(timezone.utc).isoformat()
    conn.execute("""
        INSERT OR IGNORE INTO studios (
            id, name, priority, enabled, catalog_path, source_url, source_kind,
            config_json, source_sha256, scene_count, imported_at_utc
        ) VALUES (?, ?, 50, 1, ?, ?, ?, '{}', 'incremental', 0, ?)
    """, (studio_id, name, f"research/catalogs/{studio_id}.json", source_url, source_kind, now_iso))


def link_scene_performers(scene_id: str, models: list[str], conn: sqlite3.Connection):
    if not models:
        return
    cur = conn.cursor()
    for name in models:
        clean_name = name.strip()
        if not clean_name:
            continue
        cur.execute("SELECT id FROM performers WHERE LOWER(name) = LOWER(?)", (clean_name,))
        row = cur.fetchone()
        if row:
            p_id = row[0]
        else:
            p_slug = re.sub(r"[^a-z0-9]+", "-", clean_name.lower()).strip("-")
            p_id = f"performer:{p_slug}"
            cur.execute("INSERT OR IGNORE INTO performers (id, name) VALUES (?, ?)", (p_id, clean_name))
        cur.execute(
            "INSERT OR IGNORE INTO scene_performers (scene_id, performer_id, role) VALUES (?, ?, 'performer')",
            (scene_id, p_id),
        )


def download_preview_image(
    url: str,
    studio_id: str,
    scene_id: str,
    conn: sqlite3.Connection,
    http_get=default_http_get,
    referer: str | None = None,
    preview_root: Path | None = None,
) -> str | None:
    """Download preview image to data/previews and register in previews table."""
    try:
        headers = {"Referer": referer} if referer else None
        content = http_get(url, timeout=10, headers=headers)
        if len(content) < 2048:
            return None
        width, height = 1280, 720
        ext = "jpg"
        content_type = "image/jpeg"
        if Image is not None:
            try:
                img = Image.open(io.BytesIO(content))
                width, height = img.size
                fmt = (img.format or "JPEG").lower()
                ext = "jpg" if fmt in ("jpeg", "jpg") else fmt
                content_type = f"image/{fmt}"
            except Exception:
                return None
        sha = hashlib.sha256(content).hexdigest()
        sub = sha[:2]
        base_dir = preview_root or (ROOT / "data" / "previews")
        dest_dir = base_dir / studio_id / sub
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest_file = dest_dir / f"{sha}.{ext}"
        if not dest_file.exists():
            dest_file.write_bytes(content)

        try:
            rel_path = dest_file.relative_to(ROOT).as_posix()
        except ValueError:
            rel_path = f"data/previews/{studio_id}/{sub}/{sha}.{ext}"

        p_id = f"preview:{studio_id}:{scene_id.split(':')[-1]}:{sha[:12]}"
        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute("""
            INSERT INTO previews (
                id, scene_id, url, source_url, path, sha256, bytes,
                width, height, content_type, status, http_status, attempts, fetched_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 200, 1, ?)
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
        """, (p_id, scene_id, url, url, rel_path, sha, len(content), width, height, content_type, now_iso))
        return rel_path
    except Exception as e:
        print(f"    [预览图下载跳过] {e}")
        return None


# ---------------------------------------------------------------------------
# Adapter 1: mjedge 5 sites (trueanal, swallowed, nympho, allanal, analonly)
# ---------------------------------------------------------------------------

def parse_mjedge_scene_detail(url: str, slug: str = "", http_get=default_http_get) -> dict:
    try:
        page_html = fetch_html(url, timeout=8, http_get=http_get)
    except Exception:
        return {}

    next_match = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page_html, re.S)
    if next_match:
        try:
            data = json.loads(next_match.group(1))
            content = data.get("props", {}).get("pageProps", {}).get("content", {})
            if content:
                desc = content.get("description") or None
                publish_date = normalize_date(content.get("publish_date") or content.get("filmed_date"))
                previews = content.get("extra_thumbnails") or []
                raw_models = content.get("models") or content.get("actors") or content.get("performers") or []
                actors = extract_model_names(raw_models)
                raw_title = content.get("title")
                title = clean_scene_title(raw_title, slug) if raw_title else None
                return {
                    "title": title,
                    "description": desc,
                    "preview_images": previews[:12],
                    "detail_date": publish_date,
                    "actors": actors,
                }
        except Exception:
            pass

    desc = None
    og = re.findall(r'<meta\s+property=["\']og:description["\']\s+content=["\'](.*?)["\']', page_html, re.I | re.S)
    if not og:
        og = re.findall(r'<meta\s+name=["\']description["\']\s+content=["\'](.*?)["\']', page_html, re.I | re.S)
    if og:
        desc = html.unescape(og[0].strip())

    imgs = re.findall(r'<img[^>]+src=["\']([^"\']+\.(?:jpg|jpeg|webp))["\']', page_html, re.I)
    valid_imgs = [src for src in imgs if not any(x in src.lower() for x in ("logo", "favicon", "icon", "banner"))]
    seen_img = set()
    previews = []
    for img_url in valid_imgs:
        if img_url.startswith("//"):
            img_url = "https:" + img_url
        if img_url not in seen_img and img_url.startswith("http"):
            seen_img.add(img_url)
            previews.append(img_url)

    dates = re.findall(r'(\d+(?:st|nd|rd|th)\s+[A-Za-z]+\s+\d{4})', page_html)
    date_val = normalize_date(dates[0]) if dates else None
    models_raw = re.findall(r'href=["\'](?:/models|/actors)/([^"\'?#]+)["\'][^>]*>([^<]+)</a>', page_html, re.I)
    actors = [html.unescape(m[1].strip()) for m in models_raw if m[1].strip()]
    return {
        "title": None,
        "description": desc,
        "preview_images": previews[:8],
        "detail_date": date_val,
        "actors": list(dict.fromkeys(actors)),
    }


def parse_tour_scenes_page(studio_id: str, page_num: int = 1, http_get=default_http_get) -> list[dict]:
    base_url = MJEDGE_URLS[studio_id]
    url = f"{base_url}?page={page_num}" if page_num > 1 else base_url
    try:
        page_html = fetch_html(url, timeout=8, http_get=http_get)
    except Exception as e:
        print(f"[{studio_id}] 抓取第 {page_num} 页失败: {e}")
        return []

    origin = re.match(r"(https?://[^/]+)", base_url).group(1)
    next_match = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page_html, re.S)
    if next_match:
        try:
            data = json.loads(next_match.group(1))
            contents = data.get("props", {}).get("pageProps", {}).get("contents", {})
            items = contents.get("data", []) if isinstance(contents, dict) else []
            if items:
                parsed_list = []
                for item in items:
                    slug = item.get("slug")
                    if not slug:
                        continue
                    full_url = f"{origin}/scenes/{slug}"
                    title = clean_scene_title(item.get("title"), slug)
                    pub_date = normalize_date(item.get("publish_date") or item.get("filmed_date"))
                    raw_models = item.get("models") or item.get("actors") or item.get("performers") or []
                    actors = extract_model_names(raw_models)
                    parsed_list.append({
                        "studio_id": studio_id,
                        "url": full_url,
                        "slug": slug,
                        "title": title,
                        "models": actors,
                        "date": pub_date,
                        "runtime": item.get("duration"),
                        "description": item.get("description"),
                        "extra_thumbnails": item.get("extra_thumbnails") or [],
                        "referer": origin + "/",
                    })
                return parsed_list
        except Exception as e:
            print(f"[{studio_id}] __NEXT_DATA__ 解析异常，回退 HTML 正则: {e}")

    results = []
    scene_links = re.findall(r'href=["\'](/scenes/([^"\'?#]+))["\']', page_html)
    seen_hrefs = set()
    for href, slug in scene_links:
        if slug in seen_hrefs or len(slug) < 3 or slug in ("all", "popular", "top-rated"):
            continue
        seen_hrefs.add(slug)
        full_url = f"{origin}/scenes/{slug}"
        idx = page_html.find(href)
        chunk = page_html[max(0, idx - 200):min(len(page_html), idx + 800)] if idx != -1 else ""
        t_match = re.findall(r'title=["\']([^"\']+)["\']', chunk) or re.findall(r'<h\d[^>]*>([^<]+)</h\d>', chunk)
        title = clean_scene_title(html.unescape(t_match[0].strip()) if t_match else None, slug)
        models_raw = re.findall(r'href=["\'](?:/models|/actors)/([^"\'?#]+)["\'][^>]*>([^<]+)</a>', chunk, re.I)
        models = [html.unescape(m[1].strip()) for m in models_raw if m[1].strip()]
        dates = re.findall(r'(\d+(?:st|nd|rd|th)\s+[A-Za-z]+\s+\d{4})', chunk)
        runtimes = re.findall(r'(\d{1,3}:\d{2}(?::\d{2})?)', chunk)
        results.append({
            "studio_id": studio_id,
            "url": full_url,
            "slug": slug,
            "title": title,
            "models": list(dict.fromkeys(models)),
            "date": normalize_date(dates[0]) if dates else None,
            "runtime": runtimes[0] if runtimes else None,
            "description": None,
            "extra_thumbnails": [],
            "referer": origin + "/",
        })
    return results


# ---------------------------------------------------------------------------
# Adapter 2: PervCity (streaming signed CDN previews)
# ---------------------------------------------------------------------------

def parse_pervcity_page(page_num: int = 1, http_get=default_http_get) -> list[dict]:
    url = f"https://pervcity.com/categories/updates_{page_num}_d.html"
    try:
        page_html = fetch_html(url, timeout=10, http_get=http_get)
    except Exception as e:
        print(f"[pervcity] 抓取第 {page_num} 页失败: {e}")
        return []

    cards = []
    if BeautifulSoup is not None:
        soup = BeautifulSoup(page_html, "html.parser")
        blocks = soup.find_all("div", class_="videoBlock")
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
            slug = slug.replace(".html", "")
            img = pic_div.find("img")
            preview_urls = []
            if img:
                for attr in ("src0_3x", "src0_2x", "src0_1x", "src"):
                    val = img.get(attr)
                    if val and val.startswith("http") and val not in preview_urls:
                        preview_urls.append(val)
            title = None
            models = []
            text_div = b.find("div", class_="videoText") or b
            p_title = text_div.find("p", class_="profileText") or text_div.find("h3")
            if p_title:
                title = p_title.get_text(" ", strip=True)
            if not title and a.get("title"):
                title = a.get("title").strip()
            if not title:
                title = slug.replace("-", " ")
            for m_link in text_div.find_all("a", href=re.compile(r"/models/", re.I)):
                m_name = m_link.get_text(" ", strip=True)
                if m_name and m_name not in models:
                    models.append(m_name)
            date_text = None
            date_el = text_div.find(class_=re.compile(r"date|videoDate", re.I))
            if date_el:
                date_text = normalize_date(date_el.get_text(" ", strip=True))
            cards.append({
                "studio_id": "pervcity",
                "url": href,
                "slug": slug,
                "title": title,
                "models": models,
                "date": date_text,
                "runtime": None,
                "description": None,
                "extra_thumbnails": preview_urls,
                "referer": "https://pervcity.com/",
            })
        return cards

    # Regex fallback if bs4 unavailable
    for m in re.finditer(r'<div[^>]+class="[^"]*videoBlock[^"]*"[^>]*>(.*?)</div>\s*</div>', page_html, re.S):
        block = m.group(1)
        href_m = re.search(r'href=["\']([^"\']*trailers/[^"\']+\.html)["\']', block, re.I)
        if not href_m:
            continue
        href = href_m.group(1)
        if not href.startswith("http"):
            href = f"https://pervcity.com/{href.lstrip('/')}"
        slug = href.split("/trailers/")[-1].replace(".html", "")
        imgs = re.findall(r'(?:src0_3x|src0_2x|src)=["\'](https?://[^"\']+)["\']', block, re.I)
        title_m = re.search(r'class="profileText"[^>]*>([^<]+)<', block)
        title = html.unescape(title_m.group(1).strip()) if title_m else slug.replace("-", " ")
        cards.append({
            "studio_id": "pervcity",
            "url": href,
            "slug": slug,
            "title": title,
            "models": [],
            "date": None,
            "runtime": None,
            "description": None,
            "extra_thumbnails": list(dict.fromkeys(imgs)),
            "referer": "https://pervcity.com/",
        })
    return cards


def fetch_pervcity_detail(url: str, http_get=default_http_get) -> dict:
    try:
        page_html = fetch_html(url, timeout=8, http_get=http_get, headers={"Referer": "https://pervcity.com/"})
    except Exception:
        return {}
    desc = None
    m_desc = re.search(r'<div[^>]+class="[^"]*trailerInfo[^"]*"[^>]*>(.*?)</div>', page_html, re.S | re.I)
    if not m_desc:
        m_desc = re.search(r'<meta\s+(?:property|name)=["\'](?:og:)?description["\']\s+content=["\']([^"\']+)["\']', page_html, re.I)
        if m_desc:
            desc = html.unescape(m_desc.group(1).strip())
    else:
        desc = re.sub(r"<[^>]+>", " ", m_desc.group(1))
        desc = html.unescape(re.sub(r"\s+", " ", desc).strip())
    models = re.findall(r'href=["\'][^"\']*/models/[^"\']+["\'][^>]*>([^<]+)</a>', page_html, re.I)
    date_m = re.search(r'(\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2})', page_html)
    imgs = re.findall(r'(?:src0_3x|src0_2x|src)=["\'](https?://[^"\']+\.(?:jpg|jpeg|webp))["\']', page_html, re.I)
    return {
        "description": desc,
        "actors": list(dict.fromkeys(html.unescape(x.strip()) for x in models if x.strip())),
        "detail_date": normalize_date(date_m.group(1)) if date_m else None,
        "preview_images": list(dict.fromkeys(imgs))[:8],
    }


# ---------------------------------------------------------------------------
# Adapter 3: Evil Angel (Algolia public index + Mike filter + Gamma CDN)
# ---------------------------------------------------------------------------

def parse_evilangel_algolia_config(page_html: str) -> dict | None:
    app_id = re.search(r'"applicationID"\s*:\s*"([^"]+)"', page_html)
    api_key = re.search(r'"apiKey"\s*:\s*"([^"]+)"', page_html)
    idx_m = re.search(r'"searchIndex"\s*:\s*"([^"]+)"[^}]*"title"\s*:\s*"Videos"', page_html)
    if not idx_m:
        idx_m = re.search(r'"searchIndex"\s*:\s*"(all_scenes[^"]*)"', page_html)
    if not app_id or not api_key:
        return None
    return {
        "application_id": app_id.group(1),
        "api_key": api_key.group(1),
        "index": idx_m.group(1) if idx_m else "all_scenes_latest_desc",
    }


def build_evilangel_preview_urls(pictures) -> list[str]:
    base = "https://transform.gammacdn.com/movies"
    if not isinstance(pictures, dict):
        return []
    candidates = [
        pictures.get("1920x1080"),
        pictures.get("resized"),
        (pictures.get("nsfw") or {}).get("top", {}).get("1920x1080") if isinstance(pictures.get("nsfw"), dict) else None,
        (pictures.get("nsfw") or {}).get("top", {}).get("resized") if isinstance(pictures.get("nsfw"), dict) else None,
    ]
    urls = []
    for rel in candidates:
        if isinstance(rel, str) and rel.strip():
            raw = rel.strip()
            if raw.startswith("http"):
                u = raw
            elif raw.startswith("/"):
                u = f"{base}{raw}"
            else:
                u = f"{base}/{raw}"
            if u not in urls:
                urls.append(u)
    return urls


def fetch_evilangel_latest(pages: int = 1, http_get=default_http_get, http_post_json=default_http_post_json) -> list[dict]:
    try:
        page_html = fetch_html("https://www.evilangel.com/en/videos", timeout=10, http_get=http_get)
    except Exception as e:
        print(f"[evilangel] 无法拉取配置页: {e}")
        return []
    cfg = parse_evilangel_algolia_config(page_html)
    if not cfg:
        print("[evilangel] 未能从页面提取 Algolia 配置")
        return []

    index_name = "all_scenes_latest_desc"
    endpoint = f"https://{cfg['application_id']}-dsn.algolia.net/1/indexes/{index_name}/query"
    algolia_headers = {
        "x-algolia-application-id": cfg["application_id"],
        "x-algolia-api-key": cfg["api_key"],
        "origin": "https://www.evilangel.com",
        "referer": "https://www.evilangel.com/",
    }
    attrs = [
        "clip_id", "title", "description", "length", "release_date", "movie_id",
        "movie_title", "serie_name", "studio_name", "sitename", "url_title",
        "segment", "actors", "female_actors", "pictures", "objectID",
        "compilation", "upcoming", "availableOnSite",
    ]
    queries_to_run = [
        {"query": "", "hitsPerPage": 200, "page": p, "attributesToRetrieve": attrs}
        for p in range(max(1, pages))
    ]
    queries_to_run.append({"query": "Mike Adriano", "hitsPerPage": 50, "page": 0, "attributesToRetrieve": attrs})
    results = []
    seen_clip_urls = set()
    for payload in queries_to_run:
        try:
            resp = http_post_json(endpoint, payload, timeout=12, headers=algolia_headers)
        except Exception as e:
            if index_name != cfg["index"]:
                try:
                    fallback_ep = f"https://{cfg['application_id']}-dsn.algolia.net/1/indexes/{cfg['index']}/query"
                    resp = http_post_json(fallback_ep, payload, timeout=12, headers=algolia_headers)
                except Exception as e2:
                    print(f"[evilangel] Algolia 查询失败: {e2}")
                    continue
            else:
                print(f"[evilangel] Algolia 查询失败: {e}")
                continue

        hits = resp.get("hits") if "hits" in resp else ((resp.get("results") or [{}])[0].get("hits") or [])
        if not hits:
            continue
        for hit in hits:
            if str(hit.get("compilation") or "0") == "1" or str(hit.get("upcoming") or "0") == "1":
                continue
            clip_id = hit.get("clip_id")
            url_title = str(hit.get("url_title") or "").strip()
            segment = str(hit.get("segment") or "evilangel").strip()
            if not clip_id or not url_title:
                continue
            female = extract_model_names(hit.get("female_actors") or [])
            all_actors = extract_model_names(hit.get("actors") or [])
            combined_actors = list(dict.fromkeys([*female, *all_actors]))
            series = hit.get("serie_name") or ""
            title = str(hit.get("title") or url_title.replace("-", " ")).strip()
            movie_title = hit.get("movie_title") or ""
            desc = hit.get("description") or ""
            if not is_mike_scene("evilangel", series, title, json.dumps(combined_actors), movie_title, desc):
                continue
            url = f"https://www.evilangel.com/en/video/{segment}/{url_title}/{clip_id}"
            if url in seen_clip_urls:
                continue
            seen_clip_urls.add(url)
            previews = build_evilangel_preview_urls(hit.get("pictures"))
            runtime_sec = hit.get("length")
            results.append({
                "studio_id": "evilangel",
                "url": url,
                "slug": url_title,
                "title": title,
                "models": female or combined_actors,
                "all_actors": combined_actors,
                "date": normalize_date(hit.get("release_date")),
                "runtime": seconds_to_runtime(runtime_sec),
                "runtime_seconds": int(runtime_sec) if str(runtime_sec or "").isdigit() else None,
                "description": str(desc)[:1200],
                "movie_title": movie_title or None,
                "series": series or None,
                "clip_id": str(clip_id),
                "object_id": str(hit.get("objectID") or "") or None,
                "movie_id": str(hit.get("movie_id") or "") or None,
                "extra_thumbnails": previews,
                "referer": "https://www.evilangel.com/",
            })
    return results


# ---------------------------------------------------------------------------
# Adapter 4: BangBros (Mike Adriano filtered)
# ---------------------------------------------------------------------------

def parse_bangbros_page(page_num: int = 1, http_get=default_http_get) -> list[dict]:
    url = "https://bangbros.com/videos" if page_num <= 1 else f"https://bangbros.com/videos/page/{page_num}/"
    try:
        page_html = fetch_html(url, timeout=10, http_get=http_get)
    except Exception as e:
        print(f"[bangbros] 抓取第 {page_num} 页失败: {e}")
        return []

    blocks = re.split(r'<div class="[^"]*e1vusg2z1[^"]*"', page_html)[1:]
    if not blocks:
        # Fallback: split by /video/ anchors
        blocks = re.split(r'(?=<a\s+href="/video/[^"]+")', page_html)[1:]
    results = []
    for block in blocks:
        anchor = re.search(r'<a\s+href="(/video/[^"]+)"[^>]*title="([^"]*)"', block)
        if not anchor:
            continue
        href = anchor.group(1)
        title = html.unescape(re.sub(r"\s+", " ", anchor.group(2)).strip())
        models = []
        for m in re.finditer(r'<a\s+href="/model/[^"]+"[^>]*>([^<]+)</a>', block):
            name = html.unescape(re.sub(r"\s+", " ", m.group(1)).strip().rstrip(","))
            if name and name not in models:
                models.append(name)
        if not any(m.lower() == "mike adriano" for m in models):
            continue
        date_m = re.search(r'<div class="font-alt-one[^"]*"[^>]*>([^<]+)</div>', block) or re.search(
            r'\b([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\b', block
        )
        date_val = normalize_date(date_m.group(1)) if date_m else None
        images = list(dict.fromkeys(re.findall(r'<img[^>]+src="(https://media-public[^"]+)"', block)))
        slug = href.split("/video/")[-1].split("?")[0].split("#")[0].strip("/")
        results.append({
            "studio_id": "bangbros",
            "url": f"https://bangbros.com{href}",
            "slug": slug,
            "title": title or slug.replace("-", " ").title(),
            "models": models,
            "date": date_val,
            "runtime": None,
            "description": None,
            "extra_thumbnails": images,
            "referer": "https://bangbros.com/",
        })
    return results


# ---------------------------------------------------------------------------
# Adapter 5: DirtyAuditions
# ---------------------------------------------------------------------------

def parse_dirtyauditions_page(page_num: int = 1, http_get=default_http_get) -> list[dict]:
    url = "https://dirtyauditions.com/scenes" if page_num <= 1 else f"https://dirtyauditions.com/scenes?page={page_num}"
    try:
        page_html = fetch_html(url, timeout=10, http_get=http_get)
    except Exception as e:
        print(f"[dirtyauditions] 抓取第 {page_num} 页失败: {e}")
        return []

    results = []
    seen = set()
    next_match = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', page_html, re.S)
    if next_match:
        try:
            data = json.loads(next_match.group(1))
            contents = data.get("props", {}).get("pageProps", {}).get("contents", {})
            items = contents.get("data", []) if isinstance(contents, dict) else []
            for item in items:
                slug = item.get("slug")
                if not slug or slug in seen:
                    continue
                seen.add(slug)
                results.append({
                    "studio_id": "dirtyauditions",
                    "url": f"https://dirtyauditions.com/scenes/{slug}",
                    "slug": slug,
                    "title": clean_scene_title(item.get("title"), slug),
                    "models": extract_model_names(item.get("models") or item.get("actors") or []),
                    "date": normalize_date(item.get("publish_date") or item.get("filmed_date")),
                    "runtime": item.get("duration"),
                    "description": item.get("description"),
                    "extra_thumbnails": item.get("extra_thumbnails") or [],
                    "referer": "https://dirtyauditions.com/",
                })
            if results:
                return results
        except Exception:
            pass

    for href, slug in re.findall(r'href=["\'](/scenes/([^"\'?#]+))["\']', page_html):
        if slug in seen or len(slug) < 3 or slug in ("all", "popular", "top-rated"):
            continue
        seen.add(slug)
        idx = page_html.find(href)
        chunk = page_html[max(0, idx - 200):min(len(page_html), idx + 900)] if idx != -1 else ""
        t_m = re.findall(r'title=["\']([^"\']+)["\']', chunk) or re.findall(r'<h\d[^>]*>([^<]+)</h\d>', chunk)
        title = clean_scene_title(html.unescape(t_m[0].strip()) if t_m else None, slug)
        models_raw = re.findall(r'href=["\'](?:/models|/actors)/([^"\'?#]+)["\'][^>]*>([^<]+)</a>', chunk, re.I)
        imgs = re.findall(r'<img[^>]+src=["\'](https?://[^"\']+\.(?:jpg|jpeg|webp))["\']', chunk, re.I)
        valid_imgs = [i for i in imgs if not any(x in i.lower() for x in ("logo", "favicon", "icon", "assets"))]
        results.append({
            "studio_id": "dirtyauditions",
            "url": f"https://dirtyauditions.com/scenes/{slug}",
            "slug": slug,
            "title": title,
            "models": list(dict.fromkeys(html.unescape(m[1].strip()) for m in models_raw if m[1].strip())),
            "date": None,
            "runtime": None,
            "description": None,
            "extra_thumbnails": list(dict.fromkeys(valid_imgs)),
            "referer": "https://dirtyauditions.com/",
        })
    return results


# ---------------------------------------------------------------------------
# Adapter 6: Jules Jordan (Mike Adriano dedicated)
# ---------------------------------------------------------------------------

def parse_julesjordan_latest(page_num: int = 1, http_get=default_http_get) -> list[dict]:
    urls = [
        "https://www.julesjordan.com/trial/models/MikeAdriano.html" if page_num <= 1
        else f"https://www.julesjordan.com/trial/models/MikeAdriano_{page_num}.html",
        f"https://www.julesjordan.com/trial/search.php?query=mike+adriano&page={page_num}",
    ]
    results = []
    seen = set()
    for list_url in urls:
        try:
            page_html = fetch_html(list_url, timeout=10, http_get=http_get)
        except Exception as e:
            print(f"[julesjordan] 抓取 {list_url} 失败: {e}")
            continue
        for match in re.finditer(r'href=["\'](https?://www\.julesjordan\.com/trial/scenes/[^"\']+_vids\.html|/trial/scenes/[^"\']+_vids\.html)["\']', page_html, re.I):
            raw_href = match.group(1)
            full_url = raw_href if raw_href.startswith("http") else f"https://www.julesjordan.com{raw_href}"
            if full_url in seen:
                continue
            seen.add(full_url)
            slug = full_url.rsplit("/", 1)[-1].replace("_vids.html", "").lower()
            idx = match.start()
            chunk = page_html[max(0, idx - 300):min(len(page_html), idx + 900)]
            t_m = re.search(r'title=["\']([^"\']+)["\']', chunk) or re.search(r'alt=["\']([^"\']+)["\']', chunk)
            title = html.unescape(t_m.group(1).strip()) if t_m else slug.replace("-", " ").title()
            models_raw = re.findall(r'href=["\'][^"\']*/trial/models/[^"\']+["\'][^>]*>([^<]+)</a>', chunk, re.I)
            models = list(dict.fromkeys(html.unescape(m.strip()) for m in models_raw if m.strip()))
            if "Mike Adriano" not in models:
                models.append("Mike Adriano")
            imgs = re.findall(r'(?:src|src0_3x|data-src)=["\'](https?://thumbs\.julesjordan\.com/[^"\']+)["\']', chunk, re.I)
            date_m = re.search(r'([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4}|\d{4}-\d{2}-\d{2})', chunk)
            results.append({
                "studio_id": "julesjordan",
                "url": full_url,
                "slug": slug,
                "title": title,
                "models": [m for m in models if m.lower() != "mike adriano"] or models,
                "all_actors": models,
                "date": normalize_date(date_m.group(1)) if date_m else None,
                "runtime": None,
                "description": None,
                "extra_thumbnails": list(dict.fromkeys(imgs)),
                "referer": "https://www.julesjordan.com/",
            })
        if results:
            break
    return results


def fetch_studio_page(studio_id: str, page_num: int, http_get=default_http_get, http_post_json=default_http_post_json) -> list[dict]:
    if studio_id in MJEDGE_URLS:
        return parse_tour_scenes_page(studio_id, page_num, http_get=http_get)
    if studio_id == "pervcity":
        return parse_pervcity_page(page_num, http_get=http_get)
    if studio_id == "evilangel":
        if page_num > 1:
            return []
        return fetch_evilangel_latest(pages=1, http_get=http_get, http_post_json=http_post_json)
    if studio_id == "bangbros":
        return parse_bangbros_page(page_num, http_get=http_get)
    if studio_id == "dirtyauditions":
        return parse_dirtyauditions_page(page_num, http_get=http_get)
    if studio_id == "julesjordan":
        return parse_julesjordan_latest(page_num, http_get=http_get)
    return []


# ---------------------------------------------------------------------------
# Healing & incremental sync
# ---------------------------------------------------------------------------

def heal_incomplete_scenes(conn: sqlite3.Connection, http_get=default_http_get) -> int:
    cur = conn.cursor()
    studios = list(MJEDGE_URLS.keys())
    placeholders = ",".join("?" for _ in studios)
    cur.execute(f"""
        SELECT id, studio_id, url, slug, title, models_json, description
        FROM scenes
        WHERE studio_id IN ({placeholders})
          AND fetched_at_utc IS NOT NULL
          AND (models_json IS NULL OR models_json = '[]' OR LOWER(title) = 'our scenes')
    """, studios)
    rows = cur.fetchall()
    if not rows:
        return 0

    print(f"\n[定向修正] 发现 {len(rows)} 个本次新增但需要补全演员/校正占位标题的场景...")
    healed_count = 0
    for r in rows:
        s_id, studio_id, s_url, slug, cur_title, _m_json, desc = r
        new_title = clean_scene_title(cur_title, slug)
        new_models = []
        detail = parse_mjedge_scene_detail(s_url, slug=slug, http_get=http_get)
        if detail.get("title") and detail["title"].lower() != "our scenes":
            new_title = clean_scene_title(detail["title"], slug)
        if detail.get("actors"):
            new_models = detail["actors"]
        if not desc and detail.get("description"):
            desc = detail["description"]
        if not new_models:
            new_models = extract_performers_fallback(new_title, slug, desc, conn)

        models_json = json.dumps(new_models, ensure_ascii=False)
        cur.execute("""
            UPDATE scenes
            SET title = ?, models_json = ?, all_actors_json = ?, description = COALESCE(description, ?)
            WHERE id = ?
        """, (new_title, models_json, models_json, desc, s_id))

        performers_str = ", ".join(new_models)
        cur.execute("DELETE FROM scene_search WHERE scene_id = ?", (s_id,))
        cur.execute("""
            INSERT INTO scene_search (scene_id, title, movie_title, series, performers, studio_id)
            VALUES (?, ?, NULL, NULL, ?, ?)
        """, (s_id, new_title, performers_str, studio_id))
        link_scene_performers(s_id, new_models, conn)
        healed_count += 1
    conn.commit()
    return healed_count


def sync_latest(
    pages: int = 1,
    studios: list[str] | None = None,
    db_path: Path | None = None,
    preview_root: Path | None = None,
    dry_run: bool = False,
    download_previews: bool = True,
    http_get=default_http_get,
    http_post_json=default_http_post_json,
) -> dict:
    resolved_db = db_path or (ROOT / "data" / "catalog.sqlite")
    if not resolved_db.exists():
        print(f"catalog.sqlite 不存在: {resolved_db}")
        return {
            "new_scenes": 0, "updated_dates": 0, "healed": 0,
            "downloaded_previews": 0, "new_scene_ids": [], "by_studio": {},
        }

    target_studios = [s for s in (studios or ALL_STUDIOS) if s in STUDIO_META]
    conn = sqlite3.connect(resolved_db)
    cur = conn.cursor()

    healed_count = 0 if dry_run else heal_incomplete_scenes(conn, http_get=http_get)

    cur.execute("SELECT url, studio_id, slug FROM scenes")
    all_scene_rows = cur.fetchall()
    existing_urls = set(r[0].lower() for r in all_scene_rows if r[0])
    existing_studio_slugs = set((r[1], r[2].lower()) for r in all_scene_rows if r[1] and r[2])
    mjedge_slugs = set(r[2].lower() for r in all_scene_rows if r[1] in ("trueanal", "analonly") and r[2])
    print(f"当前数据库现有场景总数: {len(existing_urls)}")

    new_scenes_count = 0
    updated_date_count = 0
    downloaded_previews = 0
    new_scene_ids: list[str] = []
    by_studio: dict[str, dict] = {}
    now_iso = datetime.now(timezone.utc).isoformat()

    for studio_id in target_studios:
        print(f"\n>>> 正在扫描厂牌最新场景: [{studio_id}] ...")
        if not dry_run:
            ensure_studio_row(conn, studio_id)
        scanned = []
        if studio_id == "evilangel":
            try:
                scanned = fetch_evilangel_latest(pages=pages, http_get=http_get, http_post_json=http_post_json)
            except Exception as e:
                print(f"[{studio_id}] 扫描异常跳过: {e}")
        else:
            for p in range(1, max(1, pages) + 1):
                try:
                    scanned.extend(fetch_studio_page(studio_id, p, http_get=http_get, http_post_json=http_post_json))
                except Exception as e:
                    print(f"[{studio_id}] 第 {p} 页异常跳过: {e}")
            if studio_id == "dirtyauditions" and pages >= 2:
                try:
                    smap_xml = fetch_html("https://dirtyauditions.com/sitemap.xml", timeout=15, http_get=http_get)
                    smap_urls = [u for u in re.findall(r"<loc>([^<]+)</loc>", smap_xml) if "/scenes/" in u]
                    known_set = {s.get("url", "").lower() for s in scanned} | existing_urls
                    missing_urls = [u for u in smap_urls if u.lower() not in known_set]
                    smap_added = 0
                    for m_url in missing_urls[:100]:
                        try:
                            d_html = fetch_html(m_url, timeout=12, http_get=http_get)
                            nm = re.search(r'<script[^>]*id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>', d_html, re.S)
                            if not nm:
                                continue
                            sc = (json.loads(nm.group(1)).get("props") or {}).get("pageProps", {}).get("content") or {}
                            if not isinstance(sc, dict) or not sc.get("title"):
                                continue
                            slug_v = str(sc.get("slug") or m_url.rstrip("/").split("/")[-1])
                            scanned.append({
                                "studio_id": "dirtyauditions",
                                "url": f"https://dirtyauditions.com/scenes/{slug_v}",
                                "slug": slug_v,
                                "title": clean_scene_title(sc.get("title"), slug_v),
                                "models": extract_model_names(sc.get("models") or sc.get("actors") or []),
                                "date": normalize_date(sc.get("publish_date") or sc.get("filmed_date")),
                                "runtime": sc.get("duration"),
                                "description": sc.get("description"),
                                "extra_thumbnails": sc.get("extra_thumbnails") or [],
                                "referer": "https://dirtyauditions.com/",
                            })
                            smap_added += 1
                        except Exception as ex:
                            print(f"[dirtyauditions] sitemap 项失败 {m_url}: {ex}")
                    print(f"[dirtyauditions] sitemap 缺口 {len(missing_urls)} 项，补充解析 {smap_added} 项")
                except Exception as e:
                    print(f"[dirtyauditions] sitemap 补全异常: {e}")

        unique_scanned = list({s["url"]: s for s in scanned if s.get("url")}.values())
        print(f"[{studio_id}] 本次解析出 {len(unique_scanned)} 个有效场景")
        st_new = 0
        st_previews = 0

        for item in unique_scanned:
            s_url = item["url"]
            slug = item.get("slug") or ""
            clean_slug = re.sub(r"-(?:allanal|analonly|nympho|swallowed|trueanal)$", "", slug, flags=re.I)
            if detect_syndicated_studio(studio_id, item.get("title"), slug):
                continue

            s_id = scene_id_for(studio_id, s_url)
            is_existing = (s_url.lower() in existing_urls) or (slug and (studio_id, slug.lower()) in existing_studio_slugs)
            if not is_existing:
                desc = item.get("description")
                date_final = item.get("date")
                previews = item.get("extra_thumbnails") or []
                models = item.get("models") or []
                all_actors = item.get("all_actors") or models

                if studio_id in MJEDGE_URLS and (not desc or not previews or not date_final or not models):
                    detail = parse_mjedge_scene_detail(s_url, slug=slug, http_get=http_get)
                    desc = desc or detail.get("description") or ""
                    date_final = date_final or detail.get("detail_date")
                    if not previews:
                        previews = detail.get("preview_images") or []
                    if not models and detail.get("actors"):
                        models = detail["actors"]
                        all_actors = models
                    if detail.get("title"):
                        item["title"] = clean_scene_title(detail["title"], slug)
                elif studio_id == "pervcity" and (not desc or not models or not date_final):
                    detail = fetch_pervcity_detail(s_url, http_get=http_get)
                    desc = desc or detail.get("description") or ""
                    date_final = date_final or detail.get("detail_date")
                    if not models and detail.get("actors"):
                        models = detail["actors"]
                        all_actors = models
                    if detail.get("preview_images"):
                        previews = list(dict.fromkeys([*previews, *detail["preview_images"]]))

                if not models:
                    models = extract_performers_fallback(item["title"], slug, desc, conn)
                    all_actors = all_actors or models

                if dry_run:
                    existing_urls.add(s_url.lower())
                    if slug:
                        existing_studio_slugs.add((studio_id, slug.lower()))
                    new_scenes_count += 1
                    st_new += 1
                    new_scene_ids.append(s_id)
                    continue

                models_json = json.dumps(models, ensure_ascii=False)
                actors_json = json.dumps(all_actors, ensure_ascii=False)
                prev_json = json.dumps(previews, ensure_ascii=False)
                cur.execute("""
                    INSERT OR IGNORE INTO scenes (
                        id, studio_id, url, slug, title, date, runtime, runtime_seconds,
                        models_json, all_actors_json, description,
                        clip_id, object_id, movie_id, movie_title, series,
                        preview_candidates_json, fetched_at_utc
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, (
                    s_id, studio_id, s_url, slug, item["title"], date_final, item.get("runtime"),
                    item.get("runtime_seconds"),
                    models_json, actors_json, desc or "",
                    item.get("clip_id"), item.get("object_id"), item.get("movie_id"),
                    item.get("movie_title"), item.get("series"),
                    prev_json, now_iso,
                ))

                performers_str = ", ".join(all_actors)
                cur.execute("DELETE FROM scene_search WHERE scene_id = ?", (s_id,))
                cur.execute("""
                    INSERT INTO scene_search (scene_id, title, movie_title, series, performers, description, studio_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                """, (s_id, item["title"], item.get("movie_title"), item.get("series"), performers_str, desc or "", studio_id))

                link_scene_performers(s_id, all_actors, conn)

                if download_previews:
                    for p_url in previews[:3]:
                        saved = download_preview_image(
                            p_url, studio_id, s_id, conn,
                            http_get=http_get, referer=item.get("referer"), preview_root=preview_root,
                        )
                        if saved:
                            downloaded_previews += 1
                            st_previews += 1

                conn.commit()
                existing_urls.add(s_url.lower())
                if slug:
                    existing_studio_slugs.add((studio_id, slug.lower()))
                new_scenes_count += 1
                st_new += 1
                new_scene_ids.append(s_id)
            elif not dry_run:
                cur.execute(
                    "SELECT COUNT(*) FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL",
                    (s_id,),
                )
                p_count = cur.fetchone()[0]
                if p_count == 0 and download_previews:
                    cand_urls = item.get("extra_thumbnails") or []
                    if not cand_urls:
                        cur.execute("SELECT preview_candidates_json FROM scenes WHERE id = ?", (s_id,))
                        raw_c = cur.fetchone()
                        if raw_c and raw_c[0]:
                            try:
                                cand_urls = json.loads(raw_c[0])
                            except Exception:
                                cand_urls = []
                    for p_url in cand_urls[:3]:
                        saved = download_preview_image(
                            p_url, studio_id, s_id, conn,
                            http_get=http_get, referer=item.get("referer"), preview_root=preview_root,
                        )
                        if saved:
                            downloaded_previews += 1
                            st_previews += 1
                    conn.commit()

                date_new = item.get("date")
                if date_new:
                    cur.execute("SELECT date FROM scenes WHERE id = ?", (s_id,))
                    cur_d = cur.fetchone()
                    if cur_d and not cur_d[0]:
                        cur.execute("UPDATE scenes SET date = ? WHERE id = ?", (date_new, s_id))
                        conn.commit()
                        updated_date_count += 1

        by_studio[studio_id] = {
            "scanned": len(unique_scanned),
            "new_scenes": st_new,
            "downloaded_previews": st_previews,
        }

    conn.close()
    summary = {
        "new_scenes": new_scenes_count,
        "updated_dates": updated_date_count,
        "healed": healed_count,
        "downloaded_previews": downloaded_previews,
        "new_scene_ids": new_scene_ids,
        "by_studio": by_studio,
    }
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch incremental latest scenes for all 10 Mike studios")
    parser.add_argument("--pages", type=int, default=1, help="Pages to scan per studio (default 1)")
    parser.add_argument("--studios", type=str, default="", help="Comma-separated studio ids (default: all 10)")
    parser.add_argument("--db", type=str, default="", help="Override catalog.sqlite path")
    parser.add_argument("--dry-run", action="store_true", help="Parse only, do not mutate catalog.sqlite")
    parser.add_argument("--no-download", action="store_true", help="Skip preview image downloads")
    parser.add_argument("--json", action="store_true", help="Print JSON summary at the end")
    args = parser.parse_args()

    studios = [s.strip() for s in args.studios.split(",") if s.strip()] if args.studios else None
    db_path = Path(args.db) if args.db else None
    result = sync_latest(
        pages=args.pages,
        studios=studios,
        db_path=db_path,
        dry_run=args.dry_run,
        download_previews=not args.no_download,
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print("\n==========================================")
        print("全厂牌增量同步完成！")
        print(f"  新增入库最新场景数: {result['new_scenes']}")
        print(f"  下载落盘剧照数:     {result['downloaded_previews']}")
        print(f"  补全修复发布日期数: {result['updated_dates']}")
        print(f"  自愈异常场景数:     {result['healed']}")
        print("==========================================")
    return 0


if __name__ == "__main__":
    sys.exit(main())
