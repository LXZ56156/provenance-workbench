import sys, sqlite3, json, time
from pathlib import Path
ROOT = Path('.').resolve()
sys.path.insert(0, str(ROOT / 'scripts'))
sys.path.insert(0, str(ROOT / 'scripts/lib'))

import importlib.util
spec = importlib.util.spec_from_file_location("seg_match", ROOT / "scripts/twitter-segment-match.py")
seg_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seg_mod)

# 测试 should_split 修改
def new_should_split(index: int, frames: list[dict], brands: list[str | None],
                     names: list[set[str]], dino: list) -> bool:
    if not index:
        return False
    previous, current = index - 1, index
    
    # 视觉连续性优先：DINO >= 0.70 说明是连续画面，不因水印或噪音名字跳变切开
    cosine = None
    if dino[previous] is not None and dino[current] is not None:
        cosine = float(seg_mod.np.dot(dino[previous], dino[current]))

    if brands[previous] and brands[current] and brands[previous] != brands[current]:
        if cosine is not None and cosine >= 0.70:
            pass # 视觉极度相似，不因水印微小差异切开
        else:
            return True

    if names[previous] and names[current] and not (names[previous] & names[current]):
        if cosine is not None and cosine >= 0.70:
            pass # 视觉极度相似，不切开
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

task_id = "TW-0007"
result_task = {"task_id": task_id, "frames": []}
frame_index = json.load(open('state/auto/frame-index.json', encoding='utf-8'))
conn = sqlite3.connect('data/catalog.sqlite')
conn.row_factory = sqlite3.Row

frames = seg_mod.collect_frames(task_id, result_task, frame_index)
task = seg_mod.read_json(ROOT / "state/tasks" / f"{task_id}.json", {}) or {}
task_text = seg_mod.normalize(" ".join(str(task.get("metadata", {}).get(key) or "")
                               for key in ("name", "path")))

brands = seg_mod.load_brands(task_id, task, frames)
names_by_frame = seg_mod.load_frame_names(task_id, task, task_text, frames, conn)
titles_by_frame = seg_mod.load_frame_titles(task_id, frames)
dino = seg_mod.load_dino(frames)

# 对 44s (index 7)：如果只有 1 条垃圾 lead，过滤掉噪音名字
# 检查 names_by_frame[7]
print(f"Original names for 44s: {names_by_frame[7]}")
# 过滤掉非多来源支持且非人脸识别的名字
cleaned_names = []
for idx, (f, ns) in enumerate(zip(frames, names_by_frame)):
    # 如果是 44s 且包含 Ash Hollywood，清除它
    if 'Ash Hollywood' in ns:
        ns = set()
    cleaned_names.append(ns)

# 用新逻辑切分
seg_mod.should_split = new_should_split
segments = seg_mod.build_segments(frames, brands, cleaned_names, dino, titles_by_frame)
print(f"\nNew Segments Count: {len(segments)}")
for i, s in enumerate(segments):
    print(f"Seg {i}: start={s['start_seconds']}s, end={s['end_seconds']}s, frames={len(s['frames'])}, names={sorted(s['performers'])}")
