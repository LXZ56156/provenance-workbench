"""统一无审查/低拒答多模态大模型（VLM）终极读图裁决客户端（V4 本地 1v1 Pairwise 引擎）。

核心能力：
1. 默认零成本本机推理：自动拉起 `D:\\tools\\llama-cpp\\llama-server.exe`（Qwen3.6-35B-A3B-Abliterated-Heretic，
   CUDA 视觉+Attention + MoE 内存混合卸载）；保留显式外网 API 切换能力；
2. V4 1v1 Pairwise 高清多图比对：抛弃“6 拼版 5 选 1”，每对候选单独输入【5/106 点仿射对齐人脸并排图 +
   带 `[T-Face]`/`[C-Face]` 锚框的高清原帧】，并注入前景/背景内点、人脸余弦与衣着相似度遥测先验；
3. 对称 A/B 二次确认：高置信或无正脸候选翻转 Target/Candidate 顺序复核，消除位置偏置；
4. CV × VLM 双向硬护栏：
   - Gate 1（异脸一票否决）：双侧高置信女演员人脸余弦 `< 0.25` 硬阻断 `auto_accept`；
   - Gate 2（同布景陷阱拦截）：`bg_inliers >= 12` 但 `fg_inliers <= 3` 且缺人脸实锤时强制待复核；
   - Gate 3（铁证防误杀保护）：`fg_inliers >= 20` 或 (`face >= 0.52` 且 `inliers >= 15`) 禁止静默落入 `NONE_MATCH`。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

try:
    from .evidence_collage import (
        ROOT,
        build_boundary_collage,
        build_evidence_collage,
        build_pairwise_evidence_package,
        compute_files_digest,
        load_env_file,
        resolve_path,
    )
except ImportError:
    from evidence_collage import (  # type: ignore
        ROOT,
        build_boundary_collage,
        build_evidence_collage,
        build_pairwise_evidence_package,
        compute_files_digest,
        load_env_file,
        resolve_path,
    )

PROMPT_VERSION = "vlm_judge_v3_pairwise_garment_20261114"
DEFAULT_CACHE_PATH = ROOT / "state/vlm-cache/vlm_cache.sqlite"


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class VLMConfig:
    provider: str
    api_base: str
    api_key: str
    model: str
    reasoning_effort: str | None = "low"
    max_tokens: int = 16384
    timeout_s: int = 120
    cache_path: Path = DEFAULT_CACHE_PATH


def resolve_vlm_config(
    *,
    provider: str | None = None,
    model: str | None = None,
    cache_path: Path | None = None,
) -> VLMConfig | None:
    """解析 VLM 推理后端配置：V4 默认优先本地无审查 llama-server，其次可选外部 OpenAI 兼容 API。"""
    load_env_file()
    chosen_provider = (provider or os.environ.get("VLM_PROVIDER") or "auto").strip().lower()
    api_base = os.environ.get("VLM_API_BASE", "").strip()
    api_key = os.environ.get("VLM_API_KEY", "").strip()
    chosen_model = (model or os.environ.get("VLM_MODEL") or "").strip()

    local_url = os.environ.get("VLM_LOCAL_URL", "http://127.0.0.1:8080/v1").strip().rstrip("/")
    local_assets = None
    local_healthy = False
    try:
        try:
            from .local_vlm_server import check_llama_health, discover_local_vlm_assets
        except ImportError:
            from local_vlm_server import check_llama_health, discover_local_vlm_assets  # type: ignore
        local_assets = discover_local_vlm_assets()
        local_healthy, _ = check_llama_health(local_url[:-3] if local_url.endswith("/v1") else local_url, timeout_s=1.0)
    except Exception:
        pass

    if chosen_provider == "auto":
        if local_assets is not None or local_healthy or os.environ.get("VLM_LOCAL_URL", "").strip():
            chosen_provider = "local"
        elif os.environ.get("DEEPSEEK_API_KEY", "").strip():
            chosen_provider = "deepseek"
        elif os.environ.get("VENICE_API_KEY", "").strip():
            chosen_provider = "venice"
        elif api_base and api_key:
            chosen_provider = "custom"
        else:
            return None

    if chosen_provider == "local":
        default_local_model = (local_assets or {}).get("name") or "qwen3.6-35b-a3b-heretic"
        return VLMConfig(
            provider="local",
            api_base=local_url,
            api_key=api_key or "local",
            model=chosen_model or default_local_model,
            reasoning_effort=os.environ.get("VLM_LOCAL_THINKING", "").strip() or None,
            max_tokens=int(os.environ.get("VLM_LOCAL_MAX_TOKENS", "3072")),
            timeout_s=int(os.environ.get("VLM_LOCAL_TIMEOUT_S", "300")),
            cache_path=cache_path or DEFAULT_CACHE_PATH,
        )

    if chosen_provider == "deepseek":
        key = api_key or os.environ.get("DEEPSEEK_API_KEY", "").strip()
        if not key:
            return None
        return VLMConfig(
            provider="deepseek",
            api_base=(api_base or "https://api.deepseek.com").rstrip("/"),
            api_key=key,
            model=chosen_model or "deepseek-flash",
            reasoning_effort=os.environ.get("VLM_REASONING_EFFORT", "low").strip() or "low",
            max_tokens=int(os.environ.get("VLM_MAX_TOKENS", "16384")),
            timeout_s=int(os.environ.get("VLM_TIMEOUT_S", "120")),
            cache_path=cache_path or DEFAULT_CACHE_PATH,
        )

    if chosen_provider == "venice":
        key = api_key or os.environ.get("VENICE_API_KEY", "").strip()
        if not key:
            return None
        return VLMConfig(
            provider="venice",
            api_base=(api_base or "https://api.venice.ai/api/v1").rstrip("/"),
            api_key=key,
            model=chosen_model or "qwen-3-6-plus",
            reasoning_effort=None,
            max_tokens=int(os.environ.get("VLM_MAX_TOKENS", "8192")),
            timeout_s=int(os.environ.get("VLM_TIMEOUT_S", "120")),
            cache_path=cache_path or DEFAULT_CACHE_PATH,
        )

    if not api_base or not api_key:
        return None
    return VLMConfig(
        provider=chosen_provider,
        api_base=api_base.rstrip("/"),
        api_key=api_key,
        model=chosen_model or "default",
        reasoning_effort=os.environ.get("VLM_REASONING_EFFORT", "").strip() or None,
        max_tokens=int(os.environ.get("VLM_MAX_TOKENS", "8192")),
        timeout_s=int(os.environ.get("VLM_TIMEOUT_S", "120")),
        cache_path=cache_path or DEFAULT_CACHE_PATH,
    )


class _VLMCache:
    """线程安全的 SQLite WAL 持久化裁决缓存。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._lock = threading.Lock()
        self._initialized = False

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=30.0)
        if not self._initialized:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS vlm_cache (
                    cache_kind TEXT NOT NULL,
                    model TEXT NOT NULL,
                    prompt_version TEXT NOT NULL,
                    input_digest TEXT NOT NULL,
                    result_json TEXT NOT NULL,
                    usage_json TEXT,
                    latency_s REAL,
                    created_at_utc TEXT NOT NULL,
                    PRIMARY KEY (cache_kind, model, prompt_version, input_digest)
                )"""
            )
            conn.commit()
            self._initialized = True
        return conn

    def get(self, cache_kind: str, model: str, prompt_version: str, digest: str) -> dict[str, Any] | None:
        if os.environ.get("VLM_CACHE_DISABLED") == "1" or not digest:
            return None
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT result_json, usage_json, latency_s, created_at_utc FROM vlm_cache "
                    "WHERE cache_kind=? AND model=? AND prompt_version=? AND input_digest=?",
                    (cache_kind, model, prompt_version, digest),
                ).fetchone()
                if not row:
                    return None
                data = json.loads(row[0])
                data["_cached"] = True
                data["_cached_at_utc"] = row[3]
                return data
            except Exception:
                return None
            finally:
                conn.close()

    def set(
        self,
        cache_kind: str,
        model: str,
        prompt_version: str,
        digest: str,
        result: dict[str, Any],
        usage: dict[str, Any] | None = None,
        latency_s: float | None = None,
    ) -> None:
        if os.environ.get("VLM_CACHE_DISABLED") == "1" or not digest:
            return
        clean = {k: v for k, v in result.items() if not k.startswith("_cached")}
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "INSERT OR REPLACE INTO vlm_cache "
                    "(cache_kind, model, prompt_version, input_digest, result_json, usage_json, latency_s, created_at_utc) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        cache_kind,
                        model,
                        prompt_version,
                        digest,
                        json.dumps(clean, ensure_ascii=False),
                        json.dumps(usage or {}, ensure_ascii=False),
                        float(latency_s or 0.0),
                        _utc_now(),
                    ),
                )
                conn.commit()
            finally:
                conn.close()


CANDIDATE_JUDGE_SYSTEM_PROMPT = """你是一位世界顶级影视取证与人物生物特征核验专家。
你的任务是将【目标视频取证拼图（含全景帧与自动人脸特写）】与多个【官方片库候选场次剧照拼图】进行严谨排他对比，判断目标视频究竟出自哪一个候选场次。

【最高警示 · 片厂同布景陷阱（Studio Set Trap）】：
这些影视厂牌常年在【完全相同的固定房间布景（同款沙发、卡通/字母壁画、床单、枕头）】下使用不同演员拍摄不同影片！
因此“房间布景相同”绝对不代表同一场次！当目标帧未露正脸且没有独一无二的刺青/特征配饰时，严禁仅凭“肤色+房间墙画/沙发”直接确认匹配！

【多维度核验准则】：
1. 角色一对一对齐（多人场景严禁跨角色交叉对比）。
2. 面部骨相、五官比例、眉眼鼻唇特征（如有底部 Face 特写图，必须重点比对！）。
3. 妆容（眼线、唇色、美甲颜色/款式）与发型发色/发饰。
4. 纹身/刺青/胎记/疤痕位置与图案（存在矛盾立即一票否决）。
5. 服饰/内衣/丝袜/项圈/耳饰演化容错（允许同场脱掉外套/手套形成子集，但同色不同款、渔网vs条纹袜、黑项圈vs白项圈等硬矛盾必须否决）。
6. 身形轮廓与相对肤色底色。

请严格只输出一个合法 JSON 对象（不要输出 Markdown 代码块标记或多余解释）：
{
  "target_face_visible": true或false（目标视频拼图中是否能看清演员面部五官特征）,
  "unique_biometric_or_outfit_match": true或false（是否存在除房间布景以外的跨机位强锚点，如清晰人脸、明确纹身、特定首饰/特殊服饰款式）,
  "studio_set_only_evidence": true或false（若为true，表示主要只靠可复用的房间布景/肤色推测，缺少人物强锚点）,
  "matched_candidate_index": 1到N的整数或null,
  "verdict": "EXACT_MATCH" 或 "UNCERTAIN" 或 "NONE_MATCH",
  "confidence": 0.0到1.0之间的浮点数,
  "confirmed_anchors": ["确凿一致的客观证据短语，如：左臂文字纹身一致、紫色比基尼与白美甲一致"],
  "candidate_assessments": [
    {
      "index": 1,
      "actor_identity_match": true或false,
      "face_hair_makeup": "面部/妆容/发型比对事实（一句话）",
      "tattoo_and_marks": "纹身/美甲/身体标记比对事实（一句话）",
      "outfit_and_accessories": "服饰/内衣/饰品比对事实（一句话）",
      "background_set_trap": "背景布景及是否同布景陷阱排查（一句话）",
      "fatal_contradictions": ["矛盾点短语，无矛盾则为空数组[]"]
    }
  ],
  "reason": "简明严谨的中文最终裁决理由"
}"""


BOUNDARY_SPLIT_SYSTEM_PROMPT = """你是一名专业影视合集剪辑边界判定专家。
请仔细比对【Frame A】与【Frame B】两张时间相邻画面（及底部人脸特写），判断它们是否属于【同一个连续拍摄场次】，还是剪辑师将【两部不同影片】拼接在了一起。

【警示】：同厂牌不同影片经常在相同固定房间布景下拍摄，因此背景墙壁/沙发相同不能作为同一场次的证据！必须聚焦于演员面孔骨相、相对肤色、身体刺青、发型发色、以及核心服饰/饰品是否发生实质换人或换装剧变（正常脱掉外套或机位特写切换属于同一场次，严禁误切）。

请严格只输出一个 JSON 对象：
{
  "is_same_scene": true或false,
  "action": "CONTINUE" 或 "SPLIT_HERE",
  "confidence": 0.0到1.0,
  "fatal_conflicts": ["若SPLIT_HERE，列出演员面孔/刺青/发色/核心装束剧变点"],
  "reason": "简明中文切分理由"
}"""


PAIRWISE_JUDGE_SYSTEM_PROMPT = """你是一位世界顶级影视取证与人物生物特征 1v1 核验专家。
你的任务是将【唯一目标视频片段】与【唯一官方片库场次候选】进行高精 1 对 1 排他对比，判断两者是否出自**完全相同的那一次实拍场次（Same Filming Shoot）**。

【核心防坑 · 同布景陷阱（Studio Set Trap）】：
同一个厂牌常年在【完全相同的固定房间布景（壁画、沙发、床单、枕头）】里让不同女演员或不同场次拍摄！
因此【背景/墙壁/家具一致】绝不足以判定同一场次！必须结合人物**面部骨相/五官/妆容、人体刺青/纹身/胎记、特定内衣/服饰/项圈、以及系统前置传入的客观 CV 遥测指标**做出严格判断：
- 若输入包含“5点摆正左右对照人脸图”，请直接逐毫米对照眉弓、鼻梁、唇形、下颌线、耳饰与发际线；
- 若 CV 人脸余弦 < 0.25，通常为换人或不同角度误检，除非存在清晰无可辩驳的同款纹身与人物连贯特征，否则应谨慎判定；
- 若 CV 前景人物几何内点 fg_inliers >= 15，说明人物身体/服饰存在像素级同源重合，请高度重视并重点核验局部身体细节；
- 若仅背景内点 bg_inliers 高但 fg_inliers 极低、人脸也看不清或不一致，极可能是“同布景不同场次陷阱”，务必把 studio_set_only_evidence 设为 true 且不要轻率确认！

【逐图强审查 · 服饰与场景一票否决】：
- 候选可能提供多张剧照（最多 4 张）。你必须逐张审查，不能只看第一张；每张图都要单独与目标帧比对。
- 服饰必须写出具体事实：主色（米色/白色/粉色/黑色…）、款式（蕾丝三角裤/比基尼/吊带/网袜/过膝袜…）、材质（蕾丝/蕾丝花边/网纱/棉…）、配饰（耳环/项链/戒指/美甲/手链…）。禁止只写“同色系”“相似”“基本一致”这类模糊结论。
- 若服饰主色不同、款式不同、材质明显不同、关键配饰缺失/更换，必须把具体差异写入 fatal_contradictions，并把 outfit_match 设为 false。
- 场景也必须核对：室内/户外、沙发/床、墙面/家具布局发生实质变化，说明不是同一次连续拍摄，必须写入 fatal_contradictions，并把 background_match 设为 false。
- 人脸相似、五官一致、同演员，绝对不能抵消服饰或场景的硬矛盾。若服饰/场景矛盾，即使人脸高度一致也必须判 is_same_shoot=false。
- 若某张候选图看不清服饰，要在 per_image_findings 中明确写“该图无法确认服饰”，不能默认为一致。

请严格只输出一个极简合法 JSON 对象（不要输出 Markdown 代码块；各说明字段尽量简短）：
{
  "target_face_visible": true或false（目标画面中能否清晰分辨女演员面部五官特征）,
  "actor_identity_match": true或false（核心女主角是否为同一人）,
  "unique_biometric_or_outfit_match": true或false（是否存在除房间背景以外的强人物锚点，如清晰人脸、明确纹身或独一无二衣着配饰）,
  "studio_set_only_evidence": true或false（是否主要仅靠房间布景/肤色推测，缺少人物生物强锚点）,
  "face_hair_makeup": "五官/发型/妆容一致或矛盾短语(<=20字)",
  "tattoo_and_marks": "纹身/美甲/身体标记短语(<=20字)",
  "outfit_match": true或false（目标与候选的服饰主色/款式/材质/关键配饰是否全部一致；任何硬差异为false）,
  "outfit_details": "目标服饰主色/款式/配饰 vs 候选服饰主色/款式/配饰，逐项写具体事实(<=60字)",
  "background_match": true或false（目标与候选是否为同一拍摄场景：室内外/家具/墙面布局一致）,
  "outfit_and_accessories": "内衣/配饰比对结论(<=25字)",
  "background_set_trap": "是否同布景陷阱短语(<=20字)",
  "per_image_findings": ["Candidate#1: 具体服饰/场景差异或一致点", "Candidate#2: ..."],
  "confirmed_anchors": ["简短证据短语"],
  "fatal_contradictions": ["核心矛盾点，无则[]"],
  "is_same_shoot": true或false,
  "confidence": 0.0到1.0的浮点数,
  "reason": "简短中文结论(<=40字)"
}"""


GARMENT_CHECK_SYSTEM_PROMPT = """你是影视服饰取证专项审核员。
只判断【目标视频帧】与【官方候选剧照】中的核心服饰是否一致，不要考虑人脸相似度，也不要因为房间/背景相似而放宽标准。

步骤：
1. 先描述目标帧的核心内衣/下装：主色、款式、材质、关键配饰（耳环/项链/戒指/美甲）。
2. 逐张描述候选图，并选出**与目标核心服饰最接近的那一张**（best_matching_candidate）。
3. 只对这张最接近的候选图做四项核心判定：
   - core_color_match：主色是否一致（米色≠白色≠粉色；同色系不算）
   - core_style_match：款式是否一致（蕾丝三角裤≠比基尼≠吊带≠短裙）
   - core_material_match：材质是否一致（蕾丝/网纱/棉…）
   - core_accessory_match：关键配饰是否一致（耳环/项链/戒指/美甲）
4. 同一场次允许穿脱外套、上衣、饰品形成子集；其他候选图可以是换装阶段，但**必须至少有一张候选图的核心内衣/下装与目标对应**。
5. 四项核心判定必须全部为 true 才能令 garment_match=true；任何一项 false，garment_match 必须 false。
6. “同色系”“相近”“差不多”“风格一致”不算一致；看不清写“无法确认”，不能默认为一致。

只输出一个合法 JSON 对象：
{
  "target_outfit": "目标核心内衣/下装的主色/款式/材质/配饰",
  "candidate_outfits": ["Candidate#1: 主色/款式/材质/配饰", "..."],
  "best_matching_candidate": 1到N的整数,
  "core_color_match": true或false,
  "core_style_match": true或false,
  "core_material_match": true或false,
  "core_accessory_match": true或false,
  "garment_match": true或false,
  "differences": ["核心服饰差异，无则[]"],
  "reason": "简短中文结论"
}"""


def _extract_json_obj(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    text = re.sub(r"<think>[\s\S]*?</think>", "", text, flags=re.IGNORECASE).strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()
    if not text:
        raise ValueError("empty response content")
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    match = re.search(r"\{[\s\S]*\}", text)
    if not match:
        raise ValueError(f"no json object in response: {text[:200]}")
    parsed = json.loads(match.group(0))
    if not isinstance(parsed, dict):
        raise ValueError("response json root is not an object")
    return parsed


def _to_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in {"true", "yes", "1"}:
            return True
        if low in {"false", "no", "0"}:
            return False
    return default


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        num = float(value)
        return max(0.0, min(1.0, num))
    except (TypeError, ValueError):
        return default


def _normalize_candidate_judgment(
    raw: dict[str, Any],
    candidates: list[dict[str, Any]],
    *,
    auto_confidence_threshold: float = 0.90,
) -> dict[str, Any]:
    """强校验 VLM 输出字段，并应用 No-Face-No-Auto-Accept 安全护栏。"""
    n = len(candidates)
    raw_idx = raw.get("matched_candidate_index")
    chosen_idx: int | None = None
    if isinstance(raw_idx, int) and 1 <= raw_idx <= n:
        chosen_idx = raw_idx
    elif isinstance(raw_idx, str) and raw_idx.strip().isdigit():
        idx_num = int(raw_idx.strip())
        if 1 <= idx_num <= n:
            chosen_idx = idx_num

    verdict = str(raw.get("verdict") or "UNCERTAIN").strip().upper()
    if verdict not in {"EXACT_MATCH", "UNCERTAIN", "NONE_MATCH"}:
        verdict = "UNCERTAIN"
    if verdict == "EXACT_MATCH" and chosen_idx is None:
        verdict = "UNCERTAIN"
    if verdict == "NONE_MATCH":
        chosen_idx = None

    confidence = _to_float(raw.get("confidence"), 0.5)
    target_face_visible = _to_bool(raw.get("target_face_visible"), False)
    unique_anchor = _to_bool(raw.get("unique_biometric_or_outfit_match"), False)
    set_only = _to_bool(raw.get("studio_set_only_evidence"), False)
    confirmed_anchors = [str(x).strip() for x in (raw.get("confirmed_anchors") or []) if str(x).strip()]

    assessments_by_idx: dict[int, dict[str, Any]] = {}
    for item in (raw.get("candidate_assessments") or []):
        if not isinstance(item, dict):
            continue
        try:
            idx = int(item.get("index"))
        except (TypeError, ValueError):
            continue
        if not (1 <= idx <= n):
            continue
        contradictions = [str(x).strip() for x in (item.get("fatal_contradictions") or []) if str(x).strip()]
        assessments_by_idx[idx] = {
            "index": idx,
            "scene_id": candidates[idx - 1].get("scene_id"),
            "actor_identity_match": _to_bool(item.get("actor_identity_match"), False),
            "face_hair_makeup": str(item.get("face_hair_makeup") or "").strip(),
            "tattoo_and_marks": str(item.get("tattoo_and_marks") or "").strip(),
            "outfit_and_accessories": str(item.get("outfit_and_accessories") or "").strip(),
            "background_set_trap": str(item.get("background_set_trap") or "").strip(),
            "fatal_contradictions": contradictions,
        }

    chosen_assessment = assessments_by_idx.get(chosen_idx) if chosen_idx else None
    chosen_contradictions = chosen_assessment.get("fatal_contradictions", []) if chosen_assessment else []

    effective_verdict = verdict
    auto_eligible = False
    guardrail_triggered: str | None = None

    if verdict == "EXACT_MATCH" and chosen_idx is not None:
        if chosen_contradictions:
            effective_verdict = "UNCERTAIN"
            guardrail_triggered = "chosen_candidate_has_contradictions"
        elif not target_face_visible and (not unique_anchor or set_only):
            # TW-0065 实测教训护栏：无正脸且无唯一纹身/独特服饰实锤时，严禁凭同房间壁画/肤色自动通过
            effective_verdict = "UNCERTAIN"
            guardrail_triggered = "no_face_studio_set_guardrail"
        elif confidence < auto_confidence_threshold:
            guardrail_triggered = "confidence_below_auto_threshold"
        else:
            auto_eligible = True

    chosen_cand = candidates[chosen_idx - 1] if chosen_idx else None
    return {
        "source": "vlm_judge",
        "verdict": effective_verdict,
        "raw_verdict": verdict,
        "confidence": round(confidence, 4),
        "auto_eligible": auto_eligible,
        "guardrail_triggered": guardrail_triggered,
        "matched_candidate_index": chosen_idx,
        "matched_scene_id": chosen_cand.get("scene_id") if chosen_cand else None,
        "matched_title": chosen_cand.get("title") if chosen_cand else None,
        "target_face_visible": target_face_visible,
        "unique_biometric_or_outfit_match": unique_anchor,
        "studio_set_only_evidence": set_only,
        "confirmed_anchors": confirmed_anchors,
        "reason": str(raw.get("reason") or "").strip(),
        "assessments": list(assessments_by_idx.values()),
    }


def apply_cv_vlm_guardrails(
    cand: dict[str, Any],
    raw_pair: dict[str, Any],
    *,
    face_meta: dict[str, Any] | None = None,
    auto_confidence_threshold: float = 0.90,
) -> dict[str, Any]:
    """V4 CV × VLM 双向否决与安全门禁：整合人脸、前景/背景几何内点与 VLM 1v1 裁决。"""
    face_sim = cand.get("face_similarity")
    if face_sim is None and isinstance(face_meta, dict):
        face_sim = face_meta.get("best_face_cos")
    face_val = float(face_sim) if face_sim is not None else None

    fg_inliers = int(cand.get("fg_inliers") or 0)
    bg_inliers = int(cand.get("bg_inliers") or 0)
    total_inliers = int(cand.get("ransac_inliers") or (fg_inliers + bg_inliers))
    studio_set_trap = bool(cand.get("studio_set_trap_risk"))

    is_same = _to_bool(raw_pair.get("is_same_shoot"), False)
    actor_ok = _to_bool(raw_pair.get("actor_identity_match"), is_same)
    target_face_visible = _to_bool(raw_pair.get("target_face_visible"), False)
    unique_anchor = _to_bool(raw_pair.get("unique_biometric_or_outfit_match"), False)
    set_only = _to_bool(raw_pair.get("studio_set_only_evidence"), False)
    confidence = _to_float(raw_pair.get("confidence"), 0.5)
    contradictions = [str(x).strip() for x in (raw_pair.get("fatal_contradictions") or []) if str(x).strip()]
    confirmed_anchors = [str(x).strip() for x in (raw_pair.get("confirmed_anchors") or []) if str(x).strip()]
    outfit_flag = raw_pair.get("outfit_match")
    background_flag = raw_pair.get("background_match")
    outfit_mismatch = outfit_flag is not None and not _to_bool(outfit_flag, True)
    background_mismatch = background_flag is not None and not _to_bool(background_flag, True)
    outfit_text = f"{raw_pair.get('outfit_and_accessories') or ''} {raw_pair.get('outfit_details') or ''}"
    outfit_text_conflict = bool(re.search(
        r"(?:颜色|款式|材质|配饰|内衣|服饰|服装|袜子|耳环|戒指)[^。；;]{0,16}(?:不同|不一致|不符|有差异|差异较大|换装)",
        outfit_text,
    ))

    effective_verdict = "NONE_MATCH"
    auto_eligible = False
    guardrail: str | None = None

    if is_same:
        rr_score = cand.get("qwen_rerank_score")
        rr_val = float(rr_score) if rr_score is not None else None
        garment_val = cand.get("garment_outfit_sim")
        outfit_val = float(garment_val) if garment_val is not None else None
        effective_verdict = "EXACT_MATCH"
        if not actor_ok:
            effective_verdict = "UNCERTAIN"
            guardrail = "actor_identity_mismatch"
        elif contradictions:
            effective_verdict = "UNCERTAIN"
            guardrail = "pairwise_has_contradictions"
        elif outfit_mismatch:
            effective_verdict = "UNCERTAIN"
            guardrail = "vlm_outfit_mismatch"
        elif background_mismatch:
            effective_verdict = "UNCERTAIN"
            guardrail = "vlm_background_mismatch"
        elif outfit_text_conflict:
            effective_verdict = "UNCERTAIN"
            guardrail = "vlm_outfit_text_conflict"
        elif (
            outfit_val is not None
            and outfit_val < 0.45
            and fg_inliers < 20
            and (face_val is None or face_val < 0.75)
        ):
            # CV 服饰相似度低只禁止自动放行，不把候选从 EXACT_MATCH 排除；
            # 补图后的同场换装阶段可能让该指标偏低，但 VLM/专项审核已确认一致。
            guardrail = "insufficient_outfit_similarity_for_auto"
        elif face_val is not None and face_val < 0.25 and fg_inliers < 35:
            # Gate 1: 异脸一票否决（拦截低人脸幻觉自动放行）
            effective_verdict = "UNCERTAIN"
            guardrail = "cv_face_mismatch_veto"
        elif (
            studio_set_trap
            or (bg_inliers >= 12 and fg_inliers <= 3 and (face_val is None or face_val < 0.35))
        ) and fg_inliers < 20:
            # Gate 2: 片厂同布景陷阱阻断
            effective_verdict = "UNCERTAIN"
            guardrail = "cv_studio_set_trap_veto"
        elif (
            not target_face_visible
            and (not unique_anchor or set_only)
            and fg_inliers < 20
            and not (face_val is not None and face_val >= 0.48)
        ):
            effective_verdict = "UNCERTAIN"
            guardrail = "no_face_studio_set_guardrail"
        elif face_val is None and fg_inliers < 30:
            # Gate 1b-a: 无任何 CV 检出人脸时，15~29 个稀疏 SIFT 点不足以排除肤色/可复用道具误匹配，禁自动放行
            effective_verdict = "UNCERTAIN"
            guardrail = "insufficient_biometric_or_geom_for_auto"
        elif face_val is not None and face_val < 0.42 and fg_inliers < 18:
            # Gate 1b-b: 生物特征人脸偏弱且局部几何锚点不足时禁止 auto_accept，转人工复核
            effective_verdict = "UNCERTAIN"
            guardrail = "insufficient_biometric_or_geom_for_auto"
        elif (
            face_val is not None
            and face_val < 0.72
            and fg_inliers == 0
            and bg_inliers == 0
            and outfit_val is None
        ):
            # Gate 1c: 仅有中等女优脸相似度但零几何内点且无服饰比对证据时，防同演员不同场次误自动通过
            effective_verdict = "UNCERTAIN"
            guardrail = "no_scene_or_outfit_anchor_for_auto"
        elif (
            rr_val is not None
            and rr_val < 0.55
            and fg_inliers < 10
            and (outfit_val is None or outfit_val < 0.55)
        ):
            # Gate 2b: 跨模态语义分偏低且缺少局部几何/服饰印证时禁止 auto_accept
            effective_verdict = "UNCERTAIN"
            guardrail = "low_cross_modal_support_for_auto"
        elif confidence < auto_confidence_threshold:
            guardrail = "confidence_below_auto_threshold"
        else:
            auto_eligible = True

    return {
        "scene_id": cand.get("scene_id"),
        "title": cand.get("title"),
        "studio": cand.get("studio"),
        "raw_is_same_shoot": is_same,
        "verdict": effective_verdict,
        "confidence": round(confidence, 4),
        "auto_eligible": auto_eligible,
        "guardrail_triggered": guardrail,
        "target_face_visible": target_face_visible,
        "actor_identity_match": actor_ok,
        "unique_biometric_or_outfit_match": unique_anchor,
        "studio_set_only_evidence": set_only,
        "confirmed_anchors": confirmed_anchors,
        "face_hair_makeup": str(raw_pair.get("face_hair_makeup") or "").strip(),
        "tattoo_and_marks": str(raw_pair.get("tattoo_and_marks") or "").strip(),
        "outfit_match": None if outfit_flag is None else _to_bool(outfit_flag, False),
        "outfit_details": str(raw_pair.get("outfit_details") or "").strip(),
        "background_match": None if background_flag is None else _to_bool(background_flag, False),
        "outfit_and_accessories": str(raw_pair.get("outfit_and_accessories") or "").strip(),
        "background_set_trap": str(raw_pair.get("background_set_trap") or "").strip(),
        "per_image_findings": [str(x).strip() for x in (raw_pair.get("per_image_findings") or [])
                               if str(x).strip()],
        "fatal_contradictions": contradictions,
        "reason": str(raw_pair.get("reason") or "").strip(),
        "cv_telemetry": {
            "face_similarity": face_val,
            "fg_inliers": fg_inliers,
            "bg_inliers": bg_inliers,
            "total_inliers": total_inliers,
            "garment_outfit_sim": cand.get("garment_outfit_sim"),
            "qwen_rerank_score": cand.get("qwen_rerank_score"),
        },
    }


def _strong_cv_rescue_score(cand: dict[str, Any]) -> float:
    """Gate 3 强视觉铁证防误杀评分（仅在满足铁证条件时 > 0，否则返回 0）。"""
    fg_inl = int(cand.get("fg_inliers") or 0)
    total_inl = int(cand.get("ransac_inliers") or 0)
    face = cand.get("face_similarity")
    garment = cand.get("garment_outfit_sim")

    qualifies = False
    if fg_inl >= 20:
        qualifies = True
    elif face is not None and float(face) >= 0.52 and total_inl >= 15:
        qualifies = True
    elif face is not None and float(face) >= 0.62 and (garment is None or float(garment) >= 0.55):
        qualifies = True

    if not qualifies:
        return 0.0
    return (
        float(fg_inl) * 0.12
        + float(total_inl) * 0.03
        + (float(face) * 2.5 if face is not None else 0.0)
        + (float(garment) * 0.8 if garment is not None else 0.0)
    )


class VLMJudgeClient:
    """支持持久化缓存与多模态取证拼图的 VLM 裁决器（支持 standard 9B 与 precision_max 35B-Heretic 级联）。"""

    def __init__(self, config: VLMConfig | None = None, *, tier: str = "standard") -> None:
        self.tier = (tier or "standard").strip().lower()
        self.config = config or resolve_vlm_config()
        self.cache = _VLMCache(self.config.cache_path) if self.config else None

    @property
    def enabled(self) -> bool:
        return self.config is not None

    def switch_tier(self, tier: str) -> None:
        """在 standard (9B) 与 precision_max (35B-Heretic) 之间切换模型档位。"""
        next_tier = (tier or "standard").strip().lower()
        self.tier = next_tier
        if self.config is None or self.config.provider != "local":
            return
        try:
            try:
                from .local_vlm_server import discover_local_vlm_assets
            except ImportError:
                from local_vlm_server import discover_local_vlm_assets  # type: ignore
            assets = discover_local_vlm_assets(tier=next_tier)
            if assets and assets.get("name"):
                self.config = VLMConfig(
                    provider=self.config.provider,
                    api_base=self.config.api_base,
                    api_key=self.config.api_key,
                    model=assets["name"],
                    reasoning_effort=self.config.reasoning_effort,
                    max_tokens=4096 if next_tier == "precision_max" else self.config.max_tokens,
                    timeout_s=600 if next_tier == "precision_max" else self.config.timeout_s,
                    cache_path=self.config.cache_path,
                )
        except Exception:
            pass

    def _ensure_local_backend_ready(self) -> None:
        if self.config is None or self.config.provider != "local":
            return
        base = self.config.api_base.rstrip("/")
        if not ("127.0.0.1" in base or "localhost" in base):
            return
        try:
            from .qwen_vl_retrieval import unload_qwen_vl_models
            unload_qwen_vl_models()
        except Exception:
            pass
        try:
            from .local_vlm_server import ensure_local_vlm_server
        except ImportError:
            from local_vlm_server import ensure_local_vlm_server  # type: ignore
        port = 8080
        m = re.search(r":(\d+)", base)
        if m:
            port = int(m.group(1))
        srv = ensure_local_vlm_server(
            port=port,
            ctx_size=16384 if self.tier == "precision_max" else 8192,
            tier=self.tier,
            reasoning_budget=512 if self.tier == "precision_max" else None,
        )
        if srv is None:
            raise RuntimeError("无法启动本地 llama-server VLM 服务，请检查 D:\\tools\\llama-cpp 与 D:\\models\\vlm 资产")

    def _chat_completion_json(
        self,
        *,
        system_prompt: str,
        user_content: list[dict[str, Any]],
        max_retries: int = 3,
        temperature: float = 0.1,
    ) -> tuple[dict[str, Any], dict[str, Any], float]:
        if self.config is None:
            raise RuntimeError("VLM API is not configured (missing API key)")

        self._ensure_local_backend_ready()
        url = f"{self.config.api_base}/chat/completions"
        payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
            "temperature": float(temperature),
            "max_tokens": self.config.max_tokens,
            "response_format": {"type": "json_object"},
        }
        if self.config.reasoning_effort and self.config.provider != "local":
            payload["reasoning_effort"] = self.config.reasoning_effort

        headers = {
            "Authorization": f"Bearer {self.config.api_key}",
            "Content-Type": "application/json",
        }

        last_err: Exception | None = None
        for attempt in range(max_retries):
            t0 = time.time()
            try:
                resp = requests.post(url, headers=headers, json=payload, timeout=self.config.timeout_s)
                dt = time.time() - t0
                if resp.status_code in {429, 500, 502, 503, 504}:
                    last_err = RuntimeError(f"HTTP {resp.status_code}: {resp.text[:250]}")
                    time.sleep(min(8.0, 1.5 * (2 ** attempt)))
                    continue
                if resp.status_code != 200:
                    raise RuntimeError(f"HTTP {resp.status_code}: {resp.text[:400]}")
                body = resp.json()
                choice = (body.get("choices") or [{}])[0]
                msg = choice.get("message") or {}
                text = msg.get("content") or ""
                parsed = _extract_json_obj(text)
                if self.config.provider == "local":
                    try:
                        cooldown_ms = float(os.environ.get("LOCAL_VLM_COOLDOWN_MS", "350"))
                        if cooldown_ms > 0:
                            time.sleep(cooldown_ms / 1000.0)
                    except Exception:
                        pass
                return parsed, (body.get("usage") or {}), dt
            except Exception as exc:
                last_err = exc
                if attempt < max_retries - 1:
                    time.sleep(min(6.0, 1.0 * (2 ** attempt)))
        raise RuntimeError(f"VLM request failed after {max_retries} attempts: {last_err}")

    def _format_cv_telemetry_text(self, cand: dict[str, Any], pkg: dict[str, Any]) -> str:
        fmeta = pkg.get("face_meta") or {}
        face_sim = cand.get("face_similarity")
        if face_sim is None:
            face_sim = fmeta.get("best_face_cos")
        if face_sim is not None:
            fval = float(face_sim)
            if fval >= 0.55:
                ftag = "高相似/高度同一人"
            elif fval >= 0.35:
                ftag = "中等相似/需仔细比对五官"
            else:
                ftag = "极低不相似/强烈指向非同一人"
            face_txt = f"cosine_similarity={fval:.4f}（范围-1~1，1.0=完全同一张脸，<0.30=不同人；判定={ftag}）"
        else:
            face_txt = "未双侧检出正脸"
        fg_inl = cand.get("fg_inliers")
        bg_inl = cand.get("bg_inliers")
        tot_inl = int(cand.get("ransac_inliers") or 0)
        geom_txt = (
            f"前景人物内点={fg_inl}, 背景房间内点={bg_inl}, 总内点={tot_inl}"
            if fg_inl is not None
            else f"总LoFTR/SIFT内点={tot_inl}"
        )
        g_sim = cand.get("garment_outfit_sim")
        garment_txt = f"{float(g_sim):.4f}(1.0=完全一致)" if g_sim is not None else "无有效衣物掩模"
        rr = cand.get("qwen_rerank_score")
        rr_txt = f"{float(rr):.4f}(0~1越高越相关)" if rr is not None else "未精排"
        fi_sim = cand.get("face_index_sim")
        fi_txt = f"{float(fi_sim):.4f}(1.0=同一人)" if fi_sim is not None else "无"
        trap_txt = "【高危同布景陷阱预警：仅背景内点高、缺前景人物实锤】" if cand.get("studio_set_trap_risk") else "正常"
        cast_txt = ", ".join((cand.get("performers") or [])[:6]) or "未收录"
        return (
            f"【客观 CV 检测遥测先验】\n"
            f"- 女演员 512 维人脸余弦相似度（非距离，越大越像）: {face_txt}\n"
            f"- 几何内点解剖: {geom_txt}\n"
            f"- SegFormer 纯服饰相似度: {garment_txt} | Qwen3-VL Cross-Encoder精排分: {rr_txt} | 8厂牌人脸库召回: {fi_txt}\n"
            f"- 同布景风控: {trap_txt}\n"
            f"- 片库收录演员: {cast_txt}"
        )

    def _build_pairwise_user_content(
        self,
        *,
        task_id: str,
        cand: dict[str, Any],
        pkg: dict[str, Any],
        actor_hints: list[str] | None,
        watermarks: list[str] | None,
        swap_order: bool = False,
        user_notes: str | None = None,
    ) -> list[dict[str, Any]]:
        hints_txt = ", ".join((actor_hints or [])[:6]) or "无"
        wm_txt = ", ".join((watermarks or [])[:4]) or "无"
        notes_txt = (
            f"\n【人工质检历史备注与疑点提示】：\n"
            f"复核人员此前针对此视频记录了如下观察或质疑点：“{user_notes.strip()}”。\n"
            f"请在比对时重点核验上述特征（如演员面部、体态、服饰、道具差异等）。"
            f"若官方剧照与用户确凿指出的人工特征明显冲突，严禁判定为同一场次！\n"
        ) if user_notes and user_notes.strip() else ""
        header = (
            f"任务 {task_id} 1v1 核验 | 候选场次: scene_id={cand.get('scene_id')} | "
            f"studio={cand.get('studio')} | title={cand.get('title')}\n"
            f"弱外部文本线索(可能有噪声，请以视觉画面为准): 演员提示={hints_txt}, OCR水印={wm_txt}\n"
            f"{notes_txt}"
            f"{self._format_cv_telemetry_text(cand, pkg)}"
        )
        content: list[dict[str, Any]] = [{"type": "text", "text": header}]
        if pkg.get("face_pair_b64"):
            content.append({"type": "text", "text": "【图0 · 5点仿射摆正并排人脸特写对比（左=Target，右=Candidate）】"})
            content.append({"type": "image_url", "image_url": {"url": pkg["face_pair_b64"]}})

        target_block: list[dict[str, Any]] = [{"type": "text", "text": "【目标短视频原帧（Target Clip Frames）】"}]
        for tb64 in pkg.get("target_images_b64") or []:
            target_block.append({"type": "image_url", "image_url": {"url": tb64}})

        cand_block: list[dict[str, Any]] = [{"type": "text", "text": "【官方片库候选剧照（Candidate Official Stills）】"}]
        for cb64 in pkg.get("candidate_images_b64") or []:
            cand_block.append({"type": "image_url", "image_url": {"url": cb64}})

        if swap_order:
            content.extend(cand_block)
            content.extend(target_block)
        else:
            content.extend(target_block)
            content.extend(cand_block)
        return content

    def _build_garment_user_content(self, cand: dict[str, Any],
                                    pkg: dict[str, Any]) -> list[dict[str, Any]]:
        content: list[dict[str, Any]] = [
            {"type": "text", "text": f"候选场次: {cand.get('scene_id')} | {cand.get('title')}\n请只核对服饰，不看人脸和背景。"},
            {"type": "text", "text": "【目标视频帧】"},
        ]
        for b64 in pkg.get("target_images_b64") or []:
            content.append({"type": "image_url", "image_url": {"url": b64}})
        content.append({"type": "text", "text": "【官方候选剧照（逐张核对）】"})
        for b64 in pkg.get("candidate_images_b64") or []:
            content.append({"type": "image_url", "image_url": {"url": b64}})
        return content

    def _check_garment(self, *, cand: dict[str, Any], pkg: dict[str, Any]) -> dict[str, Any]:
        """对初判通过的候选做服饰专项二次审核，避免人脸相似掩盖服饰硬差异。"""
        try:
            raw, usage, latency = self._chat_completion_json(
                system_prompt=GARMENT_CHECK_SYSTEM_PROMPT,
                user_content=self._build_garment_user_content(cand, pkg),
                max_retries=2,
            )
            differences = [str(x).strip() for x in (raw.get("differences") or []) if str(x).strip()]
            core_fields = {
                "color": raw.get("core_color_match"),
                "style": raw.get("core_style_match"),
                "material": raw.get("core_material_match"),
                "accessory": raw.get("core_accessory_match"),
            }
            core_values = {key: None if value is None else _to_bool(value, False)
                           for key, value in core_fields.items()}
            core_ok = all(value is not False for value in core_values.values())
            garment_match = None if raw.get("garment_match") is None else _to_bool(raw.get("garment_match"), False)
            if not core_ok:
                garment_match = False
            elif garment_match is None:
                garment_match = core_ok
            return {
                "garment_match": garment_match,
                "color_match": core_values["color"],
                "style_match": core_values["style"],
                "material_match": core_values["material"],
                "accessory_match": core_values["accessory"],
                "best_matching_candidate": raw.get("best_matching_candidate"),
                "target_outfit": str(raw.get("target_outfit") or "").strip(),
                "candidate_outfits": [str(x).strip() for x in (raw.get("candidate_outfits") or []) if str(x).strip()],
                "differences": differences,
                "reason": str(raw.get("reason") or "").strip(),
                "_usage": usage or {},
                "_latency": latency,
            }
        except Exception as exc:
            return {"garment_match": None, "differences": [], "error": str(exc)[:200], "_usage": {}, "_latency": 0.0}

    def _judge_candidates_pairwise(
        self,
        *,
        task_id: str,
        frame_paths: list[str | Path],
        usable: list[dict[str, Any]],
        actor_hints: list[str] | None,
        watermarks: list[str] | None,
        use_cache: bool,
        force_refresh: bool,
        consistency_check: bool,
        auto_confidence_threshold: float,
        user_notes: str | None = None,
    ) -> dict[str, Any]:
        assert self.config is not None
        pairs_pkg: list[tuple[dict[str, Any], dict[str, Any]]] = []
        digest_chunks: list[str] = [
            f"pairwise:1",
            f"consistency:{int(bool(consistency_check))}",
            f"thresh:{auto_confidence_threshold:.2f}",
        ]
        if user_notes and user_notes.strip():
            digest_chunks.append(f"user_notes:{user_notes.strip()}")
        prev_force_cpu = os.environ.get("PIKPAK_ORT_FORCE_CPU")
        if self.config.provider == "local":
            os.environ["PIKPAK_ORT_FORCE_CPU"] = "1"
            try:
                from .visual_identity import unload_face_app
                unload_face_app()
            except Exception:
                pass
        try:
            raw_frames = self.tier == "precision_max"
            pkg_kwargs = (
                {"max_target_frames": 2, "max_cand_previews": 2, "max_side": 960, "jpeg_quality": 92}
                if raw_frames
                else {}
            )
            for cand in usable:
                pkg = build_pairwise_evidence_package(frame_paths, cand, **pkg_kwargs)
                if pkg.get("target_images_b64") and pkg.get("candidate_images_b64"):
                    pairs_pkg.append((cand, pkg))
                    digest_chunks.append(
                        f"{cand.get('scene_id')}:{pkg['digest']}:{cand.get('fg_inliers')}:{cand.get('bg_inliers')}:{cand.get('face_similarity')}"
                    )
        finally:
            if self.config.provider == "local":
                try:
                    from .visual_identity import unload_face_app
                    unload_face_app()
                except Exception:
                    pass
                if prev_force_cpu is None:
                    os.environ.pop("PIKPAK_ORT_FORCE_CPU", None)
                else:
                    os.environ["PIKPAK_ORT_FORCE_CPU"] = prev_force_cpu
        if not pairs_pkg:
            return {"source": "vlm_skipped_no_previews", "verdict": "UNCERTAIN", "auto_eligible": False}

        digest_key = hashlib.sha256("|".join(digest_chunks).encode("utf-8")).hexdigest()[:32]
        if use_cache and not force_refresh and self.cache is not None:
            cached = self.cache.get("candidate_judge_pairwise", self.config.model, PROMPT_VERSION, digest_key)
            if cached is not None:
                return cached

        total_prompt_tok = 0
        total_comp_tok = 0
        total_latency = 0.0
        swap_runs = 0
        evaluated: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any]]] = []

        for idx, (cand, pkg) in enumerate(pairs_pkg, 1):
            pair_digest = hashlib.sha256(
                f"{cand.get('scene_id')}|{pkg['digest']}|{cand.get('fg_inliers')}|{cand.get('bg_inliers')}|{cand.get('face_similarity')}|{int(bool(consistency_check))}|{user_notes or ''}".encode("utf-8")
            ).hexdigest()[:32]

            raw_primary = None
            swap_state: dict[str, Any] | None = None
            cached_pair = None
            if use_cache and not force_refresh and self.cache is not None:
                cached_pair = self.cache.get("pairwise_single", self.config.model, PROMPT_VERSION, pair_digest)

            if cached_pair is not None:
                res_pair = dict(cached_pair)
                res_pair["index"] = idx
            else:
                ucontent = self._build_pairwise_user_content(
                    task_id=task_id, cand=cand, pkg=pkg,
                    actor_hints=actor_hints, watermarks=watermarks, swap_order=False,
                    user_notes=user_notes,
                )
                raw_primary, usage1, dt1 = self._chat_completion_json(
                    system_prompt=PAIRWISE_JUDGE_SYSTEM_PROMPT,
                    user_content=ucontent,
                )
                total_prompt_tok += int((usage1 or {}).get("prompt_tokens", 0))
                total_comp_tok += int((usage1 or {}).get("completion_tokens", 0))
                total_latency += dt1
                res_pair = apply_cv_vlm_guardrails(
                    cand,
                    raw_primary,
                    face_meta=pkg.get("face_meta"),
                    auto_confidence_threshold=auto_confidence_threshold,
                )
                res_pair["index"] = idx

                # 服饰专项二次审核：只对初判可通过 EXACT_MATCH 的候选执行，
                # 强制聚焦颜色/款式/材质/配饰，防止人脸相似掩盖服饰硬差异。
                if res_pair["verdict"] == "EXACT_MATCH":
                    garment_check = self._check_garment(cand=cand, pkg=pkg)
                    total_prompt_tok += int((garment_check.get("_usage") or {}).get("prompt_tokens", 0))
                    total_comp_tok += int((garment_check.get("_usage") or {}).get("completion_tokens", 0))
                    total_latency += float(garment_check.get("_latency") or 0.0)
                    res_pair["garment_verification"] = {
                        key: value for key, value in garment_check.items() if not key.startswith("_")
                    }
                    if garment_check.get("garment_match") is False:
                        res_pair["verdict"] = "UNCERTAIN"
                        res_pair["auto_eligible"] = False
                        res_pair["guardrail_triggered"] = "garment_detail_mismatch"
                        differences = garment_check.get("differences") or []
                        if differences:
                            res_pair["fatal_contradictions"] = list(dict.fromkeys([
                                *(res_pair.get("fatal_contradictions") or []), *differences]))
                    elif garment_check.get("garment_match") is None:
                        res_pair["auto_eligible"] = False
                        res_pair["guardrail_triggered"] = "garment_check_unavailable"

                # 对称 A/B 二次确认：仅当主裁决通过全部 CV 护栏且有望 auto_accept 时再翻转复核，避免对已被阻断候选空耗双倍推演
                if (
                    consistency_check
                    and res_pair["verdict"] == "EXACT_MATCH"
                    and res_pair["auto_eligible"]
                ):
                    try:
                        ucontent_swapped = self._build_pairwise_user_content(
                            task_id=task_id, cand=cand, pkg=pkg,
                            actor_hints=actor_hints, watermarks=watermarks, swap_order=True,
                            user_notes=user_notes,
                        )
                        raw_sec, usage2, dt2 = self._chat_completion_json(
                            system_prompt=PAIRWISE_JUDGE_SYSTEM_PROMPT,
                            user_content=ucontent_swapped,
                        )
                        total_prompt_tok += int((usage2 or {}).get("prompt_tokens", 0))
                        total_comp_tok += int((usage2 or {}).get("completion_tokens", 0))
                        total_latency += dt2
                        swap_runs += 1
                        sec_same = _to_bool(raw_sec.get("is_same_shoot"), False)
                        sec_conf = _to_float(raw_sec.get("confidence"), 0.0)
                        if not sec_same or sec_conf < 0.65:
                            res_pair["auto_eligible"] = False
                            res_pair["verdict"] = "UNCERTAIN"
                            res_pair["guardrail_triggered"] = "swap_order_consistency_mismatch"
                            swap_state = {
                                "consistent": False,
                                "secondary_is_same": sec_same,
                                "secondary_confidence": round(sec_conf, 4),
                            }
                        else:
                            swap_state = {
                                "consistent": True,
                                "secondary_confidence": round(sec_conf, 4),
                            }
                    except Exception as exc:
                        res_pair["auto_eligible"] = False
                        res_pair["verdict"] = "UNCERTAIN"
                        res_pair["guardrail_triggered"] = f"swap_order_error:{type(exc).__name__}"
                        swap_state = {"consistent": False, "error": str(exc)}
                if swap_state is not None:
                    res_pair["swap_check"] = swap_state
                if use_cache and self.cache is not None:
                    self.cache.set("pairwise_single", self.config.model, PROMPT_VERSION, pair_digest, res_pair)

            evaluated.append((cand, pkg, res_pair))
            # 当高排位候选通过双向 CV 硬门禁与对称 A/B 翻转验证时：
            # 若仍有强劲的近邻竞争者（如后位候选精排/人脸接近或更优），继续比对再择优，不盲目早停
            cur_conf = float(res_pair["confidence"])
            cur_rr = float(cand.get("qwen_rerank_score") or 0.0)
            cur_face = float(cand.get("face_similarity") or 0.0)
            has_close_contender = any(
                (
                    (float(rem_cand.get("qwen_rerank_score") or 0.0) >= cur_rr - 0.02 and cur_rr > 0)
                    or float(rem_cand.get("face_similarity") or 0.0) >= cur_face + 0.10
                )
                for rem_cand, _ in pairs_pkg[idx:]
            )
            if (
                res_pair["verdict"] == "EXACT_MATCH"
                and res_pair["auto_eligible"]
                and (swap_state is None or bool(swap_state.get("consistent")))
                and (cur_conf >= 0.94 or (cur_conf >= 0.90 and (idx >= 2 or not has_close_contender)))
            ):
                break

        assessments = [res_pair for _, _, res_pair in evaluated]
        exact_matches = [item for item in evaluated if item[2]["verdict"] == "EXACT_MATCH"]
        uncertain_hits = [item for item in evaluated if item[2]["verdict"] == "UNCERTAIN"]

        chosen_item = None
        if exact_matches:
            # 有足够剧照支持的候选优先；单图候选容易因证据不足产生误判。
            with_previews = [item for item in exact_matches
                             if len(item[0].get("previews") or []) >= 2]
            if with_previews:
                exact_matches = with_previews
            exact_matches.sort(
                key=lambda item: (
                    1 if item[2]["auto_eligible"] else 0,
                    float(item[2]["confidence"]),
                    float(item[0].get("qwen_rerank_score") or 0.0) * 1.5
                    + float(item[0].get("fg_inliers") or 0) * 0.05
                    + float(item[0].get("face_similarity") or 0.0),
                ),
                reverse=True,
            )
            chosen_item = exact_matches[0]
        elif uncertain_hits:
            uncertain_hits.sort(
                key=lambda item: (
                    1 if item[2]["raw_is_same_shoot"] else 0,
                    float(item[2]["confidence"]),
                    _strong_cv_rescue_score(item[0]),
                ),
                reverse=True,
            )
            chosen_item = uncertain_hits[0]

        if chosen_item is not None:
            cand, pkg, chosen_res = chosen_item
            out = {
                "source": "vlm_judge",
                "judge_mode": "pairwise_1v1",
                "verdict": chosen_res["verdict"],
                "raw_verdict": "EXACT_MATCH" if chosen_res["raw_is_same_shoot"] else chosen_res["verdict"],
                "confidence": chosen_res["confidence"],
                "auto_eligible": chosen_res["auto_eligible"],
                "guardrail_triggered": chosen_res.get("guardrail_triggered"),
                "matched_candidate_index": chosen_res["index"],
                "matched_scene_id": cand.get("scene_id"),
                "matched_title": cand.get("title"),
                "target_face_visible": chosen_res["target_face_visible"],
                "unique_biometric_or_outfit_match": chosen_res["unique_biometric_or_outfit_match"],
                "studio_set_only_evidence": chosen_res["studio_set_only_evidence"],
                "confirmed_anchors": chosen_res["confirmed_anchors"],
                "reason": chosen_res["reason"],
                "assessments": assessments,
                "swap_check": chosen_res.get("swap_check"),
                "target_face_detected_cv": bool((pkg.get("face_meta") or {}).get("has_target_face")),
            }
        else:
            # Gate 3: 铁证防误杀保护 — VLM 全部拒答但底层 CV 有铁证时，严禁静默落入 NONE_MATCH
            best_rescue = max(
                evaluated,
                key=lambda item: _strong_cv_rescue_score(item[0]),
            )
            rescue_score = _strong_cv_rescue_score(best_rescue[0])
            if rescue_score > 0.0:
                rcand, rpkg, rres = best_rescue
                out = {
                    "source": "vlm_judge",
                "judge_mode": "pairwise_1v1",
                    "verdict": "UNCERTAIN",
                    "raw_verdict": "NONE_MATCH",
                    "confidence": round(min(0.88, max(0.60, float(rres.get("confidence") or 0.65))), 4),
                    "auto_eligible": False,
                    "guardrail_triggered": "cv_strong_evidence_anti_fn_override",
                    "matched_candidate_index": rres["index"],
                    "matched_scene_id": rcand.get("scene_id"),
                    "matched_title": rcand.get("title"),
                    "target_face_visible": any(x[2]["target_face_visible"] for x in evaluated),
                    "unique_biometric_or_outfit_match": True,
                    "studio_set_only_evidence": False,
                    "confirmed_anchors": [
                        f"CV铁证护栏救援(fg_inliers={rcand.get('fg_inliers')}, total_inliers={rcand.get('ransac_inliers')}, face={rcand.get('face_similarity')})"
                    ],
                    "reason": f"VLM保守拒绝但CV具备强物理铁证，触发Anti-FN护栏保留候选取待复核；原判: {rres.get('reason')}",
                    "assessments": assessments,
                    "target_face_detected_cv": bool((rpkg.get("face_meta") or {}).get("has_target_face")),
                }
            else:
                top_r = evaluated[0][2]
                out = {
                    "source": "vlm_judge",
                "judge_mode": "pairwise_1v1",
                    "verdict": "NONE_MATCH",
                    "raw_verdict": "NONE_MATCH",
                    "confidence": top_r["confidence"],
                    "auto_eligible": False,
                    "guardrail_triggered": None,
                    "matched_candidate_index": None,
                    "matched_scene_id": None,
                    "matched_title": None,
                    "target_face_visible": any(x[2]["target_face_visible"] for x in evaluated),
                    "unique_biometric_or_outfit_match": False,
                    "studio_set_only_evidence": False,
                    "confirmed_anchors": [],
                    "reason": top_r.get("reason") or "1v1逐一比对确认候选均不匹配",
                    "assessments": assessments,
                    "target_face_detected_cv": any(bool((x[1].get("face_meta") or {}).get("has_target_face")) for x in evaluated),
                }

        out["model"] = self.config.model
        out["provider"] = self.config.provider
        out["pairwise"] = True
        out["pairs_evaluated"] = len(evaluated)
        out["usage"] = {
            "prompt_tokens": total_prompt_tok,
            "completion_tokens": total_comp_tok,
            "swap_runs": swap_runs,
        }
        out["latency_s"] = round(total_latency, 2)

        if use_cache and self.cache is not None:
            self.cache.set(
                "candidate_judge_pairwise", self.config.model, PROMPT_VERSION, digest_key,
                out, usage=out["usage"], latency_s=total_latency,
            )
        return out

    def _judge_candidates_v14_court(
        self,
        *,
        task_id: str,
        frame_paths: list[str | Path],
        usable: list[dict[str, Any]],
        actor_hints: list[str] | None = None,
        watermarks: list[str] | None = None,
        use_cache: bool = True,
        force_refresh: bool = False,
        consistency_check: bool = False,
        user_notes: str | None = None,
    ) -> dict[str, Any]:
        """V14 深度 VLM 证据法庭（高清 2x2 双图 / 4x2 拼图 + 5 维法医核查 + 3 轮 Self-Consistency 共识 + Pairwise 对决）。"""
        import base64
        try:
            from .v14_vlm_court import (
                aggregate_self_consistency_votes,
                build_4x2_evidence_collage,
                build_hd_2x2_panel,
                build_pairwise_duel_prompt,
                build_v14_forensic_prompt,
                parse_pairwise_duel_verdict,
                parse_v14_forensic_verdict,
            )
        except ImportError:
            from v14_vlm_court import (  # type: ignore
                aggregate_self_consistency_votes,
                build_4x2_evidence_collage,
                build_hd_2x2_panel,
                build_pairwise_duel_prompt,
                build_v14_forensic_prompt,
                parse_pairwise_duel_verdict,
                parse_v14_forensic_verdict,
            )

        assert self.config is not None
        hd_multiview = bool(consistency_check or os.environ.get("V14_HD_MULTIVIEW", "0") == "1")
        cache_ver = "v14_court_v2_hd_sc" if hd_multiview else "v14_court_v1"
        q_frames = [str(resolve_path(p)) for p in frame_paths[:4]]
        cand_digests: list[str] = []
        for c in usable:
            previews = [str(resolve_path(p)) for p in (c.get("previews") or [])[:4]]
            cand_digests.append(f"{c.get('scene_id')}:{compute_files_digest(previews)}")
        digest_raw = "|".join([
            cache_ver,
            compute_files_digest(q_frames),
            "|".join(cand_digests),
            str(user_notes or "").strip(),
        ])
        digest_key = hashlib.sha256(digest_raw.encode("utf-8")).hexdigest()[:32]
        if use_cache and not force_refresh and self.cache is not None:
            cached = self.cache.get("candidate_judge_v14", self.config.model, cache_ver, digest_key)
            if cached is not None:
                return cached

        def _make_evidence_images(q_list: list[str], c_list: list[str], header_txt: str) -> list[dict[str, Any]]:
            if hd_multiview:
                q_jpg = build_hd_2x2_panel(q_list, header=f"QUERY TARGET ({task_id})")
                c_jpg = build_hd_2x2_panel(c_list, header=f"CANDIDATE: {header_txt}")
                return [
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(q_jpg).decode("ascii")}},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(c_jpg).decode("ascii")}},
                ]
            jpg_bytes = build_4x2_evidence_collage(q_list, c_list, metadata_header=header_txt)
            return [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(jpg_bytes).decode("ascii")}}]

        assessments: list[dict[str, Any]] = []
        evaluated: list[tuple[dict[str, Any], dict[str, Any], str]] = []
        total_prompt_tok = 0
        total_comp_tok = 0
        total_latency = 0.0
        hints_txt = ", ".join((actor_hints or [])[:6]) or "none"
        wm_txt = ", ".join((watermarks or [])[:4]) or "none"

        for idx, cand in enumerate(usable, 1):
            previews = [str(resolve_path(p)) for p in (cand.get("previews") or [])[:4]]
            if not previews:
                continue
            header = f"{cand.get('studio') or 'studio'} | {cand.get('title') or cand.get('scene_id') or ''} | wm={wm_txt}"
            img_blocks = _make_evidence_images(q_frames, previews, header)
            prompt = build_v14_forensic_prompt(
                {
                    "studio": cand.get("studio"),
                    "title": cand.get("title"),
                    "cast": cand.get("cast") or cand.get("actors") or actor_hints or [],
                    "date": cand.get("date"),
                },
                open_set_prior_pct=30,
            )
            if hd_multiview:
                prompt += "\n[Visual Layout] Image 1 = High-Res 2x2 Query Video Frames; Image 2 = High-Res 2x2 Candidate Scene Stills."
            if user_notes and user_notes.strip():
                prompt += f"\nInspector Notes (must respect): {user_notes.strip()[:400]}"
            prompt += f"\nTask={task_id} | ActorHints={hints_txt} | WatermarkOCR={wm_txt}"
            try:
                raw_json, usage, dt = self._chat_completion_json(
                    system_prompt="You are a forensic video-scene verification judge. Output STRICT JSON ONLY.",
                    user_content=[{"type": "text", "text": prompt}, *img_blocks],
                    temperature=0.1,
                )
                parsed = parse_v14_forensic_verdict(json.dumps(raw_json, ensure_ascii=False))
                total_prompt_tok += int((usage or {}).get("prompt_tokens") or 0)
                total_comp_tok += int((usage or {}).get("completion_tokens") or 0)
                total_latency += float(dt or 0.0)
            except Exception as exc:
                parsed = {
                    "ok": False,
                    "verdict": "UNCERTAIN",
                    "confidence": 0.0,
                    "auto_eligible": False,
                    "guardrail_triggered": f"v14_vlm_error:{str(exc)[:80]}",
                    "dimensions": {},
                    "counterfactual_contradictions": [],
                }

            # Self-Consistency 3 轮共识校验（35B 重判模式下对 EXACT_MATCH 或高置信候选做视角打乱 + 温度扰动复核）
            if consistency_check and parsed.get("ok") and (
                parsed.get("verdict") == "EXACT_MATCH" or (idx == 1 and float(parsed.get("confidence") or 0.0) >= 0.70)
            ):
                sc_votes = [parsed]
                q_variants = [list(reversed(q_frames)), q_frames[1:] + q_frames[:1]]
                for r_idx, (qv, temp_v) in enumerate(zip(q_variants, (0.15, 0.25)), 2):
                    try:
                        r_imgs = _make_evidence_images(qv, list(reversed(previews)) if r_idx == 2 else previews, header)
                        r_json, r_usage, r_dt = self._chat_completion_json(
                            system_prompt="You are an independent forensic verifier (Cross-Check Round). Output STRICT JSON ONLY.",
                            user_content=[{"type": "text", "text": prompt}, *r_imgs],
                            temperature=temp_v,
                        )
                        r_parsed = parse_v14_forensic_verdict(json.dumps(r_json, ensure_ascii=False))
                        sc_votes.append(r_parsed)
                        total_prompt_tok += int((r_usage or {}).get("prompt_tokens") or 0)
                        total_comp_tok += int((r_usage or {}).get("completion_tokens") or 0)
                        total_latency += float(r_dt or 0.0)
                    except Exception:
                        pass
                if len(sc_votes) >= 2:
                    agg = aggregate_self_consistency_votes(sc_votes, min_consensus=0.66)
                    parsed = {
                        **parsed,
                        "verdict": agg["verdict"],
                        "confidence": agg["confidence"],
                        "auto_eligible": agg["auto_eligible"],
                        "guardrail_triggered": agg.get("guardrail_triggered"),
                        "self_consistency": {
                            "vote_count": agg.get("vote_count"),
                            "votes": agg.get("votes"),
                            "consensus_ratio": agg.get("consensus_ratio"),
                        },
                    }

            parsed["index"] = idx
            parsed["scene_id"] = cand.get("scene_id")
            parsed["title"] = cand.get("title")
            assessments.append(parsed)
            evaluated.append((cand, parsed, ""))

        if not evaluated:
            return {"source": "vlm_skipped_no_previews", "verdict": "UNCERTAIN", "auto_eligible": False}

        exact_hits = [item for item in evaluated if item[1]["verdict"] == "EXACT_MATCH"]
        uncertain_hits = [item for item in evaluated if item[1]["verdict"] == "UNCERTAIN"]
        exact_hits.sort(key=lambda x: float(x[1]["confidence"]), reverse=True)
        uncertain_hits.sort(key=lambda x: float(x[1]["confidence"]), reverse=True)

        chosen_item = None
        duel_result: dict[str, Any] | None = None
        pool = exact_hits if exact_hits else uncertain_hits
        if len(pool) >= 2 and abs(float(pool[0][1]["confidence"]) - float(pool[1][1]["confidence"])) <= 0.12:
            cand_a, res_a, _ = pool[0]
            cand_b, res_b, _ = pool[1]
            duel_prompt = build_pairwise_duel_prompt(cand_a, cand_b)
            a_prevs = [str(resolve_path(p)) for p in (cand_a.get("previews") or [])[:4]]
            b_prevs = [str(resolve_path(p)) for p in (cand_b.get("previews") or [])[:4]]
            if hd_multiview:
                q_jpg = build_hd_2x2_panel(q_frames, header=f"QUERY ({task_id})")
                a_jpg = build_hd_2x2_panel(a_prevs, header=f"CANDIDATE A: {cand_a.get('scene_id')}")
                b_jpg = build_hd_2x2_panel(b_prevs, header=f"CANDIDATE B: {cand_b.get('scene_id')}")
                duel_imgs = [
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(q_jpg).decode("ascii")}},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(a_jpg).decode("ascii")}},
                    {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(b_jpg).decode("ascii")}},
                ]
                duel_prompt += "\n[Visual Layout] Image 1 = Query; Image 2 = Candidate A; Image 3 = Candidate B."
            else:
                duel_img = build_4x2_evidence_collage(
                    q_frames,
                    a_prevs[:2] + b_prevs[:2],
                    metadata_header=f"DUEL A={cand_a.get('scene_id')} vs B={cand_b.get('scene_id')}",
                )
                duel_imgs = [{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + base64.b64encode(duel_img).decode("ascii")}}]
            try:
                duel_json, d_usage, d_dt = self._chat_completion_json(
                    system_prompt="Compare Candidate A vs Candidate B. Output STRICT JSON ONLY.",
                    user_content=[{"type": "text", "text": duel_prompt}, *duel_imgs],
                    temperature=0.1,
                )
                total_prompt_tok += int((d_usage or {}).get("prompt_tokens") or 0)
                total_comp_tok += int((d_usage or {}).get("completion_tokens") or 0)
                total_latency += float(d_dt or 0.0)
                duel_result = parse_pairwise_duel_verdict(json.dumps(duel_json, ensure_ascii=False))
                winner = duel_result.get("winner") or "NEITHER"
                if winner == "B":
                    chosen_item = pool[1]
                elif winner == "A":
                    chosen_item = pool[0]
            except Exception:
                pass

        if chosen_item is None and pool:
            chosen_item = pool[0]

        if chosen_item is not None:
            cand, cres, _ = chosen_item
            out = {
                "source": "vlm_judge",
                "judge_mode": "v14_forensic_court_hd_sc" if hd_multiview else "v14_forensic_court",
                "verdict": cres["verdict"],
                "raw_verdict": cres["verdict"],
                "confidence": cres["confidence"],
                "auto_eligible": cres["auto_eligible"],
                "guardrail_triggered": cres.get("guardrail_triggered"),
                "matched_candidate_index": cres["index"],
                "matched_scene_id": cand.get("scene_id"),
                "matched_title": cand.get("title"),
                "dimensions": cres.get("dimensions"),
                "counterfactual_contradictions": cres.get("counterfactual_contradictions") or [],
                "self_consistency": cres.get("self_consistency"),
                "pairwise_duel": duel_result,
                "assessments": assessments,
                "open_set_out_of_catalog": False,
            }
        else:
            has_ooc = any(x[1]["verdict"] == "OUT_OF_CATALOG" for x in evaluated)
            top_res = evaluated[0][1]
            out = {
                "source": "vlm_judge",
                "judge_mode": "v14_forensic_court_hd_sc" if hd_multiview else "v14_forensic_court",
                "verdict": "NONE_MATCH",
                "raw_verdict": "OUT_OF_CATALOG" if has_ooc else "REJECTED",
                "confidence": top_res["confidence"],
                "auto_eligible": False,
                "guardrail_triggered": top_res.get("guardrail_triggered"),
                "matched_candidate_index": None,
                "matched_scene_id": None,
                "matched_title": None,
                "pairwise_duel": duel_result,
                "assessments": assessments,
                "open_set_out_of_catalog": has_ooc,
            }

        out["model"] = self.config.model
        out["provider"] = self.config.provider
        out["pairwise"] = True
        out["hd_multiview"] = hd_multiview
        out["pairs_evaluated"] = len(evaluated)
        out["usage"] = {"prompt_tokens": total_prompt_tok, "completion_tokens": total_comp_tok}
        out["latency_s"] = round(total_latency, 2)
        if use_cache and self.cache is not None:
            self.cache.set(
                "candidate_judge_v14", self.config.model, cache_ver, digest_key,
                out, usage=out["usage"], latency_s=total_latency,
            )
        return out

    def judge_candidates(
        self,
        *,
        task_id: str,
        frame_paths: list[str | Path],
        candidates: list[dict[str, Any]],
        max_candidates: int = 5,
        actor_hints: list[str] | None = None,
        watermarks: list[str] | None = None,
        use_cache: bool = True,
        force_refresh: bool = False,
        consistency_check: bool = True,
        auto_confidence_threshold: float = 0.90,
        pairwise: bool | None = None,
        user_notes: str | None = None,
    ) -> dict[str, Any]:
        """对单个任务（或合集分段）的 Top-K 候选进行多维视觉取证裁决（本地模型默认启用 1v1 Pairwise；VLM_PROFILE=v14 启用 4x2 法医法庭）。"""
        if self.config is None:
            return {"source": "vlm_disabled", "verdict": "UNCERTAIN", "auto_eligible": False}

        usable = [c for c in candidates if c.get("previews")][:max_candidates]
        if not frame_paths or not usable:
            return {"source": "vlm_skipped_empty", "verdict": "UNCERTAIN", "auto_eligible": False}

        vlm_profile = (os.environ.get("VLM_PROFILE") or "v13").strip().lower()
        if vlm_profile == "v14":
            return self._judge_candidates_v14_court(
                task_id=task_id,
                frame_paths=frame_paths,
                usable=usable,
                actor_hints=actor_hints,
                watermarks=watermarks,
                use_cache=use_cache,
                force_refresh=force_refresh,
                consistency_check=consistency_check,
                user_notes=user_notes,
            )

        use_pairwise = pairwise if pairwise is not None else (self.config.provider == "local")
        if use_pairwise:
            return self._judge_candidates_pairwise(
                task_id=task_id,
                frame_paths=frame_paths,
                usable=usable,
                actor_hints=actor_hints,
                watermarks=watermarks,
                use_cache=use_cache,
                force_refresh=force_refresh,
                consistency_check=consistency_check,
                auto_confidence_threshold=auto_confidence_threshold,
                user_notes=user_notes,
            )

        target_b64, target_meta = build_evidence_collage(
            frame_paths, "Target", max_frames=4, include_face_crops=True
        )
        if not target_b64:
            return {"source": "vlm_skipped_no_frames", "verdict": "UNCERTAIN", "auto_eligible": False}

        cand_collages: list[tuple[dict[str, Any], str, dict[str, Any]]] = []
        for idx, cand in enumerate(usable, 1):
            previews = cand.get("previews") or []
            b64, cmeta = build_evidence_collage(
                previews, f"Cand{idx}", max_frames=4, include_face_crops=True
            )
            if b64:
                cand_collages.append((cand, b64, cmeta))

        if not cand_collages:
            return {"source": "vlm_skipped_no_previews", "verdict": "UNCERTAIN", "auto_eligible": False}

        digest_parts = [
            f"target:{target_meta['digest']}",
            "|".join(f"{c['scene_id']}:{m['digest']}" for c, _, m in cand_collages),
            f"consistency:{int(bool(consistency_check))}",
            f"thresh:{auto_confidence_threshold:.2f}",
        ]
        if user_notes and user_notes.strip():
            digest_parts.append(f"user_notes:{user_notes.strip()}")
        input_digest = compute_files_digest([]) + "|" + "|".join(digest_parts)
        import hashlib
        digest_key = hashlib.sha256("|".join(digest_parts).encode("utf-8")).hexdigest()[:32]

        if use_cache and not force_refresh and self.cache is not None:
            cached = self.cache.get("candidate_judge", self.config.model, PROMPT_VERSION, digest_key)
            if cached is not None:
                return cached

        def _invoke_with_order(ordered: list[tuple[dict[str, Any], str, dict[str, Any]]]) -> tuple[dict[str, Any], dict[str, Any], float]:
            hints_txt = ", ".join((actor_hints or [])[:6]) or "无"
            wm_txt = ", ".join((watermarks or [])[:4]) or "无"
            notes_txt = (
                f"\n【人工质检历史备注与疑点提示】：\n{user_notes.strip()}。\n"
                f"请在比对时重点核验上述疑点特征，若候选与用户确凿指出的特征冲突，严禁确认！\n"
            ) if user_notes and user_notes.strip() else ""
            content: list[dict[str, Any]] = [
                {
                    "type": "text",
                    "text": (
                        f"任务 {task_id}（仅供参考的弱文本线索：演员={hints_txt}，OCR水印={wm_txt}；"
                        f"注意外部线索常有噪声，务必以画面真实视觉特征为准！）。\n"
                        f"{notes_txt}"
                        f"【目标视频取证拼图】（含全景帧与 Face 特写）："
                    ),
                },
                {"type": "image_url", "image_url": {"url": target_b64}},
            ]
            ordered_cands: list[dict[str, Any]] = []
            for i, (cand, b64, _) in enumerate(ordered, 1):
                ordered_cands.append(cand)
                content.append({
                    "type": "text",
                    "text": f"【候选 {i}】scene_id={cand.get('scene_id')} | studio={cand.get('studio')} | title={cand.get('title')}：",
                })
                content.append({"type": "image_url", "image_url": {"url": b64}})

            raw_json, usage, latency_s = self._chat_completion_json(
                system_prompt=CANDIDATE_JUDGE_SYSTEM_PROMPT,
                user_content=content,
            )
            norm = _normalize_candidate_judgment(
                raw_json, ordered_cands, auto_confidence_threshold=auto_confidence_threshold
            )
            return norm, usage, latency_s

        primary, usage, latency_s = _invoke_with_order(cand_collages)

        # Swap-Order 自一致性复核：当通过门槛但属于临界置信 (< 0.94) 或未见正脸时，倒序再问一次防偏置
        if (
            consistency_check
            and primary.get("auto_eligible")
            and len(cand_collages) >= 2
            and (float(primary.get("confidence") or 0.0) < 0.94 or not primary.get("target_face_visible"))
        ):
            reversed_order = list(reversed(cand_collages))
            try:
                secondary, usage2, latency2 = _invoke_with_order(reversed_order)
                latency_s += latency2
                usage = {
                    "prompt_tokens": int(usage.get("prompt_tokens", 0)) + int(usage2.get("prompt_tokens", 0)),
                    "completion_tokens": int(usage.get("completion_tokens", 0)) + int(usage2.get("completion_tokens", 0)),
                    "swap_verified": True,
                }
                if (
                    secondary.get("verdict") != "EXACT_MATCH"
                    or secondary.get("matched_scene_id") != primary.get("matched_scene_id")
                ):
                    primary["auto_eligible"] = False
                    primary["verdict"] = "UNCERTAIN"
                    primary["guardrail_triggered"] = "swap_order_consistency_mismatch"
                    primary["swap_check"] = {
                        "consistent": False,
                        "secondary_verdict": secondary.get("verdict"),
                        "secondary_scene_id": secondary.get("matched_scene_id"),
                    }
                else:
                    primary["swap_check"] = {"consistent": True}
            except Exception as exc:
                primary["auto_eligible"] = False
                primary["verdict"] = "UNCERTAIN"
                primary["guardrail_triggered"] = f"swap_order_error:{type(exc).__name__}"

        primary["model"] = self.config.model
        primary["provider"] = self.config.provider
        primary["target_face_detected_cv"] = bool(target_meta.get("has_detected_face"))
        primary["usage"] = usage
        primary["latency_s"] = round(latency_s, 2)

        if use_cache and self.cache is not None:
            self.cache.set(
                "candidate_judge", self.config.model, PROMPT_VERSION, digest_key,
                primary, usage=usage, latency_s=latency_s,
            )
        return primary

    def judge_compilation_split(
        self,
        frame_a: str | Path,
        frame_b: str | Path,
        seconds_a: float,
        seconds_b: float,
        *,
        use_cache: bool = True,
    ) -> dict[str, Any]:
        """判定两帧之间是否发生跨影片剪辑切分（CONTINUE vs SPLIT_HERE）。"""
        if self.config is None:
            return {"is_same_scene": True, "action": "CONTINUE", "confidence": 0.5, "reason": "vlm_disabled"}

        b64, meta = build_boundary_collage(frame_a, frame_b, seconds_a, seconds_b)
        if not b64:
            return {"is_same_scene": True, "action": "CONTINUE", "confidence": 0.5, "reason": "missing_frame"}

        digest_key = meta["digest"]
        if use_cache and self.cache is not None:
            cached = self.cache.get("boundary_split", self.config.model, PROMPT_VERSION, digest_key)
            if cached is not None:
                return cached

        content: list[dict[str, Any]] = [
            {
                "type": "text",
                "text": f"请判断图 A（{seconds_a:.1f}s）与图 B（{seconds_b:.1f}s）是否属于同一部连续拍摄影片：",
            },
            {"type": "image_url", "image_url": {"url": b64}},
        ]
        raw_json, usage, latency_s = self._chat_completion_json(
            system_prompt=BOUNDARY_SPLIT_SYSTEM_PROMPT,
            user_content=content,
        )
        action = str(raw_json.get("action") or "CONTINUE").strip().upper()
        if action not in {"CONTINUE", "SPLIT_HERE"}:
            action = "SPLIT_HERE" if _to_bool(raw_json.get("is_same_scene"), True) is False else "CONTINUE"
        is_same = action == "CONTINUE"
        result = {
            "is_same_scene": is_same,
            "action": action,
            "confidence": round(_to_float(raw_json.get("confidence"), 0.8), 4),
            "estimated_split_point": round((float(seconds_a) + float(seconds_b)) / 2.0, 2),
            "fatal_conflicts": [str(x).strip() for x in (raw_json.get("fatal_conflicts") or []) if str(x).strip()],
            "reason": str(raw_json.get("reason") or "").strip(),
            "model": self.config.model,
        }
        if use_cache and self.cache is not None:
            self.cache.set("boundary_split", self.config.model, PROMPT_VERSION, digest_key, result, usage=usage, latency_s=latency_s)
        return result

    def judge_provenance(
        self,
        *,
        task_id: str,
        frame_paths: list[str | Path],
        watermarks: list[str] | None = None,
        actor_hints: list[str] | None = None,
        bg_match: dict[str, Any] | None = None,
        use_cache: bool = True,
    ) -> dict[str, Any]:
        """对未在本地精确匹配的视频执行三维来源归属诊断（本地厂牌风格 vs 外部商业厂牌 vs 业余/零碎）。"""
        if self.config is None or not frame_paths:
            return {"provenance_class": None, "reason": "vlm_disabled_or_no_frames"}

        chosen = _select_hd_paths(frame_paths, limit=4) if "_select_hd_paths" in globals() else []
        if not chosen:
            for fp in frame_paths[:4]:
                p = resolve_path(fp)
                if p.exists():
                    chosen.append(p)
        if not chosen:
            return {"provenance_class": None, "reason": "no_existing_frames"}

        digest_key = hashlib.sha256(
            f"prov|{compute_files_digest(chosen)}|{','.join(watermarks or [])}|{json.dumps(bg_match or {}, sort_keys=True)}".encode("utf-8")
        ).hexdigest()[:32]
        if use_cache and self.cache is not None:
            cached = self.cache.get("provenance_probe", self.config.model, PROMPT_VERSION, digest_key)
            if cached is not None:
                return cached

        sys_prompt = (
            "你是专业成人影片来源取证分析专家。请根据给定视频截图判断其拍摄归属类型，严格输出 JSON：\n"
            "{\n"
            '  "provenance_class": "suspected_local_studio" | "external_commercial_studio" | "amateur_or_miscellaneous",\n'
            '  "sub_class": "catalog_gap" | "external_studio" | "amateur_creator" | "miscellaneous_fragment",\n'
            '  "detected_studio": "具体厂牌名或平台名（如 PervCity/TrueAnal/Blacked/Vixen/Brazzers/OnlyFans/Fansly，未知填 null）",\n'
            '  "confidence": 0.0到1.0,\n'
            '  "visual_cues": ["简短证据条目1", "简短证据条目2"],\n'
            '  "reason": "一句话中文诊断"\n'
            "}\n"
            "判断标准：\n"
            "- suspected_local_studio：画面呈现 Mike Adriano 生态圈厂牌（TrueAnal/Swallowed/Nympho/AllAnal/AnalOnly/PervCity/Evil Angel/BangBros/DirtyAuditions/Jules Jordan）的典型 POV/肛交特写机位、布光或固定房间陈设。\n"
            "- external_commercial_studio：专业多机位棚拍商业制作，带其它商业厂牌水印/制片质感（如 Blacked/Tushy/Vixen/Deeper/Slayed/Brazzers/RealityKings/Mofos/Twistys/TeamSkeet/NaughtyAmerica/Kink/Dorcel/Private/Hustler 等）。\n"
            "- amateur_or_miscellaneous：非专业商业制作，进一步区分 amateur_creator（OnlyFans/Fansly/ManyVids 等个人创作者、手机竖屏自拍、手持晃动、自然光家居环境）或 miscellaneous_fragment（多格拼图 Collage、数秒极短循环片段、二次字幕/表情包混剪、低清无源杂片）。"
        )
        content: list[dict[str, Any]] = [{
            "type": "text",
            "text": (
                f"任务 {task_id}：OCR线索={', '.join(watermarks or []) or '无'}；"
                f"文本演员线索={', '.join(actor_hints or []) or '无'}；"
                f"背景指纹={json.dumps(bg_match, ensure_ascii=False) if bg_match else '无'}。"
            ),
        }]
        from .evidence_collage import _render_hd_frame_b64
        for idx, p in enumerate(chosen, 1):
            b64 = _render_hd_frame_b64(p, tag=f"Frame#{idx}", max_side=896, jpeg_quality=88)
            if b64:
                content.append({"type": "image_url", "image_url": {"url": b64}})

        raw_json, usage, dt = self._chat_completion_json(system_prompt=sys_prompt, user_content=content)
        pclass = str(raw_json.get("provenance_class") or "amateur_or_miscellaneous").strip()
        if pclass not in {"suspected_local_studio", "external_commercial_studio", "amateur_or_miscellaneous"}:
            pclass = "amateur_or_miscellaneous"
        sub = str(raw_json.get("sub_class") or "").strip() or (
            "catalog_gap" if pclass == "suspected_local_studio"
            else ("external_studio" if pclass == "external_commercial_studio" else "amateur_creator")
        )
        res = {
            "provenance_class": pclass,
            "sub_class": sub,
            "detected_studio": raw_json.get("detected_studio") or None,
            "confidence": round(_to_float(raw_json.get("confidence"), 0.7), 4),
            "visual_cues": [str(x).strip() for x in (raw_json.get("visual_cues") or []) if str(x).strip()][:6],
            "reason": str(raw_json.get("reason") or "").strip(),
            "model": self.config.model,
        }
        if use_cache and self.cache is not None:
            self.cache.set("provenance_probe", self.config.model, PROMPT_VERSION, digest_key, res, usage=usage, latency_s=dt)
        return res


def should_escalate_to_heavy_vlm(vlm_res: dict[str, Any] | None, entry: dict[str, Any]) -> tuple[bool, str]:
    """判定 9B 初筛结果是否需要唤醒 35B-Heretic 进行重型级联终审。"""
    if not vlm_res or vlm_res.get("source") in {"vlm_error", "vlm_disabled", "vlm_skipped_empty"}:
        return True, "vlm_missing_or_error"
    verdict = str(vlm_res.get("verdict") or "").upper()
    conf = float(vlm_res.get("confidence") or 0.0)
    guardrail = str(vlm_res.get("guardrail_triggered") or "").strip()

    if guardrail:
        return True, f"guardrail:{guardrail}"
    if verdict in {"NONE_MATCH", "UNCERTAIN", "REJECTED"}:
        return True, f"verdict:{verdict}"
    if 0.65 <= conf <= 0.92:
        return True, f"borderline_conf:{conf:.2f}"

    best = entry.get("best") or {}
    cv_strong = (
        float(best.get("face_similarity") or 0.0) >= 0.45
        or int(best.get("fg_inliers") or 0) >= 12
        or float(best.get("qwen_rerank_score") or 0.0) >= 0.65
    )
    if cv_strong and verdict != "EXACT_MATCH":
        return True, "cv_vlm_conflict"
    if verdict == "EXACT_MATCH" and not bool(vlm_res.get("auto_eligible")):
        return True, "not_auto_eligible"
    return False, ""


_DEFAULT_CLIENT: VLMJudgeClient | None = None
_CLIENT_LOCK = threading.Lock()


def get_vlm_judge_client(
    *,
    provider: str | None = None,
    model: str | None = None,
    tier: str = "standard",
) -> VLMJudgeClient:
    global _DEFAULT_CLIENT
    if provider is not None or model is not None or tier != "standard":
        cfg = resolve_vlm_config(provider=provider, model=model)
        return VLMJudgeClient(config=cfg, tier=tier)
    with _CLIENT_LOCK:
        if _DEFAULT_CLIENT is None:
            _DEFAULT_CLIENT = VLMJudgeClient()
        return _DEFAULT_CLIENT
