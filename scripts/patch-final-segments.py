from pathlib import Path

p = Path("scripts/twitter-segment-match.py")
content = p.read_text(encoding="utf-8")

# 1. candidate_scenes 增加 neighbor_scene_id 支持
old_candidate_def = '''def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
                     limit: int, titles: list[str] | None = None) -> list[dict]:
    rows: list[dict] = []
    seen: set[str] = set()'''

new_candidate_def = '''def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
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
        add_row(neighbor_scene_id)'''

# 把已有的 add_row 替换掉
old_candidate_full_head = '''def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
                     limit: int, titles: list[str] | None = None) -> list[dict]:
    rows: list[dict] = []
    seen: set[str] = set()

    def add_row(scene_id: str) -> None:
        if scene_id in seen:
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
                     "models": models, "all_actors": actors})'''

assert old_candidate_full_head in content, "old_candidate_full_head not found"
content = content.replace(old_candidate_full_head, new_candidate_def)

# 2. score_segment 接收 neighbor_scene_id 并传给 candidate_scenes
old_score_segment_def = '''def score_segment(conn: sqlite3.Connection, segment: dict, names: list[str],
                  threshold: float, margin: float, max_candidates: int,
                  titles: list[str] | None = None, rejected: list[dict] | None = None,
                  blocking: list[dict] | None = None) -> dict:
    studio_ids = sorted(segment["studios"])
    blocklist = load_performer_blocklist()
    quality_excluded = 0
    segment_titles = sorted(set(segment.get("titles") or []) | set(titles or []))
    rows = candidate_scenes(conn, names, studio_ids, max_candidates, titles=segment_titles)'''

new_score_segment_def = '''def score_segment(conn: sqlite3.Connection, segment: dict, names: list[str],
                  threshold: float, margin: float, max_candidates: int,
                  titles: list[str] | None = None, rejected: list[dict] | None = None,
                  blocking: list[dict] | None = None,
                  neighbor_scene_id: str | None = None) -> dict:
    studio_ids = sorted(segment["studios"])
    blocklist = load_performer_blocklist()
    quality_excluded = 0
    segment_titles = sorted(set(segment.get("titles") or []) | set(titles or []))
    rows = candidate_scenes(conn, names, studio_ids, max_candidates, titles=segment_titles,
                            neighbor_scene_id=neighbor_scene_id)'''

assert old_score_segment_def in content, "old_score_segment_def not found"
content = content.replace(old_score_segment_def, new_score_segment_def)

# 3. prelim 数量优化为前 4 个（毫秒级响应）
old_prelim_slice = 'for row in prelim[:6]:'
new_prelim_slice = 'for row in prelim[:4]:'
assert old_prelim_slice in content, "old_prelim_slice not found"
content = content.replace(old_prelim_slice, new_prelim_slice)

# 4. should_split 增加水印跳变保护（DINO >= 0.74 时不切）
old_split_brand = '''    if brands[previous] and brands[current] and brands[previous] != brands[current]:
        return True'''

new_split_brand = '''    cosine = float(np.dot(dino[previous], dino[current])) if (dino[previous] is not None and dino[current] is not None) else None
    if brands[previous] and brands[current] and brands[previous] != brands[current]:
        if cosine is not None and cosine >= 0.74:
            pass  # Visual continuity overrules watermark OCR fluctuations
        else:
            return True'''

assert old_split_brand in content, "old_split_brand not found"
content = content.replace(old_split_brand, new_split_brand)

# 5. process_task 中传递 neighbor_scene_id
old_task_loop = '''        scored = score_segment(conn, raw, names, args.threshold, args.margin, args.max_candidates,
                               titles=sorted(raw.get("titles") or []), rejected=rejected,
                               blocking=blocking)'''

new_task_loop = '''        scored = score_segment(conn, raw, names, args.threshold, args.margin, args.max_candidates,
                               titles=sorted(raw.get("titles") or []), rejected=rejected,
                               blocking=blocking, neighbor_scene_id=previous_scene_id)
        if scored.get("match") and scored["match"].get("scene_id"):
            previous_scene_id = scored["match"]["scene_id"]'''

assert old_task_loop in content, "old_task_loop not found"
# 需要在 segments = [] 之前定义 previous_scene_id = None
content = content.replace('    segments = []\n    for index, raw in enumerate(raw_segments):',
                         '    segments = []\n    previous_scene_id = None\n    for index, raw in enumerate(raw_segments):')
content = content.replace(old_task_loop, new_task_loop)

p.write_text(content, encoding="utf-8")
print("Successfully applied neighbor scene chaining and visual split protections!")
