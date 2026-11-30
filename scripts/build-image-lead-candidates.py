"""Rank catalog scenes from cached Lens/Yandex leads against task frames.

This is a local, read-only experiment. It does not write the cloud and does not
treat a lead thumbnail as an official scene; official catalog scenes are kept
separate from public mirror thumbnails.
"""
import json
import re
import sqlite3
import sys
import unicodedata
from pathlib import Path

import numpy as np

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(r"D:\projects\PikPak")
sys.path.insert(0, str(ROOT / "scripts" / "lib"))
from visual_features import (  # noqa: E402
    dino_embedding, outfit_color_signature, outfit_similarity, sift_match, sift_features,
)

MODEL = ROOT / "models" / "dinov2-base" / "model.onnx"
TASKS = ["TW-0469", "TW-0076", "TW-0102", "TW-0203", "TW-0383", "TW-0091",
         "TW-0164", "TW-0353", "TW-0362", "TW-0416", "TW-0263"]
BRANDS = {"EVIL ANGEL": ["evilangel"], "NYMPHO": ["nympho"], "TRUE ANAL": ["trueanal"],
          "BANG BROS": ["bangbros"]}
MAX_TARGETS = 3
MAX_PREVIEWS = 4
MAX_SCENES = 50
MAX_LEADS = 4

results = json.loads((ROOT / "runs/mike-strong-match-20261025/results-sprites-v14-multimodal.json").read_text(encoding="utf-8"))
task_frames = {task["task_id"]: task.get("frames", [])[:MAX_TARGETS] for task in results["tasks"]}
ocr = json.loads((ROOT / "data/mike/ocr-evidence.json").read_text(encoding="utf-8"))
ocr_by_task = {row["task_id"]: row for row in ocr.get("tasks", [])}

db = sqlite3.connect(ROOT / "data/catalog.sqlite")
performers = [name for (name,) in db.execute("SELECT name FROM performers").fetchall()]
performers = [name for name in performers if len(name) >= 5]
scene_title_rows = db.execute("SELECT id, title FROM scenes").fetchall()

def exact_scene_ids(leads):
    lead_texts = [normalize_text(lead["title"]) for lead in leads]
    hits = set()
    for scene_id, title in scene_title_rows:
        normalized = normalize_text(title)
        if len(normalized) < 12:
            continue
        if any(normalized in lead for lead in lead_texts):
            hits.add(scene_id)
    return hits

def target_studios(task_id):
    row = ocr_by_task.get(task_id, {})
    texts = " ".join([str(frame.get("text") or "") for frame in row.get("frames", [])] +
                     [brand for frame in row.get("frames", []) for brand in (frame.get("brands") or [])]).upper()
    studios = []
    for brand, values in BRANDS.items():
        if brand in texts or brand.replace(" ", "") in texts.replace(" ", ""):
            studios.extend(values)
    if "BANGBROS" in texts.replace(" ", ""):
        studios.append("bangbros")
    return sorted(set(studios))

def leads_for(task_id):
    leads = []
    for job_path in (ROOT / "state" / "image-search" / "jobs").glob("*.json"):
        try:
            job = json.loads(job_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if task_id not in str(job.get("input", {}).get("path", "")):
            continue
        for engine in ("google_lens", "yandex"):
            value = job.get("engines", {}).get(engine) or {}
            for match in value.get("matches", [])[:MAX_LEADS]:
                thumb = (match.get("thumbnail") or {}).get("path")
                leads.append({"engine": engine, "rank": match.get("result_rank"),
                              "title": match.get("title") or "", "url": match.get("url") or "",
                              "thumbnail": thumb if thumb and (ROOT / thumb).exists() else None,
                              "job": job.get("id"), "updated": job.get("updated_at")})
    # Prefer highest-ranked lead per title, then unique titles.
    leads.sort(key=lambda item: (item["rank"] if isinstance(item["rank"], int) else 999, item["engine"]))
    unique = []
    seen = set()
    for lead in leads:
        key = re.sub(r"\W+", " ", lead["title"].lower()).strip()[:100]
        if key in seen:
            continue
        seen.add(key)
        unique.append(lead)
    return unique[:MAX_LEADS]

def normalize_text(value):
    value = unicodedata.normalize("NFKC", str(value or "")).lower()
    return re.sub(r"[^a-z0-9]+", " ", value).strip()

def matched_performers(lead_title):
    text = normalize_text(lead_title)
    hits = []
    for name in performers:
        if name == "Mike Adriano":
            continue
        if re.search(r"(?<![a-z])" + re.escape(normalize_text(name)) + r"(?![a-z])", text):
            hits.append(name)
    # Drop a name contained in a longer matched name.
    return [name for name in hits if not any(name != other and name.lower() in other.lower() for other in hits)]

def catalog_scenes(names, studios, exact_ids=None):
    exact_ids = exact_ids or set()
    rows = []
    if names:
        placeholders = ",".join("?" for _ in names)
        rows = db.execute(f"""
            SELECT DISTINCT s.id, s.studio_id, s.title, s.date, s.models_json, s.url
            FROM scenes s JOIN scene_performers sp ON sp.scene_id = s.id
            JOIN performers p ON p.id = sp.performer_id
            WHERE p.name IN ({placeholders})
        """, names).fetchall()
        if studios:
            rows = [row for row in rows if row[1] in studios] or rows
    if exact_ids:
        placeholders = ",".join("?" for _ in exact_ids)
        exact_rows = db.execute(f"SELECT id, studio_id, title, date, models_json, url FROM scenes WHERE id IN ({placeholders})",
                                list(exact_ids)).fetchall()
        merged = {row[0]: row for row in rows}
        for row in exact_rows:
            merged[row[0]] = row
        rows = list(merged.values())
    rows.sort(key=lambda row: (row[0] not in exact_ids, row[2] or ""))
    return rows[:MAX_SCENES]

def score_previews(preview_paths, target_paths):
    best = {"valid_pairs": 0, "max_inliers": 0, "max_good": 0, "dino": 0.0, "outfit": 0.0,
            "best_preview": None}
    target_dino = [dino_embedding(str(ROOT / path), str(MODEL)) for path in target_paths]
    target_outfit = [outfit_color_signature(str(ROOT / path)) for path in target_paths]
    target_sift = [sift_features(str(ROOT / path)) for path in target_paths]
    for preview in preview_paths:
        preview_path = ROOT / preview
        if not preview_path.exists():
            continue
        score = {"valid_pairs": 0, "max_inliers": 0, "max_good": 0}
        preview_sift = sift_features(str(preview_path))
        for query_sift in target_sift:
            match = sift_match(query_sift, preview_sift)
            score["max_good"] = max(score["max_good"], match["good"])
            if match["valid"]:
                score["valid_pairs"] += 1
                score["max_inliers"] = max(score["max_inliers"], match["inliers"])
        vector = dino_embedding(str(preview_path), str(MODEL))
        dino = max([float(np.dot(t, vector)) for t in target_dino if t is not None] or [0.0]) if vector is not None else 0.0
        outfit = max([outfit_similarity(t, outfit_color_signature(str(preview_path))) or 0.0
                      for t in target_outfit] or [0.0])
        candidate = {**score, "dino": dino, "outfit": outfit, "preview": preview}
        if (candidate["valid_pairs"], candidate["max_inliers"], candidate["dino"], candidate["outfit"]) > \
           (best["valid_pairs"], best["max_inliers"], best["dino"], best["outfit"]):
            best = {**candidate, "best_preview": preview}
    return best

output = {"schema_version": 1, "generated_at_utc": "2026-10-25", "source": "cached image-search leads",
          "tasks": [], "cloud_writes": 0}
for task_id in TASKS:
    frames = task_frames.get(task_id, [])
    if not frames:
        continue
    leads = leads_for(task_id)
    names = sorted({name for lead in leads for name in matched_performers(lead["title"])})
    studios = target_studios(task_id)
    exact_ids = exact_scene_ids(leads)
    scenes = catalog_scenes(names, studios, exact_ids)
    candidates = []
    for scene_id, studio, title, date, models_json, url in scenes:
        previews = [path for (path,) in db.execute(
            "SELECT path FROM previews WHERE scene_id=? AND status='ok' LIMIT ?", (scene_id, MAX_PREVIEWS))]
        if not previews:
            continue
        scores = score_previews(previews, frames)
        candidates.append({"scene_id": scene_id, "studio": studio, "title": title, "date": date,
                           "models": json.loads(models_json or "[]"), "url": url,
                           "official": True, **scores,
                           "score": round(scores["dino"] + 0.01 * scores["max_inliers"] +
                                          0.05 * scores["valid_pairs"], 4)})
    # Public mirror thumbnails are evidence, not official scene entries.
    for lead in leads:
        if not lead["thumbnail"]:
            continue
        scores = score_previews([lead["thumbnail"]], frames)
        candidates.append({"scene_id": f"lead:{lead['job']}:{lead['rank']}", "studio": None,
                           "title": lead["title"], "date": None, "models": names,
                           "url": lead["url"], "official": False, "lead_engine": lead["engine"],
                           "lead_rank": lead["rank"], **scores,
                           "score": round(scores["dino"] + 0.01 * scores["max_inliers"] +
                                          0.05 * scores["valid_pairs"], 4)})
    candidates.sort(key=lambda item: (item["valid_pairs"] > 0, item["max_inliers"], item["dino"],
                                      item["outfit"], -(item.get("lead_rank") or 999)), reverse=True)
    output["tasks"].append({"task_id": task_id, "studios": studios, "lead_performers": names,
                            "leads": leads, "candidates": candidates[:12]})
    print(f"\n=== {task_id} studios={studios} performers={names} scenes={len(scenes)} ===")
    for lead in leads[:4]:
        print(f"LEAD [{lead['engine']}#{lead['rank']}] {lead['title']} | {lead['url']}")
    for item in candidates[:8]:
        print(f"  {item['valid_pairs']}v {item['max_inliers']}in {item['dino']:.3f} {item['outfit']:.3f} "
              f"{'OFFICIAL' if item['official'] else 'MIRROR'} {item['title']} | {item['scene_id']}")

(ROOT / "data/mike/image-lead-candidates-2026-10-25.json").write_text(
    json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
