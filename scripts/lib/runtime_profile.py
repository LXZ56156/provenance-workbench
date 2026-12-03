"""Runtime resource profile presets and pause-flag helpers."""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]

PROFILE_PRESETS: dict[str, dict[str, Any]] = {
    "low": {
        "name": "low",
        "label": "极低占用 (Low)",
        "max_threads": 2,
        "vlm_threads": 2,
        "cuda_mem_fraction": 0.50,
        "dense_ngl": 10,
        "concurrency": 1,
        "vlm_cooldown_ms": 500,
        "phase_a_sleep_ms": 800,
        "segment_sleep_ms": 60,
        "prio": -1,
    },
    "desktop": {
        "name": "desktop",
        "label": "桌面友好 (Desktop)",
        "max_threads": 3,
        "vlm_threads": 2,
        "cuda_mem_fraction": 0.55,
        "dense_ngl": 14,
        "concurrency": 2,
        "vlm_cooldown_ms": 350,
        "phase_a_sleep_ms": 600,
        "segment_sleep_ms": 30,
        "prio": -1,
    },
    "idle": {
        "name": "idle",
        "label": "闲置全速 (Idle)",
        "max_threads": 6,
        "vlm_threads": 4,
        "cuda_mem_fraction": 0.90,
        "dense_ngl": 99,
        "concurrency": 3,
        "vlm_cooldown_ms": 0,
        "phase_a_sleep_ms": 0,
        "segment_sleep_ms": 0,
        "prio": -1,
    },
    "v14_desktop_safe": {
        "name": "v14_desktop_safe",
        "label": "V14 桌面安全高精度 (4B · ≤5.8GB)",
        "max_threads": 4,
        "vlm_threads": 3,
        "cuda_mem_fraction": 0.70,
        "dense_ngl": 99,
        "concurrency": 1,
        "vlm_cooldown_ms": 150,
        "phase_a_sleep_ms": 200,
        "segment_sleep_ms": 20,
        "prio": -1,
    },
    "v14_idle_max": {
        "name": "v14_idle_max",
        "label": "V14 闲置满载终审 (35B-Heretic · 满载)",
        "max_threads": 6,
        "vlm_threads": 6,
        "cuda_mem_fraction": 0.92,
        "dense_ngl": 99,
        "concurrency": 1,
        "vlm_cooldown_ms": 0,
        "phase_a_sleep_ms": 0,
        "segment_sleep_ms": 0,
        "prio": -1,
    },
}

_NUMERIC_KEYS = (
    "max_threads",
    "vlm_threads",
    "cuda_mem_fraction",
    "dense_ngl",
    "concurrency",
    "vlm_cooldown_ms",
    "phase_a_sleep_ms",
    "segment_sleep_ms",
    "prio",
)


def runtime_profile_path(root: Path | None = None) -> Path:
    base = Path(root) if root else ROOT
    return base / "state" / "runtime-profile.json"


def normalize_profile_name(name: str | None) -> str:
    key = str(name or "desktop").strip().lower()
    return key if key in PROFILE_PRESETS else "desktop"


def read_runtime_profile(root: Path | None = None) -> dict[str, Any]:
    path = runtime_profile_path(root)
    raw: dict[str, Any] = {}
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                raw = loaded
        except Exception:
            raw = {}
    profile_name = normalize_profile_name(raw.get("profile"))
    effective = dict(PROFILE_PRESETS[profile_name])
    overrides = raw.get("overrides") if isinstance(raw.get("overrides"), dict) else {}
    for key in _NUMERIC_KEYS:
        val = overrides.get(key)
        if val is not None:
            try:
                num = float(val)
                effective[key] = int(num) if key != "cuda_mem_fraction" else num
            except (TypeError, ValueError):
                pass
    return {
        "schema_version": 1,
        "profile": profile_name,
        "updated_at_utc": raw.get("updated_at_utc"),
        "overrides": overrides,
        "effective": effective,
    }


def write_runtime_profile(
    profile_name: str = "desktop",
    root: Path | None = None,
    overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    norm = normalize_profile_name(profile_name)
    path = runtime_profile_path(root)
    clean_overrides: dict[str, Any] = {}
    if isinstance(overrides, dict):
        for key in _NUMERIC_KEYS:
            val = overrides.get(key)
            if val is not None:
                try:
                    num = float(val)
                    clean_overrides[key] = int(num) if key != "cuda_mem_fraction" else num
                except (TypeError, ValueError):
                    pass
    payload = {
        "schema_version": 1,
        "profile": norm,
        "updated_at_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "overrides": clean_overrides,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}-{int(time.time() * 1000)}")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return read_runtime_profile(root)


def apply_runtime_profile_to_env(root: Path | None = None) -> dict[str, Any]:
    prof = read_runtime_profile(root)
    eff = prof["effective"]
    os.environ["PIKPAK_RUNTIME_PROFILE"] = str(prof["profile"])
    os.environ["PIKPAK_MAX_THREADS"] = str(eff["max_threads"])
    os.environ["LOCAL_VLM_THREADS"] = str(eff["vlm_threads"])
    os.environ["PIKPAK_CUDA_MEM_FRACTION"] = str(eff["cuda_mem_fraction"])
    os.environ["LOCAL_VLM_DENSE_NGL"] = str(eff["dense_ngl"])
    os.environ["LOCAL_VLM_COOLDOWN_MS"] = str(eff["vlm_cooldown_ms"])
    os.environ["LOCAL_VLM_PRIO"] = str(eff["prio"])
    return prof


def active_run_id(root: Path | None = None) -> str | None:
    base = Path(root) if root else ROOT
    lock_path = base / "runs" / ".twitter-workbench-run.lock"
    if not lock_path.exists():
        return None
    try:
        data = json.loads(lock_path.read_text(encoding="utf-8"))
        rid = str(data.get("run_id") or "").strip()
        return rid or None
    except Exception:
        return None


def pause_flag_path(run_id: str | None = None, root: Path | None = None) -> Path | None:
    base = Path(root) if root else ROOT
    rid = str(run_id or "").strip() or active_run_id(base)
    if not rid or ".." in rid:
        return None
    return base / "runs" / rid / "pause.flag"


def check_pause_flag(run_id: str | None = None, root: Path | None = None) -> bool:
    p = pause_flag_path(run_id=run_id, root=root)
    return bool(p and p.exists())
