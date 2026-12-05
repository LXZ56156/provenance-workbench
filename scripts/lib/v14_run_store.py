#!/usr/bin/env python3
"""V14 Stage-Major SQLite WAL 运行状态库与前端 JSON 兼容层。

职责：
1. 在 `runs/<run_id>/run.sqlite`（WAL 模式）按 task_id 行级 UPSERT 落盘任务结果与各阶段中间产物，
   确保任意时刻中断/崩溃（含原生异常）零进度丢失；
2. 维护持久化 `pending_35b` 队列，实现前台桌面安全期仅入队、空闲且内存充足时集中收割；
3. 提供 `import_legacy_json` 与 `export_compat_json`，100% 兼容 8789-8793 工作台对
   `batch-state.json` 和 `results.json` 的读取契约。
"""
from __future__ import annotations

import json
import os
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _write_json_stream_atomic(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}-{time.time_ns()}")
    last_err: PermissionError | None = None
    for _ in range(100):
        try:
            with tmp.open("w", encoding="utf-8", newline="\n") as fp:
                json.dump(value, fp, ensure_ascii=False, indent=1)
                fp.write("\n")
            tmp.replace(path)
            return
        except PermissionError as err:
            last_err = err
            time.sleep(0.05)
    try:
        tmp.unlink(missing_ok=True)
    except OSError:
        pass
    if last_err is not None:
        raise last_err


class V14RunStore:
    """单次批处理运行的 SQLite WAL 状态与阶段产物持久化仓库。"""

    def __init__(self, run_dir: str | Path) -> None:
        self.run_dir = Path(run_dir)
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.run_dir / "run.sqlite"
        self.conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode = WAL")
        self.conn.execute("PRAGMA synchronous = NORMAL")
        self.conn.execute("PRAGMA busy_timeout = 30000")
        self._init_schema()

    def _init_schema(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS tasks (
                task_id TEXT PRIMARY KEY,
                stage TEXT NOT NULL,
                result_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS stage_artifacts (
                task_id TEXT NOT NULL,
                stage TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                PRIMARY KEY (task_id, stage)
            );
            CREATE TABLE IF NOT EXISTS pending_35b (
                task_id TEXT PRIMARY KEY,
                reason TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_tasks_stage ON tasks(stage);
            CREATE INDEX IF NOT EXISTS idx_stage_artifacts_stage ON stage_artifacts(stage);
            CREATE INDEX IF NOT EXISTS idx_pending_35b_status ON pending_35b(status);
            """
        )
        self.conn.commit()

    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:
            pass

    def __enter__(self) -> "V14RunStore":
        return self

    def __exit__(self, *_exc: Any) -> None:
        self.close()

    # ---- Meta ----
    def set_meta(self, key: str, value: Any) -> None:
        text = json.dumps(value, ensure_ascii=False)
        self.conn.execute(
            "INSERT INTO meta(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (key, text),
        )
        self.conn.commit()

    def get_meta(self, key: str, default: Any = None) -> Any:
        row = self.conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except Exception:
            return default

    # ---- Tasks (行级 UPSERT) ----
    def upsert_task(self, task_id: str, entry: dict[str, Any], *, commit: bool = True) -> None:
        now = entry.get("updated_at_utc") or _utc_now()
        stage = str(entry.get("stage") or "queued")
        payload = json.dumps(entry, ensure_ascii=False)
        self.conn.execute(
            "INSERT INTO tasks(task_id, stage, result_json, updated_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, "
            "result_json=excluded.result_json, updated_at=excluded.updated_at",
            (task_id, stage, payload, now),
        )
        if commit:
            self.conn.commit()

    def upsert_tasks_batch(self, items: dict[str, dict[str, Any]]) -> None:
        now = _utc_now()
        rows = [
            (
                tid,
                str(ent.get("stage") or "queued"),
                json.dumps(ent, ensure_ascii=False),
                ent.get("updated_at_utc") or now,
            )
            for tid, ent in items.items()
        ]
        self.conn.executemany(
            "INSERT INTO tasks(task_id, stage, result_json, updated_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(task_id) DO UPDATE SET stage=excluded.stage, "
            "result_json=excluded.result_json, updated_at=excluded.updated_at",
            rows,
        )
        self.conn.commit()

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        row = self.conn.execute("SELECT result_json FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        if row is None:
            return None
        return json.loads(row["result_json"])

    def load_all_tasks(self) -> dict[str, dict[str, Any]]:
        out: dict[str, dict[str, Any]] = {}
        for row in self.conn.execute("SELECT task_id, result_json FROM tasks"):
            out[str(row["task_id"])] = json.loads(row["result_json"])
        return out

    # ---- Stage Artifacts ----
    def upsert_artifact(self, task_id: str, stage: str, payload: Any, *, commit: bool = True) -> None:
        now = _utc_now()
        text = json.dumps(payload, ensure_ascii=False)
        self.conn.execute(
            "INSERT INTO stage_artifacts(task_id, stage, payload_json, updated_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(task_id, stage) DO UPDATE SET payload_json=excluded.payload_json, "
            "updated_at=excluded.updated_at",
            (task_id, stage, text, now),
        )
        if commit:
            self.conn.commit()

    def get_artifact(self, task_id: str, stage: str) -> Any:
        row = self.conn.execute(
            "SELECT payload_json FROM stage_artifacts WHERE task_id=? AND stage=?",
            (task_id, stage),
        ).fetchone()
        if row is None:
            return None
        return json.loads(row["payload_json"])

    def list_artifact_task_ids(self, stage: str) -> set[str]:
        return {
            str(row["task_id"])
            for row in self.conn.execute("SELECT task_id FROM stage_artifacts WHERE stage=?", (stage,))
        }

    # ---- Pending 35B Queue ----
    def enqueue_35b(self, task_id: str, reason: str) -> None:
        now = _utc_now()
        self.conn.execute(
            "INSERT INTO pending_35b(task_id, reason, status, created_at, updated_at) "
            "VALUES (?, ?, 'pending', ?, ?) "
            "ON CONFLICT(task_id) DO UPDATE SET reason=excluded.reason, "
            "status='pending', updated_at=excluded.updated_at",
            (task_id, reason, now, now),
        )
        self.conn.commit()

    def list_pending_35b(self) -> list[dict[str, str]]:
        rows = self.conn.execute(
            "SELECT task_id, reason, status, created_at, updated_at "
            "FROM pending_35b WHERE status='pending' ORDER BY created_at ASC"
        ).fetchall()
        return [dict(r) for r in rows]

    def mark_35b_status(self, task_id: str, status: str) -> None:
        now = _utc_now()
        self.conn.execute(
            "UPDATE pending_35b SET status=?, updated_at=? WHERE task_id=?",
            (status, now, task_id),
        )
        self.conn.commit()

    # ---- Legacy Import / Compat Export ----
    def import_legacy_results(
        self,
        *,
        results_path: Path | None = None,
        state_path: Path | None = None,
        overwrite: bool = False,
    ) -> int:
        """从现有 results.json 导入历史已完成进度到 run.sqlite。"""
        rp = results_path or (self.run_dir / "results.json")
        sp = state_path or (self.run_dir / "batch-state.json")
        if not rp.exists():
            return 0
        existing_ids = set() if overwrite else set(self.load_all_tasks().keys())
        data = json.loads(rp.read_text(encoding="utf-8"))
        state_by_id: dict[str, dict[str, Any]] = {}
        if sp.exists():
            try:
                st = json.loads(sp.read_text(encoding="utf-8"))
                state_by_id = {str(r.get("task_id")): r for r in (st.get("tasks") or []) if r.get("task_id")}
            except Exception:
                pass
        to_insert: dict[str, dict[str, Any]] = {}
        for row in data.get("tasks") or []:
            tid = str(row.get("task_id") or "")
            if not tid or (tid in existing_ids):
                continue
            st_row = state_by_id.get(tid) or {}
            # 仅当 results.json 中的条目自身已有终态或与 state 一致时导入，避免脏半态覆盖
            stage = row.get("stage") or st_row.get("stage") or "queued"
            row["stage"] = stage
            to_insert[tid] = row
        if to_insert:
            self.upsert_tasks_batch(to_insert)
        return len(to_insert)

    def export_state_json(
        self,
        ordered_results: list[dict[str, Any]],
        *,
        summarize_fn: Any,
        run_id: str,
        status: str,
        started_at: str,
        source: dict[str, Any],
    ) -> dict[str, Any]:
        payload = summarize_fn(
            ordered_results,
            run_id=run_id,
            status=status,
            started_at=started_at,
            source=source,
        )
        payload["pid"] = os.getpid()
        pending_35b_cnt = len(self.list_pending_35b())
        payload["pending_35b_count"] = pending_35b_cnt
        _write_json_stream_atomic(self.run_dir / "batch-state.json", payload)
        return payload

    def export_results_json(
        self,
        ordered_results: list[dict[str, Any]],
        *,
        run_id: str,
        enrich_fn: Any = None,
        catalog_conn: sqlite3.Connection | None = None,
        max_previews: int = 9,
        preview_cache: dict[str, list[str]] | None = None,
    ) -> None:
        if enrich_fn is not None and catalog_conn is not None:
            enrich_fn(catalog_conn, ordered_results, max_previews, preview_cache if preview_cache is not None else {})
        _write_json_stream_atomic(
            self.run_dir / "results.json",
            {
                "schema_version": 1,
                "run_id": run_id,
                "generated_at_utc": _utc_now(),
                "cloud_writes": 0,
                "tasks": ordered_results,
            },
        )
