#!/usr/bin/env python3
"""Build a labeled contact sheet from local images for manual visual audit.

Usage:
  python scripts/contact-sheet.py --out runs/.../contact.jpg \
    --row "target=path1,path2" --row "candidate=path3,path4"

Each --row is a labeled group; images in a group are placed left-to-right.
"""
import argparse
import os
import sys

from PIL import Image, ImageDraw, ImageFont

CELL_W = 320
CELL_H = 190
PAD = 6
LABEL_H = 22


def load(path, cell_w, cell_h):
    image = Image.open(path).convert("RGB")
    image.thumbnail((cell_w, cell_h))
    return image


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--row", action="append", default=[])
    parser.add_argument("--cell-width", type=int, default=CELL_W)
    args = parser.parse_args()
    cell_w = args.cell_width
    cell_h = int(args.cell_width * 0.6)

    rows = []
    for spec in args.row:
        label, _, paths = spec.partition("=")
        images = []
        for path in paths.split(","):
            path = path.strip()
            if not path:
                continue
            if not os.path.exists(path):
                print(f"missing: {path}", file=sys.stderr)
                continue
            images.append((os.path.basename(path), load(path, cell_w, cell_h)))
        rows.append((label, images))
    if not rows:
        raise SystemExit("no images")

    cols = max(len(images) for _, images in rows)
    width = cols * (cell_w + PAD) + PAD
    height = len(rows) * (cell_h + LABEL_H + PAD) + PAD
    sheet = Image.new("RGB", (width, height), (24, 24, 24))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.truetype("arial.ttf", 15)
    except OSError:
        font = ImageFont.load_default()

    y = PAD
    for label, images in rows:
        draw.text((PAD, y), label, fill=(255, 220, 120), font=font)
        y += LABEL_H
        x = PAD
        for name, image in images:
            sheet.paste(image, (x, y))
            draw.text((x + 3, y + image.height - 16), name[:44], fill=(230, 230, 230), font=font)
            x += cell_w + PAD
        y += cell_h + PAD

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    sheet.save(args.out, quality=88)
    print(f"wrote {args.out} {sheet.size}")


if __name__ == "__main__":
    main()
