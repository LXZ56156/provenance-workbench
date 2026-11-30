"""VLM 视觉场景核验兼容封装（已升级路由至统一无审查/低拒答 VLM API 裁决引擎）。

保留 `VLMSceneMatcher` 与 `get_vlm_matcher()` 兼容接口，底层委托
`scripts/lib/vlm_judge_client.py` 与 `scripts/lib/evidence_collage.py` 执行。
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

try:
    from .vlm_judge_client import VLMJudgeClient, get_vlm_judge_client
except ImportError:
    from vlm_judge_client import VLMJudgeClient, get_vlm_judge_client  # type: ignore


class VLMSceneMatcher:
    def __init__(self, model_path: str | Path | None = None, device: str = "cuda"):
        self.model_path = str(model_path or "")
        self.device = device
        self._client: VLMJudgeClient = get_vlm_judge_client()

    def verify_pair(self, target_frame_path: str | Path, candidate_preview_path: str | Path) -> dict[str, Any]:
        """比对单张目标帧与单张候选图（向后兼容接口）。"""
        if not self._client.enabled:
            return {"match": False, "confidence": 0.0, "reason": "vlm_api_not_configured"}
        res = self._client.judge_candidates(
            task_id="pair_verify",
            frame_paths=[target_frame_path],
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
        return {
            "match": verdict == "EXACT_MATCH",
            "confidence": float(res.get("confidence") or 0.0),
            "reason": res.get("reason") or "",
            "actor_match": any(a.get("actor_identity_match") for a in (res.get("assessments") or [])),
            "scene_match": verdict == "EXACT_MATCH",
            "tattoo_match": None,
            "vlm_detail": res,
        }


_vlm_instance: VLMSceneMatcher | None = None


def get_vlm_matcher() -> VLMSceneMatcher:
    global _vlm_instance
    if _vlm_instance is None:
        _vlm_instance = VLMSceneMatcher()
    return _vlm_instance
