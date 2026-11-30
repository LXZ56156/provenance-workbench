"""Verify workflow migration without cloud access or cache writes."""
import csv
import hashlib
import json
import re
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUN = ROOT / "runs/workflow-migration-2026-10-12"


def load(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


def check(ok, message):
    if not ok:
        raise AssertionError(message)


def main():
    result, baseline = load(RUN / "migration-complete.json"), load(RUN / "baseline-integrity.json")
    for entry in baseline["cached_files"].values():
        check(hashlib.sha256((ROOT / entry["path"]).read_bytes()).hexdigest() == entry["sha256"], "Legacy cache changed: " + entry["path"])
    for name, entry in baseline["archived_original_docs"].items():
        check(hashlib.sha256((ROOT / "archive/legacy/docs" / name).read_bytes()).hexdigest() == entry["sha256"], "Original document changed: " + name)
    with (ROOT / "reports/execution-2026-10-05/hold-review-index.csv").open(encoding="utf-8-sig", newline="") as f:
        ledger = list(csv.DictReader(f))
    tasks = [load(p) for p in (ROOT / "state/tasks").glob("*.json")]
    members = [m["review_id"] for t in tasks for m in t["members"]]
    check(len(members) == len(set(members)) == len(ledger), "Missing or duplicate task membership")
    check(set(members) == {x["review_id"] for x in ledger}, "Ledger/task ID mismatch")
    tw_holds = [t for t in tasks if t["source_group"] == "TW" and t["status"] == "hold"]
    check(len(tw_holds) == result["summary"]["twitter_hold_sha1_groups"], "SHA group count mismatch")
    check(len({t["sha1"] for t in tw_holds}) == len(tw_holds), "Duplicate active SHA group")
    for t in tasks:
        check(t["state_verified_at"] is None, "Migration incorrectly claims remote verification")
        check(t["revision"] == 0 and "claim" not in t, "Migration changed active revision/lease")
        for ref in t["evidence_refs"]:
            check((ROOT / ref).is_file(), "Missing task evidence: " + ref)
    cleanup = load(RUN / "cleanup-result.json")
    for relative in cleanup["deleted"]:
        check(not (ROOT / relative).exists(), "Deleted snapshot still exists: " + relative)
    backup_cleanup = load(RUN / "completed-backup-cleanup-result.json")
    for entry in backup_cleanup["files"]:
        check(not (ROOT / entry["path"]).exists(), "Retired completed-run backup still exists: " + entry["path"])
    for entry in load(RUN / "script-archive.json")["scripts"]:
        check(not (ROOT / entry["source"]).exists(), "Retired script still active: " + entry["source"])
        check(hashlib.sha256((ROOT / entry["destination"]).read_bytes()).hexdigest() == entry["sha256"], "Archived script changed: " + entry["destination"])
    md_files = [ROOT / "README.md", ROOT / "AGENTS.md", *(ROOT / "docs").rglob("*.md")]
    for p in md_files:
        text = p.read_text(encoding="utf-8-sig")
        check(len(text.splitlines()) <= 150, "Active document too long: " + p.name)
        for target in re.findall(r"\]\(([^)]+)\)", text):
            if target.startswith(("http:", "https:", "#")):
                continue
            resolved = (p.parent / target.split("#")[0]).resolve()
            check(resolved.exists(), "Broken active Markdown link: " + target)
    summary = {"passed": True, "cloud_access": False, "legacy_cache_unchanged": True,
               "migrated_tasks": len(tasks), "ledger_members": len(members), "task_counts": dict(Counter(t["status"] for t in tasks)),
               "active_twitter_sha_groups": len(tw_holds), "deleted_root_snapshots": len(cleanup["deleted"]),
               "deleted_completed_run_backups": backup_cleanup["count"],
               "deleted_bytes": result["cleanup"]["delete_bytes"] + backup_cleanup["bytes"],
               "archived_scripts": len(load(RUN / "script-archive.json")["scripts"]),
               "active_documents_checked": len(md_files), "root_files": len([x for x in ROOT.iterdir() if x.is_file()])}
    (RUN / "verification.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
