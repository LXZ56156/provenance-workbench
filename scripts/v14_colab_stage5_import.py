#!/usr/bin/env python3
"""路径 A · 本地 0 CU Stage 5 云端裁决结果一键回填工具。

功能：
1. 读取 Colab 拉回的 `stage5_verdicts.jsonl`；
2. 复用本地 `twitter-match-batch.py` 的 `apply_vlm_judgment` 将每条裁决安全合入 `runs/<run_id>/run.sqlite`（WAL 模式）；
3. 自动将已由云端 32B/72B 模型终审的 `pending_35b` 条目标记为 `done`；
4. 原子刷新 `runs/<run_id>/batch-state.json` 与 `runs/<run_id>/results.json`，100% 兼容 8790 / 8793 工作台。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from lib.v14_run_store import V14RunStore


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_batch_module():
    spec = importlib.util.spec_from_file_location("twitter_match_batch_mod", SCRIPTS_DIR / "twitter-match-batch.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def import_stage5_verdicts(
    *,
    run_id: str = "v14-full-eval",
    verdicts_jsonl: Path,
    max_previews: int = 9,
    dry_run: bool = False,
) -> dict[str, Any]:
    if not verdicts_jsonl.exists():
        raise FileNotFoundError(f"找不到裁决文件: {verdicts_jsonl}")

    records: dict[str, dict[str, Any]] = {}
    for line in verdicts_jsonl.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        tid = str(obj.get("task_id") or "").strip()
        if tid and isinstance(obj.get("vlm"), dict):
            records[tid] = obj

    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / run_id
    applied = 0
    skipped_locked = 0
    skipped_missing = 0
    cleared_35b = 0
    verdict_counts: dict[str, int] = {}
    stage_counts: dict[str, int] = {}

    with V14RunStore(run_dir) as store:
        pending_35b_set = {r["task_id"] for r in store.list_pending_35b()}
        for tid, rec in sorted(records.items()):
            entry = store.get_task(tid)
            if entry is None:
                skipped_missing += 1
                continue
            if entry.get("user_locked"):
                skipped_locked += 1
                continue
            has_isolate = any(str(w).startswith("isolate:") for w in (entry.get("watermarks") or []))
            vlm_res = rec["vlm"]
            updated = tmb.apply_vlm_judgment(entry, vlm_res, has_isolate=has_isolate)
            updated["vlm_escalated"] = True
            updated["updated_at_utc"] = _utc_now()
            v_str = str((updated.get("vlm") or {}).get("verdict") or "UNKNOWN")
            verdict_counts[v_str] = verdict_counts.get(v_str, 0) + 1
            st_str = str(updated.get("stage") or "unknown")
            stage_counts[st_str] = stage_counts.get(st_str, 0) + 1
            if not dry_run:
                store.upsert_task(tid, updated, commit=False)
                if tid in pending_35b_set:
                    store.mark_35b_status(tid, "done")
                    cleared_35b += 1
            applied += 1

        if not dry_run:
            store.conn.commit()
            all_tasks = tmb.discover_tasks(ROOT)
            task_map = store.load_all_tasks()
            ordered = [task_map.get(t["task_id"]) or tmb.queued_entry(t) for t in all_tasks]

            # 统计剩余未完成 Stage 5 任务，决定 batch-state.json 的 status
            remaining_vlm = sum(
                1 for ent in ordered
                if not ent.get("user_locked") and (ent.get("candidates") or []) and not ent.get("vlm")
            )
            remaining_35b = len(store.list_pending_35b())
            new_status = "complete" if (remaining_vlm == 0 and remaining_35b == 0) else "paused"

            started_at = store.get_meta("started_at_utc") or _utc_now()
            source = {
                "decisions": "runs/visual-auto-20261026/decisions-all-auto-final.json",
                "candidates": "data/mike/candidates.json",
                "catalog": "data/catalog.sqlite",
                "threshold": 2.0,
                "mode": "v14_stage_major_wal_colab_stage5",
            }
            conn = sqlite3.connect(str(ROOT / "data/catalog.sqlite"))
            try:
                store.export_results_json(
                    ordered,
                    run_id=run_id,
                    enrich_fn=tmb.enrich_candidate_previews,
                    catalog_conn=conn,
                    max_previews=max_previews,
                )
            finally:
                conn.close()
            state_out = store.export_state_json(
                ordered,
                summarize_fn=tmb.summarize,
                run_id=run_id,
                status=new_status,
                started_at=started_at,
                source=source,
            )
        else:
            remaining_vlm = -1
            remaining_35b = -1
            state_out = {}

    return {
        "ok": True,
        "run_id": run_id,
        "dry_run": dry_run,
        "input_records": len(records),
        "applied": applied,
        "cleared_pending_35b": cleared_35b,
        "skipped_locked": skipped_locked,
        "skipped_missing": skipped_missing,
        "verdict_counts": verdict_counts,
        "applied_stage_counts": stage_counts,
        "remaining_vlm": remaining_vlm,
        "remaining_pending_35b": remaining_35b,
        "final_status": state_out.get("status"),
        "final_counts": state_out.get("counts"),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="路径 A：将 Colab Stage 5 裁决回填 run.sqlite 并刷新 JSON")
    ap.add_argument("--run-id", default="v14-full-eval")
    ap.add_argument("--verdicts", default="", help="stage5_verdicts.jsonl 路径")
    ap.add_argument("--max-previews", type=int, default=9)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    v_path = Path(args.verdicts) if args.verdicts else (ROOT / "runs" / args.run_id / "stage5_verdicts.jsonl")
    summary = import_stage5_verdicts(
        run_id=args.run_id,
        verdicts_jsonl=v_path,
        max_previews=args.max_previews,
        dry_run=args.dry_run,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
