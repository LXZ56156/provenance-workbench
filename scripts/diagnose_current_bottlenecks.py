import json
from collections import Counter

data = json.load(open('runs/twitter-match-current/results.json', encoding='utf-8'))
tasks = data.get('tasks', [])

print(f"Total tasks: {len(tasks)}")
stages = Counter(t.get('stage') for t in tasks)
print("Stages distribution:", dict(stages))

# 深入看 blocked_no_candidates
blocked = [t for t in tasks if t.get('stage') == 'blocked_no_candidates']
print(f"\n=== blocked_no_candidates 分析 (共 {len(blocked)} 项) ===")
for b in blocked[:10]:
    t_id = b.get('task_id')
    name = b.get('task_name') or "None"
    hints = b.get('actor_hints', [])
    auto_info = b.get('auto') or {}
    cands = b.get('candidates', [])
    print(f"[{t_id}] Name: {name[:55]}")
    print(f"       Hints: {hints[:3]} | Auto Reason: {auto_info.get('reason')} | Candidates count: {len(cands)}")

# 深入看 needs_review
needs_rev = [t for t in tasks if t.get('stage') == 'needs_review']
print(f"\n=== needs_review 顶级原因分析 (共 {len(needs_rev)} 项) ===")
reasons = Counter((t.get('reason') or (t.get('auto') or {}).get('reason')) for t in needs_rev)
for r, cnt in reasons.most_common(10):
    print(f"  {r}: {cnt}")
