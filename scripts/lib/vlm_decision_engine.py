"""多任务 VLM 决策引擎兼容封装（已升级至 DeepSeek-V4.1-Flash / 无审查 API 架构）。

对外保持 `VLMDecisionEngine` 与 `get_vlm_engine()` 接口不变，内部使用
`vlm_judge_client.py` 与 `evidence_collage.py` 完成取证拼图与结构化裁决。
"""
from __future__ import annotations

import base64
import io
from pathlib import Path
from typing import Any

from PIL import Image

try:
    from .evidence_collage import ROOT, resolve_path
    from .vlm_judge_client import VLMJudgeClient, get_vlm_judge_client
except ImportError:
    from evidence_collage import ROOT, resolve_path  # type: ignore
    from vlm_judge_client import VLMJudgeClient, get_vlm_judge_client  # type: ignore


class VLMDecisionEngine:
    def __init__(self, client: VLMJudgeClient | None = None):
        self.client = client or get_vlm_judge_client()

    @property
    def enabled(self) -> bool:
        return self.client.enabled

    def audit_frame_sufficiency(self, frame_path: str | Path) -> dict[str, Any]:
        """判定单帧是否具备足够面部/环境信息（未配置 API 时保守放行）。"""
        p = resolve_path(frame_path)
        if not p.exists():
            return {"is_sufficient": False, "need_reframe": True, "reframe_guidance": "Frame file not found"}
        if not self.client.enabled:
            return {"is_sufficient": True, "need_reframe": False, "reason": "vlm_disabled_pass"}

        try:
            with Image.open(p) as im:
                img = im.convert("RGB")
                img.thumbnail((768, 768), Image.Resampling.LANCZOS)
                buf = io.BytesIO()
                img.save(buf, format="JPEG", quality=85)
                b64 = f"data:image/jpeg;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"
            prompt = (
                "判断这张视频抽帧是否足够用于匹配影视场次。"
                "能看清清晰脸部、半身服饰或标志性室内外布景即 is_sufficient=true；"
                "极端局部特写无脸无背景或严重模糊黑屏则 is_sufficient=false。"
                '严格返回 JSON：{"is_sufficient":bool,"need_reframe":bool,"reframe_guidance":"中文建议","reason":"中文理由"}'
            )
            raw, _, _ = self.client._chat_completion_json(
                system_prompt="你是影视视频帧质量审查专家，仅输出纯 JSON。",
                user_content=[
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": b64}},
                ],
            )
            return {
                "is_sufficient": bool(raw.get("is_sufficient", True)),
                "need_reframe": bool(raw.get("need_reframe", False)),
                "reframe_guidance": str(raw.get("reframe_guidance") or ""),
                "reason": str(raw.get("reason") or ""),
            }
        except Exception as exc:
            return {"is_sufficient": True, "need_reframe": False, "reason": f"fallback:{exc}"}

    def verify_candidate(self, frame_path: str | Path, candidate_preview_path: str | Path) -> dict[str, Any]:
        """向后兼容的单帧对单剧照核验接口。"""
        if not self.client.enabled:
            return {"decision": {"verdict": "AMBIGUOUS", "confidence": 0.5, "reason": "vlm_disabled"}}

        res = self.client.judge_candidates(
            task_id="verify_candidate",
            frame_paths=[frame_path],
            candidates=[{
                "scene_id": "candidate_1",
                "title": Path(candidate_preview_path).name,
                "studio": "",
                "previews": [str(candidate_preview_path)],
            }],
            max_candidates=1,
            consistency_check=False,
        )
        verdict = res.get("verdict")
        mapped = "EXACT_MATCH" if verdict == "EXACT_MATCH" else ("REJECTED" if verdict == "NONE_MATCH" else "AMBIGUOUS")
        assessments = res.get("assessments") or [{}]
        first = assessments[0] if assessments else {}
        return {
            "micro_dimensions": {
                "face_hair_makeup": first.get("face_hair_makeup", ""),
                "tattoo_and_marks": first.get("tattoo_and_marks", ""),
                "outfit_and_accessories": first.get("outfit_and_accessories", ""),
                "background_set_trap": first.get("background_set_trap", ""),
            },
            "decision": {
                "verdict": mapped,
                "confidence": float(res.get("confidence") or 0.5),
                "fatal_conflicts": first.get("fatal_contradictions") or [],
                "confirmed_evidence": res.get("confirmed_anchors") or [],
                "reason": res.get("reason") or "",
            },
            "vlm_detail": res,
        }

    def decide_compilation_split(
        self,
        frame_a_path: str | Path,
        frame_b_path: str | Path,
        seconds_a: float,
        seconds_b: float,
    ) -> dict[str, Any]:
        """判断合集相邻帧之间是否需要切分。"""
        return self.client.judge_compilation_split(frame_a_path, frame_b_path, seconds_a, seconds_b)


_engine_instance: VLMDecisionEngine | None = None


def get_vlm_engine() -> VLMDecisionEngine:
    global _engine_instance
    if _engine_instance is None:
        _engine_instance = VLMDecisionEngine()
    return _engine_instance
