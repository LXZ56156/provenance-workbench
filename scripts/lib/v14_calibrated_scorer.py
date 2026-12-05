#!/usr/bin/env python3
"""V14 Phase 1 可校准融合评分器与刚性护栏（纯 CPU，0 显存开销）。

设计目标：
1. 废除旧版易倒挂的阶跃启发式乘数（如 face >= 0.40 直接乘 1.8x~2.5x）；
2. 基于黄金集（46 correct + 40 wrong）使用按 task_id 分组的 5 折交叉验证训练
   L2 正则 Logistic Regression 校准融合器，将权重以纯 JSON 落盘至
   data/visual/v14/calibrated_scorer.json；
3. 落地 8 条刚性一票否决护栏（Hard Guardrails），在任何冲突或证据不足情况下
   强制阻断 auto_accept 并转入 needs_review / Stage 5 VLM 法庭。
"""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MODEL_PATH = ROOT / "data" / "visual" / "v14" / "calibrated_scorer.json"

FEATURE_NAMES: tuple[str, ...] = (
    "dino_sim",
    "face_sim",
    "has_face",
    "outfit_sim",
    "qwen_rerank",
    "has_qwen",
    "v4_embed_sim",
    "log_fg_inliers",
    "log_eff_inliers",
    "watermark_aligned",
    "dino_rank_delta",
    "qwen_rank_delta",
    "face_rank_delta",
)

# 刚性护栏默认阈值（可随模型 JSON 覆盖，便于灰度调优与单元测试）
DEFAULT_GUARDRAIL_CONFIG: dict[str, Any] = {
    "auto_prob_threshold": 0.78,
    "min_prob_margin": 0.12,
    "min_face_sim_when_present": 0.38,
    "min_fg_inliers_without_strong_face": 10,
    "strong_face_sim": 0.50,
    "min_garment_sim_without_strong_fg": 0.32,
    "strong_fg_inliers": 15,
    "studio_trap_bg_inliers": 12,
}


def _safe_float(val: Any, default: float = 0.0) -> float:
    if val is None:
        return default
    try:
        f = float(val)
        return default if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return default


def _clamp01(val: float) -> float:
    return max(0.0, min(1.0, val))


def extract_candidate_features(
    cand: dict[str, Any],
    peer_candidates: list[dict[str, Any]] | None = None,
) -> np.ndarray:
    """提取单候选 13 维平滑解耦特征（含同任务内相对优势 delta）。"""
    dino = _clamp01(_safe_float(cand.get("dino_similarity"), 0.0))

    raw_face = cand.get("face_similarity")
    has_face = 1.0 if raw_face is not None else 0.0
    face = _clamp01(_safe_float(raw_face, 0.0))

    raw_garment = cand.get("garment_outfit_sim")
    if raw_garment is not None:
        outfit = _clamp01(_safe_float(raw_garment, 0.0))
    else:
        # 缺失 SegFormer 纯服饰分时，用 HSV 相似度平滑回退（上限约 3.5）
        outfit = _clamp01(_safe_float(cand.get("outfit_hsv_best"), 0.0) / 3.5)

    raw_qwen = cand.get("qwen_rerank_score")
    has_qwen = 1.0 if raw_qwen is not None else 0.0
    qwen = _clamp01(_safe_float(raw_qwen, 0.0))

    v4_emb = _clamp01(_safe_float(cand.get("v4_embed_sim"), 0.0))

    fg_i = max(0, int(_safe_float(cand.get("fg_inliers"), 0.0)))
    bg_i = max(0, int(_safe_float(cand.get("bg_inliers"), 0.0)))
    tot_i = max(0, int(_safe_float(cand.get("ransac_inliers"), 0.0)))

    # 有效内点：前景权重 1.4，背景封顶 15 且权重 0.25；若无 fg/bg 拆分则用总内点上限 30
    if fg_i > 0 or bg_i > 0:
        eff_i = fg_i * 1.4 + min(bg_i, 15) * 0.25
    else:
        eff_i = min(tot_i, 30) * 0.5

    log_fg = math.log1p(min(fg_i, 120)) / math.log1p(120)
    log_eff = math.log1p(min(eff_i, 150)) / math.log1p(150)

    wm_raw = cand.get("watermark_aligned")
    wm = 1.0 if (wm_raw is True or wm_raw is None) else 0.0

    # 计算相对于同任务内其他候选的领先幅度（捕捉排序优势）
    peers = [p for p in (peer_candidates or []) if p is not cand]
    if peers:
        max_other_dino = max(_clamp01(_safe_float(p.get("dino_similarity"), 0.0)) for p in peers)
        max_other_qwen = max(_clamp01(_safe_float(p.get("qwen_rerank_score"), 0.0)) for p in peers)
        max_other_face = max(_clamp01(_safe_float(p.get("face_similarity"), 0.0)) for p in peers)
        dino_delta = dino - max_other_dino
        qwen_delta = (qwen - max_other_qwen) if has_qwen > 0.5 else 0.0
        face_delta = (face - max_other_face) if has_face > 0.5 else 0.0
    else:
        dino_delta = 0.0
        qwen_delta = 0.0
        face_delta = 0.0

    return np.array(
        [
            dino,
            face,
            has_face,
            outfit,
            qwen,
            has_qwen,
            v4_emb,
            log_fg,
            log_eff,
            wm,
            dino_delta,
            qwen_delta,
            face_delta,
        ],
        dtype=np.float64,
    )


def _sigmoid(z: np.ndarray) -> np.ndarray:
    z_clip = np.clip(z, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-z_clip))


def predict_prob_from_model(x: np.ndarray, model: dict[str, Any]) -> float:
    mean = np.asarray(model["scaler_mean"], dtype=np.float64)
    scale = np.asarray(model["scaler_scale"], dtype=np.float64)
    scale = np.where(scale < 1e-8, 1.0, scale)
    coef = np.asarray(model["coef"], dtype=np.float64)
    intercept = float(model["intercept"])
    x_norm = (x - mean) / scale
    logit = float(np.dot(x_norm, coef) + intercept)
    return round(float(_sigmoid(np.array([logit]))[0]), 4)


def _default_fallback_model() -> dict[str, Any]:
    """当本地尚未训练落盘权重时的保守先验权重（平滑、无悬崖）。"""
    return {
        "schema_version": 1,
        "feature_names": list(FEATURE_NAMES),
        "scaler_mean": [0.65, 0.40, 0.85, 0.45, 0.72, 0.80, 0.40, 0.35, 0.40, 0.90, 0.0, 0.0, 0.0],
        "scaler_scale": [0.15, 0.18, 0.35, 0.22, 0.15, 0.40, 0.42, 0.30, 0.30, 0.30, 0.12, 0.12, 0.15],
        "coef": [0.95, 0.75, 0.10, 0.65, 1.05, 0.05, 0.25, 0.60, 0.55, 0.50, 0.70, 0.85, 0.55],
        "intercept": -0.35,
        "guardrails": dict(DEFAULT_GUARDRAIL_CONFIG),
        "source": "prior_fallback",
    }


def load_calibrated_model(model_path: Path | None = None) -> dict[str, Any]:
    p = model_path or DEFAULT_MODEL_PATH
    if p.exists():
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("feature_names") == list(FEATURE_NAMES):
                return data
        except Exception:
            pass
    return _default_fallback_model()


def _fit_logreg_dict(X: np.ndarray, y: np.ndarray, *, c_reg: float = 0.5) -> dict[str, Any]:
    from sklearn.linear_model import LogisticRegression
    from sklearn.preprocessing import StandardScaler

    scaler = StandardScaler()
    Xs = scaler.fit_transform(X)
    # 保持真实后验概率标定（仅轻度平衡 <= 2.0，确保 sigmoid 不饱和、Top-1/Top-2 margin 清晰且 Conformal 有效）
    n_pos = max(1, int(np.sum(y == 1)))
    n_neg = max(1, int(np.sum(y == 0)))
    pos_w = min(2.0, max(1.0, (float(n_neg) / float(n_pos)) ** 0.25))
    clf = LogisticRegression(C=c_reg, max_iter=1000, solver="lbfgs", class_weight={0: 1.0, 1: pos_w})
    clf.fit(Xs, y)
    return {
        "schema_version": 1,
        "feature_names": list(FEATURE_NAMES),
        "scaler_mean": [round(float(v), 6) for v in scaler.mean_],
        "scaler_scale": [round(float(v), 6) for v in scaler.scale_],
        "coef": [round(float(v), 6) for v in clf.coef_[0]],
        "intercept": round(float(clf.intercept_[0]), 6),
        "guardrails": dict(DEFAULT_GUARDRAIL_CONFIG),
        "source": "group_kfold_logreg",
    }


def build_training_dataset(
    tasks_by_id: dict[str, dict[str, Any]],
    labels: list[dict[str, Any]],
) -> tuple[np.ndarray, np.ndarray, list[str], list[tuple[str, str]]]:
    """从黄金集 labels/*.json 构造按 task_id 分组的训练样本。"""
    X_list: list[np.ndarray] = []
    y_list: list[int] = []
    groups: list[str] = []
    keys: list[tuple[str, str]] = []

    for l in labels:
        lbl = l.get("label")
        if lbl not in ("correct", "wrong"):
            continue
        tid = str(l.get("task_id") or "")
        gt = l.get("judged_scene_id") or l.get("scene_id")
        if not tid or not gt:
            continue
        task = tasks_by_id.get(tid)
        if not task:
            continue
        cands = [c for c in (task.get("candidates") or []) if isinstance(c, dict) and c.get("scene_id")]
        if not cands:
            continue
        if lbl == "correct":
            for c in cands:
                sid = str(c["scene_id"])
                # 跳过无任何视觉特征的纯人工补回占位行，避免污染模型权重
                if c.get("dino_similarity") is None and c.get("face_similarity") is None and c.get("qwen_rerank_score") is None:
                    continue
                X_list.append(extract_candidate_features(c, cands))
                y_list.append(1 if sid == str(gt) else 0)
                groups.append(tid)
                keys.append((tid, sid))
        elif lbl == "wrong":
            for c in cands:
                sid = str(c["scene_id"])
                if sid != str(gt):
                    continue
                if c.get("dino_similarity") is None and c.get("face_similarity") is None and c.get("qwen_rerank_score") is None:
                    continue
                X_list.append(extract_candidate_features(c, cands))
                y_list.append(0)
                groups.append(tid)
                keys.append((tid, sid))

    if not X_list:
        return np.zeros((0, len(FEATURE_NAMES)), dtype=np.float64), np.zeros((0,), dtype=np.int64), [], []
    return np.vstack(X_list), np.asarray(y_list, dtype=np.int64), groups, keys


def train_and_save_calibrated_model(
    tasks_by_id: dict[str, dict[str, Any]],
    labels: list[dict[str, Any]],
    *,
    output_path: Path | None = None,
    n_splits: int = 5,
    c_reg: float = 0.6,
) -> tuple[dict[str, Any], dict[tuple[str, str], float]]:
    """训练 5 折分组交叉验证融合器，返回 (全量模型, OOF 预测字典) 并原子落盘。"""
    from sklearn.model_selection import GroupKFold

    X, y, groups, keys = build_training_dataset(tasks_by_id, labels)
    oof_probs: dict[tuple[str, str], float] = {}
    unique_groups = sorted(set(groups))
    k = min(n_splits, len(unique_groups))

    if len(X) >= 10 and len(set(y.tolist())) >= 2 and k >= 2:
        gkf = GroupKFold(n_splits=k)
        groups_arr = np.asarray(groups)
        for train_idx, val_idx in gkf.split(X, y, groups_arr):
            if len(set(y[train_idx].tolist())) < 2:
                continue
            fold_model = _fit_logreg_dict(X[train_idx], y[train_idx], c_reg=c_reg)
            for idx in val_idx:
                oof_probs[keys[idx]] = predict_prob_from_model(X[idx], fold_model)
        full_model = _fit_logreg_dict(X, y, c_reg=c_reg)
        full_model["train_rows"] = int(len(X))
        full_model["train_pos"] = int(np.sum(y == 1))
        full_model["train_neg"] = int(np.sum(y == 0))
        full_model["cv_folds"] = int(k)
    else:
        full_model = _default_fallback_model()

    out = output_path or DEFAULT_MODEL_PATH
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp.json")
    tmp.write_text(json.dumps(full_model, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(out)

    # 同步拟合开放集 Split Conformal Prediction 统计标定（目标误判率 alpha <= 0.5%）
    if oof_probs:
        try:
            try:
                from .v14_conformal import fit_split_conformal, save_conformal_calibration
            except ImportError:
                from v14_conformal import fit_split_conformal, save_conformal_calibration  # type: ignore
            key_to_y = dict(zip(keys, y.tolist()))
            pos_oof = [p for k_i, p in oof_probs.items() if key_to_y.get(k_i) == 1]
            neg_oof = [p for k_i, p in oof_probs.items() if key_to_y.get(k_i) == 0]
            cal = fit_split_conformal(pos_oof, neg_oof, alpha=0.005, min_prob_floor=0.72)
            save_conformal_calibration(cal, out.with_name("conformal_calibration.json"))
            full_model["conformal"] = cal
        except Exception:
            pass
    return full_model, oof_probs


def evaluate_v14_guardrails(
    best: dict[str, Any] | None,
    runner_up: dict[str, Any] | None = None,
    *,
    prob_best: float | None = None,
    prob_runner_up: float | None = None,
    config: dict[str, Any] | None = None,
) -> tuple[bool, list[str]]:
    """执行 V14 刚性一票否决护栏，返回 (auto_allowed, triggered_reasons)。"""
    cfg = {**DEFAULT_GUARDRAIL_CONFIG, **(config or {})}
    if best is None:
        return False, ["G0_NO_CANDIDATE"]

    if best.get("user_ground_truth"):
        return True, []

    reasons: list[str] = []
    face_raw = best.get("face_similarity")
    face = _safe_float(face_raw, -1.0) if face_raw is not None else None
    fg_i = int(_safe_float(best.get("fg_inliers"), 0.0))
    bg_i = int(_safe_float(best.get("bg_inliers"), 0.0))
    garment_raw = best.get("garment_outfit_sim")
    garment = _safe_float(garment_raw, -1.0) if garment_raw is not None else None

    # G1：存在人脸比对但人脸相似度明显不符 → 严禁 auto_accept（根治 TW-0177）
    if face is not None and face < float(cfg["min_face_sim_when_present"]):
        reasons.append(f"G1_FACE_CONFLICT(face={face:.3f}<{cfg['min_face_sim_when_present']})")

    # G2：同厂牌固定摄影棚陷阱（纯背景内点高、无足够前景内点）→ 严禁 auto_accept
    if bool(best.get("studio_set_trap_risk")) or (
        bg_i >= int(cfg["studio_trap_bg_inliers"]) and fg_i < int(cfg["min_fg_inliers_without_strong_face"])
    ):
        reasons.append(f"G2_STUDIO_SET_TRAP(fg={fg_i},bg={bg_i})")

    # G3：既无强前景几何（fg_inliers < 10）又无强人脸一致（face < 0.50）→ 严禁 auto_accept
    has_strong_fg = fg_i >= int(cfg["min_fg_inliers_without_strong_face"])
    has_strong_face = (face is not None) and (face >= float(cfg["strong_face_sim"]))
    if not has_strong_fg and not has_strong_face:
        reasons.append(f"G3_WEAK_FG_AND_FACE(fg={fg_i},face={face})")

    # G4：纯服饰明显冲突且缺乏足够前景内点兜底 → 严禁 auto_accept
    if (
        garment is not None
        and garment < float(cfg["min_garment_sim_without_strong_fg"])
        and fg_i < int(cfg["strong_fg_inliers"])
    ):
        reasons.append(f"G4_OUTFIT_CONFLICT(garment={garment:.3f},fg={fg_i})")

    # G5：Top1 与 Top2 概率差不足 → 强制送 Stage 5 VLM 对决（根治同演员多场粘连）
    if prob_best is not None and prob_runner_up is not None:
        margin = prob_best - prob_runner_up
        if margin < float(cfg["min_prob_margin"]):
            reasons.append(f"G5_LOW_MARGIN(margin={margin:.3f}<{cfg['min_prob_margin']})")

    # G6：水印厂牌明确冲突 → 严禁 auto_accept
    if best.get("watermark_aligned") is False:
        reasons.append("G6_WATERMARK_MISMATCH")

    # G7：低清雪碧图碎片且无强前景内点 → 严禁 auto_accept
    if bool(best.get("preview_low_res")) and fg_i < int(cfg["strong_fg_inliers"]):
        reasons.append("G7_LOW_RES_PREVIEW")

    # G8：校准后验概率未达自动通过门槛
    if prob_best is not None and prob_best < float(cfg["auto_prob_threshold"]):
        reasons.append(f"G8_LOW_PROB(prob={prob_best:.3f}<{cfg['auto_prob_threshold']})")

    return (len(reasons) == 0), reasons


def apply_v14_scoring_and_guardrails(
    entry: dict[str, Any],
    *,
    model: dict[str, Any] | None = None,
    oof_probs: dict[tuple[str, str], float] | None = None,
) -> dict[str, Any]:
    """对单条任务结果执行 V14 校准重排、刚性护栏裁决并确保 auto 与 best 同步。"""
    active_model = model or load_calibrated_model()
    tid = str(entry.get("task_id") or "")
    cands = [c for c in (entry.get("candidates") or []) if isinstance(c, dict)]
    if not cands or entry.get("stage") in ("blocked_no_frames", "blocked_no_candidates"):
        return entry

    # 合集任务保持既有分段语义，不按单场强行 auto_accept
    if entry.get("compilation"):
        return entry

    for c in cands:
        sid = str(c.get("scene_id") or "")
        if oof_probs is not None and (tid, sid) in oof_probs:
            prob = float(oof_probs[(tid, sid)])
        else:
            feat = extract_candidate_features(c, cands)
            prob = predict_prob_from_model(feat, active_model)
        c["v14_prob"] = round(prob, 4)

    # 排序：用户锁定 GT > 精排非尾行 > V14 校准概率 > 原始分
    cands.sort(
        key=lambda c: (
            1 if c.get("user_ground_truth") else 0,
            0 if c.get("unrefined") else 1,
            float(c.get("v14_prob") or 0.0),
            float(c.get("qwen_rerank_score") or 0.0),
            float(c.get("dino_similarity") or 0.0),
        ),
        reverse=True,
    )

    best = cands[0]
    runner_up = cands[1] if len(cands) > 1 else None
    p1 = float(best.get("v14_prob") or 0.0)
    p2 = float(runner_up.get("v14_prob") or 0.0) if runner_up is not None else None

    # 如果任务已有权威 VLM EXACT_MATCH 且置信度 >= 0.90 且未触发人脸/影棚刚性冲突，允许保留
    vlm_info = best.get("vlm") if isinstance(best.get("vlm"), dict) else None
    vlm_exact = bool(
        vlm_info
        and str(vlm_info.get("verdict") or "").upper() == "EXACT_MATCH"
        and _safe_float(vlm_info.get("confidence"), 0.0) >= 0.90
        and not vlm_info.get("guardrail_triggered")
    )

    allowed, triggered = evaluate_v14_guardrails(
        best,
        runner_up,
        prob_best=p1,
        prob_runner_up=p2,
        config=active_model.get("guardrails"),
    )

    # 开放集 Split Conformal Prediction 候选集 C_alpha(x) 评估与分流
    conformal_info: dict[str, Any] | None = None
    try:
        try:
            from .v14_conformal import load_conformal_calibration, predict_conformal_set
        except ImportError:
            from v14_conformal import load_conformal_calibration, predict_conformal_set  # type: ignore
        cal_cfg = active_model.get("conformal") or load_conformal_calibration()
        if isinstance(cal_cfg, dict):
            conformal_info = predict_conformal_set(cands, cal_cfg, prob_key="v14_prob")
            entry["conformal"] = conformal_info
            if conformal_info["set_size"] >= 2 and not best.get("user_ground_truth"):
                triggered.append(f"G9_CONFORMAL_AMBIGUOUS(set={conformal_info['set_size']})")
                allowed = False
            elif conformal_info["set_size"] == 0:
                entry["out_of_catalog_suspect"] = True
    except Exception:
        pass

    # 即使 VLM 给了 EXACT_MATCH，也不能违反 G1（人脸冲突）或 G2（摄影棚陷阱）
    hard_veto = any(r.startswith(("G1_", "G2_", "G6_")) for r in triggered)
    auto_ok = allowed or (vlm_exact and not hard_veto)

    for idx, c in enumerate(cands):
        c["auto_scene_match"] = bool(idx == 0 and auto_ok)
        c["review_match"] = bool(idx == 0 and not auto_ok)

    entry["candidates"] = cands
    entry["best"] = best
    if best.get("user_ground_truth"):
        entry["stage"] = "auto_accept"
        entry["decision"] = "auto_accept"
        entry["reason"] = "user_note_ground_truth"
        entry["auto"] = {
            "auto_scene_match": True,
            "scene_id": best.get("scene_id"),
            "title": best.get("title"),
            "score": best.get("score"),
            "v14_prob": p1,
            "confidence": "high",
            "reason": "user_note_ground_truth",
            "v14_guardrails": [],
        }
    elif auto_ok:
        entry["stage"] = "auto_accept"
        entry["decision"] = "auto_accept"
        reason = "v14_vlm_exact_match_auto" if (vlm_exact and not allowed) else "v14_calibrated_auto"
        entry["reason"] = reason
        entry["auto"] = {
            "auto_scene_match": True,
            "scene_id": best.get("scene_id"),
            "title": best.get("title"),
            "score": best.get("score"),
            "v14_prob": p1,
            "confidence": "high",
            "ransac_inliers": best.get("ransac_inliers"),
            "reason": reason,
            "v14_guardrails": [],
        }
    else:
        entry["stage"] = "needs_review"
        entry["decision"] = "needs_review"
        reason = f"v14_guardrail:{triggered[0]}" if triggered else "v14_needs_vlm_review"
        entry["reason"] = reason
        entry["auto"] = {
            "auto_scene_match": False,
            "scene_id": best.get("scene_id"),
            "title": best.get("title"),
            "score": best.get("score"),
            "v14_prob": p1,
            "confidence": "medium" if p1 >= 0.55 else "low",
            "reason": reason,
            "v14_guardrails": triggered,
        }
    return entry


def rescore_tasks_offline(
    tasks_by_id: dict[str, dict[str, Any]],
    *,
    labels: list[dict[str, Any]],
    save_model_path: Path | None = DEFAULT_MODEL_PATH,
) -> dict[str, dict[str, Any]]:
    """只读离线回放：用 5 折 GroupKFold OOF 概率评估黄金集，并落盘全量融合模型。"""
    cloned = copy.deepcopy(tasks_by_id)
    model, oof_probs = train_and_save_calibrated_model(
        cloned, labels, output_path=save_model_path
    )
    out: dict[str, dict[str, Any]] = {}
    for tid, entry in cloned.items():
        out[tid] = apply_v14_scoring_and_guardrails(entry, model=model, oof_probs=oof_probs)
    return out
