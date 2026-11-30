#!/usr/bin/env python3
"""Extract structured, non-explicit visual attributes with a local Qwen3-VL model.

Used only on the benchmark's top candidates and quality-filtered target frames.
The output is an auxiliary feature; it never triggers an archive decision alone.
"""
from __future__ import annotations

import argparse
import json
import re
from datetime import datetime, timezone
from pathlib import Path

import torch
from PIL import Image
from transformers import AutoModelForImageTextToText, AutoProcessor

ROOT = Path(__file__).resolve().parents[1]
PROMPT = (
    "Return JSON only. Focus only on visible clothing and background. Keys: "
    "upper_color (one common color name or null), lower_color, glove_color, "
    "room_objects (array of up to 3 short nouns), tattoo_visible (true/false/null). "
    "Use null when not visible. Do not mention nudity or sexual acts."
)


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def parse_json(text: str) -> dict:
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        return {"parse_error": True, "raw": text.strip()[:400]}
    try:
        value = json.loads(match.group(0))
    except json.JSONDecodeError:
        return {"parse_error": True, "raw": text.strip()[:400]}
    if not isinstance(value, dict):
        return {"parse_error": True, "raw": text.strip()[:400]}
    return value


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--eval", default=str(ROOT / "runs/visual-matching-v2-20261026/baseline/eval.json"))
    parser.add_argument("--out", default=str(ROOT / "data/eval/vlm-attributes.json"))
    parser.add_argument("--model", default="Qwen/Qwen3-VL-2B-Instruct")
    parser.add_argument("--max-frames", type=int, default=3)
    parser.add_argument("--max-previews", type=int, default=3)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--image-max", type=int, default=384)
    args = parser.parse_args()

    benchmark = load_json(Path(args.benchmark))
    base_eval = load_json(Path(args.eval))
    base_candidates = {}
    for candidate in base_eval["candidates"]:
        base_candidates[(candidate["entry_id"], candidate["candidate_scene_id"])] = candidate

    wanted: list[str] = []
    for entry in benchmark["entries"]:
        if not entry.get("positive_scene_id"):
            continue
        frames = entry["frames"][: args.max_frames]
        candidates = sorted(
            entry["candidates"],
            key=lambda c: base_candidates.get((entry["entry_id"], c["scene_id"]), {}).get(
                "outfit_hsv_frames_50", 0
            ),
            reverse=True,
        )[:3]
        if not any(c["role"] == "positive" for c in candidates):
            continue
        for path in frames:
            if (ROOT / path).exists() and path not in wanted:
                wanted.append(path)
        for candidate in candidates:
            for path in (candidate.get("previews") or [])[: args.max_previews]:
                if (ROOT / path).exists() and path not in wanted:
                    wanted.append(path)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    processor = AutoProcessor.from_pretrained(args.model)
    model = AutoModelForImageTextToText.from_pretrained(
        args.model, dtype=torch.bfloat16,
        device_map="cuda" if device == "cuda" else "auto",
    ).eval()
    attributes: dict[str, dict] = {}
    out_path = Path(args.out)
    if out_path.exists():
        try:
            attributes = load_json(out_path).get("attributes", {})
        except Exception:
            attributes = {}
    wanted = [path for path in wanted if path not in attributes]
    if args.limit > 0:
        wanted = wanted[: args.limit]
    for index, path in enumerate(wanted, 1):
        try:
            image = Image.open(ROOT / path).convert("RGB")
            image.thumbnail((args.image_max, args.image_max), Image.Resampling.LANCZOS)
            messages = [{"role": "user", "content": [
                {"type": "image", "image": image},
                {"type": "text", "text": PROMPT},
            ]}]
            inputs = processor.apply_chat_template(
                messages, tokenize=True, add_generation_prompt=True,
                return_dict=True, return_tensors="pt",
            ).to(device)
            with torch.inference_mode():
                output = model.generate(**inputs, max_new_tokens=64, do_sample=False)
            text = processor.batch_decode(
                output[:, inputs.input_ids.shape[1]:], skip_special_tokens=True
            )[0]
            attributes[path] = parse_json(text)
        except Exception as error:
            attributes[path] = {"error": str(error)[:300]}
        print(f"{index}/{len(wanted)} {path}", flush=True)
        if index % 10 == 0:
            partial = {
                "schema_version": 1,
                "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "model": args.model,
                "prompt": PROMPT,
                "images": len(attributes),
                "attributes": attributes,
            }
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.out).write_text(json.dumps(partial, ensure_ascii=False, indent=1), encoding="utf-8")
    result = {
        "schema_version": 1,
        "created_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model": args.model,
        "prompt": PROMPT,
        "images": len(attributes),
        "attributes": attributes,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({"images": len(attributes), "out": str(out_path)}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
