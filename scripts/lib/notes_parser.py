"""User Notes Parser for Closed-Loop Decision Engine.

Extracts structured directives and ground-truth clues from human reviewer notes:
1. Ground truth declarations (studio, title, scene number, actors, date, URLs, scene IDs).
2. Flow directives (compilation flags, amateur/non-studio flags).
3. Negative constraints (excluded actors, excluded studios).
4. Visual audit notes for multimodal VLM 1v1 judge.
"""
from __future__ import annotations

import re
import sqlite3
from typing import Any


STUDIO_ALIASES: dict[str, str] = {
    "evil angel": "evilangel",
    "evilangel": "evilangel",
    "ea": "evilangel",
    "perv city": "pervcity",
    "pervcity": "pervcity",
    "true anal": "trueanal",
    "trueanal": "trueanal",
    "anal only": "analonly",
    "analonly": "analonly",
    "all anal": "allanal",
    "allanal": "allanal",
    "swallowed": "swallowed",
    "nympho": "nympho",
    "cum4k": "cum4k",
    "jules jordan": "julesjordan",
    "julesjordan": "julesjordan",
    "dirty auditions": "dirtyauditions",
    "dirtyauditions": "dirtyauditions",
    "bangbros": "bangbros",
    "bang bros": "bangbros",
}


def normalize_studio(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().lower()
    if cleaned in STUDIO_ALIASES:
        return STUDIO_ALIASES[cleaned]
    collapsed = cleaned.replace(" ", "").replace("_", "")
    if collapsed in STUDIO_ALIASES:
        return STUDIO_ALIASES[collapsed]
    return None


def _parse_scene_slash_format(text: str) -> dict[str, Any]:
    """Parse notes like ``Actor / Title, Scene #03 · 06-14 · Surname · 2015-06-14``.

    This is the free-form format users actually type in the workbench. The
    generic dash parser reads ``06-14`` as separate fields and shifts the title
    into the actor list; this path anchors on the ``Scene N`` marker instead.
    Returns an empty dict when the text does not look like this format.
    """
    scene_match = re.search(r"(?:scene|part)\s*#?\s*\d+", text, re.IGNORECASE)
    if not scene_match or "/" not in text:
        return {}
    before = text[:scene_match.start()]
    after = text[scene_match.end():]
    title = re.sub(r"^[\s,，·:：-]+|[\s,，·:：-]+$", "", before.rsplit("/", 1)[-1])
    left = before.rsplit("/", 1)[0] if "/" in before else ""
    left = re.sub(r"^(?:此段|这段|此视频|这个视频)[:：]?\s*", "", left).strip(" ,，·:：-")
    actors: list[str] = []
    for token in re.split(r"\s*[·,，]\s*", after):
        token = token.strip(" .-")
        if not token or re.fullmatch(r"\d{1,4}(?:[.-]\d{1,2}){0,2}", token):
            continue
        if re.fullmatch(r"(?:scene|part)\s*#?\s*\d+", token, re.IGNORECASE):
            continue
        actors.append(token)
    if left and not re.fullmatch(r"\d+", left):
        actors.insert(0, left)
    merged: list[str] = []
    for token in actors:
        if (merged and len(merged[-1].split()) == 1 and len(token.split()) == 1
                and token.isalpha() and merged[-1].isalpha()):
            merged[-1] = f"{merged[-1]} {token}"
        else:
            merged.append(token)
    if not title or len(title.strip()) < 3:
        return {}
    result: dict[str, Any] = {
        "title": title,
        "scene_number": scene_match.group(0),
        "parse_quality": "strong" if len(merged) or re.search(r"\d{4}[.-]\d{2}[.-]\d{2}", text) else "weak",
    }
    if merged:
        result["actors"] = merged
    date_match = re.search(r"\b(\d{4})[.-](\d{2})[.-](\d{2})\b", text)
    if date_match:
        result["date"] = f"{date_match.group(1)}-{date_match.group(2)}-{date_match.group(3)}"
    return result


def parse_user_notes(notes: str | None) -> dict[str, Any]:
    """Parse raw note text into structured directives."""
    result: dict[str, Any] = {
        "raw_notes": notes or "",
        "has_notes": bool(notes and notes.strip()),
        "ground_truth": None,
        "is_compilation": False,
        "compilation_reason": None,
        "amateur_or_non_studio": False,
        "amateur_reason": None,
        "excluded_studios": [],
        "excluded_actors": [],
        "vlm_audit_notes": None,
    }
    if not notes or not notes.strip():
        return result

    text = notes.strip()

    # 1. Flow directives: Compilation / Multi-segment
    comp_keywords = ["合集", "拼接", "多个视频", "分段不彻底", "多段", "拼凑", "多部"]
    for kw in comp_keywords:
        if kw in text:
            result["is_compilation"] = True
            result["compilation_reason"] = f"user_note:{kw}"
            break

    # 2. Flow directives: Amateur / Non-studio / Blogger
    amateur_keywords = [
        "业余", "不是厂商", "不是厂牌", "非厂牌", "非厂商", "推特博主",
        "博主拍的", "博主自拍", "个人自拍", "不在本地已有的厂牌", "不在片库", "不是官方"
    ]
    for kw in amateur_keywords:
        if kw in text:
            result["amateur_or_non_studio"] = True
            result["amateur_reason"] = f"user_note:{kw}"
            break

    # 3. Explicit Scene ID or URL
    sid_match = re.search(r"\b([a-zA-Z0-9_]+:[a-zA-Z0-9_]{8,32})\b", text)
    url_match = re.search(r"https?://[^\s，。,\n]+", text)

    gt: dict[str, Any] = {}
    if sid_match:
        gt["scene_id"] = sid_match.group(1)
    if url_match:
        gt["url"] = url_match.group(0).rstrip(".,;，。")

    # 4. Standard naming pattern or assertion:
    # Pattern: [Studio]-[Title]-[Scene X]-[Actor]-[Date]
    # e.g., Evil Angel-Straight Up Anal-Scene 03-Abella Danger-2015.06.14
    # e.g., DirtyAuditions-Jane’s Anal Skills-Jane Wilde
    # Remove prefix like "我已经肉眼确认过了就是", "正解是", "其实是"
    clean_gt_text = text
    assertion_match = re.search(
        r"(?:肉眼确认[过了]*[是为就是]*|正解[是为:：]|其实是|其实就是|明确是|确认为|就是|选[：:])\s*([^\n，。]+)",
        text,
        re.IGNORECASE,
    )
    if assertion_match:
        clean_gt_text = assertion_match.group(1).strip()

    # Check for dash-separated components (at least 2 hyphens or standard format)
    # Split by hyphen or en-dash/em-dash
    delim_pattern = r"\s*[-–—]\s*"
    parts = [p.strip() for p in re.split(delim_pattern, clean_gt_text) if p.strip()]
    slash_gt = _parse_scene_slash_format(clean_gt_text)
    if slash_gt:
        gt.update(slash_gt)
    elif len(parts) >= 2:
        # Check if first part looks like a studio
        first_studio = normalize_studio(parts[0])
        if first_studio:
            gt["studio"] = first_studio
            rem_parts = parts[1:]
        else:
            rem_parts = parts

        # Check if last part looks like a date (YYYY.MM.DD or YYYY-MM-DD or YYYY)
        if rem_parts and re.match(r"^\d{4}[.-]\d{2}[.-]\d{2}$", rem_parts[-1]):
            gt["date"] = rem_parts[-1].replace(".", "-")
            rem_parts = rem_parts[:-1]

        # Check for scene indicator (Scene 03, Scene #03, Scene 3, Part 1, etc.)
        scene_idx = -1
        for i, part in enumerate(rem_parts):
            if re.match(r"^(?:scene|part)\s*#?\s*\d+$", part, re.IGNORECASE):
                gt["scene_number"] = part
                scene_idx = i
                break

        if scene_idx >= 0:
            gt["title"] = " - ".join(rem_parts[:scene_idx])
            actor_parts = rem_parts[scene_idx + 1:]
            if actor_parts:
                gt["actors"] = actor_parts
        elif rem_parts:
            # If 2 parts remain: e.g. [Title, Actor]
            if len(rem_parts) == 2:
                gt["title"] = rem_parts[0]
                gt["actors"] = [rem_parts[1]]
            else:
                gt["title"] = rem_parts[0]
                if len(rem_parts) > 1:
                    gt["actors"] = rem_parts[1:]

    elif not gt and ("肉眼确认" in text or "正解" in text or "官方" in text):
        # Extract keywords from assertion
        gt["free_text"] = clean_gt_text

    if gt:
        if not gt.get("parse_quality"):
            if gt.get("scene_id") or gt.get("url"):
                gt["parse_quality"] = "exact"
            elif gt.get("title") and (gt.get("scene_number") or gt.get("studio")):
                gt["parse_quality"] = "strong"
            else:
                gt["parse_quality"] = "weak"
        result["ground_truth"] = gt

    # 5. Negative constraints: excluded actors or studios
    excl_matches = re.findall(
        r"(?:不是|排除|非)\s*([A-Za-z0-9\u4e00-\u9fa5\s._'’–-]+?)(?=[，,。.\n\t]|而且|而是|并且|不是|但|$)",
        text,
    )
    for raw_item in excl_matches:
        cand_name_s = raw_item.strip()
        if not cand_name_s:
            continue
        # check if it's a known studio
        cand_st = normalize_studio(cand_name_s)
        if cand_st:
            if cand_st not in result["excluded_studios"]:
                result["excluded_studios"].append(cand_st)
        elif len(cand_name_s) >= 2 and cand_name_s not in result["excluded_actors"]:
            # Exclude false positives like "厂商", "厂牌", "合集", "这个", "视频", "博主", "业余"
            if not any(k in cand_name_s for k in ["厂商", "厂牌", "合集", "这个", "视频", "博主", "业余", "官方"]):
                result["excluded_actors"].append(cand_name_s)

    # 6. VLM visual audit cues
    # If the user mentioned visual features like clothes, socks, tattoos, hair, sofa, etc.
    visual_keywords = ["袜子", "裤", "裙", "衣", "服", "发", "毛", "纹身", "刺青", "沙发", "房间", "画", "床", "脸", "眼睛", "唇", "体型", "身材", "瘦", "胖"]
    if any(k in text for k in visual_keywords) or len(text) > 10:
        result["vlm_audit_notes"] = text

    return result


def query_catalog_by_ground_truth(
    conn: sqlite3.Connection,
    gt: dict[str, Any] | None,
    limit: int = 10,
    max_previews: int = 9,
    root: Path | None = None,
) -> list[dict[str, Any]]:
    """Query catalog.sqlite for scenes matching the parsed ground truth."""
    if not gt:
        return []

    results: list[dict[str, Any]] = []
    cursor = conn.cursor()

    # 1. Exact scene_id lookup
    if gt.get("scene_id"):
        cursor.execute(
            "SELECT id, studio_id, title, url, models_json, date, series, movie_title FROM scenes WHERE id = ?",
            (gt["scene_id"],),
        )
        row = cursor.fetchone()
        if row:
            candidate = _row_to_candidate(row)
            candidate["gt_match"] = "exact"
            results.append(candidate)
            return results

    # 2. Exact URL lookup
    if gt.get("url"):
        cursor.execute(
            "SELECT id, studio_id, title, url, models_json, date, series, movie_title FROM scenes WHERE url = ?",
            (gt["url"],),
        )
        row = cursor.fetchone()
        if row:
            candidate = _row_to_candidate(row)
            candidate["gt_match"] = "exact"
            results.append(candidate)
            return results

    # 3. Studio + Title / Actor / Scene number matching
    studio = gt.get("studio")
    title = gt.get("title")
    scene_num = gt.get("scene_number")
    actors = gt.get("actors") or []
    date = gt.get("date")

    clauses: list[str] = []
    params: list[Any] = []

    if studio:
        clauses.append("studio_id = ?")
        params.append(studio)

    if date:
        clauses.append("date = ?")
        params.append(date)

    # Extract scene number digits, e.g. "Scene 03" -> "3", "03"
    scene_digits = None
    if scene_num:
        m = re.search(r"\d+", scene_num)
        if m:
            scene_digits = int(m.group(0))

    if title:
        # Normalize title keywords
        clean_title = re.sub(r"[#,\'\"’]", " ", title).strip()
        tokens = [t for t in clean_title.split() if len(t) >= 3 and t.lower() not in {"the", "and", "scene"}]
        if tokens:
            for tok in tokens[:4]:
                clauses.append("title LIKE ?")
                params.append(f"%{tok}%")

    if actors:
        for actor in actors[:2]:
            clauses.append("(models_json LIKE ? OR all_actors_json LIKE ?)")
            params.append(f"%{actor.strip()}%")
            params.append(f"%{actor.strip()}%")

    if clauses:
        sql = (
            "SELECT id, studio_id, title, url, models_json, date, series, movie_title "
            "FROM scenes WHERE " + " AND ".join(clauses) + f" LIMIT {limit}"
        )
        cursor.execute(sql, tuple(params))
        def _norm_title_cmp(val: str) -> str:
            s = re.sub(r"[’‘`´]", "'", val or "")
            s = re.sub(r"[“”]", '"', s)
            return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()

        target_norm_title = _norm_title_cmp(title or "")
        for row in cursor.fetchall():
            cand = _row_to_candidate(row)
            # If scene_digits specified, check title contains scene digits
            if scene_digits is not None:
                cand_title = cand.get("title") or ""
                # Match Scene #03, Scene 3, #03, etc.
                if (
                    f"#{scene_digits:02d}" in cand_title
                    or f"Scene #{scene_digits:02d}" in cand_title
                    or f"Scene {scene_digits:02d}" in cand_title
                    or f"Scene #{scene_digits}" in cand_title
                    or f"Scene {scene_digits}" in cand_title
                    or f"#{scene_digits}" in cand_title
                ):
                    cand["ground_truth_score"] = 100.0
                    cand["gt_match"] = "scene_digit"
                    results.insert(0, cand)
                    continue
            if (
                studio
                and target_norm_title
                and (cand.get("studio") or "").lower() == studio.lower()
                and _norm_title_cmp(cand.get("title") or "") == target_norm_title
            ):
                models_low = (cand.get("models") or "").lower()
                if not actors or any(a.strip().lower() in models_low for a in actors if a.strip()):
                    cand["ground_truth_score"] = 100.0
                    cand["gt_match"] = "exact_title"
                    results.insert(0, cand)
                    continue
            cand["gt_match"] = "title_token"
            results.append(cand)

    # Fallback: if no results and we have free_text or partial tokens, do a broader search
    if not results and (title or gt.get("free_text")):
        query_text = title or gt.get("free_text") or ""
        tokens = [t for t in re.findall(r"[A-Za-z]{4,}", query_text) if t.lower() not in {"scene", "part", "evil", "angel"}]
        if tokens:
            sub_clauses = ["title LIKE ?" for _ in tokens[:3]]
            sub_params = [f"%{t}%" for t in tokens[:3]]
            if studio:
                sql = (
                    "SELECT id, studio_id, title, url, models_json, date, series, movie_title "
                    f"FROM scenes WHERE studio_id = ? AND ({' AND '.join(sub_clauses)}) LIMIT {limit}"
                )
                cursor.execute(sql, (studio, *sub_params))
            else:
                sql = (
                    "SELECT id, studio_id, title, url, models_json, date, series, movie_title "
                    f"FROM scenes WHERE {' AND '.join(sub_clauses)} LIMIT {limit}"
                )
                cursor.execute(sql, tuple(sub_params))
            for row in cursor.fetchall():
                candidate = _row_to_candidate(row)
                candidate["gt_match"] = "fuzzy"
                results.append(candidate)

    # De-duplicate by id and attach previews
    seen = set()
    deduped = []
    for r in results:
        sid = r["scene_id"]
        if sid not in seen:
            seen.add(sid)
            # Fetch local previews
            p_rows = cursor.execute(
                "SELECT path FROM previews WHERE scene_id = ? AND path IS NOT NULL LIMIT ?",
                (sid, max_previews),
            ).fetchall()
            previews = []
            for p in p_rows:
                if p[0]:
                    if root is not None:
                        from pathlib import Path
                        if (Path(root) / p[0]).exists():
                            previews.append(p[0])
                    else:
                        previews.append(p[0])
            r["previews"] = previews
            deduped.append(r)
    return deduped


def _row_to_candidate(row: tuple) -> dict[str, Any]:
    return {
        "scene_id": row[0],
        "studio": row[1],
        "title": row[2],
        "url": row[3],
        "models": row[4],
        "date": row[5],
        "series": row[6],
        "movie_title": row[7],
    }
