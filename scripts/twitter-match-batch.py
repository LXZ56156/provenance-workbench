#!/usr/bin/env python3
"""Batch visual matching for unmatched My Twitter tasks.

Discovers every TW task that is not complete/archived and has no final
`-TwitterClip-` name, then writes a resumable per-task state file for the
loopback review workbench.

The 100-task Mike batch reuses the already visually verified final decisions.
Tasks outside that batch only get *review candidates*: a fixed outfit score is
not enough to auto-accept an unvalidated task, so they stop at needs_review.

No network, no cloud writes, no task-state writes, no archive approvals.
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
import gc
import importlib.util
import json
import os
import re
import sqlite3
import sys
import time
import traceback
import cv2
import numpy as np
import onnxruntime as ort
from rapidocr_onnxruntime import RapidOCR
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
from lib.visual_match_features import (  # noqa: E402
    candidate_features,
    catalog_previews,
    quality_frames,
)
from lib.catalog_search import fts_search_scenes, ensure_scene_previews
from lib.visual_compare import compare as compare_visual  # noqa: E402
from lib.visual_identity import identity_signals  # noqa: E402
from lib.vlm_judge_client import get_vlm_judge_client  # noqa: E402
try:
    from lib.lightglue_matcher import compute_deep_matcher_inliers
except Exception:
    compute_deep_matcher_inliers = None
from lib.memory_guard import apply_process_limits, bounded_dict_put, trim_process_working_set  # noqa: E402
from lib.runtime_profile import apply_runtime_profile_to_env, check_pause_flag  # noqa: E402
from lib.mike_catalog_filter import is_mike_scene, get_mike_scene_priority
from lib.notes_parser import parse_user_notes, query_catalog_by_ground_truth


# ---------------------------------------------------------
# 全局多模态视觉模型与黄金基准加锁机制 (集成升级)
# ---------------------------------------------------------
_DINO_SESSION = None
_RAPID_OCR = None
_EMB_CACHE = {}
_SIFT = None
_FLANN = None
KNOWN_STUDIOS = ["pervcity", "nympho", "trueanal", "evilangel", "swallowed", "analonly", "allanal", "stroke", "julesjordan"]
ISOLATE_WATERMARKS = [
    "stroke", "麻豆", "91", "tktube", "bilibili", "weibo", "douyin", "tiktok", "kuaishou",
    "blacked", "tushy", "vixen", "deeper", "slayed",
    "brazzers", "realitykings", "mofos", "twistys", "bangbros",
    "teamskeet", "private", "hustler", "wicked", "digitalplayground",
    "zerotolerance", "newsensations", "dogfart", "naughtyamerica", "kink"
]

def get_dino_session():
    global _DINO_SESSION
    if _DINO_SESSION is None:
        from lib.onnx_runtime import create_ort_session
        model_path = str(ROOT / "models" / "dinov2-base" / "model.onnx")
        _DINO_SESSION = create_ort_session(model_path, intra_threads=3)
    return _DINO_SESSION

def get_rapid_ocr():
    global _RAPID_OCR
    if _RAPID_OCR is None:
        _RAPID_OCR = RapidOCR()
    return _RAPID_OCR

def get_sift_and_flann():
    global _SIFT, _FLANN
    if _SIFT is None:
        _SIFT = cv2.SIFT_create(nfeatures=600)
        _FLANN = cv2.FlannBasedMatcher(dict(algorithm=1, trees=5), dict(checks=50))
    return _SIFT, _FLANN

def extract_dinov2_emb(img_path: str | Path) -> np.ndarray | None:
    p_str = str(img_path)
    if p_str in _EMB_CACHE:
        return _EMB_CACHE[p_str]
    full_p = str(ROOT / img_path if not Path(img_path).is_absolute() else img_path)
    img = cv2.imread(full_p)
    if img is None:
        return None
    img = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
    img = cv2.resize(img, (224, 224)).astype(np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    img = (img - mean) / std
    inp = np.transpose(img, (2, 0, 1))[np.newaxis, ...]
    sess = get_dino_session()
    out = sess.run(["pooler_output"], {"input": inp})[0][0]
    norm = np.linalg.norm(out)
    emb = out / (norm + 1e-7) if norm > 0 else out
    return bounded_dict_put(_EMB_CACHE, p_str, emb, max_entries=1200)

_KP_CACHE: dict[str, tuple] = {}


def _sift_features_cached(img_path: str | Path):
    f = str(ROOT / img_path if not Path(img_path).is_absolute() else img_path)
    if f in _KP_CACHE:
        return _KP_CACHE[f]
    img = cv2.imread(f, cv2.IMREAD_GRAYSCALE)
    if img is None:
        bounded_dict_put(_KP_CACHE, f, (None, None), max_entries=256)
        return None, None
    h, w = img.shape
    if max(h, w) > 960:
        scale = 960.0 / max(h, w)
        img = cv2.resize(img, (max(1, int(w * scale)), max(1, int(h * scale))))
        h, w = img.shape
    # 屏蔽右下角台标/文字水印高发区 (高 > 0.80, 宽 > 0.70)，杜绝同厂牌文字静态匹配伪装的高内点
    mask = np.ones((h, w), dtype=np.uint8) * 255
    mask[int(h * 0.80):, int(w * 0.70):] = 0
    sift, _ = get_sift_and_flann()
    kp, des = sift.detectAndCompute(img, mask)
    bounded_dict_put(_KP_CACHE, f, (kp, des), max_entries=256)
    return kp, des


def compute_ransac_inliers(
    img1_path: str | Path,
    img2_path: str | Path,
    *,
    allow_deep: bool = True,
    max_side: int = 640,
) -> int:
    if allow_deep and compute_deep_matcher_inliers is not None:
        try:
            deep_inl, _ = compute_deep_matcher_inliers(img1_path, img2_path, max_side=max_side)
            if deep_inl > 0:
                return deep_inl
        except Exception:
            pass
    _, flann = get_sift_and_flann()
    kp1, des1 = _sift_features_cached(img1_path)
    kp2, des2 = _sift_features_cached(img2_path)
    if des1 is None or des2 is None or len(kp1) < 4 or len(kp2) < 4:
        return 0
    try:
        matches = flann.knnMatch(des1, des2, k=2)
        good = [m for m, n in matches if m.distance < 0.70 * n.distance]
        if len(good) < 4:
            return 0
        src_pts = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
        dst_pts = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
        _, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 4.0)
        return int(np.sum(mask)) if mask is not None else 0
    except Exception:
        return 0

def detect_watermarks(frame_paths: list[str]) -> list[str]:
    ocr = get_rapid_ocr()
    found = []
    for fp in frame_paths:
        full_p = str(ROOT / fp if not Path(fp).is_absolute() else fp)
        img = cv2.imread(full_p)
        if img is None:
            continue
        res, _ = ocr(img)
        for r in (res or []):
            try:
                score = float(r[2])
            except (ValueError, TypeError):
                continue
            if score > 0.40:
                txt = str(r[1]).lower()
                for s in KNOWN_STUDIOS:
                    if s in txt or (len(s) > 5 and s[:5] in txt):
                        found.append(s)
                for w in ISOLATE_WATERMARKS:
                    if w in txt:
                        found.append(f"isolate:{w}")
                # 外部知名大厂模糊正则支持 (处理首字母漏字如 ulesjordan)
                if re.search(r"j?ules\s*j?ordan", txt):
                    found.append("julesjordan")
                if re.search(r"blacked(?:\.com)?", txt):
                    found.append("isolate:blacked")
                if re.search(r"tushy(?:\.com)?", txt):
                    found.append("isolate:tushy")
                if re.search(r"brazzers(?:\.com)?", txt):
                    found.append("isolate:brazzers")
    return list(set(found))


_FACE_APP = None
_FACE_CACHE = {}


def get_face_app():
    global _FACE_APP
    if _FACE_APP is None:
        try:
            import importlib.util
            spec = importlib.util.spec_from_file_location("face_evidence", ROOT / "scripts/face-evidence.py")
            module = importlib.util.module_from_spec(spec)
            if spec.loader is not None:
                spec.loader.exec_module(module)
                _FACE_APP = module.load_app()
        except Exception:
            _FACE_APP = False
    return _FACE_APP if _FACE_APP is not False else None


def extract_face_embs(img_path: str | Path, *, prefer_female: bool = False) -> list:
    p_str = str(ROOT / img_path if not Path(img_path).is_absolute() else img_path)
    cache_key = f"{p_str}|pf={int(prefer_female)}"
    if cache_key in _FACE_CACHE:
        return _FACE_CACHE[cache_key]
    if not Path(p_str).exists():
        return bounded_dict_put(_FACE_CACHE, cache_key, [], max_entries=800)
    try:
        from lib.visual_identity import face_vectors
        embs = face_vectors(p_str, prefer_female=prefer_female)
        if not embs and prefer_female:
            embs = face_vectors(p_str, prefer_female=False)
        return bounded_dict_put(_FACE_CACHE, cache_key, embs, max_entries=800)
    except Exception:
        return bounded_dict_put(_FACE_CACHE, cache_key, [], max_entries=800)

def load_ground_truth_benchmarks(root: Path) -> dict:
    gt_file = root / "data" / "ground_truth_benchmarks.json"
    if gt_file.exists():
        try:
            with gt_file.open(encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}
    return {}
# ---------------------------------------------------------

FRAME_RE = re.compile(r"^(TW-\d+)-", re.I)
FINAL_NAME_MARKER = "-TwitterClip-"
BTS_RE = re.compile(r"\b(?:bts|behind[\s-]*the[\s-]*scenes)\b", re.I)
BLOCKLIST_FILE = "config/performer-blocklist.json"
FEEDBACK_STOP = {
    "the", "and", "with", "for", "from", "feat", "featuring", "video", "videos",
    "scene", "scenes", "clip", "clips", "porn", "only", "uses", "her", "his", "hot",
}
TERMINAL_STAGES = {
    "auto_accept",
    "needs_review",
    "abstain",
    "blocked_no_frames",
    "blocked_no_candidates",
}
RETRY_STAGES = {"error"}
STAGE_PROGRESS = {
    "queued": 0,
    "checking_frames": 10,
    "blocked_no_frames": 100,
    "loading_candidates": 30,
    "blocked_no_candidates": 100,
    "scoring": 60,
    "auto_accept": 100,
    "needs_review": 100,
    "abstain": 100,
    "error": 100,
}
STAGE_TEXT = {
    "queued": "排队中",
    "checking_frames": "检查目标帧",
    "blocked_no_frames": "缺目标帧",
    "loading_candidates": "加载候选",
    "blocked_no_candidates": "无可用候选",
    "scoring": "视觉评分",
    "auto_accept": "自动通过",
    "needs_review": "待复核",
    "abstain": "无安全结论",
    "error": "执行错误",
}


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def read_json(path: Path, default=None):
    try:
        with path.open(encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return default


def normalize_feedback_title(value: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()


def feedback_title_terms(value: str | None) -> set[str]:
    return {token for token in normalize_feedback_title(value).split()
            if len(token) >= 4 and token not in FEEDBACK_STOP}


def load_task_feedback(root: Path, task_id: str) -> dict:
    """Return the latest rejected candidates for a task.

    Events are append-only: a later correct event for the same candidate
    cancels an earlier wrong event. Segment-scoped events carry
    ``segment_start_seconds`` and are handled by the segment matcher; they must
    not leak into task-wide exclusions. The current label file is applied last
    so it always represents the user's latest verdict. ``partial``/``unsure``
    do not exclude a candidate but must block a precomputed auto decision.
    """
    latest: dict[str, dict] = {}
    unkeyed_blocking: list[dict] = []
    document = read_json(root / "state/search-feedback" / f"{task_id}.json", {}) or {}
    for event in document.get("events") or []:
        if event.get("segment_start_seconds") is not None:
            continue
        if event.get("label") not in ("wrong", "correct", "partial", "unsure"):
            continue
        key = event.get("url") or event.get("scene_id") or normalize_feedback_title(event.get("title"))
        if key:
            latest[str(key)] = event
    label = read_json(root / "data/twitter-match/labels" / f"{task_id}.json", {}) or {}
    if label.get("label") in ("wrong", "correct", "partial", "unsure"):
        event = {"label": label.get("label"),
                 "scene_id": label.get("scene_id") or label.get("auto_scene_id"),
                 "url": label.get("candidate_url"),
                 "title": label.get("candidate_title"),
                 "notes": label.get("notes")}
        key = event.get("url") or event.get("scene_id") or normalize_feedback_title(event.get("title"))
        if key:
            latest[str(key)] = event
        elif event.get("label") in ("partial", "unsure"):
            unkeyed_blocking.append(event)
    events = list(latest.values()) + unkeyed_blocking
    raw_notes = label.get("notes") or ""
    if not raw_notes:
        for ev in reversed(document.get("events") or []):
            if ev.get("notes"):
                raw_notes = str(ev.get("notes") or "")
                break
    parsed_notes = parse_user_notes(raw_notes)
    return {
        "events": [event for event in events if event.get("label") == "wrong"],
        "correct": [event for event in events if event.get("label") == "correct"],
        "blocking": [event for event in events
                     if event.get("label") in ("partial", "unsure")],
        "user_notes": raw_notes,
        "parsed_notes": parsed_notes,
    }


_COLLAGE = None


def collage_layouts(frames: list[str]) -> list[str]:
    """Detect multi-panel frames; a grid cannot be one task-level scene."""
    global _COLLAGE
    if _COLLAGE is None:
        spec = importlib.util.spec_from_file_location(
            "collage_detect", ROOT / "scripts/collage-detect.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _COLLAGE = module
    layouts = []
    for frame in frames[:6]:
        path = ROOT / frame
        if not path.exists():
            continue
        try:
            layout = _COLLAGE.score_one(str(path), None).get("layout")
        except Exception:
            layout = None
        if layout:
            layouts.append(layout)
    return layouts


def load_performer_blocklist(root: Path) -> list[str]:
    payload = read_json(root / BLOCKLIST_FILE, {}) or {}
    return [str(name).strip() for name in payload.get("performers") or []
            if str(name).strip()]


def scene_cast_text(conn: sqlite3.Connection, scene_id: str | None) -> str:
    if not scene_id:
        return ""
    row = conn.execute(
        "select models_json, all_actors_json from scenes where id=?", (str(scene_id),)
    ).fetchone()
    return " ".join(str(value or "") for value in row) if row else ""


def scene_cast_names(conn: sqlite3.Connection, scene_id: str | None) -> list[str]:
    if not scene_id or not re.fullmatch(r"[A-Za-z0-9_]+:[A-Za-z0-9_]+", str(scene_id)):
        return []
    row = conn.execute("select models_json from scenes where id=?", (str(scene_id),)).fetchone()
    if not row:
        return []
    try:
        return [str(name) for name in json.loads(row[0] or "[]") if str(name).strip()]
    except (TypeError, ValueError):
        return []


def row_blocked_by_performer(conn: sqlite3.Connection, row: dict,
                             blocklist: list[str] | None) -> bool:
    if not blocklist:
        return False
    scene_id = row.get("scene_id") or row.get("candidate_scene_id")
    text = scene_cast_text(conn, scene_id).lower()
    return any(name.lower() in text for name in blocklist)


def row_is_bts(row: dict) -> bool:
    return bool(BTS_RE.search(str(row.get("title") or "")))


MIKE_ALLOWED_STUDIOS = {
    "evilangel", "pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k", "julesjordan"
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


def row_is_mike_relevant(conn: sqlite3.Connection, row: dict) -> bool:
    studio = str(row.get("studio") or "").lower().strip()
    if studio in MIKE_ALLOWED_STUDIOS:
        return True
    title = str(row.get("title") or "").lower()
    if "dirty auditions" in title or "mike adriano" in title:
        return True
    url = str(row.get("url") or "").lower()
    if any(m in url for m in ("pervcity", "analonly", "allanal", "trueanal", "swallowed", "nympho", "cum4k")):
        return True
    if studio == "evilangel":
        scene_id = row.get("scene_id") or row.get("candidate_scene_id")
        text = scene_cast_text(conn, scene_id).lower()
        if "mike adriano" in text or "mike adriano" in title:
            return True
    return False


def row_quality_blocked(conn: sqlite3.Connection, row: dict,
                        blocklist: list[str] | None) -> bool:
    if row_is_bts(row) or row_blocked_by_performer(conn, row, blocklist):
        return True
    if row_is_low_quality_or_external(row):
        return True
    if not row_is_mike_relevant(conn, row):
        return True
    return False


def feedback_excludes_row(feedback: dict, row: dict) -> bool:
    if row.get("user_ground_truth"):
        return False
    parsed = feedback.get("parsed_notes") or {}
    if parsed:
        if parsed.get("excluded_studios"):
            cand_st = str(row.get("studio") or "").lower().strip()
            if cand_st in parsed["excluded_studios"]:
                return True
        if parsed.get("excluded_actors"):
            cand_title = str(row.get("title") or "").lower()
            cand_models = str(row.get("models") or row.get("performers") or row.get("models_json") or "").lower()
            for excl in parsed["excluded_actors"]:
                if excl.lower() in cand_title or excl.lower() in cand_models:
                    return True

    scene_id = str(row.get("scene_id") or "")
    url = str(row.get("url") or "").lower().split("#", 1)[0].rstrip("/")
    title = normalize_feedback_title(row.get("title"))
    candidate_terms = feedback_title_terms(row.get("title"))
    for event in feedback.get("events") or []:
        if scene_id and event.get("scene_id") and scene_id == str(event["scene_id"]):
            return True
        event_url = str(event.get("url") or "").lower().split("#", 1)[0].rstrip("/")
        if url and event_url and url == event_url:
            return True
        event_title = normalize_feedback_title(event.get("title"))
        if title and event_title and title == event_title:
            return True
        rejected_terms = feedback_title_terms(event.get("title"))
        if rejected_terms and candidate_terms:
            overlap = rejected_terms & candidate_terms
            if len(overlap) >= 2 and len(overlap) / len(candidate_terms) >= 0.5:
                return True
    return False


def filter_decision_feedback(decision: dict, feedback: dict) -> tuple[dict, bool, int]:
    """Remove rejected rows from a precomputed decision.

    Returns ``(decision, selected_excluded, removed)``. When the auto-selected
    scene itself was rejected, the caller must recompute from the live pool
    instead of promoting the next decision row to auto_accept.
    """
    selected = decision.get("selected") or {}
    selected_excluded = bool(selected) and feedback_excludes_row(feedback, selected)
    top3 = [row for row in decision.get("top3") or []
            if not feedback_excludes_row(feedback, row)]
    removed = len(decision.get("top3") or []) - len(top3)
    if selected_excluded:
        removed += 1
    filtered = {**decision, "selected": {} if selected_excluded else selected, "top3": top3}
    return filtered, selected_excluded, removed


def decision_with_feedback(conn: sqlite3.Connection, task: dict, decision: dict,
                           feedback: dict, frames: list[str], max_previews: int,
                           blocklist: list[str] | None = None) -> dict | None:
    if feedback.get("blocking"):
        return None
    parsed = feedback.get("parsed_notes") or {}
    if parsed.get("ground_truth") or parsed.get("is_compilation") or parsed.get("amateur_or_non_studio"):
        return None
    filtered, selected_excluded, removed = filter_decision_feedback(decision, feedback)
    if selected_excluded:
        return None
    selected = filtered.get("selected") or {}
    if selected and row_quality_blocked(conn, selected, blocklist):
        return None
    # A face-based auto decision on a multi-cast scene cannot attribute one
    # detected face to one performer. This was the Ana Foxxx false-positive
    # mechanism; keep the scene reviewable but never auto-accept it.
    if selected and re.search(r"face|actor", str(decision.get("reason") or ""), re.I):
        if len(scene_cast_names(conn, selected.get("scene_id"))) > 1:
            return None
    kept_top3 = [row for row in filtered.get("top3") or []
                 if not row_quality_blocked(conn, row, blocklist)]
    removed += len(filtered.get("top3") or []) - len(kept_top3)
    filtered["top3"] = kept_top3
    entry = decision_result_entry(conn, task, filtered, frames, max_previews)
    entry["feedback_excluded"] = removed
    return entry


def write_json_atomic(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f"{path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    last_error: PermissionError | None = None
    for _ in range(100):
        try:
            with temporary.open("w", encoding="utf-8", newline="\n") as fp:
                json.dump(value, fp, ensure_ascii=False, indent=1)
                fp.write("\n")
            temporary.replace(path)
            return
        except PermissionError as error:
            # The loopback workbench may be reading the file on Windows.
            last_error = error
            time.sleep(0.05)
    try:
        temporary.unlink(missing_ok=True)
    except OSError:
        pass
    if last_error:
        raise last_error


def normalize_url(value: str | None) -> str:
    text = str(value or "").strip().lower().rstrip("/")
    text = re.sub(r"^https?://", "", text)
    text = re.sub(r"^www\.", "", text)
    return text


def task_has_final_name(task: dict) -> bool:
    return any(FINAL_NAME_MARKER in str(member.get("path") or "")
               for member in task.get("members") or [])


def is_unmatched(task: dict) -> bool:
    return (task.get("status") not in {"complete", "archived"}
            and not task_has_final_name(task))


def discover_tasks(root: Path) -> list[dict]:
    tasks = []
    directory = root / "state/tasks"
    ignore_dir = root / "data/twitter-match/ignore"
    if not directory.exists():
        return tasks
    for path in sorted(directory.glob("TW-*.json")):
        task = read_json(path)
        task_id = task.get("task_id") if isinstance(task, dict) else None
        if task_id and (ignore_dir / f"{task_id}.json").exists():
            continue
        if isinstance(task, dict) and is_unmatched(task):
            tasks.append(task)
    tasks.sort(key=lambda task: str(task.get("task_id")))
    return tasks


def build_frame_index(root: Path) -> dict[str, list[str]]:
    index: dict[str, list[str]] = {}
    seen: set[str] = set()
    for pattern in ("data/twitter-match/frames/**/*.png", "runs/**/frames/**/*.png"):
        for path in root.glob(pattern):
            match = FRAME_RE.match(path.name)
            if not match:
                continue
            rel = path.relative_to(root).as_posix()
            if rel in seen:
                continue
            seen.add(rel)
            task_id = match.group(1).upper()
            index.setdefault(task_id, []).append(rel)
    return index


def load_decision_map(path: Path) -> dict[str, dict]:
    payload = read_json(path, {}) or {}
    return {row.get("task_id"): row for row in payload.get("decisions") or []
            if row.get("task_id")}


def load_pool_map(path: Path) -> dict[str, dict]:
    payload = read_json(path, {}) or {}
    return {row.get("task_id"): row for row in payload.get("results") or []
            if row.get("task_id")}


def load_performer_hints(root: Path, task_id: str, allow_cache: bool = False) -> list[str]:
    hints = []
    # 优先提取最新图搜文本挖掘出的演员共识与线索
    text = read_json(root / "research/items" / task_id / "image-text-candidates.json", {}) or {}
    for item in text.get("consensus_performers") or []:
        name = str(item.get("name") if isinstance(item, dict) else item).strip()
        if name and name not in hints:
            hints.append(name)
    for lead in text.get("external_leads") or []:
        for name in lead.get("performers") or []:
            n = str(name).strip()
            if n and n not in hints:
                hints.append(n)
    for name in text.get("context_performers") or []:
        n = str(name).strip()
        if n and n not in hints:
            hints.append(n)

    # 其次从 pipeline keys 提取
    pipeline = read_json(root / "research/items" / task_id / "pipeline.json", {}) or {}
    for value in (pipeline.get("keys") or {}).get("performers") or []:
        n = str(value).strip()
        if n and n not in hints:
            hints.append(n)

    # 再次从高置信度 candidates 提取（严格排除纯时长巧合的 Tier D 弱线索）
    candidates = read_json(root / "research/items" / task_id / "candidates.json", {}) or {}
    for cand in candidates.get("candidates") or []:
        for name in cand.get("performers") or []:
            n = str(name).strip()
            if n and n not in hints:
                hints.append(n)
    for lead in candidates.get("weak_leads") or []:
        reasons = lead.get("reasons") or []
        metrics = lead.get("metrics") or {}
        has_substantive = metrics.get("title_jaccard", 0) > 0.2 or metrics.get("performer_hit") or lead.get("tier") in ("A", "B", "C")
        if not has_substantive and all(str(r).startswith("runtime_") for r in reasons):
            continue
        for name in lead.get("performers") or []:
            n = str(name).strip()
            if n and n not in hints:
                hints.append(n)

    # 如果以上均无新线索且允许读缓存，才回退到 results.json
    if not hints and allow_cache:
        current_results_file = root / "runs/twitter-match-current/results.json"
        if current_results_file.exists():
            curr_data = read_json(current_results_file, {}) or {}
            for t in curr_data.get("tasks", []):
                if t.get("task_id") == task_id and t.get("actor_hints"):
                    return t.get("actor_hints")

    blocklist = {normalize_feedback_title(name) for name in load_performer_blocklist(root)}
    ordered = []
    seen = set()
    for h in hints:
        norm = normalize_feedback_title(h)
        if h and norm not in blocklist and norm not in seen:
            seen.add(norm)
            ordered.append(h)
    return ordered


def catalog_scene(conn: sqlite3.Connection, scene_id: str | None) -> dict:
    if not scene_id:
        return {"scene_id": None, "studio": None, "url": None, "title": None}
    row = conn.execute(
        "select id, studio_id, url, title from scenes where id=?", (scene_id,)
    ).fetchone()
    if not row:
        return {"scene_id": scene_id, "studio": str(scene_id).split(":", 1)[0],
                "url": None, "title": None}
    return {"scene_id": row[0], "studio": row[1], "url": row[2], "title": row[3]}


def catalog_scene_urls(conn: sqlite3.Connection) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for scene_id, url in conn.execute("select id, url from scenes where url is not null"):
        mapping.setdefault(normalize_url(url), scene_id)
    return mapping


def existing_previews(conn: sqlite3.Connection, scene_id: str, limit: int) -> list[str]:
    previews = [path for path in catalog_previews(conn, scene_id, limit=limit)
                if (ROOT / path).exists()]
    if not previews:
        previews = ensure_scene_previews(conn, scene_id, max_fetch=limit)
    return previews


def enrich_candidate_previews(conn: sqlite3.Connection, results: list[dict],
                              max_previews: int = 9,
                              cache: dict[str, list[str]] | None = None) -> int:
    """Backfill missing candidate previews from the local catalog before writing.

    Some candidate channels (face-index recall, migrated rows) used to drop the
    ``previews`` field even though catalog.sqlite already had verified stills.
    The VLM judge skips candidates without previews, so losing this field also
    silently removes a candidate from visual verification. Only local files are
    used here: no network fetch during persistence.
    """
    if cache is None:
        cache = {}
    changed = 0

    def fill(cand: dict) -> None:
        nonlocal changed
        sid = cand.get("scene_id")
        if not sid:
            return
        current = [p for p in (cand.get("previews") or [])
                   if p and not str(p).startswith("sprite:") and (ROOT / p).exists()]
        key = str(sid)
        if len(current) < 2:
            # Backfill may have added new stills after the previous run; merge
            # them instead of keeping a single stale preview forever.
            if key not in cache:
                cache[key] = [p for p in catalog_previews(conn, sid, limit=max_previews)
                              if p and not str(p).startswith("sprite:") and (ROOT / p).exists()]
            current = list(dict.fromkeys([*current, *cache[key]]))[:max_previews]
        else:
            current = list(dict.fromkeys(current))[:max_previews]
        if current:
            if current != cand.get("previews"):
                cand["previews"] = current
                changed += 1
        elif not cand.get("previews"):
            cand["previews"] = []
        count = len(cand.get("previews") or [])
        cand["preview_count"] = count
        cand["preview_limited"] = count < 2
        if count == 0:
            cand["preview_missing"] = True
        else:
            cand.pop("preview_missing", None)

    for entry in results:
        seen: set[int] = set()
        for cand in entry.get("candidates") or []:
            fill(cand)
            seen.add(id(cand))
        best = entry.get("best")
        if best and id(best) not in seen:
            fill(best)
            seen.add(id(best))
        for segment in entry.get("segments") or []:
            for cand in [segment.get("match"), *(segment.get("candidates") or [])]:
                if cand and id(cand) not in seen:
                    fill(cand)
                    seen.add(id(cand))
    return changed


def display_candidate(conn: sqlite3.Connection, row: dict, *, max_previews: int,
                      score=None, features=None, cast_kind: str = "catalog") -> dict | None:
    scene_id = row.get("scene_id") or row.get("candidate_scene_id")
    if not scene_id:
        return None
    meta = catalog_scene(conn, scene_id)
    previews = existing_previews(conn, scene_id, max_previews)
    if not previews:
        extras = [row.get("lead_thumbnail")]
        extras.extend(row.get("previews") or [])
        previews = [path for path in extras if path and (ROOT / path).exists()]
        previews = list(dict.fromkeys(previews))[:max_previews]
    return {
        "scene_id": scene_id,
        "title": row.get("title") or meta.get("title"),
        "url": row.get("url") or meta.get("url"),
        "studio": row.get("studio") or meta.get("studio"),
        "cast_kind": row.get("cast_kind") or cast_kind,
        "previews": previews,
        "preview_shots": len(previews),
        "pool_complete": len(previews) >= 3,
        "score": round(float(score), 4) if score is not None else row.get("score"),
        "outfit_best": round(float(features.get("max_outfit") or 0), 4) if features else None,
        "reason": row.get("reason"),
        "auto_scene_match": False,
        "review_match": False,
    }


def display_candidates_from_decision(conn: sqlite3.Connection, decision: dict,
                                     max_previews: int) -> list[dict]:
    ordered: list[dict] = []
    selected = decision.get("selected") or {}
    if selected.get("scene_id"):
        ordered.append({**selected, "cast_kind": "existing_decision",
                        "reason": decision.get("reason")})
    for row in decision.get("top3") or []:
        if row.get("scene_id") and all(row["scene_id"] != item.get("scene_id") for item in ordered):
            ordered.append({**row, "cast_kind": "existing_top3",
                            "reason": decision.get("reason")})
    result = []
    for row in ordered:
        features = row.get("features") if isinstance(row.get("features"), dict) else None
        candidate = display_candidate(
            conn, row, max_previews=max_previews,
            score=row.get("score"), features=features,
            cast_kind=row.get("cast_kind") or "existing_decision",
        )
        if candidate:
            result.append(candidate)
    return result


def decision_result_entry(conn: sqlite3.Connection, task: dict, decision: dict,
                          frames: list[str], max_previews: int) -> dict:
    candidates = display_candidates_from_decision(conn, decision, max_previews)
    attach_visual_identity(candidates, frames)
    selected_id = (decision.get("selected") or {}).get("scene_id")
    best = next((row for row in candidates if row["scene_id"] == selected_id),
                candidates[0] if candidates else None)
    accepted = (decision.get("decision") == "auto_accept" and best is not None
                and str(best.get("confidence") or "") == "high")
    if best is not None and str(best.get("confidence") or "") == "low":
        best["low_confidence"] = True
    if accepted:
        stage = "auto_accept"
        best["auto_scene_match"] = True
        auto = {
            "auto_scene_match": True,
            "scene_id": best["scene_id"],
            "title": best.get("title"),
            "score": best.get("score"),
            "confidence": best.get("confidence"),
            "reason": decision.get("reason"),
        }
    elif best is not None:
        stage = "needs_review"
        best["review_match"] = True
        auto_reason = decision.get("reason")
        if decision.get("decision") == "auto_accept":
            auto_reason = f"auto_blocked_{best.get('confidence') or 'unknown'}_confidence"
        auto = {"auto_scene_match": False, "confidence": best.get("confidence"),
                "reason": auto_reason}
    else:
        stage = "abstain"
        auto = {"auto_scene_match": False, "reason": decision.get("reason")}
    return {
        "task_id": task.get("task_id"),
        "task_name": (task.get("metadata") or {}).get("name"),
        "task_status": task.get("status"),
        "sha1": task.get("sha1"),
        "actor_hints": [],
        "frames": frames,
        "frame_count": len(frames),
        "candidates": candidates,
        "best": best,
        "auto": auto,
        "strong_local": False,
        "compilation": False,
        "stage": stage,
        "stage_text": STAGE_TEXT[stage],
        "progress": STAGE_PROGRESS[stage],
        "decision": decision.get("decision"),
        "reason": decision.get("reason"),
        "cloud_writes": 0,
    }


def rows_from_mike_pool(pool_task: dict, conn: sqlite3.Connection,
                        max_candidates: int, max_previews: int) -> list[dict]:
    rows = []
    for candidate in (pool_task.get("candidates") or [])[:max_candidates]:
        previews = existing_previews(conn, candidate.get("scene_id"), max_previews)
        if not previews:
            previews = [path for path in candidate.get("local_previews") or []
                        if (ROOT / path).exists()][:max_previews]
        if not previews:
            continue
        rows.append({
            "scene_id": candidate.get("scene_id"),
            "title": candidate.get("title"),
            "url": candidate.get("url"),
            "studio": candidate.get("studio"),
            "previews": previews,
            "cast_kind": "text_pool",
            "reason": ",".join(candidate.get("reasons") or []) or None,
        })
    return rows


def rows_from_research(root: Path, task_id: str, conn: sqlite3.Connection,
                       url_map: dict[str, str], max_candidates: int,
                       max_previews: int) -> list[dict]:
    payload = {}
    for name in ("candidates.json", "image-text-candidates.json", "catalog-candidates.json"):
        payload = read_json(root / "research/items" / task_id / name, {}) or {}
        if payload.get("candidates") or payload.get("catalog_candidates"):
            break
    candidates = payload.get("candidates") or payload.get("catalog_candidates") or []
    rows: list[dict] = []
    seen: set[str] = set()

    def add_candidate(candidate: dict, *, default_cast_kind: str | None = None,
                      default_reason: str | None = None) -> None:
        official_url = candidate.get("official_url") or candidate.get("url")
        norm_url = normalize_url(official_url) if official_url else ""
        scene_id = url_map.get(norm_url) if norm_url else None

        if not scene_id and candidate.get("scene_id"):
            cand_sid = str(candidate["scene_id"]).strip()
            try:
                row = conn.execute("select id from scenes where id = ?", (cand_sid,)).fetchone()
                if row:
                    scene_id = row[0]
                elif candidate.get("platform_id"):
                    plat_sid = f"{candidate['platform_id']}:{cand_sid}"
                    row2 = conn.execute("select id from scenes where id = ?", (plat_sid,)).fetchone()
                    if row2:
                        scene_id = row2[0]
            except Exception:
                pass
        if not scene_id and official_url:
            try:
                row = conn.execute("select id from scenes where url = ?", (str(official_url).strip(),)).fetchone()
                if row:
                    scene_id = row[0]
            except Exception:
                pass

        if not scene_id or scene_id in seen:
            return
        previews = existing_previews(conn, scene_id, max_previews)
        if not previews:
            previews = [path for path in candidate.get("preview_images") or []
                        if path and (ROOT / path).exists()][:max_previews]
        if not previews:
            return
        studio = candidate.get("studio") or candidate.get("source_site") or candidate.get("platform_id")
        if not studio and ":" in scene_id:
            studio = scene_id.split(":", 1)[0]
        seen.add(scene_id)
        cast_kind = default_cast_kind or f"research_{candidate.get('tier') or 'lead'}"
        reason = default_reason or (",".join(candidate.get("tier_reasons") or []) or None)
        rows.append({
            "scene_id": scene_id,
            "title": candidate.get("title") or candidate.get("movie_title"),
            "url": official_url,
            "studio": studio,
            "previews": previews,
            "cast_kind": cast_kind,
            "reason": reason,
        })

    for candidate in candidates[:max_candidates]:
        add_candidate(candidate)

    # 深度打通：解析图搜产出的 official-page-leads.json
    if len(rows) < max_candidates:
        official_doc = read_json(root / "research/items" / task_id / "official-page-leads.json", {}) or {}
        official_cands: list[dict] = []
        if isinstance(official_doc.get("ranked_official"), list):
            official_cands.extend(official_doc["ranked_official"])
        if isinstance(official_doc.get("best"), dict):
            official_cands.append(official_doc["best"])
        for lead in (official_doc.get("leads") or []):
            if isinstance(lead.get("best"), dict):
                official_cands.append(lead["best"])
            if isinstance(lead.get("official_candidates"), list):
                official_cands.extend(lead["official_candidates"])
        for oc in official_cands:
            if len(rows) >= max_candidates:
                break
            st = oc.get("platform_id") or oc.get("studio") or "official"
            add_candidate(oc, default_cast_kind="research_official_page", default_reason=f"official_page_lead:{st}")

    if len(rows) < max_candidates:
        # Weak leads were written by earlier research but never consumed. They
        # are review-only fallbacks; the blocklist/BTS/feedback filters run on
        # the assembled rows before scoring.
        for candidate in (read_json(
                root / "research/items" / task_id / "candidates.json", {}) or {}
                ).get("weak_leads") or []:
            if len(rows) >= max_candidates:
                break
            add_candidate(candidate)
    return rows



def rows_from_catalog_actors(conn: sqlite3.Connection, actor_hints: list[str],
                             primary_studio: str | None = None, limit: int = 25) -> list[dict]:
    hints = (actor_hints or [])[:15]
    if not hints:
        return []
    candidate_scenes = []
    seen_ids = set()

    # 1. 如果有 primary_studio，优先 FTS 精准召回 studio + actor
    if primary_studio:
        rows = fts_search_scenes(conn, performers=hints, studio_id=primary_studio, limit=limit, auto_fetch_previews=False)
        for r in rows:
            if r["scene_id"] not in seen_ids:
                seen_ids.add(r["scene_id"])
                candidate_scenes.append({
                    **r,
                    "cast_kind": "research_watermark_performer",
                    "reason": f"performer_specific:{','.join(hints[:3])},studio_watermark:{primary_studio}"
                })

    # 2. 如果结果未满，再召回不限 studio 的场景 (FTS 极速多演员全文检索)
    if len(candidate_scenes) < limit:
        rows = fts_search_scenes(conn, performers=hints, limit=limit - len(candidate_scenes), auto_fetch_previews=False)
        for r in rows:
            if r["scene_id"] not in seen_ids:
                seen_ids.add(r["scene_id"])
                candidate_scenes.append({
                    **r,
                    "cast_kind": "catalog_fts_performer",
                    "reason": f"fts_performer:{','.join(hints[:3])}"
                })
    return candidate_scenes

def rows_from_performer_hints(conn: sqlite3.Connection, task_id: str, root: Path,
                              max_candidates: int, max_previews: int) -> list[dict]:
    hints = load_performer_hints(root, task_id)
    if not hints:
        return []
    rows = fts_search_scenes(conn, performers=hints, limit=max_candidates, auto_fetch_previews=False)
    return [{
        "scene_id": r["scene_id"],
        "title": r["title"],
        "url": r["url"],
        "studio": r["studio"],
        "previews": r["previews"][:max_previews],
        "cast_kind": "performer_hint_fts",
        "reason": "performer:" + "|".join(hints[:5]),
    } for r in rows]


_FACE_INDEX_LOOKUP = None


def _get_face_index_lookup():
    """加载全库 8 厂牌人脸索引（自动过滤纯男性人脸，防止 Mike Adriano 跨场景串扰）。"""
    global _FACE_INDEX_LOOKUP
    if _FACE_INDEX_LOOKUP is None:
        index_dir = ROOT / "data" / "face-index"
        vecs, sids, studios = [], [], []
        if index_dir.exists():
            for p in sorted(index_dir.glob("*.npz")):
                try:
                    data = np.load(p, allow_pickle=True)
                    v = data["vectors"].astype(np.float32)
                    if not len(v):
                        continue
                    s_arr = [str(x) for x in data["scene_ids"]]
                    if "genders" in data.files:
                        g_arr = data["genders"]
                        mask = np.asarray(g_arr) != 1  # 过滤明确男优人脸
                        v = v[mask]
                        s_arr = [s for s, keep in zip(s_arr, mask) if keep]
                    if not len(v):
                        continue
                    norms = np.linalg.norm(v, axis=1, keepdims=True)
                    v = np.divide(v, np.maximum(norms, 1e-8))
                    vecs.append(v)
                    sids.extend(s_arr)
                    studios.extend([p.stem] * len(s_arr))
                except Exception:
                    continue
        if vecs:
            _FACE_INDEX_LOOKUP = (np.concatenate(vecs, axis=0), sids, studios)
        else:
            _FACE_INDEX_LOOKUP = False
    return _FACE_INDEX_LOOKUP if _FACE_INDEX_LOOKUP is not False else (None, [], [])


def rows_from_face_index(
    frames: list[str],
    conn: sqlite3.Connection,
    max_candidates: int = 30,
    max_previews: int = 9,
    detected_studios: list[str] | None = None,
    min_cosine: float = 0.38,
) -> list[dict]:
    """全库人脸识别直通召回通道（绕过文字错误与同布景干扰）。"""
    matrix, sids, _ = _get_face_index_lookup()
    if matrix is None or not frames:
        return []
    q_vecs = []
    for f in frames:
        for vec in extract_face_embs(f, prefer_female=True):
            q_vecs.append(vec.astype(np.float32))
    if not q_vecs:
        return []
    Q = np.stack(q_vecs)
    sims = Q @ matrix.T
    best_per_idx = sims.max(axis=0)
    top_k = min(len(best_per_idx), max_candidates * 12)
    top_indices = np.argpartition(best_per_idx, -top_k)[-top_k:]
    top_indices = top_indices[np.argsort(-best_per_idx[top_indices])]

    detected_set = {s.lower() for s in (detected_studios or [])}
    recalled: dict[str, float] = {}
    for idx in top_indices:
        score = float(best_per_idx[idx])
        if score < min_cosine:
            break
        sid = sids[idx]
        if sid not in recalled or score > recalled[sid]:
            recalled[sid] = score

    if not recalled:
        return []

    rows: list[dict] = []
    sorted_hits = sorted(recalled.items(), key=lambda kv: kv[1], reverse=True)[:max_candidates]
    for sid, score in sorted_hits:
        meta = catalog_scene(conn, sid)
        studio = (meta.get("studio") or "").lower()
        previews = existing_previews(conn, sid, max_previews)
        if not previews:
            continue
        rows.append({
            "scene_id": sid,
            "title": meta.get("title") or sid,
            "url": meta.get("url") or "",
            "studio": studio,
            "previews": previews,
            "cast_kind": "face_index_recall",
            "face_index_sim": round(score, 4),
            "reason": f"face_index_cosine:{score:.4f}",
        })
    if detected_set:
        rows.sort(
            key=lambda r: (
                1 if (r.get("studio") or "").lower() in detected_set else 0,
                float(r.get("face_index_sim") or 0.0),
            ),
            reverse=True,
        )
    return rows


def rows_from_visual_index(frames: list[str], conn: sqlite3.Connection,
                           max_candidates: int = 50, max_previews: int = 9,
                           detected_studios: list[str] | None = None) -> list[dict]:
    """全库视觉向量召回：V4 优先使用 Qwen3-VL-Embedding-2B，索引未就绪时自动回退 SigLIP。"""
    use_v4 = False
    search_fn = None
    reason_prefix = "siglip_cosine"
    q_embs: list[tuple[str, np.ndarray]] = []

    try:
        from lib.qwen_vl_retrieval import (
            DEFAULT_V4_INDEX_BIN,
            extract_qwen_embeddings_batch,
            is_qwen_embed_available,
            search_v4_visual_index,
            unload_embedder,
        )
        if DEFAULT_V4_INDEX_BIN.exists() and is_qwen_embed_available():
            try:
                from lib.v14_feature_cache import get_cached_embedding, put_cached_embedding
            except Exception:
                get_cached_embedding = None  # type: ignore
                put_cached_embedding = None  # type: ignore
            valid_keys: list[str] = []
            from lib.qwen_vl_retrieval import get_qwen_embed_cache_version
            qwen_ver = get_qwen_embed_cache_version()
            for f in frames:
                fp = ROOT / f if not Path(f).is_absolute() else Path(f)
                if fp.exists():
                    ap = _v4_cache_key(fp)
                    valid_keys.append(ap)
                    if ap not in _V4_EMB_CACHE and get_cached_embedding is not None:
                        cv = get_cached_embedding(fp, kind="qwen3_vl_emb", version=qwen_ver)
                        if cv is not None:
                            bounded_dict_put(_V4_EMB_CACHE, ap, cv, max_entries=_V4_EMB_CACHE_MAX)
            missing_abs = [ap for ap in valid_keys if ap not in _V4_EMB_CACHE]
            if missing_abs:
                print(
                    f"[warn] _V4_EMB_CACHE 未命中 {len(missing_abs)} 帧（cache={len(_V4_EMB_CACHE)}/{_V4_EMB_CACHE_MAX}），触发循环内补算",
                    flush=True,
                )
                vecs = extract_qwen_embeddings_batch(missing_abs)
                for ap, v in zip(missing_abs, vecs):
                    bounded_dict_put(_V4_EMB_CACHE, ap, v, max_entries=_V4_EMB_CACHE_MAX)
                    if v is not None and put_cached_embedding is not None:
                        put_cached_embedding(ap, v, kind="qwen3_vl_emb", version=qwen_ver)
                unload_embedder()
            for ap in valid_keys:
                vec = _V4_EMB_CACHE.get(ap)
                if vec is not None:
                    q_embs.append((ap, vec))
            search_fn = lambda qv, **kw: search_v4_visual_index(qv, top_k=kw.get("top_k", 30))
            use_v4 = True
            reason_prefix = "qwen3_vl_cosine"
    except Exception:
        use_v4 = False

    if not use_v4:
        try:
            from build_siglip_index import search_siglip_index
            search_fn = lambda fp, **kw: search_siglip_index(fp, top_k=kw.get("top_k", 30))
        except Exception:
            return []

    probe_items: list[Any] = (
        [vec for _, vec in q_embs]
        if use_v4
        else [
            (ROOT / f if not Path(f).is_absolute() else Path(f))
            for f in frames
            if (ROOT / f if not Path(f).is_absolute() else Path(f)).exists()
        ]
    )
    recalled_scenes: dict[str, dict[str, Any]] = {}
    scene_frame_scores: dict[str, list[float]] = {}
    detected_set = {s.lower() for s in (detected_studios or [])}

    # 每帧独立分配 Top 12 保底配额 + VSC22 Score Normalization 去偏 + 多帧集合聚合，杜绝单帧偶发撞景垄断
    for probe in probe_items:
        try:
            hits = search_fn(probe, top_k=30)
            if not hits:
                continue
            tail_scores = [float(h.get("score") or 0.0) for h in hits[max(1, len(hits) // 2) :]]
            bg_bias = (sum(tail_scores) / len(tail_scores)) if tail_scores else 0.0
            for rank_i, h in enumerate(hits):
                st = (h.get("studio_id") or "").lower()
                in_studio = bool(detected_set and st in detected_set)
                if not in_studio and rank_i >= 12:
                    continue
                sid = h["scene_id"]
                raw_s = float(h.get("score") or 0.0)
                # VSC22 中心性去偏融合分
                eff_s = 0.65 * raw_s + 0.35 * max(0.0, raw_s - 0.30 * bg_bias + 0.30)
                scene_frame_scores.setdefault(sid, []).append(eff_s)
                if sid not in recalled_scenes or eff_s > float(recalled_scenes[sid].get("_eff_score", -1.0)):
                    h_copy = dict(h)
                    h_copy["_eff_score"] = eff_s
                    recalled_scenes[sid] = h_copy
        except Exception:
            continue

    if not recalled_scenes:
        return []

    # 结合单帧峰值与多帧一致支撑（近似对称 Chamfer/MaxSim 集合评分），抑制单帧偶发撞影棚
    for sid, h_obj in recalled_scenes.items():
        s_list = scene_frame_scores.get(sid) or [float(h_obj.get("_eff_score") or 0.0)]
        max_s = max(s_list)
        mean_s = sum(s_list) / len(s_list)
        coverage_bonus = min(0.04, 0.01 * max(0, len(s_list) - 1))
        h_obj["_agg_score"] = 0.72 * max_s + 0.28 * mean_s + coverage_bonus

    # 优先将属于目标厂牌的候选排在前面，其余按去偏聚合得分排序
    sorted_hits = sorted(
        recalled_scenes.values(),
        key=lambda x: (
            1 if detected_set and (x.get("studio_id") or "").lower() in detected_set else 0,
            float(x.get("_agg_score") or x.get("score") or 0.0),
        ),
        reverse=True,
    )[:max_candidates]

    rows = []
    for h in sorted_hits:
        sid = h["scene_id"]
        previews = existing_previews(conn, sid, max_previews)
        if not previews and h.get("preview_path"):
            previews = [h["preview_path"]]
        if not previews:
            continue
        rows.append({
            "scene_id": sid,
            "title": h.get("title") or sid,
            "url": h.get("url") or "",
            "studio": h.get("studio_id") or "",
            "previews": previews,
            "cast_kind": "visual_index_recall",
            "matched_preview": h.get("preview_path"),
            "reason": f"{reason_prefix}:{h['score']:.4f}",
        })
    return rows


def fixed_score(features: dict) -> float:
    return (2.0 * (features.get("max_outfit") or 0)
            + 0.5 * (features.get("max_outfit_hsv") or 0)
            + 0.05 * (features.get("outfit_hsv_previews_60") or 0))


_PREVIEW_WIDTH_CACHE: dict[str, int] = {}


def _preview_image_width(rel_path: str) -> int:
    key = str(rel_path or "")
    if key in _PREVIEW_WIDTH_CACHE:
        return _PREVIEW_WIDTH_CACHE[key]
    p = ROOT / key if not Path(key).is_absolute() else Path(key)
    width = 0
    if p.exists():
        try:
            from PIL import Image
            with Image.open(p) as im:
                width = int(im.size[0])
        except Exception:
            width = 0
    if len(_PREVIEW_WIDTH_CACHE) > 20000:
        _PREVIEW_WIDTH_CACHE.clear()
    _PREVIEW_WIDTH_CACHE[key] = width
    return width


def _max_preview_width(previews: list[str] | None) -> int:
    best_w = 0
    for p in previews or []:
        w = _preview_image_width(p)
        if w > best_w:
            best_w = w
    return best_w


def is_genuine_match(candidate: dict, row: dict | None = None) -> bool:
    if candidate and candidate.get("user_ground_truth"):
        return True
    if row and (row.get("vlm") or {}).get("source") == "vlm_judge":
        return True
    if not candidate:
        return False
    if str(candidate.get("confidence") or "") == "high":
        return True
    dino = float(candidate.get("dino_similarity") or 0.0)
    inl = int(candidate.get("ransac_inliers") or 0)
    # LoFTR 深度几何硬核验真：Inliers >= 25 刚性同源，直接免除引力子降级
    return dino >= 0.70 or inl >= 15 or inl >= 25


def suppress_attractors(results: dict, max_best: int = 3,
                        max_top3: int = 8) -> tuple[int, int]:
    """Demote scenes that win across many unrelated tasks.

    A generic, colourful poster/storyboard can score highly on outfit colour in
    many tasks. Cross-task repetition is strong evidence of an attractor, but
    genuine high-confidence multi-modal matches (DINO >= 0.70 or inliers >= 15)
    or VLM-verified decisions are strictly exempted.
    """
    rows = [row for row in results.values() if row.get("candidates")]
    best_counts = Counter(row["best"]["scene_id"] for row in rows
                          if row.get("best") and not is_genuine_match(row["best"], row))
    top_counts = Counter(candidate["scene_id"] for row in rows
                         for candidate in (row.get("candidates") or [])
                         if not is_genuine_match(candidate, row))
    attractors = {scene for scene, count in best_counts.items() if count > max_best}
    attractors |= {scene for scene, count in top_counts.items() if count > max_top3}
    changed = 0
    for row in rows:
        if (row.get("vlm") or {}).get("source") == "vlm_judge":
            continue
        candidates = row.get("candidates") or []
        for candidate in candidates:
            if candidate.get("scene_id") in attractors and not is_genuine_match(candidate, row):
                candidate["attractor"] = True
        candidates.sort(key=lambda candidate: (bool(candidate.get("attractor")),
                                               -float(candidate.get("score") or 0)))
        if row.get("best") and row["best"].get("scene_id") in attractors and not is_genuine_match(row["best"], row):
            replacement = next((candidate for candidate in candidates
                                if not candidate.get("attractor")), None)
            if replacement:
                row["best"] = replacement
                replacement["review_match"] = True
                reason = "cross_task_attractor"
            else:
                row["best"]["low_confidence"] = True
                row["best"]["attractor"] = True
                reason = "cross_task_attractor_lead"
            row["attractor_demoted"] = True
            row["stage"] = "needs_review"
            row["stage_text"] = "待复核"
            row["decision"] = "needs_review"
            row["auto"] = {"auto_scene_match": False, "reason": reason}
            changed += 1
    return changed, len(attractors)


def attach_visual_identity(rows: list[dict], frames: list[str]) -> list[dict]:
    """Attach SIFT/global geometry plus direct face/DINO signals to rows."""
    frame_paths = [ROOT / frame for frame in frames if (ROOT / frame).exists()]
    if not frame_paths:
        return rows
    for row in rows[:3]:
        preview_paths = [ROOT / preview for preview in (row.get("previews") or [])
                         if (ROOT / preview).exists()]
        if not preview_paths:
            continue
        try:
            visual = compare_visual(frame_paths, preview_paths)
        except Exception:  # noqa: BLE001 - geometry failure is not a task error
            visual = {"signals": {}, "score": 0, "auto_confirm_eligible": False}
        row["visual"] = visual
        try:
            row["identity"] = identity_signals(frame_paths, preview_paths)
        except Exception:  # noqa: BLE001 - identity failure is not a task error
            row["identity"] = {}
        row["confidence"] = confidence_tier(row)
    return rows


def confidence_tier(row: dict) -> str:
    """Combine direct face, DINO and geometry/outfit signals.

    Calibrated on the 26 user-labelled candidates: a face cosine >= 0.40 plus
    DINO >= 0.55 appears only on correct candidates; face < 0.20 appears only
    on wrong ones. Everything else stays a review lead, not a confident match.
    """
    dino_sim = row.get("dino_similarity")
    inliers = row.get("ransac_inliers")
    face_sim = row.get("face_similarity")
    if dino_sim is not None or inliers is not None or face_sim is not None:
        d_val = float(dino_sim or 0.0)
        i_val = int(inliers or 0)
        f_val = float(face_sim) if face_sim is not None else None
        if f_val is not None and f_val < 0.25:
            return "low"
        if (f_val is not None and f_val >= 0.50 and d_val >= 0.55) or d_val >= 0.70 or i_val >= 15:
            return "high"
        if (f_val is not None and f_val >= 0.40) or d_val >= 0.60 or i_val >= 8:
            return "medium"
        return "low"

    identity = row.get("identity") or {}
    face = identity.get("face_best")
    dino = identity.get("dino_best")
    visual = row.get("visual") or {}
    signals = visual.get("signals") or {}
    sift = float(signals.get("sift_inliers") or 0)
    outfit = float(row.get("outfit_best") or 0.0)
    geometry_ok = bool(visual.get("auto_confirm_eligible"))
    context_ok = geometry_ok or outfit >= 0.65
    if face is not None and float(face) < 0.20:
        return "low"
    # Auto needs a strong face match, a matching global scene, and at least one
    # independent confirmation (SIFT geometry or outfit). Weaker combinations
    # stay reviewable: a colourful set alone produced false high matches.
    if (face is not None and float(face) >= 0.55
            and dino is not None and float(dino) >= 0.60
            and ((geometry_ok and sift >= 25) or outfit >= 0.65)):
        return "high"
    # Strong geometry plus outfit can carry a slightly weaker face match.
    if (face is not None and float(face) >= 0.45
            and dino is not None and float(dino) >= 0.60
            and geometry_ok and sift >= 40 and outfit >= 0.65):
        return "high"
    if face is not None and float(face) >= 0.40 and dino is not None and float(dino) >= 0.55:
        return "medium"
    if face is not None and float(face) >= 0.40 and context_ok:
        return "medium"
    if dino is not None and float(dino) >= 0.55 and context_ok:
        return "medium"
    return "low"


def promote_high_confidence(results: dict, *, engine: str = "v13") -> int:
    """Promote review rows whose direct multi-modal confidence is high.

    Only clean single-scene rows with high multi-modal confidence are promoted;
    tasks with user feedback or a compilation are left for review. Auto
    acceptance still never writes the cloud or an approval.
    """
    if str(engine or "").strip().lower() == "v14":
        return 0
    changed = 0
    for row in results.values():
        if (row.get("vlm") or {}).get("source") == "vlm_judge":
            continue
        best = row.get("best") or {}
        if row.get("compilation") or row.get("feedback_excluded") or row.get("blocker") == "user_noted_amateur" or row.get("amateur_or_non_studio"):
            continue
        if row.get("stage") != "needs_review":
            continue
        if row.get("user_locked"):
            continue
        is_high = str(best.get("confidence") or "") == "high"
        loftr_pass = int(best.get("ransac_inliers") or 0) >= 25
        if not (is_high or loftr_pass):
            continue
        best["auto_scene_match"] = True
        best["review_match"] = False
        best["confidence"] = "high"
        row["stage"] = "auto_accept"
        row["stage_text"] = STAGE_TEXT["auto_accept"]
        row["decision"] = "auto_accept"
        reason = "loftr_geometric_inliers_promoted" if loftr_pass else "high_confidence_promoted"
        row["auto"] = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                       "title": best.get("title"), "score": best.get("score"),
                       "confidence": "high", "ransac_inliers": best.get("ransac_inliers"),
                       "reason": reason}
        changed += 1
    return changed


def reclassify_confidence(results: dict) -> int:
    """Recompute confidence from saved identity/visual signals.

    Lets a threshold change take effect without re-extracting frames. Auto
    rows that no longer meet the high bar are demoted to review.
    """
    changed = 0
    for row in results.values():
        if (row.get("vlm") or {}).get("source") == "vlm_judge":
            continue
        best = row.get("best")
        if not best or best.get("user_ground_truth"):
            continue
        for candidate in row.get("candidates") or []:
            if candidate.get("identity") is not None or candidate.get("visual") is not None or candidate.get("dino_similarity") is not None:
                candidate["confidence"] = confidence_tier(candidate)
        best["confidence"] = confidence_tier(best)
        if best["confidence"] == "low":
            best["low_confidence"] = True
        else:
            best.pop("low_confidence", None)
        if row.get("stage") == "auto_accept" and best["confidence"] != "high":
            row["stage"] = "needs_review"
            row["stage_text"] = STAGE_TEXT["needs_review"]
            row["decision"] = "needs_review"
            row["reason"] = f"auto_blocked_{best['confidence']}_confidence"
            row["auto"] = {"auto_scene_match": False, "confidence": best["confidence"],
                           "reason": row["reason"]}
            changed += 1
    return changed


_SIGLIP_INDEX_LOOKUP = None
_SIGLIP_EMB_CACHE: dict[str, np.ndarray | None] = {}
_V4_INDEX_LOOKUP = None
_V4_EMB_CACHE: dict[str, np.ndarray | None] = {}
_V4_EMB_CACHE_MAX = 5000


def _v4_cache_key(path: str | Path) -> str:
    """将帧路径统一归一化为绝对路径正斜杠 key，彻底消除相对/绝对路径双写。"""
    p = Path(path)
    fp = p if p.is_absolute() else (ROOT / p)
    try:
        return str(fp.resolve()).replace("\\", "/")
    except Exception:
        return str(fp).replace("\\", "/")


def _get_visual_prefilter_lookup():
    """V4 优先加载 Qwen3-VL-Embedding-2B 全库索引，未就绪时自动回退 SigLIP。"""
    global _V4_INDEX_LOOKUP, _SIGLIP_INDEX_LOOKUP
    if _V4_INDEX_LOOKUP is None:
        try:
            from lib.qwen_vl_retrieval import DEFAULT_V4_INDEX_BIN, load_v4_visual_index
            if DEFAULT_V4_INDEX_BIN.exists():
                m, items = load_v4_visual_index()
                if m is not None and items is not None:
                    pmap = {
                        str(it.get("path", "")).replace("\\", "/"): idx
                        for idx, it in enumerate(items)
                        if it.get("path")
                    }
                    _V4_INDEX_LOOKUP = ("v4_qwen", m, pmap)
                else:
                    _V4_INDEX_LOOKUP = False
            else:
                _V4_INDEX_LOOKUP = False
        except Exception:
            _V4_INDEX_LOOKUP = False
    if _V4_INDEX_LOOKUP is not False:
        return _V4_INDEX_LOOKUP

    if _SIGLIP_INDEX_LOOKUP is None:
        try:
            from build_siglip_index import load_visual_index
            matrix, items = load_visual_index()
            if matrix is not None and items is not None:
                path_map = {
                    str(it.get("path", "")).replace("\\", "/"): idx
                    for idx, it in enumerate(items)
                    if it.get("path")
                }
                _SIGLIP_INDEX_LOOKUP = ("siglip", matrix, path_map)
            else:
                _SIGLIP_INDEX_LOOKUP = False
        except Exception:
            _SIGLIP_INDEX_LOOKUP = False
    return _SIGLIP_INDEX_LOOKUP if _SIGLIP_INDEX_LOOKUP is not False else ("none", None, {})


def precompute_v4_frame_embeddings(frame_paths: list[str], batch_size: int = 8) -> int:
    """批量预提取全部目标帧的 Qwen3-VL 向量并立刻释放 4GB 显存，杜绝 Phase A 显存争抢。"""
    global _V4_EMB_CACHE_MAX
    try:
        from lib.qwen_vl_retrieval import (
            DEFAULT_V4_INDEX_BIN,
            extract_qwen_embeddings_batch,
            is_qwen_embed_available,
            unload_embedder,
        )
    except Exception:
        return 0
    if not (DEFAULT_V4_INDEX_BIN.exists() and is_qwen_embed_available()):
        return 0

    try:
        from lib.v14_feature_cache import get_cached_embedding, put_cached_embedding
    except Exception:
        get_cached_embedding = None  # type: ignore
        put_cached_embedding = None  # type: ignore

    to_extract: list[str] = []
    seen_abs: set[str] = set()
    _V4_EMB_CACHE_MAX = max(_V4_EMB_CACHE_MAX, 5000, len(_V4_EMB_CACHE) + len(frame_paths) + 500)
    for f in frame_paths:
        fp = ROOT / f if not Path(f).is_absolute() else Path(f)
        if not fp.exists():
            continue
        abs_norm = _v4_cache_key(fp)
        if abs_norm in _V4_EMB_CACHE or abs_norm in seen_abs:
            continue
        if get_cached_embedding is not None:
            from lib.qwen_vl_retrieval import get_qwen_embed_cache_version
            cached_v = get_cached_embedding(fp, kind="qwen3_vl_emb", version=get_qwen_embed_cache_version())
            if cached_v is not None:
                bounded_dict_put(_V4_EMB_CACHE, abs_norm, cached_v, max_entries=_V4_EMB_CACHE_MAX)
                seen_abs.add(abs_norm)
                continue
        seen_abs.add(abs_norm)
        to_extract.append(abs_norm)

    if not to_extract:
        return 0

    # 动态扩容上限，确保全量预提取帧 100% 留存不淘汰，彻底杜绝逐任务重载 4GB 模型
    _V4_EMB_CACHE_MAX = max(_V4_EMB_CACHE_MAX, 5000, len(_V4_EMB_CACHE) + len(to_extract) + 500)
    from lib.qwen_vl_retrieval import get_qwen_embed_cache_version
    qwen_ver = get_qwen_embed_cache_version()
    extracted = 0
    for i in range(0, len(to_extract), batch_size):
        chunk = to_extract[i : i + batch_size]
        vecs = extract_qwen_embeddings_batch(chunk)
        for ap, v in zip(chunk, vecs):
            bounded_dict_put(_V4_EMB_CACHE, ap, v, max_entries=_V4_EMB_CACHE_MAX)
            if v is not None:
                if put_cached_embedding is not None:
                    put_cached_embedding(ap, v, kind="qwen3_vl_emb", version=qwen_ver)
                extracted += 1
    unload_embedder()
    return extracted


def _get_prefilter_emb(kind: str, img_path: str | Path, matrix=None, path_map: dict[str, int] | None = None, *, allow_gpu_extract: bool = True) -> np.ndarray | None:
    norm = str(img_path).replace("\\", "/")
    if path_map and matrix is not None:
        if norm in path_map:
            return matrix[path_map[norm]]
        try:
            rel = str(Path(img_path).resolve().relative_to(ROOT)).replace("\\", "/")
            if rel in path_map:
                return matrix[path_map[rel]]
        except Exception:
            pass
    cache = _V4_EMB_CACHE if kind == "v4_qwen" else _SIGLIP_EMB_CACHE
    cache_key = _v4_cache_key(img_path) if kind == "v4_qwen" else norm
    if cache_key in cache:
        return cache[cache_key]
    if kind != "v4_qwen":
        try:
            abs_norm = str(Path(img_path).resolve()).replace("\\", "/")
            if abs_norm in cache:
                return cache[abs_norm]
        except Exception:
            pass
    if not allow_gpu_extract:
        return None
    vec = None
    try:
        if kind == "v4_qwen":
            from lib.qwen_vl_retrieval import extract_qwen_embedding, is_qwen_embed_available
            if is_qwen_embed_available():
                vec = extract_qwen_embedding(img_path)
        else:
            from build_siglip_index import extract_siglip_embedding
            vec = extract_siglip_embedding(img_path)
    except Exception:
        vec = None
    max_cap = _V4_EMB_CACHE_MAX if kind == "v4_qwen" else 1200
    return bounded_dict_put(cache, cache_key, vec, max_entries=max_cap)


def clear_phase_a_caches() -> None:
    """Phase A 粗排结束时清空大体积视觉缓存，释放内存给 Reranker 与 VLM。"""
    global _DINO_SESSION, _SIGLIP_INDEX_LOOKUP, _V4_INDEX_LOOKUP, _FACE_APP
    _DINO_SESSION = None
    _SIGLIP_INDEX_LOOKUP = None
    _V4_INDEX_LOOKUP = None
    _FACE_APP = None
    _EMB_CACHE.clear()
    _KP_CACHE.clear()
    _FACE_CACHE.clear()
    _SIGLIP_EMB_CACHE.clear()
    _V4_EMB_CACHE.clear()
    for mod_name, attrs in (
        ("lib.scene_decoupler", ("_MASK_CACHE", "_LOFTR_PAIR_CACHE")),
        ("lib.visual_compare", ("_GLOBAL_CACHE", "_SIFT_CACHE")),
        ("lib.visual_features", ("GLOBAL_CACHE", "SIFT_CACHE", "DINO_CACHE", "OUTFIT_CACHE")),
        ("lib.visual_match_features", ("QUALITY_CACHE", "OUTFIT_CACHE")),
        ("lib.hair_features", ("_HAIR_CACHE",)),
    ):
        try:
            mod = sys.modules.get(mod_name)
            if mod is not None:
                for attr in attrs:
                    d = getattr(mod, attr, None)
                    if isinstance(d, dict):
                        d.clear()
        except Exception:
            pass
    try:
        from lib.scene_decoupler import unload_segmenters
        unload_segmenters()
    except Exception:
        pass
    try:
        from lib.visual_identity import unload_face_app
        unload_face_app()
    except Exception:
        pass
    trim_process_working_set()


def _select_diverse_fp_pairs(
    frames: list[str],
    previews: list[str],
    pair_scores: list[tuple[float, str, str]] | None,
    limit: int,
) -> list[tuple[str, str]]:
    """Select diverse high-similarity (frame, preview) pairs across all frames."""
    if not frames or not previews or limit <= 0:
        return []
    ranked = sorted(pair_scores or (), key=lambda x: x[0], reverse=True)
    chosen: list[tuple[str, str]] = []
    chosen_set: set[tuple[str, str]] = set()
    used_frames: set[str] = set()
    used_previews: set[str] = set()
    for _, f, p in ranked:
        if f in used_frames or p in used_previews:
            continue
        pair = (f, p)
        chosen.append(pair)
        chosen_set.add(pair)
        used_frames.add(f)
        used_previews.add(p)
        if len(chosen) >= limit:
            return chosen
    for _, f, p in ranked:
        pair = (f, p)
        if pair in chosen_set:
            continue
        chosen.append(pair)
        chosen_set.add(pair)
        if len(chosen) >= limit:
            return chosen
    # Fallback: stride across the full video timeline when embeddings are unavailable.
    f_step = max(1, len(frames) // min(4, len(frames)))
    strided_frames = frames[::f_step][:4]
    for p in previews[:4]:
        for f in strided_frames:
            pair = (f, p)
            if pair not in chosen_set:
                chosen.append(pair)
                chosen_set.add(pair)
                if len(chosen) >= limit:
                    return chosen
    return chosen


def score_rows(frames: list[str], rows: list[dict],
               preferred: list[dict] | None = None,
               detected_studios: list[str] | None = None,
               *,
               soft_veto: bool = False,
               precision_max: bool = False,
               engine: str = "v13") -> list[dict]:
    # 启用 VLM 时，先做全量轻量化粗排（V4 Qwen3-VL / SigLIP + face_index + 研究线索），再按最优帧对精排
    pref_kind, sig_matrix, sig_map = _get_visual_prefilter_lookup() if (soft_veto and len(rows) > 15) else ("none", None, {})
    use_siglip_prefilter = False
    sig_frame_items: list[tuple[str, np.ndarray]] = []
    if sig_matrix is not None and frames:
        if pref_kind == "v4_qwen":
            try:
                from lib.qwen_vl_retrieval import extract_qwen_embeddings_batch, is_qwen_embed_available, unload_embedder
                if is_qwen_embed_available():
                    valid_f = [f for f in frames if _get_prefilter_emb("v4_qwen", f, sig_matrix, sig_map, allow_gpu_extract=False) is None]
                    if valid_f:
                        batch_v = extract_qwen_embeddings_batch(valid_f)
                        for f, v in zip(valid_f, batch_v):
                            bounded_dict_put(_V4_EMB_CACHE, str(f).replace("\\", "/"), v, max_entries=1200)
                        unload_embedder()
            except Exception:
                pass
        sig_frame_items = [
            (f, v)
            for f in frames
            if (v := _get_prefilter_emb(pref_kind, f, sig_matrix, sig_map, allow_gpu_extract=(pref_kind != "v4_qwen"))) is not None
        ]
        if sig_frame_items:
            use_siglip_prefilter = True

    target_emb_items: list[tuple[str, np.ndarray]] = []
    if not use_siglip_prefilter:
        target_emb_items = [(f, e) for f in frames if (e := extract_dinov2_emb(f)) is not None]

    # 提取目标帧人脸特征（precision_max 使用跨帧同人聚类代表脸，抑制男优与瞬时侧脸噪声）
    target_faces = []
    if precision_max:
        try:
            from lib.visual_identity import cluster_target_face_proxies
            target_faces = cluster_target_face_proxies(frames, prefer_female=True)
        except Exception:
            target_faces = []
    if not target_faces:
        for f in frames:
            target_faces.extend(extract_face_embs(f, prefer_female=True))

    # 阶段 1：全量初排（V4 Qwen3-VL / SigLIP memmap + face_index 先验 + 研究线索）
    coarse_items = []
    pair_scores_by_row: dict[int, list[tuple[float, str, str]]] = {}
    sig_frame_paths = [f for f, _ in sig_frame_items]
    sig_F = np.stack([v for _, v in sig_frame_items]) if use_siglip_prefilter else None
    for row in rows:
        previews = row.get("previews") or []
        if not previews:
            continue
        max_sig = 0.0
        max_dino = 0.0
        row_pairs: list[tuple[float, str, str]] = []
        if use_siglip_prefilter and sig_F is not None:
            for p in previews:
                ep = _get_prefilter_emb(pref_kind, p, sig_matrix, sig_map, allow_gpu_extract=False)
                if ep is not None:
                    sims = sig_F @ ep
                    for f_idx, sim_val in enumerate(sims):
                        sv = float(sim_val)
                        row_pairs.append((sv, sig_frame_paths[f_idx], p))
                        if sv > max_sig:
                            max_sig = sv
        else:
            for p in previews:
                ep = extract_dinov2_emb(p)
                if ep is None:
                    continue
                for f_path, ef in target_emb_items:
                    sim = float(np.dot(ef, ep))
                    row_pairs.append((sim, f_path, p))
                    if sim > max_dino:
                        max_dino = sim
        if row_pairs:
            pair_scores_by_row[id(row)] = row_pairs
        studio = (row.get("studio") or "").lower()
        watermark_aligned = True
        if detected_studios and studio and studio not in detected_studios:
            watermark_aligned = False
        mike_prio = get_mike_scene_priority(studio, row.get('series'), row.get('title'), row.get('reason'))
        reason_str = str(row.get("reason") or "")
        is_research_clue = bool(reason_str and not reason_str.startswith(("siglip_cosine:", "qwen3_vl_cosine:", "catalog_actor:")))
        face_idx_sim = float(row.get("face_index_sim") or 0.0)
        face_idx_bonus = max(0.0, (face_idx_sim - 0.35) * 14.0) if face_idx_sim > 0 else 0.0
        is_priority_clue = (
            is_research_clue
            or bool(row.get("user_ground_truth"))
            or bool(row.get("gt_hint"))
            or (row.get("cast_kind") == "face_index_recall" and face_idx_sim >= 0.50)
            or row.get("cast_kind") in {
                "research_watermark_performer", "catalog_fts_performer", "text_pool"
            }
        )
        if use_siglip_prefilter:
            coarse_score = (
                max_sig * 10.0 + face_idx_bonus + (0.6 if is_priority_clue else 0.0)
            ) * mike_prio * (0.45 if (detected_studios and not watermark_aligned) else 1.0)
        else:
            coarse_score = (
                max_dino * 8.0 + face_idx_bonus
            ) * mike_prio * (0.45 if (detected_studios and not watermark_aligned) else 1.0)
        coarse_items.append((coarse_score, max_sig, max_dino, studio, watermark_aligned, mike_prio, is_priority_clue, row))

    coarse_items.sort(key=lambda item: item[0], reverse=True)
    if precision_max:
        refine_limit = min(len(coarse_items), 24)
    else:
        refine_limit = 36 if (soft_veto and len(coarse_items) > 40) else len(coarse_items)
    if use_siglip_prefilter and any(
        idx < refine_limit or item[6] for idx, item in enumerate(coarse_items)
    ):
        target_emb_items = [(f, e) for f in frames if (e := extract_dinov2_emb(f)) is not None]

    scored = []
    extra_clue_refined = 0
    refined_rank = 0
    try:
        from lib.scene_decoupler import decoupled_geometry_match, decoupled_outfit_similarity
    except Exception:
        decoupled_geometry_match = None
        decoupled_outfit_similarity = None

    for idx, (_coarse_score, max_sig, max_dino, studio, watermark_aligned, mike_prio, is_priority_clue, row) in enumerate(coarse_items):
        previews = row.get("previews") or []
        allow_extra_clue = is_priority_clue and extra_clue_refined < 8 and idx >= refine_limit
        do_refine = (not soft_veto) or idx < refine_limit or allow_extra_clue
        if allow_extra_clue:
            extra_clue_refined += 1

        if use_siglip_prefilter:
            if do_refine and target_emb_items:
                dino_pairs: list[tuple[float, str, str]] = []
                for p in previews:
                    ep = extract_dinov2_emb(p)
                    if ep is None:
                        continue
                    for f_path, ef in target_emb_items:
                        sim = float(np.dot(ef, ep))
                        dino_pairs.append((sim, f_path, p))
                        if sim > max_dino:
                            max_dino = sim
                if dino_pairs and not pair_scores_by_row.get(id(row)):
                    pair_scores_by_row[id(row)] = dino_pairs
            else:
                max_dino = round(max_sig * 0.85, 4)

        max_inliers = 0
        max_fg_inliers = 0
        max_bg_inliers = 0
        best_fg_ratio = 0.0
        studio_set_trap_risk = False
        cand_faces = []
        max_face_sim = None
        best_geom_pair = None
        if do_refine:
            # 全量预览图提取人脸，消除 previews[:3] 截断导致的正脸漏检（如 TW-0211）
            for p in previews:
                cand_faces.extend(extract_face_embs(p, prefer_female=True))
            if target_faces and cand_faces:
                sims = [float(np.dot(tf, cf)) for tf in target_faces for cf in cand_faces]
                if sims:
                    max_face_sim = max(sims)

            # 跨演员明确否决且粗排分不高时跳过耗时 LoFTR 精排，大幅提速 Phase A
            skip_deep_on_face_mismatch = (
                max_face_sim is not None and max_face_sim < 0.25 and max(max_dino, max_sig) < 0.62
            )
            if (
                not skip_deep_on_face_mismatch
                and max(max_dino, max_sig * 0.85, float(row.get("face_index_sim") or 0.0)) > 0.40
            ):
                if precision_max:
                    high_priority_geom = (
                        refined_rank < 8
                        or is_priority_clue
                        or (max_face_sim is not None and max_face_sim >= 0.50)
                    )
                    allow_deep = True
                    loftr_max_side = 960 if high_priority_geom else 640
                    geom_pair_limit = 5 if high_priority_geom else 3
                else:
                    allow_deep = (not soft_veto) or (refined_rank < 8)
                    loftr_max_side = 640
                    geom_pair_limit = 9 if allow_deep else 12
                geom_pairs = _select_diverse_fp_pairs(
                    frames, previews, pair_scores_by_row.get(id(row)), geom_pair_limit
                )
                v14_bg_idf = 1.0
                if engine == "v14":
                    try:
                        from lib.v14_retrieval_engine import load_studio_bg_idf, verify_pair_aliked_lightglue, verify_pair_roma
                        idf_entry = load_studio_bg_idf().get(str(row.get("scene_id") or ""))
                        if isinstance(idf_entry, dict):
                            v14_bg_idf = float(idf_entry.get("idf_weight", 1.0))
                    except Exception:
                        verify_pair_aliked_lightglue = None  # type: ignore
                        verify_pair_roma = None  # type: ignore
                else:
                    verify_pair_aliked_lightglue = None  # type: ignore
                    verify_pair_roma = None  # type: ignore

                for f, p in geom_pairs:
                    dec = None
                    if engine == "v14" and allow_deep and verify_pair_aliked_lightglue is not None:
                        try:
                            dec = verify_pair_aliked_lightglue(f, p, bg_idf_weight=v14_bg_idf, max_side=loftr_max_side)
                        except Exception:
                            dec = None
                    if dec is None:
                        dec = (
                            decoupled_geometry_match(f, p, max_side=loftr_max_side)
                            if (allow_deep and decoupled_geometry_match is not None)
                            else None
                        )
                    if dec and dec.get("total_inliers", 0) > 0:
                        inl = int(dec["total_inliers"])
                        fg_i = int(dec.get("fg_inliers") or 0)
                        bg_i = int(dec.get("bg_inliers") or 0)
                        fg_r = float(dec.get("fg_ratio") or 0.0)
                    else:
                        # V14 已有 ALIKED+LightGlue+MAGSAC 与 TinyRoMa，不再回退高内存 CPU SIFT
                        if engine == "v14":
                            inl = 0
                        else:
                            # decoupled_geometry_match 已运行过 LoFTR，若未命中仅做轻量 SIFT 兜底，避免双倍重算 LoFTR
                            inl = compute_ransac_inliers(
                                f,
                                p,
                                allow_deep=(allow_deep and decoupled_geometry_match is None),
                                max_side=loftr_max_side,
                            )
                        fg_i = 0
                        bg_i = 0
                        fg_r = 0.0
                    # 优先按前景人物内点选最优几何匹配对，避免纯粹房间壁画把人物几何挤掉
                    if (fg_i > max_fg_inliers) or (fg_i == max_fg_inliers and inl > max_inliers):
                        max_inliers = inl
                        max_fg_inliers = fg_i
                        max_bg_inliers = bg_i
                        best_fg_ratio = fg_r
                        studio_set_trap_risk = bool(dec.get("studio_set_trap_risk")) if dec else False
                        best_geom_pair = (f, p)
                    if max_fg_inliers >= 18 or max_inliers >= 35:
                        break
                # V14 Top-8 候选追加 TinyRoMa 跨大视角稠密流场验证
                if engine == "v14" and refined_rank < 8 and verify_pair_roma is not None and best_geom_pair is not None:
                    try:
                        roma_res = verify_pair_roma(best_geom_pair[0], best_geom_pair[1])
                        row["roma_score"] = roma_res.get("roma_score")
                        row["roma_fg_cert"] = roma_res.get("roma_fg_cert")
                        row["studio_bg_idf"] = round(v14_bg_idf, 4)
                    except Exception:
                        pass
            refined_rank += 1
            if refined_rank % 2 == 0:
                time.sleep(0.08)

        # 有效几何内点加权：前景人物内点权重显著高于纯粹房间背景内点
        eff_inliers = max_fg_inliers * 1.4 + min(max_bg_inliers, 15) * 0.25 if (max_fg_inliers + max_bg_inliers) > 0 else float(max_inliers)
        base_score = (max_dino * 8.0 + min(eff_inliers, 60) * 0.16) * mike_prio
        if use_siglip_prefilter:
            base_score += max_sig * (2.5 if pref_kind == "v4_qwen" else 1.5)
        if not watermark_aligned and detected_studios:
            base_score *= 0.3

        # 服饰色彩相似度：按全视频最优配对运行 HSV 与 SegFormer 纯衣着解耦
        max_outfit = 0.0
        max_garment_sim: float | None = None
        if do_refine:
            try:
                from lib.visual_match_features import pair_outfit_hsv
                run_garment_seg = (decoupled_outfit_similarity is not None) and (
                    (not soft_veto)
                    or refined_rank <= 12
                    or is_priority_clue
                    or (max_face_sim is not None and max_face_sim >= 0.40)
                )
                outfit_pairs = _select_diverse_fp_pairs(
                    frames, previews, pair_scores_by_row.get(id(row)), 4 if run_garment_seg else 6
                )
                for f, p in outfit_pairs:
                    fp = ROOT / f if not Path(f).is_absolute() else Path(f)
                    pp = ROOT / p if not Path(p).is_absolute() else Path(p)
                    osim = pair_outfit_hsv(fp, pp)
                    if osim > max_outfit:
                        max_outfit = osim
                    if run_garment_seg:
                        gsim = decoupled_outfit_similarity(fp, pp)
                        if gsim is not None and (max_garment_sim is None or gsim > max_garment_sim):
                            max_garment_sim = gsim
            except Exception:
                max_outfit = 1.0  # 异常时不误杀

        # 严重服饰冲突判定：若 SegFormer 纯服饰明确冲突 (<0.32)，但在强人脸+高几何或单图场景下不误杀
        strong_face_geom_override = (
            max_face_sim is not None and max_face_sim >= 0.50 and max_inliers >= 25
        ) or (len(previews) <= 1 and max_inliers >= 50 and (max_face_sim or 0.0) >= 0.45)
        garment_conflict = (
            max_garment_sim is not None
            and max_garment_sim < 0.32
            and max_fg_inliers < 15
            and not strong_face_geom_override
        )
        outfit_conflict = do_refine and ((max_outfit < 0.90 and max_inliers < 25) or garment_conflict)
        if outfit_conflict:
            base_score *= (0.65 if soft_veto else 0.2)

        # 人脸身份一致性核验与跨演员一票否决（max_face_sim 已在精排前计算）
        face_veto = False
        if max_face_sim is not None:
            if max_face_sim < 0.25:
                face_veto = True
                base_score *= (0.40 if soft_veto else 0.05)
            elif engine == "v14":
                # V14 平滑连续人脸加成，消除 0.40 悬崖跳变导致的排序倒挂（如 TW-0155）
                base_score *= (1.0 + max(0.0, max_face_sim - 0.25) * 1.2)
            elif max_face_sim >= 0.40:
                base_score *= (1.0 + max_face_sim * 2.0)

        # 同布景陷阱风控降级：只有高背景内点且缺人脸正脸/前景内点时不能标为 high
        only_studio_set = (
            max_bg_inliers >= 12
            and max_fg_inliers <= 3
            and (max_face_sim is None or max_face_sim < 0.35)
        )
        if only_studio_set:
            studio_set_trap_risk = True

        max_prev_w = _max_preview_width(previews)
        preview_low_res = bool(0 < max_prev_w < 240)
        if preview_low_res and max_fg_inliers < 15 and (max_face_sim is None or max_face_sim < 0.72):
            # 全为 <=100x56 雪碧图碎片时，禁止压过具备高分辨率剧照的候选或自动晋升
            base_score *= 0.35

        if row.get("user_ground_truth"):
            confidence = "high"
            base_score = max(base_score, 10.0)
        elif not do_refine:
            # 彻底封死未精排尾行凭默认值绕过惩罚反超精排候选的漏洞
            base_score *= 0.30
            confidence = "low"
        elif preview_low_res and max_fg_inliers < 15 and (max_face_sim is None or max_face_sim < 0.72):
            confidence = "low"
        elif face_veto or outfit_conflict:
            confidence = "low"
        elif only_studio_set:
            confidence = "medium"
        elif max_fg_inliers >= 20 or (max_inliers >= 25 and not studio_set_trap_risk) or (max_face_sim is not None and max_face_sim >= 0.50 and max_dino >= 0.55):
            confidence = "high"
        elif max_dino >= 0.70 or (max_inliers >= 15 and not studio_set_trap_risk):
            confidence = "high"
        elif max_dino >= 0.60 or max_inliers >= 8 or (max_face_sim is not None and max_face_sim >= 0.40):
            confidence = "medium"
        else:
            confidence = "low"

        scored.append({
            **row,
            "score": round(base_score, 4),
            "dino_similarity": round(max_dino, 4),
            "ransac_inliers": max_inliers,
            "fg_inliers": max_fg_inliers if do_refine else None,
            "bg_inliers": max_bg_inliers if do_refine else None,
            "fg_ratio": round(best_fg_ratio, 4) if do_refine else None,
            "studio_set_trap_risk": studio_set_trap_risk if do_refine else False,
            "garment_outfit_sim": round(max_garment_sim, 4) if max_garment_sim is not None else None,
            "v4_embed_sim": round(max_sig, 4) if (use_siglip_prefilter and pref_kind == "v4_qwen") else None,
            "outfit_hsv_best": round(max_outfit, 4) if do_refine else None,
            "watermark_aligned": watermark_aligned,
            "face_similarity": round(max_face_sim, 4) if max_face_sim is not None else None,
            "max_preview_width": max_prev_w or None,
            "preview_low_res": preview_low_res,
            "confidence": confidence,
            "unrefined": (not do_refine),
            **({"best_geom_pair": list(best_geom_pair)} if best_geom_pair else {}),
        })

    scored.sort(key=lambda r: (bool(r.get("user_ground_truth")), not r.get("unrefined", False), r["score"]), reverse=True)
    return scored


def review_entry(task: dict, frames: list[str], rows: list[dict],
                 *, threshold: float, source: str, max_keep: int = 3,
                 engine: str = "v13") -> dict:
    top_rows = rows[:max_keep]
    best = top_rows[0] if top_rows else None
    for row in top_rows:
        row["auto_scene_match"] = False
        row["review_match"] = row is best
    # A colourful scene can win on outfit colour alone. Only direct face+DINO
    # agreement may auto-accept; medium stays reviewable; low is shown as a
    # low-confidence lead instead of a confident answer.
    confidence = str(best.get("confidence") or "") if best is not None else ""
    best_face = best.get("face_similarity") if best is not None else None
    best_fg = best.get("fg_inliers") if best is not None else None
    best_bg = best.get("bg_inliers") if best is not None else None
    has_fg_bg_split = (best_fg is not None or best_bg is not None) and (int(best_fg or 0) + int(best_bg or 0) > 0)
    # 修复 TW-0177 类无脸/低脸验证 loftr_auto 误判：禁止在人脸冲突、同布景陷阱或纯背景无前景佐证时强行放行
    loftr_face_ok = (best_face is None) or (float(best_face) >= 0.38)
    loftr_fg_ok = (not has_fg_bg_split) or (int(best_fg or 0) >= 10)
    loftr_pass = (
        int((best or {}).get("ransac_inliers") or 0) >= 25
        and loftr_face_ok
        and loftr_fg_ok
        and not bool((best or {}).get("studio_set_trap_risk"))
    )
    if best is not None and best.get("user_ground_truth"):
        best["auto_scene_match"] = True
        best["review_match"] = False
        stage = "auto_accept"
        reason = "user_note_ground_truth"
        auto = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                "title": best.get("title"), "score": best.get("score"),
                "confidence": "high", "reason": reason}
    elif best is not None and (confidence == "high" or loftr_pass) and best["score"] >= threshold:
        best["auto_scene_match"] = True
        best["review_match"] = False
        stage = "auto_accept"
        reason = "loftr_geometric_inliers_auto" if loftr_pass else f"{source}_high_confidence_auto"
        auto = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                "title": best.get("title"), "score": best.get("score"),
                "confidence": "high", "ransac_inliers": best.get("ransac_inliers"),
                "reason": reason}
    elif best is not None and confidence == "low":
        for row in top_rows:
            row["low_confidence"] = True
        stage = "needs_review"
        reason = f"{source}_low_confidence_lead"
        auto = {"auto_scene_match": False, "confidence": "low", "reason": reason}
    elif best is not None and best["score"] >= threshold:
        stage = "needs_review"
        reason = f"{source}_outfit_threshold"
        auto = {"auto_scene_match": False, "confidence": confidence or None, "reason": reason}
    elif best is not None:
        stage = "abstain"
        reason = f"{source}_low_outfit_score"
        auto = {"auto_scene_match": False, "confidence": confidence or None, "reason": reason}
    else:
        stage = "blocked_no_candidates"
        reason = f"{source}_no_previews"
        auto = {"auto_scene_match": False, "reason": reason}
    entry = {
        "task_id": task.get("task_id"),
        "task_name": (task.get("metadata") or {}).get("name"),
        "task_status": task.get("status"),
        "sha1": task.get("sha1"),
        "actor_hints": load_performer_hints(ROOT, str(task.get("task_id"))),
        "frames": frames,
        "frame_count": len(frames),
        "candidates": top_rows,
        "best": best,
        "auto": auto,
        "strong_local": False,
        "compilation": False,
        "stage": stage,
        "stage_text": STAGE_TEXT[stage],
        "progress": STAGE_PROGRESS[stage],
        "decision": stage,
        "reason": reason,
        "cloud_writes": 0,
    }
    if engine == "v14" and top_rows:
        from lib.v14_calibrated_scorer import apply_v14_scoring_and_guardrails
        entry = apply_v14_scoring_and_guardrails(entry)
        entry["stage_text"] = STAGE_TEXT.get(entry["stage"], entry.get("stage_text", ""))
        entry["progress"] = STAGE_PROGRESS.get(entry["stage"], entry.get("progress", 0))
    return entry


def apply_vlm_judgment(entry: dict, vlm_res: dict, *, has_isolate: bool = False) -> dict:
    """将 VLM 结构化 7 维取证结果与安全护栏合入任务裁决。"""
    if not vlm_res or vlm_res.get("source") in {"vlm_disabled", "vlm_skipped_empty", "vlm_skipped_no_frames", "vlm_skipped_no_previews", "vlm_error"}:
        if vlm_res and vlm_res.get("source") == "vlm_error":
            entry["vlm_error"] = vlm_res.get("error")
        return entry

    candidates = list(entry.get("candidates") or [])
    assessment_map = {
        a.get("scene_id"): a for a in (vlm_res.get("assessments") or []) if a.get("scene_id")
    }
    matched_sid = vlm_res.get("matched_scene_id")
    vlm_matched_sid = matched_sid
    for cand in candidates:
        cand["auto_scene_match"] = False
        cand["review_match"] = False
        cand.pop("low_confidence", None)
        assess = assessment_map.get(cand.get("scene_id"))
        if assess:
            # 保留候选级 VLM 自己的 verdict：UNCERTAIN（证据不足/门禁降级）
            # 不应在展示层被统一改写成 REJECTED，否则会和顶部冲突说明矛盾。
            assess_verdict = str(
                assess.get("verdict")
                or (cand.get("vlm") or {}).get("verdict")
                or ""
            ).upper() or "UNCERTAIN"
            cand["vlm"] = {
                **assess,
                "verdict": (vlm_res.get("verdict")
                            if cand.get("scene_id") == matched_sid else assess_verdict),
                "confidence": (vlm_res.get("confidence")
                               if cand.get("scene_id") == matched_sid
                               else assess.get("confidence")),
            }

    gt_cand = next((c for c in candidates if c.get("user_ground_truth")), None)
    if gt_cand:
        matched_sid = gt_cand.get("scene_id")
        candidates.sort(key=lambda c: (1 if c.get("scene_id") == matched_sid else 0, float(c.get("score") or 0.0)), reverse=True)
    elif matched_sid:
        candidates.sort(key=lambda c: (1 if c.get("scene_id") == matched_sid else 0, float(c.get("score") or 0.0)), reverse=True)

    best = candidates[0] if candidates else None
    entry["candidates"] = candidates
    entry["best"] = best

    summary_vlm = {k: v for k, v in vlm_res.items() if k != "assessments"}
    entry["vlm"] = summary_vlm

    verdict = vlm_res.get("verdict")
    conf = float(vlm_res.get("confidence") or 0.0)
    auto_eligible = bool(vlm_res.get("auto_eligible"))
    guardrail = vlm_res.get("guardrail_triggered")
    vlm_match_cand = next((c for c in candidates if c.get("scene_id") == vlm_matched_sid), None)
    vlm_match_previews = len((vlm_match_cand or {}).get("previews") or [])
    vlm_match_width = int((vlm_match_cand or {}).get("max_preview_width") or _max_preview_width((vlm_match_cand or {}).get("previews")))
    vlm_match_fg = int((vlm_match_cand or {}).get("fg_inliers") or 0)
    vlm_low_res_only = bool(vlm_matched_sid) and (0 < vlm_match_width < 240) and vlm_match_fg < 15
    if vlm_low_res_only and vlm_match_cand is not None:
        vlm_match_cand["preview_low_res"] = True
        vlm_match_cand["max_preview_width"] = vlm_match_width
    vlm_preview_insufficient = (bool(vlm_matched_sid) and vlm_match_previews < 2) or vlm_low_res_only
    vlm_match_title = (vlm_match_cand or {}).get("title") or vlm_res.get("matched_title")
    best_score_val = float((best or {}).get("score") or 0.0)
    best_face_val = float((best or {}).get("face_similarity") or 0.0)
    best_fg_val = int((best or {}).get("fg_inliers") or 0)
    low_cv_score = bool(best is not None and best_score_val < 2.0 and best_fg_val < 10 and best_face_val < 0.45)
    local_wm_mismatch = bool(
        best is not None
        and best.get("watermark_aligned") is False
        and best_fg_val < 25
        and best_face_val < 0.65
    )

    if best is not None and best.get("user_ground_truth"):
        best_vlm = best.get("vlm") or {}
        conflicts: list[str] = []
        if vlm_matched_sid and vlm_matched_sid != best.get("scene_id"):
            conflicts.append("vlm_matched_other_candidate")
        if best_vlm.get("verdict") == "REJECTED":
            conflicts.append("candidate_vlm_rejected")
        if vlm_preview_insufficient:
            conflicts.append("vlm_preview_insufficient")
        if conflicts:
            # 备注真值优先，但不自动收口：保留用户的候选，转入人工二次确认。
            best["auto_scene_match"] = False
            best["review_match"] = True
            best["confidence"] = "high"
            entry["stage"] = "needs_review"
            entry["stage_text"] = "备注真值与 VLM 冲突，待人工确认"
            entry["decision"] = "needs_review"
            entry["reason"] = "user_gt_conflicts_with_vlm"
            entry["conflict"] = {
                "type": "user_ground_truth_vs_vlm",
                "user_ground_truth": {
                    "scene_id": best.get("scene_id"),
                    "title": best.get("title"),
                },
                "vlm_matched": {
                    "scene_id": vlm_matched_sid,
                    "title": vlm_match_title,
                    "verdict": verdict,
                    "confidence": conf,
                    "previews": vlm_match_previews,
                },
                "candidate_vlm": {
                    "scene_id": best.get("scene_id"),
                    "title": best.get("title"),
                    "verdict": best_vlm.get("verdict"),
                    "fatal_contradictions": best_vlm.get("fatal_contradictions") or [],
                },
                "signals": conflicts,
                "resolution": "needs_human_confirmation",
            }
            entry["auto"] = {
                "auto_scene_match": False,
                "scene_id": best.get("scene_id"),
                "title": best.get("title"),
                "score": best.get("score"),
                "confidence": "high",
                "reason": "user_gt_conflicts_with_vlm",
            }
            return entry
        best["auto_scene_match"] = True
        best["confidence"] = "high"
        entry["stage"] = "auto_accept"
        entry["stage_text"] = "用户备注真值自动匹配"
        entry["decision"] = "auto_accept"
        entry["reason"] = "user_note_ground_truth_confirmed"
        entry["auto"] = {
            "auto_scene_match": True,
            "scene_id": best.get("scene_id"),
            "title": best.get("title"),
            "score": best.get("score"),
            "confidence": "high",
            "reason": "user_note_ground_truth_confirmed",
        }
        return entry

    if (best is not None and verdict == "EXACT_MATCH" and auto_eligible
            and not has_isolate and not vlm_preview_insufficient
            and not low_cv_score and not local_wm_mismatch):
        best["auto_scene_match"] = True
        best["confidence"] = "high"
        entry["stage"] = "auto_accept"
        entry["stage_text"] = STAGE_TEXT["auto_accept"]
        entry["decision"] = "auto_accept"
        entry["reason"] = "vlm_exact_match_auto"
        entry["auto"] = {
            "auto_scene_match": True,
            "scene_id": best.get("scene_id"),
            "title": best.get("title"),
            "score": best.get("score"),
            "confidence": "high",
            "vlm_confidence": conf,
            "reason": "vlm_exact_match_auto",
        }
    elif best is not None and verdict == "EXACT_MATCH" and auto_eligible and (low_cv_score or local_wm_mismatch):
        best["review_match"] = True
        best["confidence"] = "medium"
        entry["stage"] = "needs_review"
        entry["stage_text"] = "水印厂牌与候选不一致，待复核" if local_wm_mismatch else "CV总分过低，待人工复核"
        entry["decision"] = "needs_review"
        entry["reason"] = "watermark_studio_mismatch" if local_wm_mismatch else "vlm_exact_match_low_cv_score"
        entry["auto"] = {
            "auto_scene_match": False,
            "confidence": "medium",
            "vlm_confidence": conf,
            "reason": entry["reason"],
        }
    elif best is not None and verdict == "EXACT_MATCH" and auto_eligible and vlm_preview_insufficient:
        if best.get("scene_id") == vlm_matched_sid:
            best["preview_limited"] = True
        best["review_match"] = True
        best["confidence"] = "medium"
        entry["stage"] = "needs_review"
        entry["stage_text"] = "VLM命中但预览图不足，待复核"
        entry["decision"] = "needs_review"
        entry["reason"] = "vlm_exact_match_insufficient_previews"
        entry["auto"] = {
            "auto_scene_match": False,
            "confidence": "medium",
            "vlm_confidence": conf,
            "preview_count": vlm_match_previews,
            "reason": entry["reason"],
        }
    elif best is not None and verdict == "EXACT_MATCH" and auto_eligible and has_isolate:
        best["review_match"] = True
        best["confidence"] = "high"
        entry["stage"] = "needs_review"
        entry["stage_text"] = "外厂水印+VLM命中待复核"
        entry["decision"] = "needs_review"
        entry["reason"] = "vlm_exact_match_isolated_watermark"
        entry["auto"] = {
            "auto_scene_match": False,
            "confidence": "high",
            "vlm_confidence": conf,
            "reason": entry["reason"],
        }
    elif verdict == "NONE_MATCH":
        if best is not None:
            best["review_match"] = True
            best["low_confidence"] = True
            best["confidence"] = "low"
        entry["stage"] = "needs_review"
        entry["stage_text"] = "VLM判定候选均不匹配"
        entry["decision"] = "needs_review"
        entry["reason"] = "vlm_none_match_catalog_gap"
        entry["auto"] = {
            "auto_scene_match": False,
            "confidence": "low",
            "vlm_confidence": conf,
            "reason": entry["reason"],
        }
    else:
        if best is not None:
            best["review_match"] = True
            best["confidence"] = "medium"
        entry["stage"] = "needs_review"
        entry["stage_text"] = "VLM存疑待人工复核"
        entry["decision"] = "needs_review"
        entry["reason"] = f"vlm_guardrail:{guardrail}" if guardrail else "vlm_uncertain_review"
        entry["auto"] = {
            "auto_scene_match": False,
            "confidence": "medium",
            "vlm_confidence": conf,
            "reason": entry["reason"],
        }
    return entry


def blocked_entry(task: dict, frames: list[str], stage: str, reason: str) -> dict:
    return {
        "task_id": task.get("task_id"),
        "task_name": (task.get("metadata") or {}).get("name"),
        "task_status": task.get("status"),
        "sha1": task.get("sha1"),
        "actor_hints": load_performer_hints(ROOT, str(task.get("task_id"))),
        "frames": frames,
        "frame_count": len(frames),
        "candidates": [],
        "best": None,
        "auto": {"auto_scene_match": False, "reason": reason},
        "strong_local": False,
        "compilation": False,
        "stage": stage,
        "stage_text": STAGE_TEXT[stage],
        "progress": STAGE_PROGRESS[stage],
        "decision": stage,
        "reason": reason,
        "cloud_writes": 0,
    }


def queued_entry(task: dict) -> dict:
    return {
        "task_id": task.get("task_id"),
        "task_name": (task.get("metadata") or {}).get("name"),
        "task_status": task.get("status"),
        "sha1": task.get("sha1"),
        "actor_hints": load_performer_hints(ROOT, str(task.get("task_id"))),
        "frames": [],
        "frame_count": 0,
        "candidates": [],
        "best": None,
        "auto": None,
        "strong_local": False,
        "compilation": False,
        "stage": "queued",
        "stage_text": STAGE_TEXT["queued"],
        "progress": 0,
        "decision": None,
        "reason": None,
        "cloud_writes": 0,
    }


def summarize(tasks: list[dict], *, run_id: str, status: str,
              started_at: str, source: dict) -> dict:
    counts = {"total": len(tasks), "queued": 0, "running": 0, "done": 0,
              "auto_accept": 0, "needs_review": 0, "abstain": 0,
              "blocked_no_frames": 0, "blocked_no_candidates": 0, "error": 0}
    for task in tasks:
        stage = task.get("stage") or "queued"
        if stage in counts:
            counts[stage] += 1
    counts["done"] = sum(
        counts[stage] for stage in TERMINAL_STAGES | RETRY_STAGES if stage in counts)
    counts["running"] = counts["total"] - counts["done"] - counts["queued"]
    progress = round(100 * counts["done"] / counts["total"]) if counts["total"] else 0
    return {
        "schema_version": 1,
        "run_id": run_id,
        "status": status,
        "started_at_utc": started_at,
        "updated_at_utc": utc_now(),
        "source": source,
        "counts": counts,
        "progress": progress,
        "tasks": [{
            "task_id": task.get("task_id"),
            "stage": task.get("stage"),
            "stage_text": task.get("stage_text"),
            "progress": task.get("progress"),
            "decision": task.get("decision"),
            "reason": task.get("reason"),
            "frames": task.get("frame_count"),
            "candidates": len(task.get("candidates") or []),
            "best_scene_id": (task.get("best") or {}).get("scene_id"),
            "best_title": (task.get("best") or {}).get("title"),
            "updated_at_utc": task.get("updated_at_utc"),
        } for task in tasks],
        "cloud_writes": 0,
    }


def _build_locked_compilation_segments(task_id: str, gt_segments, prior_segments,
                                       conn: sqlite3.Connection,
                                       max_previews: int = 6) -> list[dict]:
    """将黄金基准合集分段规范化为工作台兼容的 list[dict]，保留已抽帧与预览图。"""
    if isinstance(prior_segments, list) and isinstance(gt_segments, dict) and len(prior_segments) >= len(gt_segments):
        return prior_segments
    if isinstance(gt_segments, list):
        return gt_segments
    if not isinstance(gt_segments, dict):
        return prior_segments if isinstance(prior_segments, list) else []

    auto_doc = read_json(ROOT / "research/items" / task_id / "segments-auto.json", {}) or {}
    auto_segs = auto_doc.get("segments") if isinstance(auto_doc.get("segments"), list) else []
    prior_list = prior_segments if isinstance(prior_segments, list) else []
    existing_by_start: list[dict] = prior_list or auto_segs

    def _match_existing(start_val: float) -> dict | None:
        best_seg = None
        best_dist = 999.0
        for seg in existing_by_start:
            if not isinstance(seg, dict):
                continue
            try:
                dist = abs(float(seg.get("start_seconds", -999)) - start_val)
            except (TypeError, ValueError):
                continue
            if dist < 1.5 and dist < best_dist:
                best_seg = seg
                best_dist = dist
        return best_seg

    normalized: list[dict] = []
    sorted_items = sorted(gt_segments.items(), key=lambda kv: float(kv[0]))
    for idx, (key_str, info) in enumerate(sorted_items, 1):
        start_val = float(key_str)
        row = info if isinstance(info, dict) else {}
        ref = _match_existing(start_val) or {}
        sid = row.get("scene_id")
        meta = catalog_scene(conn, sid) if sid else {}
        previews = existing_previews(conn, sid, max_previews) if sid else []
        if not previews and isinstance(ref.get("match"), dict):
            previews = ref["match"].get("previews") or []
        cand = {
            "scene_id": sid,
            "title": row.get("title") or meta.get("title") or sid,
            "studio": row.get("studio") or meta.get("studio") or "",
            "url": row.get("url") or meta.get("url") or "",
            "previews": previews,
            "auto_scene_match": True,
            "confidence": "high",
            "score": 1.0,
            "reason": "user_confirmed_correct",
        } if sid else None
        frames_list = list(ref.get("frames") or [])
        if not frames_list and isinstance(row.get("frames"), list):
            frames_list = list(row["frames"])
        normalized.append({
            "segment_id": f"{task_id}-seg-{idx}",
            "start_seconds": start_val,
            "end_seconds": float(ref.get("end_seconds", start_val)),
            "frames": frames_list,
            "performers": list(ref.get("performers") or []),
            "studios": [cand["studio"]] if (cand and cand.get("studio")) else list(ref.get("studios") or []),
            "candidates": [cand] if cand else list(ref.get("candidates") or []),
            "match": cand,
            "status": "auto_accept" if cand else "needs_review",
            "reason": "user_confirmed_correct",
            "user_locked": True,
        })
    return normalized


def audit_and_enrich_provenance(
    results_by_id: dict[str, dict],
    task_map: dict[str, dict],
    target_ids: list[str],
    *,
    precision_max: bool = True,
    labels_dir: Path | None = None,
) -> dict[str, int]:
    """统一执行预览分辨率标注、三维来源归属诊断及低清/水印冲突硬门禁拦截。"""
    from lib.provenance_classifier import classify_task_provenance

    lbl_root = labels_dir or (ROOT / "data" / "twitter-match" / "labels")
    enriched = 0
    demoted_wm = 0
    demoted_lowres = 0
    for tid in target_ids:
        ent = results_by_id.get(tid)
        if not ent or ent.get("stage") == "blocked_no_frames":
            continue
        user_confirmed = bool(ent.get("user_locked"))
        user_rejected_label = False
        if not user_confirmed and lbl_root.exists():
            lbl_data = read_json(lbl_root / f"{tid}.json", None) or {}
            if lbl_data.get("label") == "correct" and not lbl_data.get("pending_label"):
                user_confirmed = True
                ent["user_locked"] = True
            elif lbl_data.get("label") in {"wrong", "partial"} and not lbl_data.get("pending_label"):
                user_rejected_label = True

        for cand in (ent.get("candidates") or []):
            w = int(cand.get("max_preview_width") or _max_preview_width(cand.get("previews")))
            if w > 0:
                cand["max_preview_width"] = w
            cand["preview_low_res"] = bool(0 < w < 240)
        best = ent.get("best")
        if isinstance(best, dict):
            bw = int(best.get("max_preview_width") or _max_preview_width(best.get("previews")))
            if bw > 0:
                best["max_preview_width"] = bw
            best["preview_low_res"] = bool(0 < bw < 240)
            best_fg = int(best.get("fg_inliers") or 0)
            best_face = float(best.get("face_similarity") or 0.0)
            best_lowres = bool(best.get("preview_low_res")) and best_fg < 15 and best_face < 0.72
        else:
            best_fg = 0
            best_lowres = False

        is_matched = bool((ent.get("auto") or {}).get("auto_scene_match") or ent.get("strong_local"))
        scan_frames = (ent.get("frames") or []) if (
            (not user_confirmed) and (precision_max or (not is_matched) or best_lowres or best_fg < 15)
        ) else []
        ent["provenance"] = classify_task_provenance(
            task_map.get(tid) or {"task_id": tid},
            ent,
            frame_paths=scan_frames,
            watermarks=ent.get("watermarks") or [],
        )
        enriched += 1
        if enriched % 25 == 0:
            print(f"[provenance] {enriched}/{len(target_ids)} done (wm_demoted={demoted_wm}, lowres_demoted={demoted_lowres})", flush=True)

        if not user_confirmed and (ent.get("stage") == "auto_accept" or ent.get("decision") == "needs_review"):
            wm_conflict = bool(ent["provenance"].get("watermark_conflict"))
            if ent.get("stage") == "auto_accept" and (wm_conflict or best_lowres):
                ent["stage"] = "needs_review"
                ent["decision"] = "needs_review"
                ent["reason"] = "watermark_conflict_override" if wm_conflict else "low_res_storyboard_only_no_auto"
                ent["stage_text"] = "画面水印与候选厂牌冲突，待复核" if wm_conflict else "候选图过低清，待人工复核"
                if isinstance(best, dict):
                    best["auto_scene_match"] = False
                    best["review_match"] = True
                    best["low_confidence"] = True
                    best["confidence"] = "low"
                if isinstance(ent.get("auto"), dict):
                    ent["auto"] = {
                        **ent["auto"],
                        "auto_scene_match": False,
                        "confidence": "low",
                        "reason": ent["reason"],
                    }
                if wm_conflict:
                    demoted_wm += 1
                else:
                    demoted_lowres += 1
            elif ent.get("stage") == "auto_accept" and (ent.get("decision") == "needs_review" or user_rejected_label):
                ent["stage"] = "needs_review"
                ent["decision"] = "needs_review"
                ent["stage_text"] = "人工复核中" if best else "无候选"
    return {"enriched": enriched, "demoted_watermark": demoted_wm, "demoted_low_res": demoted_lowres}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-id", default="twitter-match-current")
    parser.add_argument("--out-dir", default=None)
    parser.add_argument("--tasks", default="", help="optional comma-separated task ids")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--force", action="store_true", help="recompute terminal tasks")
    parser.add_argument("--fresh", action="store_true",
                        help="ignore precomputed decisions for selected tasks")
    parser.add_argument("--no-retry-errors", action="store_true")
    parser.add_argument("--decisions",
                        default=str(ROOT / "runs/visual-auto-20261026/decisions-all-auto-final.json"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--max-frames", type=int, default=6)
    parser.add_argument("--max-previews", type=int, default=9)
    parser.add_argument("--max-candidates", type=int, default=50)
    parser.add_argument("--new-candidate-limit", type=int, default=24)
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--no-vlm", action="store_true", help="disable VLM final judge")
    parser.add_argument("--no-rerank", action="store_true", help="disable V4 Qwen3-VL-Reranker stage")
    parser.add_argument("--vlm-backend", default="auto", choices=["auto", "local", "deepseek", "venice", "none"])
    parser.add_argument("--vlm-top-k", type=int, default=5)
    parser.add_argument("--vlm-workers", type=int, default=None)
    parser.add_argument("--vlm-refresh", action="store_true", help="bypass persistent VLM cache")
    parser.add_argument(
        "--precision-max",
        action="store_true",
        default=(os.environ.get("PIKPAK_PRECISION_MAX", "0") == "1"),
        help="enable Precision-Max pipeline (14 frames, 960px LoFTR, full SegFormer/Rerank, 35B-Heretic escalation)",
    )
    parser.add_argument("--fast", action="store_true", help="disable Precision-Max overrides even if PIKPAK_PRECISION_MAX=1")
    parser.add_argument(
        "--engine",
        choices=("v13", "v14"),
        default=os.environ.get("MATCH_ENGINE", "v13"),
        help="matching/scoring engine version (v13 legacy vs v14 calibrated scorer + guardrails)",
    )
    parser.add_argument("--refresh-provenance", action="store_true", help="offline provenance OCR/low-res audit refresh on existing results.json without re-running VLM/CV")
    parser.add_argument("--phase-ab-only", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--phase-c-only", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.fast:
        args.precision_max = False
    if args.refresh_provenance:
        out_dir = Path(args.out_dir) if args.out_dir else ROOT / "runs" / args.run_id
        out_dir = out_dir if out_dir.is_absolute() else ROOT / out_dir
        results_path = out_dir / "results.json"
        state_path = out_dir / "batch-state.json"
        if not results_path.exists():
            raise SystemExit(f"results not found: {results_path}")
        payload = read_json(results_path, {}) or {}
        tasks_list = payload.get("tasks") or []
        results_by_id = {row["task_id"]: row for row in tasks_list if row.get("task_id")}
        all_tasks = discover_tasks(ROOT)
        task_map = {t["task_id"]: t for t in all_tasks}
        only = {value.strip() for value in args.tasks.split(",") if value.strip()}
        target_ids = [tid for tid in results_by_id if not only or tid in only]
        stats = audit_and_enrich_provenance(results_by_id, task_map, target_ids, precision_max=True)
        payload["tasks"] = list(results_by_id.values())
        payload["provenance_refreshed_at_utc"] = utc_now()
        write_json_atomic(results_path, payload)
        if state_path.exists():
            bs = read_json(state_path, {}) or {}
            bs_tasks = []
            counts = Counter()
            for row in (bs.get("tasks") or []):
                tid = row.get("task_id")
                ent = results_by_id.get(tid)
                if ent:
                    st = ent.get("stage") or row.get("stage")
                    row["stage"] = st
                    row["stage_text"] = ent.get("stage_text") or row.get("stage_text")
                    row["decision"] = ent.get("decision") or row.get("decision")
                    row["reason"] = ent.get("reason") or row.get("reason")
                counts[row.get("stage") or "unknown"] += 1
                bs_tasks.append(row)
            bs["tasks"] = bs_tasks
            if isinstance(bs.get("counts"), dict):
                for k in ("auto_accept", "needs_review", "abstain", "blocked_no_frames", "blocked_no_candidates", "error"):
                    bs["counts"][k] = counts.get(k, 0)
            write_json_atomic(state_path, bs)
        print(json.dumps({"ok": True, "results": str(results_path), **stats, "cloud_writes": 0}, ensure_ascii=False))
        return
    if args.precision_max and args.max_frames <= 6:
        args.max_frames = 14
    runtime_prof = apply_runtime_profile_to_env(ROOT)
    eff_prof = runtime_prof.get("effective") or {}
    apply_process_limits(
        max_ram_gb=18.0 if (args.precision_max or args.engine == "v14") else 12.5,
        max_threads=int(eff_prof.get("max_threads") or 3),
        below_normal=True,
    )

    if args.engine == "v14":
        os.environ.setdefault("VLM_PROFILE", "v14")
    if args.no_vlm or args.vlm_backend == "none":
        vlm_client = None
    else:
        backend_arg = None if args.vlm_backend == "auto" else args.vlm_backend
        vlm_client = get_vlm_judge_client(provider=backend_arg)
    vlm_active = bool(vlm_client and vlm_client.enabled)
    if args.vlm_workers is None:
        vlm_workers = 1 if (vlm_active and vlm_client.config and vlm_client.config.provider == "local") else 6
    else:
        vlm_workers = max(1, int(args.vlm_workers))
    if vlm_active and vlm_client and vlm_client.config and vlm_client.config.provider == "local":
        vlm_workers = 1  # 本地 llama-server 单显卡独占顺序推理，避免并发抢显存/超时

    out_dir = Path(args.out_dir) if args.out_dir else ROOT / "runs" / args.run_id
    out_dir = out_dir if out_dir.is_absolute() else ROOT / out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    state_path = out_dir / "batch-state.json"
    results_path = out_dir / "results.json"
    started_at = utc_now()

    all_tasks = discover_tasks(ROOT)
    only = {value.strip() for value in args.tasks.split(",") if value.strip()}
    tasks = [task for task in all_tasks
             if not only or task.get("task_id") in only]
    if args.limit > 0:
        tasks = tasks[: args.limit]

    phase_pending_path = out_dir / "vlm-pending.json"
    phase_c_mode = bool(args.phase_c_only)
    use_subproc_isolation = (
        vlm_active
        and not args.phase_ab_only
        and not args.phase_c_only
        and len(tasks) > 0
        and os.environ.get("PIKPAK_SINGLE_PROCESS") != "1"
        and "pytest" not in sys.modules
    )
    if use_subproc_isolation:
        import subprocess
        print(">>> 启用阶段进程隔离：先在独立子进程执行 Phase A+B（结束后归零全部 PyTorch/CUDA Commit）...", flush=True)
        ab_cmd = [sys.executable, str(Path(__file__).resolve()), *sys.argv[1:], "--phase-ab-only"]
        ab_env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
        ab_res = subprocess.run(ab_cmd, check=False, env=ab_env)
        if ab_res.returncode == 75:
            print("[pause] Phase A+B 子进程已安全暂停并落盘，主进程优雅退出。", flush=True)
            sys.exit(75)
        if ab_res.returncode != 0:
            raise RuntimeError(f"Phase A+B 子进程失败（退出码 {ab_res.returncode}）")
        phase_c_mode = True
        trim_process_working_set(release_cuda=False)

    existing_state = read_json(state_path, {}) or {}
    existing_results = read_json(results_path, {}) or {}
    old_state_by_id = {row.get("task_id"): row for row in existing_state.get("tasks") or []}
    old_result_by_id = {row.get("task_id"): row for row in existing_results.get("tasks") or []}

    results_by_id = {task["task_id"]: queued_entry(task) for task in all_tasks}
    selected_ids = {task["task_id"] for task in tasks}
    ground_truth_early = load_ground_truth_benchmarks(ROOT)
    for task in all_tasks:
        task_id = task["task_id"]
        old_state = old_state_by_id.get(task_id) or {}
        old_result = old_result_by_id.get(task_id)
        stage = old_state.get("stage")
        retry = stage in RETRY_STAGES and not args.no_retry_errors
        is_locked = bool(task_id in ground_truth_early or (old_result and old_result.get("user_locked")))
        recompute = args.force and (task_id in selected_ids) and not is_locked
        if old_result and (phase_c_mode or (stage in TERMINAL_STAGES and not retry and not recompute) or is_locked):
            results_by_id[task_id] = old_result
            if stage:
                results_by_id[task_id]["stage"] = stage
            results_by_id[task_id]["stage_text"] = old_state.get("stage_text") or STAGE_TEXT.get(stage or "needs_review", stage or "needs_review")
            results_by_id[task_id]["progress"] = old_state.get("progress", STAGE_PROGRESS.get(stage or "needs_review", 100))

    def display_path(value: str) -> str:
        path = Path(value).resolve()
        try:
            return str(path.relative_to(ROOT)).replace("\\", "/")
        except ValueError:
            return str(path)

    source = {
        "decisions": display_path(args.decisions),
        "candidates": display_path(args.candidates),
        "catalog": display_path(args.catalog),
        "threshold": args.threshold,
        "mode": "validated_decisions_or_review_candidates",
    }

    def persist_state(*, status: str) -> None:
        ordered_results = [results_by_id[task["task_id"]] for task in all_tasks]
        payload = summarize(
            ordered_results, run_id=args.run_id, status=status,
            started_at=started_at, source=source)
        payload["pid"] = os.getpid()
        write_json_atomic(state_path, payload)

    batch_lock_path = out_dir / ".batch.lock"
    try:
        write_json_atomic(batch_lock_path, {
            "pid": os.getpid(),
            "run_id": args.run_id,
            "started_at_utc": started_at,
        })
    except Exception:
        pass

    preview_cache: dict[str, list[str]] = {}

    def persist(*, status: str) -> None:
        ordered_results = [results_by_id[task["task_id"]] for task in all_tasks]
        enrich_candidate_previews(conn, ordered_results, args.max_previews, preview_cache)
        write_json_atomic(results_path, {
            "schema_version": 1,
            "run_id": args.run_id,
            "generated_at_utc": utc_now(),
            "cloud_writes": 0,
            "tasks": ordered_results,
        })
        persist_state(status=status)

    conn = sqlite3.connect(args.catalog)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("CREATE INDEX IF NOT EXISTS previews_scene_idx ON previews(scene_id)")
    except Exception:
        pass
    any_to_process = any(
        not (results_by_id[t["task_id"]].get("stage") in TERMINAL_STAGES and not args.force)
        for t in tasks
    )
    if any_to_process or phase_c_mode or existing_state.get("status") != "complete":
        persist(status="running")

    class _GracefulPause(Exception):
        pass

    def _hot_check_runtime(stage_label: str) -> dict:
        prof = apply_runtime_profile_to_env(ROOT)
        if check_pause_flag(run_id=args.run_id, root=ROOT) or (out_dir / "pause.flag").exists():
            print(f"[pause] 检测到 pause.flag，在 {stage_label} 安全落盘退出...", flush=True)
            raise _GracefulPause(stage_label)
        return prof.get("effective") or {}
    ground_truth_all = load_ground_truth_benchmarks(ROOT)
    url_map = catalog_scene_urls(conn)
    decisions = load_decision_map(Path(args.decisions))
    pools = load_pool_map(Path(args.candidates))
    blocklist = load_performer_blocklist(ROOT)
    frame_index = build_frame_index(ROOT)

    processed = 0
    total = len(tasks)
    vlm_pending: list[tuple[str, bool]] = []
    # Phase A0: 统一单次加载 Qwen3-VL-Embedding-2B 预提取全部待处理任务的目标帧向量后立刻卸载，腾空 4GB 显存给 InsightFace+LoFTR
    if not phase_c_mode and os.environ.get("V14_SKIP_PHASE_A0") != "1":
        try:
            from lib.local_vlm_server import stop_local_vlm_server
            stop_local_vlm_server()
        except Exception:
            pass
        try:
            precompute_frames: list[str] = []
            for t in tasks:
                tid = t["task_id"]
                if results_by_id[tid].get("stage") in TERMINAL_STAGES and not args.force:
                    continue
                if tid in ground_truth_all or (old_result_by_id.get(tid) or {}).get("user_locked"):
                    continue
                precompute_frames.extend(quality_frames(frame_index.get(tid, []), maximum=args.max_frames))
            if precompute_frames:
                n_emb = precompute_v4_frame_embeddings(precompute_frames)
                if n_emb:
                    print(f">>> Phase A0: Qwen3-VL-Embedding-2B 预提取 {n_emb} 帧向量并释放显存", flush=True)
                trim_process_working_set()
        except Exception:
            pass
    try:
        if phase_c_mode:
            saved_pending = read_json(phase_pending_path, {}) or {}
            processed = int(saved_pending.get("processed") or 0)
            vlm_pending = [
                (str(pair[0]), bool(pair[1]))
                for pair in (saved_pending.get("vlm_pending") or [])
                if isinstance(pair, (list, tuple)) and len(pair) >= 2 and str(pair[0]) in results_by_id
            ]
        for index, task in ([] if phase_c_mode else enumerate(tasks, 1)):
            task_id = task["task_id"]
            previous = results_by_id[task_id]
            if previous.get("stage") in TERMINAL_STAGES and not args.force:
                continue
            processed += 1
            try:
                current = results_by_id[task_id]

                # 【黄金基准优先锁定】如果用户曾手动确认过该任务，绝对锁定，严禁推翻，且必须保留抽帧与候选上下文
                prior_full = old_result_by_id.get(task_id) or previous
                if task_id in ground_truth_all or prior_full.get("user_locked"):
                    gt_info = ground_truth_all.get(task_id, {})
                    entry = dict(prior_full)
                    if not (entry.get("frames") or []):
                        q_frames = quality_frames(frame_index.get(task_id, []), maximum=args.max_frames)
                        if q_frames:
                            entry["frames"] = q_frames
                            entry["frame_count"] = len(q_frames)
                    entry["decision"] = "user_confirmed"
                    entry["user_locked"] = True
                    entry["manual_confirmed"] = True
                    entry["stage"] = "needs_review"
                    entry["stage_text"] = "用户已人工确认(已锁定)"
                    entry["progress"] = 100
                    if gt_info.get("is_compilation"):
                        entry["compilation"] = True
                        entry["segments"] = _build_locked_compilation_segments(
                            task_id, gt_info.get("segments", {}), prior_full.get("segments"),
                            conn, max_previews=args.max_previews)
                        if not entry.get("frames") and entry.get("segments"):
                            seg_frames = [f for s in entry["segments"] for f in (s.get("frames") or [])]
                            if seg_frames:
                                entry["frames"] = seg_frames
                                entry["frame_count"] = len(seg_frames)
                    results_by_id[task_id] = entry
                    continue
                current["stage"] = "checking_frames"
                current["stage_text"] = STAGE_TEXT["checking_frames"]
                current["progress"] = STAGE_PROGRESS["checking_frames"]
                current["updated_at_utc"] = utc_now()
                persist_state(status="running")
                frames = quality_frames(frame_index.get(task_id, []), maximum=args.max_frames)
                current["frames"] = frames
                current["frame_count"] = len(frames)
                watermarks = detect_watermarks(frames)
                has_isolate = any(w.startswith("isolate:") for w in watermarks)
                precomputed_entry = None
                if (task_id in decisions
                        and not (args.fresh and task_id in selected_ids)):
                    precomputed_entry = decision_with_feedback(
                        conn, task, decisions[task_id],
                        load_task_feedback(ROOT, task_id),
                        frames, args.max_previews, blocklist)
                if not frames:
                    entry = blocked_entry(task, [], "blocked_no_frames", "no_quality_frames")
                elif len(layouts := collage_layouts(frames)) >= max(2, int(len(frames) * 0.5)):
                    entry = {
                        "task_id": task.get("task_id"),
                        "task_name": (task.get("metadata") or {}).get("name"),
                        "task_status": task.get("status"),
                        "sha1": task.get("sha1"),
                        "actor_hints": load_performer_hints(ROOT, task_id),
                        "frames": frames,
                        "frame_count": len(frames),
                        "candidates": [],
                        "best": None,
                        "auto": {"auto_scene_match": False, "reason": "collage_frames"},
                        "strong_local": False,
                        "compilation": True,
                        "compilation_reason": "collage_frames",
                        "collage_layouts": sorted(set(layouts)),
                        "stage": "needs_review",
                        "stage_text": "多宫格合集待复核",
                        "progress": 100,
                        "decision": "needs_review",
                        "reason": "collage_frames",
                        "cloud_writes": 0,
                    }
                elif precomputed_entry is not None and (not vlm_active or bool(precomputed_entry.get("vlm"))):
                    entry = precomputed_entry
                else:
                    current["stage"] = "loading_candidates"
                    current["stage_text"] = STAGE_TEXT["loading_candidates"]
                    current["progress"] = STAGE_PROGRESS["loading_candidates"]
                    persist_state(status="running")
                    rows: list[dict] = []
                    source_name = "no_candidates"
                    feedback = load_task_feedback(ROOT, task_id)
                    feedback_excluded = 0
                    quality_excluded = 0
                    pool_task = pools.get(task_id)
                    feedback = load_task_feedback(ROOT, task_id)
                    parsed_notes = feedback.get("parsed_notes") or {}
                    feedback_excluded = 0
                    quality_excluded = 0

                    # 通道 G: 用户人工备注显式真值直通定向召回
                    gt_rows: list[dict] = []
                    if parsed_notes.get("ground_truth"):
                        gt_rows = query_catalog_by_ground_truth(
                            conn, parsed_notes["ground_truth"],
                            limit=5, max_previews=args.max_previews, root=ROOT
                        )
                        strong_gt = 0
                        for gtr in gt_rows:
                            # Only an exact scene/URL match or a matched scene
                            # number may lock the candidate. Fuzzy title hits
                            # remain hints, otherwise a typo in free-form notes
                            # silently overrides every visual signal.
                            if gtr.get("gt_match") in {"exact", "exact_title", "scene_digit"}:
                                gtr["user_ground_truth"] = True
                                gtr["source"] = "user_note_ground_truth"
                                strong_gt += 1
                            else:
                                gtr["gt_hint"] = True
                                gtr["source"] = "user_note_gt_hint"
                        if gt_rows:
                            rows.extend(gt_rows)
                            source_name = ("user_note_ground_truth" if strong_gt
                                           else "user_note_gt_hint")
                    research_rows = rows_from_research(
                        ROOT, task_id, conn, url_map,
                        args.new_candidate_limit, args.max_previews)
                    if research_rows:
                        if not rows:
                            rows = research_rows
                            source_name = "research_candidates"
                        else:
                            seen = {row["scene_id"] for row in rows}
                            new_from_res = [r for r in research_rows if r["scene_id"] not in seen]
                            if new_from_res:
                                rows.extend(new_from_res)
                                source_name = f"{source_name}_plus_research"
                    # 优先利用最新多模态检测到的台标与演员 hint 直接从 catalog.sqlite 动态召回
                    primary_st = next((w for w in watermarks if not w.startswith("isolate:")), None)
                    actor_h = task.get("actor_hints") or load_performer_hints(ROOT, task_id)
                    catalog_rows = rows_from_catalog_actors(conn, actor_h, primary_st, limit=args.max_candidates)
                    if catalog_rows:
                        seen = {row["scene_id"] for row in rows}
                        rows.extend(row for row in catalog_rows if row["scene_id"] not in seen)
                        source_name = "catalog_actor_recall"

                    if source_name in {"research_candidates", "no_candidates", "catalog_actor_recall"}:
                        extra = rows_from_performer_hints(
                            conn, task_id, ROOT,
                            args.new_candidate_limit, args.max_previews)
                        if extra:
                            had_rows = bool(rows)
                            seen = {row["scene_id"] for row in rows}
                            rows.extend(row for row in extra if row["scene_id"] not in seen)
                            source_name = ("research_plus_performer" if had_rows
                                           else "performer_hints")
                    if rows:
                        before_quality = len(rows)
                        rows = [row for row in rows
                                if not row_quality_blocked(conn, row, blocklist)]
                        quality_excluded += before_quality - len(rows)
                        kept = [row for row in rows if not feedback_excludes_row(feedback, row)]
                        feedback_excluded += len(rows) - len(kept)
                        rows = kept
                    if not rows:
                        # The rejected candidate may have hidden the whole
                        # initial pool. Try a performer-hint expansion before
                        # declaring the task blocked.
                        extra = rows_from_performer_hints(
                            conn, task_id, ROOT, args.new_candidate_limit, args.max_previews)
                        before_quality = len(extra)
                        extra = [row for row in extra
                                 if not row_quality_blocked(conn, row, blocklist)]
                        quality_excluded += before_quality - len(extra)
                        kept = [row for row in extra if not feedback_excludes_row(feedback, row)]
                        feedback_excluded += len(extra) - len(kept)
                        rows = kept
                        if rows:
                            source_name = "feedback_performer_hints"
                    # 通道 A-0: 全库人脸向量直通召回（绕过文字错误与同布景干扰）
                    if frames:
                        face_rows = rows_from_face_index(
                            frames, conn, max_candidates=30, max_previews=args.max_previews,
                            detected_studios=[w for w in watermarks if not w.startswith("isolate:")],
                        )
                        if face_rows:
                            before_quality = len(face_rows)
                            face_rows = [row for row in face_rows if not row_quality_blocked(conn, row, blocklist)]
                            quality_excluded += before_quality - len(face_rows)
                            kept = [row for row in face_rows if not feedback_excludes_row(feedback, row)]
                            feedback_excluded += len(face_rows) - len(kept)
                            if kept:
                                by_sid = {row["scene_id"]: row for row in rows if row.get("scene_id")}
                                for frow in kept:
                                    sid = frow.get("scene_id")
                                    if sid in by_sid:
                                        by_sid[sid]["face_index_sim"] = frow.get("face_index_sim")
                                    elif sid:
                                        rows.append(frow)
                                        by_sid[sid] = frow
                                if not source_name or source_name == "no_candidates":
                                    source_name = "face_index_recall"

                    # 通道 A: 纯视觉图库向量召回 (剧照库毫秒召回)
                    # 彻底杜绝文字假线索垄断候选池
                    if frames:
                        visual_rows = rows_from_visual_index(frames, conn, 50, args.max_previews, detected_studios=[w for w in watermarks if not w.startswith("isolate:")])
                        if visual_rows:
                            before_quality = len(visual_rows)
                            visual_rows = [row for row in visual_rows
                                           if not row_quality_blocked(conn, row, blocklist)]
                            quality_excluded += before_quality - len(visual_rows)
                            kept = [row for row in visual_rows if not feedback_excludes_row(feedback, row)]
                            feedback_excluded += len(visual_rows) - len(kept)
                            if kept:
                                seen = {row["scene_id"] for row in rows}
                                rows.extend(row for row in kept if row["scene_id"] not in seen)
                                if not source_name or source_name == "no_candidates":
                                    source_name = "visual_index_recall"

                    if not rows and old_result and old_result.get("candidates"):
                        for c in old_result.get("candidates", []):
                            sid = c.get("scene_id")
                            if sid and (not rows or sid not in {r.get("scene_id") for r in rows}):
                                cur = conn.cursor()
                                cur.execute("SELECT path FROM previews WHERE scene_id = ? AND path IS NOT NULL", (sid,))
                                p_rows = cur.fetchall()
                                previews = [r[0] for r in p_rows if r[0] and (ROOT / r[0]).exists()][:args.max_previews]
                                rows.append({
                                    "scene_id": sid,
                                    "title": c.get("title", sid),
                                    "url": c.get("url", ""),
                                    "studio": c.get("studio", ""),
                                    "previews": previews
                                })
                        if rows:
                            source_name = "existing_result_candidates"
                    if not rows:
                        if has_isolate:
                            entry = {
                                "task_id": task_id,
                                "task_name": (task.get("metadata") or {}).get("name"),
                                "task_status": task.get("status"),
                                "sha1": task.get("sha1"),
                                "frames": frames,
                                "frame_count": len(frames),
                                "candidates": [],
                                "best": None,
                                "decision": "needs_review",
                                "stage": "needs_review",
                                "stage_text": "检测到外厂水印待人工搜图",
                                "blocker": "isolated_studio_watermark",
                                "watermarks": watermarks,
                                "progress": 100,
                                "cloud_writes": 0,
                            }
                        else:
                            entry = blocked_entry(
                                task, frames, "blocked_no_candidates",
                                f"{source_name}_without_local_previews")
                    else:
                        if gt_rows:
                            seen_gt = {g["scene_id"] for g in gt_rows}
                            rows = gt_rows + [r for r in rows if r.get("scene_id") not in seen_gt]
                            source_name = "user_note_ground_truth" if source_name == "no_candidates" else f"{source_name}_plus_user_gt"
                        current["stage"] = "scoring"
                        current["stage_text"] = STAGE_TEXT["scoring"]
                        current["progress"] = STAGE_PROGRESS["scoring"]
                        current["candidates"] = rows[:3]
                        current["updated_at_utc"] = utc_now()
                        persist_state(status="running")
                        if args.engine == "v14":
                            try:
                                from lib.v14_retrieval_engine import query_cast_cooccurrence, recall_v14_faiss_candidates
                                actor_hints_v14 = load_performer_hints(ROOT, str(task_id))
                                detected_v14 = [w for w in watermarks if not w.startswith("isolate:")]
                                seen_ids = {r.get("scene_id") for r in rows}
                                # 1) V14 多路 FAISS + 图文跨模态 + 影棚 IDF 召回（若索引已建好）
                                faiss_hits = recall_v14_faiss_candidates(
                                    frames,
                                    actor_hints=actor_hints_v14,
                                    detected_studios=detected_v14,
                                    conn=conn,
                                    top_n=40,
                                )
                                for fh in faiss_hits:
                                    if fh.get("scene_id") not in seen_ids:
                                        rows.append(fh)
                                        seen_ids.add(fh["scene_id"])
                                # 2) 演员共现直查兜底（覆盖无图 EvilAngel 场次）
                                if actor_hints_v14:
                                    co_hits = query_cast_cooccurrence(
                                        actor_hints_v14,
                                        studio_filter=detected_v14,
                                        conn=conn,
                                        limit=20,
                                    )
                                    for ch in co_hits:
                                        if ch.get("scene_id") not in seen_ids:
                                            rows.append(ch)
                                            seen_ids.add(ch["scene_id"])
                            except Exception:
                                pass
                        scored_rows = score_rows(
                            frames, rows, feedback.get("correct"),
                            detected_studios=[w for w in watermarks if not w.startswith("isolate:")],
                            soft_veto=vlm_active,
                            precision_max=bool(args.precision_max),
                            engine=args.engine,
                        )
                        rerank_active = (not args.no_rerank)
                        phase_a_keep = max(args.vlm_top_k, 60) if rerank_active else (args.vlm_top_k if vlm_active else 3)
                        entry = review_entry(
                            task, frames, scored_rows,
                            threshold=args.threshold, source=source_name,
                            max_keep=phase_a_keep,
                            engine=args.engine,
                        )
                        entry["feedback_excluded"] = feedback_excluded
                        if parsed_notes.get("amateur_or_non_studio"):
                            entry["amateur_or_non_studio"] = True
                            entry["auto"] = {"auto_scene_match": False, "reason": "user_noted_amateur_or_non_studio"}
                            entry["strong_local"] = False
                            entry["decision"] = "needs_review"
                            entry["stage"] = "needs_review"
                            entry["stage_text"] = "用户备注业余/非厂牌待审"
                            entry["blocker"] = "user_noted_amateur"
                        if parsed_notes.get("is_compilation"):
                            entry["compilation"] = True
                            entry["compilation_reason"] = parsed_notes.get("compilation_reason") or "user_noted_compilation"
                            entry["stage_text"] = "用户备注合集视频待复核"
                            if entry.get("auto"):
                                entry["auto"]["auto_scene_match"] = False
                                entry["auto"]["reason"] = "user_noted_compilation"
                        if quality_excluded:
                            entry["quality_excluded"] = quality_excluded
                        if watermarks:
                            entry["watermarks"] = watermarks
                        if has_isolate and not entry.get("auto", {}).get("auto_scene_match"):
                            entry["stage_text"] = "外厂水印已双轨核对"
                        if entry.get("candidates") and not entry.get("user_locked"):
                            vlm_pending.append((task_id, has_isolate))
                entry["updated_at_utc"] = utc_now()
                results_by_id[task_id] = entry
            except Exception as error:  # noqa: BLE001 - record per-task and continue
                traceback.print_exc()
                entry = blocked_entry(task, [], "error", f"{type(error).__name__}: {error}")
                entry["updated_at_utc"] = utc_now()
                results_by_id[task_id] = entry
            if processed % 10 == 0 or index == total:
                persist(status="running")
            else:
                persist_state(status="running")
            print(f"[{index}/{total}] {task_id} {entry['stage']} {entry.get('reason') or ''}",
                  flush=True)
            gc.collect()
            try:
                import torch as _torch_mod
                if _torch_mod.cuda.is_available():
                    _torch_mod.cuda.empty_cache()
            except Exception:
                pass
            eff_now = _hot_check_runtime(f"phase_a:{task_id}")
            sleep_s = max(0.0, float(eff_now.get("phase_a_sleep_ms", 600)) / 1000.0)
            if sleep_s > 0:
                time.sleep(sleep_s)

        # Phase A 结束强制刷盘一次，确保所有未满 10 条的尾批结果落盘到 results.json
        if not phase_c_mode and processed > 0 and (processed % 10 != 0):
            persist(status="running")

        # Phase B：卸载 Phase A 的 ONNX/LoFTR 显存与大体积缓存后，单次加载 Qwen3-VL-Reranker-2B 对 Top-15 做 Cross-Attention 精排
        if not phase_c_mode:
            clear_phase_a_caches()
        if not phase_c_mode and not args.no_rerank and vlm_pending:
            try:
                from lib.qwen_vl_retrieval import is_qwen_rerank_available, rerank_scene_candidates, unload_auxiliary_vision_models
                unload_auxiliary_vision_models()
                if is_qwen_rerank_available():
                    print(f">>> 启动 V4 Qwen3-VL-Reranker-2B 跨模态精排 ({len(vlm_pending)} 任务)...", flush=True)
                    for r_idx, (tid, _) in enumerate(vlm_pending, 1):
                        row_entry = results_by_id[tid]
                        if row_entry.get("user_locked"):
                            continue
                        cands = row_entry.get("candidates") or []
                        f_list = row_entry.get("frames") or []
                        if cands and f_list:
                            reranked = rerank_scene_candidates(
                                f_list, cands,
                                max_query_frames=5 if args.precision_max else 2,
                                max_cand_previews=4 if args.precision_max else 1,
                                max_candidates=30 if args.precision_max else 15,
                            )
                            keep_n = args.vlm_top_k if vlm_active else 3
                            gt_cand = next((c for c in cands if c.get("user_ground_truth")), None)
                            hint_cand = next((c for c in cands if c.get("gt_hint") and c.get("scene_id") != (gt_cand or {}).get("scene_id")), None)
                            if gt_cand:
                                reranked = [c for c in reranked if c.get("scene_id") != gt_cand.get("scene_id")]
                                trimmed = [gt_cand] + reranked[:keep_n - 1]
                            else:
                                trimmed = reranked[:keep_n]
                            if hint_cand and not any(c.get("scene_id") == hint_cand.get("scene_id") for c in trimmed):
                                hint_scored = next((c for c in reranked if c.get("scene_id") == hint_cand.get("scene_id")), hint_cand)
                                if trimmed:
                                    trimmed = trimmed[:-1] + [hint_scored]
                                else:
                                    trimmed = [hint_scored]
                            row_entry["candidates"] = trimmed
                            row_entry["best"] = trimmed[0] if trimmed else None
                            if args.engine == "v14" and trimmed:
                                from lib.v14_calibrated_scorer import apply_v14_scoring_and_guardrails
                                apply_v14_scoring_and_guardrails(row_entry)
                                row_entry["stage_text"] = STAGE_TEXT.get(row_entry["stage"], row_entry.get("stage_text", ""))
                                row_entry["progress"] = STAGE_PROGRESS.get(row_entry["stage"], row_entry.get("progress", 0))
                            elif trimmed and isinstance(row_entry.get("auto"), dict) and row_entry["auto"].get("auto_scene_match"):
                                # 同步 Phase B 重排后的 best 与 auto，防止 TW-0011 类 best/auto 错位
                                new_best = trimmed[0]
                                if new_best.get("scene_id") != row_entry["auto"].get("scene_id"):
                                    row_entry["auto"]["auto_scene_match"] = False
                                    row_entry["auto"]["scene_id"] = new_best.get("scene_id")
                                    row_entry["auto"]["title"] = new_best.get("title")
                                    row_entry["auto"]["reason"] = "rerank_top1_changed_needs_review"
                                    row_entry["stage"] = "needs_review"
                                    row_entry["decision"] = "needs_review"
                                    row_entry["stage_text"] = STAGE_TEXT["needs_review"]
                                    row_entry["progress"] = STAGE_PROGRESS["needs_review"]
                            row_entry["updated_at_utc"] = utc_now()
                        if len(vlm_pending) <= 25 or r_idx % 5 == 0 or r_idx == len(vlm_pending):
                            persist(status="running")
                            print(f"[Rerank {r_idx}/{len(vlm_pending)}] {tid} best={(row_entry.get('best') or {}).get('scene_id')} rr={(row_entry.get('best') or {}).get('qwen_rerank_score')}", flush=True)
                        _hot_check_runtime(f"phase_b:{tid}")
                else:
                    for tid, _ in vlm_pending:
                        row_entry = results_by_id[tid]
                        cands = row_entry.get("candidates") or []
                        keep_n = args.vlm_top_k if vlm_active else 3
                        if len(cands) > keep_n:
                            row_entry["candidates"] = cands[:keep_n]
                            row_entry["best"] = row_entry["candidates"][0] if row_entry["candidates"] else None
            except Exception as exc:
                print(f"[warn] Qwen3-VL-Reranker 执行异常（回退基础排序）: {exc}", flush=True)
                for tid, _ in vlm_pending:
                    row_entry = results_by_id[tid]
                    cands = row_entry.get("candidates") or []
                    keep_n = args.vlm_top_k if vlm_active else 3
                    if len(cands) > keep_n:
                        row_entry["candidates"] = cands[:keep_n]
                        row_entry["best"] = row_entry["candidates"][0] if row_entry["candidates"] else None

        # Phase C：卸载全量 PyTorch 显存，将 RTX 4060 独占交给本地 llama-server 1v1 仲裁
        if not phase_c_mode:
            try:
                from lib.qwen_vl_retrieval import unload_qwen_vl_models
                unload_qwen_vl_models(also_unload_loftr=True)
            except Exception:
                pass
            trim_process_working_set()

        if args.phase_ab_only:
            write_json_atomic(phase_pending_path, {
                "processed": processed,
                "vlm_pending": [[tid, bool(iso)] for tid, iso in vlm_pending],
            })
            persist(status="running")
            print(f">>> Phase A+B 子进程已落盘 ({len(vlm_pending)} 待终审)，即将退出以彻底归零 PyTorch/CUDA 内存...", flush=True)
            return

        if vlm_active and vlm_client is not None and vlm_pending:
            from contextlib import nullcontext
            try:
                from lib.gpu_lease import GpuLease
            except Exception:
                GpuLease = None
            lease_ctx = (
                GpuLease("twitter-match", stage="phase_c_vlm")
                if (GpuLease is not None and vlm_client.config and vlm_client.config.provider == "local")
                else nullcontext()
            )
            with lease_ctx:
                print(
                    f">>> 启动 VLM 1v1 取证终审 ({len(vlm_pending)} 任务, provider={vlm_client.config.provider}, model={vlm_client.config.model}, workers={vlm_workers})...",
                    flush=True,
                )

                def _run_vlm_one(tid: str, *, force_refresh: bool = False, consistency_check: bool = False) -> tuple[str, dict]:
                    row_entry = results_by_id[tid]
                    fb = load_task_feedback(ROOT, tid)
                    return tid, vlm_client.judge_candidates(
                        task_id=tid,
                        frame_paths=row_entry.get("frames") or [],
                        candidates=row_entry.get("candidates") or [],
                        max_candidates=args.vlm_top_k,
                        actor_hints=row_entry.get("actor_hints"),
                        watermarks=row_entry.get("watermarks"),
                        force_refresh=force_refresh or args.vlm_refresh,
                        consistency_check=consistency_check,
                        user_notes=fb.get("user_notes"),
                    )

                isolate_map = dict(vlm_pending)
                done_vlm = 0

                def _record_9b_result(tid: str, vlm_res: dict) -> None:
                    nonlocal done_vlm
                    done_vlm += 1
                    results_by_id[tid] = apply_vlm_judgment(
                        results_by_id[tid], vlm_res, has_isolate=isolate_map.get(tid, False)
                    )
                    results_by_id[tid]["updated_at_utc"] = utc_now()
                    if done_vlm % 5 == 0 or done_vlm == len(vlm_pending):
                        persist(status="running")
                    else:
                        persist_state(status="running")
                    v_meta = results_by_id[tid].get("vlm") or {}
                    print(
                        f"[VLM {done_vlm}/{len(vlm_pending)}] {tid} -> {results_by_id[tid]['stage']} "
                        f"({v_meta.get('verdict')} conf={v_meta.get('confidence')} cached={bool(v_meta.get('_cached'))})",
                        flush=True,
                    )
                    _hot_check_runtime(f"phase_c_9b:{tid}")

                if vlm_workers <= 1:
                    for tid, _ in vlm_pending:
                        try:
                            _, vlm_res = _run_vlm_one(tid)
                        except Exception as exc:
                            vlm_res = {"source": "vlm_error", "verdict": "UNCERTAIN", "error": str(exc)}
                        _record_9b_result(tid, vlm_res)
                else:
                    pool = ThreadPoolExecutor(max_workers=vlm_workers)
                    try:
                        futs = {pool.submit(_run_vlm_one, tid): tid for tid, _ in vlm_pending}
                        for fut in as_completed(futs):
                            tid = futs[fut]
                            try:
                                _, vlm_res = fut.result()
                            except Exception as exc:
                                vlm_res = {"source": "vlm_error", "verdict": "UNCERTAIN", "error": str(exc)}
                            _record_9b_result(tid, vlm_res)
                    except _GracefulPause:
                        pool.shutdown(wait=False, cancel_futures=True)
                        raise
                    finally:
                        pool.shutdown(wait=False, cancel_futures=True)

                # Precision-Max 级联复核：9B 初审处于 UNCERTAIN / 置信区间模糊 / 冲突时升级 35B-Heretic 终审
                if args.precision_max and vlm_client.config and vlm_client.config.provider == "local":
                    try:
                        from lib.vlm_judge_client import should_escalate_to_heavy_vlm
                        escalate_ids = [
                            tid for tid, _ in vlm_pending
                            if should_escalate_to_heavy_vlm(
                                (results_by_id[tid].get("vlm") or {}),
                                results_by_id[tid],
                            )[0]
                        ]
                    except Exception:
                        escalate_ids = []
                    if escalate_ids:
                        vlm_client.switch_tier("precision_max")
                        print(
                            f">>> 升级 35B-Heretic 重裁决委员会 ({len(escalate_ids)} 疑难任务, model={vlm_client.config.model})...",
                            flush=True,
                        )
                        for e_idx, tid in enumerate(escalate_ids, 1):
                            try:
                                _, heavy_res = _run_vlm_one(tid, force_refresh=True, consistency_check=True)
                            except Exception as exc:
                                print(f"[warn] 35B-Heretic 升级裁决失败 {tid}: {exc}", flush=True)
                                continue
                            results_by_id[tid] = apply_vlm_judgment(
                                results_by_id[tid], heavy_res, has_isolate=isolate_map.get(tid, False)
                            )
                            results_by_id[tid]["vlm_escalated"] = True
                            results_by_id[tid]["updated_at_utc"] = utc_now()
                            if e_idx % 5 == 0 or e_idx == len(escalate_ids):
                                persist(status="running")
                            else:
                                persist_state(status="running")
                            hv = results_by_id[tid].get("vlm") or {}
                            print(
                                f"[VLM-35B {e_idx}/{len(escalate_ids)}] {tid} -> {results_by_id[tid]['stage']} "
                                f"({hv.get('verdict')} conf={hv.get('confidence')})",
                                flush=True,
                            )
                            _hot_check_runtime(f"phase_c_35b:{tid}")
                        vlm_client.switch_tier("standard")
        if args.engine != "v14":
            reclassified = reclassify_confidence(results_by_id)
            if reclassified:
                print(f"confidence reclassification: {reclassified} auto rows demoted", flush=True)
            promoted = promote_high_confidence(results_by_id, engine=args.engine)
            if promoted:
                print(f"high-confidence promotion: {promoted} tasks", flush=True)
        attractor_changed, attractor_count = suppress_attractors(results_by_id)
        if attractor_changed:
            print(f"attractor suppression: {attractor_changed} tasks, "
                  f"{attractor_count} scenes", flush=True)
        # Stage Provenance: 四态来源属性分类与低清/水印冲突硬门禁拦截
        try:
            audit_stats = audit_and_enrich_provenance(
                results_by_id,
                {t["task_id"]: t for t in tasks},
                selected_ids,
                precision_max=bool(args.precision_max),
            )
            print(f"provenance & audit: {audit_stats}", flush=True)
        except Exception as exc:
            print(f"[warn] provenance classification skipped: {exc}", flush=True)
        pending = [row for row in results_by_id.values()
                   if row.get("stage") not in TERMINAL_STAGES | RETRY_STAGES]
        persist(status="complete" if not pending else "partial")
    except _GracefulPause:
        persist(status="paused")
        sys.exit(75)
    except Exception:
        try:
            persist(status="error")
        except Exception:
            try:
                persist_state(status="error")
            except Exception:
                pass
        raise
    finally:
        try:
            lock_obj = read_json(batch_lock_path, {}) or {}
            if not lock_obj or int(lock_obj.get("pid") or 0) == os.getpid():
                batch_lock_path.unlink(missing_ok=True)
        except Exception:
            pass
        conn.close()
        if vlm_active and vlm_client and vlm_client.config and vlm_client.config.provider == "local" and not os.environ.get("LOCAL_VLM_KEEP_ALIVE"):
            try:
                from lib.local_vlm_server import stop_local_vlm_server
                stop_local_vlm_server()
            except Exception:
                pass
        trim_process_working_set()

    final_state = read_json(state_path, {}) or {}
    print(json.dumps({
        "run_id": args.run_id,
        "out_dir": str(out_dir),
        "tasks": total,
        "processed_this_run": processed,
        "counts": final_state.get("counts"),
        "status": final_state.get("status"),
        "cloud_writes": 0,
    }, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
