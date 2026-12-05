#!/usr/bin/env python3
"""路径 A · 本地 0 CU Stage 5 待审任务预缩放导出工具。

功能：
1. 从 `runs/<run_id>/run.sqlite` 提取尚未完成 Stage 5 的任务 + `pending_35b` 队列任务；
2. 本地 0 CU 预缩放全部唯一查询帧与候选剧照（对齐 Qwen3-VL 28px 网格，长边 <= 896，JPEG quality=92）；
3. 打包为单个轻量 `colab_stage5_queue.tar`（含 `manifest.json` 与去重 `images/<hash>.jpg`），
   砍掉 60%+ 上传体积并彻底消除 Colab 端 CPU 图像解码瓶颈。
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

from lib.v14_run_store import V14RunStore

GRID = 28


def _resolve_path(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def resize_align_28(img: Image.Image, *, max_side: int = 896, quality: int = 92) -> bytes:
    """将图片按 28px 网格等比预缩放并编码为高质量 JPEG（适配 Qwen3-VL 视觉编码器）。"""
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


def _load_user_notes(task_id: str) -> str:
    fb_path = ROOT / "data" / "twitter-match" / "labels" / f"{task_id}.json"
    if not fb_path.exists():
        return ""
    try:
        doc = json.loads(fb_path.read_text(encoding="utf-8"))
        return str(doc.get("notes") or doc.get("user_notes") or "").strip()
    except Exception:
        return ""


def export_stage5_queue(
    *,
    run_id: str = "v14-full-eval",
    out_tar: Path | None = None,
    include_pending_35b: bool = True,
    max_candidates: int = 5,
    max_frames: int = 4,
    max_previews: int = 4,
    max_side: int = 896,
    limit: int = 0,
    tasks_filter: set[str] | None = None,
) -> dict[str, Any]:
    run_dir = ROOT / "runs" / run_id
    tar_path = out_tar or (run_dir / "colab_stage5_queue.tar")
    tar_path.parent.mkdir(parents=True, exist_ok=True)

    with V14RunStore(run_dir) as store:
        all_tasks = store.load_all_tasks()
        p35_rows = store.list_pending_35b() if include_pending_35b else []
        p35_ids = {r["task_id"] for r in p35_rows}

    selected: list[tuple[str, dict[str, Any], bool]] = []
    for tid in sorted(all_tasks.keys()):
        if tasks_filter and tid not in tasks_filter:
            continue
        entry = all_tasks[tid]
        if entry.get("user_locked"):
            continue
        cands = [c for c in (entry.get("candidates") or []) if c.get("previews")]
        if not cands:
            continue
        in_p35 = tid in p35_ids
        if (not entry.get("vlm")) or in_p35:
            selected.append((tid, entry, in_p35))

    if limit > 0:
        selected = selected[:limit]

    img_map: dict[str, str] = {}  # abs_path -> tar_rel_path
    img_bytes_cache: dict[str, bytes] = {}
    manifest_tasks: list[dict[str, Any]] = []
    missing_images = 0

    def _register_image(raw_path: str) -> str | None:
        nonlocal missing_images
        p = _resolve_path(raw_path)
        key = str(p.resolve())
        if key in img_map:
            return img_map[key]
        if not p.exists():
            missing_images += 1
            return None
        try:
            with Image.open(p) as im:
                data = resize_align_28(im, max_side=max_side)
        except Exception:
            missing_images += 1
            return None
        digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
        rel = f"images/{digest}.jpg"
        img_map[key] = rel
        img_bytes_cache[rel] = data
        return rel

    for tid, entry, in_p35 in selected:
        q_frames: list[str] = []
        for fp in (entry.get("frames") or [])[:max_frames]:
            rel = _register_image(fp)
            if rel:
                q_frames.append(rel)
        if not q_frames:
            continue

        cands_out: list[dict[str, Any]] = []
        for cand in [c for c in (entry.get("candidates") or []) if c.get("previews")][:max_candidates]:
            prevs: list[str] = []
            for pp in (cand.get("previews") or [])[:max_previews]:
                rel = _register_image(pp)
                if rel:
                    prevs.append(rel)
            if not prevs:
                continue
            cands_out.append({
                "scene_id": cand.get("scene_id"),
                "title": cand.get("title"),
                "studio": cand.get("studio"),
                "cast": cand.get("cast") or cand.get("actors") or [],
                "date": cand.get("date"),
                "score": cand.get("score"),
                "face_similarity": cand.get("face_similarity"),
                "fg_inliers": cand.get("fg_inliers"),
                "bg_inliers": cand.get("bg_inliers"),
                "previews": prevs,
            })
        if not cands_out:
            continue

        manifest_tasks.append({
            "task_id": tid,
            "is_pending_35b": in_p35,
            "actor_hints": (entry.get("actor_hints") or [])[:6],
            "watermarks": (entry.get("watermarks") or [])[:4],
            "user_notes": _load_user_notes(tid),
            "query_frames": q_frames,
            "candidates": cands_out,
        })

    manifest = {
        "schema_version": 1,
        "run_id": run_id,
        "max_side": max_side,
        "task_count": len(manifest_tasks),
        "pending_35b_count": sum(1 for t in manifest_tasks if t["is_pending_35b"]),
        "unique_images": len(img_bytes_cache),
        "tasks": manifest_tasks,
    }
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=1).encode("utf-8")

    tmp_tar = tar_path.with_suffix(".tar.tmp")
    with tarfile.open(tmp_tar, "w") as tf:
        mi = tarfile.TarInfo(name="manifest.json")
        mi.size = len(manifest_bytes)
        tf.addfile(mi, io.BytesIO(manifest_bytes))
        for rel, data in sorted(img_bytes_cache.items()):
            ti = tarfile.TarInfo(name=rel)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    tmp_tar.replace(tar_path)

    size_mb = round(tar_path.stat().st_size / (1024 * 1024), 2)
    return {
        "ok": True,
        "run_id": run_id,
        "tar_path": str(tar_path),
        "size_mb": size_mb,
        "task_count": len(manifest_tasks),
        "pending_35b_count": manifest["pending_35b_count"],
        "unique_images": len(img_bytes_cache),
        "missing_images": missing_images,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="路径 A：导出本地预缩放 Stage 5 待审包 (.tar)")
    ap.add_argument("--run-id", default="v14-full-eval")
    ap.add_argument("--out", default="")
    ap.add_argument("--no-pending-35b", action="store_true")
    ap.add_argument("--max-candidates", type=int, default=5)
    ap.add_argument("--max-frames", type=int, default=4)
    ap.add_argument("--max-previews", type=int, default=4)
    ap.add_argument("--max-side", type=int, default=896)
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--tasks", default="", help="逗号分隔指定 task_id")
    args = ap.parse_args(argv)

    t_filter = {x.strip() for x in args.tasks.split(",") if x.strip()} or None
    summary = export_stage5_queue(
        run_id=args.run_id,
        out_tar=Path(args.out) if args.out else None,
        include_pending_35b=not args.no_pending_35b,
        max_candidates=args.max_candidates,
        max_frames=args.max_frames,
        max_previews=args.max_previews,
        max_side=args.max_side,
        limit=args.limit,
        tasks_filter=t_filter,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
