#!/usr/bin/env python3
"""V14 Stage-Major 阶段隔离批处理调度器（P1 稳定性架构）。

核心设计：
- 将全链路拆分为严格串行的独立子进程阶段，每个阶段仅加载 1 个主力模型，跑完直接退出进程，
  由 Windows 操作系统 100% 回收全部虚拟地址空间（Commit Size）与 CUDA Context；
- Stage 1 (SegFormer + U2Net) -> Stage 2a (Qwen3-VL-Embedding) -> Stage 2b (DINOv3-L)
  -> Stage 2c (SigLIP2-so400m) 产出的掩码与多路向量全部持久化至 `data/visual/v14/feature_cache.sqlite`；
- Stage 3 (几何精验证 + V14 综合打分) 按 `--chunk-size`（默认 25 条）分片拉起全新子进程（Watchdog），
  100% 命中特征缓存（0 次加载 Qwen3-VL / DINOv3 / SigLIP2 / SegFormer / U2Net），每条实时 UPSERT
  写入 `runs/<run_id>/run.sqlite`（WAL 模式）并同步兼容的 `batch-state.json` / `results.json`；
- Stage 4 (Qwen3-VL-Reranker-2B) 独立子进程单次加载精排所有待终审任务；
- Stage 5 (VLM 法庭 + 35B 空闲双档收割) 接入 `idle_scheduler`，前台桌面期仅跑 4B 安全档并将疑难
  任务入队 `pending_35b`，仅在空闲且可用物理内存 >= 16 GB 时拉起 35B-Heretic，动键鼠立即优雅让出。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from lib.idle_scheduler import can_run_heavy_35b, should_yield_heavy_35b
from lib.memory_guard import apply_process_limits, get_system_memory_status, trim_process_working_set
from lib.runtime_profile import apply_runtime_profile_to_env, check_pause_flag
from lib.v14_run_store import V14RunStore

TERMINAL_STAGES = {"auto_accept", "needs_review", "abstain", "blocked_no_frames", "blocked_no_candidates"}


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _load_batch_module():
    spec = importlib.util.spec_from_file_location("twitter_match_batch_mod", SCRIPTS_DIR / "twitter-match-batch.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _get_process_commit_gb() -> float:
    if sys.platform != "win32":
        return 0.0
    try:
        import ctypes
        from ctypes import wintypes

        class _PMC_EX(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
                ("PrivateUsage", ctypes.c_size_t),
            ]

        psapi = ctypes.WinDLL("psapi")
        k32 = ctypes.WinDLL("kernel32")
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        pmc = _PMC_EX()
        pmc.cb = ctypes.sizeof(_PMC_EX)
        if psapi.GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
            return round(pmc.PrivateUsage / (1024 ** 3), 2)
    except Exception:
        pass
    return 0.0


def _collect_pending_frames(
    tmb: Any,
    store: V14RunStore,
    pending_ids: list[str],
    *,
    max_frames: int,
) -> list[str]:
    """收集所有待处理任务的去重帧列表（先检查 stage_artifacts 缓存，未命中则调用 quality_frames）。"""
    frame_index = tmb.build_frame_index(ROOT)
    unique_frames: list[str] = []
    seen: set[str] = set()
    for tid in pending_ids:
        art = store.get_artifact(tid, "stage0_frames")
        if isinstance(art, dict) and isinstance(art.get("frames"), list):
            frames = art["frames"]
        else:
            frames = tmb.quality_frames(frame_index.get(tid, []), maximum=max_frames)
            store.upsert_artifact(tid, "stage0_frames", {"frames": frames}, commit=False)
        for f in frames:
            if f not in seen:
                seen.add(f)
                unique_frames.append(f)
    store.conn.commit()
    return unique_frames


# ==============================================================================
# Worker 阶段实现（每个函数在独立子进程内运行，结束后 OS 100% 归零 Commit）
# ==============================================================================
def _worker_stage1_seg(args: argparse.Namespace) -> int:
    apply_process_limits(max_ram_gb=10.0, max_threads=3, below_normal=True)
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    with V14RunStore(run_dir) as store:
        pending_ids = store.get_meta("pending_task_ids") or []
        frames = _collect_pending_frames(tmb, store, pending_ids, max_frames=args.max_frames)
    if not frames:
        print("[Stage 1] 无待抠图帧，跳过。", flush=True)
        return 0

    from lib.scene_decoupler import get_person_masks, unload_segmenters
    from lib.v14_feature_cache import get_cached_masks

    t0 = time.time()
    cached_hits = 0
    computed = 0
    mask_ver = (
        "birefnet_segformer_v2"
        if os.environ.get("V14_SEGMENTER_BACKEND", "u2net").strip().lower() == "birefnet"
        else "segformer_u2net_v1"
    )
    for idx, f in enumerate(frames, 1):
        if get_cached_masks(f, version=mask_ver) is not None:
            cached_hits += 1
            continue
        res = get_person_masks(f)
        if res is not None:
            computed += 1
        if computed > 0 and computed % 100 == 0:
            print(
                f"[Stage 1] 掩码进度 {idx}/{len(frames)} (新算={computed}, 缓存命中={cached_hits}, Commit={_get_process_commit_gb():.2f}GB)",
                flush=True,
            )
    unload_segmenters()
    print(
        f"[Stage 1 完成] 总帧={len(frames)}, 新算={computed}, 缓存命中={cached_hits}, "
        f"耗时={time.time() - t0:.1f}s, 峰值Commit={_get_process_commit_gb():.2f}GB（即将退出归零）",
        flush=True,
    )
    return 0


def _worker_stage2a_qwen(args: argparse.Namespace) -> int:
    # Stage 2a 独占 RTX 4060 运行 4.2GB 的 Qwen3-VL-Embedding-2B，放宽显存比例至 0.78 (~6.2GB，预留 ~1.8GB 给桌面)
    os.environ["PIKPAK_CUDA_MEM_FRACTION"] = "0.78"
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    apply_process_limits(max_ram_gb=12.0, max_threads=3, below_normal=True)
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.set_per_process_memory_fraction(0.78)
    except Exception:
        pass
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    with V14RunStore(run_dir) as store:
        pending_ids = store.get_meta("pending_task_ids") or []
        frames = _collect_pending_frames(tmb, store, pending_ids, max_frames=args.max_frames)
    if not frames:
        print("[Stage 2a] 无待提取帧，跳过。", flush=True)
        return 0

    t0 = time.time()
    n_new = tmb.precompute_v4_frame_embeddings(frames, batch_size=4)
    print(
        f"[Stage 2a 完成] Qwen3-VL-Embedding-2B 总帧={len(frames)}, 新提取={n_new}, "
        f"耗时={time.time() - t0:.1f}s, Commit={_get_process_commit_gb():.2f}GB（即将退出归零）",
        flush=True,
    )
    return 0


def _worker_stage2b_dino(args: argparse.Namespace) -> int:
    apply_process_limits(max_ram_gb=10.0, max_threads=3, below_normal=True)
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    with V14RunStore(run_dir) as store:
        pending_ids = store.get_meta("pending_task_ids") or []
        frames = _collect_pending_frames(tmb, store, pending_ids, max_frames=args.max_frames)
    if not frames:
        print("[Stage 2b] 无待提取帧，跳过。", flush=True)
        return 0

    from lib.v14_feature_cache import get_cached_embedding, put_cached_embedding
    from lib.v14_retrieval_engine import _center_crop_pil, _l2_normalize, extract_dino_embeddings_batch, make_decoupled_pil_images

    t0 = time.time()
    tta_on = bool(args.enable_tta) or (os.environ.get("V14_ENABLE_TTA") == "1")
    ver = "v2_tta" if tta_on else "v1"
    miss_paths: list[str] = []
    cached_hits = 0
    for f in frames:
        if get_cached_embedding(f, kind="dinov3_bg_emb", version=ver) is not None:
            cached_hits += 1
        else:
            miss_paths.append(f)

    computed = 0
    batch_sz = 16
    for i in range(0, len(miss_paths), batch_sz):
        chunk_paths = miss_paths[i : i + batch_sz]
        imgs = []
        valid_paths = []
        for p in chunk_paths:
            dec = make_decoupled_pil_images(p)
            if dec is not None:
                imgs.append(dec[1])
                valid_paths.append(p)
        if not imgs:
            continue
        if tta_on:
            paired = []
            for im in imgs:
                paired.append(im)
                paired.append(_center_crop_pil(im, 0.80))
            raw_v = extract_dino_embeddings_batch(paired, batch_size=8)
            vecs = [_l2_normalize(0.5 * (raw_v[2 * k] + raw_v[2 * k + 1])) for k in range(len(imgs))]
        else:
            vecs = extract_dino_embeddings_batch(imgs, batch_size=8)
        for p, v in zip(valid_paths, vecs):
            put_cached_embedding(p, v, kind="dinov3_bg_emb", version=ver)
            computed += 1
        if computed % 128 == 0 or (i + batch_sz) >= len(miss_paths):
            print(
                f"[Stage 2b] DINOv3 纯背景进度 {computed}/{len(miss_paths)} (缓存命中={cached_hits}, Commit={_get_process_commit_gb():.2f}GB)",
                flush=True,
            )
    print(
        f"[Stage 2b 完成] 总帧={len(frames)}, 新算={computed}, 缓存命中={cached_hits}, "
        f"耗时={time.time() - t0:.1f}s, Commit={_get_process_commit_gb():.2f}GB（即将退出归零）",
        flush=True,
    )
    return 0


def _worker_stage2c_siglip2(args: argparse.Namespace) -> int:
    apply_process_limits(max_ram_gb=10.0, max_threads=3, below_normal=True)
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    with V14RunStore(run_dir) as store:
        pending_ids = store.get_meta("pending_task_ids") or []
        frames = _collect_pending_frames(tmb, store, pending_ids, max_frames=args.max_frames)
    if not frames:
        print("[Stage 2c] 无待提取帧，跳过。", flush=True)
        return 0

    from lib.v14_feature_cache import get_cached_embedding, put_cached_embedding
    from lib.v14_retrieval_engine import _center_crop_pil, _l2_normalize, extract_siglip2_image_embeddings, make_decoupled_pil_images

    t0 = time.time()
    tta_on = bool(args.enable_tta) or (os.environ.get("V14_ENABLE_TTA") == "1")
    ver = "v2_tta" if tta_on else "v1"
    miss_paths: list[str] = []
    cached_hits = 0
    for f in frames:
        if get_cached_embedding(f, kind="siglip2_fg_emb", version=ver) is not None:
            cached_hits += 1
        else:
            miss_paths.append(f)

    computed = 0
    batch_sz = 16
    for i in range(0, len(miss_paths), batch_sz):
        chunk_paths = miss_paths[i : i + batch_sz]
        imgs = []
        valid_paths = []
        for p in chunk_paths:
            dec = make_decoupled_pil_images(p)
            if dec is not None:
                imgs.append(dec[2])
                valid_paths.append(p)
        if not imgs:
            continue
        if tta_on:
            paired = []
            for im in imgs:
                paired.append(im)
                paired.append(_center_crop_pil(im, 0.80))
            raw_v = extract_siglip2_image_embeddings(paired, batch_size=8)
            vecs = [_l2_normalize(0.5 * (raw_v[2 * k] + raw_v[2 * k + 1])) for k in range(len(imgs))]
        else:
            vecs = extract_siglip2_image_embeddings(imgs, batch_size=8)
        for p, v in zip(valid_paths, vecs):
            put_cached_embedding(p, v, kind="siglip2_fg_emb", version=ver)
            computed += 1
        if computed % 128 == 0 or (i + batch_sz) >= len(miss_paths):
            print(
                f"[Stage 2c] SigLIP2 纯服饰进度 {computed}/{len(miss_paths)} (缓存命中={cached_hits}, Commit={_get_process_commit_gb():.2f}GB)",
                flush=True,
            )
    print(
        f"[Stage 2c 完成] 总帧={len(frames)}, 新算={computed}, 缓存命中={cached_hits}, "
        f"耗时={time.time() - t0:.1f}s, Commit={_get_process_commit_gb():.2f}GB（即将退出归零）",
        flush=True,
    )
    return 0


def _worker_stage4_rerank(args: argparse.Namespace) -> int:
    os.environ["PIKPAK_CUDA_MEM_FRACTION"] = "0.78"
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    apply_process_limits(max_ram_gb=12.0, max_threads=3, below_normal=True)
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    from lib.qwen_vl_retrieval import is_qwen_rerank_available, rerank_scene_candidates
    from lib.v14_calibrated_scorer import apply_v14_scoring_and_guardrails

    if not is_qwen_rerank_available():
        print("[Stage 4] Qwen3-VL-Reranker 不可用，跳过。", flush=True)
        return 0

    chunk_ids = [x.strip() for x in (args.tasks or "").split(",") if x.strip()]
    if not chunk_ids:
        return 0

    t0 = time.time()
    done = 0
    with V14RunStore(run_dir) as store:
        for idx, tid in enumerate(chunk_ids, 1):
            if check_pause_flag(run_id=args.run_id, root=ROOT) or (run_dir / "pause.flag").exists():
                print(f"[Stage 4] 检测到 pause.flag，安全退出。", flush=True)
                return 75
            entry = store.get_task(tid)
            if not entry or entry.get("user_locked"):
                continue
            cands = entry.get("candidates") or []
            frames = entry.get("frames") or []
            if not cands or not frames:
                continue
            reranked = rerank_scene_candidates(
                frames,
                cands,
                max_query_frames=5 if args.precision_max else 2,
                max_cand_previews=4 if args.precision_max else 1,
                max_candidates=30 if args.precision_max else 15,
            )
            keep_n = max(args.vlm_top_k, 5)
            gt_cand = next((c for c in cands if c.get("user_ground_truth")), None)
            if gt_cand:
                reranked = [c for c in reranked if c.get("scene_id") != gt_cand.get("scene_id")]
                trimmed = [gt_cand] + reranked[: keep_n - 1]
            else:
                trimmed = reranked[:keep_n]
            entry["candidates"] = trimmed
            entry["best"] = trimmed[0] if trimmed else None
            if trimmed:
                apply_v14_scoring_and_guardrails(entry)
                entry["stage_text"] = tmb.STAGE_TEXT.get(entry["stage"], entry.get("stage_text", ""))
                entry["progress"] = tmb.STAGE_PROGRESS.get(entry["stage"], entry.get("progress", 0))
            entry["v14_reranked"] = True
            entry["updated_at_utc"] = _utc_now()
            store.upsert_task(tid, entry)
            done += 1
            if idx % 5 == 0 or idx == len(chunk_ids):
                print(
                    f"[Stage 4] Rerank {idx}/{len(chunk_ids)} {tid} -> {entry.get('stage')} "
                    f"(rr={(entry.get('best') or {}).get('qwen_rerank_score')}, Commit={_get_process_commit_gb():.2f}GB)",
                    flush=True,
                )
    print(
        f"[Stage 4 分片完成] 处理={done}/{len(chunk_ids)}, 耗时={time.time() - t0:.1f}s, "
        f"Commit={_get_process_commit_gb():.2f}GB（即将退出归零）",
        flush=True,
    )
    return 0


def _worker_stage5_vlm(args: argparse.Namespace) -> int:
    apply_process_limits(max_ram_gb=8.0, max_threads=3, below_normal=True)
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    os.environ.setdefault("VLM_PROFILE", "v14")

    from lib.local_vlm_server import stop_local_vlm_server
    from lib.vlm_judge_client import get_vlm_judge_client, should_escalate_to_heavy_vlm

    vlm_client = get_vlm_judge_client(provider=None if args.vlm_backend == "auto" else args.vlm_backend)
    if not (vlm_client and vlm_client.enabled):
        print("[Stage 5] VLM 未启用，跳过。", flush=True)
        return 0

    chunk_ids = [x.strip() for x in (args.tasks or "").split(",") if x.strip()]
    if not chunk_ids:
        return 0

    t0 = time.time()
    enqueued_35b = 0
    with V14RunStore(run_dir) as store:
        for idx, tid in enumerate(chunk_ids, 1):
            if check_pause_flag(run_id=args.run_id, root=ROOT) or (run_dir / "pause.flag").exists():
                print(f"[Stage 5] 检测到 pause.flag，安全退出。", flush=True)
                stop_local_vlm_server()
                return 75
            entry = store.get_task(tid)
            if not entry or entry.get("user_locked") or not (entry.get("candidates") or []):
                continue
            fb = tmb.load_task_feedback(ROOT, tid)
            has_isolate = any(str(w).startswith("isolate:") for w in (entry.get("watermarks") or []))
            try:
                vlm_res = vlm_client.judge_candidates(
                    task_id=tid,
                    frame_paths=entry.get("frames") or [],
                    candidates=entry.get("candidates") or [],
                    max_candidates=args.vlm_top_k,
                    actor_hints=entry.get("actor_hints"),
                    watermarks=entry.get("watermarks"),
                    force_refresh=bool(args.vlm_refresh),
                    user_notes=fb.get("user_notes"),
                )
            except Exception as exc:
                vlm_res = {"source": "vlm_error", "verdict": "UNCERTAIN", "error": str(exc)}
            updated = tmb.apply_vlm_judgment(entry, vlm_res, has_isolate=has_isolate)
            updated["updated_at_utc"] = _utc_now()
            store.upsert_task(tid, updated)

            esc, esc_reason = should_escalate_to_heavy_vlm(updated.get("vlm") or {}, updated)
            if esc:
                store.enqueue_35b(tid, str(esc_reason or "uncertain_escalate"))
                enqueued_35b += 1

            vm = updated.get("vlm") or {}
            print(
                f"[Stage 5 4B {idx}/{len(chunk_ids)}] {tid} -> {updated.get('stage')} "
                f"({vm.get('verdict')} conf={vm.get('confidence')} esc35b={esc})",
                flush=True,
            )
    if not os.environ.get("LOCAL_VLM_KEEP_ALIVE"):
        stop_local_vlm_server()
    print(
        f"[Stage 5 4B 分片完成] 处理={len(chunk_ids)}, 入队pending_35b={enqueued_35b}, 耗时={time.time() - t0:.1f}s",
        flush=True,
    )
    return 0


def _worker_stage5_harvest_35b(args: argparse.Namespace) -> int:
    """35B 防卡死空闲收割器：仅在空闲且可用内存 >= 16 GB 时拉起 35B-Heretic，动键鼠立即优雅让出。"""
    run_dir = ROOT / "runs" / args.run_id
    with V14RunStore(run_dir) as store:
        queue = store.list_pending_35b()
    if not queue:
        print("[Stage 5 35B] pending_35b 队列为空，无需收割。", flush=True)
        return 0

    ok, reason, stats = can_run_heavy_35b(
        min_idle_s=args.idle_min_s,
        min_avail_ram_gb=args.ram_min_gb,
        force_idle=bool(args.force_idle_35b),
    )
    if not ok:
        print(
            f"[Stage 5 35B 延后] 队列待审={len(queue)} 条，当前不满足防卡死红线 ({reason})，"
            f"保持 pending_35b 持久化待空闲自动收割。",
            flush=True,
        )
        return 0

    tmb = _load_batch_module()
    from lib.local_vlm_server import stop_local_vlm_server
    from lib.vlm_judge_client import get_vlm_judge_client

    os.environ["VLM_PROFILE"] = "v14"
    os.environ["PIKPAK_RUNTIME_PROFILE"] = "v14_idle_max"
    vlm_client = get_vlm_judge_client(provider="local")
    if not (vlm_client and vlm_client.enabled):
        print("[Stage 5 35B] 本地 VLM 不可用。", flush=True)
        return 0

    vlm_client.switch_tier("precision_max")
    print(
        f"[Stage 5 35B 启动] 开始收割 pending_35b ({len(queue)} 条, idle={stats['idle_s']}s, avail_ram={stats['avail_ram_gb']}GB)...",
        flush=True,
    )
    done = 0
    try:
        with V14RunStore(run_dir) as store:
            for idx, item in enumerate(queue, 1):
                tid = item["task_id"]
                if check_pause_flag(run_id=args.run_id, root=ROOT) or (run_dir / "pause.flag").exists():
                    print("[Stage 5 35B] 检测到 pause.flag，优雅卸载 35B。", flush=True)
                    break
                entry = store.get_task(tid)
                if not entry or entry.get("user_locked"):
                    store.mark_35b_status(tid, "skipped")
                    continue
                fb = tmb.load_task_feedback(ROOT, tid)
                has_isolate = any(str(w).startswith("isolate:") for w in (entry.get("watermarks") or []))
                try:
                    heavy_res = vlm_client.judge_candidates(
                        task_id=tid,
                        frame_paths=entry.get("frames") or [],
                        candidates=entry.get("candidates") or [],
                        max_candidates=args.vlm_top_k,
                        actor_hints=entry.get("actor_hints"),
                        watermarks=entry.get("watermarks"),
                        force_refresh=True,
                        consistency_check=True,
                        user_notes=fb.get("user_notes"),
                    )
                except Exception as exc:
                    print(f"[Stage 5 35B warn] {tid} 推理异常: {exc}", flush=True)
                    continue
                updated = tmb.apply_vlm_judgment(entry, heavy_res, has_isolate=has_isolate)
                updated["vlm_escalated"] = True
                updated["updated_at_utc"] = _utc_now()
                store.upsert_task(tid, updated)
                store.mark_35b_status(tid, "done")
                done += 1
                hv = updated.get("vlm") or {}
                print(
                    f"[Stage 5 35B {idx}/{len(queue)}] {tid} -> {updated.get('stage')} "
                    f"({hv.get('verdict')} conf={hv.get('confidence')})",
                    flush=True,
                )
                yield_now, y_reason = should_yield_heavy_35b(force_idle=bool(args.force_idle_35b))
                if yield_now:
                    print(f"[Stage 5 35B 优雅让出] {y_reason}，已完成 {done}/{len(queue)} 条，立即卸载 35B 归还桌面。", flush=True)
                    break
    finally:
        stop_local_vlm_server()
    return 0


# ==============================================================================
# Parent Orchestrator（阶段编排 + 分片 Watchdog + 前端 JSON 导出）
# ==============================================================================
def _run_subprocess_stage(cmd: list[str], label: str, extra_env: dict[str, str] | None = None) -> int:
    env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
    if extra_env:
        env.update(extra_env)
    t0 = time.time()
    print(f"\n>>> [{label}] 启动独立子进程...", flush=True)
    res = subprocess.run(cmd, check=False, env=env)
    elapsed = time.time() - t0
    mem = get_system_memory_status()
    print(
        f"<<< [{label}] 子进程退出 code={res.returncode} 耗时={elapsed:.1f}s "
        f"(系统可用物理内存={mem.get('avail_gb', 0):.1f}GB/{mem.get('total_gb', 0):.1f}GB)",
        flush=True,
    )
    return res.returncode


def _sync_exports(
    tmb: Any,
    store: V14RunStore,
    all_tasks: list[dict[str, Any]],
    *,
    run_id: str,
    started_at: str,
    source: dict[str, Any],
    status: str,
    max_previews: int,
    export_results: bool = True,
) -> dict[str, Any]:
    task_map = store.load_all_tasks()
    ordered = [task_map.get(t["task_id"]) or tmb.queued_entry(t) for t in all_tasks]
    if export_results:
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
    return store.export_state_json(
        ordered,
        summarize_fn=tmb.summarize,
        run_id=run_id,
        status=status,
        started_at=started_at,
        source=source,
    )


def _run_orchestrator(args: argparse.Namespace) -> int:
    tmb = _load_batch_module()
    run_dir = ROOT / "runs" / args.run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    all_tasks = tmb.discover_tasks(ROOT)
    only = {x.strip() for x in (args.tasks or "").split(",") if x.strip()}
    selected_tasks = [t for t in all_tasks if (not only or t["task_id"] in only)]
    if args.limit > 0:
        selected_tasks = selected_tasks[: args.limit]

    source = {
        "decisions": "runs/visual-auto-20261026/decisions-all-auto-final.json",
        "candidates": "data/mike/candidates.json",
        "catalog": "data/catalog.sqlite",
        "threshold": args.threshold,
        "mode": "v14_stage_major_wal",
    }

    with V14RunStore(run_dir) as store:
        started_at = store.get_meta("started_at_utc") or _utc_now()
        store.set_meta("started_at_utc", started_at)
        store.set_meta("run_id", args.run_id)
        imported = store.import_legacy_results()
        if imported:
            print(f"[Orchestrator] 已从历史 results.json 导入 {imported} 条任务到 run.sqlite (WAL)", flush=True)

        existing = store.load_all_tasks()
        gt_all = tmb.load_ground_truth_benchmarks(ROOT)
        pending_ids: list[str] = []
        for t in selected_tasks:
            tid = t["task_id"]
            old = existing.get(tid) or {}
            is_locked = bool(tid in gt_all or old.get("user_locked"))
            if is_locked:
                continue
            if args.force or (old.get("stage") not in TERMINAL_STAGES):
                pending_ids.append(tid)
        store.set_meta("pending_task_ids", pending_ids)
        _sync_exports(
            tmb, store, all_tasks, run_id=args.run_id, started_at=started_at,
            source=source, status="running", max_previews=args.max_previews, export_results=False,
        )

    print(
        f"[Orchestrator] run_id={args.run_id} 总任务={len(all_tasks)} 本轮待算={len(pending_ids)} "
        f"chunk_size={args.chunk_size} max_frames={args.max_frames}",
        flush=True,
    )

    py = sys.executable
    self_script = str(Path(__file__).resolve())
    common_flags = [
        "--run-id", args.run_id,
        "--max-frames", str(args.max_frames),
        "--max-previews", str(args.max_previews),
        "--vlm-top-k", str(args.vlm_top_k),
        "--vlm-backend", args.vlm_backend,
        "--roma-variant", str(args.roma_variant),
        "--segmenter-backend", str(args.segmenter_backend),
    ]
    if args.precision_max:
        common_flags.append("--precision-max")
    if args.enable_tta:
        common_flags.append("--enable-tta")

    # ---- Stage 1 / 2a / 2b / 2c：特征预提取（各阶段独立子进程，Commit 严格归零） ----
    if pending_ids and not args.skip_precompute:
        for st_name, st_label in (
            ("stage1_seg", "Stage 1: SegFormer+U2Net 掩码预提取"),
            ("stage2a_qwen", "Stage 2a: Qwen3-VL-Embedding-2B 向量预提取"),
            ("stage2b_dino", "Stage 2b: DINOv3-L 纯背景向量预提取"),
            ("stage2c_siglip2", "Stage 2c: SigLIP2-so400m 纯服饰向量预提取"),
        ):
            rc = _run_subprocess_stage([py, "-u", self_script, "--worker-stage", st_name, *common_flags], st_label)
            if rc == 75:
                return 75
            if rc != 0:
                raise RuntimeError(f"{st_label} 失败（退出码 {rc}）")

    # ---- Stage 3：分片 Watchdog 几何验证 + V14 综合打分（每片退出归零 Commit） ----
    if pending_ids and not args.skip_score:
        batch_script = str(SCRIPTS_DIR / "twitter-match-batch.py")
        chunk_sz = max(1, int(args.chunk_size))
        total_chunks = (len(pending_ids) + chunk_sz - 1) // chunk_sz
        for ci in range(total_chunks):
            chunk = pending_ids[ci * chunk_sz : (ci + 1) * chunk_sz]
            label = f"Stage 3 ({ci + 1}/{total_chunks}): 几何精验+打分 ({len(chunk)} 任务: {chunk[0]}..{chunk[-1]})"
            cmd = [
                py, "-u", batch_script,
                "--run-id", args.run_id,
                "--engine", "v14",
                "--tasks", ",".join(chunk),
                "--max-frames", str(args.max_frames),
                "--max-previews", str(args.max_previews),
                "--threshold", str(args.threshold),
                "--fresh",
                "--no-vlm",
                "--no-rerank",
            ]
            if args.precision_max:
                cmd.append("--precision-max")
            if args.force:
                cmd.append("--force")
            rc = _run_subprocess_stage(
                cmd,
                label,
                extra_env={"PIKPAK_SINGLE_PROCESS": "1", "V14_SKIP_PHASE_A0": "1"},
            )
            # 每片结束立刻将 results.json 中本片完成的条目同步进 run.sqlite，保证 WAL 强一致
            with V14RunStore(run_dir) as store:
                rp = run_dir / "results.json"
                if rp.exists():
                    doc = json.loads(rp.read_text(encoding="utf-8"))
                    by_id = {str(r.get("task_id")): r for r in (doc.get("tasks") or []) if r.get("task_id")}
                    for tid in chunk:
                        if tid in by_id and by_id[tid].get("stage") in TERMINAL_STAGES:
                            store.upsert_task(tid, by_id[tid], commit=False)
                    store.conn.commit()
            if rc == 75:
                return 75
            if rc != 0:
                print(f"[Watchdog warn] {label} 非零退出 code={rc}，已保留 SQLite WAL 进度，继续后续分片检查...", flush=True)

    # ---- Stage 4：Qwen3-VL-Reranker 独立子进程精排 ----
    if not args.no_rerank:
        with V14RunStore(run_dir) as store:
            all_map = store.load_all_tasks()
        rerank_ids = [
            tid for tid in (pending_ids if pending_ids else [t["task_id"] for t in selected_tasks])
            if (all_map.get(tid) or {}).get("candidates")
            and not (all_map.get(tid) or {}).get("user_locked")
            and not (all_map.get(tid) or {}).get("v14_reranked")
            and len((all_map.get(tid) or {}).get("candidates") or []) > args.vlm_top_k
        ]
        if rerank_ids:
            r_chunk = max(1, int(args.rerank_chunk_size))
            for i in range(0, len(rerank_ids), r_chunk):
                sub = rerank_ids[i : i + r_chunk]
                rc = _run_subprocess_stage(
                    [py, "-u", self_script, "--worker-stage", "stage4_rerank", "--tasks", ",".join(sub), *common_flags],
                    f"Stage 4: Qwen3-VL-Reranker ({i + 1}..{i + len(sub)}/{len(rerank_ids)})",
                )
                with V14RunStore(run_dir) as store:
                    _sync_exports(
                        tmb, store, all_tasks, run_id=args.run_id, started_at=started_at,
                        source=source, status=("paused" if rc == 75 else "running"),
                        max_previews=args.max_previews, export_results=True,
                    )
                if rc == 75:
                    return 75

    # ---- Stage 5：VLM 4B 桌面安全终审 + 35B 空闲双档收割 ----
    if not args.no_vlm and args.vlm_backend != "none":
        with V14RunStore(run_dir) as store:
            all_map = store.load_all_tasks()
        vlm_ids = [
            tid for tid in [t["task_id"] for t in selected_tasks]
            if (all_map.get(tid) or {}).get("candidates")
            and not (all_map.get(tid) or {}).get("user_locked")
            and (args.vlm_refresh or not (all_map.get(tid) or {}).get("vlm"))
        ]
        if vlm_ids:
            v_chunk = 30
            for i in range(0, len(vlm_ids), v_chunk):
                sub = vlm_ids[i : i + v_chunk]
                extra_vlm = ["--vlm-refresh"] if args.vlm_refresh else []
                rc = _run_subprocess_stage(
                    [py, "-u", self_script, "--worker-stage", "stage5_vlm", "--tasks", ",".join(sub), *common_flags, *extra_vlm],
                    f"Stage 5 (4B): VLM 法医初审 ({i + 1}..{i + len(sub)}/{len(vlm_ids)})",
                )
                with V14RunStore(run_dir) as store:
                    _sync_exports(
                        tmb, store, all_tasks, run_id=args.run_id, started_at=started_at,
                        source=source, status=("paused" if rc == 75 else "running"),
                        max_previews=args.max_previews, export_results=True,
                    )
                if rc == 75:
                    return 75

        # 尝试 35B 空闲收割（不满足空闲或内存条件自动跳过并保留队列）
        harvest_cmd = [
            py, "-u", self_script,
            "--worker-stage", "stage5_harvest_35b",
            "--idle-min-s", str(args.idle_min_s),
            "--ram-min-gb", str(args.ram_min_gb),
            *common_flags,
        ]
        if args.force_idle_35b:
            harvest_cmd.append("--force-idle-35b")
        _run_subprocess_stage(harvest_cmd, "Stage 5 (35B): 空闲双档收割检查")

    # ---- 最终导出完整兼容 JSON ----
    with V14RunStore(run_dir) as store:
        final_state = _sync_exports(
            tmb, store, all_tasks, run_id=args.run_id, started_at=started_at,
            source=source, status="complete", max_previews=args.max_previews, export_results=True,
        )
    print(
        json.dumps(
            {
                "ok": True,
                "run_id": args.run_id,
                "status": final_state.get("status"),
                "counts": final_state.get("counts"),
                "pending_35b_count": final_state.get("pending_35b_count", 0),
            },
            ensure_ascii=False,
            indent=1,
        ),
        flush=True,
    )
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="V14 Stage-Major 阶段隔离批处理调度器")
    parser.add_argument("--run-id", default="v14-full-eval")
    parser.add_argument("--tasks", default="")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--max-frames", type=int, default=6)
    parser.add_argument("--max-previews", type=int, default=9)
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--vlm-top-k", type=int, default=5)
    parser.add_argument("--vlm-backend", default="auto", choices=["auto", "local", "deepseek", "venice", "none"])
    parser.add_argument("--vlm-refresh", action="store_true")
    parser.add_argument("--no-vlm", action="store_true")
    parser.add_argument("--no-rerank", action="store_true")
    parser.add_argument("--precision-max", action="store_true")
    parser.add_argument("--enable-tta", action="store_true", help="开启 P2 Multi-View TTA 双视图特征提取")
    parser.add_argument("--roma-variant", default="tiny_roma_v1_outdoor", choices=["tiny_roma_v1_outdoor", "roma_indoor", "roma_outdoor", "romav2"])
    parser.add_argument("--segmenter-backend", default="u2net", choices=["u2net", "birefnet"], help="前景抠图后端（u2net 或可选 birefnet）")
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--chunk-size", type=int, default=25, help="Stage 3 每个独立子进程处理的任务数")
    parser.add_argument("--rerank-chunk-size", type=int, default=40, help="Stage 4 每个独立子进程处理的任务数")
    parser.add_argument("--skip-precompute", action="store_true")
    parser.add_argument("--skip-score", action="store_true")
    parser.add_argument("--idle-min-s", type=float, default=600.0)
    parser.add_argument("--ram-min-gb", type=float, default=16.0)
    parser.add_argument("--force-idle-35b", action="store_true")
    parser.add_argument(
        "--worker-stage",
        default="",
        choices=["", "stage1_seg", "stage2a_qwen", "stage2b_dino", "stage2c_siglip2", "stage4_rerank", "stage5_vlm", "stage5_harvest_35b"],
    )
    args = parser.parse_args()
    if args.precision_max:
        if args.max_frames <= 6:
            args.max_frames = 14
        if not args.enable_tta:
            args.enable_tta = True
        if args.roma_variant == "tiny_roma_v1_outdoor":
            args.roma_variant = "roma_indoor"
    if args.enable_tta:
        os.environ["V14_ENABLE_TTA"] = "1"
    if args.roma_variant:
        os.environ["V14_ROMA_VARIANT"] = str(args.roma_variant)
    if args.segmenter_backend:
        os.environ["V14_SEGMENTER_BACKEND"] = str(args.segmenter_backend)

    if args.worker_stage == "stage1_seg":
        sys.exit(_worker_stage1_seg(args))
    if args.worker_stage == "stage2a_qwen":
        sys.exit(_worker_stage2a_qwen(args))
    if args.worker_stage == "stage2b_dino":
        sys.exit(_worker_stage2b_dino(args))
    if args.worker_stage == "stage2c_siglip2":
        sys.exit(_worker_stage2c_siglip2(args))
    if args.worker_stage == "stage4_rerank":
        sys.exit(_worker_stage4_rerank(args))
    if args.worker_stage == "stage5_vlm":
        sys.exit(_worker_stage5_vlm(args))
    if args.worker_stage == "stage5_harvest_35b":
        sys.exit(_worker_stage5_harvest_35b(args))

    sys.exit(_run_orchestrator(args))


if __name__ == "__main__":
    main()
