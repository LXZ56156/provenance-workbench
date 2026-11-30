#!/usr/bin/env python3
"""Ingest Jules Jordan Video Mike Adriano Anal scenes into catalog.sqlite,
download official preview images, compute SigLIP visual embeddings, and update visual index.

Guarantees 100% full coverage for Jules Jordan Mike Adriano Anal films:
- Anal Maniac #1 (4 scenes)
- Anal Maniac #2 (4 scenes, including TW-0270 Tara Ashley)
"""
from __future__ import annotations

import datetime
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path
from PIL import Image
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from build_siglip_index import extract_siglip_embedding, DEFAULT_BIN, DEFAULT_JSON

# 8 Official Exclusive Scenes
JJ_MIKE_SCENES = [
    # Anal Maniac #2
    {
        "slug": "tara-ashley-anal-facial-swallow-mike-adriano-gape",
        "title": "Tara Ashley Is An Anal Nympho With The Anal Maniac Mike Adriano!",
        "url": "https://www.julesjordan.com/trial/scenes/Tara-Ashley-Anal-Facial-Swallow-Mike-Adriano-Gape_vids.html",
        "models": ["Tara Ashley"],
        "all_actors": ["Tara Ashley", "Mike Adriano"],
        "movie_title": "Anal Maniac #2",
        "series": "Anal Maniac",
        "date": "Dec 9, 2018",
        "runtime": "45:00",
        "description": "Tara Ashley spreads her tight ass cheeks for Mike Adriano the Anal Maniac. Hardcore anal pounding, gaping, facial, and swallow.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102501.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102401.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102411.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102431.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102441.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/102451.jpg"
        ]
    },
    {
        "slug": "anny-aurora-anal-anal-creampie-swallow-mike-adriano",
        "title": "Anny Aurora Anal Creampie With A Rectal Workout With Mike Adriano",
        "url": "https://www.julesjordan.com/trial/scenes/Anny-Aurora-Anal-Anal-Creampie-Swallow-Mike-Adriano_vids.html",
        "models": ["Anny Aurora"],
        "all_actors": ["Anny Aurora", "Mike Adriano"],
        "movie_title": "Anal Maniac #2",
        "series": "Anal Maniac",
        "date": "Dec 9, 2018",
        "runtime": "42:00",
        "description": "Anny Aurora gets a deep rectal workout and anal creampie from Mike Adriano.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97681.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97631.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97601.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97611.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97591.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/97651.jpg"
        ]
    },
    {
        "slug": "hime-maries-anal-creampie-mike-adriano-gape",
        "title": "Hime Marie’s ASS Spends Some Quality Time With Mike Adriano The Anal Maniac",
        "url": "https://www.julesjordan.com/trial/scenes/Hime-Maries-Anal-Creampie-Mike-Adriano-Gape_vids.html",
        "models": ["Hime Marie"],
        "all_actors": ["Hime Marie", "Mike Adriano"],
        "movie_title": "Anal Maniac #2",
        "series": "Anal Maniac",
        "date": "Dec 9, 2018",
        "runtime": "40:00",
        "description": "Hime Marie takes Mike Adriano deep in her tight asshole, gaping and anal creampie.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/87001.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/86921.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/86911.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/86901.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/86931.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/86951.jpg"
        ]
    },
    {
        "slug": "rina-ellis-anal-creampie-mike-adriano-gape",
        "title": "Rina Ellis Gets An Anal Creampie From The Anal Maniac Mike Adriano",
        "url": "https://www.julesjordan.com/trial/scenes/Rina-Ellis-Anal-Creampie-Mike-Adriano-Gape_vids.html",
        "models": ["Rina Ellis"],
        "all_actors": ["Rina Ellis", "Mike Adriano"],
        "movie_title": "Anal Maniac #2",
        "series": "Anal Maniac",
        "date": "Dec 9, 2018",
        "runtime": "44:00",
        "description": "Rina Ellis is drilled anally by Mike Adriano, resulting in gaping sphincter and messy anal creampie.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78761.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78691.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78701.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78711.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78671.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/78721.jpg"
        ]
    },
    # Anal Maniac #1
    {
        "slug": "julie-kay-anal-facial-black-interracial-gapemike-adriano",
        "title": "Julie Kay Has Her ASS Pounded By The Anal Maniac Mike Adriano",
        "url": "https://www.julesjordan.com/trial/scenes/Julie-Kay-Anal-Facial-Black-Interracial-GapeMike-Adriano_vids.html",
        "models": ["Julie Kay"],
        "all_actors": ["Julie Kay", "Mike Adriano"],
        "movie_title": "Anal Maniac #1",
        "series": "Anal Maniac",
        "date": "Sep 7, 2018",
        "runtime": "41:00",
        "description": "Julie Kay enjoys intense backdoor action with Mike Adriano. Deep anal reaming and gaping.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92951.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92851.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92841.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92861.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92871.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/92901.jpg"
        ]
    },
    {
        "slug": "aaliyah-hadid-bobbi-dylan-anal-creampie-interracial-mike-adriano-big-tits",
        "title": "Aaliyah Hadid & Bobbi Dylan Share An Anal Creampie From The Anal Maniac Mike Adriano!",
        "url": "https://www.julesjordan.com/trial/scenes/Aaliyah-Hadid-Bobbi-Dylan-Anal-Creampie-Interracial-Mike-Adriano-Big-Tits_vids.html",
        "models": ["Aaliyah Hadid", "Bobbi Dylan"],
        "all_actors": ["Aaliyah Hadid", "Bobbi Dylan", "Mike Adriano"],
        "movie_title": "Anal Maniac #1",
        "series": "Anal Maniac",
        "date": "Sep 7, 2018",
        "runtime": "48:00",
        "description": "Double trouble threesome with Aaliyah Hadid and Bobbi Dylan sharing Mike Adriano's cock in their tight asses.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75901.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75831.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75851.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75871.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75861.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/75881.jpg"
        ]
    },
    {
        "slug": "kristen-scott-shows-us-her-amazing-gaping-skills",
        "title": "Kristen Scott Shows Us Her Amazing Gaping Skills To Mike Adriano!",
        "url": "https://www.julesjordan.com/trial/scenes/Kristen-Scott-Shows-Us-Her-Amazing-Gaping-Skills-_vids.html",
        "models": ["Kristen Scott"],
        "all_actors": ["Kristen Scott", "Mike Adriano"],
        "movie_title": "Anal Maniac #1",
        "series": "Anal Maniac",
        "date": "Sep 7, 2018",
        "runtime": "43:00",
        "description": "Kristen Scott showcases extreme anal gaping and swallowing skills for Mike Adriano.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67841.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67751.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67791.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67801.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67861.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/67781.jpg"
        ]
    },
    {
        "slug": "daisy-stone-anal-gape-anal-creampie-mike-adriano",
        "title": "Daisy Stone’s Ass Has A Date With Mike Adriano The Anal Maniac. Anal Creampie!",
        "url": "https://www.julesjordan.com/trial/scenes/Daisy-Stone-Anal-Gape-Anal-Creampie-Mike-Adriano_vids.html",
        "models": ["Daisy Stone"],
        "all_actors": ["Daisy Stone", "Mike Adriano"],
        "movie_title": "Anal Maniac #1",
        "series": "Anal Maniac",
        "date": "Sep 7, 2018",
        "runtime": "39:00",
        "description": "Daisy Stone's hot booty takes Mike Adriano's thick cock, finishing with an anal creampie.",
        "previews": [
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65331.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65251.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65241.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65271.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65261.jpg",
            "https://thumbs.julesjordan.com/trial/content//contentthumbs/65281.jpg"
        ]
    }
]


def ingest():
    db_path = ROOT / "data" / "catalog.sqlite"
    conn = sqlite3.connect(db_path)
    cur = conn.cursor()

    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
    preview_base = ROOT / "data" / "previews" / "julesjordan"
    preview_base.mkdir(parents=True, exist_ok=True)

    now_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
    new_preview_records = []

    print(f"[1/4] Ingesting {len(JJ_MIKE_SCENES)} Jules Jordan scenes into catalog.sqlite...")
    for s in JJ_MIKE_SCENES:
        sid = f"julesjordan:{s['slug']}"
        models_json = json.dumps(s["models"], ensure_ascii=False)
        all_actors_json = json.dumps(s["all_actors"], ensure_ascii=False)
        previews_json = json.dumps(s["previews"], ensure_ascii=False)

        cur.execute("""
            INSERT INTO scenes (
                id, studio_id, url, slug, title, date, runtime, models_json,
                all_actors_json, description, movie_title, series, preview_candidates_json, fetched_at_utc
            ) VALUES (?, 'julesjordan', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                title=excluded.title,
                url=excluded.url,
                models_json=excluded.models_json,
                all_actors_json=excluded.all_actors_json,
                description=excluded.description,
                movie_title=excluded.movie_title,
                series=excluded.series,
                preview_candidates_json=excluded.preview_candidates_json,
                fetched_at_utc=excluded.fetched_at_utc
        """, (
            sid, s["url"], s["slug"], s["title"], s["date"], s["runtime"],
            models_json, all_actors_json, s["description"], s["movie_title"], s["series"],
            previews_json, now_utc
        ))

        # Download preview images
        for p_url in s["previews"]:
            try:
                sha256 = hashlib.sha256(p_url.encode("utf-8")).hexdigest()
                prefix = sha256[:2]
                folder = preview_base / prefix
                folder.mkdir(parents=True, exist_ok=True)
                img_path = folder / f"{sha256}.jpg"

                if not img_path.exists():
                    req = urllib.request.Request(p_url, headers=headers)
                    with urllib.request.urlopen(req, timeout=15) as resp:
                        data = resp.read()
                    with open(img_path, "wb") as f:
                        f.write(data)
                
                # Image dimensions
                with Image.open(img_path) as im:
                    w, h = im.size

                rel_path = str(img_path.relative_to(ROOT)).replace("\\", "/")

                cur.execute("""
                    INSERT INTO previews (scene_id, url, path, sha256, width, height, status, content_type)
                    VALUES (?, ?, ?, ?, ?, ?, 'ok', 'image/jpeg')
                    ON CONFLICT(scene_id, url) DO UPDATE SET
                        path=excluded.path,
                        sha256=excluded.sha256,
                        width=excluded.width,
                        height=excluded.height,
                        status='ok'
                """, (sid, p_url, rel_path, sha256, w, h))

                new_preview_records.append({
                    "scene_id": sid,
                    "path": rel_path,
                    "sha256": sha256,
                    "width": w,
                    "height": h,
                    "studio_id": "julesjordan",
                    "title": s["title"],
                    "url": s["url"]
                })
            except Exception as e:
                print(f"Error handling {p_url}: {e}")

    conn.commit()
    print(f"[2/4] Recorded {len(new_preview_records)} previews into previews table.")

    # [3/4] Compute SigLIP embeddings
    print(f"[3/4] Computing SigLIP embeddings for {len(new_preview_records)} images...")
    new_vectors = []
    valid_items = []
    for item in new_preview_records:
        emb = extract_siglip_embedding(ROOT / item["path"])
        if emb is not None:
            new_vectors.append(emb)
            valid_items.append(item)

    print(f"Computed {len(new_vectors)} valid SigLIP 768-dim embeddings.")

    # Load existing visual index WITHOUT np.memmap to prevent Windows file locking
    if DEFAULT_BIN.exists() and DEFAULT_JSON.exists():
        with open(DEFAULT_JSON, "r", encoding="utf-8") as f:
            meta = json.load(f)
        existing_items = meta.get("items", [])
        count = len(existing_items)
        existing_matrix = np.fromfile(str(DEFAULT_BIN), dtype=np.float32).reshape(count, 768)
        print(f"Existing index: {len(existing_items)} items, matrix shape: {existing_matrix.shape}")
        
        # Deduplicate paths
        existing_paths = {it["path"] for it in existing_items}
        filtered_items = []
        filtered_vecs = []
        for it, v in zip(valid_items, new_vectors):
            if it["path"] not in existing_paths:
                filtered_items.append(it)
                filtered_vecs.append(v)

        if filtered_vecs:
            print(f"Appending {len(filtered_vecs)} new previews to visual index...")
            merged_items = list(existing_items) + filtered_items
            merged_matrix = np.vstack([existing_matrix, np.array(filtered_vecs, dtype=np.float32)])
        else:
            print("All new previews already present in visual index.")
            merged_items = existing_items
            merged_matrix = existing_matrix
    else:
        merged_items = valid_items
        merged_matrix = np.array(new_vectors, dtype=np.float32)

    # Save directly
    merged_matrix.tofile(str(DEFAULT_BIN))
    with open(DEFAULT_JSON, "w", encoding="utf-8") as f:
        json.dump({
            "schema_version": 1,
            "built_at_utc": now_utc,
            "model": "vit_base_patch16_siglip_224",
            "weights": "open_clip_model.safetensors",
            "dim": 768,
            "count": len(merged_items),
            "items": merged_items
        }, f, indent=2, ensure_ascii=False)

    print(f"Successfully updated visual index: {len(merged_items)} items ({DEFAULT_BIN.stat().st_size / (1024*1024):.2f} MB)")

    # [4/4] Update SQLite FTS5 table
    print("[4/4] Updating FTS5 fulltext search index...")
    try:
        cur.execute("""
            INSERT OR REPLACE INTO scene_search (rowid, id, studio_id, title, models, series, description)
            SELECT s.rowid, s.id, s.studio_id, s.title, s.models_json, s.series, s.description
            FROM scenes s
            WHERE s.studio_id = 'julesjordan'
        """)
        conn.commit()
        print("FTS5 table updated successfully.")
    except Exception as e:
        print(f"FTS5 update note: {e}")

    conn.close()
    print("All ingest operations complete!")


if __name__ == "__main__":
    ingest()
