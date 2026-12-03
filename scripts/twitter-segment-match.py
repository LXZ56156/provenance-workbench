#!/usr/bin/env python3
"""Multi-scene detection and per-segment matching for My Twitter tasks.

The task-level matcher assumes one scene per file. Compilations need several
segments, each with its own candidates. This stage is local-first:

1. Collect every known frame for a task.
2. Split on watermark-studio changes, disjoint image-search performer sets, or
   a strong adjacent-frame visual change.
3. For each segment, use performer names from image search and compare local
   catalog previews directly against the segment frames.
4. Only the local official catalog is used for candidate scoring here. Public
   page lookups are already run by the preceding leads stage; segment records
   keep those URLs when a name matches.

No cloud writes, no task-state writes, no archive approval.
"""
from __future__ import annotations

# 缓存/临时目录重定向必须在 torch/insightface/cv2 之前生效。
import sys as _cache_sys
from pathlib import Path as _CachePath

_cache_root = _CachePath(__file__).resolve().parents[1]
if str(_cache_root / "scripts") not in _cache_sys.path:
    _cache_sys.path.insert(0, str(_cache_root / "scripts"))
from lib.cache_paths import configure_cache_env as _configure_cache_env  # noqa: E402

_configure_cache_env()

import argparse
import hashlib
import importlib.util
import json
import math
import os
import re
import sqlite3
import sys
import time
import traceback
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_features import dino_embedding  # noqa: E402
from lib.visual_match_features import candidate_features, catalog_previews  # noqa: E402
from lib.visual_compare import compare as compare_visual  # noqa: E402
from lib.hair_features import get_hair_palette, detect_hair_conflict  # noqa: E402
from lib.visual_identity import face_vectors  # noqa: E402
from lib.vlm_judge_client import get_vlm_judge_client  # noqa: E402
from lib.memory_guard import apply_process_limits, bounded_dict_put, trim_process_working_set  # noqa: E402
from lib.runtime_profile import apply_runtime_profile_to_env, check_pause_flag  # noqa: E402
from shot_cluster_merger import HierarchicalShotClusterMerger  # noqa: E402
from lib.notes_parser import parse_user_notes, query_catalog_by_ground_truth  # noqa: E402

DINO_MODEL = ROOT / "models/dinov2-base/model.onnx"
FRAME_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
TIMESTAMP_RE = re.compile(r"-(\d+(?:\.\d+)?)s(?:-|\.|$)")
BRAND_ALIASES = {
    "allanal": ("allanal", "allanalcom"),
    "analonly": ("analonly", "ahallonly", "ahalonly", "anallonly", "analony",
                 "ahallon", "analoi"),
    "trueanal": ("trueanal",),
    "nympho": ("nympho",),
    "swallowed": ("swallowed",),
    "pervcity": ("pervcity",),
    "evilangel": ("evilangel",),
}
TERMINAL_STAGES = {
    "auto_accept", "needs_review", "abstain", "blocked_no_frames",
    "blocked_no_candidates",
}
ENABLE_VLM = True
VLM_BACKEND: str | None = None


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_json(path: Path, default=None):
    try:
        with path.open(encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def write_json_atomic(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f"{path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    payload = json.dumps(value, ensure_ascii=False, indent=1) + "\n"
    last_error: PermissionError | None = None
    for _ in range(100):
        try:
            temporary.write_text(payload, encoding="utf-8")
            temporary.replace(path)
            return
        except PermissionError as error:
            last_error = error
            time.sleep(0.05)
    try:
        temporary.unlink(missing_ok=True)
    except OSError:
        pass
    if last_error:
        raise last_error


def relative(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(ROOT)).replace("\\", "/")
    except (OSError, ValueError):
        return str(path)


def normalize(value: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()


def normalize_feedback_url(value: str | None) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    text = re.sub(r"[#?].*$", "", text).rstrip("/")
    return text.lower().replace("http://", "").replace("https://", "")


def normalize_feedback_title(value: str | None) -> str:
    return normalize(value)


FEEDBACK_TITLE_STOP = {
    "the", "and", "with", "for", "from", "feat", "featuring", "video", "videos",
    "scene", "scenes", "clip", "clips", "porn", "only", "uses", "her", "his", "hot",
}

TASK_WIDE_FEEDBACK_KEY = "__task__"


def feedback_title_terms(value: str | None) -> set[str]:
    return {token for token in normalize(value).split()
            if len(token) >= 4 and token not in FEEDBACK_TITLE_STOP}


def append_wrong(entry: dict, candidate: dict) -> None:
    for existing in entry["wrong"]:
        if ((candidate.get("scene_id") and candidate.get("scene_id") == existing.get("scene_id"))
                or (candidate.get("url") and normalize_feedback_url(candidate["url"])
                    == normalize_feedback_url(existing.get("url")))
                or (candidate.get("title") and normalize_feedback_title(candidate["title"])
                    == normalize_feedback_title(existing.get("title")))):
            return
    entry["wrong"].append(candidate)


def event_identity(event: dict) -> tuple[str, str] | None:
    url = normalize_feedback_url(event.get("url"))
    if url:
        return ("url", url)
    scene_id = str(event.get("scene_id") or "")
    if scene_id:
        return ("scene", scene_id)
    title = normalize_feedback_title(event.get("title"))
    if title:
        return ("title", title)
    return None


def load_segment_feedback(task_id: str) -> dict:
    """Read every rejection for the task, scoped by segment when possible.

    The labels file is the source of truth for the current verdict. The event
    log is append-only: a later correct event for the same candidate cancels
    earlier wrong events. Old wrong events without a segment start are kept as
    task-wide rejections instead of being dropped when a newer label replaces
    the old one.
    """
    path = ROOT / "data/twitter-match/labels" / f"{task_id}.segments.json"
    document = read_json(path, {}) or {}
    result: dict = {}
    for key, value in (document.get("segments") or {}).items():
        try:
            start = round(float(key), 3)
        except (TypeError, ValueError):
            continue
        entry = result.setdefault(start, {"wrong": [], "correct": [], "blocking": [], "notes": ""})
        if value.get("notes"):
            entry["notes"] = value.get("notes")
        candidate = {"scene_id": value.get("scene_id") or value.get("auto_scene_id"),
                     "url": value.get("candidate_url"),
                     "title": value.get("audit_title")}
        if value.get("label") == "wrong":
            append_wrong(entry, candidate)
        elif value.get("label") == "correct":
            entry["correct"].append(candidate)
        elif value.get("label") in ("partial", "unsure"):
            entry["blocking"].append(candidate)
    events = read_json(ROOT / "state/search-feedback" / f"{task_id}.json", {}) or {}
    latest: dict[tuple[str, str], dict] = {}
    for event in events.get("events") or []:
        label = event.get("label")
        if label not in ("wrong", "correct", "partial", "unsure"):
            continue
        identity = event_identity(event)
        if not identity:
            continue
        latest[identity] = event
    for event in latest.values():
        label = event.get("label")
        candidate = {"scene_id": event.get("scene_id"), "url": event.get("url"),
                     "title": event.get("title")}
        if event.get("segment_start_seconds") is None:
            entry = result.setdefault(
                TASK_WIDE_FEEDBACK_KEY, {"wrong": [], "correct": [], "blocking": []})
        else:
            try:
                start = round(float(event["segment_start_seconds"]), 3)
            except (TypeError, ValueError):
                continue
            entry = result.setdefault(start, {"wrong": [], "correct": [], "blocking": []})
        if label == "wrong":
            append_wrong(entry, candidate)
        elif label == "correct":
            entry["correct"].append(candidate)
        elif label in ("partial", "unsure"):
            entry["blocking"].append(candidate)
    task_label = read_json(ROOT / "data/twitter-match/labels" / f"{task_id}.json", {}) or {}
    result["_task_notes"] = task_label.get("notes") or ""
    return result


def feedback_for_start(feedback: dict, start: float,
                       tolerance: float = 2.5) -> dict:
    """Return the feedback entry closest to a segment start.

    Segment boundaries can move by a second or two between reruns. Exact keys
    win; otherwise the nearest label within ``tolerance`` seconds is reused so
    a verdict is not silently dropped when a boundary shifts.
    """
    exact = feedback.get(round(start, 3))
    if exact:
        return exact
    best_key = None
    best_distance = tolerance
    for key in feedback:
        if key == TASK_WIDE_FEEDBACK_KEY:
            continue
        try:
            distance = abs(float(key) - start)
        except (TypeError, ValueError):
            continue
        if distance <= best_distance:
            best_distance = distance
            best_key = key
    return feedback.get(best_key) or {"wrong": [], "correct": [], "blocking": []}


def feedback_excludes(candidate: dict, rejected: list[dict]) -> bool:
    scene_id = str(candidate.get("scene_id") or "")
    url = normalize_feedback_url(candidate.get("url"))
    title = normalize_feedback_title(candidate.get("title"))
    candidate_terms = feedback_title_terms(candidate.get("title"))
    for item in rejected or []:
        if scene_id and item.get("scene_id") and scene_id == str(item["scene_id"]):
            return True
        if url and item.get("url") and url == normalize_feedback_url(item["url"]):
            return True
        if title and item.get("title") and title == normalize_feedback_title(item["title"]):
            return True
        rejected_terms = feedback_title_terms(item.get("title"))
        # Reject the same series/title variant, not just the exact release
        # string. Require at least two meaningful shared terms and half of the
        # candidate title, so a single generic performer word is not enough.
        if rejected_terms and candidate_terms:
            overlap = rejected_terms & candidate_terms
            if len(overlap) >= 2 and len(overlap) / len(candidate_terms) >= 0.5:
                return True
    return False


_COLLAGE = None


def collage_layout(path: str | Path) -> str | None:
    """Return the panel layout of a frame, or None.

    Some compilations are grids for the whole file (several scenes at the same
    timestamp). Time-based splitting cannot represent them, but they must not
    keep a task-level single-scene match either.
    """
    global _COLLAGE
    if _COLLAGE is None:
        spec = importlib.util.spec_from_file_location(
            "collage_detect", ROOT / "scripts/collage-detect.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _COLLAGE = module
    try:
        return _COLLAGE.score_one(str(path), None).get("layout")
    except Exception:
        return None


def frame_seconds(path: str | Path) -> float | None:
    match = TIMESTAMP_RE.search(Path(path).name)
    return float(match.group(1)) if match else None


def brand_from_text(text: str | None) -> str | None:
    compact = re.sub(r"[^a-z0-9]+", "", str(text or "").lower())
    if not compact:
        return None
    for brand in ("analonly", "allanal", "trueanal", "nympho", "swallowed",
                  "pervcity", "evilangel"):
        if any(alias in compact for alias in BRAND_ALIASES[brand]):
            return brand
    return None


COMPILATION_NOTES = ("合集", "拼接", "多个视频", "多段", "分段不彻底", "片段", "compilation", "multi-scene")


def task_needs_segment_review(task_id: str) -> bool:
    """Treat a user's compilation note or partial/unsure verdict as evidence.

    The label notes are free text, but a note saying the file is a compilation
    must be able to trigger segmentation even when no image-text/watermark
    evidence exists yet.
    """
    label = read_json(ROOT / "data/twitter-match/labels" / f"{task_id}.json", {}) or {}
    texts = [str(label.get("notes") or "")]
    segments = read_json(ROOT / "data/twitter-match/labels" / f"{task_id}.segments.json", {}) or {}
    for value in (segments.get("segments") or {}).values():
        if isinstance(value, dict):
            texts.append(str(value.get("notes") or ""))
    joined = " ".join(texts).lower()
    if any(needle.lower() in joined for needle in COMPILATION_NOTES):
        return True
    return label.get("label") in ("partial", "unsure")


_GLOBAL_DISK_FRAMES: dict[str, list[str]] | None = None

def get_disk_frames_index() -> dict[str, list[str]]:
    global _GLOBAL_DISK_FRAMES
    if _GLOBAL_DISK_FRAMES is not None:
        return _GLOBAL_DISK_FRAMES
    index: dict[str, list[str]] = {}
    for pattern in (
        "runs/*/extra-frames/frames/*/*",
        "runs/*/workers/*/frames/*/*",
        "runs/*/frames/*/*",
    ):
        for path in ROOT.glob(pattern):
            if path.suffix.lower() in FRAME_EXTENSIONS:
                m = re.search(r"(TW-\d+)", path.name, re.I) or re.search(r"(TW-\d+)", path.parent.name, re.I)
                if m:
                    tid = m.group(1).upper()
                    index.setdefault(tid, []).append(relative(path))
    _GLOBAL_DISK_FRAMES = index
    return index

def collect_frames(task_id: str, result_task: dict, frame_index: dict) -> list[dict]:
    refs = [str(value) for value in result_task.get("frames") or [] if value]
    indexed = (frame_index.get("tasks") or {}).get(task_id) or []
    refs.extend(str(value) for value in indexed if value)
    disk_index = get_disk_frames_index()
    refs.extend(disk_index.get(str(task_id).upper(), []))
    by_seconds: dict[float, str] = {}
    for ref in refs:
        path = Path(ref)
        absolute = path if path.is_absolute() else ROOT / path
        if not absolute.exists() or absolute.suffix.lower() not in FRAME_EXTENSIONS:
            continue
        seconds = frame_seconds(absolute)
        if seconds is None:
            continue
        by_seconds.setdefault(round(seconds, 3), relative(absolute))
    return [{"path": path, "seconds": seconds}
            for seconds, path in sorted(by_seconds.items())]


def frame_sha(path: str) -> str | None:
    absolute = ROOT / path
    try:
        digest = hashlib.sha256()
        with absolute.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def load_brands(task_id: str, task: dict, frames: list[dict]) -> list[str | None]:
    evidence = read_json(ROOT / "research/items" / task_id / "watermark-evidence.json", {}) or {}
    by_name: dict[str, str] = {}
    for row in evidence.get("frames") or []:
        brand = brand_from_text(row.get("text"))
        if brand:
            by_name[Path(str(row.get("path") or "")).name] = brand
    task_brands = [brand_from_text(value) for value in (evidence.get("watermark") or {}).get("brands") or []]
    fallback = next((value for value in task_brands if value), None)
    values = [by_name.get(Path(frame["path"]).name) for frame in frames]
    # A missing OCR label should not create a boundary. Carry the nearest known
    # studio forward/backward. Use the task-level watermark only when no frame
    # has a readable label at all; otherwise per-frame OCR is more precise.
    known = [(index, value) for index, value in enumerate(values) if value]
    if not known:
        return [fallback for _ in frames]
    filled: list[str | None] = []
    for index in range(len(values)):
        if values[index]:
            filled.append(values[index])
            continue
        previous = [value for position, value in known if position < index]
        following = [value for position, value in known if position > index]
        filled.append(previous[-1] if previous else (following[0] if following else None))
    return filled


TITLE_STOP = {
    "the", "and", "with", "for", "from", "feat", "featuring", "video", "videos",
    "all", "anal", "only", "com", "www", "porn", "hd",
}


def title_tokens(value: str) -> set[str]:
    return {token for token in normalize(value).split() if len(token) >= 3 and token not in TITLE_STOP}


def scene_names_for_title(conn: sqlite3.Connection, title: str,
                          cache: dict[str, set[str]]) -> set[str]:
    key = normalize(title)
    if key in cache:
        return cache[key]
    tokens = sorted(title_tokens(title))
    cache[key] = set()
    if len(tokens) < 2:
        return cache[key]
    try:
        rows = conn.execute(
            "select scene_id, title from scene_search where scene_search match ? "
            "order by bm25(scene_search) limit 20",
            (" OR ".join(tokens),)).fetchall()
    except sqlite3.Error:
        return cache[key]
    best = None
    for row in rows:
        scene_tokens = title_tokens(row["title"] or "")
        if not scene_tokens:
            continue
        coverage = len(scene_tokens & set(tokens)) / len(scene_tokens)
        if coverage >= 0.6 and (best is None or coverage > best[0]):
            best = (coverage, row["scene_id"])
    if not best:
        return cache[key]
    row = conn.execute("select models_json from scenes where id=?", (best[1],)).fetchone()
    models = []
    if row:
        try:
            models = [str(value) for value in json.loads(row["models_json"] or "[]") if value]
        except (TypeError, ValueError):
            models = []
    if models:
        cache[key] = set(models)
        return cache[key]
    names = {row["name"] for row in conn.execute(
        "select p.name from scene_performers sp join performers p on p.id=sp.performer_id "
        "where sp.scene_id=? order by p.name", (best[1],))}
    cache[key] = names
    return names



_FACE_APP = None
_FACE_INDEXES = None
_FRAME_FACE_CACHE: dict[str, set[str]] = {}

def get_face_app():
    global _FACE_APP
    if _FACE_APP is None:
        try:
            spec = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _FACE_APP = (mod, mod.load_app())
        except Exception:
            _FACE_APP = False
    return _FACE_APP if _FACE_APP is not False else None

def get_face_indexes() -> dict:
    global _FACE_INDEXES
    if _FACE_INDEXES is None:
        _FACE_INDEXES = {}
        index_dir = ROOT / "data/face-index"
        if index_dir.exists():
            for npz in index_dir.glob("*.npz"):
                try:
                    data = np.load(npz, allow_pickle=True)
                    _FACE_INDEXES[npz.stem] = {
                        "vectors": data["vectors"].astype(np.float32),
                        "scene_ids": [str(x) for x in data["scene_ids"]],
                        "models": list(data["models"]),
                    }
                except Exception:
                    pass
    return _FACE_INDEXES

def detect_frame_face_actors(path: str | Path, min_cosine: float = 0.40) -> set[str]:
    abs_path = ROOT / path if not Path(path).is_absolute() else Path(path)
    cache_key = str(abs_path)
    if cache_key in _FRAME_FACE_CACHE:
        return _FRAME_FACE_CACHE[cache_key]
    app_tuple = get_face_app()
    if not app_tuple or not abs_path.exists():
        return bounded_dict_put(_FRAME_FACE_CACHE, cache_key, set(), max_entries=800)
    face_mod, app = app_tuple
    indexes = get_face_indexes()
    if not indexes:
        return bounded_dict_put(_FRAME_FACE_CACHE, cache_key, set(), max_entries=800)
    try:
        detected = face_mod.faces_for(app, abs_path, 0.38, 30.0)
    except Exception:
        detected = []
    actors = set()
    for d in detected:
        vec = d.get("embedding")
        if vec is None:
            continue
        q = np.asarray(vec, dtype=np.float32).reshape(1, -1)
        for studio, idx_data in indexes.items():
            if not len(idx_data["vectors"]):
                continue
            sims = (q @ idx_data["vectors"].T)[0]
            top_i = np.argsort(sims)[::-1][:2]
            for i in top_i:
                if sims[i] >= min_cosine:
                    try:
                        ms = json.loads(str(idx_data["models"][i] or "[]"))
                        for m in ms:
                            if m and str(m).strip():
                                actors.add(str(m).strip())
                    except Exception:
                        pass
    return bounded_dict_put(_FRAME_FACE_CACHE, cache_key, actors, max_entries=800)



_CATALOG_PERFORMERS_LOWER = {}
_CATALOG_PERFORMERS_NOSPACE = {}

def init_catalog_performers(conn: sqlite3.Connection):
    global _CATALOG_PERFORMERS_LOWER, _CATALOG_PERFORMERS_NOSPACE
    if _CATALOG_PERFORMERS_LOWER:
        return
    try:
        cur = conn.cursor()
        cur.execute("select name from performers where name is not null")
        for row in cur.fetchall():
            name = row[0].strip()
            if not name:
                continue
            lower = name.lower()
            _CATALOG_PERFORMERS_LOWER[lower] = name
            nospace = re.sub(r'[^a-zA-Z0-9]', '', lower)
            if len(nospace) >= 4:
                _CATALOG_PERFORMERS_NOSPACE[nospace] = name
    except Exception:
        pass

def extract_performers(text: str) -> list[str]:
    if not text or not _CATALOG_PERFORMERS_LOWER:
        return []
    found = set()
    clean = re.sub(r'[^a-zA-Z0-9]+', ' ', text).lower()
    tokens = clean.split()
    for i in range(len(tokens)):
        for l in (2, 3):
            if i + l <= len(tokens):
                phrase = ' '.join(tokens[i:i+l])
                if phrase in _CATALOG_PERFORMERS_LOWER:
                    found.add(_CATALOG_PERFORMERS_LOWER[phrase])
        if tokens[i] in _CATALOG_PERFORMERS_NOSPACE:
            found.add(_CATALOG_PERFORMERS_NOSPACE[tokens[i]])
    return sorted(found)

def load_frame_names(task_id: str, task: dict, task_text: str,
                     frames: list[dict], conn: sqlite3.Connection) -> list[set[str]]:
    init_catalog_performers(conn)
    text_actors = set(extract_performers(task_text))
    payload = read_json(ROOT / "research/items" / task_id / "image-text-candidates.json", {}) or {}
    context = {normalize(value) for value in payload.get("context_performers") or [] if normalize(value)}
    context |= {normalize(value) for value in task.get("context_performers") or [] if normalize(value)}
    title_cache: dict[str, set[str]] = {}
    leads_by_sha: dict[str, list[tuple[str, set[str]]]] = {}
    for lead in payload.get("external_leads") or []:
        scene_names = scene_names_for_title(conn, str(lead.get("title") or ""), title_cache)
        lead_names = {str(value) for value in lead.get("performers") or []
                      if normalize(value) and normalize(value) not in context
                      }
        scene_keys = {normalize(value) for value in scene_names}
        lead_keys = {normalize(value) for value in lead_names}
        # A generic third-party title can collide with a local title. Only use
        # the catalog scene's cast when it shares a performer with the lead;
        # otherwise keep the image-search names.
        names = scene_names if scene_keys & lead_keys else lead_names
        names = {name for name in names if normalize(name) not in context
                 }
        if not names:
            continue
        for source in lead.get("sources") or []:
            sha = source.get("frame_sha256")
            if sha:
                leads_by_sha.setdefault(str(sha), []).append((str(lead.get("title") or ""), names))
            path = source.get("frame_path")
            if path:
                leads_by_sha.setdefault(f"path:{path}", []).append((str(lead.get("title") or ""), names))
    rows: list[set[str]] = []
    for frame in frames:
        leads = leads_by_sha.get(f"path:{frame['path']}", [])
        sha = frame_sha(frame["path"])
        if sha:
            leads = leads + leads_by_sha.get(sha, [])
        support = Counter()
        for _title, names in leads:
            for name in names:
                support[name] += 1
        # A single noisy third-party title can inject unrelated performers.
        # Keep only names supported by at least two distinct leads, so a
        # segment is not named from one bad search result.
        strong = {name for name, count in support.items() if count >= 2}
        if not strong and support:
            # Keep the highest-support name set for a review-only candidate
            # when the frame has only one usable lead.
            best = max(leads, key=lambda row: len(row[1]))[1]
            strong = set(best)
        face_actors = detect_frame_face_actors(frame["path"])
        if face_actors:
            strong |= face_actors
        if not strong and text_actors:
            strong |= text_actors
        rows.append(strong)
    return rows


def load_dino(frames: list[dict]) -> list[np.ndarray | None]:
    if not DINO_MODEL.exists():
        return [None for _ in frames]
    values: list[np.ndarray | None] = []
    for frame in frames:
        try:
            vector = np.asarray(dino_embedding(str(ROOT / frame["path"]), str(DINO_MODEL)), dtype=np.float32)
            norm = float(np.linalg.norm(vector))
            values.append(vector / norm if norm else None)
        except Exception:  # noqa: BLE001 - vision is optional for this stage
            values.append(None)
    return values


def _vlm_split_check(frames: list[dict], previous: int, current: int, default_split: bool) -> bool:
    if not ENABLE_VLM:
        return default_split
    pa = ROOT / frames[previous]["path"]
    pb = ROOT / frames[current]["path"]
    if not (pa.exists() and pb.exists()):
        return default_split
    try:
        client = get_vlm_judge_client()
        if not client.enabled:
            return default_split
        res = client.judge_compilation_split(
            pa,
            pb,
            float(frames[previous].get("seconds", 0.0)),
            float(frames[current].get("seconds", 0.0)),
        )
        return str(res.get("action") or "").upper() == "SPLIT_HERE"
    except Exception:
        return default_split


def should_split(index: int, frames: list[dict], brands: list[str | None],
                 names: list[set[str]], dino: list[np.ndarray | None],
                 sensitive: bool = False) -> bool:
    if not index:
        return False
    previous, current = index - 1, index
    cosine = float(np.dot(dino[previous], dino[current])) if (dino[previous] is not None and dino[current] is not None) else None

    # 1. 物理事实硬锁定 1: 女性主演员人脸身份一致性 (Face Identity Continuity)
    # 必须传 prefer_female=True，避免合集中男演员（如 Mike Adriano）跨场次出场导致误锁不切分；
    # 若双侧均检出清晰女脸且余弦 < 0.32，说明已明确换人，直接切分/触发边界复核。
    max_face_sim: float | None = None
    try:
        f_prev = face_vectors(ROOT / frames[previous]["path"], prefer_female=True)
        f_curr = face_vectors(ROOT / frames[current]["path"], prefer_female=True)
        if f_prev and f_curr:
            max_face_sim = max(float(np.dot(p, c)) for p in f_prev for c in f_curr)
            if max_face_sim >= 0.62:
                return False  # 确定为同一女演员，不切
            if max_face_sim < 0.32 and (cosine is None or cosine < 0.90):
                return _vlm_split_check(frames, previous, current, True)
    except Exception:
        pass

    # 2. 水印品牌突变判断 (优先交由 VLM 实图复核)
    brand_switch = bool(brands[previous] and brands[current] and brands[previous] != brands[current])
    if brand_switch:
        if cosine is not None and cosine >= 0.80:
            pass
        else:
            return _vlm_split_check(frames, previous, current, True)

    # 3. 演员线索突变判断 (交由 VLM 实图核验是否确实换人)
    disjoint_names = bool(names[previous] and names[current] and not (names[previous] & names[current]))
    if disjoint_names:
        if cosine is not None and cosine >= 0.82:
            pass
        else:
            return _vlm_split_check(frames, previous, current, True)

    # 4. 服装色彩调色板一致性保护（使用已归一化到 [0,1] 的 pair_outfit；仅在无线索冲突时启用）
    outfit_sim = None
    try:
        from lib.visual_match_features import pair_outfit
        p_frame = ROOT / frames[previous]["path"]
        c_frame = ROOT / frames[current]["path"]
        if p_frame.exists() and c_frame.exists():
            outfit_sim = pair_outfit(p_frame, c_frame)
            if outfit_sim >= 0.88 and (cosine is None or cosine >= (0.68 if sensitive else 0.60)):
                return False
    except Exception:
        pass

    # 5. 稀疏抽样保护 (总帧数 <= 3 时，仅极端突变才交 VLM 复核，默认保守不切)
    if len(frames) <= 3 and not sensitive:
        if (outfit_sim is None or outfit_sim < 0.55) and (cosine is not None and cosine < 0.35):
            return _vlm_split_check(frames, previous, current, False)
        return False

    # 6. 密集抽样或用户备注“分段不彻底/合集”下的跨场景跃迁
    if dino[previous] is not None and dino[current] is not None:
        dt = abs(float(frames[current].get("seconds", 0.0)) - float(frames[previous].get("seconds", 0.0)))
        if cosine < 0.28:
            return _vlm_split_check(frames, previous, current, True)
        if sensitive:
            if dt >= 2.0 and (cosine < 0.66 or (outfit_sim is not None and outfit_sim < 0.72 and cosine < 0.78)):
                return _vlm_split_check(frames, previous, current, cosine < 0.52)
        else:
            if dt >= 3.0 and cosine < 0.42 and (outfit_sim is None or outfit_sim < 0.65):
                return _vlm_split_check(frames, previous, current, False)
            if len(frames) >= 8 and dt >= 2.0 and cosine < 0.50 and (outfit_sim is None or outfit_sim < 0.65):
                return _vlm_split_check(frames, previous, current, False)

    return False


def load_frame_titles(task_id: str, frames: list[dict]) -> list[set[str]]:
    payload = read_json(ROOT / "research/items" / task_id / "image-text-candidates.json", {}) or {}
    titles_by_sha: dict[str, set[str]] = {}
    for lead in payload.get("external_leads") or []:
        title = str(lead.get("title") or "").strip()
        if not title:
            continue
        for source in lead.get("sources") or []:
            sha = source.get("frame_sha256")
            if sha:
                titles_by_sha.setdefault(str(sha), set()).add(title)
            path = source.get("frame_path")
            if path:
                titles_by_sha.setdefault(f"path:{path}", set()).add(title)
    rows: list[set[str]] = []
    for frame in frames:
        titles = set(titles_by_sha.get(f"path:{frame['path']}", set()))
        sha = frame_sha(frame["path"])
        if sha:
            titles |= titles_by_sha.get(sha, set())
        rows.append(titles)
    return rows


def build_segments(frames: list[dict], brands: list[str | None],
                   names: list[set[str]], dino: list[np.ndarray | None],
                   titles: list[set[str]] | None = None,
                   sensitive: bool = False) -> list[dict]:
    segments: list[dict] = []
    for index, frame in enumerate(frames):
        if not segments or should_split(index, frames, brands, names, dino, sensitive=sensitive):
            segments.append({"frames": [frame["path"]], "start_seconds": frame["seconds"],
                             "end_seconds": frame["seconds"], "performers": set(),
                             "studios": set(), "titles": set()})
        segment = segments[-1]
        if segment["frames"][-1] != frame["path"]:
            segment["frames"].append(frame["path"])
        segment["end_seconds"] = frame["seconds"]
        if brands[index]:
            segment["studios"].add(brands[index])
        segment["performers"].update(names[index])
        if titles:
            segment["titles"].update(titles[index])
    return segments


def build_segments_v14(task_id: str, task: dict, frames: list[dict], brands: list[str | None],
                       names: list[set[str]], dino: list[np.ndarray | None],
                       titles: list[set[str]] | None = None,
                       sensitive: bool = False) -> list[dict]:
    """V14 两阶段分段：可选 TransNetV2 镜头切变 + 6 维图聚类合并 + 质量/FPS 代表帧精选。"""
    from lib.v14_segmenter import (
        cluster_shots_v14,
        detect_shots_transnetv2,
        score_frame_quality_v14,
        select_diverse_frames_fps,
    )

    if not frames:
        return []

    # 1. 若本地存在原视频文件（>20s），优先用 TransNetV2 切出原子镜头区间
    shot_buckets: list[list[int]] = []
    local_vp = None
    for key in ("local_video_path", "video_path", "local_path"):
        cand = task.get(key) or (task.get("metadata") or {}).get(key)
        if cand and (ROOT / str(cand)).exists():
            local_vp = ROOT / str(cand)
            break
    if local_vp is not None:
        try:
            tn_res = detect_shots_transnetv2(local_vp)
            if tn_res.get("ok") and float(tn_res.get("duration_seconds") or 0.0) > 20.0 and tn_res.get("shots"):
                for sh in tn_res["shots"]:
                    s0, s1 = float(sh["start_seconds"]), float(sh["end_seconds"])
                    bucket = [i for i, f in enumerate(frames) if s0 <= float(f.get("seconds", 0.0)) <= s1]
                    if bucket:
                        shot_buckets.append(bucket)
        except Exception:
            shot_buckets = []

    if not shot_buckets:
        shot_buckets = [[i] for i in range(len(frames))]

    shots: list[dict] = []
    for s_idx, idxs in enumerate(shot_buckets, 1):
        embs = [dino[i] for i in idxs if i < len(dino) and dino[i] is not None]
        bg_emb = None
        if embs:
            mean_e = np.mean(np.stack(embs, axis=0), axis=0)
            norm = float(np.linalg.norm(mean_e))
            if norm > 1e-8:
                bg_emb = (mean_e / norm).astype(np.float32)
        wm_list = [brands[i] for i in idxs if i < len(brands) and brands[i]]
        wm = Counter(wm_list).most_common(1)[0][0] if wm_list else None
        shots.append({
            "shot_id": s_idx,
            "start_seconds": float(frames[idxs[0]]["seconds"]),
            "end_seconds": float(frames[idxs[-1]]["seconds"]),
            "watermark_studio": wm,
            "bg_emb": bg_emb,
            "frames": [frames[i]["path"] for i in idxs],
            "_frame_indices": idxs,
        })

    clustered = cluster_shots_v14(
        shots,
        max_bridge_gap=2,
        merge_threshold=0.72 if sensitive else 0.66,
    )
    path_to_idx = {f["path"]: i for i, f in enumerate(frames)}
    raw_segments: list[dict] = []
    for cseg in clustered:
        seg_paths = list(dict.fromkeys(cseg.get("frames") or []))
        seg_idxs = [path_to_idx[p] for p in seg_paths if p in path_to_idx]
        if not seg_idxs:
            continue
        chosen_paths = seg_paths
        if len(seg_idxs) > 6:
            q_cands = []
            for fi in seg_idxs:
                fp = ROOT / frames[fi]["path"]
                q_score = 0.5
                if fp.exists():
                    img = cv2.imread(str(fp))
                    if img is not None:
                        q_score = score_frame_quality_v14(img)["quality_score"]
                q_cands.append({
                    "path": frames[fi]["path"],
                    "timestamp": float(frames[fi].get("seconds", 0.0)),
                    "quality_score": q_score,
                    "embedding": dino[fi] if fi < len(dino) else None,
                })
            picked = select_diverse_frames_fps(q_cands, k=6)
            chosen_paths = [p["path"] for p in picked]
        raw_segments.append({
            "frames": chosen_paths,
            "start_seconds": float(cseg["start_seconds"]),
            "end_seconds": float(cseg["end_seconds"]),
            "performers": set().union(*(names[i] for i in seg_idxs if i < len(names))),
            "studios": {brands[i] for i in seg_idxs if i < len(brands) and brands[i]},
            "titles": set().union(*(titles[i] for i in seg_idxs if titles and i < len(titles))),
        })
    return raw_segments


def split_collage_segments(task_id: str, frames: list[dict], layouts: list[str],
                           names_by_frame: list[set[str]],
                           titles_by_frame: list[set[str]],
                           brands: list[str | None]) -> list[dict]:
    n = len(frames)
    layout_counts = Counter(l for l in layouts if l)
    layout = layout_counts.most_common(1)[0][0] if layout_counts else "horizontal"
    target_count = 4 if layout == "2x2" else 2
    raw_segments: list[dict] = []

    all_names = set().union(*names_by_frame) if names_by_frame else set()
    all_titles = set().union(*titles_by_frame) if titles_by_frame else set()
    all_brands = {b for b in brands if b}
    start_sec = frames[0]["seconds"] if frames else 0.0
    end_sec = frames[-1]["seconds"] if frames else 0.0

    label_map = {
        "2x2": {1: "左上画面 (Panel 1)", 2: "右上画面 (Panel 2)", 3: "左下画面 (Panel 3)", 4: "右下画面 (Panel 4)"},
        "horizontal": {1: "上方画面 (Top)", 2: "下方画面 (Bottom)"},
        "vertical": {1: "左侧画面 (Left)", 2: "右侧画面 (Right)"},
    }

    panel_out_dir = ROOT / "runs/twitter-match-current/panels" / task_id
    panels_by_idx: dict[int, list[str]] = {i: [] for i in range(1, target_count + 1)}

    global _COLLAGE
    if _COLLAGE is None:
        spec = importlib.util.spec_from_file_location(
            "collage_detect", ROOT / "scripts/collage-detect.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _COLLAGE = module

    for f in frames:
        fpath = ROOT / f["path"]
        if not fpath.exists():
            continue
        try:
            c_res = _COLLAGE.score_one(str(fpath), panel_out_dir)
            if c_res.get("is_collage") and c_res.get("panels"):
                for p in c_res["panels"]:
                    p_idx = p["index"]
                    if p_idx in panels_by_idx and Path(p["path"]).exists():
                        try:
                            rel_p = str(Path(p["path"]).relative_to(ROOT)).replace("\\", "/")
                        except ValueError:
                            rel_p = str(p["path"]).replace("\\", "/")
                        panels_by_idx[p_idx].append(rel_p)
        except Exception:
            pass

    has_panels = any(len(panels_by_idx[i]) > 0 for i in range(1, target_count + 1))

    if has_panels:
        all_frame_paths = [f["path"] for f in frames]
        for idx in range(1, target_count + 1):
            p_frames = panels_by_idx[idx] if panels_by_idx[idx] else all_frame_paths
            p_desc = label_map.get(layout, {}).get(idx, f"分屏画面 {idx}")
            raw_segments.append({
                "frames": p_frames,
                "start_seconds": round(start_sec + (idx - 1) * 0.05, 3),
                "end_seconds": end_sec,
                "performers": set(all_names),
                "studios": set(all_brands),
                "titles": set(all_titles),
                "panel_index": idx,
                "panel_desc": p_desc,
                "is_collage_panel": True,
            })
    elif n >= target_count:
        step = max(1, math.ceil(n / target_count))
        for i in range(0, n, step):
            sub_frames = frames[i: i + step]
            if not sub_frames:
                continue
            sub_names = set().union(*(names_by_frame[frames.index(f)] for f in sub_frames if frames.index(f) < len(names_by_frame)))
            sub_titles = set().union(*(titles_by_frame[frames.index(f)] for f in sub_frames if frames.index(f) < len(titles_by_frame)))
            sub_brands = {brands[frames.index(f)] for f in sub_frames if frames.index(f) < len(brands) and brands[frames.index(f)]}
            raw_segments.append({
                "frames": [f["path"] for f in sub_frames],
                "start_seconds": sub_frames[0]["seconds"],
                "end_seconds": sub_frames[-1]["seconds"],
                "performers": sub_names,
                "studios": sub_brands,
                "titles": sub_titles,
            })
    else:
        all_frame_paths = [f["path"] for f in frames]
        for i in range(target_count):
            raw_segments.append({
                "frames": all_frame_paths,
                "start_seconds": round(start_sec + i * 0.1, 3),
                "end_seconds": end_sec,
                "performers": set(all_names),
                "studios": set(all_brands),
                "titles": set(all_titles),
            })
    return raw_segments


def load_performer_blocklist() -> list[str]:
    payload = read_json(ROOT / "config/performer-blocklist.json", {}) or {}
    return [str(name).strip() for name in payload.get("performers") or []
            if str(name).strip()]


BTS_RE = re.compile(r"\b(?:bts|behind[\s-]*the[\s-]*scenes)\b", re.I)


MIKE_ALLOWED_STUDIOS = {
    "pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k", "evilangel", "julesjordan"
}

DISALLOWED_DOMAINS = (
    "youporn.com", "eporner.com", "sextvx.com", "xvideos.com", "pornhub.com",
    "xhamster.com", "redtube.com", "spankbang.com", "tube8.com", "tnaflix.com"
)


def row_is_low_quality_or_external(row: dict) -> bool:
    studio = str(row.get("studio") or "").lower().strip()
    if studio in {"unknown", "tube", "third_party", "bangbros"}:
        return True
    url = str(row.get("url") or "").lower()
    if any(domain in url for domain in DISALLOWED_DOMAINS):
        return True
    return False


def row_is_mike_relevant(row: dict) -> bool:
    studio = str(row.get("studio") or "").lower().strip()
    if studio in MIKE_ALLOWED_STUDIOS:
        return True
    title = str(row.get("title") or "").lower()
    if "dirty auditions" in title or "mike adriano" in title:
        return True
    url = str(row.get("url") or "").lower()
    if any(m in url for m in ("pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k")):
        return True
    cast_text = " ".join((row.get("models") or []) + (row.get("all_actors") or [])).lower()
    if "mike adriano" in cast_text:
        return True
    return False


def row_quality_blocked(row: dict, blocklist: list[str]) -> bool:
    if BTS_RE.search(str(row.get("title") or "")):
        return True
    cast = {normalize(value) for value in
            (row.get("models") or []) + (row.get("all_actors") or [])}
    if any(normalize(name) in cast for name in blocklist):
        return True
    if row_is_low_quality_or_external(row):
        return True
    if not row_is_mike_relevant(row):
        return True
    return False


def score_segment(conn: sqlite3.Connection, segment: dict, names: list[str],
                  threshold: float, margin: float, max_candidates: int,
                  titles: list[str] | None = None, rejected: list[dict] | None = None,
                  blocking: list[dict] | None = None,
                  neighbor_scene_id: str | None = None,
                  user_notes: str | None = None,
                  vlm_max_candidates: int = 4) -> dict:
    studio_ids = sorted(segment["studios"])
    blocklist = load_performer_blocklist()
    quality_excluded = 0
    segment_titles = sorted(set(segment.get("titles") or []) | set(titles or []))
    rows = candidate_scenes(conn, names, studio_ids, max(30, max_candidates * 5), titles=segment_titles,
                            neighbor_scene_id=neighbor_scene_id)
    if not rows and studio_ids:
        # A compilation frame can carry the wrong watermark for its scene. Do
        # not let that studio hint hide an official scene from another catalog.
        rows = candidate_scenes(conn, names, [], max_candidates)
    before_quality = len(rows)
    rows = [row for row in rows if not row_quality_blocked(row, blocklist)]
    quality_excluded += before_quality - len(rows)
    feedback_excluded = 0
    kept = [row for row in rows if not feedback_excludes(row, rejected or [])]
    feedback_excluded += len(rows) - len(kept)

    # 用户备注真值定向召回并置顶
    if user_notes:
        parsed_notes = parse_user_notes(user_notes)
        if parsed_notes.get("ground_truth"):
            gt_rows = query_catalog_by_ground_truth(conn, parsed_notes["ground_truth"], limit=5, root=ROOT)
            if gt_rows:
                for gtr in gt_rows:
                    gtr["user_ground_truth"] = True
                    gtr["source"] = "user_note_ground_truth"
                seen_gt = {g["scene_id"] for g in gt_rows}
                kept = gt_rows + [k for k in kept if k.get("scene_id") not in seen_gt]
    if not kept:
        # The user may have rejected every candidate in the first shortlist.
        # Broaden to the same names across all official catalogs, then to the
        # brand-only visual pool as a final review fallback.
        broader = candidate_scenes(conn, names, [], max_candidates * 2)
        before_quality = len(broader)
        broader = [row for row in broader if not row_quality_blocked(row, blocklist)]
        quality_excluded += before_quality - len(broader)
        kept = [row for row in broader if not feedback_excludes(row, rejected or [])]
        feedback_excluded += len(broader) - len(kept)
    if not kept:
        broader = candidate_scenes(conn, [], studio_ids, max_candidates * 2)
        before_quality = len(broader)
        broader = [row for row in broader if not row_quality_blocked(row, blocklist)]
        quality_excluded += before_quality - len(broader)
        kept = [row for row in broader if not feedback_excludes(row, rejected or [])]
        feedback_excluded += len(broader) - len(kept)

    # 视觉与人脸向量全库召回兜底：当文字/演员线索为空或召回不足时，直接用当前分段的帧查询全库
    if len(kept) < 8 and segment.get("frames"):
        try:
            _batch_spec = importlib.util.spec_from_file_location(
                "twitter_match_batch_recall", ROOT / "scripts/twitter-match-batch.py")
            if _batch_spec and _batch_spec.loader:
                _batch_mod = getattr(score_segment, "_batch_mod", None)
                if _batch_mod is None:
                    _batch_mod = importlib.util.module_from_spec(_batch_spec)
                    _batch_spec.loader.exec_module(_batch_mod)
                    setattr(score_segment, "_batch_mod", _batch_mod)
                seg_frame_paths = [str(f) for f in segment["frames"][:6]]
                extra_visual: list[dict] = []
                extra_visual.extend(_batch_mod.rows_from_face_index(
                    seg_frame_paths, conn, max_candidates=15, max_previews=9, detected_studios=studio_ids))
                extra_visual.extend(_batch_mod.rows_from_visual_index(
                    seg_frame_paths, conn, max_candidates=20, max_previews=9, detected_studios=studio_ids))
                if extra_visual:
                    before_q = len(extra_visual)
                    extra_visual = [row for row in extra_visual if not row_quality_blocked(row, blocklist)]
                    quality_excluded += before_q - len(extra_visual)
                    kept_vis = [row for row in extra_visual if not feedback_excludes(row, rejected or [])]
                    feedback_excluded += len(extra_visual) - len(kept_vis)
                    seen_sids = {r.get("scene_id") for r in kept if r.get("scene_id")}
                    for vr in kept_vis:
                        if vr.get("scene_id") and vr["scene_id"] not in seen_sids:
                            seen_sids.add(vr["scene_id"])
                            kept.append(vr)
        except Exception:
            pass
    rows = kept
    title_token_set = set()
    for value in titles or []:
        title_token_set |= title_tokens(value)
    # Step 1: Ultra-fast metadata prior ranking
    meta_ranked = []
    for row in rows:
        previews = catalog_previews(conn, row["scene_id"], limit=9)
        if not previews:
            continue
        performer_keys = {normalize(value) for value in row.get("models") or []}
        performer_keys |= {normalize(value) for value in row.get("all_actors") or []}
        name_hits = sum(1 for name in names if normalize(name) in performer_keys)
        coverage = (name_hits / len(names)) if names else 0.0
        scene_title_tokens = title_tokens(row.get("title") or "")
        title_overlap = (len(scene_title_tokens & title_token_set) / len(scene_title_tokens)) if scene_title_tokens else 0.0
        studios = {row["studio"]} if row.get("studio") else set()
        brand_bonus = 0.1 if studio_ids and studios & set(studio_ids) else 0.0
        multi_performer_bonus = 1.5 if name_hits >= 2 else (0.5 if name_hits == 1 else 0.0)
        title_bonus = 0.5 if title_overlap >= 0.5 else 0.0
        neighbor_bonus = 2.0 if (neighbor_scene_id and row["scene_id"] == neighbor_scene_id) else 0.0
        
        meta_score = (0.5 * name_hits + 1.2 * coverage + 0.5 * title_overlap
                      + brand_bonus + multi_performer_bonus + title_bonus + neighbor_bonus)
        meta_ranked.append({**row, "previews": previews, "name_hits": name_hits,
                            "coverage": round(coverage, 4), "title_overlap": round(title_overlap, 4),
                            "meta_score": round(meta_score, 4)})

    meta_ranked.sort(key=lambda r: r["meta_score"], reverse=True)

    # Step 2: Compute heavy outfit features for top 8 candidates only (eliminates 90% redundant CPU disk I/O)
    prelim = []
    for row in meta_ranked[:15]:
        features = candidate_features(segment["frames"][:4], row["previews"])
        base = (2.0 * float(features.get("max_outfit") or 0)
                + 0.5 * float(features.get("max_outfit_hsv") or 0)
                + 0.05 * float(features.get("outfit_hsv_previews_60") or 0))
        base_score = base + row["meta_score"]
        prelim.append({**row, "features": features, "base_score": round(base_score, 4)})

    prelim.sort(key=lambda row: row["base_score"], reverse=True)
    scored = []
    # The outfit score is a shortlist signal only. Geometry (SIFT inliers/good)
    # is the confirmation signal; this is what prevents same-set/same-color
    # scenes from winning on clothing colour alone.
    face_app_tuple = get_face_app()
    face_mod, face_app = face_app_tuple if face_app_tuple else (None, None)
    target_hairs = set()
    for f in segment["frames"][:3]:
        target_hairs |= get_hair_palette(ROOT / f, face_app, face_mod)

    # Shortlist candidates for deep visual verification:
    # Always include top 4 by base_score, plus any candidates with full cast coverage,
    # high title overlap, or adjacent neighbor scene to ensure true matches are never pruned.
    shortlist = []
    seen_shortlist = set()
    for row in prelim:
        if row["scene_id"] in seen_shortlist:
            continue
        is_priority = (row.get("name_hits", 0) >= 2) or \
                      row.get("title_overlap", 0) >= 0.5 or \
                      (neighbor_scene_id and row["scene_id"] == neighbor_scene_id)
        if len(shortlist) < 4 or is_priority:
            shortlist.append(row)
            seen_shortlist.add(row["scene_id"])
        if len(shortlist) >= 8:
            break

    try:
        from lib.scene_decoupler import decoupled_geometry_match, decoupled_outfit_similarity
    except Exception:
        decoupled_geometry_match = None
        decoupled_outfit_similarity = None

    target_face_vecs = []
    for f in segment["frames"]:
        try:
            target_face_vecs.extend(face_vectors(ROOT / f, prefer_female=True))
        except Exception:
            pass

    for row in shortlist:
        cand_hairs = set()
        for p in row["previews"][:4]:
            cand_hairs |= get_hair_palette(ROOT / p, face_app, face_mod)
        is_conflict, hair_delta, hair_reason = detect_hair_conflict(target_hairs, cand_hairs)

        try:
            visual = compare_visual(
                [ROOT / frame for frame in segment["frames"][:4]],
                [ROOT / preview for preview in row["previews"][:6]])
        except Exception:  # noqa: BLE001 - a candidate with failed geometry stays reviewable
            visual = {"signals": {}, "score": 0, "auto_confirm_eligible": False}
        geometry = float(visual.get("score") or 0)

        max_face_sim = None
        if target_face_vecs:
            cand_fvecs = []
            for p in row["previews"]:
                try:
                    cand_fvecs.extend(face_vectors(ROOT / p, prefer_female=True))
                except Exception:
                    pass
            if cand_fvecs:
                max_face_sim = round(max(float(np.dot(tf, cf)) for tf in target_face_vecs for cf in cand_fvecs), 4)

        max_fg_inl = 0
        max_bg_inl = 0
        max_tot_inl = 0
        studio_set_trap_risk = False
        best_geom_pair = None
        if decoupled_geometry_match is not None:
            for p in row["previews"][:4]:
                for f in segment["frames"][:4]:
                    try:
                        dec = decoupled_geometry_match(ROOT / f, ROOT / p)
                    except Exception:
                        dec = None
                    if dec and dec.get("total_inliers", 0) > 0:
                        fg_i = int(dec.get("fg_inliers") or 0)
                        tot_i = int(dec.get("total_inliers") or 0)
                        if (fg_i > max_fg_inl) or (fg_i == max_fg_inl and tot_i > max_tot_inl):
                            max_fg_inl = fg_i
                            max_bg_inl = int(dec.get("bg_inliers") or 0)
                            max_tot_inl = tot_i
                            studio_set_trap_risk = bool(dec.get("studio_set_trap_risk"))
                            best_geom_pair = [f, p]
            time.sleep(0.03)

        max_garment_sim = None
        if decoupled_outfit_similarity is not None:
            for p in row["previews"][:4]:
                for f in segment["frames"][:3]:
                    try:
                        gsim = decoupled_outfit_similarity(ROOT / f, ROOT / p)
                        if gsim is not None and (max_garment_sim is None or gsim > max_garment_sim):
                            max_garment_sim = round(float(gsim), 4)
                    except Exception:
                        pass

        # Geometry bonus + foreground/face boosts + Hair consistency delta
        effective_hair_delta = hair_delta if (row.get("name_hits", 0) < 2 or hair_delta >= 0) else 0.0
        face_delta = ((max_face_sim - 0.30) * 2.5 if max_face_sim is not None and max_face_sim >= 0.40 else (-1.2 if (max_face_sim is not None and max_face_sim < 0.25 and max_fg_inl < 15) else 0.0))
        fg_delta = min(1.5, max_fg_inl * 0.06)
        score = row["base_score"] + min(1.2, 0.003 * geometry) + fg_delta + face_delta + effective_hair_delta
        scored.append({
            **row,
            "visual": visual,
            "score": round(score, 4),
            "hair_conflict": is_conflict,
            "hair_reason": hair_reason,
            "target_hairs": sorted(target_hairs),
            "cand_hairs": sorted(cand_hairs),
            "face_similarity": max_face_sim,
            "fg_inliers": max_fg_inl,
            "bg_inliers": max_bg_inl,
            "ransac_inliers": max(max_tot_inl, int((visual.get("signals") or {}).get("sift_inliers") or 0)),
            "studio_set_trap_risk": studio_set_trap_risk,
            "garment_outfit_sim": max_garment_sim,
            **({"best_geom_pair": best_geom_pair} if best_geom_pair else {}),
        })
    # Prioritize multi-performer co-occurrence candidates into the top positions for VLM verification
    scored.sort(key=lambda row: (1 if row.get("name_hits", 0) >= 2 else 0, row["score"]), reverse=True)

    # Deep Multimodal VLM 1v1 Pairwise / Legacy Judge
    vlm_client = get_vlm_judge_client(provider=VLM_BACKEND) if ENABLE_VLM else None
    seg_vlm_res = None
    if ENABLE_VLM and vlm_client and vlm_client.enabled and scored:
        if vlm_client.config and vlm_client.config.provider == "local":
            try:
                from lib.qwen_vl_retrieval import unload_qwen_vl_models
                unload_qwen_vl_models(also_unload_loftr=True)
            except Exception:
                pass
        try:
            top_n = max(1, min(int(vlm_max_candidates or 4), len(scored)))
            top_cands = scored[:top_n]
            seg_vlm_res = vlm_client.judge_candidates(
                task_id=f"seg_{round(float(segment.get('start_seconds') or 0.0), 1)}s",
                frame_paths=segment["frames"],
                candidates=top_cands,
                max_candidates=top_n,
                actor_hints=names,
                watermarks=studio_ids,
            )
            assess_map = {
                a.get("scene_id"): a for a in (seg_vlm_res.get("assessments") or []) if a.get("scene_id")
            }
            matched_sid = seg_vlm_res.get("matched_scene_id")
            vlm_verdict = seg_vlm_res.get("verdict")
            vlm_conf = float(seg_vlm_res.get("confidence") or 0.5)
            for cand in scored:
                assess = assess_map.get(cand.get("scene_id"))
                is_match = bool(matched_sid and cand.get("scene_id") == matched_sid and vlm_verdict == "EXACT_MATCH")
                is_rejected = bool(
                    vlm_verdict == "NONE_MATCH"
                    or (matched_sid and cand.get("scene_id") != matched_sid and vlm_verdict == "EXACT_MATCH")
                    or ((assess or {}).get("verdict") == "NONE_MATCH")
                )
                mapped_v = "EXACT_MATCH" if is_match else ("REJECTED" if is_rejected else "AMBIGUOUS")
                pair_guardrail = (assess or {}).get("guardrail_triggered") or (seg_vlm_res.get("guardrail_triggered") if is_match else None)
                cand["vlm"] = {
                    **(assess or {}),
                    "source": "vlm_judge",
                    "model": seg_vlm_res.get("model"),
                    "guardrail_triggered": pair_guardrail,
                    "confirmed_anchors": (assess or {}).get("confirmed_anchors") or seg_vlm_res.get("confirmed_anchors") or [],
                    "decision": {
                        "verdict": mapped_v,
                        "confidence": vlm_conf if is_match else (0.9 if is_rejected else 0.5),
                        "fatal_conflicts": (assess or {}).get("fatal_contradictions") or [],
                        "confirmed_evidence": (assess or {}).get("confirmed_anchors") or seg_vlm_res.get("confirmed_anchors") or [],
                        "reason": (assess or {}).get("reason") or seg_vlm_res.get("reason") or "",
                    },
                }
                if is_match and seg_vlm_res.get("auto_eligible"):
                    cand["score"] += 12.0
                elif is_match:
                    cand["score"] += 6.0
                elif is_rejected and vlm_conf >= 0.85:
                    sift_inliers = float((cand.get("visual", {}).get("signals") or {}).get("sift_inliers") or 0)
                    fg_inl = int(cand.get("fg_inliers") or 0)
                    if not (cand.get("name_hits", 0) >= 2 and (sift_inliers >= 14 or fg_inl >= 14)):
                        cand["score"] -= 8.0
        except Exception:
            pass
        for cand in scored:
            if cand.get("user_ground_truth"):
                cand["score"] = max(cand["score"], 10.0)
        scored.sort(key=lambda row: (bool(row.get("user_ground_truth")), row["score"]), reverse=True)

    # Strict Convergence & Noise Purging:
    # 1. Fatal visual/apparel conflicts (e.g. wrong stockings/attire/tattoos) rejected by VLM
    #    MUST be completely purged before determining 'top' and 'match'.
    purged_scored = []
    for row in scored:
        v_dec = (row.get("vlm") or {}).get("decision") or {}
        is_rejected = (v_dec.get("verdict") == "REJECTED" and float(v_dec.get("confidence") or 0) >= 0.85)
        # Anti-False-Negative Safety Gate:
        sift_inliers = float((row.get("visual", {}).get("signals") or {}).get("sift_inliers") or 0)
        fg_inl = int(row.get("fg_inliers") or 0)
        face_s = row.get("face_similarity")
        is_protected = bool(row.get("user_ground_truth")) or (row.get("name_hits", 0) >= 2 and sift_inliers >= 20) or fg_inl >= 20 or (face_s is not None and float(face_s) >= 0.55 and fg_inl >= 8)
        if is_rejected and not is_protected:
            continue
        purged_scored.append(row)

    # Fail-safe: if all were rejected, fallback to the highest scored
    if not purged_scored and scored:
        purged_scored = [scored[0]]

    top = purged_scored[0] if purged_scored else None
    second = purged_scored[1] if len(purged_scored) > 1 else None

    vlm_top = (top.get("vlm") or {}) if top else {}
    vlm_dec = vlm_top.get("decision") or {}
    vlm_confirmed = bool(
        (vlm_dec.get("verdict") == "EXACT_MATCH" and float(vlm_dec.get("confidence") or 0) >= 0.85
         and not vlm_top.get("guardrail_triggered"))
        or (vlm_top.get("match") is True and float(vlm_top.get("confidence") or 0) >= 0.85)
    )
    vlm_none_match = bool(seg_vlm_res and seg_vlm_res.get("verdict") == "NONE_MATCH")
    auto = bool(
        (top and top.get("user_ground_truth"))
        or (
            top and not rejected and not blocking and not vlm_none_match
            and (
                vlm_confirmed
                or (
                    not (ENABLE_VLM and vlm_client and vlm_client.enabled)
                    and len(names) >= 2 and top["coverage"] >= 0.65
                    and top["score"] >= threshold
                    and not top.get("hair_conflict")
                    and top.get("visual", {}).get("auto_confirm_eligible") is True
                    and (not second or top["score"] - second["score"] >= margin)
                )
            )
        )
    )

    surviving_candidates = []
    _keep_keys = (
        "scene_id", "title", "url", "studio", "previews", "score",
        "name_hits", "coverage", "title_overlap", "visual",
        "face_similarity", "fg_inliers", "bg_inliers", "ransac_inliers",
        "studio_set_trap_risk", "garment_outfit_sim",
    )
    for row in purged_scored:
        cand_dict = {key: row.get(key) for key in _keep_keys if key in row}
        if "vlm" in row:
            cand_dict["vlm"] = row["vlm"]
        surviving_candidates.append(cand_dict)

    if vlm_confirmed and top and (vlm_dec.get("verdict") == "EXACT_MATCH"):
        candidates = surviving_candidates[:1]
    else:
        candidates = surviving_candidates[:2] if surviving_candidates else ([
            {key: top.get(key) for key in _keep_keys if key in top}
        ] if top else [])
    match = None
    if top:
        signals = top.get("visual", {}).get("signals") or {}
        _vconf = float(vlm_dec.get('confidence') or top.get('vlm', {}).get('confidence') or 0)
        _vreason = vlm_dec.get('reason') or top.get('vlm', {}).get('reason') or ''
        vlm_note = f"; VLM核准 [{_vconf:.0%}]: {_vreason}" if vlm_confirmed else ""
        match = {
            "scene_id": top["scene_id"], "title": top["title"], "url": top["url"],
            "studio": top["studio"], "previews": top["previews"],
            "score": top["score"], "auto_score": top["score"],
            "auto_margin": round(top["score"] - second["score"], 4) if second else None,
            "auto_scene_id": top["scene_id"] if auto else None,
            "auto_scene_match": auto, "review_match": not auto,
            "name_hits": top["name_hits"], "coverage": top["coverage"],
            "title_overlap": top["title_overlap"],
            "feedback_excluded": feedback_excluded,
            "quality_excluded": quality_excluded,
            "audit_note": (f"segment names: {', '.join(names) or '-'}; "
                           f"studios: {', '.join(studio_ids) or '-'}; local previews only; "
                           f"name coverage: {top['coverage']:.0%}; "
                           f"title overlap: {top['title_overlap']:.0%}; "
                           f"feedback excluded: {feedback_excluded}; "
                           f"blocklist/BTS excluded: {quality_excluded}; "
                           f"SIFT {signals.get('sift_inliers', '-')}/"
                           f"{signals.get('sift_good', '-')}; edge {signals.get('edge', '-')}{vlm_note}"),
            "vlm": top.get("vlm", {}),
        }
    return {"candidates": candidates, "match": match,
            "feedback_excluded": feedback_excluded,
            "quality_excluded": quality_excluded,
            "status": "auto_accept" if auto else ("needs_review" if top else "blocked_no_candidates"),
            "reason": "name_visual_auto" if auto else ("name_visual_review" if top else "no_local_candidates")}


def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
                     limit: int, titles: list[str] | None = None,
                     neighbor_scene_id: str | None = None) -> list[dict]:
    rows: list[dict] = []
    seen: set[str] = set()

    def add_row(scene_id: str) -> None:
        if not scene_id or scene_id in seen:
            return
        seen.add(scene_id)
        sc = conn.execute(
            "select id as scene_id, studio_id as studio, title, url, date, models_json, all_actors_json "
            "from scenes where id = ?", (scene_id,)).fetchone()
        if not sc:
            return
        try:
            models = json.loads(sc["models_json"] or "[]")
        except (TypeError, ValueError):
            models = []
        try:
            actors = json.loads(sc["all_actors_json"] or "[]")
        except (TypeError, ValueError):
            actors = []
        rows.append({"scene_id": sc["scene_id"], "studio": sc["studio"],
                     "title": sc["title"], "url": sc["url"],
                     "models": models, "all_actors": actors})

    # Prioritize candidate from immediately adjacent confirmed segment
    if neighbor_scene_id:
        add_row(neighbor_scene_id)

    # 1. Title FTS search
    if titles:
        for t in titles:
            tokens = [tok for tok in title_tokens(t) if len(tok) >= 3 and tok not in FEEDBACK_TITLE_STOP]
            if len(tokens) >= 2:
                query = " ".join(tokens[:4])
                try:
                    cur = conn.execute(
                        "select scene_id from scene_search where scene_search match ? limit 10", (query,))
                    for r in cur.fetchall():
                        add_row(r["scene_id"])
                        if len(rows) >= limit:
                            break
                except sqlite3.Error:
                    pass
            if len(rows) >= limit:
                break

    # 2. Multi-performer match priority via indexed performer IDs
    clean_names = [n.lower().strip() for n in (names or []) if n and n.strip()]
    pids = []
    if clean_names:
        placeholders = ",".join("?" * len(clean_names))
        try:
            cur = conn.execute(f"select id from performers where lower(name) in ({placeholders})", clean_names)
            pids = [r[0] for r in cur.fetchall()]
        except sqlite3.Error:
            pids = []

    if len(pids) >= 2 and len(rows) < limit:
        pid_ph = ",".join("?" * len(pids))
        multi_sql = (
            f"select sp.scene_id, count(distinct sp.performer_id) as hit_count "
            f"from scene_performers sp "
            f"join scenes s on s.id = sp.scene_id "
            f"where sp.performer_id in ({pid_ph}) "
            f"  and s.url is not null "
            f"  and exists (select 1 from previews pr where pr.scene_id=s.id and pr.status='ok') "
            f"group by sp.scene_id "
            f"having hit_count >= 2 "
            f"order by hit_count desc, s.date desc "
            f"limit {int(limit)}"
        )
        try:
            for r in conn.execute(multi_sql, pids):
                add_row(r["scene_id"])
                if len(rows) >= limit:
                    break
        except sqlite3.Error:
            pass

    # 3. Studio + performer recall using indexes
    if pids and len(rows) < limit:
        pid_ph = ",".join("?" * len(pids))
        if studio_ids:
            st_ph = ",".join("?" * len(studio_ids))
            st_sql = (
                f"select distinct sp.scene_id from scene_performers sp "
                f"join scenes s on s.id = sp.scene_id "
                f"where sp.performer_id in ({pid_ph}) "
                f"  and s.studio_id in ({st_ph}) "
                f"  and s.url is not null "
                f"  and exists (select 1 from previews p where p.scene_id=s.id and p.status='ok') "
                f"order by s.date desc limit {int(limit)}"
            )
            try:
                for r in conn.execute(st_sql, pids + studio_ids):
                    add_row(r["scene_id"])
                    if len(rows) >= limit:
                        break
            except sqlite3.Error:
                pass

        if len(rows) < limit:
            all_sql = (
                f"select distinct sp.scene_id from scene_performers sp "
                f"join scenes s on s.id = sp.scene_id "
                f"where sp.performer_id in ({pid_ph}) "
                f"  and s.url is not null "
                f"  and exists (select 1 from previews p where p.scene_id=s.id and p.status='ok') "
                f"order by s.date desc limit {int(limit)}"
            )
            try:
                for r in conn.execute(all_sql, pids):
                    add_row(r["scene_id"])
                    if len(rows) >= limit:
                        break
            except sqlite3.Error:
                pass

    # 4. Fallback studio latest scenes
    if len(rows) < 4 and studio_ids:
        st_placeholders = ",".join("?" * len(studio_ids))
        fallback_sql = (f"select s.id from scenes s where s.url is not null "
                        f"and exists (select 1 from previews p where p.scene_id=s.id and p.status='ok') "
                        f"and s.studio_id in ({st_placeholders}) order by s.date desc limit {int(limit)}")
        for r in conn.execute(fallback_sql, studio_ids):
            add_row(r["id"])
            if len(rows) >= limit:
                break

    return rows


def merge_adjacent(segments: list[dict]) -> list[dict]:
    merged: list[dict] = []
    for segment in segments:
        if not merged:
            merged.append(segment)
            continue
        previous = merged[-1]
        previous_id = (previous.get("match") or {}).get("scene_id")
        current_id = (segment.get("match") or {}).get("scene_id")
        previous_strong = bool((previous.get("match") or {}).get("auto_scene_match"))
        current_strong = bool((segment.get("match") or {}).get("auto_scene_match"))
        # Only merge if BOTH adjacent segments are strongly confirmed to the exact same scene
        # and wear consistent outfits. Fallback or weak leads must never aggregate distinct footage.
        outfit_consistent = True
        try:
            from lib.visual_match_features import pair_outfit, pair_outfit_hsv
            p_f = ROOT / previous["frames"][-1]
            s_f = ROOT / segment["frames"][0]
            if p_f.exists() and s_f.exists():
                if pair_outfit(p_f, s_f) < 0.70 and pair_outfit_hsv(p_f, s_f) < 0.55:
                    outfit_consistent = False
        except Exception:
            pass
        if previous_id and previous_id == current_id and outfit_consistent and (previous_strong or current_strong or float((previous.get("match") or {}).get("score") or 0) >= 2.5 or (previous_id == current_id and not (previous.get("match") or {}).get("score"))):
            previous["frames"].extend(segment["frames"])
            previous["end_seconds"] = segment["end_seconds"]
            previous["performers"] = sorted(set(previous.get("performers") or [])
                                             | set(segment.get("performers") or []))
            previous["studios"] = sorted(set(previous.get("studios") or [])
                                         | set(segment.get("studios") or []))
            previous["search_titles"] = sorted(set(previous.get("search_titles") or [])
                                               | set(segment.get("search_titles") or []))
            if current_strong and not previous_strong:
                previous["match"] = segment["match"]
                previous["status"] = segment.get("status")
                previous["reason"] = segment.get("reason")
            continue
        merged.append(segment)
    return merged


def process_task(conn: sqlite3.Connection, task_id: str, result_task: dict,
                 frame_index: dict, args) -> dict | None:
    feedback = load_segment_feedback(task_id)
    task_notes_raw = str(feedback.get("_task_notes") or "")
    task_notes_parsed = parse_user_notes(task_notes_raw)
    is_user_compilation = bool(task_notes_parsed.get("is_compilation"))
    explicit_single_scene_gt = bool(task_notes_parsed.get("ground_truth")) and not is_user_compilation
    if explicit_single_scene_gt:
        print(f"[segments] {task_id}: skip split (explicit single-scene ground_truth note)", flush=True)
        return None
    sensitive_split = bool(is_user_compilation or "分段不彻底" in task_notes_raw)

    frames = collect_frames(task_id, result_task, frame_index)
    frame_cap = max(args.max_frames, 48) if sensitive_split else args.max_frames
    frames = frames[:frame_cap]
    if len(frames) < 2:
        return None
    task = read_json(ROOT / "state/tasks" / f"{task_id}.json", {}) or {}
    task_text = normalize(" ".join(str(task.get("metadata", {}).get(key) or "")
                                   for key in ("name", "path")) + " " +
                          " ".join(str(member.get("path") or "") for member in task.get("members") or []))
    brands = load_brands(task_id, task, frames)
    names_by_frame = load_frame_names(task_id, task, task_text, frames, conn)
    titles_by_frame = load_frame_titles(task_id, frames)
    dino = load_dino(frames)
    if getattr(args, "segmenter", "legacy") == "v14":
        raw_segments = build_segments_v14(task_id, task, frames, brands, names_by_frame, dino, titles_by_frame, sensitive=sensitive_split)
    else:
        raw_segments = build_segments(frames, brands, names_by_frame, dino, titles_by_frame, sensitive=sensitive_split)

    is_collage = False
    layouts = [collage_layout(ROOT / frame["path"]) for frame in frames]
    hits = [layout for layout in layouts if layout]

    # 只要检测出显著的多宫格/分屏特征，优先作为多宫格合集空间切分
    if len(hits) >= max(1, int(len(frames) * 0.4)):
        is_collage = True
        raw_segments = split_collage_segments(task_id, frames, hits, names_by_frame, titles_by_frame, brands)
    elif is_user_compilation and len(raw_segments) < 2 and not is_collage:
        if len(frames) >= 2:
            mid = len(frames) // 2
            seg1_frames = frames[:mid]
            seg2_frames = frames[mid:]
            raw_segments = [
                {
                    "start_seconds": seg1_frames[0].get("seconds", 0.0),
                    "end_seconds": seg1_frames[-1].get("seconds", 0.0),
                    "frames": [f["path"] for f in seg1_frames],
                    "studios": {b for f in seg1_frames if (b := brands[frames.index(f)] if f in frames else None)},
                    "performers": set().union(*(names_by_frame[frames.index(f)] for f in seg1_frames if f in frames)),
                    "titles": set().union(*(titles_by_frame[frames.index(f)] for f in seg1_frames if f in frames)),
                },
                {
                    "start_seconds": seg2_frames[0].get("seconds", 0.0),
                    "end_seconds": seg2_frames[-1].get("seconds", 0.0),
                    "frames": [f["path"] for f in seg2_frames],
                    "studios": {b for f in seg2_frames if (b := brands[frames.index(f)] if f in frames else None)},
                    "performers": set().union(*(names_by_frame[frames.index(f)] for f in seg2_frames if f in frames)),
                    "titles": set().union(*(titles_by_frame[frames.index(f)] for f in seg2_frames if f in frames)),
                },
            ]
    elif len(raw_segments) < 2:
        return None

    # 稀疏抽样或未标明合集的单镜微切保护：仅拆出孤立 1 帧且无多牌水印切换时不误判为合集
    if not is_collage and not is_user_compilation and not result_task.get("compilation") and not task_needs_segment_review(task_id):
        unique_brands = {b for b in brands if b}
        multi_frame_segs = sum(1 for seg in raw_segments if len(seg.get("frames") or []) >= 2)
        if (len(frames) <= 3 or multi_frame_segs < 2) and len(unique_brands) <= 1:
            print(f"[segments] {task_id}: skip split (single-scene protection: frames={len(frames)}, multi_frame_segs={multi_frame_segs})", flush=True)
            return None

    task_wide_entry = feedback.get(TASK_WIDE_FEEDBACK_KEY) or {}
    task_wide_rejected = task_wide_entry.get("wrong") or []
    task_wide_blocking = task_wide_entry.get("blocking") or []
    all_compilation_performers = set().union(*(s.get("performers", set()) for s in raw_segments))
    all_compilation_studios = set().union(*(s.get("studios", set()) for s in raw_segments))
    total_raw_segs = len(raw_segments)
    print(f"[segments] {task_id}: split into {total_raw_segs} raw segments (frames={len(frames)}, collage={is_collage}, user_comp={is_user_compilation})", flush=True)
    segments = []
    previous_scene_id = None
    selected_collage_scenes: set[str] = set()

    for index, raw in enumerate(raw_segments):
        seg_frames = raw.get("frames") or []
        vlm_k = 2 if (total_raw_segs >= 8 or len(seg_frames) <= 1) else (3 if total_raw_segs >= 6 else 4)
        print(f"  [segments] {task_id} seg {index + 1}/{total_raw_segs} ({raw.get('start_seconds')}..{raw.get('end_seconds')}s, frames={len(seg_frames)}, vlm_k={vlm_k})", flush=True)
        names = sorted(raw["performers"])
        if not names and all_compilation_performers:
            names = sorted(all_compilation_performers)
        if not raw.get("studios") and all_compilation_studios:
            raw["studios"] = set(all_compilation_studios)
        start_key = round(raw["start_seconds"], 3)
        segment_feedback = feedback_for_start(feedback, start_key)
        user_correct_list = segment_feedback.get("correct") or []
        rejected = list(task_wide_rejected)
        rejected.extend(segment_feedback.get("wrong") or [])
        blocking = list(task_wide_blocking)
        blocking.extend(segment_feedback.get("blocking") or [])

        # 对于多宫格拼贴画面(collage)，子画面之间互斥，严禁 neighbor_bonus 滚雪球吸附
        current_neighbor = None if is_collage else previous_scene_id
        if is_collage and selected_collage_scenes:
            rejected.extend([{"scene_id": sid} for sid in selected_collage_scenes])

        # Priority 1: User-Confirmed Correct Label is Absolute Ground Truth!
        # If user previously confirmed a candidate as correct for this segment,
        # it MUST NEVER be replaced, overridden or recalculated!
        if user_correct_list:
            user_cand = user_correct_list[0]
            uc_id = user_cand.get("scene_id")
            sc_row = None
            if uc_id:
                sc_row = conn.execute("select id as scene_id, studio_id as studio, title, url from scenes where id = ?", (uc_id,)).fetchone()
            if not sc_row and user_cand.get("url"):
                sc_row = conn.execute("select id as scene_id, studio_id as studio, title, url from scenes where url = ?", (user_cand["url"],)).fetchone()
            if not sc_row and user_cand.get("title"):
                sc_row = conn.execute("select id as scene_id, studio_id as studio, title, url from scenes where title = ?", (user_cand["title"],)).fetchone()
            if sc_row:
                previews = catalog_previews(conn, sc_row["scene_id"], limit=3)
                user_match = {
                    "scene_id": sc_row["scene_id"], "title": sc_row["title"], "url": sc_row["url"],
                    "studio": sc_row["studio"], "previews": previews, "score": 20.0, "auto_score": 20.0,
                    "auto_margin": 10.0, "auto_scene_id": sc_row["scene_id"],
                    "auto_scene_match": True, "review_match": False,
                    "name_hits": 2, "coverage": 1.0, "title_overlap": 1.0,
                    "feedback_excluded": 0, "quality_excluded": 0,
                    "audit_note": f"用户历史确认正解锁定：{sc_row['title']} ({sc_row['scene_id']})",
                    "vlm": {"decision": {"verdict": "EXACT_MATCH", "confidence": 1.0, "reason": "user_confirmed"}}
                }
                scored = {
                    "candidates": [user_match],
                    "match": user_match,
                    "feedback_excluded": 0, "quality_excluded": 0,
                    "status": "auto_accept",
                    "reason": "user_confirmed_correct"
                }
            else:
                user_notes_to_pass = segment_feedback.get("notes") or feedback.get("_task_notes")
                scored = score_segment(conn, raw, names, args.threshold, args.margin, args.max_candidates,
                                       titles=sorted(raw.get("titles") or []), rejected=rejected,
                                       blocking=blocking, neighbor_scene_id=current_neighbor,
                                       user_notes=user_notes_to_pass,
                                       vlm_max_candidates=vlm_k)
        else:
            user_notes_to_pass = segment_feedback.get("notes") or feedback.get("_task_notes")
            scored = score_segment(conn, raw, names, args.threshold, args.margin, args.max_candidates,
                                   titles=sorted(raw.get("titles") or []), rejected=rejected,
                                   blocking=blocking, neighbor_scene_id=current_neighbor,
                                   user_notes=user_notes_to_pass,
                                   vlm_max_candidates=vlm_k)
        if scored.get("match") and scored["match"].get("scene_id"):
            m_id = scored["match"]["scene_id"]
            previous_scene_id = m_id
            if is_collage:
                selected_collage_scenes.add(m_id)
        
        fallback_candidates = result_task.get("candidates") or []
        if not scored.get("candidates") and fallback_candidates:
            scored["candidates"] = list(fallback_candidates)
            if not scored.get("match") and fallback_candidates:
                scored["match"] = fallback_candidates[0]
                scored["status"] = "needs_review"

        seg_record = {
            "segment_id": f"{task_id}-seg-{index + 1}",
            "start_seconds": raw["start_seconds"], "end_seconds": raw["end_seconds"],
            "frames": raw["frames"], "performers": names,
            "studios": sorted(raw["studios"]), "search_names": names,
            "search_titles": sorted(raw.get("titles") or []),
            **scored,
        }
        if raw.get("is_collage_panel"):
            seg_record["is_collage_panel"] = True
            seg_record["panel_index"] = raw.get("panel_index")
            seg_record["panel_desc"] = raw.get("panel_desc")

        segments.append(seg_record)
    if not is_collage:
        if getattr(args, "segmenter", "legacy") == "v14":
            from lib.v14_segmenter import post_match_repair_segments
            for sr in segments:
                m = sr.get("match") or {}
                if m.get("scene_id"):
                    sr["matched_scene_id"] = m.get("scene_id")
                    sr["match_confidence"] = float(m.get("v14_prob") or m.get("score") or 0.0)
            segments = post_match_repair_segments(segments, high_conf_threshold=0.80)
        segments = merge_adjacent(segments)
    if len(segments) < 2:
        return None
    for index, segment in enumerate(segments, 1):
        segment["segment_id"] = f"{task_id}-seg-{index}"
    result_task["compilation"] = True
    result_task["compilation_reason"] = "collage_frames" if is_collage else "multi_scene_frames"
    if is_collage and hits:
        result_task["collage_layouts"] = sorted(set(hits))
    result_task["segments"] = segments
    result_task["segments_auto_run_id"] = args.run_id
    result_task["stage"] = "needs_review"
    result_task["stage_text"] = "多宫格合集待复核" if is_collage else "合集待复核"
    result_task["progress"] = 100
    result_task["decision"] = "needs_review"
    result_task["reason"] = "collage_frames" if is_collage else "compilation_segments"
    result_task["best"] = None
    result_task["candidates"] = []
    result_task["auto"] = {"auto_scene_match": False, "reason": result_task["reason"]}
    result_task["updated_at_utc"] = utc_now()
    audit = {"schema_version": 1, "task_id": task_id, "run_id": args.run_id,
             "generated_at_utc": utc_now(), "frames": frames, "segments": segments,
             "cloud_writes": 0}
    if args.write:
        write_json_atomic(ROOT / "research/items" / task_id / "segments-auto.json", audit)
    return {"task_id": task_id, "segments": len(segments),
            "auto": sum(1 for segment in segments if segment.get("status") == "auto_accept"),
            "review": sum(1 for segment in segments if segment.get("status") == "needs_review"),
            "blocked": sum(1 for segment in segments if segment.get("status") == "blocked_no_candidates"),
            "feedback_excluded": sum(float(segment.get("feedback_excluded") or 0) for segment in segments),
            "quality_excluded": sum(float(segment.get("quality_excluded") or 0) for segment in segments)}


def update_batch_state(results: list[dict], run_id: str) -> None:
    path = ROOT / "runs/twitter-match-current/batch-state.json"
    state = read_json(path, {}) or {}
    counts = {key: 0 for key in ("total", "queued", "running", "done", "auto_accept", "needs_review",
                                 "abstain", "blocked_no_frames", "blocked_no_candidates", "error")}
    for task in results:
        stage = task.get("stage") or "queued"
        counts["total"] += 1
        if stage in counts:
            counts[stage] += 1
        else:
            counts["running"] += 1
    counts["done"] = sum(counts[stage] for stage in TERMINAL_STAGES)
    counts["running"] = counts["total"] - counts["done"] - counts["queued"]
    state.update({"schema_version": 1, "run_id": "twitter-match-current", "status": "complete",
                  "progress": round(100 * counts["done"] / counts["total"]) if counts["total"] else 0,
                  "counts": counts, "updated_at_utc": utc_now(),
                  "tasks": [{"task_id": task.get("task_id"), "stage": task.get("stage"),
                             "stage_text": task.get("stage_text"), "progress": task.get("progress"),
                             "decision": task.get("decision"), "reason": task.get("reason"),
                             "frames": len(task.get("frames") or []),
                             "candidates": len(task.get("candidates") or []),
                             "best_scene_id": (task.get("best") or {}).get("scene_id"),
                             "best_title": (task.get("best") or {}).get("title"),
                             "updated_at_utc": task.get("updated_at_utc")}
                            for task in results],
                  "cloud_writes": 0})
    write_json_atomic(path, state)


def main() -> None:
    runtime_prof = apply_runtime_profile_to_env(ROOT)
    eff_prof = runtime_prof.get("effective") or {}
    apply_process_limits(max_ram_gb=12.5, max_threads=int(eff_prof.get("max_threads") or 3), below_normal=True)
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--results", default="runs/twitter-match-current/results.json")
    parser.add_argument("--catalog", default="data/catalog.sqlite")
    parser.add_argument("--tasks", default="")
    parser.add_argument("--all", action="store_true",
                        help="also scan tasks with no image-text/watermark evidence")
    parser.add_argument("--max-frames", type=int, default=36)
    parser.add_argument("--max-candidates", type=int, default=30)
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--margin", type=float, default=0.10)
    parser.add_argument("--vlm", action="store_true", help="enable multimodal VLM verification (default on when configured)")
    parser.add_argument("--no-vlm", action="store_true", help="disable VLM verification")
    parser.add_argument("--vlm-backend", default="auto", choices=["auto", "local", "deepseek", "venice", "none"])
    parser.add_argument(
        "--segmenter",
        choices=("legacy", "v14"),
        default=os.environ.get("MATCH_SEGMENTER", "legacy"),
        help="compilation segmenter backend (legacy vs v14 TransNetV2 + 6D graph clustering)",
    )
    parser.add_argument("--write", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    global ENABLE_VLM, VLM_BACKEND
    ENABLE_VLM = not (bool(args.no_vlm) or args.vlm_backend == "none")
    VLM_BACKEND = None if args.vlm_backend == "auto" else args.vlm_backend
    if args.dry_run:
        args.write = False
    results_path = (ROOT / args.results).resolve() if not Path(args.results).is_absolute() else Path(args.results)
    results = read_json(results_path, {}) or {}
    frame_index = read_json(ROOT / "state/auto/frame-index.json", {}) or {}
    only = {value.strip() for value in args.tasks.split(",") if value.strip()}
    targets = []
    for task in results.get("tasks") or []:
        task_id = task.get("task_id")
        if only and task_id not in only:
            continue
        if (ROOT / "data/twitter-match/ignore" / f"{task_id}.json").exists():
            continue
        if task.get("user_locked"):
            continue
        vlm_info = task.get("vlm") or {}
        if (not only
                and task.get("stage") == "auto_accept"
                and vlm_info.get("verdict") == "EXACT_MATCH"
                and not task.get("compilation")
                and not task_needs_segment_review(str(task_id))):
            continue
        available_frames = len(collect_frames(str(task_id), task, frame_index))
        if available_frames < 2:
            continue
        if not only and not args.all and not task.get("compilation"):
            item_dir = ROOT / "research/items" / str(task_id)
            if not ((item_dir / "image-text-candidates.json").exists()
                    or (item_dir / "watermark-evidence.json").exists()):
                if not task_needs_segment_review(str(task_id)):
                    continue
        targets.append(task)
    summary = {"schema_version": 1, "run_id": args.run_id, "started_at_utc": utc_now(),
               "tasks_considered": len(targets), "tasks_compilation": 0, "segments": 0,
               "auto_segments": 0, "review_segments": 0, "blocked_segments": 0,
               "feedback_excluded": 0, "quality_excluded": 0, "rows": [], "cloud_writes": 0,
               "full_media_downloaded": False}
    conn = sqlite3.connect(str(ROOT / args.catalog))
    conn.row_factory = sqlite3.Row
    progress_path = ROOT / "runs" / args.run_id / "segments-progress.json"
    tasks_total = len(targets)

    def _write_seg_progress(done_count: int, current_tid: str | None, status_val: str = "running") -> None:
        pct = int(round((done_count / tasks_total) * 100)) if tasks_total else 100
        write_json_atomic(progress_path, {
            "schema_version": 1,
            "run_id": args.run_id,
            "status": status_val,
            "tasks_done": done_count,
            "tasks_total": tasks_total,
            "tasks_compilation": summary["tasks_compilation"],
            "segments_done": summary["segments"],
            "auto_segments": summary["auto_segments"],
            "review_segments": summary["review_segments"],
            "current_task": current_tid,
            "progress": pct,
            "updated_at_utc": utc_now(),
        })

    _write_seg_progress(0, targets[0].get("task_id") if targets else None, "running")
    try:
        for idx, task in enumerate(targets, 1):
            tid_cur = str(task.get("task_id") or "")
            try:
                row = process_task(conn, tid_cur, task, frame_index, args)
            except Exception as error:  # noqa: BLE001 - one task must not abort the batch
                traceback.print_exc()
                summary["rows"].append({"task_id": tid_cur, "error": str(error)[:300]})
                _write_seg_progress(idx, tid_cur, "running")
                continue
            if row:
                summary["tasks_compilation"] += 1
                summary["segments"] += row["segments"]
                summary["auto_segments"] += row["auto"]
                summary["review_segments"] += row["review"]
                summary["blocked_segments"] += row["blocked"]
                summary["feedback_excluded"] += row.get("feedback_excluded", 0)
                summary["quality_excluded"] += row.get("quality_excluded", 0)
                summary["rows"].append(row)
            if args.write and row:
                write_json_atomic(results_path, results)
            _write_seg_progress(idx, tid_cur, "running")
            apply_runtime_profile_to_env(ROOT)
            if check_pause_flag(run_id=args.run_id, root=ROOT):
                print(f"[pause] 检测到 pause.flag，在 segments 任务 {tid_cur} ({idx}/{tasks_total}) 安全落盘退出...", flush=True)
                summary["finished_at_utc"] = utc_now()
                summary["status"] = "paused"
                _write_seg_progress(idx, tid_cur, "paused")
                if args.write:
                    write_json_atomic(results_path, results)
                    update_batch_state(results.get("tasks") or [], args.run_id)
                    write_json_atomic(ROOT / "runs" / args.run_id / "summary.json", summary)
                try:
                    from lib.local_vlm_server import stop_local_vlm_server
                    stop_local_vlm_server()
                except Exception:
                    pass
                sys.exit(75)
        summary["finished_at_utc"] = utc_now()
        summary["status"] = "complete"
        _write_seg_progress(tasks_total, None, "complete")
        if args.write:
            write_json_atomic(results_path, results)
            update_batch_state(results.get("tasks") or [], args.run_id)
            write_json_atomic(ROOT / "runs" / args.run_id / "summary.json", summary)
        print(json.dumps({key: summary[key] for key in
                          ("run_id", "tasks_considered", "tasks_compilation", "segments",
                           "auto_segments", "review_segments", "blocked_segments",
                           "feedback_excluded", "status", "cloud_writes")}, ensure_ascii=False, indent=1))
    finally:
        conn.close()
        if ENABLE_VLM and not os.environ.get("LOCAL_VLM_KEEP_ALIVE"):
            try:
                from lib.local_vlm_server import stop_local_vlm_server
                stop_local_vlm_server()
            except Exception:
                pass
        trim_process_working_set()


if __name__ == "__main__":
    main()
