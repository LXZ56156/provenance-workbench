#!/usr/bin/env python3
"""Windows 键鼠空闲探测与 35B MoE 防卡死双档调度器。

机制：
1. 调用 Win32 `user32.GetLastInputInfo` + `kernel32.GetTickCount64` 计算用户距上次键鼠操作的空闲秒数；
2. 结合 `memory_guard.get_system_memory_status()` 检查可用物理内存（默认 >= 16.0 GB）；
3. 前台活跃期严禁拉起 35B-Heretic（避免 32 GB RAM 换页卡顿），仅当电脑空闲达到阈值或显式开启
   `v14_idle_max` 且物理内存充足时才放行；
4. 在 35B 队列收割循环中每条推理结束后调用 `should_yield_heavy_35b()`：一旦检测到用户恢复操作
   （空闲时间 < active_threshold_s）或可用内存跌破安全线，立即优雅卸载 35B 归还桌面资源。
"""
from __future__ import annotations

import ctypes
import os
import sys
from ctypes import wintypes
from typing import Any

try:
    from .memory_guard import get_system_memory_status
except ImportError:
    from memory_guard import get_system_memory_status  # type: ignore


if sys.platform == "win32":
    class _LASTINPUTINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("dwTime", wintypes.DWORD),
        ]


def get_idle_seconds() -> float:
    """返回距离上次键鼠输入的秒数（非 Windows 平台返回 0.0）。"""
    if sys.platform != "win32":
        return 0.0
    try:
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        lii = _LASTINPUTINFO()
        lii.cbSize = ctypes.sizeof(_LASTINPUTINFO)
        if not user32.GetLastInputInfo(ctypes.byref(lii)):
            return 0.0
        # GetTickCount 与 dwTime 均为 32-bit 毫秒计数，无符号差值可安全处理 49.7 天回绕
        kernel32.GetTickCount.restype = wintypes.DWORD
        now_ms = int(kernel32.GetTickCount())
        last_ms = int(lii.dwTime)
        diff_ms = (now_ms - last_ms) & 0xFFFFFFFF
        return round(diff_ms / 1000.0, 2)
    except Exception:
        return 0.0


def can_run_heavy_35b(
    *,
    min_idle_s: float | None = None,
    min_avail_ram_gb: float | None = None,
    force_idle: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """判断当前是否满足拉起 35B-Heretic MoE 的空闲与内存红线。"""
    idle_req = float(min_idle_s if min_idle_s is not None else os.environ.get("V14_35B_MIN_IDLE_S", "600"))
    ram_req = float(min_avail_ram_gb if min_avail_ram_gb is not None else os.environ.get("V14_35B_MIN_AVAIL_RAM_GB", "16.0"))
    idle_s = get_idle_seconds()
    mem = get_system_memory_status()
    avail_gb = float(mem.get("avail_gb") or 0.0)
    stats = {
        "idle_s": idle_s,
        "min_idle_s": idle_req,
        "avail_ram_gb": avail_gb,
        "min_avail_ram_gb": ram_req,
        "used_pct": float(mem.get("used_pct") or 0.0),
        "force_idle": bool(force_idle),
    }
    if avail_gb > 0 and avail_gb < ram_req:
        return False, f"avail_ram_low({avail_gb:.1f}GB<{ram_req:.1f}GB)", stats
    if not force_idle and idle_s < idle_req:
        return False, f"desktop_active(idle={idle_s:.0f}s<{idle_req:.0f}s)", stats
    return True, "ok", stats


def should_yield_heavy_35b(
    *,
    active_threshold_s: float = 15.0,
    min_avail_ram_gb: float = 10.0,
    force_idle: bool = False,
) -> tuple[bool, str]:
    """在 35B 批处理间隙检查是否应立即让出桌面资源。"""
    mem = get_system_memory_status()
    avail_gb = float(mem.get("avail_gb") or 0.0)
    if avail_gb > 0 and avail_gb < min_avail_ram_gb:
        return True, f"ram_pressure({avail_gb:.1f}GB<{min_avail_ram_gb:.1f}GB)"
    if not force_idle:
        idle_s = get_idle_seconds()
        if idle_s < active_threshold_s:
            return True, f"user_input_detected(idle={idle_s:.1f}s<{active_threshold_s:.0f}s)"
    return False, "continue"
