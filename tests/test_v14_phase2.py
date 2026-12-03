"""V14 Phase 2 单元测试：影棚 IDF 降权、演员共现 SQLite 反查、多路 RRF 融合与 ALIKED+TinyRoMa 几何验证。"""
from __future__ import annotations

import sqlite3
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from lib.v14_retrieval_engine import (
    compute_studio_bg_idf,
    fuse_rrf_rankings,
    query_cast_cooccurrence,
)


def test_compute_studio_bg_idf_flags_shared_studio_set():
    rng = np.random.default_rng(42)
    # 构造 18 个共享同一固定摄影棚背景的场次（余弦 > 0.99）+ 1 个独特外景场次
    base = np.ones((1, 16), dtype=np.float32)
    shared = base + rng.normal(0, 0.01, size=(18, 16)).astype(np.float32)
    unique = np.zeros((1, 16), dtype=np.float32)
    unique[0, 0] = 1.0
    unique[0, 1] = -1.0

    embs = np.vstack([shared, unique])
    sids = [f"pervcity:s{i}" for i in range(18)] + ["pervcity:unique"]
    studios = ["pervcity"] * 19

    idf = compute_studio_bg_idf(embs, sids, studios, sim_threshold=0.82, trap_min_scenes=15)
    assert idf["pervcity:s0"]["shared_studio_set"] is True
    assert idf["pervcity:s0"]["idf_weight"] == 0.20
    assert idf["pervcity:unique"]["shared_studio_set"] is False
    assert idf["pervcity:unique"]["idf_weight"] == 1.0


def test_query_cast_cooccurrence_hits_zero_preview_evilangel_scene(tmp_path: Path):
    db = tmp_path / "catalog.sqlite"
    conn = sqlite3.connect(str(db))
    conn.executescript(
        """
        CREATE TABLE performers (id INTEGER PRIMARY KEY, name TEXT);
        CREATE TABLE performer_aliases (performer_id INTEGER, alias TEXT);
        CREATE TABLE scenes (
            id TEXT PRIMARY KEY, studio_id TEXT, title TEXT, url TEXT, date TEXT,
            all_actors_json TEXT, description TEXT
        );
        CREATE TABLE scene_performers (scene_id TEXT, performer_id INTEGER, role TEXT);
        CREATE TABLE previews (id INTEGER PRIMARY KEY, scene_id TEXT, path TEXT, status TEXT);

        INSERT INTO performers VALUES (1, 'Haley Reed'), (2, 'Mike Adriano');
        INSERT INTO scenes VALUES
            ('evilangel:no_img_1', 'evilangel', 'Haley & Mike Co-Star', 'https://example.com/1', '2024-01-01', '["Haley Reed", "Mike Adriano"]', 'desc'),
            ('trueanal:solo_1', 'trueanal', 'Haley Solo', 'https://example.com/2', '2024-01-02', '["Haley Reed"]', 'desc');
        INSERT INTO scene_performers VALUES
            ('evilangel:no_img_1', 1, 'cast'),
            ('evilangel:no_img_1', 2, 'cast'),
            ('trueanal:solo_1', 1, 'cast');
        """
    )
    conn.commit()
    conn.close()

    hits = query_cast_cooccurrence(["Haley Reed", "Mike Adriano"], db_path=db)
    assert len(hits) == 2
    # 双人共现场次（即使 0 本地预览图）必须排在首位
    assert hits[0]["scene_id"] == "evilangel:no_img_1"
    assert hits[0]["cast_cooccurrence"] is True
    assert hits[0]["has_local_previews"] is False


def test_fuse_rrf_rankings_combines_multimodal_channels():
    fused = fuse_rrf_rankings(
        {
            "dinov3_bg": [("sA", 0.90), ("sB", 0.85)],
            "siglip2_outfit": [("sB", 0.88), ("sC", 0.80)],
            "cast_cooccurrence": [("sB", 1.0)],
        },
        weights={"dinov3_bg": 1.0, "siglip2_outfit": 1.2, "cast_cooccurrence": 1.5},
        top_n=3,
    )
    assert fused[0]["scene_id"] == "sB"
    assert set(fused[0]["v14_recall_channels"].keys()) == {"dinov3_bg", "siglip2_outfit", "cast_cooccurrence"}


def test_load_aliked_from_lmdb_roundtrip(tmp_path: Path):
    import io
    import lmdb
    from lib import v14_retrieval_engine as eng

    cache_dir = tmp_path / "aliked_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    env = lmdb.open(str(cache_dir), map_size=4 * 1024 * 1024)
    buf = io.BytesIO()
    np.savez_compressed(
        buf,
        keypoints=np.zeros((5, 2), dtype=np.float16),
        descriptors=np.ones((5, 128), dtype=np.float16),
        scores=np.ones((5,), dtype=np.float16),
        image_size=np.asarray([640, 360], dtype=np.int32),
        orig_size=np.asarray([1920, 1080], dtype=np.int32),
    )
    with env.begin(write=True) as txn:
        txn.put(b"data/previews/demo/a.jpg", buf.getvalue())
    env.close()

    eng.unload_v14_models()
    loaded = eng.load_aliked_from_lmdb("data/previews/demo/a.jpg", index_dir=tmp_path)
    eng.unload_v14_models()
    assert loaded is not None
    assert loaded["keypoints"].shape == (5, 2)
    assert loaded["image_size"] == (640, 360)
    assert loaded["orig_size"] == (1920, 1080)
