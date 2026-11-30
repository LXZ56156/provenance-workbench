with open("scripts/twitter-segment-match.py", "r", encoding="utf-8") as f:
    text = f.read()

# 1. Update should_split to detect outfit changes
split_target = '''    has_semantic = any(brands) or any(names)
    if dino[previous] is not None and dino[current] is not None:
        cosine = float(np.dot(dino[previous], dino[current]))
        if has_semantic and cosine < 0.62:
            return True
        # Visual change without semantic hints: a major scene transition (dino < 0.52)
        # represents distinct footage spliced into a compilation.
        if cosine < 0.52:
            return True
    return False'''

split_replacement = '''    has_semantic = any(brands) or any(names)
    if dino[previous] is not None and dino[current] is not None:
        cosine = float(np.dot(dino[previous], dino[current]))
        if has_semantic and cosine < 0.62:
            return True
        # Visual change without semantic hints: a major scene transition (dino < 0.52)
        # represents distinct footage spliced into a compilation.
        if cosine < 0.52:
            return True
        # Detect outfit transitions (color histogram shifts across scene cuts)
        try:
            from lib.visual_match_features import pair_outfit_hsv
            sim = pair_outfit_hsv(ROOT / frames[previous]["path"], ROOT / frames[current]["path"])
            if sim < 1.60 and cosine < 0.82:
                return True
        except Exception:
            pass
    return False'''

if split_target not in text:
    split_target = split_target.replace("\n", "\r\n")
    split_replacement = split_replacement.replace("\n", "\r\n")

assert split_target in text, "split_target not found!"
text = text.replace(split_target, split_replacement)

# 2. Update merge_adjacent to prevent merging distinct outfit segments
merge_target = '''        # Only merge if BOTH adjacent segments are strongly confirmed to the exact same scene.
        # Fallback or weak leads must never aggregate visually distinct compilation footage.
        if previous_id and previous_id == current_id and (previous_strong or current_strong or float((previous.get("match") or {}).get("score") or 0) >= 2.5):'''

merge_replacement = '''        # Only merge if BOTH adjacent segments are strongly confirmed to the exact same scene
        # and wear consistent outfits. Fallback or weak leads must never aggregate distinct footage.
        outfit_consistent = True
        try:
            from lib.visual_match_features import pair_outfit_hsv
            if pair_outfit_hsv(ROOT / previous["frames"][-1], ROOT / segment["frames"][0]) < 1.60:
                outfit_consistent = False
        except Exception:
            pass
        if previous_id and previous_id == current_id and outfit_consistent and (previous_strong or current_strong or float((previous.get("match") or {}).get("score") or 0) >= 2.5):'''

if merge_target not in text:
    merge_target = merge_target.replace("\n", "\r\n")
    merge_replacement = merge_replacement.replace("\n", "\r\n")

assert merge_target in text, "merge_target not found!"
text = text.replace(merge_target, merge_replacement)

with open("scripts/twitter-segment-match.py", "w", encoding="utf-8") as f:
    f.write(text)

print("Successfully patched should_split and merge_adjacent with outfit continuity guard!")
