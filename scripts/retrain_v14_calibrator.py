#!/usr/bin/env python3
"""V14 阶段三（P2）：人工确认反馈回流重训校准器 + Split Conformal Prediction 离线对比评估。

读取：
- `data/twitter-match/labels/*.json`（工作台人工确认/标错黄金标签）
- `runs/<run_id>/results.json`（含全量候选特征）
输出：
- 5 折 GroupKFold OOF 评估对比（重训前先验/旧模型 vs 回流重训 + Conformal 标定）
- 原子更新 `data/visual/v14/calibrated_scorer.json` 与 `data/visual/v14/conformal_calibration.json`
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from lib.v14_calibrated_scorer import (
    DEFAULT_MODEL_PATH,
    apply_v14_scoring_and_guardrails,
    load_calibrated_model,
    train_and_save_calibrated_model,
)
from lib.v14_conformal import load_conformal_calibration


def _load_labels(root: Path) -> list[dict[str, Any]]:
    labels_dir = root / "data" / "twitter-match" / "labels"
    out: list[dict[str, Any]] = []
    if not labels_dir.exists():
        return out
    for p in sorted(labels_dir.glob("*.json")):
        try:
            obj = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(obj, dict) and obj.get("task_id"):
                out.append(obj)
        except Exception:
            continue
    return out


def _eval_gold(tasks_by_id: dict[str, dict[str, Any]], labels: list[dict[str, Any]], model: dict[str, Any], oof_probs: dict | None = None) -> dict[str, Any]:
    import copy

    pos_total = 0
    top1_hit = 0
    top5_hit = 0
    auto_total = 0
    auto_correct = 0
    auto_false_pos = 0
    conformal_singleton = 0
    conformal_ambig = 0
    conformal_empty = 0

    for l in labels:
        lbl = l.get("label")
        tid = str(l.get("task_id") or "")
        gt = str(l.get("judged_scene_id") or l.get("scene_id") or "")
        if lbl not in ("correct", "wrong") or not tid or not gt or tid not in tasks_by_id:
            continue
        ent = copy.deepcopy(tasks_by_id[tid])
        # 离线评估时剥离 user_ground_truth 标记以测试纯模型能力
        for c in ent.get("candidates") or []:
            c["user_ground_truth"] = False
        scored = apply_v14_scoring_and_guardrails(ent, model=model, oof_probs=oof_probs)
        cands = scored.get("candidates") or []
        best = scored.get("best") or {}
        best_sid = str(best.get("scene_id") or "")
        top5_sids = [str(c.get("scene_id") or "") for c in cands[:5]]
        conf_info = scored.get("conformal") or {}
        if conf_info.get("set_size") == 1:
            conformal_singleton += 1
        elif (conf_info.get("set_size") or 0) >= 2:
            conformal_ambig += 1
        elif conf_info:
            conformal_empty += 1

        if lbl == "correct":
            pos_total += 1
            if best_sid == gt:
                top1_hit += 1
            if gt in top5_sids:
                top5_hit += 1
            if scored.get("stage") == "auto_accept":
                auto_total += 1
                if best_sid == gt:
                    auto_correct += 1
                else:
                    auto_false_pos += 1
        elif lbl == "wrong":
            if scored.get("stage") == "auto_accept" and best_sid == gt:
                auto_total += 1
                auto_false_pos += 1

    return {
        "pos_total": pos_total,
        "recall_at_1": round(top1_hit / pos_total, 4) if pos_total else 0.0,
        "recall_at_5": round(top5_hit / pos_total, 4) if pos_total else 0.0,
        "auto_accept_total": auto_total,
        "auto_accept_correct": auto_correct,
        "auto_accept_fp": auto_false_pos,
        "auto_accept_fpr": round(auto_false_pos / auto_total, 4) if auto_total else 0.0,
        "conformal_singleton": conformal_singleton,
        "conformal_ambiguous": conformal_ambig,
        "conformal_empty": conformal_empty,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-id", default="v14-full-eval")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    labels = _load_labels(ROOT)
    gt_by_tid = {
        str(l["task_id"]): str(l.get("judged_scene_id") or l.get("scene_id") or "")
        for l in labels
        if l.get("label") == "correct" and l.get("task_id")
    }
    tasks_by_id: dict[str, dict[str, Any]] = {}
    # 合并历史基线与当前跑批，对黄金正样本优先保留包含目标 GT 且特征完整的候选池
    for src_path in (
        ROOT / "runs" / "twitter-match-current" / "results.json",
        ROOT / "runs" / args.run_id / "results.json",
    ):
        if not src_path.exists():
            continue
        doc = json.loads(src_path.read_text(encoding="utf-8"))
        for r in doc.get("tasks") or []:
            tid = str(r.get("task_id") or "")
            if not tid:
                continue
            cands = [c for c in (r.get("candidates") or []) if isinstance(c, dict)]
            has_feats = any(c.get("dino_similarity") is not None or c.get("face_similarity") is not None for c in cands)
            gt_sid = gt_by_tid.get(tid)
            has_gt = bool(gt_sid and any(str(c.get("scene_id")) == gt_sid for c in cands))
            if tid not in tasks_by_id:
                tasks_by_id[tid] = r
            else:
                prev_cands = [c for c in (tasks_by_id[tid].get("candidates") or []) if isinstance(c, dict)]
                prev_has_gt = bool(gt_sid and any(str(c.get("scene_id")) == gt_sid for c in prev_cands))
                if (has_gt and not prev_has_gt) or (has_gt == prev_has_gt and has_feats):
                    tasks_by_id[tid] = r

    old_model = load_calibrated_model(DEFAULT_MODEL_PATH)
    before = _eval_gold(tasks_by_id, labels, old_model)

    out_path = (ROOT / "runs" / args.run_id / "calibrated_scorer_dryrun.json") if args.dry_run else DEFAULT_MODEL_PATH
    new_model, oof_probs = train_and_save_calibrated_model(tasks_by_id, labels, output_path=out_path)
    after = _eval_gold(tasks_by_id, labels, new_model, oof_probs=oof_probs)
    conformal_cal = new_model.get("conformal") or load_conformal_calibration(out_path.with_name("conformal_calibration.json"))

    print(
        json.dumps(
            {
                "run_id": args.run_id,
                "labels_total": len(labels),
                "train_rows": new_model.get("train_rows", 0),
                "train_pos": new_model.get("train_pos", 0),
                "train_neg": new_model.get("train_neg", 0),
                "conformal": conformal_cal,
                "before": before,
                "after_oof": after,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
