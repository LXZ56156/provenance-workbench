"""High-performance FTS5 catalog search with bounded on-demand preview fetcher
and performer alias resolution.

Mike Adriano studios focused: Evil Angel, TrueAnal, AnalOnly, AllAnal,
Nympho, Swallowed, PervCity, Cum4k, etc.
Local-first, read-only search, public static preview download only.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
USER_AGENT = "PikPakCatalogPreview/1.0 (+local research; public static previews only)"
ALLOWED_STUDIOS = {
    "evilangel", "trueanal", "analonly", "allanal",
    "nympho", "swallowed", "pervcity", "cum4k"
}

def clean_fts_token(token: str) -> str:
    """Escape or strip FTS5 special characters."""
    t = re.sub(r'["\'*^:()\[\]{}]', '', str(token or '')).strip()
    return t

def resolve_actor_aliases(conn: sqlite3.Connection, hints: list[str]) -> list[str]:
    """Expand hints using performer_aliases table in catalog.sqlite."""
    resolved = set()
    for h in hints:
        h_clean = h.strip().lstrip("@")
        if not h_clean:
            continue
        resolved.add(h_clean)
        try:
            rows = conn.execute("""
                SELECT p.name FROM performer_aliases pa
                JOIN performers p ON p.id = pa.performer_id
                WHERE lower(pa.alias) = ?
            """, (h_clean.lower(),)).fetchall()
            for r in rows:
                if r[0]:
                    resolved.add(r[0])
        except Exception:
            pass
    return list(resolved)

def ensure_scene_previews(conn: sqlite3.Connection, scene_id: str,
                          max_fetch: int = 1) -> list[str]:
    """Ensure at least 1 local preview exists for a scene with bounded timeout (3s).
    Returns list of local relative paths that exist on disk.
    """
    cur = conn.cursor()
    # 1. Check existing local previews
    cur.execute("SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL", (scene_id,))
    existing = [r[0] for r in cur.fetchall() if r[0] and (ROOT / r[0]).exists()]
    if existing:
        return existing

    # 2. If no local previews, check preview_candidates_json in scenes
    cur.execute("SELECT studio_id, preview_candidates_json FROM scenes WHERE id = ?", (scene_id,))
    row = cur.fetchone()
    if not row:
        return []
    studio_id, cands_raw = row
    try:
        cand_urls = json.loads(cands_raw or "[]")
    except Exception:
        cand_urls = []

    if not cand_urls or not isinstance(cand_urls, list):
        return []

    fetched_paths = []
    headers = {"User-Agent": USER_AGENT}
    for url in cand_urls[:max_fetch]:
        if not url or not url.startswith("http"):
            continue
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=3) as resp:
                if resp.status == 200:
                    data = resp.read()
                    if len(data) < 2048:
                        continue
                    sha = hashlib.sha256(data).hexdigest()
                    out_rel = f"data/previews/{studio_id}/{sha[:2]}/{sha}.jpg"
                    out_abs = ROOT / out_rel
                    out_abs.parent.mkdir(parents=True, exist_ok=True)
                    out_abs.write_bytes(data)
                    prev_id = f"preview:{scene_id}:{sha[:12]}"
                    cur.execute("""
                        INSERT INTO previews (id, scene_id, url, path, sha256, bytes, status, attempts)
                        VALUES (?, ?, ?, ?, ?, ?, 'ok', 1)
                        ON CONFLICT(scene_id, url) DO UPDATE SET path=excluded.path, status='ok'
                    """, (prev_id, scene_id, url, out_rel, sha, len(data)))
                    conn.commit()
                    fetched_paths.append(out_rel)
                    break # Got one valid preview image, stop immediately
        except Exception:
            continue

    return fetched_paths

def fts_search_scenes(conn: sqlite3.Connection,
                      performers: list[str] | None = None,
                      title_tokens: list[str] | None = None,
                      description_tokens: list[str] | None = None,
                      studio_id: str | None = None,
                      limit: int = 30,
                      auto_fetch_previews: bool = False,
                      max_fetch_budget: int = 0) -> list[dict]:
    """Search scenes using SQLite FTS5 index. 100x faster than LIKE queries."""
    cur = conn.cursor()
    query_parts = []

    # 1. Expand performer aliases and form FTS query
    expanded_performers = resolve_actor_aliases(conn, performers or [])
    clean_performers = [clean_fts_token(p) for p in expanded_performers if len(clean_fts_token(p)) >= 3]
    if clean_performers:
        p_sub = " OR ".join(f'performers:"{p}"' for p in clean_performers[:12])
        query_parts.append(f"({p_sub})")

    # 2. Title tokens clause
    clean_titles = [clean_fts_token(t) for t in (title_tokens or []) if len(clean_fts_token(t)) >= 3]
    if clean_titles:
        t_sub = " OR ".join(f'title:"{t}"' for t in clean_titles[:8])
        query_parts.append(f"({t_sub})")

    # 3. Description tokens clause (clothing / props / plot keywords)
    clean_desc = [clean_fts_token(d) for d in (description_tokens or []) if len(clean_fts_token(d)) >= 3]
    if clean_desc:
        d_sub = " OR ".join(f'description:"{d}"' for d in clean_desc[:8])
        query_parts.append(f"({d_sub})")

    if not query_parts:
        return []

    fts_match = " AND ".join(query_parts)
    sql = "SELECT s.scene_id, s.studio_id, s.title, rank FROM scene_search s WHERE s.scene_search MATCH ?"
    params = [fts_match]

    if studio_id and studio_id in ALLOWED_STUDIOS:
        sql += " AND s.studio_id = ?"
        params.append(studio_id)

    sql += " ORDER BY rank LIMIT ?"
    params.append(limit)

    try:
        cur.execute(sql, params)
        rows = cur.fetchall()
    except Exception:
        return []

    results = []
    seen_ids = set()
    fetch_budget_used = 0
    for scene_id, studio, title, rank in rows:
        if scene_id in seen_ids:
            continue
        seen_ids.add(scene_id)
        cur.execute("SELECT url FROM scenes WHERE id = ?", (scene_id,))
        url_row = cur.fetchone()
        scene_url = url_row[0] if url_row else ""

        cur.execute("SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL", (scene_id,))
        p_paths = [r[0] for r in cur.fetchall() if r[0] and (ROOT / r[0]).exists()]
        if not p_paths and auto_fetch_previews and fetch_budget_used < max_fetch_budget:
            p_paths = ensure_scene_previews(conn, scene_id, max_fetch=1)
            if p_paths:
                fetch_budget_used += 1

        if p_paths:
            results.append({
                "scene_id": scene_id,
                "studio": studio,
                "title": title,
                "url": scene_url,
                "previews": p_paths,
                "fts_rank": float(rank)
            })

    return results
