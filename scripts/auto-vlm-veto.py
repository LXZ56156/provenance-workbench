#!/usr/bin/env python3
"""Use local Qwen3-VL attributes as a conservative room/outfit veto.

Only the remaining auto-accepted decisions are inspected. The VLM never
promotes a candidate; it can only abstain when room objects and clothing colors
both disagree.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
import sys
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import catalog_previews  # noqa: E402

COLOR_ALIASES = {
    "white": {"white", "off-white", "cream", "ivory"},
    "black": {"black", "dark", "charcoal"},
    "pink": {"pink", "magenta", "fuchsia", "rose"},
    "red": {"red", "crimson", "burgundy"},
    "blue": {"blue", "navy", "teal", "cyan"},
    "green": {"green", "lime", "olive"},
    "yellow": {"yellow", "gold", "neon yellow"},
    "purple": {"purple", "violet", "lilac"},
    "orange": {"orange", "peach"},
    "brown": {"brown", "tan", "beige"},
    "grey": {"grey", "gray", "silver"},
}


def load_script(name: str, relative: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def color_group(value: str | None) -> str | None:
    if not value:
        return None
    text = str(value).lower().strip()
    for group, aliases in COLOR_ALIASES.items():
        if any(alias in text for alias in aliases):
            return group
    return text


def attributes_for(module, model, processor, path: Path, device: str) -> dict:
    from PIL import Image
    import torch
    image = Image.open(path).convert("RGB")
    image.thumbnail((384, 384), Image.Resampling.LANCZOS)
    messages = [{"role": "user", "content": [
        {"type": "image", "image": image},
        {"type": "text", "text": module.PROMPT},
    ]}]
    inputs = processor.apply_chat_template(
        messages, tokenize=True, add_generation_prompt=True,
        return_dict=True, return_tensors="pt",
    ).to(device)
    with torch.inference_mode():
        output = model.generate(**inputs, max_new_tokens=64, do_sample=False)
    text = processor.batch_decode(output[:, inputs.input_ids.shape[1]:], skip_special_tokens=True)[0]
    return module.parse_json(text)


def similarity(left: dict, right: dict) -> dict:
    left_objects = {str(item).lower() for item in (left.get("room_objects") or []) if item}
    right_objects = {str(item).lower() for item in (right.get("room_objects") or []) if item}
    union = left_objects | right_objects
    jaccard = len(left_objects & right_objects) / len(union) if union else None
    colors = 0
    available = 0
    for key in ("upper_color", "lower_color", "glove_color"):
        a = color_group(left.get(key))
        b = color_group(right.get(key))
        if a and b:
            available += 1
            if a == b:
                colors += 1
    return {"room_jaccard": jaccard, "color_matches": colors, "colors_available": available}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--decisions", default=str(ROOT / "runs/visual-auto-20261026/decisions-all-precision.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--model", default="Qwen/Qwen3-VL-2B-Instruct")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--out", default=str(ROOT / "runs/visual-auto-20261026/vlm-veto.json"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    import torch
    from transformers import AutoModelForImageTextToText, AutoProcessor

    module = load_script("vlm_attributes", "scripts/visual-vlm-attributes.py")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(args.model)
    model = AutoModelForImageTextToText.from_pretrained(
        args.model, dtype=torch.bfloat16,
        device_map="cuda" if device == "cuda" else "auto",
    ).eval()

    payload = json.loads(Path(args.decisions).read_text(encoding="utf-8"))
    conn = sqlite3.connect(args.catalog)
    wanted = [row for row in payload["decisions"] if row["decision"] == "auto_accept"]
    if args.limit > 0:
        wanted = wanted[: args.limit]
    rows = []
    for decision in wanted:
        scene_id = decision["selected"]["scene_id"]
        frames = [ROOT / path for path in (decision.get("frames") or [])[:2]]
        previews = [ROOT / path for path in catalog_previews(conn, scene_id, limit=2)]
        frame_attributes = [attributes_for(module, model, processor, path, device) for path in frames]
        preview_attributes = [attributes_for(module, model, processor, path, device) for path in previews]
        pairs = [similarity(a, b) for a in frame_attributes for b in preview_attributes]
        best = max(
            pairs,
            key=lambda pair: (pair["room_jaccard"] if pair["room_jaccard"] is not None else -1,
                              pair["color_matches"]),
            default={"room_jaccard": None, "color_matches": 0, "colors_available": 0},
        )
        veto = (
            best["room_jaccard"] is not None
            and best["colors_available"] > 0
            and best["room_jaccard"] == 0
            and best["color_matches"] == 0
        )
        row = {
            "task_id": decision["task_id"],
            "scene_id": scene_id,
            **best,
            "veto": veto,
            "frame_attributes": frame_attributes,
            "preview_attributes": preview_attributes,
        }
        rows.append(row)
        if veto and args.apply:
            decision["decision"] = "abstain"
            decision["reason"] = "vlm_veto"
            decision["vlm_similarity"] = best
            decision.pop("selected", None)

    result = {"decisions": args.decisions, "applied": args.apply, "rows": rows,
              "vetoed": sum(1 for row in rows if row["veto"])}
    out_path = Path(args.out)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    if args.apply:
        Path(args.decisions).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    for row in rows:
        print(f"{row['task_id']} veto={row['veto']} room={row['room_jaccard']} "
              f"colors={row['color_matches']}/{row['colors_available']} {row['scene_id'][:35]}")
    print(json.dumps({key: value for key, value in result.items() if key != "rows"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
