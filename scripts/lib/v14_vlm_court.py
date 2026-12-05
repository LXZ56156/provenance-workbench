#!/usr/bin/env python3
"""V14 桌面友好型深度 VLM 证据法庭协议模块（P3-T2）。

严守 5.8 GB VRAM 红线（-ngl 99 -fa on -c 8192 --cache-type-k q8_0 --cache-type-v q8_0）：
1. 高清 4x2 证据拼图（1280x960）：左 4 帧查询帧 + 右 4 帧候选剧照 + 顶部元数据条；
2. 5 维法医级核查表（performer_face_hair / partner_consistency / outfit_accessories /
   body_marks / set_and_lighting），明确纹身冲突一票否决；
3. Pairwise 淘汰赛（Top-1 vs Top-2 并排对决）+ 开放集反事实审讯（防库外视频误吸）。
"""
from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any, Sequence

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]

V14_LLAMA_SERVER_ARGS: tuple[str, ...] = (
    "-ngl", "99",
    "-fa", "on",
    "-c", "8192",
    "--cache-type-k", "q8_0",
    "--cache-type-v", "q8_0",
    "--reasoning-budget", "0",
)

V14_FORENSIC_DIMENSIONS: tuple[str, ...] = (
    "performer_face_hair",
    "partner_consistency",
    "outfit_accessories",
    "body_marks",
    "set_and_lighting",
)


def _resolve(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def _fit_cell(img: Image.Image, cell_w: int, cell_h: int) -> Image.Image:
    canvas = Image.new("RGB", (cell_w, cell_h), (20, 20, 20))
    im = img.convert("RGB").copy()
    im.thumbnail((cell_w, cell_h), Image.Resampling.LANCZOS)
    ox = (cell_w - im.width) // 2
    oy = (cell_h - im.height) // 2
    canvas.paste(im, (ox, oy))
    return canvas


def build_4x2_evidence_collage(
    query_frames: Sequence[str | Path],
    candidate_previews: Sequence[str | Path],
    *,
    metadata_header: str = "",
    canvas_size: tuple[int, int] = (1280, 960),
) -> bytes:
    """构建 1280x960 高清 4x2 法医证据拼图（左 2x2 查询帧，右 2x2 候选剧照，顶部元数据条）。"""
    width, height = canvas_size
    bar_h = 44
    pad = 8
    divider = 12
    half_w = (width - divider - pad * 2) // 2
    cell_w = (half_w - pad) // 2
    cell_h = (height - bar_h - pad * 3) // 2

    canvas = Image.new("RGB", (width, height), (16, 16, 18))
    draw = ImageDraw.Draw(canvas)

    # 顶部元数据条
    draw.rectangle([(0, 0), (width, bar_h)], fill=(28, 32, 42))
    header_txt = metadata_header.strip() or "LEFT: QUERY VIDEO (4 VIEWS)  |  RIGHT: CANDIDATE SCENE (4 STILLS)"
    draw.text((12, 14), header_txt[:150], fill=(245, 225, 130))

    # 左侧 2x2 查询帧（最多 4 张）
    q_slots = [(pad, bar_h + pad), (pad + cell_w + pad, bar_h + pad),
               (pad, bar_h + pad * 2 + cell_h), (pad + cell_w + pad, bar_h + pad * 2 + cell_h)]
    q_labels = ("Q1:Face", "Q2:Wide/BG", "Q3:Outfit", "Q4:Marks/Co-star")
    for idx, (cx, cy) in enumerate(q_slots):
        if idx < len(query_frames) and _resolve(query_frames[idx]).exists():
            try:
                im = Image.open(_resolve(query_frames[idx]))
                canvas.paste(_fit_cell(im, cell_w, cell_h), (cx, cy))
            except Exception:
                pass
        draw.rectangle([(cx, cy), (cx + 120, cy + 20)], fill=(0, 0, 0))
        draw.text((cx + 4, cy + 3), q_labels[idx], fill=(255, 215, 90))

    # 中间分隔线
    mid_x = pad + half_w + divider // 2
    draw.line([(mid_x, bar_h), (mid_x, height)], fill=(90, 100, 120), width=3)

    # 右侧 2x2 候选剧照（最多 4 张）
    rx_base = pad + half_w + divider
    c_slots = [(rx_base, bar_h + pad), (rx_base + cell_w + pad, bar_h + pad),
               (rx_base, bar_h + pad * 2 + cell_h), (rx_base + cell_w + pad, bar_h + pad * 2 + cell_h)]
    for idx, (cx, cy) in enumerate(c_slots):
        if idx < len(candidate_previews) and _resolve(candidate_previews[idx]).exists():
            try:
                im = Image.open(_resolve(candidate_previews[idx]))
                canvas.paste(_fit_cell(im, cell_w, cell_h), (cx, cy))
            except Exception:
                pass
        draw.rectangle([(cx, cy), (cx + 92, cy + 20)], fill=(0, 0, 0))
        draw.text((cx + 4, cy + 3), f"Cand#{idx + 1}", fill=(120, 230, 255))

    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def build_v14_forensic_prompt(
    candidate_meta: dict[str, Any],
    *,
    open_set_prior_pct: int = 30,
) -> str:
    """生成 5 维结构化核查表 + 开放集反事实审讯提示词（要求纯 JSON 输出，无冗长思考链）。"""
    studio = candidate_meta.get("studio") or "unknown"
    title = candidate_meta.get("title") or "unknown"
    cast = candidate_meta.get("cast") or candidate_meta.get("actors") or []
    date = candidate_meta.get("date") or "unknown"
    return (
        "You are a forensic video-scene verification judge. The left 2x2 panels are frames from a query video clip "
        "(often mid-scene), and the right 2x2 panels are official stills/covers of a candidate scene.\n"
        f"Candidate Metadata: studio={studio} | title={title} | cast={cast} | date={date}.\n"
        f"CRITICAL OPEN-SET WARNING: There is roughly a {open_set_prior_pct}% chance the query clip is NOT in the "
        "local catalog at all (same performer in a different shoot or external studio). Actively look for physical "
        "contradictions (different tattoos/piercings/hair color/nails/room architecture/partner).\n"
        "First inspect all 5 forensic dimensions, then output STRICT JSON ONLY (no markdown, no <think>):\n"
        '{\n'
        '  "performer_face_hair": {"match": "yes|no|unclear", "evidence": "..."},\n'
        '  "partner_consistency": {"match": "yes|no|unclear", "evidence": "..."},\n'
        '  "outfit_accessories": {"match": "yes|no|unclear", "evidence": "..."},\n'
        '  "body_marks": {"match": "yes|no|unclear", "tattoo_conflict": false, "evidence": "..."},\n'
        '  "set_and_lighting": {"match": "yes|no|unclear", "shared_studio_set_only": false, "evidence": "..."},\n'
        '  "counterfactual_contradictions": [],\n'
        '  "verdict": "EXACT_MATCH|UNCERTAIN|REJECTED|OUT_OF_CATALOG",\n'
        '  "confidence": 0.0\n'
        '}'
    )


def build_pairwise_duel_prompt(cand_a: dict[str, Any], cand_b: dict[str, Any]) -> str:
    """Top-1 vs Top-2 咬死时的 Pairwise 淘汰赛提示词。"""
    return (
        "Compare Query frames against Candidate A and Candidate B side by side.\n"
        f"Candidate A: {cand_a.get('scene_id')} | {cand_a.get('studio')} | {cand_a.get('title')}\n"
        f"Candidate B: {cand_b.get('scene_id')} | {cand_b.get('studio')} | {cand_b.get('title')}\n"
        "Output STRICT JSON ONLY:\n"
        '{"winner": "A|B|NEITHER", "confidence": 0.0, "decisive_anchors": [], "reason": "..."}'
    )


def parse_v14_forensic_verdict(raw_text: str) -> dict[str, Any]:
    """解析 VLM 5 维法医 JSON 输出，并强制执行纹身冲突与仅共享摄影棚一票否决护栏。"""
    text = str(raw_text or "").strip()
    if "```" in text:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            text = text[start : end + 1]
    try:
        data = json.loads(text)
    except Exception:
        return {
            "ok": False,
            "verdict": "UNCERTAIN",
            "confidence": 0.0,
            "auto_eligible": False,
            "guardrail_triggered": "json_parse_failed",
        }

    verdict = str(data.get("verdict") or "UNCERTAIN").upper()
    try:
        conf = max(0.0, min(1.0, float(data.get("confidence", 0.0))))
    except (TypeError, ValueError):
        conf = 0.0

    guardrail: str | None = None
    body_marks = data.get("body_marks") if isinstance(data.get("body_marks"), dict) else {}
    set_info = data.get("set_and_lighting") if isinstance(data.get("set_and_lighting"), dict) else {}
    face_info = data.get("performer_face_hair") if isinstance(data.get("performer_face_hair"), dict) else {}
    contradictions = data.get("counterfactual_contradictions") or []

    # 一票否决规则：明确纹身/体表标记冲突
    if body_marks.get("tattoo_conflict") is True or str(body_marks.get("match", "")).lower() == "no":
        guardrail = "v14_vlm_body_marks_conflict"
        verdict = "REJECTED"
    # 一票否决规则：人脸/发型明确不符
    elif str(face_info.get("match", "")).lower() == "no":
        guardrail = "v14_vlm_face_conflict"
        verdict = "REJECTED"
    # 降级规则：仅共享固定摄影棚布景无人物/服饰铁证
    elif set_info.get("shared_studio_set_only") is True and verdict == "EXACT_MATCH":
        guardrail = "v14_vlm_shared_studio_set_only"
        verdict = "UNCERTAIN"
    # 降级规则：反事实审讯发现了物理矛盾但模型仍强判 EXACT_MATCH
    elif len(contradictions) > 0 and verdict == "EXACT_MATCH":
        guardrail = "v14_vlm_counterfactual_contradiction"
        verdict = "UNCERTAIN"

    auto_eligible = bool(verdict == "EXACT_MATCH" and conf >= 0.88 and guardrail is None)
    return {
        "ok": True,
        "verdict": verdict,
        "confidence": round(conf, 4),
        "auto_eligible": auto_eligible,
        "guardrail_triggered": guardrail,
        "dimensions": {k: data.get(k) for k in V14_FORENSIC_DIMENSIONS},
        "counterfactual_contradictions": contradictions,
    }


def build_hd_2x2_panel(
    images: Sequence[str | Path],
    *,
    labels: Sequence[str] | None = None,
    header: str = "",
    canvas_size: tuple[int, int] = (1280, 1024),
) -> bytes:
    """构建单侧高清 2x2 面板（供 8192 上下文独立双图/多图输入，避免 4x2 过度压缩模糊细节）。"""
    width, height = canvas_size
    bar_h = 40 if header else 0
    pad = 8
    cell_w = (width - pad * 3) // 2
    cell_h = (height - bar_h - pad * 3) // 2
    canvas = Image.new("RGB", (width, height), (16, 16, 18))
    draw = ImageDraw.Draw(canvas)
    if header:
        draw.rectangle([(0, 0), (width, bar_h)], fill=(28, 32, 42))
        draw.text((12, 12), header[:140], fill=(245, 225, 130))
    slots = [
        (pad, bar_h + pad),
        (pad * 2 + cell_w, bar_h + pad),
        (pad, bar_h + pad * 2 + cell_h),
        (pad * 2 + cell_w, bar_h + pad * 2 + cell_h),
    ]
    for idx, (cx, cy) in enumerate(slots):
        if idx < len(images) and _resolve(images[idx]).exists():
            try:
                im = Image.open(_resolve(images[idx]))
                canvas.paste(_fit_cell(im, cell_w, cell_h), (cx, cy))
            except Exception:
                pass
        lbl = labels[idx] if (labels and idx < len(labels)) else f"View#{idx + 1}"
        draw.rectangle([(cx, cy), (cx + 128, cy + 22)], fill=(0, 0, 0))
        draw.text((cx + 5, cy + 4), lbl[:20], fill=(255, 220, 100))
    buf = io.BytesIO()
    canvas.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def aggregate_self_consistency_votes(
    votes: Sequence[dict[str, Any]],
    *,
    min_consensus: float = 0.66,
) -> dict[str, Any]:
    """VLM Test-Time Scaling：多轮独立采样共识投票聚合（任何单轮命中纹身/人脸冲突一票否决）。"""
    valid = [v for v in votes if isinstance(v, dict) and v.get("ok")]
    if not valid:
        return {
            "ok": False,
            "verdict": "UNCERTAIN",
            "confidence": 0.0,
            "auto_eligible": False,
            "guardrail_triggered": "sc_no_valid_votes",
            "vote_count": 0,
        }
    n = len(valid)
    # 任意单轮触发纹身/人脸硬冲突 → 一票否决
    for v in valid:
        g = str(v.get("guardrail_triggered") or "")
        if g in ("v14_vlm_body_marks_conflict", "v14_vlm_face_conflict"):
            return {
                "ok": True,
                "verdict": "REJECTED",
                "confidence": round(max(float(x.get("confidence") or 0.0) for x in valid), 4),
                "auto_eligible": False,
                "guardrail_triggered": f"sc_veto:{g}",
                "vote_count": n,
                "votes": [str(x.get("verdict")) for x in valid],
            }
    counts: dict[str, int] = {}
    for v in valid:
        vd = str(v.get("verdict") or "UNCERTAIN").upper()
        counts[vd] = counts.get(vd, 0) + 1
    top_verdict, top_cnt = max(counts.items(), key=lambda kv: kv[1])
    ratio = top_cnt / n
    win_confs = [float(x.get("confidence") or 0.0) for x in valid if str(x.get("verdict") or "").upper() == top_verdict]
    mean_conf = round(sum(win_confs) / max(1, len(win_confs)), 4)
    if top_verdict == "EXACT_MATCH" and ratio >= float(min_consensus) and mean_conf >= 0.88:
        return {
            "ok": True,
            "verdict": "EXACT_MATCH",
            "confidence": mean_conf,
            "auto_eligible": True,
            "guardrail_triggered": None,
            "consensus_ratio": round(ratio, 3),
            "vote_count": n,
            "votes": [str(x.get("verdict")) for x in valid],
        }
    final_v = top_verdict if (ratio >= float(min_consensus) and top_verdict != "EXACT_MATCH") else "UNCERTAIN"
    return {
        "ok": True,
        "verdict": final_v,
        "confidence": mean_conf,
        "auto_eligible": False,
        "guardrail_triggered": None if final_v != "UNCERTAIN" else f"sc_split_consensus({top_cnt}/{n})",
        "consensus_ratio": round(ratio, 3),
        "vote_count": n,
        "votes": [str(x.get("verdict")) for x in valid],
    }


def parse_pairwise_duel_verdict(raw_text: str) -> dict[str, Any]:
    """解析 Top-1 vs Top-2 Pairwise 淘汰赛 JSON 输出。"""
    text = str(raw_text or "").strip()
    if "```" in text:
        s, e = text.find("{"), text.rfind("}")
        if s != -1 and e > s:
            text = text[s : e + 1]
    try:
        data = json.loads(text)
    except Exception:
        return {"ok": False, "winner": "NEITHER", "confidence": 0.0, "decisive_anchors": [], "reason": "json_parse_failed"}
    winner = str(data.get("winner") or "NEITHER").upper()
    if winner not in ("A", "B", "NEITHER"):
        winner = "NEITHER"
    try:
        conf = max(0.0, min(1.0, float(data.get("confidence", 0.0))))
    except (TypeError, ValueError):
        conf = 0.0
    return {
        "ok": True,
        "winner": winner,
        "confidence": round(conf, 4),
        "decisive_anchors": list(data.get("decisive_anchors") or []),
        "reason": str(data.get("reason") or ""),
    }
