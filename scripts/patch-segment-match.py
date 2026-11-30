from pathlib import Path

p = Path("scripts/twitter-segment-match.py")
content = p.read_text(encoding="utf-8")

# 1. 替换 candidate_scenes
old_candidate_scenes = '''def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
                     limit: int) -> list[dict]:
    params: list[str] = []
    where = ["s.url is not null", "exists (select 1 from previews p where p.scene_id=s.id "
             "and p.status='ok' and p.path is not null)"]
    if studio_ids:
        where.append("s.studio_id in (" + ",".join("?" * len(studio_ids)) + ")")
        params.extend(studio_ids)
    rows: list[dict] = []
    seen: set[str] = set()
    if names:
        placeholders = ",".join("?" * len(names))
        name_clause = (f"exists (select 1 from scene_performers sp join performers p on p.id=sp.performer_id "
                       f"where sp.scene_id=s.id and lower(p.name) in ({placeholders}))")
        where_with_names = where + [name_clause]
        params_with_names = params + [name.lower() for name in names]
        sql = ("select s.id as scene_id, s.studio_id as studio, s.title, s.url, s.date, "
               "s.models_json, s.all_actors_json from scenes s where " + " and ".join(where_with_names) +
               f" order by s.date desc limit {int(limit)}")
        for row in conn.execute(sql, params_with_names):
            seen.add(row["scene_id"])
            try:
                models = json.loads(row["models_json"] or "[]")
            except (TypeError, ValueError):
                models = []
            try:
                actors = json.loads(row["all_actors_json"] or "[]")
            except (TypeError, ValueError):
                actors = []
            rows.append({"scene_id": row["scene_id"], "studio": row["studio"],
                         "title": row["title"], "url": row["url"],
                         "models": models, "all_actors": actors})
    if len(rows) < 4:
        fallback_sql = ("select s.id as scene_id, s.studio_id as studio, s.title, s.url, s.date, "
                        "s.models_json, s.all_actors_json from scenes s where " + " and ".join(where) +
                        f" order by s.date desc limit {int(limit)}")
        for row in conn.execute(fallback_sql, params):
            if row["scene_id"] not in seen:
                seen.add(row["scene_id"])
                try:
                    models = json.loads(row["models_json"] or "[]")
                except (TypeError, ValueError):
                    models = []
                try:
                    actors = json.loads(row["all_actors_json"] or "[]")
                except (TypeError, ValueError):
                    actors = []
                rows.append({"scene_id": row["scene_id"], "studio": row["studio"],
                             "title": row["title"], "url": row["url"],
                             "models": models, "all_actors": actors})
                if len(rows) >= limit:
                    break
    return rows'''

new_candidate_scenes = '''def candidate_scenes(conn: sqlite3.Connection, names: list[str], studio_ids: list[str],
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
                     "models": models, "all_actors": actors})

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

    # 2. Multi-performer match priority
    clean_names = [n.lower().strip() for n in (names or []) if n and n.strip()]
    if len(clean_names) >= 2 and len(rows) < limit:
        placeholders = ",".join("?" * len(clean_names))
        multi_sql = (
            f"select sp.scene_id, count(distinct lower(p.name)) as hit_count "
            f"from scene_performers sp "
            f"join performers p on p.id = sp.performer_id "
            f"join scenes s on s.id = sp.scene_id "
            f"where lower(p.name) in ({placeholders}) "
            f"  and s.url is not null "
            f"  and exists (select 1 from previews pr where pr.scene_id=s.id and pr.status='ok') "
            f"group by sp.scene_id "
            f"having hit_count >= 2 "
            f"order by hit_count desc, s.date desc "
            f"limit {int(limit)}"
        )
        try:
            for r in conn.execute(multi_sql, clean_names):
                add_row(r["scene_id"])
                if len(rows) >= limit:
                    break
        except sqlite3.Error:
            pass

    # 3. Studio + single/all performers recall
    if clean_names and len(rows) < limit:
        placeholders = ",".join("?" * len(clean_names))
        where = ["s.url is not null",
                 "exists (select 1 from previews p where p.scene_id=s.id and p.status='ok' and p.path is not null)"]
        name_clause = (f"exists (select 1 from scene_performers sp join performers p on p.id=sp.performer_id "
                       f"where sp.scene_id=s.id and lower(p.name) in ({placeholders}))")

        # Preferred studio_ids first
        if studio_ids:
            st_placeholders = ",".join("?" * len(studio_ids))
            st_where = where + [name_clause, f"s.studio_id in ({st_placeholders})"]
            st_sql = f"select s.id from scenes s where {' and '.join(st_where)} order by s.date desc limit {int(limit)}"
            for r in conn.execute(st_sql, clean_names + studio_ids):
                add_row(r["id"])
                if len(rows) >= limit:
                    break

        # Broaden to all official catalog studios if still under limit
        if len(rows) < limit:
            all_where = where + [name_clause]
            all_sql = f"select s.id from scenes s where {' and '.join(all_where)} order by s.date desc limit {int(limit)}"
            for r in conn.execute(all_sql, clean_names):
                add_row(r["id"])
                if len(rows) >= limit:
                    break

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

    return rows'''

assert old_candidate_scenes in content, "old_candidate_scenes not found"
content = content.replace(old_candidate_scenes, new_candidate_scenes)

# 2. 升级 score_segment 中的 candidate_scenes 调用和发色打分
old_score_segment_head = '''    studio_ids = sorted(segment["studios"])
    blocklist = load_performer_blocklist()
    quality_excluded = 0
    rows = candidate_scenes(conn, names, studio_ids, max_candidates)'''

new_score_segment_head = '''    studio_ids = sorted(segment["studios"])
    blocklist = load_performer_blocklist()
    quality_excluded = 0
    segment_titles = sorted(set(segment.get("titles") or []) | set(titles or []))
    rows = candidate_scenes(conn, names, studio_ids, max_candidates, titles=segment_titles)'''

assert old_score_segment_head in content, "old_score_segment_head not found"
content = content.replace(old_score_segment_head, new_score_segment_head)

# 3. 在 score_segment 中添加发色提取和打分逻辑
old_prelim_loop = '''        studios = {row["studio"]} if row.get("studio") else set()
        brand_bonus = 0.1 if studio_ids and studios & set(studio_ids) else 0.0
        prelim.append({**row, "previews": previews, "features": features,
                       "name_hits": name_hits, "coverage": round(coverage, 4),
                       "title_overlap": round(title_overlap, 4),
                       "base_score": round(base + 0.1 * name_hits + 0.9 * coverage
                                           + 0.25 * title_overlap + brand_bonus, 4)})'''

new_prelim_loop = '''        studios = {row["studio"]} if row.get("studio") else set()
        brand_bonus = 0.1 if studio_ids and studios & set(studio_ids) else 0.0
        
        # Hair consistency check
        face_app_tuple = get_face_app()
        face_mod, face_app = face_app_tuple if face_app_tuple else (None, None)
        target_hairs = set()
        for f in segment["frames"][:3]:
            target_hairs |= get_hair_palette(ROOT / f, face_app, face_mod)
        cand_hairs = set()
        for p in previews:
            cand_hairs |= get_hair_palette(ROOT / p, face_app, face_mod)
        is_conflict, hair_delta, hair_reason = detect_hair_conflict(target_hairs, cand_hairs)

        prelim.append({**row, "previews": previews, "features": features,
                       "name_hits": name_hits, "coverage": round(coverage, 4),
                       "title_overlap": round(title_overlap, 4),
                       "hair_conflict": is_conflict, "hair_reason": hair_reason,
                       "base_score": round(base + 0.1 * name_hits + 0.9 * coverage
                                           + 0.25 * title_overlap + brand_bonus + hair_delta, 4)})'''

assert old_prelim_loop in content, "old_prelim_loop not found"
content = content.replace(old_prelim_loop, new_prelim_loop)

# 4. 候选元数据增加 hair 状态，并在 auto 判定中禁止 hair_conflict
old_auto_check = '''    auto = bool(top and len(names) >= 2 and top["coverage"] >= 0.65
                and top["score"] >= threshold
                and top.get("visual", {}).get("auto_confirm_eligible") is True
                and not rejected and not blocking
                and (not second or top["score"] - second["score"] >= margin))'''

new_auto_check = '''    auto = bool(top and len(names) >= 2 and top["coverage"] >= 0.65
                and top["score"] >= threshold
                and not top.get("hair_conflict")
                and top.get("visual", {}).get("auto_confirm_eligible") is True
                and not rejected and not blocking
                and (not second or top["score"] - second["score"] >= margin))'''

assert old_auto_check in content, "old_auto_check not found"
content = content.replace(old_auto_check, new_auto_check)

p.write_text(content, encoding="utf-8")
print("Successfully patched twitter-segment-match.py!")
