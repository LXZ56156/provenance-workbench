#!/usr/bin/env python3
"""路径 B · 本地 0 CU Stage 1–4 去重帧与精排队列导出工具。

功能：
1. 从 `runs/<run_id>/run.sqlite`（或指定任务）收集全量去重帧（12–16 帧/任务），
   精确保留每张原图的本地确定性指纹 `(frame_key, mtime_ns, size_bytes)`，确保云端提取的掩码与向量
   回传合并进 `data/visual/v14/feature_cache.sqlite` 后 100% 命中本地缓存；
2. 本地 0 CU 预缩放至 28px 网格对齐的 JPEG (quality=92) 打包为 `v14_frames.tar`；
3. 可选同步导出 Stage 4 重排队列（供 L4 原生 vLLM `/score` 跑 `Qwen3-VL-Reranker-8B`）及 Stage 3 RoMa v2 几何对。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import sys
import tarfile
from pathlib import Path
from typing import Any

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from lib.v14_feature_cache import frame_fingerprint
from lib.v14_run_store import V14RunStore

GRID = 28


def _resolve_path(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def _resize_jpeg(img: Image.Image, *, max_side: int = 896, quality: int = 92) -> bytes:
    im = img.convert("RGB")
    w, h = im.size
    if w <= 0 or h <= 0:
        im = Image.new("RGB", (GRID * 2, GRID * 2), (16, 16, 16))
        w, h = im.size
    scale = min(1.0, float(max_side) / float(max(w, h)))
    nw = max(GRID, int(round((w * scale) / GRID)) * GRID)
    nh = max(GRID, int(round((h * scale) / GRID)) * GRID)
    if (nw, nh) != (w, h):
        im = im.resize((nw, nh), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def export_stage1_4_bundle(
    *,
    run_id: str = "v14-full-eval",
    out_tar: Path | None = None,
    max_frames: int = 14,
    max_side: int = 896,
    include_rerank_queue: bool = True,
    max_rerank_cands: int = 15,
    max_rerank_query_frames: int = 4,
    max_rerank_cand_previews: int = 3,
    limit: int = 0,
    tasks_filter: set[str] | None = None,
) -> dict[str, Any]:
    run_dir = ROOT / "runs" / run_id
    tar_path = out_tar or (run_dir / "v14_frames.tar")
    tar_path.parent.mkdir(parents=True, exist_ok=True)

    with V14RunStore(run_dir) as store:
        all_tasks = store.load_all_tasks()

    tids = sorted(all_tasks.keys())
    if tasks_filter:
        tids = [t for t in tids if t in tasks_filter]
    if limit > 0:
        tids = tids[:limit]

    frame_records: dict[str, dict[str, Any]] = {}  # frame_key -> record
    img_bytes: dict[str, bytes] = {}  # tar_rel -> bytes
    rerank_tasks: list[dict[str, Any]] = []
    missing_images = 0

    def _register(raw_path: str) -> str | None:
        nonlocal missing_images
        fp = frame_fingerprint(raw_path)
        if fp is None:
            missing_images += 1
            return None
        frame_key, mtime_ns, size_bytes = fp
        if frame_key in frame_records:
            return frame_records[frame_key]["tar_path"]
        p = _resolve_path(raw_path)
        try:
            with Image.open(p) as im:
                orig_w, orig_h = im.size
                data = _resize_jpeg(im, max_side=max_side)
        except Exception:
            missing_images += 1
            return None
        digest = hashlib.sha1(frame_key.encode("utf-8")).hexdigest()[:16]
        rel = f"images/{digest}.jpg"
        frame_records[frame_key] = {
            "frame_key": frame_key,
            "mtime_ns": mtime_ns,
            "size_bytes": size_bytes,
            "orig_w": orig_w,
            "orig_h": orig_h,
            "tar_path": rel,
        }
        img_bytes[rel] = data
        return rel

    for tid in tids:
        entry = all_tasks[tid]
        q_frames_raw = (entry.get("frames") or [])[:max_frames]
        q_rels: list[str] = []
        for f in q_frames_raw:
            rel = _register(f)
            if rel:
                q_rels.append(rel)

        if include_rerank_queue and q_rels and (entry.get("candidates") or []) and not entry.get("user_locked"):
            cands_out: list[dict[str, Any]] = []
            for cand in [c for c in (entry.get("candidates") or []) if c.get("previews")][:max_rerank_cands]:
                prev_rels: list[str] = []
                for pp in (cand.get("previews") or [])[:max_rerank_cand_previews]:
                    rel = _register(pp)
                    if rel:
                        prev_rels.append(rel)
                if prev_rels:
                    cands_out.append({
                        "scene_id": cand.get("scene_id"),
                        "title": cand.get("title"),
                        "studio": cand.get("studio"),
                        "previews": prev_rels,
                    })
            if cands_out:
                rerank_tasks.append({
                    "task_id": tid,
                    "query_frames": q_rels[:max_rerank_query_frames],
                    "candidates": cands_out,
                })

    manifest = {
        "schema_version": 1,
        "run_id": run_id,
        "max_side": max_side,
        "frame_count": len(frame_records),
        "rerank_task_count": len(rerank_tasks),
        "frames": list(frame_records.values()),
        "rerank_tasks": rerank_tasks,
    }
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=1).encode("utf-8")

    tmp_tar = tar_path.with_suffix(".tar.tmp")
    with tarfile.open(tmp_tar, "w") as tf:
        mi = tarfile.TarInfo(name="manifest.json")
        mi.size = len(manifest_bytes)
        tf.addfile(mi, io.BytesIO(manifest_bytes))
        for rel, data in sorted(img_bytes.items()):
            ti = tarfile.TarInfo(name=rel)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    tmp_tar.replace(tar_path)

    return {
        "ok": True,
        "run_id": run_id,
        "tar_path": str(tar_path),
        "size_mb": round(tar_path.stat().st_size / (1024 * 1024), 2),
        "task_count": len(tids),
        "unique_frames": len(frame_records),
        "rerank_tasks": len(rerank_tasks),
        "missing_images": missing_images,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="路径 B：导出本地预缩放 Stage 1-4 去重帧与精排队列 (.tar)")
    ap.add_argument("--run-id", default="v14-full-eval")
    ap.add_argument("--out", default="")
    ap.add_argument("--max-frames", type=int, default=14)
    ap.add_argument("--max-side", type=int, default=896)
    ap.add_argument("--no-rerank-queue", action="store_true")
    ap.add_argument("--max-rerank-cands", type=int, default=15)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--tasks", default="")
    args = ap.parse_args(argv)

    t_filter = {x.strip() for x in args.tasks.split(",") if x.strip()} or None
    res = export_stage1_4_bundle(
        run_id=args.run_id,
        out_tar=Path(args.out) if args.out else None,
        max_frames=args.max_frames,
        max_side=args.max_side,
        include_rerank_queue=not args.no_rerank_queue,
        max_rerank_cands=args.max_rerank_cands,
        limit=args.limit,
        tasks_filter=t_filter,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
