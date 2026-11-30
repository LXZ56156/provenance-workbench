from pathlib import Path

p = Path("scripts/twitter-segment-match.py")
c = p.read_text(encoding="utf-8")

target = """        if previous_id and previous_id == current_id and (previous_strong and current_strong):
            previous["frames"].extend(segment["frames"])
            previous["end_seconds"] = segment["end_seconds"]
            previous["performers"] = sorted(set(previous.get("performers") or [])
                                             | set(segment.get("performers") or []))
            previous["studios"] = sorted(set(previous.get("studios") or [])
                                         | set(segment.get("studios") or []))
            previous["search_titles"] = sorted(set(previous.get("search_titles") or [])
                                               | set(segment.get("search_titles") or []))
            continue"""

replacement = """        if previous_id and previous_id == current_id and (previous_strong or current_strong or float((previous.get("match") or {}).get("score") or 0) >= 2.5):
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
            continue"""

assert target in c, "Target not found"
p.write_text(c.replace(target, replacement), encoding="utf-8")
print("Successfully updated merge_adjacent!")
