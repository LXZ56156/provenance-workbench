"""One-time, auditable migration of legacy workflow documents and task caches.

No cloud calls. Dry-run inventory is the default; --apply performs local migration.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import shutil
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUN_ID = "workflow-migration-2026-10-12"
BASE_DOCS = ["EXECUTION_PROGRESS.md", "TASK_HANDOFF_2026-10-09.md",
             "TWITTER_SOURCE_RESEARCH_WORKFLOW.md", "SCAN_PLAN.md", "ORGANIZATION_PLAN.md"]
CACHES = {"drive_index": "reports/drive-index.csv",
          "hold_index": "reports/execution-2026-10-05/hold-review-index.csv",
          "proposals": "reports/execution-2026-10-05/twitter-found-proposals.csv",
          "central_log": "reports/execution-2026-10-05/full-run.jsonl"}
CORE_SCRIPTS = {"pikpak_build_twitter_research_queue.mjs", "pikpak_prepare_twitter_archive.mjs",
                "pikpak_finalize_twitter_archive.mjs", "workflow.mjs", "migrate_workflow.py",
                "verify_workflow.py", "inspect_cloud_snapshot.py"}
SNAPSHOT = re.compile(r"^(EXECUTION_PROGRESS|TASK_HANDOFF_2026-10-09|TWITTER_SOURCE_RESEARCH_WORKFLOW|SCAN_PLAN|AGENTS)(?:\.md)?\.(?:pre|partial)[-.]")


def digest(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def safe(p: Path) -> Path:
    resolved = p.resolve()
    if not resolved.is_relative_to(ROOT):
        raise ValueError(f"Path outside workspace: {p}")
    return resolved


def relative(p: Path) -> str:
    return safe(p).relative_to(ROOT).as_posix()


def write_json(p: Path, data) -> None:
    safe(p).parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".migration.tmp")
    with tmp.open("x", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write("\n")
    tmp.replace(p)


def read_csv(p: Path) -> list[dict]:
    with p.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def source_doc(name: str) -> Path:
    archived = ROOT / "archive/legacy/docs" / name
    return archived if archived.exists() else ROOT / name


def direct_evidence(entry: dict) -> bool:
    name = Path(entry["path"]).name.lower()
    return (Path(name).suffix in {".md", ".json", ".jsonl"}
            and entry["bytes"] <= 262144
            and not any(tag in name for tag in [".pre-", "pre-finalization", ".partial-", ".preview-", "backup-integrity", "full-run.jsonl", "drive-index"]))


def cleanup_inventory() -> list[dict]:
    """Only retire local root documentation snapshots, preserving missing text.

    JSON preflight references for runs without a successful final audit protect
    exact backup bytes. Historical, completed-run references become sealed audit
    references rather than executable recovery inputs.
    """
    snapshots = sorted(p for p in ROOT.iterdir() if p.is_file() and SNAPSHOT.match(p.name))
    by_name = {p.name: p for p in snapshots}
    protected: dict[str, list[str]] = defaultdict(list)
    terminal: dict[str, list[str]] = defaultdict(list)
    for p in (ROOT / "reports").rglob("*-preflight.json"):
        if p.stat().st_size > 2_000_000:
            continue
        try:
            data = json.loads(p.read_text(encoding="utf-8-sig"))
        except (ValueError, UnicodeError):
            continue
        audit_path = p.with_name(p.name.replace("-preflight.json", "-audit.json"))
        finished = False
        if audit_path.exists():
            try:
                audit = json.loads(audit_path.read_text(encoding="utf-8-sig"))
                finished = audit.get("complete") is True
            except (ValueError, UnicodeError):
                pass
        for backup in data.get("backups", []):
            if not isinstance(backup, dict):
                continue
            name = str(backup.get("destination", "")).replace("\\", "/").rsplit("/", 1)[-1]
            if name in by_name:
                (terminal if finished else protected)[name].append(relative(p))
    known_lines: set[str] = set()
    for name in BASE_DOCS + ["AGENTS.md"]:
        p = source_doc(name)
        if p.exists():
            known_lines.update(p.read_text(encoding="utf-8-sig").splitlines())
    result = []
    for p in snapshots:
        raw = p.read_bytes()
        try:
            lines = raw.decode("utf-8-sig").splitlines()
            unique = list(dict.fromkeys(line for line in lines if line.strip() and line not in known_lines))
        except UnicodeError:
            unique = None
        keep = bool(protected[p.name]) or unique is None
        result.append({"path": relative(p), "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                       "action": "retain_recovery" if keep else "delete_snapshot",
                       "reason": "未证明完成的预检仍引用此备份" if protected[p.name] else
                                 "无法读取的原始材料" if unique is None else
                                 "被当前原文覆盖；差异文本另行留存后淘汰全量副本",
                       "protected_by": protected[p.name], "terminal_references": terminal[p.name],
                       "delta_path": f"archive/legacy/snapshot-deltas/{p.name}.json" if unique else None,
                       "unique_lines": unique or []})
    return result


def migrate_tasks(run: Path) -> dict:
    state_dir = ROOT / "state/tasks"
    if state_dir.exists() and any(state_dir.glob("*.json")):
        raise RuntimeError("Task migration already exists; refusing to overwrite current state")
    holds = read_csv(ROOT / CACHES["hold_index"])
    proposals = {r["file_id"]: r for r in read_csv(ROOT / CACHES["proposals"])}
    index = read_csv(ROOT / CACHES["drive_index"])
    index_by_id = {r["id"]: r for r in index}
    if len(index_by_id) != len(index):
        raise RuntimeError("Duplicate drive cache IDs")
    queue_path = ROOT / "reports/execution-2026-10-12/twitter-research-queue-wave1240-current.json"
    queue = json.loads(queue_path.read_text(encoding="utf-8-sig"))
    hold_by_review = {r["review_id"]: r for r in holds}
    claimed = set()
    tasks = []
    for group in queue["groups"]:
        ids = [f["reviewId"] for f in group["files"]]
        if any(hold_by_review[i]["current_review_status"] != "hold" for i in ids):
            raise RuntimeError("Queue snapshot does not match hold ledger")
        claimed.update(ids)
        tasks.append((group["canonicalResearchId"], [hold_by_review[i] for i in ids], group))
    for row in holds:
        if row["review_id"] not in claimed:
            tasks.append((row["review_id"], [row], None))
    all_files: dict[str, list[dict]] = defaultdict(list)
    for p in (ROOT / "reports").rglob("*"):
        if not p.is_file() or p.suffix.lower() not in {".json", ".md", ".jsonl", ".csv"}:
            continue
        ids = {"TW-" + m for m in re.findall(r"(?i)(?:tw-?)(\d{4})(?!\d)", p.name)}
        wave_match = re.search(r"(?i)wave(\d+)", p.name)
        entry = {"path": relative(p), "bytes": p.stat().st_size,
                 "wave": int(wave_match.group(1)) if wave_match else 0}
        for item in ids:
            all_files[item].append(entry)
    status_counts = Counter()
    task_records = []
    now = datetime.now(timezone.utc).isoformat()
    for task_id, rows, group in tasks:
        first = rows[0]
        cached = index_by_id.get(first["file_id"], {})
        original = first["current_review_status"]
        held = original == "hold"
        action = group["nextAction"] if group else "inventory_review" if held else None
        related = {entry["path"]: entry for row in rows for entry in all_files.get(row["review_id"], [])}
        evidence = sorted(related.values(), key=lambda x: (-x["wave"], x["path"]))
        refs = [x["path"] for x in evidence if direct_evidence(x)][:12]
        metadata = {k: cached.get(k) for k in ["name", "duration_seconds", "width", "height", "size_bytes"]}
        metadata["status_url"] = proposals.get(first["file_id"], {}).get("status_url") or first.get("tweet_url") or None
        task = {"schema_version": 1, "task_id": task_id, "revision": 0,
                "status": "hold" if held else "complete", "next_action": action,
                "blocker": action if action and action.startswith("blocked_") else None,
                "resume_condition": "复核本项最新证据并确认阻断已解除" if action and action.startswith("blocked_") else None,
                "evidence_refs": refs, "source_group": first["source_group"],
                "sha1": cached.get("hash") or (group or {}).get("sha1"),
                "members": [{"review_id": row["review_id"], "file_id": row["file_id"],
                             "path": row.get("current_path") or row["path"]} for row in rows],
                "metadata": metadata, "state_verified_at": None, "updated_at": now,
                "migration": {"source": CACHES["hold_index"], "queue_snapshot": relative(queue_path) if group else None,
                              "original_review_status": original, "needs_review": held,
                              "note": "历史缓存迁移，未进行新云盘实查；动作来自既有队列，不表示该步骤已验证。"}}
        write_json(ROOT / "state/tasks" / f"{task_id}.json", task)
        write_json(ROOT / "research/items" / task_id / "index.json",
                   {"task_id": task_id, "members": [r["review_id"] for r in rows],
                    "evidence": evidence, "summary_refs": refs})
        status_counts[task["status"]] += 1
        task_records.append({"task_id": task_id, "status": task["status"], "source_group": first["source_group"],
                             "next_action": action, "members": len(rows)})
    summary = {"migrated_at": now, "phase": "workflow_optimization", "remote_verified_at": None,
               "cache_counts": {"drive_index_rows": len(index), "legacy_review_rows": len(holds),
                                "twitter_found_files": sum(r["entry_type"] == "file" and r["path"].startswith("My Twitter/found/") for r in index),
                                "twitter_hold_files": sum(r["source_group"] == "TW" and r["current_review_status"] == "hold" for r in holds),
                                "all_hold_files": sum(r["current_review_status"] == "hold" for r in holds)},
               "task_counts": dict(status_counts), "twitter_hold_sha1_groups": len(queue["groups"]),
               "counts_are_historical_cache": True,
               "next_step": "验收工作流后，完整实查 My Pack 与云盘根目录，再生成差异和归档任务。"}
    write_json(ROOT / "state/migration-summary.json", summary)
    write_json(ROOT / "state/project.json", {"schema_version": 1, "phase": "workflow_optimization",
               "timezone": "Asia/Shanghai", "paths": CACHES, "parallel_workers": 3,
               "twitter_paused": True, "legacy_queue_snapshot": relative(queue_path),
               "cache_verified_at": None, "pending_cloud_recovery": [],
               "phase_order": ["workflow_optimization", "organization", "twitter"]})
    write_json(run / "task-migration.json", {"summary": summary, "tasks": task_records})
    return summary


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--finish", action="store_true")
    parser.add_argument("--refresh-indexes", action="store_true")
    args = parser.parse_args()
    run = ROOT / "runs" / RUN_ID
    if args.refresh_indexes:
        refresh_indexes()
        return
    if args.finish:
        if (run / "baseline-integrity.json").exists():
            raise RuntimeError("Migration finish already recorded; refusing to overwrite its baseline")
        finish_migration(run)
        return
    if (run / "migration-complete.json").exists():
        raise RuntimeError("Migration completed; use the workflow CLI, do not replace migration audits")
    inventory = cleanup_inventory()
    compact = [{k: v for k, v in item.items() if k != "unique_lines"} for item in inventory]
    summary = {"root_snapshots": len(inventory), "actions": dict(Counter(x["action"] for x in inventory)),
               "delete_bytes": sum(x["bytes"] for x in inventory if x["action"] == "delete_snapshot"),
               "deltas_retained": sum(bool(x["delta_path"]) for x in inventory), "cloud_calls": 0}
    write_json(run / "cleanup-plan.json", {"run_id": RUN_ID, "summary": summary, "files": compact})
    if not args.apply:
        print(json.dumps(summary, ensure_ascii=False))
        return
    if (run / "migration-complete.json").exists():
        raise RuntimeError("Migration already completed")
    for name in BASE_DOCS:
        src, dst = ROOT / name, ROOT / "archive/legacy/docs" / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not dst.exists():
            shutil.copy2(src, dst)
        if digest(src) != digest(dst):
            raise RuntimeError(f"Legacy baseline mismatch: {name}")
    migrated = migrate_tasks(run)
    archived_scripts = []
    for src in sorted((ROOT / "scripts").iterdir()):
        if not src.is_file() or src.name in CORE_SCRIPTS:
            continue
        dst = safe(ROOT / "archive/legacy/scripts" / src.name)
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.exists():
            raise RuntimeError(f"Archive destination exists: {dst}")
        entry = {"source": relative(src), "destination": relative(dst), "bytes": src.stat().st_size, "sha256": digest(src)}
        src.replace(dst)
        archived_scripts.append(entry)
    write_json(run / "script-archive.json", {"scripts": archived_scripts, "legacy_execution_retired": True})
    deleted = []
    for item in inventory:
        if item["action"] != "delete_snapshot":
            continue
        src = safe(ROOT / item["path"])
        if digest(src) != item["sha256"]:
            raise RuntimeError(f"Snapshot changed during migration: {src.name}")
        if item["delta_path"]:
            write_json(ROOT / item["delta_path"], {"original_path": item["path"], "original_sha256": item["sha256"],
                       "relative_to": [f"archive/legacy/docs/{n}" for n in BASE_DOCS],
                       "lines_only_in_snapshot": item["unique_lines"],
                       "purpose": "保留历史修订差异；非可执行事务恢复备份。"})
        src.unlink()
        deleted.append(item["path"])
    write_json(run / "cleanup-result.json", {"run_id": RUN_ID, "summary": summary, "deleted": deleted,
               "retained_recovery": [x["path"] for x in inventory if x["action"] != "delete_snapshot"],
               "terminal_backup_references_retired": True,
               "note": "已完成旧事务保留最终证据与备份哈希；被删除的全量文档备份不再用于重放旧操作。"})
    write_json(run / "migration-complete.json", {"complete": True, "summary": migrated,
               "cleanup": summary, "archived_scripts": len(archived_scripts), "cloud_calls": 0})
    print(json.dumps({"complete": True, "summary": migrated, "cleanup": summary,
                      "archived_scripts": len(archived_scripts)}, ensure_ascii=False))


def finish_migration(run: Path) -> None:
    result = json.loads((run / "migration-complete.json").read_text(encoding="utf-8"))
    counts = result["summary"]["cache_counts"]
    progress = "\n".join([
        "# 当前执行摘要", "", "阶段：workflow_optimization（第一阶段验收中）", "",
        "- 文档与任务状态已迁移；My Twitter 暂停。",
        f"- 历史缓存：索引 {counts['drive_index_rows']:,} 行，found {counts['twitter_found_files']}，Twitter hold {counts['twitter_hold_files']}，总 hold {counts['all_hold_files']}。",
        "- 上述计数和既有完成结论尚未经过本次云盘实查。",
        "- 下一步：完成工具验收后，实查 My Pack 与云盘根目录。", "",
        "入口：[README](README.md) · [当前配置](state/project.json) · [迁移结果](runs/" + RUN_ID + "/migration-complete.json)",
        "任务查询：`node scripts/workflow.mjs status <ID>`。历史仅按条目检索。", ""])
    aliases = {
        "EXECUTION_PROGRESS.md": progress,
        "TASK_HANDOFF_2026-10-09.md": "# 当前恢复入口\n\n读取 [工作入口](README.md)、[当前阶段](state/project.json)，按任务 ID 查询状态。\n\n历史恢复点保存在 [原交接](archive/legacy/docs/TASK_HANDOFF_2026-10-09.md)，仅为追查具体问题读取。\n\n当前未开始本次云盘实查；My Twitter 暂停。\n",
        "TWITTER_SOURCE_RESEARCH_WORKFLOW.md": "# 研究流程入口\n\n日常执行使用 [短研究流程](docs/workflows/research.md)、[并行流程](docs/workflows/parallel.md) 和 [搜图流程](docs/workflows/image-search.md)。\n\n当前阶段由 [项目状态](state/project.json) 决定。旧逐站记录与原流程在 [历史原文](archive/legacy/docs/TWITTER_SOURCE_RESEARCH_WORKFLOW.md)，按需检索。\n",
        "SCAN_PLAN.md": "# 范围与命名入口\n\n当前实查、排除范围与命名规则见 [整理流程](docs/workflows/organization.md)。历史数字不作为当前事实。\n\n[原范围方案](archive/legacy/docs/SCAN_PLAN.md) 留存作为迁移依据。\n",
        "ORGANIZATION_PLAN.md": "# 整理入口\n\n以本次云盘实查为准。执行 [整理流程](docs/workflows/organization.md)，先完成 My Pack 和云盘根目录，再进入 Twitter 阶段。\n\n[原整理方案](archive/legacy/docs/ORGANIZATION_PLAN.md) 保留历史证据与旧决策，不将其中‘已完成’直接视为当前事实。\n",
    }
    for name, text in aliases.items():
        p = ROOT / name
        tmp = p.with_name(p.name + ".migration.tmp")
        tmp.write_text(text, encoding="utf-8", newline="\n")
        tmp.replace(p)
    archived_readme = """# 历史材料索引

此目录仅为历史问题检索；启动不要全文读取。

- `legacy/docs/`：五份迁移前原始文档，历史数字不作为当前事实。
- `legacy/scripts/`：旧脚本原文，已退出日常执行；不可直接重放旧云盘操作。
- `legacy/snapshot-deltas/`：旧文档快照的独有修订文字，非事务恢复备份。
- 历史报告仍在原 `reports/execution-*/` 路径；按 `research/items/<ID>/index.json` 定位。
- 本次删留与脚本移动清单见 `runs/workflow-migration-2026-10-12/`。

已完成旧事务的全量文档快照已淘汰，原 SHA-256 与差异仍有记录；引用这些快照的历史报告属于已封存审计，不能直接作为可重跑输入。
"""
    (ROOT / "archive/README.md").write_text(archived_readme, encoding="utf-8", newline="\n")
    baseline = {"cached_files": {k: {"path": v, "sha256": digest(ROOT / v), "bytes": (ROOT / v).stat().st_size} for k, v in CACHES.items()},
                "archived_original_docs": {n: {"sha256": digest(source_doc(n)), "bytes": source_doc(n).stat().st_size} for n in BASE_DOCS},
                "cloud_writes": 0}
    write_json(run / "baseline-integrity.json", baseline)
    print(json.dumps({"complete": True, "root_aliases": len(aliases), "baseline_files": len(CACHES)}, ensure_ascii=False))


def refresh_indexes() -> None:
    project = json.loads((ROOT / "state/project.json").read_text(encoding="utf-8"))
    if project["phase"] != "workflow_optimization":
        raise RuntimeError("Migration indexes can only be normalized before work resumes")
    count = 0
    for p in (ROOT / "research/items").glob("*/index.json"):
        data = json.loads(p.read_text(encoding="utf-8"))
        task_file = ROOT / "state/tasks" / (data["task_id"] + ".json")
        task = json.loads(task_file.read_text(encoding="utf-8"))
        if task["revision"] != 0 or "claim" in task:
            raise RuntimeError("Task has changed; do not overwrite: " + data["task_id"])
        all_entries = data.get("legacy_artifacts", data.get("evidence", []))
        evidence = [e for e in all_entries if direct_evidence(e) and (ROOT / e["path"]).is_file()]
        data["legacy_artifacts"] = all_entries
        data["evidence"] = evidence
        data["summary_refs"] = [e["path"] for e in evidence[:12]]
        task["evidence_refs"] = data["summary_refs"]
        write_json(p, data)
        write_json(task_file, task)
        count += 1
    print(json.dumps({"normalized": count, "large_backups_removed_from_default_task_packages": True}))


if __name__ == "__main__":
    main()
