#!/usr/bin/env python3
"""V14 阶段三（P2）：开放集 Split Conformal Prediction 统计标定模块。

在有限人工反馈样本下提供带统计误判率上界保证（<= alpha，默认 0.5%）的候选集 C_alpha(x)：
- |C_alpha(x)| == 1：唯一统计显著候选（叠加刚性护栏通过后可 auto_accept）；
- |C_alpha(x)| >= 2：存在多个不可排除候选，直接送 Stage 5 VLM 法庭做 Pairwise 两两对决；
- |C_alpha(x)| == 0：无候选达到统计置信下界，标记为疑似库外（OUT_OF_CATALOG）提示。
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Sequence

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFORMAL_PATH = ROOT / "data" / "visual" / "v14" / "conformal_calibration.json"


def fit_split_conformal(
    pos_probs: Sequence[float],
    neg_probs: Sequence[float],
    *,
    alpha: float = 0.005,
    min_prob_floor: float = 0.72,
) -> dict[str, Any]:
    """基于正负样本概率分布计算 Split Conformal 非一致性阈值 q_hat。

    为了同时兼顾低误判率（假阳性 <= alpha）与高覆盖率：
    - 基于负样本（错误候选）概率上分位数计算安全下界 p_min_neg，保证在有限校准集上
      错误候选误入 C_alpha(x) 的概率受控在 alpha 以内；
    - 记录正样本非一致性分位数 q_pos，供工作台审计覆盖率与置信区间。
    """
    pos = np.asarray([float(x) for x in pos_probs], dtype=np.float64)
    neg = np.asarray([float(x) for x in neg_probs], dtype=np.float64)
    a = max(0.001, min(0.25, float(alpha)))

    if neg.size > 0:
        # Split Conformal 有限样本校正分位点：ceil((n + 1) * (1 - alpha)) / n
        n_neg = int(neg.size)
        level = min(1.0, math.ceil((n_neg + 1) * (1.0 - a)) / n_neg)
        p_threshold_neg = float(np.quantile(neg, level, method="higher"))
    else:
        p_threshold_neg = float(min_prob_floor)

    if pos.size > 0:
        n_pos = int(pos.size)
        nonconf_pos = 1.0 - pos
        level_pos = min(1.0, math.ceil((n_pos + 1) * (1.0 - max(a, 0.05))) / n_pos)
        q_pos = float(np.quantile(nonconf_pos, level_pos, method="higher"))
    else:
        q_pos = 1.0 - float(min_prob_floor)

    # 最终准入门槛取负样本安全上界与保底下界的较大值（宁缺毋滥）
    prob_threshold = round(max(float(min_prob_floor), p_threshold_neg), 4)
    return {
        "schema_version": 1,
        "alpha": a,
        "n_pos": int(pos.size),
        "n_neg": int(neg.size),
        "neg_safe_prob_bound": round(p_threshold_neg, 4),
        "pos_nonconf_q": round(q_pos, 4),
        "prob_threshold": prob_threshold,
    }


def predict_conformal_set(
    candidates: Sequence[dict[str, Any]],
    calibration: dict[str, Any],
    *,
    prob_key: str = "v14_prob",
) -> dict[str, Any]:
    """为单任务候选列表输出 Conformal 候选集 C_alpha(x) 与分流建议。"""
    thr = float(calibration.get("prob_threshold", 0.78))
    c_set = [
        c for c in candidates
        if float(c.get(prob_key) or 0.0) >= thr
    ]
    c_ids = [str(c.get("scene_id") or "") for c in c_set]
    size = len(c_set)
    if size == 1:
        routing = "singleton_auto_eligible"
    elif size >= 2:
        routing = "ambiguous_pairwise_vlm"
    else:
        routing = "empty_out_of_catalog_suspect"
    return {
        "alpha": float(calibration.get("alpha", 0.005)),
        "prob_threshold": thr,
        "set_size": size,
        "scene_ids": c_ids,
        "routing": routing,
    }


def save_conformal_calibration(cal: dict[str, Any], path: Path | None = None) -> Path:
    target = path or DEFAULT_CONFORMAL_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(cal, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def load_conformal_calibration(path: Path | None = None) -> dict[str, Any] | None:
    target = path or DEFAULT_CONFORMAL_PATH
    if not target.exists():
        return None
    try:
        return json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return None
