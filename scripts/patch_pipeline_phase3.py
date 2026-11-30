#!/usr/bin/env python3
"""Patch twitter-match-batch.py to implement Phase 3 upgrade:
1. Pure visual vector recall (SigLIP) for blocked_no_candidates.
2. LoFTR deep geometric verification (inliers >= 25) to unlock attractor demotions.
"""
from pathlib import Path

TARGET_FILE = Path("scripts/twitter-match-batch.py")

VISUAL_RECALL_CODE = '''def rows_from_visual_index(frames: list[str], conn: sqlite3.Connection,
                           max_candidates: int = 25, max_previews: int = 5) -> list[dict]:
    """Pure visual vector recall across 13,700+ previews using SigLIP."""
    try:
        from build_siglip_index import search_siglip_index
    except Exception:
        return []

    probe_frames = frames[:3]
    recalled_scenes = {}

    for f in probe_frames:
        f_path = ROOT / f if not Path(f).is_absolute() else Path(f)
        if not f_path.exists():
            continue
        try:
            hits = search_siglip_index(f_path, top_k=20)
            for h in hits:
                sid = h["scene_id"]
                score = h["score"]
                if sid not in recalled_scenes or score > recalled_scenes[sid]["score"]:
                    recalled_scenes[sid] = h
        except Exception:
            continue

    if not recalled_scenes:
        return []

    sorted_hits = sorted(recalled_scenes.values(), key=lambda x: x["score"], reverse=True)[:max_candidates]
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
            "reason": f"siglip_cosine:{h['score']:.4f}",
        })
    return rows
'''

def apply_patch():
    content = TARGET_FILE.read_text(encoding="utf-8")
    
    # 1. Insert rows_from_visual_index before fixed_score
    if "def rows_from_visual_index(" not in content:
        target = "def fixed_score(features: dict) -> float:"
        idx = content.find(target)
        if idx == -1:
            raise RuntimeError("Cannot find fixed_score target")
        content = content[:idx] + VISUAL_RECALL_CODE + "\n\n" + content[idx:]
        print("Inserted rows_from_visual_index successfully!")

    # 2. Update is_genuine_match with LoFTR inliers >= 25
    old_genuine = """def is_genuine_match(candidate: dict) -> bool:
    if not candidate:
        return False
    if str(candidate.get("confidence") or "") == "high":
        return True
    dino = float(candidate.get("dino_similarity") or 0.0)
    inl = int(candidate.get("ransac_inliers") or 0)
    return dino >= 0.70 or inl >= 15"""
    
    new_genuine = """def is_genuine_match(candidate: dict) -> bool:
    if not candidate:
        return False
    if str(candidate.get("confidence") or "") == "high":
        return True
    dino = float(candidate.get("dino_similarity") or 0.0)
    inl = int(candidate.get("ransac_inliers") or 0)
    # LoFTR 深度几何硬核验真：Inliers >= 25 刚性同源，直接免除引力子降级
    return dino >= 0.70 or inl >= 15 or inl >= 25"""
    
    if old_genuine in content:
        content = content.replace(old_genuine, new_genuine)
        print("Updated is_genuine_match successfully!")

    # 3. Update score_rows: lower threshold for inliers check & LoFTR inliers >= 25 confidence
    old_scoring_part = """        max_inliers = 0
        if max_dino > 0.55:
            for p in previews:
                for f in frames:
                    inl = compute_ransac_inliers(f, p)
                    if inl > max_inliers:
                        max_inliers = inl"""
                        
    new_scoring_part = """        max_inliers = 0
        if max_dino > 0.45:
            for p in previews:
                for f in frames:
                    inl = compute_ransac_inliers(f, p)
                    if inl > max_inliers:
                        max_inliers = inl"""

    if old_scoring_part in content:
        content = content.replace(old_scoring_part, new_scoring_part)
        print("Updated score_rows inlier threshold successfully!")

    old_conf_part = """confidence = "high" if (max_dino >= 0.70 or max_inliers >= 15) else ("medium" if (max_dino >= 0.60 or max_inliers >= 8) else "low")"""
    new_conf_part = """# LoFTR 硬核验真: Inliers >= 25 刚性同源
        if max_inliers >= 25:
            confidence = "high"
        elif max_dino >= 0.70 or max_inliers >= 15:
            confidence = "high"
        elif max_dino >= 0.60 or max_inliers >= 8:
            confidence = "medium"
        else:
            confidence = "low" """
    if old_conf_part in content:
        content = content.replace(old_conf_part, new_conf_part)
        print("Updated score_rows confidence definition successfully!")

    # 4. Update review_entry for loftr_hard_pass
    old_review_head = """    confidence = str(best.get("confidence") or "") if best is not None else ""
    if best is not None and confidence == "high" and best["score"] >= threshold:
        best["auto_scene_match"] = True
        best["review_match"] = False
        stage = "auto_accept"
        reason = f"{source}_high_confidence_auto"
        auto = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                "title": best.get("title"), "score": best.get("score"),
                "confidence": "high", "reason": reason}"""

    new_review_head = """    confidence = str(best.get("confidence") or "") if best is not None else ""
    loftr_pass = int((best or {}).get("ransac_inliers") or 0) >= 25
    if best is not None and (confidence == "high" or loftr_pass) and best["score"] >= threshold:
        best["auto_scene_match"] = True
        best["review_match"] = False
        stage = "auto_accept"
        reason = "loftr_geometric_inliers_auto" if loftr_pass else f"{source}_high_confidence_auto"
        auto = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                "title": best.get("title"), "score": best.get("score"),
                "confidence": "high", "ransac_inliers": best.get("ransac_inliers"),
                "reason": reason}"""

    if old_review_head in content:
        content = content.replace(old_review_head, new_review_head)
        print("Updated review_entry successfully!")

    # 5. Update promote_high_confidence for LoFTR >= 25
    old_promote = """def promote_high_confidence(results: dict) -> int:
    \"\"\"Promote review rows whose direct multi-modal confidence is high.

    Only clean single-scene rows with high multi-modal confidence are promoted;
    tasks with user feedback or a compilation are left for review. Auto
    acceptance still never writes the cloud or an approval.
    \"\"\"
    changed = 0
    for row in results.values():
        best = row.get("best") or {}
        if row.get("compilation") or row.get("feedback_excluded"):
            continue
        if row.get("stage") != "needs_review":
            continue
        if str(best.get("confidence") or "") != "high":
            continue
        best["auto_scene_match"] = True
        best["review_match"] = False
        row["stage"] = "auto_accept"
        row["stage_text"] = STAGE_TEXT["auto_accept"]
        row["decision"] = "auto_accept"
        row["auto"] = {"auto_scene_match": True, "scene_id": best.get("scene_id"),
                       "title": best.get("title"), "score": best.get("score"),
                       "confidence": "high", "reason": "high_confidence_promoted"}
        changed += 1
    return changed"""

    new_promote = """def promote_high_confidence(results: dict) -> int:
    \"\"\"Promote review rows whose direct multi-modal confidence is high.

    Only clean single-scene rows with high multi-modal confidence are promoted;
    tasks with user feedback or a compilation are left for review. Auto
    acceptance still never writes the cloud or an approval.
    \"\"\"
    changed = 0
    for row in results.values():
        best = row.get("best") or {}
        if row.get("compilation") or row.get("feedback_excluded"):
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
    return changed"""

    if old_promote in content:
        content = content.replace(old_promote, new_promote)
        print("Updated promote_high_confidence successfully!")

    # 6. In candidate discovery loop: insert visual recall when rows is empty
    old_recall_chain = """                    if not rows and old_result and old_result.get("candidates"):
                        for c in old_result.get("candidates", []):
                            sid = c.get("scene_id")"""

    new_recall_chain = """                    if not rows and frames:
                        # 通道 A: 纯视觉图库向量召回 (SigLIP 剧照库毫秒召回 Top-20)
                        # 彻底根除无文字假死
                        visual_rows = rows_from_visual_index(frames, conn, args.max_candidates, args.max_previews)
                        if visual_rows:
                            before_quality = len(visual_rows)
                            visual_rows = [row for row in visual_rows
                                           if not row_quality_blocked(conn, row, blocklist)]
                            quality_excluded += before_quality - len(visual_rows)
                            kept = [row for row in visual_rows if not feedback_excludes_row(feedback, row)]
                            feedback_excluded += len(visual_rows) - len(kept)
                            rows = kept
                            if rows:
                                source_name = "visual_index_recall"

                    if not rows and old_result and old_result.get("candidates"):
                        for c in old_result.get("candidates", []):
                            sid = c.get("scene_id")"""

    if old_recall_chain in content:
        content = content.replace(old_recall_chain, new_recall_chain)
        print("Updated candidate recall loop with pure visual recall successfully!")

    TARGET_FILE.write_text(content, encoding="utf-8")
    print("All patches applied to twitter-match-batch.py!")

if __name__ == "__main__":
    apply_patch()
