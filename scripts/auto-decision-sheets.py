#!/usr/bin/env python3
"""Build review contact sheets for auto-accepted decisions (local only)."""
from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import catalog_previews  # noqa: E402

CELL_W = 320
CELL_H = 220
PAD = 8


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def fit(path: Path) -> Image.Image | None:
    try:
        image = Image.open(path).convert("RGB")
    except Exception:
        return None
    image.thumbnail((CELL_W - 2 * PAD, CELL_H - 2 * PAD), Image.Resampling.LANCZOS)
    cell = Image.new("RGB", (CELL_W, CELL_H), (20, 20, 20))
    cell.paste(image, ((CELL_W - image.width) // 2, (CELL_H - image.height) // 2))
    return cell


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out-dir", default=str(ROOT / "runs/visual-auto-20261026/sheets"))
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--task-ids", nargs="*", default=[])
    args = parser.parse_args()

    payload = load_json(Path(args.decisions))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(args.catalog)
    selected = [
        row for row in payload["decisions"]
        if row["decision"] == "auto_accept" and row.get("selected")
        and (not args.task_ids or row["task_id"] in args.task_ids)
    ]
    if args.limit > 0:
        selected = selected[: args.limit]
    manifest = []
    for decision in selected:
        scene_id = decision["selected"]["scene_id"]
        frames = [ROOT / path for path in decision.get("frames", [])[:4] if (ROOT / path).exists()]
        previews = [ROOT / path for path in catalog_previews(conn, scene_id, limit=4)]
        images = [fit(path) for path in frames + previews]
        images = [image for image in images if image is not None]
        if not images:
            continue
        columns = min(4, len(images))
        rows = (len(images) + columns - 1) // columns
        sheet = Image.new("RGB", (columns * CELL_W, rows * CELL_H + 28), (0, 0, 0))
        draw = ImageDraw.Draw(sheet)
        selected = decision["selected"]
        score = selected.get("score", selected.get("probability"))
        draw.text((6, 6),
                  f"{decision['task_id']}  {scene_id}  score={score}  "
                  f"margin={selected.get('margin')}",
                  fill=(255, 255, 255))
        for index, image in enumerate(images):
            sheet.paste(image, ((index % columns) * CELL_W, 28 + (index // columns) * CELL_H))
        path = out_dir / f"{decision['task_id']}.jpg"
        sheet.save(path, quality=88)
        manifest.append({
            "task_id": decision["task_id"],
            "scene_id": scene_id,
            "score": score,
            "margin": selected.get("margin"),
            "frames": len(frames),
            "previews": len(previews),
            "sheet": path.resolve().relative_to(ROOT).as_posix(),
        })
    index_path = out_dir / "index.json"
    index_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"sheets": len(manifest), "out_dir": out_dir.as_posix()}, ensure_ascii=False))
    for row in manifest:
        print(f"{row['task_id']} {row['scene_id']} score={row['score']} margin={row['margin']} "
              f"frames={row['frames']} previews={row['previews']} -> {row['sheet']}")


if __name__ == "__main__":
    main()
