from pathlib import Path

p = Path("scripts/twitter-segment-match.py")
content = p.read_text(encoding="utf-8")

# 1. 恢复 prelim 循环，发色移到 scored[:12]
old_part = '''        # Hair consistency check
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

new_part = '''        prelim.append({**row, "previews": previews, "features": features,
                       "name_hits": name_hits, "coverage": round(coverage, 4),
                       "title_overlap": round(title_overlap, 4),
                       "base_score": round(base + 0.1 * name_hits + 0.9 * coverage
                                           + 0.25 * title_overlap + brand_bonus, 4)})'''

assert old_part in content, "old_part not found"
content = content.replace(old_part, new_part)

# 2. 在 prelim[:12] 循环中加入发色和几何比对
old_scored_loop = '''    for row in prelim[:12]:
        try:
            visual = compare_visual(
                [ROOT / frame for frame in segment["frames"][:3]],
                [ROOT / preview for preview in row["previews"][:3]])
        except Exception:  # noqa: BLE001 - a candidate with failed geometry stays reviewable
            visual = {"signals": {}, "score": 0, "auto_confirm_eligible": False}
        geometry = float(visual.get("score") or 0)
        score = row["base_score"] + min(1.2, 0.003 * geometry)
        scored.append({**row, "visual": visual, "score": round(score, 4)})'''

new_scored_loop = '''    face_app_tuple = get_face_app()
    face_mod, face_app = face_app_tuple if face_app_tuple else (None, None)
    target_hairs = set()
    for f in segment["frames"][:3]:
        target_hairs |= get_hair_palette(ROOT / f, face_app, face_mod)

    for row in prelim[:12]:
        cand_hairs = set()
        for p in row["previews"][:3]:
            cand_hairs |= get_hair_palette(ROOT / p, face_app, face_mod)
        is_conflict, hair_delta, hair_reason = detect_hair_conflict(target_hairs, cand_hairs)

        try:
            visual = compare_visual(
                [ROOT / frame for frame in segment["frames"][:3]],
                [ROOT / preview for preview in row["previews"][:3]])
        except Exception:  # noqa: BLE001 - a candidate with failed geometry stays reviewable
            visual = {"signals": {}, "score": 0, "auto_confirm_eligible": False}
        geometry = float(visual.get("score") or 0)
        
        # Geometry bonus + Hair consistency delta
        score = row["base_score"] + min(1.2, 0.003 * geometry) + hair_delta
        scored.append({**row, "visual": visual, "score": round(score, 4),
                       "hair_conflict": is_conflict, "hair_reason": hair_reason,
                       "target_hairs": sorted(target_hairs), "cand_hairs": sorted(cand_hairs)})'''

assert old_scored_loop in content, "old_scored_loop not found"
content = content.replace(old_scored_loop, new_scored_loop)

p.write_text(content, encoding="utf-8")
print("Successfully optimized hair checking placement!")
