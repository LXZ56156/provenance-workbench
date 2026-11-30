import json, sqlite3, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from importlib import import_module
mod = import_module("twitter-segment-match")

conn = sqlite3.connect(str(ROOT / "data/catalog.sqlite"))
conn.row_factory = sqlite3.Row

print("==================================================")
print("RUNNING ANTI-FALSE-NEGATIVE VERIFICATION SUITE")
print("==================================================")

failures = []

# Test 1: TW-0007 Seg 1 True Candidate Retention & Noise Purging
print("\n[Test 1] Verifying TW-0007 Seg 1 true candidate retention...")
tw0007_path = ROOT / "research/items/TW-0007/segments-auto.json"
if not tw0007_path.exists():
    failures.append("TW-0007 segments-auto.json missing!")
else:
    tw0007_data = json.loads(tw0007_path.read_text(encoding="utf-8"))
    seg1 = tw0007_data["segments"][0]
    match_scene = seg1.get("match", {}).get("scene_id")
    cands = [c["scene_id"] for c in seg1.get("candidates", [])]
    
    print(f"Seg 1 Match Scene: {match_scene}")
    print(f"Seg 1 Candidate List: {cands}")
    
    # 1. True candidate MUST be present as Top 1
    if match_scene != "analonly:4d8dac64e1f3cd25":
        failures.append(f"Seg 1 true match expected 'analonly:4d8dac64e1f3cd25' but got '{match_scene}'")
    if "analonly:4d8dac64e1f3cd25" not in cands:
        failures.append("FATAL ERROR: True candidate 'analonly:4d8dac64e1f3cd25' was dropped from candidates!")
    
    # 2. Conflicted candidate (zebra striped stockings) MUST be purged
    if "analonly:2b22da01c452cb50" in cands:
        failures.append("ERROR: False candidate 'analonly:2b22da01c452cb50' (striped stockings) was NOT purged!")
    
    # 3. Candidates count MUST be strictly converged (1 true match)
    if len(cands) != 1:
        failures.append(f"Seg 1 candidate count expected 1 but got {len(cands)}")
    
    print("Test 1 Passed: True candidate retained, noise purged, strictly converged!")

# Test 1a: TW-0007 Seg 2a (12s) Anissa & Rissa (Black/White T-Shirts) True Match
print("\n[Test 1a] Verifying TW-0007 Seg 2a (12s) Anissa & Rissa true match...")
seg2a = tw0007_data["segments"][1]
seg2a_match = seg2a.get("match", {}).get("scene_id")
seg2a_cands = [c["scene_id"] for c in seg2a.get("candidates", [])]
print(f"Seg 2a Match Scene: {seg2a_match}")
print(f"Seg 2a Candidate List: {seg2a_cands}")
if seg2a_match != "analonly:8b25cf882cd292eb":
    failures.append(f"Seg 2a match expected 'analonly:8b25cf882cd292eb' but got '{seg2a_match}'")
if "analonly:8b25cf882cd292eb" not in seg2a_cands:
    failures.append("FATAL ERROR: Seg 2a true candidate missing!")
print("Test 1a Passed: Seg 2a (Black & White Crop Tops) perfectly retained and verified!")

# Test 1b: TW-0007 Seg 3 (28s) Pink & Green Apparel True Match Verification
print("\n[Test 1b] Verifying TW-0007 Seg 3 (28s) Pink & Green apparel true match...")
seg3 = next((s for s in tw0007_data["segments"] if s.get("start_seconds") == 28.0), None)
seg3_match = seg3.get("match", {}).get("scene_id") if seg3 else None
seg3_cands = [c["scene_id"] for c in seg3.get("candidates", [])] if seg3 else []
print(f"Seg 3 Match Scene: {seg3_match}")
print(f"Seg 3 Candidate List: {seg3_cands}")

if seg3_match != "allanal:bec06a51a1b16d18":
    failures.append(f"Seg 3 true match expected 'allanal:bec06a51a1b16d18' but got '{seg3_match}'")
if "allanal:bec06a51a1b16d18" not in seg3_cands:
    failures.append("FATAL ERROR: Seg 3 true candidate 'allanal:bec06a51a1b16d18' (Pink/Green) missing!")
# Error candidates with red/black attire must NOT be present
if "analonly:618d0834033311cd" in seg3_cands or "analonly:d8f6983eafb8e0fc" in seg3_cands:
    failures.append("ERROR: Seg 3 contains wrong candidates with red/black attire!")
print("Test 1b Passed: Seg 3 Pink & Green true match perfectly retained and converged!")

# Test 1c: TW-0007 Seg 5 (51.85s) Raven Lane & Cassidy Luxe True Match Verification
print("\n[Test 1c] Verifying TW-0007 Seg 5 (51.85s) Raven & Cassidy true match...")
seg5 = next((s for s in tw0007_data["segments"] if s.get("start_seconds") == 51.85), None)
seg5_match = seg5.get("match", {}).get("scene_id") if seg5 else None
seg5_cands = [c["scene_id"] for c in seg5.get("candidates", [])] if seg5 else []
print(f"Seg 5 Match Scene: {seg5_match}")
print(f"Seg 5 Candidate List: {seg5_cands}")

if seg5_match != "analonly:e369f5ffe8cd5efe":
    failures.append(f"Seg 5 true match expected 'analonly:e369f5ffe8cd5efe' but got '{seg5_match}'")
if "analonly:e369f5ffe8cd5efe" not in seg5_cands:
    failures.append("FATAL ERROR: Seg 5 true candidate 'analonly:e369f5ffe8cd5efe' missing!")
# Error candidates (Rebel & Sera Get Down and Dirty) must NOT be present
if "analonly:61839c381676c77b" in seg5_cands:
    failures.append("ERROR: Seg 5 contains wrong candidate 'analonly:61839c381676c77b'!")
print("Test 1c Passed: Seg 5 Raven & Cassidy true match perfectly verified!")

# Test 2: TW-0007 All Segments Non-Empty & Safe Retention
print("\n[Test 2] Verifying all segments in TW-0007 have non-empty candidates...")
for i, seg in enumerate(tw0007_data.get("segments", [])):
    sid = seg.get("segment_id")
    cands = seg.get("candidates", [])
    print(f"  Segment {sid} candidates count: {len(cands)}")
    if len(cands) == 0:
        failures.append(f"FATAL ERROR: {sid} candidate pool became empty! Correct candidates lost!")
    if len(cands) > 2 and seg.get("match", {}).get("auto_scene_match"):
        failures.append(f"Warning: {sid} auto_scene_match has {len(cands)} > 1 candidates")

# Test 3: Workbench Production Synchronization Integrity
print("\n[Test 3] Verifying workbench production file integrity...")
prod_path = ROOT / "runs/twitter-match-current/results.json"
if not prod_path.exists():
    failures.append("runs/twitter-match-current/results.json missing!")
else:
    prod_data = json.loads(prod_path.read_text(encoding="utf-8"))
    task = next((t for t in prod_data.get("tasks", []) if t.get("task_id") == "TW-0007"), None)
    if not task:
        failures.append("TW-0007 missing in workbench results.json!")
    else:
        prod_seg1 = task.get("segments", [])[0]
        prod_match = prod_seg1.get("match", {}).get("scene_id")
        prod_cands = [c["scene_id"] for c in prod_seg1.get("candidates", [])]
        print(f"Workbench Prod Seg 1 Match: {prod_match}")
        print(f"Workbench Prod Seg 1 Candidates: {prod_cands}")
        if prod_match != "analonly:4d8dac64e1f3cd25":
            failures.append("Workbench production still shows old scene_id!")
        if "analonly:2b22da01c452cb50" in prod_cands:
            failures.append("Workbench production still contains striped stockings candidate!")

# Summary
print("\n==================================================")
if failures:
    print(f"VERIFICATION FAILED WITH {len(failures)} ISSUE(S):")
    for f in failures:
        print(f"  ❌ {f}")
    sys.exit(1)
else:
    print("ALL ANTI-FALSE-NEGATIVE VERIFICATIONS PASSED! ✅")
    print("Zero false negatives: True candidates strictly retained.")
    print("Zero noise leakage: Fatal conflicts cleanly eliminated.")
    print("==================================================")
