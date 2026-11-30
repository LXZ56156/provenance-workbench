"""Lightweight 8GB VRAM mutual-exclusion lease via runs/.gpu-lease.json."""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_LEASE_FILE = ROOT / "runs" / ".gpu-lease.json"


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if handle:
            code = ctypes.c_ulong()
            ok = ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
            ctypes.windll.kernel32.CloseHandle(handle)
            return bool(ok and code.value == 259)
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def read_gpu_lease(lease_file: Path = DEFAULT_LEASE_FILE) -> dict[str, Any] | None:
    if not lease_file.exists():
        return None
    try:
        data = json.loads(lease_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _is_lease_active(lease: dict[str, Any] | None, *, now_ts: float | None = None) -> bool:
    if not lease:
        return False
    now = now_ts if now_ts is not None else time.time()
    exp = float(lease.get("expires_at_ts") or 0.0)
    if exp <= now:
        return False
    pid = int(lease.get("pid") or 0)
    if pid > 0 and not _pid_alive(pid):
        return False
    return True


def acquire_gpu_lease(
    holder: str,
    stage: str,
    *,
    ttl_s: float = 600.0,
    wait_timeout_s: float = 120.0,
    poll_interval_s: float = 0.5,
    lease_file: Path = DEFAULT_LEASE_FILE,
) -> dict[str, Any]:
    """Acquire exclusive 8GB VRAM lease, waiting if another live process holds it."""
    lease_file.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.time() + max(0.0, float(wait_timeout_s))
    pid = os.getpid()

    while True:
        now = time.time()
        current = read_gpu_lease(lease_file)
        if _is_lease_active(current, now_ts=now):
            same_owner = current.get("holder") == holder and int(current.get("pid") or 0) == pid
            if not same_owner:
                if now >= deadline:
                    raise TimeoutError(
                        f"GPU lease busy (held by {current.get('holder')} pid={current.get('pid')} stage={current.get('stage')})"
                    )
                time.sleep(min(poll_interval_s, max(0.05, deadline - now)))
                continue

        payload = {
            "holder": holder,
            "pid": pid,
            "stage": stage,
            "acquired_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "expires_at_ts": round(now + max(10.0, float(ttl_s)), 3),
        }
        tmp = lease_file.with_name(f"{lease_file.name}.tmp-{pid}")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, lease_file)
        return payload


def release_gpu_lease(
    holder: str | None = None,
    *,
    lease_file: Path = DEFAULT_LEASE_FILE,
) -> bool:
    if not lease_file.exists():
        return False
    current = read_gpu_lease(lease_file)
    if holder and current and current.get("holder") != holder and int(current.get("pid") or 0) != os.getpid():
        return False
    try:
        lease_file.unlink(missing_ok=True)
        return True
    except OSError:
        return False


class GpuLease:
    """Context manager wrapping acquire_gpu_lease / release_gpu_lease."""

    def __init__(
        self,
        holder: str,
        stage: str,
        *,
        ttl_s: float = 600.0,
        wait_timeout_s: float = 120.0,
        lease_file: Path = DEFAULT_LEASE_FILE,
    ) -> None:
        self.holder = holder
        self.stage = stage
        self.ttl_s = ttl_s
        self.wait_timeout_s = wait_timeout_s
        self.lease_file = lease_file
        self.lease: dict[str, Any] | None = None

    def __enter__(self) -> dict[str, Any]:
        self.lease = acquire_gpu_lease(
            self.holder,
            self.stage,
            ttl_s=self.ttl_s,
            wait_timeout_s=self.wait_timeout_s,
            lease_file=self.lease_file,
        )
        return self.lease

    def __exit__(self, exc_type, exc, tb) -> None:
        release_gpu_lease(self.holder, lease_file=self.lease_file)
