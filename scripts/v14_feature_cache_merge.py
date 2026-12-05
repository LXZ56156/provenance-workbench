#!/usr/bin/env python3
"""路径 B · 云端特征库增量合并工具（将 feature_cache_cloud.sqlite 合并回本地 feature_cache.sqlite）。

功能：
1. 原子事务合并 `features` 表与 `kv_json` 表；
2. 默认采用 `INSERT OR IGNORE`（保护本地已有条目），传入 `--overwrite` 时采用 `ON CONFLICT DO UPDATE`；
3. 支持 `--dry-run` 预览新增/冲突统计，并输出合并前后 `(kind, version)` 分布验收数据。
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_LOCAL_DB = ROOT / "data" / "visual" / "v14" / "feature_cache.sqlite"


def _ensure_schema(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS features (
            frame_key TEXT NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            meta_json TEXT NOT NULL,
            blob BLOB NOT NULL,
            PRIMARY KEY (frame_key, kind, version)
        );
        CREATE TABLE IF NOT EXISTS kv_json (
            cache_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY (cache_key, kind, version)
        );
        """
    )
    conn.commit()


def merge_feature_caches(
    cloud_db: Path,
    local_db: Path = DEFAULT_LOCAL_DB,
    *,
    overwrite: bool = False,
    dry_run: bool = False,
) -> dict[str, Any]:
    if not cloud_db.exists():
        raise FileNotFoundError(f"云端特征库不存在: {cloud_db}")

    local_db.parent.mkdir(parents=True, exist_ok=True)
    src = sqlite3.connect(str(cloud_db), timeout=30.0)
    dst = sqlite3.connect(str(local_db), timeout=30.0)
    try:
        _ensure_schema(dst)
        before_features = dict(
            (f"{k}:{v}", c)
            for k, v, c in dst.execute("SELECT kind, version, COUNT(*) FROM features GROUP BY kind, version")
        )
        before_kv = dict(
            (f"{k}:{v}", c)
            for k, v, c in dst.execute("SELECT kind, version, COUNT(*) FROM kv_json GROUP BY kind, version")
        )

        src_feat_rows = src.execute(
            "SELECT frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob FROM features"
        ).fetchall()
        src_kv_rows = src.execute(
            "SELECT cache_key, kind, version, payload_json FROM kv_json"
        ).fetchall()

        existing_feat_keys = {
            (r[0], r[1], r[2]) for r in dst.execute("SELECT frame_key, kind, version FROM features")
        }
        existing_kv_keys = {
            (r[0], r[1], r[2]) for r in dst.execute("SELECT cache_key, kind, version FROM kv_json")
        }

        feat_new = sum(1 for r in src_feat_rows if (r[0], r[3], r[4]) not in existing_feat_keys)
        feat_conflict = len(src_feat_rows) - feat_new
        kv_new = sum(1 for r in src_kv_rows if (r[0], r[1], r[2]) not in existing_kv_keys)
        kv_conflict = len(src_kv_rows) - kv_new

        if not dry_run:
            if overwrite:
                dst.executemany(
                    "INSERT INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(frame_key, kind, version) DO UPDATE SET "
                    "mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes, "
                    "meta_json=excluded.meta_json, blob=excluded.blob",
                    src_feat_rows,
                )
                dst.executemany(
                    "INSERT INTO kv_json(cache_key, kind, version, payload_json) VALUES (?, ?, ?, ?) "
                    "ON CONFLICT(cache_key, kind, version) DO UPDATE SET payload_json=excluded.payload_json",
                    src_kv_rows,
                )
            else:
                dst.executemany(
                    "INSERT OR IGNORE INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)",
                    src_feat_rows,
                )
                dst.executemany(
                    "INSERT OR IGNORE INTO kv_json(cache_key, kind, version, payload_json) VALUES (?, ?, ?, ?)",
                    src_kv_rows,
                )
            dst.commit()

        after_features = dict(
            (f"{k}:{v}", c)
            for k, v, c in dst.execute("SELECT kind, version, COUNT(*) FROM features GROUP BY kind, version")
        )
        after_kv = dict(
            (f"{k}:{v}", c)
            for k, v, c in dst.execute("SELECT kind, version, COUNT(*) FROM kv_json GROUP BY kind, version")
        )
        return {
            "ok": True,
            "dry_run": dry_run,
            "overwrite": overwrite,
            "cloud_db": str(cloud_db),
            "local_db": str(local_db),
            "source_features": len(src_feat_rows),
            "features_new": feat_new,
            "features_conflict": feat_conflict,
            "source_kv_json": len(src_kv_rows),
            "kv_new": kv_new,
            "kv_conflict": kv_conflict,
            "before_features": before_features,
            "after_features": after_features,
            "before_kv_json": before_kv,
            "after_kv_json": after_kv,
        }
    finally:
        src.close()
        dst.close()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="路径 B：将云端 feature_cache_cloud.sqlite 增量合并回本地")
    ap.add_argument("--cloud-db", required=True, help="云端拉回的 feature_cache_cloud.sqlite 路径")
    ap.add_argument("--local-db", default=str(DEFAULT_LOCAL_DB))
    ap.add_argument("--overwrite", action="store_true", help="冲突时用云端记录覆盖本地")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    res = merge_feature_caches(
        Path(args.cloud_db),
        Path(args.local_db),
        overwrite=args.overwrite,
        dry_run=args.dry_run,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
