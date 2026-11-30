"""Retire full-cache backups referenced only by proven completed legacy runs.

The default writes a dry-run plan. --apply rechecks checksums before deletion.
Final evidence, audit, delta, manifest and uncompleted-run inputs are preserved.
"""
import argparse
import hashlib
import json
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUN = ROOT / "runs/workflow-migration-2026-10-12"


def load(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


def relative(p):
    resolved = p.resolve()
    if not resolved.is_relative_to(ROOT):
        raise ValueError("Outside project: " + str(p))
    return resolved.relative_to(ROOT).as_posix()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if (RUN / "completed-backup-cleanup-result.json").exists():
        raise RuntimeError("Cleanup already recorded; refusing to overwrite its audit")
    completed, protected = defaultdict(list), defaultdict(list)
    for pre in (ROOT / "reports").rglob("*-preflight.json"):
        try:
            data = load(pre)
            audit_file = pre.with_name(pre.name.replace("-preflight.json", "-audit.json"))
            audit = load(audit_file) if audit_file.exists() else {}
        except (ValueError, UnicodeError):
            continue
        terminal = audit.get("complete") is True
        for b in data.get("backups", []):
            if not isinstance(b, dict) or not isinstance(b.get("destination"), str):
                continue
            dest = (ROOT / b["destination"]).resolve()
            if not dest.is_relative_to(ROOT / "reports") or not dest.is_file():
                continue
            # Scope is full ledger backups, never image/source evidence.
            name = dest.name.lower()
            if not (".pre-" in name and any(name.startswith(x) for x in
                    ["drive-index", "hold-review-index", "twitter-found-proposals", "manual-resolution-overrides", "full-run.jsonl"])):
                continue
            (completed if terminal else protected)[dest].append({"preflight": relative(pre),
                "audit": relative(audit_file) if terminal else None, "recorded_sha256": b.get("sha256")})
    files = []
    for p, refs in sorted(completed.items(), key=lambda x: str(x[0])):
        if protected.get(p):
            continue
        sha = hashlib.sha256(p.read_bytes()).hexdigest()
        if any(r["recorded_sha256"] and r["recorded_sha256"].lower() != sha for r in refs):
            continue
        files.append({"path": relative(p), "bytes": p.stat().st_size, "sha256": sha,
                      "completed_runs": refs, "reason": "仅完成审计为true的旧事务引用；最终证据、差异和操作记录保留。"})
    # Do not delete an input currently used as an active cache or task evidence.
    project = load(ROOT / "state/project.json")
    active_paths = {str(v).replace("\\", "/") for v in project.get("paths", {}).values()}
    active_refs = set()
    for p in (ROOT / "state/tasks").glob("*.json"):
        active_refs.update(load(p).get("evidence_refs", []))
    files = [x for x in files if x["path"] not in active_paths and x["path"] not in active_refs]
    plan = {"count": len(files), "bytes": sum(x["bytes"] for x in files), "files": files,
            "protected_uncompleted_backups": len(protected), "cloud_access": False}
    RUN.mkdir(parents=True, exist_ok=True)
    (RUN / "completed-backup-cleanup-plan.json").write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.apply:
        existing = RUN / "completed-backup-cleanup-result.json"
        if existing.exists():
            raise RuntimeError("Cleanup already applied; do not replace the audit")
        for entry in files:
            p = (ROOT / entry["path"]).resolve()
            relative(p)
            if hashlib.sha256(p.read_bytes()).hexdigest() != entry["sha256"]:
                raise RuntimeError("Backup changed: " + entry["path"])
            p.unlink()
        existing.write_text(json.dumps({**plan, "applied": True, "historical_recovery_inputs_retired": True}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in plan.items() if k != "files"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
