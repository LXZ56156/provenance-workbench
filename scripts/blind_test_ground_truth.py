#!/usr/bin/env python3
"""V4 端到端真双盲黄金基准评测脚本（默认严格零注入真实全库召回）。

相比旧版在评估前把 `true_scene_id` 强行注入候选池的做法，V4 版本默认启用严格零注入模式
（`--no-inject` 默认开启；仅传 `--inject-gt` 才做有注入对比），完整走通：
1. 真实全库召回（research + actor + 8 厂牌人脸库 + Qwen3-VL/SigLIP 向量召回）；
2. Phase 1/2 全量特征打分（`score_rows`：去截断女脸优先 + SegFormer/LoFTR 前后景解剖）；
3. Phase 2.2 Cross-Encoder 重排（`Qwen3-VL-Reranker-2B` Top-25 -> Top-K）；
4. Phase 3 显存互斥交接与本地无审查 1v1 Pairwise VLM 仲裁 + CV×VLM 双向否决硬门禁。
"""
from __future__ import annotations

# 缓存/临时目录重定向必须在 torch/insightface/cv2 之前生效。
import sys as _cache_sys
from pathlib import Path as _CachePath

_cache_root = _CachePath(__file__).resolve().parents[1]
if str(_cache_root / "scripts") not in _cache_sys.path:
    _cache_sys.path.insert(0, str(_cache_root / "scripts"))
from lib.cache_paths import configure_cache_env as _configure_cache_env  # noqa: E402

_configure_cache_env()

import argparse
import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from lib.memory_guard import apply_process_limits, trim_process_working_set  # noqa: E402
from lib.visual_match_features import quality_frames  # noqa: E402
from lib.vlm_judge_client import get_vlm_judge_client  # noqa: E402

DB_PATH = ROOT / "data" / "catalog.sqlite"
GT_PATH = ROOT / "data" / "ground_truth_benchmarks.json"
DEFAULT_MAX_FRAMES = 6
DEFAULT_MAX_PREVIEWS = 9


def _load_batch_module():
    spec = importlib.util.spec_from_file_location("twitter_match_batch", ROOT / "scripts" / "twitter-match-batch.py")
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 scripts/twitter-match-batch.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _prepare_blind_entries(
    *,
    use_rerank: bool,
    inject_gt: bool,
    vlm_active: bool,
    limit: int,
) -> list[dict]:
    batch = _load_batch_module()
    with GT_PATH.open("r", encoding="utf-8") as f:
        ground_truth_all = json.load(f)

    all_tasks = {t["task_id"]: t for t in batch.discover_tasks(ROOT)}
    pools = batch.load_pool_map(ROOT / "data/mike/candidates.json")
    blocklist = batch.load_performer_blocklist(ROOT)
    frame_index = batch.build_frame_index(ROOT)

    conn = sqlite3.connect(DB_PATH)
    url_map = batch.catalog_scene_urls(conn)

    eval_tasks = []
    for task_id, gt_info in ground_truth_all.items():
        if gt_info.get("is_compilation"):
            continue
        expected = gt_info.get("scene_id")
        if not expected or str(expected).startswith("lead:"):
            continue
        eval_tasks.append((task_id, expected))

    if limit and limit > 0:
        eval_tasks = eval_tasks[:limit]

    print(f">>> 待测商业单篇黄金基准: {len(eval_tasks)} 项", flush=True)
    try:
        from lib.local_vlm_server import stop_local_vlm_server
        stop_local_vlm_server()
    except Exception:
        pass
    try:
        all_gt_frames = []
        for task_id, _ in eval_tasks:
            all_gt_frames.extend(quality_frames(frame_index.get(task_id, []), maximum=DEFAULT_MAX_FRAMES))
        if all_gt_frames:
            batch.precompute_v4_frame_embeddings(all_gt_frames)
    except Exception:
        pass
    prepared_entries: list[dict] = []
    for prep_idx, (task_id, true_scene_id) in enumerate(eval_tasks, 1):
        task = all_tasks.get(task_id) or {"task_id": task_id, "metadata": {}}
        frames = quality_frames(frame_index.get(task_id, []), maximum=DEFAULT_MAX_FRAMES)
        if not frames:
            continue

        watermarks = batch.detect_watermarks(frames)
        detected_studios = [w for w in watermarks if not w.startswith("isolate:")]
        actor_hints = batch.load_performer_hints(ROOT, task_id)

        rows: list[dict] = []
        pool_task = pools.get(task_id)
        if pool_task:
            rows.extend(batch.rows_from_mike_pool(pool_task, conn, 50, DEFAULT_MAX_PREVIEWS))
        seen = {r["scene_id"] for r in rows}

        for r in batch.rows_from_research(ROOT, task_id, conn, url_map, 24, DEFAULT_MAX_PREVIEWS):
            if r["scene_id"] not in seen:
                rows.append(r)
                seen.add(r["scene_id"])

        primary_st = detected_studios[0] if detected_studios else None
        for r in batch.rows_from_catalog_actors(conn, actor_hints, primary_st, limit=50):
            if r["scene_id"] not in seen:
                rows.append(r)
                seen.add(r["scene_id"])

        for r in batch.rows_from_performer_hints(conn, task_id, ROOT, 24, DEFAULT_MAX_PREVIEWS):
            if r["scene_id"] not in seen:
                rows.append(r)
                seen.add(r["scene_id"])

        for frow in batch.rows_from_face_index(
            frames, conn, max_candidates=30, max_previews=DEFAULT_MAX_PREVIEWS, detected_studios=detected_studios
        ):
            sid = frow["scene_id"]
            if sid in seen:
                for ex in rows:
                    if ex["scene_id"] == sid:
                        ex["face_index_sim"] = frow.get("face_index_sim")
            else:
                rows.append(frow)
                seen.add(sid)

        for vrow in batch.rows_from_visual_index(
            frames, conn, 50, DEFAULT_MAX_PREVIEWS, detected_studios=detected_studios
        ):
            if vrow["scene_id"] not in seen:
                rows.append(vrow)
                seen.add(vrow["scene_id"])

        rows = [r for r in rows if not batch.row_quality_blocked(conn, r, blocklist)]
        seen_post = {r["scene_id"] for r in rows}
        in_recall_pool = true_scene_id in seen_post

        if inject_gt and not in_recall_pool:
            cur = conn.cursor()
            s_row = cur.execute("SELECT title, studio_id, url FROM scenes WHERE id=?", (true_scene_id,)).fetchone()
            previews = batch.existing_previews(conn, true_scene_id, DEFAULT_MAX_PREVIEWS)
            if previews:
                rows.append({
                    "scene_id": true_scene_id,
                    "title": s_row[0] if s_row else true_scene_id,
                    "studio": (s_row[1] or "").lower() if s_row else "",
                    "url": s_row[2] if s_row else "",
                    "previews": previews,
                    "reason": "gt_injected",
                })

        if not rows:
            continue

        scored_rows = batch.score_rows(
            frames, rows, detected_studios=detected_studios, soft_veto=vlm_active
        )
        print(
            f"  [PhaseA {prep_idx}/{len(eval_tasks)}] {task_id} 召回={len(scored_rows)} 真值在池={in_recall_pool} CV_Top1={scored_rows[0]['scene_id']}",
            flush=True,
        )
        prepared_entries.append({
            "task_id": task_id,
            "true_scene_id": true_scene_id,
            "in_recall_pool": in_recall_pool,
            "frames": frames,
            "watermarks": watermarks,
            "actor_hints": actor_hints,
            "cand_scores": scored_rows,
        })
    conn.close()

    batch.clear_phase_a_caches()
    if use_rerank:
        try:
            from lib.qwen_vl_retrieval import is_qwen_rerank_available, rerank_scene_candidates
            if is_qwen_rerank_available():
                print(f">>> Phase B: Qwen3-VL-Reranker-2B 跨模态精排 ({len(prepared_entries)} 项)...", flush=True)
                for idx, entry in enumerate(prepared_entries, 1):
                    entry["cand_scores"] = rerank_scene_candidates(
                        entry["frames"], entry["cand_scores"],
                        max_query_frames=2, max_cand_previews=1, max_candidates=15,
                    )
                    if idx % 5 == 0 or idx == len(prepared_entries):
                        top_c = entry["cand_scores"][0]
                        print(f"  [Rerank {idx}/{len(prepared_entries)}] {entry['task_id']} Top1={top_c['scene_id']} rr={top_c.get('qwen_rerank_score')}", flush=True)
        except Exception as exc:
            print(f"[warn] Reranker 执行跳过: {exc}", flush=True)

    try:
        from lib.qwen_vl_retrieval import unload_qwen_vl_models
        unload_qwen_vl_models(also_unload_loftr=True)
    except Exception:
        pass
    trim_process_working_set()
    return prepared_entries


def run_blind_test(
    *,
    use_vlm: bool = True,
    vlm_backend: str | None = None,
    use_rerank: bool = True,
    inject_gt: bool = False,
    top_k: int = 5,
    force_vlm: bool = False,
    limit: int = 0,
    phase_ab_only: bool = False,
    phase_c_only: bool = False,
) -> dict:
    apply_process_limits(max_ram_gb=12.5, max_threads=4, below_normal=True)
    vlm_client = None if (not use_vlm or vlm_backend == "none") else get_vlm_judge_client(provider=vlm_backend)
    vlm_active = bool(vlm_client and vlm_client.enabled)

    prepared_cache_path = ROOT / "runs" / "blind-test-prepared.json"
    if (
        vlm_active
        and not phase_ab_only
        and not phase_c_only
        and os.environ.get("PIKPAK_SINGLE_PROCESS") != "1"
        and "pytest" not in sys.modules
    ):
        print(">>> 启用阶段进程隔离：先在独立子进程执行 Phase A+B（结束后归零全部 PyTorch/CUDA 内存）...", flush=True)
        ab_cmd = [sys.executable, str(Path(__file__).resolve()), *sys.argv[1:], "--phase-ab-only"]
        ab_res = subprocess.run(ab_cmd, check=False)
        if ab_res.returncode != 0:
            raise RuntimeError(f"blind_test Phase A+B 子进程失败（退出码 {ab_res.returncode}）")
        phase_c_only = True
        trim_process_working_set(release_cuda=False)

    mode_tag = "ORACLE_INJECT_GT(有注入对照组)" if inject_gt else "STRICT_ZERO_INJECT(真实端到端盲测)"
    print("=" * 80, flush=True)
    print(
        f">>> V4 黄金基准评测 [{mode_tag}] | Rerank={use_rerank} | VLM={vlm_client.config.provider + ':' + vlm_client.config.model if vlm_active and vlm_client.config else 'OFF'}",
        flush=True,
    )
    print("=" * 80, flush=True)

    if phase_c_only and prepared_cache_path.exists():
        prepared_entries = json.loads(prepared_cache_path.read_text(encoding="utf-8"))
        print(f">>> Phase C 轻量进程接力：已加载 {len(prepared_entries)} 项精排候选", flush=True)
    else:
        prepared_entries = _prepare_blind_entries(
            use_rerank=use_rerank,
            inject_gt=inject_gt,
            vlm_active=vlm_active,
            limit=limit,
        )

    if phase_ab_only:
        prepared_cache_path.parent.mkdir(parents=True, exist_ok=True)
        prepared_cache_path.write_text(json.dumps(prepared_entries, ensure_ascii=False), encoding="utf-8")
        print(f">>> Phase A+B 子进程已落盘 {len(prepared_entries)} 项精排候选至 {prepared_cache_path}，退出归零 CUDA Commit", flush=True)
        return {"prepared": len(prepared_entries)}

    vlm_results_by_id: dict[str, dict] = {}
    if vlm_active and vlm_client is not None:
        try:
            is_local = bool(vlm_client.config and vlm_client.config.provider == "local")
            print(
                f">>> Phase C: VLM 1v1 Pairwise 裁决 ({len(prepared_entries)} 项, local={is_local}, top_k={top_k})...",
                flush=True,
            )
            for v_idx, entry in enumerate(prepared_entries, 1):
                tid = entry["task_id"]
                try:
                    vlm_res = vlm_client.judge_candidates(
                        task_id=tid,
                        frame_paths=entry["frames"],
                        candidates=entry["cand_scores"][:top_k],
                        max_candidates=top_k,
                        actor_hints=entry["actor_hints"],
                        watermarks=entry["watermarks"],
                        force_refresh=force_vlm,
                    )
                except Exception as exc:
                    vlm_res = {"source": "vlm_error", "verdict": "UNCERTAIN", "error": str(exc)}
                vlm_results_by_id[tid] = vlm_res
                print(
                    f"  [VLM {v_idx}/{len(prepared_entries)}] {tid} -> {vlm_res.get('verdict')}({vlm_res.get('confidence')}) sid={vlm_res.get('matched_scene_id')}",
                    flush=True,
                )
        finally:
            if vlm_client.config and vlm_client.config.provider == "local":
                try:
                    from lib.local_vlm_server import stop_local_vlm_server
                    stop_local_vlm_server()
                except Exception:
                    pass
            trim_process_working_set()

    test_records = []
    recall_hit = 0
    cv_top1_correct = 0
    pre_vlm_top5_correct = 0
    top1_correct = 0
    top3_correct = 0
    vlm_auto_correct = 0
    vlm_auto_total = 0

    for idx, entry in enumerate(prepared_entries, 1):
        tid = entry["task_id"]
        true_scene_id = entry["true_scene_id"]
        cand_scores = list(entry["cand_scores"])
        if entry["in_recall_pool"]:
            recall_hit += 1
        cv_top1 = cand_scores[0]["scene_id"]
        if cv_top1 == true_scene_id:
            cv_top1_correct += 1
        if true_scene_id in [c["scene_id"] for c in cand_scores[:top_k]]:
            pre_vlm_top5_correct += 1

        vlm_res = vlm_results_by_id.get(tid)
        if vlm_res and vlm_res.get("matched_scene_id"):
            matched_sid = vlm_res["matched_scene_id"]
            cand_scores.sort(key=lambda c: (1 if c["scene_id"] == matched_sid else 0, c["score"]), reverse=True)
            if vlm_res.get("auto_eligible"):
                vlm_auto_total += 1
                if matched_sid == true_scene_id:
                    vlm_auto_correct += 1

        ranked_scene_ids = [c["scene_id"] for c in cand_scores]
        is_top1 = ranked_scene_ids[0] == true_scene_id
        is_top3 = true_scene_id in ranked_scene_ids[:3]
        if is_top1:
            top1_correct += 1
        if is_top3:
            top3_correct += 1

        chosen_top1 = cand_scores[0]
        true_rank = ranked_scene_ids.index(true_scene_id) + 1 if true_scene_id in ranked_scene_ids else -1
        vlm_note = f" | VLM={vlm_res.get('verdict')}({vlm_res.get('confidence')})" if vlm_res else ""
        status_str = "✅ 命中Top-1" if is_top1 else f"❌ 第{true_rank}(在池={entry['in_recall_pool']})"
        print(f"[{idx:02d}/{len(prepared_entries)}] {tid}: {status_str} -> [{chosen_top1['studio']}] {chosen_top1['title']}{vlm_note}", flush=True)

        clean_cands = [{k: v for k, v in c.items() if k != "previews"} for c in cand_scores[:10]]
        test_records.append({
            "task_id": tid,
            "true_scene_id": true_scene_id,
            "in_recall_pool": entry["in_recall_pool"],
            "cv_top1_scene_id": cv_top1,
            "is_top1": is_top1,
            "is_top3": is_top3,
            "true_rank": true_rank,
            "vlm": {
                "verdict": vlm_res.get("verdict"),
                "confidence": vlm_res.get("confidence"),
                "auto_eligible": vlm_res.get("auto_eligible"),
                "guardrail_triggered": vlm_res.get("guardrail_triggered"),
                "matched_scene_id": vlm_res.get("matched_scene_id"),
                "reason": vlm_res.get("reason"),
            } if vlm_res else None,
            "top_candidates": clean_cands,
        })

    n = len(test_records)
    report = {
        "summary": {
            "inject_gt": inject_gt,
            "use_rerank": use_rerank,
            "total_tested": n,
            "recall_pool_hit": recall_hit,
            "recall_pool_rate": round(recall_hit / n * 100, 2) if n else 0.0,
            "pre_vlm_top1_correct": cv_top1_correct,
            "pre_vlm_top1_accuracy": round(cv_top1_correct / n * 100, 2) if n else 0.0,
            "pre_vlm_topk_correct": pre_vlm_top5_correct,
            "pre_vlm_topk_recall": round(pre_vlm_top5_correct / n * 100, 2) if n else 0.0,
            "top1_correct": top1_correct,
            "top1_accuracy": round(top1_correct / n * 100, 2) if n else 0.0,
            "top3_correct": top3_correct,
            "top3_recall": round(top3_correct / n * 100, 2) if n else 0.0,
            "vlm_enabled": vlm_active,
            "vlm_model": vlm_client.config.model if vlm_active and vlm_client and vlm_client.config else None,
            "vlm_auto_total": vlm_auto_total,
            "vlm_auto_correct": vlm_auto_correct,
        },
        "records": test_records,
    }

    print("\n" + "=" * 80)
    print(f">>> V4 黄金基准评测汇总 [{mode_tag}]")
    print(f"全库召回命中: {recall_hit}/{n} ({report['summary']['recall_pool_rate']}%) | V4精排Top-{top_k}召回: {pre_vlm_top5_correct}/{n} ({report['summary']['pre_vlm_topk_recall']}%)")
    print(f"Pre-VLM Top-1: {cv_top1_correct}/{n} ({report['summary']['pre_vlm_top1_accuracy']}%) -> Final Top-1: {top1_correct}/{n} ({report['summary']['top1_accuracy']}%)")
    if vlm_active:
        print(f"VLM Auto-Accept 精准度: {vlm_auto_correct}/{vlm_auto_total}")
    print("=" * 80)

    out_file = ROOT / "data" / "blind_test_ground_truth_report.json"
    out_file.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"报告已保存: {out_file}")
    return report


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--no-vlm", action="store_true")
    p.add_argument("--vlm-backend", default="auto", choices=["auto", "local", "deepseek", "venice", "none"])
    p.add_argument("--no-rerank", action="store_true")
    p.add_argument("--inject-gt", action="store_true", help="对照组：强制将真值注入候选池（默认关闭，严格零注入）")
    p.add_argument("--top-k", type=int, default=5)
    p.add_argument("--force-vlm", action="store_true")
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--phase-ab-only", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--phase-c-only", action="store_true", help=argparse.SUPPRESS)
    args = p.parse_args()
    run_blind_test(
        use_vlm=not (args.no_vlm or args.vlm_backend == "none"),
        vlm_backend=None if args.vlm_backend == "auto" else args.vlm_backend,
        use_rerank=not args.no_rerank,
        inject_gt=bool(args.inject_gt),
        top_k=args.top_k,
        force_vlm=args.force_vlm,
        limit=args.limit,
        phase_ab_only=bool(args.phase_ab_only),
        phase_c_only=bool(args.phase_c_only),
    )
