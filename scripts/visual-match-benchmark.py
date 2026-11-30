#!/usr/bin/env python3
"""Build a task/segment-level visual matching benchmark from existing labels.

This does not download anything and does not touch cloud state. It joins:
  - data/mike/labels/*.json (user labels)
  - runs/mike-strong-match-20261025/results-sprites-v15-leads.json
  - runs/mike-strong-match-20261025/results-segments-v3.json
  - data/catalog.sqlite (scene metadata + preview paths)

Output: data/eval/visual-match-benchmark-v1.json
"""
from __future__ import annotations

import argparse
import json
import random
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

ARCHIVED_POSITIVES = {
    "TW-0077": "trueanal:964ba1b85a02aa6a",
    "TW-0339": "evilangel:773b3a6c93658643",
    "TW-0369": "trueanal:c4ccafd19d6fd58f",
    "TW-0374": "trueanal:a7464c444bf506ac",
    "TW-0397": "trueanal:57898cfdc185777c",
    "TW-0465": "analonly:5e17f77daaa9589d",
    "TW-0466": "analonly:05320d4f834f8c02",
    "TW-0476": "trueanal:082d2957bca1156a",
    "TW-0554": "trueanal:097afc022ade47e4",
    "TW-0565": "nympho:5e898b88f5c3fd97",
    "TW-0570": "allanal:68d0e067e1197028",
}


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_json(path: Path):
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


def rel_path(value: str | None) -> str | None:
    if not value:
        return None
    path = Path(value)
    try:
        return path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def normalise_previews(values) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for value in values or []:
        path = rel_path(value)
        if not path or path in seen:
            continue
        if (ROOT / path).exists():
            out.append(path)
            seen.add(path)
    return out


SHOT_RE = re.compile(r"/(\d+)(?:-c\d+x\d+|-1920x1080|-1280x720|-1200x0)?\.(?:jpg|jpeg|png|webp)$", re.I)


def shot_index(url: str) -> int | None:
    match = SHOT_RE.search(url or "")
    return int(match.group(1)) if match else None


def scene_previews(conn: sqlite3.Connection, scene_id: str, limit: int = 10) -> list[str]:
    rows = conn.execute(
        "select url, path, width, height from previews where scene_id=? and status='ok' "
        "and path is not null",
        (scene_id,),
    ).fetchall()
    # The catalog often stores several resolutions of the same shot. Collapse
    # them to one image per shot index and keep the largest available.
    by_shot: dict[int, tuple[int, int, str]] = {}
    remaining: list[tuple[int, int, str]] = []
    for url, path, width, height in rows:
        index = shot_index(url)
        candidate = (int(width or 0), int(height or 0), path)
        if index is None:
            remaining.append(candidate)
            continue
        current = by_shot.get(index)
        if current is None or candidate[:2] > current[:2]:
            by_shot[index] = candidate
    ordered = [by_shot[index] for index in sorted(by_shot)]
    ordered.extend(sorted(remaining, key=lambda item: item[:2], reverse=True))
    return normalise_previews([path for _, _, path in ordered[:limit]])


def scene_meta(conn: sqlite3.Connection, scene_id: str) -> dict | None:
    row = conn.execute(
        "select id, studio_id, title, url, models_json, all_actors_json, "
        "runtime_seconds, date from scenes where id=?",
        (scene_id,),
    ).fetchone()
    if not row:
        return None
    return {
        "scene_id": row[0],
        "studio": row[1],
        "title": row[2],
        "url": row[3],
        "models": json.loads(row[4] or "[]"),
        "all_actors": json.loads(row[5] or "[]"),
        "runtime_seconds": row[6],
        "date": row[7],
    }


def random_negatives(
    conn: sqlite3.Connection,
    positive: dict | None,
    exclude: set[str],
    count: int,
    rng: random.Random,
) -> list[dict]:
    """Same-studio/same-performer scenes with previews, then fall back wider."""
    candidates: list[dict] = []
    seen = set(exclude)
    queries: list[tuple[str, tuple]] = []
    if positive:
        studio = positive.get("studio")
        models = positive.get("models") or []
        if studio and models:
            queries.append(
                (
                    "select id from scenes where studio_id=? and id<>? "
                    "and models_json like ? order by random() limit 40",
                    (studio, positive["scene_id"], f'%{models[0]}%'),
                )
            )
        if studio:
            queries.append(
                (
                    "select id from scenes where studio_id=? and id<>? "
                    "order by random() limit 40",
                    (studio, positive["scene_id"]),
                )
            )
    queries.append(("select id from scenes order by random() limit 60", ()))

    for sql, params in queries:
        if len(candidates) >= count:
            break
        for (scene_id,) in conn.execute(sql, params):
            if scene_id in seen or len(candidates) >= count:
                continue
            previews = scene_previews(conn, scene_id, limit=5)
            meta = scene_meta(conn, scene_id)
            if not previews or not meta:
                continue
            meta["previews"] = previews
            meta["role"] = "random_negative"
            candidates.append(meta)
            seen.add(scene_id)
    rng.shuffle(candidates)
    return candidates[:count]


def result_candidate(candidate: dict) -> dict:
    previews = normalise_previews(candidate.get("previews") or candidate.get("local_previews") or [])
    return {
        "scene_id": candidate.get("scene_id"),
        "title": candidate.get("title"),
        "url": candidate.get("url"),
        "studio": candidate.get("studio"),
        "models": candidate.get("models") or [],
        "all_actors": candidate.get("all_actors") or [],
        "runtime_seconds": candidate.get("runtime_seconds"),
        "previews": previews,
    }


def build() -> dict:
    parser = argparse.ArgumentParser()
    parser.add_argument("--labels", default=str(ROOT / "data/mike/labels"))
    parser.add_argument(
        "--results",
        default=str(ROOT / "runs/mike-strong-match-20261025/results-sprites-v15-leads.json"),
    )
    parser.add_argument(
        "--segments",
        default=str(ROOT / "runs/mike-strong-match-20261025/results-segments-v3.json"),
    )
    parser.add_argument("--catalog", default=str(ROOT / "data/catalog.sqlite"))
    parser.add_argument("--out", default=str(ROOT / "data/eval/visual-match-benchmark-v1.json"))
    parser.add_argument("--random-negatives", type=int, default=6)
    parser.add_argument("--max-frames", type=int, default=8)
    parser.add_argument("--max-previews", type=int, default=9)
    parser.add_argument("--seed", type=int, default=20261026)
    parser.add_argument("--reuse-candidates", default=None,
                        help="reuse candidate scene_ids/roles from a frozen benchmark; refresh previews only")
    args = parser.parse_args()

    rng = random.Random(args.seed)
    labels_dir = Path(args.labels)
    results = load_json(Path(args.results))
    segments = load_json(Path(args.segments))
    task_map = {task["task_id"]: task for task in results.get("tasks", [])}
    segment_map = {task["task_id"]: task for task in segments.get("tasks", [])}
    conn = sqlite3.connect(args.catalog)

    entries: list[dict] = []
    used_pairs: set[tuple[str, str, str]] = set()

    def add_entry(entry_id: str, kind: str, target: str, positive_scene_id: str | None,
                  frames: list[str], candidates: list[dict], label_source: str,
                  evidence_kind: str = "official") -> None:
        frame_paths = []
        for frame in frames:
            path = rel_path(frame)
            if path and (ROOT / path).exists() and path not in frame_paths:
                frame_paths.append(path)
        frame_paths = frame_paths[: args.max_frames]
        if not frame_paths:
            return
        clean_candidates = []
        seen_scenes = set()
        for candidate in candidates:
            scene_id = candidate.get("scene_id")
            if not scene_id or scene_id in seen_scenes:
                continue
            previews = []
            seen_previews = set()
            for path in (candidate.get("previews") or []):
                if path and path not in seen_previews:
                    previews.append(path)
                    seen_previews.add(path)
            if scene_id and not str(scene_id).startswith("lead:"):
                for path in scene_previews(conn, scene_id, limit=args.max_previews):
                    if path not in seen_previews:
                        previews.append(path)
                        seen_previews.add(path)
            previews = previews[: args.max_previews]
            if not previews:
                continue
            seen_scenes.add(scene_id)
            clean_candidates.append({**candidate, "previews": previews})
        if not clean_candidates:
            return
        entries.append(
            {
                "entry_id": entry_id,
                "kind": kind,
                "target": target,
                "positive_scene_id": positive_scene_id,
                "evidence_kind": evidence_kind,
                "label_source": label_source,
                "frames": frame_paths,
                "candidates": clean_candidates,
            }
        )

    # Task-level labels.
    for label_path in sorted(labels_dir.glob("TW-*.json")):
        label = load_json(label_path)
        if "segments" in label:
            continue
        task_id = label.get("task_id")
        task = task_map.get(task_id)
        if not task:
            continue
        scene_id = label.get("scene_id")
        verdict = label.get("label")
        if not scene_id:
            continue
        result_candidates = [result_candidate(c) for c in task.get("candidates", [])]
        positive = next((c for c in result_candidates if c["scene_id"] == scene_id), None)
        if verdict == "correct" and positive:
            candidates = []
            for candidate in result_candidates:
                role = "positive" if candidate["scene_id"] == scene_id else "unlabeled"
                candidates.append({**candidate, "role": role})
            meta = scene_meta(conn, scene_id)
            if meta:
                candidates.extend(random_negatives(
                    conn, meta, {scene_id}, args.random_negatives, rng
                ))
            add_entry(
                f"task:{task_id}", "task", task_id, scene_id,
                task.get("frames", []), candidates, str(label_path.name),
            )
        elif verdict == "correct" and scene_id.startswith("lead:"):
            lead = next((c for c in result_candidates if c["scene_id"] == scene_id), None)
            if lead:
                add_entry(
                    f"lead:{task_id}", "task", task_id, scene_id,
                    task.get("frames", []), [{**lead, "role": "positive"}],
                    str(label_path.name), evidence_kind="lead",
                )
        elif verdict == "wrong":
            negative = next((c for c in result_candidates if c["scene_id"] == scene_id), None)
            if negative:
                candidates = [{**negative, "role": "hard_negative"}]
                candidates.extend(random_negatives(
                    conn, negative, {scene_id}, args.random_negatives, rng
                ))
                add_entry(
                    f"task:{task_id}:negative", "task", task_id, None,
                    task.get("frames", []), candidates, str(label_path.name),
                )

    # Segment-level labels.
    for label_path in sorted(labels_dir.glob("TW-*.segments.json")):
        label = load_json(label_path)
        base_task = label.get("task_id")
        for segment_key, segment in (label.get("segments") or {}).items():
            if segment.get("label") != "correct":
                continue
            result_id = f"{base_task}-seg-{segment_key}"
            task = segment_map.get(result_id)
            if not task:
                continue
            positive_scene_id = segment.get("auto_scene_id")
            if not positive_scene_id:
                continue
            result_candidates = [result_candidate(c) for c in task.get("candidates", [])]
            positive = next((c for c in result_candidates if c["scene_id"] == positive_scene_id), None)
            if not positive:
                continue
            candidates = []
            for candidate in result_candidates:
                role = "positive" if candidate["scene_id"] == positive_scene_id else "hard_negative"
                candidates.append({**candidate, "role": role})
            meta = scene_meta(conn, positive_scene_id)
            if meta:
                candidates.extend(random_negatives(
                    conn, meta, {positive_scene_id}, args.random_negatives, rng
                ))
            add_entry(
                f"segment:{base_task}:{segment_key}", "segment", base_task,
                positive_scene_id, task.get("frames", []), candidates,
                str(label_path.name),
            )

    # Archived tasks: the archive record names the confirmed scene; frames are
    # already on disk from the research visual batch.
    for task_id, scene_id in ARCHIVED_POSITIVES.items():
        meta = scene_meta(conn, scene_id)
        previews = scene_previews(conn, scene_id, limit=5)
        if not meta or not previews:
            continue
        frames = sorted(ROOT.glob(f"runs/**/frames/**/{task_id}-*.png"))[:4]
        if not frames:
            continue
        candidates = [{**meta, "previews": previews, "role": "positive"}]
        candidates.extend(random_negatives(conn, meta, {scene_id}, args.random_negatives, rng))
        add_entry(
            f"archive:{task_id}", "task", task_id, scene_id,
            [str(frame) for frame in frames], candidates,
            "research/items/<ID>/archive-record.json",
        )

    if args.reuse_candidates:
        frozen = load_json(Path(args.reuse_candidates))
        frozen_map = {entry["entry_id"]: entry for entry in frozen.get("entries", [])}
        for entry in entries:
            prior = frozen_map.get(entry["entry_id"])
            if not prior:
                continue
            refreshed = []
            for prior_candidate in prior.get("candidates", []):
                scene_id = prior_candidate.get("scene_id")
                meta = scene_meta(conn, scene_id) if scene_id else None
                previews = scene_previews(conn, scene_id, limit=args.max_previews) if meta else []
                combined = []
                for preview in previews + list(prior_candidate.get("previews") or []):
                    if preview in combined or not (ROOT / preview).exists():
                        continue
                    combined.append(preview)
                combined = combined[: args.max_previews]
                if meta and combined:
                    refreshed.append({**meta, "previews": combined,
                                      "role": prior_candidate.get("role")})
                elif prior_candidate.get("previews"):
                    refreshed.append(prior_candidate)
            if refreshed:
                entry["candidates"] = refreshed

    pairs: list[dict] = []
    for entry in entries:
        for candidate in entry["candidates"]:
            if candidate["role"] == "unlabeled":
                continue
            label = 1 if candidate["role"] == "positive" else 0
            for frame in entry["frames"]:
                for preview in candidate["previews"]:
                    key = (entry["entry_id"], frame, preview)
                    if key in used_pairs:
                        continue
                    used_pairs.add(key)
                    pairs.append(
                        {
                            "entry_id": entry["entry_id"],
                            "kind": entry["kind"],
                            "target": entry["target"],
                            "frame": frame,
                            "preview": preview,
                            "label": label,
                            "role": candidate["role"],
                            "candidate_scene_id": candidate["scene_id"],
                            "positive_scene_id": entry["positive_scene_id"],
                        }
                    )

    stats = {
        "entries": len(entries),
        "task_entries": sum(1 for entry in entries if entry["kind"] == "task"),
        "segment_entries": sum(1 for entry in entries if entry["kind"] == "segment"),
        "entries_with_positive": sum(1 for entry in entries if entry["positive_scene_id"]),
        "pairs": len(pairs),
        "positive_pairs": sum(1 for pair in pairs if pair["label"] == 1),
        "negative_pairs": sum(1 for pair in pairs if pair["label"] == 0),
        "unique_frames": len({pair["frame"] for pair in pairs}),
        "unique_previews": len({pair["preview"] for pair in pairs}),
    }
    output = {
        "schema_version": 1,
        "created_at_utc": now_utc(),
        "source": {
            "labels": str(Path(args.labels).relative_to(ROOT)),
            "results": str(Path(args.results).relative_to(ROOT)),
            "segments": str(Path(args.segments).relative_to(ROOT)),
            "catalog": str(Path(args.catalog).relative_to(ROOT)),
        },
        "notes": [
            "Task-level correct entries use the user-confirmed scene as positive; other result candidates are unlabeled and excluded from pair metrics.",
            "Segment entries use the audit-confirmed scene as positive; other segment candidates are treated as hard negatives.",
            "Random negatives are same-studio/same-performer scenes with public previews where possible.",
            "Lead-only positives use a public mirror thumbnail; they are marked evidence_kind=lead and reported separately.",
        ],
        "stats": stats,
        "entries": entries,
        "pairs": pairs,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8") as handle:
        json.dump(output, handle, ensure_ascii=False, indent=1)
    print(json.dumps(stats, ensure_ascii=False, indent=1))
    print(f"wrote {out_path} {out_path.stat().st_size} bytes")


if __name__ == "__main__":
    build()
