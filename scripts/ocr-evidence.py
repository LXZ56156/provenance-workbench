#!/usr/bin/env python3
"""Local OCR evidence for Mike candidate review.

Reads target frames and public candidate previews, runs RapidOCR on CPU, and
records text/logo/watermark hits. It does not download media, call the network,
or write archive approvals.

Usage:
  python scripts/ocr-evidence.py --results runs/.../results.json --out data/mike/ocr-evidence.json
  python scripts/ocr-evidence.py --images path1,path2 --out data/mike/ocr-evidence.json
"""
import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BRANDS = {
    "EVIL ANGEL": re.compile(r"EVIL\s*ANGEL", re.I),
    "PERVCITY": re.compile(r"PERV\s*CITY|PERVCITY", re.I),
    "TRUE ANAL": re.compile(r"TRUE\s*ANAL|TRUEANAL", re.I),
    "ALL ANAL": re.compile(r"ALL\s*ANAL|ALLANAL", re.I),
    "NYMPHO": re.compile(r"NYMPHO", re.I),
    "SWALLOWED": re.compile(r"SWALLOWED", re.I),
    "ANAL ONLY": re.compile(r"ANAL\s*ONLY|ANALONLY", re.I),
    "MIKE ADRIANO": re.compile(r"MIKE\s+ADRIANO", re.I),
    "THROAT TRAINING": re.compile(r"THROAT\s+TRAINING", re.I),
    "AMERICAN COCKSUCKING SLUTS": re.compile(r"AMERICAN\s+COCKSUCKING\s+SLUTS", re.I),
    "BANGBROS": re.compile(r"BANG\s*BROS", re.I),
}


def relative(path):
    path = Path(path)
    try:
        return str(path.relative_to(ROOT)).replace("\\", "/")
    except ValueError:
        return str(path)


def load_engine():
    try:
        from rapidocr_onnxruntime import RapidOCR
    except Exception as error:  # pragma: no cover - environment dependent
        raise SystemExit(f"RapidOCR unavailable: {error}")
    return RapidOCR()


def ocr_image(engine, path):
    result, _ = engine(str(path))
    rows = []
    brands = set()
    texts = []
    for row in result or []:
        box, text, score = row[0], str(row[1]), float(row[2])
        rows.append({"text": text, "score": round(score, 4), "box": box})
        texts.append(text)
        for name, pattern in BRANDS.items():
            if pattern.search(text):
                brands.add(name)
    return {"path": relative(path), "text": " | ".join(texts), "brands": sorted(brands),
            "items": rows, "text_count": len(rows)}


def collect(results):
    tasks = []
    for task in results.get("tasks", []):
        frames = [ROOT / ref for ref in task.get("frames", [])]
        candidates = []
        for candidate in task.get("candidates", []):
            candidates.append({
                "scene_id": candidate.get("scene_id"),
                "title": candidate.get("title"),
                "previews": [ROOT / ref for ref in candidate.get("previews", [])],
            })
        tasks.append({"task_id": task.get("task_id"), "frames": frames, "candidates": candidates})
    return tasks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--results", default=None)
    parser.add_argument("--images", default=None)
    parser.add_argument("--out", default=str(ROOT / "data/mike/ocr-evidence.json"))
    parser.add_argument("--max-images", type=int, default=0)
    args = parser.parse_args()

    engine = load_engine()
    cache = {}
    output = {"schema_version": 1, "source": args.results or "images", "cloud_writes": 0,
              "network_calls": 0, "tasks": []}

    def scan(path):
        key = str(path)
        if key not in cache:
            cache[key] = ocr_image(engine, path) if path.exists() else {
                "path": relative(path), "text": "", "brands": [], "items": [], "error": "missing"}
        return cache[key]

    if args.images:
        paths = [ROOT / value.strip() for value in args.images.split(",") if value.strip()]
        if args.max_images > 0:
            paths = paths[:args.max_images]
        output["images"] = [scan(path) for path in paths]
    elif args.results:
        results = json.loads((ROOT / args.results).read_text(encoding="utf-8"))
        for task in collect(results):
            frames = task["frames"][:args.max_images] if args.max_images > 0 else task["frames"]
            candidates = []
            for candidate in task["candidates"]:
                previews = candidate["previews"][:args.max_images] if args.max_images > 0 else candidate["previews"]
                candidates.append({**candidate, "previews": [scan(path) for path in previews]})
            output["tasks"].append({"task_id": task["task_id"],
                                    "frames": [scan(path) for path in frames],
                                    "candidates": candidates})
    else:
        raise SystemExit("--results or --images required")

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(output, indent=2, ensure_ascii=False), encoding="utf-8")
    brand_tasks = sum(1 for task in output["tasks"]
                      if any(row["brands"] for row in task["frames"])
                      or any(row["brands"] for candidate in task["candidates"] for row in candidate["previews"]))
    print(json.dumps({"out": args.out, "tasks": len(output["tasks"]), "images": len(cache),
                      "tasks_with_brand_text": brand_tasks, "cloud_writes": 0}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
