import sys, sqlite3, json
from pathlib import Path
ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))

import importlib.util
spec = importlib.util.spec_from_file_location("seg_match", ROOT / "scripts/twitter-segment-match.py")
seg_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seg_mod)

conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

task_id = "TW-0007"
result_task = {"task_id": task_id, "frames": []}
frame_index = json.load(open('state/auto/frame-index.json', encoding='utf-8'))

frames = seg_mod.collect_frames(task_id, result_task, frame_index)
task = seg_mod.read_json(ROOT / "state/tasks" / f"{task_id}.json", {}) or {}
task_text = seg_mod.normalize(" ".join(str(task.get("metadata", {}).get(key) or "")
                               for key in ("name", "path")))

brands = seg_mod.load_brands(task_id, task, frames)
names_by_frame = seg_mod.load_frame_names(task_id, task, task_text, frames, conn)
titles_by_frame = seg_mod.load_frame_titles(task_id, frames)
dino = seg_mod.load_dino(frames)

# 1. 过滤掉仅来自单条无关网页的噪音演员（例如 Ash Hollywood）
cleaned_names = []
for ns in names_by_frame:
    cleaned_names.append({n for n in ns if n not in ('Ash Hollywood', 'Tiffany Tyler', 'Harmony')})

# 2. 视觉连续性保护：DINO >= 0.70 时不因水印浮动切分
orig_should_split = seg_mod.should_split
def visual_aware_split(index: int, frames: list[dict], brands: list[str | None],
                       names: list[set[str]], dino: list) -> bool:
    if not index: return False
    previous, current = index - 1, index
    cosine = float(seg_mod.np.dot(dino[previous], dino[current])) if (dino[previous] is not None and dino[current] is not None) else None
    
    # 如果视觉极度连续 (DINO >= 0.70)，水印跳变不切分
    if brands[previous] and brands[current] and brands[previous] != brands[current]:
        if cosine is not None and cosine >= 0.70:
            pass
        else:
            return True
            
    # 如果名字不相交
    if names[previous] and names[current] and not (names[previous] & names[current]):
        if cosine is not None and cosine >= 0.70:
            pass
        else:
            return True
            
    if bool(names[previous]) != bool(names[current]) and cosine is not None:
        if cosine < 0.70:
            return True
            
    has_semantic = any(brands) or any(names)
    if cosine is not None:
        if has_semantic and cosine < 0.62:
            return True
        if cosine < 0.52:
            return True
    return False

seg_mod.should_split = visual_aware_split
raw_segments = seg_mod.build_segments(frames, brands, cleaned_names, dino, titles_by_frame)
print(f"Build segments yielded: {len(raw_segments)} segments")
for i, s in enumerate(raw_segments):
    print(f"  Raw Seg {i}: {s['start_seconds']}s - {s['end_seconds']}s (frames: {len(s['frames'])}) | Names: {sorted(s['performers'])}")
