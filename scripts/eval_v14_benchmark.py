#!/usr/bin/env python3
"""V14 离线只读评测脚本（Benchmark Harness）。

严格只读：不修改 labels/*.json、results.json 或 catalog.sqlite。
支持评测任意 results.json（默认 runs/twitter-match-current/results.json），
也支持通过 --rescore v14 对候选列表做离线 V14 融合与护栏回放对比。
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

DEFAULT_RESULTS = ROOT / "runs" / "twitter-match-current" / "results.json"
DEFAULT_LABELS_DIR = ROOT / "data" / "twitter-match" / "labels"
DEFAULT_COMPILATIONS_GT = ROOT / "data" / "eval" / "compilations_gt.json"
KEY_CASES = ("TW-0010", "TW-0155", "TW-0177", "TW-0249", "TW-0076", "TW-0437", "TW-0441")


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_labels(labels_dir: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for f in sorted(glob.glob(str(labels_dir / "*.json"))):
        try:
            data = load_json(Path(f))
            if isinstance(data, dict) and data.get("task_id"):
                rows.append(data)
        except Exception:
            continue
    return rows


def compute_boundary_f1(
    pred_segments: list[dict[str, Any]],
    gt_segments: list[dict[str, Any]],
    tolerance_s: float = 2.0,
) -> dict[str, Any]:
    """按分段起始边界（±tolerance_s）计算合集切分 Precision / Recall / F1。"""
    if not gt_segments:
        return {"evaluated": False, "precision": None, "recall": None, "f1": None, "matched": 0, "pred": len(pred_segments), "gt": 0}
    pred_starts = []
    for seg in pred_segments or []:
        if isinstance(seg, dict) and seg.get("start_seconds") is not None:
            try:
                pred_starts.append(float(seg["start_seconds"]))
            except (TypeError, ValueError):
                pass
    gt_starts = [float(s["start_seconds"]) for s in gt_segments]
    used_pred: set[int] = set()
    matched = 0
    for gs in gt_starts:
        best_idx = None
        best_dist = tolerance_s + 1e-9
        for idx, ps in enumerate(pred_starts):
            if idx in used_pred:
                continue
            dist = abs(ps - gs)
            if dist <= tolerance_s and dist < best_dist:
                best_dist = dist
                best_idx = idx
        if best_idx is not None:
            used_pred.add(best_idx)
            matched += 1
    p = matched / len(pred_starts) if pred_starts else 0.0
    r = matched / len(gt_starts) if gt_starts else 0.0
    f1 = (2 * p * r / (p + r)) if (p + r) > 0 else 0.0
    return {
        "evaluated": True,
        "precision": round(p, 4),
        "recall": round(r, 4),
        "f1": round(f1, 4),
        "matched": matched,
        "pred": len(pred_starts),
        "gt": len(gt_starts),
    }


def _extract_gt_scene_id(label_row: dict[str, Any]) -> str | None:
    sid = label_row.get("judged_scene_id") or label_row.get("scene_id")
    return str(sid).strip() if sid else None


def evaluate_results(
    tasks_by_id: dict[str, dict[str, Any]],
    labels: list[dict[str, Any]],
    compilations_gt: dict[str, Any] | None = None,
) -> dict[str, Any]:
    label_counts = Counter(l.get("label") for l in labels)
    stage_counts = Counter(t.get("stage") for t in tasks_by_id.values())

    correct_total = 0
    correct_with_gt = 0
    correct_unlinked = 0
    correct_missing_task = 0
    r1 = r5 = r20 = miss = 0
    auto_correct = 0
    auto_wrong_on_correct = 0
    auto_unlinked_on_correct = 0
    auto_wrong_details: list[dict[str, Any]] = []

    for l in labels:
        if l.get("label") != "correct":
            continue
        correct_total += 1
        tid = str(l["task_id"])
        gt = _extract_gt_scene_id(l)
        t = tasks_by_id.get(tid)
        if not t:
            correct_missing_task += 1
            continue
        stage = t.get("stage")
        auto = t.get("auto") or {}
        auto_sid = auto.get("scene_id") or (t.get("best") or {}).get("scene_id")
        if not gt:
            correct_unlinked += 1
            if stage == "auto_accept":
                auto_unlinked_on_correct += 1
            continue
        correct_with_gt += 1
        cands = t.get("candidates") or []
        ids = [c.get("scene_id") for c in cands]
        rank = (ids.index(gt) + 1) if gt in ids else -1
        if rank == 1:
            r1 += 1
        if 1 <= rank <= 5:
            r5 += 1
        if 1 <= rank <= 20:
            r20 += 1
        if rank == -1:
            miss += 1

        if stage == "auto_accept":
            if auto_sid == gt:
                auto_correct += 1
            else:
                auto_wrong_on_correct += 1
                auto_wrong_details.append({
                    "task_id": tid,
                    "gt_scene_id": gt,
                    "pred_scene_id": auto_sid,
                    "rank_of_gt": rank,
                    "auto_reason": auto.get("reason") or t.get("reason"),
                })

    # 负样本（label == 'wrong'）：检查是否仍对已知错误 scene_id 或任意 scene_id 触发 auto_accept
    wrong_total = 0
    wrong_same_scene_auto = 0
    wrong_any_auto = 0
    wrong_same_scene_details: list[dict[str, Any]] = []
    for l in labels:
        if l.get("label") != "wrong":
            continue
        wrong_total += 1
        tid = str(l["task_id"])
        bad_sid = _extract_gt_scene_id(l)
        t = tasks_by_id.get(tid)
        if not t:
            continue
        if t.get("stage") == "auto_accept":
            wrong_any_auto += 1
            auto_sid = (t.get("auto") or {}).get("scene_id") or (t.get("best") or {}).get("scene_id")
            if bad_sid and auto_sid == bad_sid:
                wrong_same_scene_auto += 1
                wrong_same_scene_details.append({
                    "task_id": tid,
                    "rejected_scene_id": bad_sid,
                    "auto_reason": (t.get("auto") or {}).get("reason") or t.get("reason"),
                })

    auto_evaluated_total = auto_correct + auto_wrong_on_correct
    auto_precision = (auto_correct / auto_evaluated_total) if auto_evaluated_total > 0 else 1.0
    auto_coverage = (auto_correct / correct_with_gt) if correct_with_gt > 0 else 0.0
    fpr_on_correct = (auto_wrong_on_correct / correct_with_gt) if correct_with_gt > 0 else 0.0
    fpr_on_wrong_same = (wrong_same_scene_auto / wrong_total) if wrong_total > 0 else 0.0

    # 合集评测
    comp_items = (compilations_gt or {}).get("items") or []
    tol_s = float((compilations_gt or {}).get("tolerance_seconds") or 2.0)
    comp_detected = 0
    comp_non_empty_segs = 0
    comp_f1_scores: list[float] = []
    comp_details: list[dict[str, Any]] = []
    for item in comp_items:
        tid = item["task_id"]
        t = tasks_by_id.get(tid) or {}
        is_comp = bool(t.get("compilation"))
        segs = t.get("segments") or []
        if is_comp:
            comp_detected += 1
        if len(segs) > 0:
            comp_non_empty_segs += 1
        bf1 = compute_boundary_f1(segs, item.get("segments_gt") or [], tolerance_s=tol_s)
        if bf1["evaluated"] and bf1["f1"] is not None:
            comp_f1_scores.append(float(bf1["f1"]))
        comp_details.append({
            "task_id": tid,
            "detected": is_comp,
            "stage": t.get("stage"),
            "pred_segments": len(segs),
            "boundary_f1": bf1["f1"],
        })

    # 重点关注案例快照
    key_cases_snapshot: dict[str, Any] = {}
    label_by_id = {str(l["task_id"]): l for l in labels}
    for tid in KEY_CASES:
        t = tasks_by_id.get(tid)
        if not t:
            continue
        cands = t.get("candidates") or []
        gt = _extract_gt_scene_id(label_by_id.get(tid, {})) if label_by_id.get(tid, {}).get("label") == "correct" else None
        ids = [c.get("scene_id") for c in cands]
        rank = (ids.index(gt) + 1) if (gt and gt in ids) else None
        c0 = cands[0] if cands else {}
        key_cases_snapshot[tid] = {
            "stage": t.get("stage"),
            "auto_reason": (t.get("auto") or {}).get("reason") or t.get("reason"),
            "gt_scene_id": gt,
            "gt_rank": rank,
            "top1_scene_id": c0.get("scene_id"),
            "top1_score": c0.get("score"),
            "top1_v14_prob": c0.get("v14_prob"),
            "top1_face": c0.get("face_similarity"),
            "top1_ransac": c0.get("ransac_inliers"),
            "top1_fg": c0.get("fg_inliers"),
            "top1_bg": c0.get("bg_inliers"),
            "guardrail_reasons": (t.get("auto") or {}).get("v14_guardrails") or [],
        }

    return {
        "total_tasks": len(tasks_by_id),
        "stage_counts": dict(stage_counts),
        "label_counts": {str(k): v for k, v in label_counts.items()},
        "golden_correct": {
            "total_labeled_correct": correct_total,
            "evaluated_with_gt": correct_with_gt,
            "unlinked_correct": correct_unlinked,
            "missing_from_results": correct_missing_task,
            "recall_at_1": round(r1 / max(1, correct_with_gt), 4),
            "recall_at_5": round(r5 / max(1, correct_with_gt), 4),
            "recall_at_20": round(r20 / max(1, correct_with_gt), 4),
            "r1_count": r1,
            "r5_count": r5,
            "r20_count": r20,
            "miss_count": miss,
            "auto_accept_correct": auto_correct,
            "auto_accept_wrong": auto_wrong_on_correct,
            "auto_accept_unlinked_correct": auto_unlinked_on_correct,
            "auto_accept_precision": round(auto_precision, 4),
            "auto_accept_coverage": round(auto_coverage, 4),
            "fpr_on_correct": round(fpr_on_correct, 4),
            "auto_wrong_details": auto_wrong_details,
        },
        "golden_wrong": {
            "total_labeled_wrong": wrong_total,
            "same_rejected_scene_auto_accept": wrong_same_scene_auto,
            "any_auto_accept": wrong_any_auto,
            "fpr_same_rejected_scene": round(fpr_on_wrong_same, 4),
            "same_scene_details": wrong_same_scene_details,
        },
        "compilations": {
            "total_gt": len(comp_items),
            "detected": comp_detected,
            "non_empty_segments": comp_non_empty_segs,
            "mean_boundary_f1": round(sum(comp_f1_scores) / len(comp_f1_scores), 4) if comp_f1_scores else None,
            "details": comp_details,
        },
        "key_cases": key_cases_snapshot,
    }


def format_report(report: dict[str, Any], title: str = "V14 Benchmark Report") -> str:
    gc = report["golden_correct"]
    gw = report["golden_wrong"]
    cp = report["compilations"]
    lines = [
        f"=== {title} ===",
        f"Tasks: {report['total_tasks']} | Stages: {report['stage_counts']}",
        f"Labels: {report['label_counts']}",
        "",
        "[Golden Correct Set]",
        f"  Evaluated (with GT scene_id): {gc['evaluated_with_gt']} / {gc['total_labeled_correct']} (unlinked={gc['unlinked_correct']}, missing={gc['missing_from_results']})",
        f"  Recall@1 : {gc['r1_count']}/{gc['evaluated_with_gt']} ({gc['recall_at_1']*100:.2f}%)",
        f"  Recall@5 : {gc['r5_count']}/{gc['evaluated_with_gt']} ({gc['recall_at_5']*100:.2f}%)",
        f"  Recall@20: {gc['r20_count']}/{gc['evaluated_with_gt']} ({gc['recall_at_20']*100:.2f}%)",
        f"  MISS     : {gc['miss_count']}/{gc['evaluated_with_gt']}",
        f"  Auto-Accept Precision: {gc['auto_accept_correct']}/{gc['auto_accept_correct'] + gc['auto_accept_wrong']} ({gc['auto_accept_precision']*100:.2f}%) | Wrong Auto: {gc['auto_accept_wrong']} | Coverage: {gc['auto_accept_coverage']*100:.2f}%",
    ]
    if gc["auto_wrong_details"]:
        lines.append("  Auto-Accept Wrong Details:")
        for d in gc["auto_wrong_details"]:
            lines.append(f"    - {d['task_id']}: pred={d['pred_scene_id']} vs gt={d['gt_scene_id']} (gt_rank={d['rank_of_gt']}, reason={d['auto_reason']})")
    lines.extend([
        "",
        "[Golden Wrong Set]",
        f"  Total labeled wrong: {gw['total_labeled_wrong']} | Same rejected scene auto_accept: {gw['same_rejected_scene_auto_accept']} (FPR={gw['fpr_same_rejected_scene']*100:.2f}%) | Any auto_accept: {gw['any_auto_accept']}",
        "",
        "[Compilations]",
        f"  Detected: {cp['detected']}/{cp['total_gt']} | Non-empty segments: {cp['non_empty_segments']}/{cp['total_gt']} | Mean Boundary F1: {cp['mean_boundary_f1']}",
        "",
        "[Key Cases]",
    ])
    for tid, info in report["key_cases"].items():
        lines.append(
            f"  {tid}: stage={info['stage']} gt_rank={info['gt_rank']} top1={info['top1_scene_id']} "
            f"sc={info['top1_score']} v14_p={info['top1_v14_prob']} face={info['top1_face']} "
            f"inl={info['top1_ransac']}(fg={info['top1_fg']},bg={info['top1_bg']}) reason={info['auto_reason']}"
        )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="V14 离线只读评测基准脚本")
    parser.add_argument("--results", type=Path, default=DEFAULT_RESULTS, help="待评测的 results.json 路径")
    parser.add_argument("--labels-dir", type=Path, default=DEFAULT_LABELS_DIR, help="人工标注目录")
    parser.add_argument("--compilations-gt", type=Path, default=DEFAULT_COMPILATIONS_GT, help="合集真值 JSON 路径")
    parser.add_argument("--rescore", choices=["none", "v14"], default="none", help="是否对候选列表做 V14 离线重打分与护栏回放")
    parser.add_argument("--json-out", type=Path, default=None, help="可选：将评测结果 JSON 写入指定路径")
    args = parser.parse_args()

    raw = load_json(args.results)
    tasks = raw.get("tasks") if isinstance(raw, dict) else raw
    tasks_by_id = {str(t["task_id"]): t for t in (tasks or []) if isinstance(t, dict) and t.get("task_id")}
    labels = load_labels(args.labels_dir)
    comp_gt = load_json(args.compilations_gt) if args.compilations_gt.exists() else None

    if args.rescore == "v14":
        from lib.v14_calibrated_scorer import rescore_tasks_offline
        tasks_by_id = rescore_tasks_offline(tasks_by_id, labels=labels)
        title = "V14 Phase 1 Offline Rescore + Guardrails Report"
    else:
        title = "V13.2 Baseline Benchmark Report"

    report = evaluate_results(tasks_by_id, labels, comp_gt)
    print(format_report(report, title=title))
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
