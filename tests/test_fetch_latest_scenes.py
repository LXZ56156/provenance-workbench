import io
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from PIL import Image

import sys
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import fetch_latest_scenes as fls


def make_jpeg_bytes(color=(200, 100, 50)):
    import random
    img = Image.new("RGB", (256, 256), color)
    px = img.load()
    rng = random.Random(42)
    for y in range(0, 256, 2):
        for x in range(0, 256, 2):
            px[x, y] = (rng.randint(0, 255), rng.randint(0, 255), rng.randint(0, 255))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=95)
    return buf.getvalue()


def create_temp_catalog(db_path: Path):
    conn = sqlite3.connect(db_path)
    conn.executescript("""
        CREATE TABLE studios (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100,
          enabled INTEGER NOT NULL DEFAULT 1,
          catalog_path TEXT NOT NULL,
          source_url TEXT,
          source_kind TEXT,
          catalog_crawled_at_utc TEXT,
          config_json TEXT NOT NULL,
          source_sha256 TEXT NOT NULL,
          scene_count INTEGER NOT NULL DEFAULT 0,
          imported_at_utc TEXT NOT NULL
        );
        CREATE TABLE scenes (
          id TEXT PRIMARY KEY,
          studio_id TEXT NOT NULL,
          url TEXT NOT NULL,
          slug TEXT,
          title TEXT,
          date TEXT,
          runtime TEXT,
          runtime_seconds INTEGER,
          models_json TEXT NOT NULL DEFAULT '[]',
          all_actors_json TEXT NOT NULL DEFAULT '[]',
          description TEXT,
          clip_id TEXT,
          object_id TEXT,
          movie_id TEXT,
          movie_title TEXT,
          series TEXT,
          site TEXT,
          compilation INTEGER,
          upcoming INTEGER,
          available_on_site_json TEXT NOT NULL DEFAULT '[]',
          preview_candidates_json TEXT NOT NULL DEFAULT '[]',
          source_json_hash TEXT,
          fetched_at_utc TEXT
        );
        CREATE TABLE performers (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        CREATE TABLE scene_performers (scene_id TEXT NOT NULL, performer_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'model', PRIMARY KEY(scene_id, performer_id, role));
        CREATE VIRTUAL TABLE scene_search USING fts5(scene_id UNINDEXED, title, movie_title, series, performers, description, studio_id UNINDEXED);
        CREATE TABLE previews (
          id TEXT PRIMARY KEY, scene_id TEXT NOT NULL, url TEXT NOT NULL, source_url TEXT,
          path TEXT, sha256 TEXT, bytes INTEGER, width INTEGER, height INTEGER,
          content_type TEXT, status TEXT NOT NULL DEFAULT 'pending', http_status INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0, error_code TEXT, error TEXT, fetched_at_utc TEXT,
          UNIQUE(scene_id, url)
        );
    """)
    conn.commit()
    conn.close()


class FetchLatestScenesTests(unittest.TestCase):
    def test_all_10_studios_adapters_and_preview_download(self):
        img_bytes = make_jpeg_bytes()

        pervcity_html = """
        <div class="videoBlock">
          <div class="videoPic">
            <a href="/trailers/Perv-Demo-Scene.html" title="Perv Demo Scene">
              <img src0_3x="https://cdn.pervcity.com/demo1.jpg" />
            </a>
          </div>
          <div class="videoText">
            <p class="profileText">Perv Demo Scene</p>
            <a href="/models/luna-luxe">Luna Luxe</a>
            <span class="date">11-20-2026</span>
          </div>
        </div>
        """
        evilangel_page = '{"applicationID":"APP1","apiKey":"KEY1","searchIndex":"all_scenes","title":"Videos"}'
        bangbros_html = """
        <div class="e1vusg2z1">
          <a href="/video/9999999/bb-mike-demo" title="BB Mike Demo"></a>
          <a href="/model/mike-adriano">Mike Adriano</a>
          <a href="/model/jane-doe">Jane Doe</a>
          <div class="font-alt-one">Nov 20, 2026</div>
          <img src="https://media-public.bangbros.com/demo.jpg" />
        </div>
        <div class="e1vusg2z1">
          <a href="/video/8888888/non-mike-scene" title="Non Mike Scene"></a>
          <a href="/model/other-guy">Other Guy</a>
          <img src="https://media-public.bangbros.com/skip.jpg" />
        </div>
        """
        dirty_html = """
        <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"contents":{"data":[
          {"slug":"dirty-demo-scene","title":"Dirty Demo Scene","publish_date":"2026-11-18","models":[{"name":"Lola Grant"}],"extra_thumbnails":["https://cdn.dirty.com/1.jpg"]},
          {"slug":"already-in-trueanal","title":"Duplicate Slug"}
        ]}}}}</script>
        """
        jj_html = """
        <div>
          <a href="/trial/scenes/JJ-Mike-Demo_vids.html" title="JJ Mike Demo">
            <img src="https://thumbs.julesjordan.com/trial/content/contentthumbs/111.jpg" />
          </a>
          <a href="/trial/models/TaraAshley.html">Tara Ashley</a>
          <span>Nov 19, 2026</span>
        </div>
        """
        mjedge_html = """
        <script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"content":{},"contents":{"data":[
          {"slug":"trueanal-latest-1","title":"TrueAnal Latest 1","publish_date":"2026-11-22","duration":"40:00","models":[{"name":"Casey Calvert"}],"extra_thumbnails":["https://cdn.mj.com/ta1.jpg"]}
        ]}}}}</script>
        """

        def fake_http_get(url, timeout=8, headers=None):
            if url.endswith(".jpg"):
                return img_bytes
            if "tour.trueanal.com" in url:
                return mjedge_html.encode("utf-8")
            if "pervcity.com/categories" in url:
                return pervcity_html.encode("utf-8")
            if "pervcity.com/trailers" in url:
                return b'<div class="trailerInfo">PervCity demo desc</div>'
            if "evilangel.com/en/videos" in url:
                return evilangel_page.encode("utf-8")
            if "bangbros.com/videos" in url:
                return bangbros_html.encode("utf-8")
            if "dirtyauditions.com" in url:
                return dirty_html.encode("utf-8")
            if "julesjordan.com" in url:
                return jj_html.encode("utf-8")
            raise RuntimeError(f"unexpected url: {url}")

        def fake_post_json(url, payload, timeout=10, headers=None):
            return {
                "results": [{
                    "hits": [
                        {
                            "clip_id": 300001,
                            "url_title": "EA-Mike-Latest",
                            "segment": "evilangel",
                            "title": "EA Mike Latest",
                            "serie_name": "Anal Lessons",
                            "release_date": "2026-11-21",
                            "length": 2400,
                            "female_actors": [{"name": "Rissa May"}],
                            "actors": [{"name": "Rissa May"}, {"name": "Mike Adriano"}],
                            "pictures": {"1920x1080": "/300/300_01/previews/top_1.jpg"},
                            "description": "EvilAngel desc",
                        },
                        {
                            "clip_id": 300002,
                            "url_title": "EA-Not-Mike",
                            "segment": "evilangel",
                            "title": "Unrelated Scene",
                            "serie_name": "Other Series",
                            "actors": [{"name": "Someone Else"}],
                        },
                    ]
                }]
            }

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "catalog.sqlite"
            preview_root = tmp_path / "previews"
            create_temp_catalog(db_path)

            # Seed an existing trueanal slug to verify DirtyAuditions dedup
            conn = sqlite3.connect(db_path)
            conn.execute(
                "INSERT INTO scenes (id, studio_id, url, slug, title) VALUES ('trueanal:old', 'trueanal', 'https://tour.trueanal.com/scenes/already-in-trueanal', 'already-in-trueanal', 'Old')"
            )
            conn.commit()
            conn.close()

            res = fls.sync_latest(
                pages=1,
                studios=["trueanal", "pervcity", "evilangel", "bangbros", "dirtyauditions", "julesjordan"],
                db_path=db_path,
                preview_root=preview_root,
                http_get=fake_http_get,
                http_post_json=fake_post_json,
            )

            self.assertEqual(res["new_scenes"], 6)
            self.assertEqual(res["downloaded_previews"], 6)
            self.assertEqual(res["by_studio"]["bangbros"]["new_scenes"], 1)
            self.assertEqual(res["by_studio"]["evilangel"]["new_scenes"], 1)
            self.assertEqual(res["by_studio"]["dirtyauditions"]["new_scenes"], 1)

            conn = sqlite3.connect(db_path)
            ea_row = conn.execute("SELECT title, runtime, series FROM scenes WHERE studio_id='evilangel'").fetchone()
            self.assertEqual(ea_row, ("EA Mike Latest", "40:00", "Anal Lessons"))
            jj_studio = conn.execute("SELECT name FROM studios WHERE id='julesjordan'").fetchone()
            self.assertIsNotNone(jj_studio)
            prev_count = conn.execute("SELECT COUNT(*) FROM previews WHERE status='ok'").fetchone()[0]
            self.assertEqual(prev_count, 6)
            conn.close()

    def test_skips_cross_site_syndicated_reposts(self):
        self.assertEqual(
            fls.detect_syndicated_studio("analonly", "Messy Mischief - ALLANAL", "messy-mischief-allanal"),
            "allanal",
        )
        self.assertEqual(
            fls.detect_syndicated_studio("dirtyauditions", "Aria is on Fire - NYMPHO", "aria-is-on-fire-nympho"),
            "nympho",
        )
        self.assertIsNone(
            fls.detect_syndicated_studio("allanal", "Messy Mischief", "messy-mischief"),
        )


if __name__ == "__main__":
    unittest.main()
