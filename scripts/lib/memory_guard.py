"""OS 级内存上限、低优先级进程调度与有界缓存防护工具。

为本地多模态视觉流水线（Python 主进程与 llama-server.exe 子进程）提供：
1. Windows Job Object 硬内存 Commit 上限（`JOB_OBJECT_LIMIT_JOB_MEMORY` / `PROCESS_MEMORY`），防止单进程无限膨胀挤占桌面内存；
2. `BELOW_NORMAL_PRIORITY_CLASS` 低优先级调度与 CPU 线程上限，确保用户日常桌面交互始终优先响应；
3. 阶段间工作集回收（`trim_process_working_set`）与系统可用内存实时探测（`GlobalMemoryStatusEx`）；
4. O(1) 有界 LRU 字典写入工具（`bounded_dict_put`），彻底封堵图像掩码/关键点/向量缓存无限增长漏洞。
"""

from __future__ import annotations

import ctypes
import gc
import os
import subprocess
import sys
from ctypes import wintypes
from typing import Any

# Win32 常量（Windows 10/11 x64）
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x00000020
JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200
JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x00001000
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS = 9

_SELF_JOB_HANDLE: int | None = None
_CHILD_JOBS: dict[int, int] = {}
_WIN32_APIS: tuple[Any, Any] | None = None


if sys.platform == "win32":

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    class _MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [
            ("dwLength", wintypes.DWORD),
            ("dwMemoryLoad", wintypes.DWORD),
            ("ullTotalPhys", ctypes.c_uint64),
            ("ullAvailPhys", ctypes.c_uint64),
            ("ullTotalPageFile", ctypes.c_uint64),
            ("ullAvailPageFile", ctypes.c_uint64),
            ("ullTotalVirtual", ctypes.c_uint64),
            ("ullAvailVirtual", ctypes.c_uint64),
            ("ullAvailExtendedVirtual", ctypes.c_uint64),
        ]


def _get_win32_kernel32():
    """初始化并缓存声明好 argtypes/restype 的 kernel32 句柄。"""
    global _WIN32_APIS
    if sys.platform != "win32":
        return None
    if _WIN32_APIS is not None:
        return _WIN32_APIS
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.GetCurrentProcess.argtypes = []
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    k32.SetInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    k32.SetInformationJobObject.restype = wintypes.BOOL
    k32.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    k32.QueryInformationJobObject.restype = wintypes.BOOL
    k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k32.AssignProcessToJobObject.restype = wintypes.BOOL
    k32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    k32.SetPriorityClass.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.K32EmptyWorkingSet.argtypes = [wintypes.HANDLE]
    k32.K32EmptyWorkingSet.restype = wintypes.BOOL
    k32.SetProcessWorkingSetSizeEx.argtypes = [
        wintypes.HANDLE,
        ctypes.c_size_t,
        ctypes.c_size_t,
        wintypes.DWORD,
    ]
    k32.SetProcessWorkingSetSizeEx.restype = wintypes.BOOL
    k32.GlobalMemoryStatusEx.argtypes = [ctypes.c_void_p]
    k32.GlobalMemoryStatusEx.restype = wintypes.BOOL
    _WIN32_APIS = (k32, True)
    return _WIN32_APIS


def _configure_job_object(
    job_handle: int,
    *,
    max_ram_gb: float,
    below_normal: bool = True,
    kill_on_close: bool = False,
    silent_breakaway: bool = False,
) -> bool:
    """设置 Job Object 的内存上限、优先级和关闭策略。"""
    apis = _get_win32_kernel32()
    if apis is None:
        return False
    k32, _ = apis
    limit_bytes = max(int(max(0.5, float(max_ram_gb)) * (1024 ** 3)), 512 * 1024 * 1024)
    flags = JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY
    info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    if below_normal:
        flags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS
        info.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS
    if kill_on_close:
        flags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if silent_breakaway:
        flags |= JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
    info.BasicLimitInformation.LimitFlags = flags
    info.ProcessMemoryLimit = limit_bytes
    info.JobMemoryLimit = limit_bytes
    ok = k32.SetInformationJobObject(
        wintypes.HANDLE(job_handle),
        JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
        ctypes.byref(info),
        ctypes.sizeof(info),
    )
    return bool(ok)


def get_system_memory_status() -> dict[str, float]:
    """查询当前系统物理内存总量、可用容量及使用率。"""
    if sys.platform != "win32":
        return {"total_gb": 0.0, "avail_gb": 0.0, "used_pct": 0.0}
    apis = _get_win32_kernel32()
    if apis is None:
        return {"total_gb": 0.0, "avail_gb": 0.0, "used_pct": 0.0}
    k32, _ = apis
    stat = _MEMORYSTATUSEX()
    stat.dwLength = ctypes.sizeof(stat)
    if not k32.GlobalMemoryStatusEx(ctypes.byref(stat)):
        return {"total_gb": 0.0, "avail_gb": 0.0, "used_pct": 0.0}
    return {
        "total_gb": round(stat.ullTotalPhys / (1024 ** 3), 2),
        "avail_gb": round(stat.ullAvailPhys / (1024 ** 3), 2),
        "used_pct": float(stat.dwMemoryLoad),
    }


def apply_thread_limits(max_threads: int = 4) -> None:
    """限制 BLAS / OpenMP / PyTorch / OpenCV 的 CPU 线程数，避免打满桌面 CPU。"""
    threads = max(1, int(max_threads))
    for env_key in (
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "OPENBLAS_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS",
    ):
        os.environ.setdefault(env_key, str(threads))
    torch_mod = sys.modules.get("torch")
    if torch_mod is not None:
        try:
            torch_mod.set_num_threads(threads)
        except Exception:
            pass
    cv2_mod = sys.modules.get("cv2")
    if cv2_mod is not None:
        try:
            cv2_mod.setNumThreads(threads)
        except Exception:
            pass


def apply_process_limits(
    max_ram_gb: float = 12.5,
    max_threads: int = 4,
    below_normal: bool = True,
) -> dict[str, Any]:
    """对当前 Python 进程启用系统 Commit 硬限制与低优先级调度。

    通过环境变量支持运维微调：
    - `PIKPAK_MAX_RAM_GB`（默认 `12.5` GB Commit，容纳 CUDA/PyTorch 显存镜像而不触发 OpenCV/分配失败，同时防止泄漏爆表）
    - `PIKPAK_MAX_THREADS`（默认传入值 `max_threads`）
    - `PIKPAK_BELOW_NORMAL`（`0/false` 可显式关闭）
    """
    global _SELF_JOB_HANDLE
    try:
        max_ram_gb = float(os.environ.get("PIKPAK_MAX_RAM_GB", max_ram_gb))
    except Exception:
        pass
    try:
        max_threads = int(os.environ.get("PIKPAK_MAX_THREADS", max_threads))
    except Exception:
        pass
    env_bn = os.environ.get("PIKPAK_BELOW_NORMAL", "").strip().lower()
    if env_bn in ("0", "false", "no"):
        below_normal = False

    apply_thread_limits(max_threads)
    cuda_fraction_applied: float | None = None
    try:
        frac = float(os.environ.get("PIKPAK_CUDA_MEM_FRACTION", "0.55"))
        if 0.2 <= frac < 1.0:
            torch_mod = sys.modules.get("torch")
            if torch_mod is None:
                try:
                    import torch as torch_mod  # noqa: PLC0415
                except Exception:
                    torch_mod = None
            if torch_mod is not None and torch_mod.cuda.is_available():
                torch_mod.cuda.set_per_process_memory_fraction(frac)
                cuda_fraction_applied = round(frac, 3)
    except Exception:
        pass
    result: dict[str, Any] = {
        "max_ram_gb": round(float(max_ram_gb), 2),
        "max_threads": max(1, int(max_threads)),
        "below_normal": bool(below_normal),
        "cuda_mem_fraction": cuda_fraction_applied,
        "job_applied": False,
        "priority_applied": False,
    }
    if sys.platform != "win32":
        return result

    apis = _get_win32_kernel32()
    if apis is None:
        return result
    k32, _ = apis
    proc = k32.GetCurrentProcess()
    if below_normal:
        result["priority_applied"] = bool(k32.SetPriorityClass(proc, BELOW_NORMAL_PRIORITY_CLASS))

    if _SELF_JOB_HANDLE is None:
        handle = k32.CreateJobObjectW(None, None)
        if handle:
            # 对自身作业开启 SILENT_BREAKAWAY_OK，保证子进程 llama-server 可拥有独立上限
            configured = _configure_job_object(
                int(handle),
                max_ram_gb=max_ram_gb,
                below_normal=below_normal,
                kill_on_close=False,
                silent_breakaway=True,
            )
            assigned = configured and bool(k32.AssignProcessToJobObject(wintypes.HANDLE(handle), proc))
            if assigned:
                _SELF_JOB_HANDLE = int(handle)
                result["job_applied"] = True
            else:
                k32.CloseHandle(wintypes.HANDLE(handle))
    else:
        result["job_applied"] = _configure_job_object(
            _SELF_JOB_HANDLE,
            max_ram_gb=max_ram_gb,
            below_normal=below_normal,
            kill_on_close=False,
            silent_breakaway=True,
        )
    return result


def close_process_job(pid: int) -> None:
    """释放已跟踪子进程关联的 Windows Job Object 句柄。"""
    handle = _CHILD_JOBS.pop(int(pid), None)
    if handle and sys.platform == "win32":
        apis = _get_win32_kernel32()
        if apis is not None:
            apis[0].CloseHandle(wintypes.HANDLE(handle))


def query_job_memory_info(job_handle: Any) -> dict[str, float]:
    """读取 Job Object 当前内存限制与历史峰值（测试与诊断用）。"""
    if sys.platform != "win32" or not job_handle:
        return {}
    apis = _get_win32_kernel32()
    if apis is None:
        return {}
    k32, _ = apis
    info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    ret_len = wintypes.DWORD(0)
    ok = k32.QueryInformationJobObject(
        wintypes.HANDLE(int(job_handle)),
        JOB_OBJECT_EXTENDED_LIMIT_INFO_CLASS,
        ctypes.byref(info),
        ctypes.sizeof(info),
        ctypes.byref(ret_len),
    )
    if not ok:
        return {}
    return {
        "process_limit_gb": round(info.ProcessMemoryLimit / (1024 ** 3), 3),
        "job_limit_gb": round(info.JobMemoryLimit / (1024 ** 3), 3),
        "peak_process_mb": round(info.PeakProcessMemoryUsed / (1024 ** 2), 2),
        "peak_job_mb": round(info.PeakJobMemoryUsed / (1024 ** 2), 2),
    }


def spawn_with_memory_limit(
    cmd: list[str],
    *,
    cwd: str | os.PathLike[str] | None = None,
    max_ram_gb: float = 8.0,
    below_normal: bool = True,
    kill_on_close: bool = False,
    creationflags: int = 0,
    **popen_kwargs: Any,
) -> tuple[subprocess.Popen, int | None]:
    """以独立 Windows Job Object 内存上限与低优先级启动子进程。"""
    flags = int(creationflags)
    if sys.platform == "win32" and below_normal:
        flags |= BELOW_NORMAL_PRIORITY_CLASS
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        creationflags=flags,
        **popen_kwargs,
    )
    job_handle: int | None = None
    if sys.platform == "win32":
        # 清理已退出的历史句柄，避免长期运行积累
        stale_pids = [p for p in list(_CHILD_JOBS) if p != proc.pid and _CHILD_JOBS[p] is None]
        for p in stale_pids:
            _CHILD_JOBS.pop(p, None)
        apis = _get_win32_kernel32()
        if apis is not None:
            k32, _ = apis
            handle = k32.CreateJobObjectW(None, None)
            if handle:
                ok_cfg = _configure_job_object(
                    int(handle),
                    max_ram_gb=max_ram_gb,
                    below_normal=below_normal,
                    kill_on_close=kill_on_close,
                    silent_breakaway=False,
                )
                proc_handle = getattr(proc, "_handle", None)
                ok_assign = (
                    ok_cfg
                    and proc_handle is not None
                    and bool(k32.AssignProcessToJobObject(wintypes.HANDLE(handle), wintypes.HANDLE(int(proc_handle))))
                )
                if ok_assign:
                    job_handle = int(handle)
                    _CHILD_JOBS[int(proc.pid)] = job_handle
                else:
                    k32.CloseHandle(wintypes.HANDLE(handle))
    return proc, job_handle


def trim_process_working_set(*, release_cuda: bool = True) -> None:
    """在阶段切换时触发 GC、CUDA 空闲显存整理与 OS 物理工作集收缩。"""
    gc.collect()
    if release_cuda:
        torch_mod = sys.modules.get("torch")
        if torch_mod is not None:
            try:
                if torch_mod.cuda.is_available():
                    torch_mod.cuda.empty_cache()
            except Exception:
                pass
    if sys.platform == "win32":
        apis = _get_win32_kernel32()
        if apis is not None:
            k32, _ = apis
            proc = k32.GetCurrentProcess()
            try:
                k32.K32EmptyWorkingSet(proc)
            except Exception:
                pass
            try:
                k32.SetProcessWorkingSetSizeEx(proc, ctypes.c_size_t(-1), ctypes.c_size_t(-1), 0)
            except Exception:
                pass


def bounded_dict_put(cache: dict, key: Any, value: Any, max_entries: int) -> Any:
    """向普通 dict 写入有界 LRU 缓存条目，超出上限时淘汰最久未访问键。"""
    cap = max(1, int(max_entries))
    if key in cache:
        try:
            del cache[key]
        except KeyError:
            pass
    while len(cache) >= cap:
        try:
            oldest = next(iter(cache))
            del cache[oldest]
        except StopIteration:
            break
    cache[key] = value
    return value
