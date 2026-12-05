#!/usr/bin/env python3
"""V4 本地跨模态视觉召回与精排引擎（基于 Qwen3-VL-Embedding-2B 与 Qwen3-VL-Reranker-2B）。

核心职责：
1. 使用通用 VLM 表征 `Qwen/Qwen3-VL-Embedding-2B`（2048 维 L2 归一化向量）替换旧版电商微调模型
   `marqo-fashionSigLIP`（768 维），全面捕捉人物长相、服装/纹身、动作构图与室内陈设细节；
2. 使用 Cross-Encoder `Qwen/Qwen3-VL-Reranker-2B` 对粗排 Top-25 候选场次做跨注意力精细交叉重排；
3. 针对 RTX 4060 8GB 显存做严格互斥调度：Embedding (~4.06 GB) 与 Reranker (~4.06 GB) 自动互斥加载，
   并在移交阶段 3 `llama-server.exe` 前通过 `unload_qwen_vl_models()` 彻底清空 PyTorch CUDA 显存。
"""
from __future__ import annotations

import gc
import json
import math
import os
import threading
from pathlib import Path
from typing import Any, Sequence

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_EMBED_DIR = Path(os.environ.get("V4_QWEN_EMBED_MODEL") or r"D:\models\qwen3-vl-embedding-2b")
DEFAULT_RERANK_DIR = Path(os.environ.get("V4_QWEN_RERANK_MODEL") or r"D:\models\qwen3-vl-reranker-2b")
DEFAULT_V4_INDEX_BIN = ROOT / "data" / "visual" / "mike_v4_qwen_index.bin"
DEFAULT_V4_INDEX_JSON = ROOT / "data" / "visual" / "mike_v4_qwen_index.json"

IMAGE_FACTOR = 32  # patch_size(16) * spatial_merge_size(2)
DEFAULT_EMBED_MAX_PIXELS = 448 * IMAGE_FACTOR * IMAGE_FACTOR   # ~448 tokens (约 800x576)
DEFAULT_RERANK_MAX_PIXELS = 320 * IMAGE_FACTOR * IMAGE_FACTOR  # ~320 tokens (高速高精平衡)
MIN_PIXELS = 4 * IMAGE_FACTOR * IMAGE_FACTOR

DEFAULT_EMBED_INSTRUCTION = (
    "Represent this video frame or official scene still for exact same-shoot visual matching, "
    "focusing on performer identity, outfits, tattoos, body pose, lighting, and room furniture."
)
DEFAULT_RERANK_INSTRUCTION = (
    "Given a query frame from a short video clip and a candidate official scene still, "
    "judge whether they come from the exact same filming shoot based on the same performer(s), "
    "clothing/lingerie, tattoos/accessories, lighting, and camera set."
)

_MODEL_LOCK = threading.Lock()
_EMBED_MODEL = None
_EMBED_PROCESSOR = None
_RERANK_MODEL = None
_RERANK_PROCESSOR = None
_RERANK_LINEAR = None

_V4_INDEX_MATRIX = None
_V4_INDEX_ITEMS = None
_V4_INDEX_SIG: tuple[int, int] | None = None


def _resolve_path(path: str | Path) -> Path:
    p = Path(path)
    return p if p.is_absolute() else (ROOT / p)


def _smart_resize_pil(
    img_or_path: str | Path | Image.Image,
    *,
    min_pixels: int = MIN_PIXELS,
    max_pixels: int = DEFAULT_EMBED_MAX_PIXELS,
) -> Image.Image:
    """按 Qwen3-VL 32px 网格对齐并限制像素上限，避免 OOM 并保留面部与细节纹理。"""
    if isinstance(img_or_path, (str, Path)):
        img = Image.open(_resolve_path(img_or_path)).convert("RGB")
    else:
        img = img_or_path.convert("RGB")

    w, h = img.size
    if w <= 0 or h <= 0:
        return img.resize((IMAGE_FACTOR, IMAGE_FACTOR), Image.Resampling.BICUBIC)

    # 限制极端长宽比（<= 100）
    if max(h, w) / max(1, min(h, w)) > 100:
        if w > h:
            w = h * 100
        else:
            h = w * 100
        img = img.resize((max(IMAGE_FACTOR, int(w)), max(IMAGE_FACTOR, int(h))), Image.Resampling.BICUBIC)
        w, h = img.size

    h_bar = max(IMAGE_FACTOR, int(round(h / IMAGE_FACTOR)) * IMAGE_FACTOR)
    w_bar = max(IMAGE_FACTOR, int(round(w / IMAGE_FACTOR)) * IMAGE_FACTOR)

    if h_bar * w_bar > max_pixels:
        beta = math.sqrt((h * w) / float(max_pixels))
        h_bar = max(IMAGE_FACTOR, int(math.floor(h / beta / IMAGE_FACTOR)) * IMAGE_FACTOR)
        w_bar = max(IMAGE_FACTOR, int(math.floor(w / beta / IMAGE_FACTOR)) * IMAGE_FACTOR)
    elif h_bar * w_bar < min_pixels:
        beta = math.sqrt(float(min_pixels) / max(1.0, float(h * w)))
        h_bar = int(math.ceil(h * beta / IMAGE_FACTOR)) * IMAGE_FACTOR
        w_bar = int(math.ceil(w * beta / IMAGE_FACTOR)) * IMAGE_FACTOR

    if (w_bar, h_bar) != img.size:
        img = img.resize((w_bar, h_bar), Image.Resampling.BICUBIC)
    return img


def unload_embedder() -> None:
    """释放 Qwen3-VL-Embedding 模型显存。"""
    global _EMBED_MODEL, _EMBED_PROCESSOR
    changed = _EMBED_MODEL is not None or _EMBED_PROCESSOR is not None
    _EMBED_MODEL = None
    _EMBED_PROCESSOR = None
    if changed:
        gc.collect()
        if torch.cuda.is_available():
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass


def unload_reranker() -> None:
    """释放 Qwen3-VL-Reranker 模型显存。"""
    global _RERANK_MODEL, _RERANK_PROCESSOR, _RERANK_LINEAR
    changed = _RERANK_MODEL is not None or _RERANK_PROCESSOR is not None or _RERANK_LINEAR is not None
    _RERANK_MODEL = None
    _RERANK_PROCESSOR = None
    _RERANK_LINEAR = None
    if changed:
        gc.collect()
        if torch.cuda.is_available():
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass


def unload_auxiliary_vision_models() -> None:
    """释放 LoFTR / SegFormer / U2Net / InsightFace 等辅助 CUDA 显存。"""
    for mod_name, fn_name in (
        ("lightglue_matcher", "unload_loftr_matcher"),
        ("scene_decoupler", "unload_segmenters"),
        ("visual_identity", "unload_face_app"),
        ("onnx_runtime", "clear_shared_face_apps"),
    ):
        try:
            try:
                mod = __import__(f"lib.{mod_name}", fromlist=[fn_name])
            except Exception:
                mod = __import__(mod_name, fromlist=[fn_name])
            fn = getattr(mod, fn_name, None)
            if fn is not None:
                fn()
        except Exception:
            pass
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass


def unload_qwen_vl_models(*, also_unload_loftr: bool = True) -> None:
    """释放全部本地 Qwen3-VL 检索模型（及辅助视觉模型）显存，为本地 VLM 腾出 RTX 4060。"""
    with _MODEL_LOCK:
        unload_embedder()
        unload_reranker()
        if also_unload_loftr:
            unload_auxiliary_vision_models()
        gc.collect()
        if torch.cuda.is_available():
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass


def get_qwen_embed_cache_version(model_dir: str | Path | None = None) -> str:
    """按当前 Qwen3-VL-Embedding 模型尺寸返回独立缓存版本，避免 2B 与 8B 向量混用。"""
    d = Path(model_dir or DEFAULT_EMBED_DIR)
    return "8b_bf16_v1" if "8b" in d.name.lower() else "2b_bf16_v1"


def is_qwen_embed_available(model_dir: str | Path | None = None) -> bool:
    d = Path(model_dir or DEFAULT_EMBED_DIR)
    return (d / "config.json").exists() and (
        (d / "model.safetensors").exists() or (d / "model.safetensors.index.json").exists()
    )


def is_qwen_rerank_available(model_dir: str | Path | None = None) -> bool:
    d = Path(model_dir or DEFAULT_RERANK_DIR)
    return (d / "config.json").exists() and (
        (d / "model.safetensors").exists() or (d / "model.safetensors.index.json").exists()
    )


def _get_embedder(model_dir: str | Path | None = None):
    """懒加载 Qwen3-VL-Embedding（2B 全显存 / 8B 自动 6GiB VRAM + 18GiB CPU 分层加载，避免 8GB 显存溢出）。"""
    global _EMBED_MODEL, _EMBED_PROCESSOR
    with _MODEL_LOCK:
        if _EMBED_MODEL is not None and _EMBED_PROCESSOR is not None:
            return _EMBED_MODEL, _EMBED_PROCESSOR

        unload_reranker()
        try:
            try:
                from .local_vlm_server import stop_local_vlm_server
            except ImportError:
                from local_vlm_server import stop_local_vlm_server  # type: ignore
            stop_local_vlm_server()
        except Exception:
            pass
        target_dir = Path(model_dir or DEFAULT_EMBED_DIR)
        if not target_dir.exists():
            raise FileNotFoundError(f"Qwen3-VL-Embedding 目录不存在: {target_dir}")

        from transformers import AutoProcessor, Qwen3VLForConditionalGeneration

        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        dtype = torch.bfloat16 if device.type == "cuda" else torch.float32
        is_8b = "8b" in target_dir.name.lower()
        if is_8b and device.type == "cuda":
            lm = Qwen3VLForConditionalGeneration.from_pretrained(
                str(target_dir),
                dtype=dtype,
                device_map="auto",
                max_memory={0: "6GiB", "cpu": "18GiB"},
                local_files_only=True,
            )
            backbone = lm.model.eval()
        else:
            lm = Qwen3VLForConditionalGeneration.from_pretrained(
                str(target_dir),
                dtype=dtype,
                local_files_only=True,
            )
            backbone = lm.model.to(device).eval()
        del lm
        processor = AutoProcessor.from_pretrained(
            str(target_dir),
            padding_side="right",
            local_files_only=True,
        )
        _EMBED_MODEL = backbone
        _EMBED_PROCESSOR = processor
        return _EMBED_MODEL, _EMBED_PROCESSOR


def _get_reranker(model_dir: str | Path | None = None):
    """懒加载 Qwen3-VL-Reranker-2B（加载前清空 Embedder、LoFTR 与 ONNX 会话避免 8GB 显存溢出）。"""
    global _RERANK_MODEL, _RERANK_PROCESSOR, _RERANK_LINEAR
    with _MODEL_LOCK:
        if _RERANK_MODEL is not None and _RERANK_PROCESSOR is not None and _RERANK_LINEAR is not None:
            return _RERANK_MODEL, _RERANK_PROCESSOR, _RERANK_LINEAR

        unload_embedder()
        unload_auxiliary_vision_models()
        try:
            try:
                from .local_vlm_server import stop_local_vlm_server
            except ImportError:
                from local_vlm_server import stop_local_vlm_server  # type: ignore
            stop_local_vlm_server()
        except Exception:
            pass
        target_dir = Path(model_dir or DEFAULT_RERANK_DIR)
        if not target_dir.exists():
            raise FileNotFoundError(f"Qwen3-VL-Reranker 目录不存在: {target_dir}")

        from transformers import AutoProcessor, Qwen3VLForConditionalGeneration

        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        dtype = torch.bfloat16 if device.type == "cuda" else torch.float32
        is_8b = "8b" in target_dir.name.lower()
        if is_8b and device.type == "cuda":
            lm = Qwen3VLForConditionalGeneration.from_pretrained(
                str(target_dir),
                dtype=dtype,
                device_map="auto",
                max_memory={0: "6GiB", "cpu": "18GiB"},
                local_files_only=True,
            )
        else:
            lm = Qwen3VLForConditionalGeneration.from_pretrained(
                str(target_dir),
                dtype=dtype,
                local_files_only=True,
            )
        processor = AutoProcessor.from_pretrained(
            str(target_dir),
            padding_side="left",
            local_files_only=True,
        )
        logit_cfg_path = target_dir / "1_LogitScore" / "config.json"
        if logit_cfg_path.exists():
            logit_cfg = json.loads(logit_cfg_path.read_text(encoding="utf-8"))
            true_id = int(logit_cfg.get("true_token_id", 9693))
            false_id = int(logit_cfg.get("false_token_id", 2152))
        else:
            vocab = processor.tokenizer.get_vocab()
            true_id = int(vocab["yes"])
            false_id = int(vocab["no"])

        head_dev = lm.lm_head.weight.device if is_8b else device
        weight_diff = (lm.lm_head.weight.data[true_id] - lm.lm_head.weight.data[false_id]).detach().to(
            device=head_dev, dtype=dtype
        )
        backbone = lm.model.eval() if (is_8b and device.type == "cuda") else lm.model.to(device).eval()
        del lm
        if device.type == "cuda":
            torch.cuda.empty_cache()

        _RERANK_MODEL = backbone
        _RERANK_PROCESSOR = processor
        _RERANK_LINEAR = weight_diff
        return _RERANK_MODEL, _RERANK_PROCESSOR, _RERANK_LINEAR


def _pooling_last(hidden_state: torch.Tensor, attention_mask: torch.Tensor) -> torch.Tensor:
    flipped = attention_mask.flip(dims=[1])
    last_one = flipped.argmax(dim=1)
    col = attention_mask.shape[1] - last_one - 1
    row = torch.arange(hidden_state.shape[0], device=hidden_state.device)
    return hidden_state[row, col]


def extract_qwen_embeddings_batch(
    images: Sequence[str | Path | Image.Image],
    *,
    instruction: str | None = None,
    max_pixels: int = DEFAULT_EMBED_MAX_PIXELS,
    model_dir: str | Path | None = None,
) -> list[np.ndarray | None]:
    """批量提取 2048 维 L2 归一化图像特征向量。"""
    if not images:
        return []
    backbone, processor = _get_embedder(model_dir=model_dir)
    inst = (instruction or DEFAULT_EMBED_INSTRUCTION).strip()
    if not inst.endswith((".", "!", "?")):
        inst += "."

    pil_list: list[Image.Image] = []
    valid_indices: list[int] = []
    results: list[np.ndarray | None] = [None] * len(images)

    for idx, item in enumerate(images):
        try:
            pil = _smart_resize_pil(item, max_pixels=max_pixels)
            pil_list.append(pil)
            valid_indices.append(idx)
        except Exception:
            results[idx] = None

    if not pil_list:
        return results

    conversations = [
        [
            {"role": "system", "content": [{"type": "text", "text": inst}]},
            {"role": "user", "content": [{"type": "image", "image": pil}]},
        ]
        for pil in pil_list
    ]
    texts = processor.apply_chat_template(conversations, tokenize=False, add_generation_prompt=True)
    inputs = processor(
        text=texts,
        images=pil_list,
        padding=True,
        truncation=False,
        do_resize=False,
        return_tensors="pt",
    )
    device = next(backbone.parameters()).device
    inputs = {k: v.to(device) if isinstance(v, torch.Tensor) else v for k, v in inputs.items()}

    with torch.no_grad():
        outputs = backbone(**inputs)
        pooled = _pooling_last(outputs.last_hidden_state, inputs["attention_mask"])
        normed = F.normalize(pooled.float(), p=2, dim=-1).cpu().numpy().astype(np.float32)

    for pos, orig_idx in enumerate(valid_indices):
        results[orig_idx] = normed[pos]
    return results


def extract_qwen_embedding(
    img_path_or_pil: str | Path | Image.Image,
    *,
    instruction: str | None = None,
    max_pixels: int = DEFAULT_EMBED_MAX_PIXELS,
    model_dir: str | Path | None = None,
) -> np.ndarray | None:
    """提取单张图片的 2048 维 Qwen3-VL 视觉向量。"""
    batch_res = extract_qwen_embeddings_batch(
        [img_path_or_pil],
        instruction=instruction,
        max_pixels=max_pixels,
        model_dir=model_dir,
    )
    return batch_res[0] if batch_res else None


def load_v4_visual_index(
    bin_path: Path = DEFAULT_V4_INDEX_BIN,
    json_path: Path = DEFAULT_V4_INDEX_JSON,
):
    """零拷贝内存映射加载 V4 Qwen3-VL 视觉索引（文件更新后自动重载）。"""
    global _V4_INDEX_MATRIX, _V4_INDEX_ITEMS, _V4_INDEX_SIG
    if not bin_path.exists() or not json_path.exists():
        return None, None
    stat = bin_path.stat()
    sig = (int(stat.st_mtime_ns), int(stat.st_size))
    if _V4_INDEX_MATRIX is not None and _V4_INDEX_ITEMS is not None and _V4_INDEX_SIG == sig:
        return _V4_INDEX_MATRIX, _V4_INDEX_ITEMS

    meta = json.loads(json_path.read_text(encoding="utf-8"))
    items = meta.get("items", [])
    count = len(items)
    dim = int(meta.get("dim", 2048))
    if count <= 0 or dim <= 0:
        return None, None
    matrix = np.memmap(str(bin_path), dtype=np.float32, mode="r", shape=(count, dim))
    _V4_INDEX_MATRIX = matrix
    _V4_INDEX_ITEMS = items
    _V4_INDEX_SIG = sig
    return _V4_INDEX_MATRIX, _V4_INDEX_ITEMS


def search_v4_visual_index(
    query_vector_or_paths: np.ndarray | str | Path | Sequence[str | Path | Image.Image],
    *,
    top_k: int = 30,
    studio_filter: str | list[str] | set[str] | None = None,
    bin_path: Path = DEFAULT_V4_INDEX_BIN,
    json_path: Path = DEFAULT_V4_INDEX_JSON,
) -> list[dict[str, Any]]:
    """检索 V4 Qwen3-VL-Embedding 全库索引，支持单图、单向量或多帧联合最大池化查询。"""
    matrix, items = load_v4_visual_index(bin_path=bin_path, json_path=json_path)
    if matrix is None or items is None or len(items) == 0:
        return []

    if isinstance(query_vector_or_paths, np.ndarray):
        q_vecs = [query_vector_or_paths.astype(np.float32)]
    elif isinstance(query_vector_or_paths, (str, Path, Image.Image)):
        v = extract_qwen_embedding(query_vector_or_paths)
        if v is None:
            return []
        q_vecs = [v]
    else:
        batch_vecs = extract_qwen_embeddings_batch(list(query_vector_or_paths))
        q_vecs = [v for v in batch_vecs if v is not None]
        if not q_vecs:
            return []

    q_mat = np.stack(q_vecs, axis=0)  # [F, D]
    # 对多帧取最大余弦相似度，抑制单帧模糊造成的漏召回
    sim_mat = np.dot(matrix, q_mat.T)  # [N, F]
    scores = sim_mat.max(axis=1)

    if studio_filter:
        studios = {studio_filter} if isinstance(studio_filter, str) else set(studio_filter)
        mask = np.array([item["studio_id"] in studios for item in items], dtype=bool)
        scores = scores.copy()
        scores[~mask] = -1.0

    k = min(max(top_k, 1), len(scores))
    top_indices = np.argpartition(scores, -k)[-k:]
    top_indices = top_indices[np.argsort(-scores[top_indices])]

    results: list[dict[str, Any]] = []
    seen_scenes: set[str] = set()
    for idx in top_indices:
        score = float(scores[idx])
        if score <= 0:
            continue
        item = items[int(idx)]
        sid = item["scene_id"]
        results.append(
            {
                "scene_id": sid,
                "studio_id": item["studio_id"],
                "title": item.get("title", ""),
                "url": item.get("url", ""),
                "preview_path": item["path"],
                "score": round(score, 4),
                "is_first_for_scene": sid not in seen_scenes,
            }
        )
        seen_scenes.add(sid)
    return results


def score_reranker_pair(
    query_image: str | Path | Image.Image,
    doc_image: str | Path | Image.Image,
    *,
    query_text: str | None = None,
    doc_text: str | None = None,
    instruction: str | None = None,
    max_pixels: int = DEFAULT_RERANK_MAX_PIXELS,
    model_dir: str | Path | None = None,
) -> float | None:
    """用 Qwen3-VL-Reranker-2B 对单对（视频帧 vs 剧照）做 Cross-Attention 同源打分（0~1）。"""
    backbone, processor, weight_diff = _get_reranker(model_dir=model_dir)
    try:
        q_pil = _smart_resize_pil(query_image, max_pixels=max_pixels)
        d_pil = _smart_resize_pil(doc_image, max_pixels=max_pixels)
    except Exception:
        return None

    inst = (instruction or DEFAULT_RERANK_INSTRUCTION).strip()
    user_content: list[dict[str, Any]] = [
        {"type": "text", "text": f"<Instruct>: {inst}\n<Query>:"},
        {"type": "image", "image": q_pil},
    ]
    if query_text:
        user_content.append({"type": "text", "text": str(query_text).strip()})
    user_content.append({"type": "text", "text": "\n<Document>:"})
    user_content.append({"type": "image", "image": d_pil})
    if doc_text:
        user_content.append({"type": "text", "text": str(doc_text).strip()})

    conv = [
        {
            "role": "system",
            "content": [
                {
                    "type": "text",
                    "text": 'Judge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".',
                }
            ],
        },
        {"role": "user", "content": user_content},
    ]
    text = processor.apply_chat_template(conv, tokenize=False, add_generation_prompt=True)
    inputs = processor(
        text=[text],
        images=[q_pil, d_pil],
        padding=True,
        truncation=False,
        do_resize=False,
        return_tensors="pt",
    )
    device = next(backbone.parameters()).device
    inputs = {k: v.to(device) if isinstance(v, torch.Tensor) else v for k, v in inputs.items()}

    with torch.no_grad():
        last_hidden = backbone(**inputs).last_hidden_state[:, -1]
        logit = torch.matmul(last_hidden[0], weight_diff)
        prob = float(torch.sigmoid(logit.float()).item())
    return round(prob, 4)


def _pick_diverse_items(items: Sequence[str | Path], max_count: int) -> list[str]:
    cleaned = [str(x) for x in items if x]
    if len(cleaned) <= max_count:
        return cleaned
    if max_count <= 1:
        return [cleaned[0]]
    idxs = sorted({int(round(i * (len(cleaned) - 1) / (max_count - 1))) for i in range(max_count)})
    return [cleaned[i] for i in idxs]


def compute_pre_rerank_score(cand: dict[str, Any]) -> float:
    """融合 V4 跨模态向量、人脸、DINO、局部几何、服饰、水印与有上限旧分，消除长尾文本误导。"""
    v4e = float(cand.get("v4_embed_sim") or 0.0)
    face = float(cand.get("face_similarity") or 0.0)
    dino = float(cand.get("dino_similarity") or 0.0)
    fg = min(20, int(cand.get("fg_inliers") or 0))
    outfit = float(cand.get("garment_outfit_sim") or 0.0)
    wm = 1.0 if cand.get("watermark_aligned") else 0.0
    legacy = min(25.0, float(cand.get("score") or 0.0)) / 25.0
    return (
        v4e * 4.0
        + face * 3.5
        + dino * 1.5
        + fg * 0.10
        + outfit * 1.0
        + wm * 0.65
        + legacy * 2.0
    )


def rerank_scene_candidates(
    query_frames: Sequence[str | Path],
    candidates: list[dict[str, Any]],
    *,
    max_query_frames: int = 2,
    max_cand_previews: int = 1,
    max_candidates: int = 15,
    instruction: str | None = None,
    model_dir: str | Path | None = None,
) -> list[dict[str, Any]]:
    """使用 Qwen3-VL-Reranker-2B 对候选场次执行跨注意力精排，并返回按综合分排序的新列表。"""
    if not candidates or not query_frames:
        return candidates
    if not is_qwen_rerank_available(model_dir=model_dir):
        return candidates

    selected_q = _pick_diverse_items(query_frames, max_query_frames)
    q_pil_cache: list[tuple[str, Image.Image]] = []
    for qp in selected_q:
        try:
            q_pil_cache.append((qp, _smart_resize_pil(qp, max_pixels=DEFAULT_RERANK_MAX_PIXELS)))
        except Exception:
            continue
    if not q_pil_cache:
        return candidates

    ordered = sorted(candidates, key=compute_pre_rerank_score, reverse=True)
    head = list(ordered[:max_candidates])
    tail = list(ordered[max_candidates:])

    for rank_idx, cand in enumerate(head):
        previews: list[str] = []
        mp = cand.get("matched_preview")
        gp = cand.get("best_geom_pair")
        if isinstance(gp, (list, tuple)) and len(gp) >= 2 and gp[1]:
            previews.append(str(gp[1]))
        if mp and str(mp) not in previews:
            previews.append(str(mp))
        for p in (cand.get("previews") or cand.get("preview_paths") or []):
            ps = str(p)
            if ps and ps not in previews:
                previews.append(ps)
        eff_prev = max_cand_previews + (1 if (rank_idx < 3 and max_cand_previews == 1 and len(previews) > 1) else 0)
        chosen_p = previews[:eff_prev]

        probs: list[float] = []
        best_pair: tuple[str, str, float] | None = None
        for pp in chosen_p:
            try:
                p_pil = _smart_resize_pil(pp, max_pixels=DEFAULT_RERANK_MAX_PIXELS)
            except Exception:
                continue
            for qp, q_pil in q_pil_cache:
                prob = score_reranker_pair(
                    q_pil,
                    p_pil,
                    instruction=instruction,
                    model_dir=model_dir,
                )
                if prob is not None:
                    probs.append(prob)
                    if best_pair is None or prob > best_pair[2]:
                        best_pair = (qp, pp, prob)

        if probs:
            probs_sorted = sorted(probs, reverse=True)
            max_p = probs_sorted[0]
            top2_mean = sum(probs_sorted[:2]) / len(probs_sorted[:2])
            blended = round(0.65 * max_p + 0.35 * top2_mean, 4)
            cand["qwen_rerank_score"] = blended
            cand["qwen_rerank_max"] = round(max_p, 4)
            cand["qwen_rerank_probs"] = [round(x, 4) for x in probs_sorted[:6]]
            if best_pair is not None and not cand.get("matched_preview"):
                cand["matched_preview"] = best_pair[1]
        else:
            cand["qwen_rerank_score"] = None
            cand["qwen_rerank_max"] = None
            cand["qwen_rerank_probs"] = []

    def _rerank_sort_key(c: dict[str, Any]) -> tuple[float, float, float]:
        rr = float(c.get("qwen_rerank_score") or 0.0)
        face = float(c.get("face_similarity") or 0.0)
        # 统一尺度：Cross-Encoder 精排概率 [0,1] 映射至与预精排同量级权重，不再被旧分淹没
        combined = compute_pre_rerank_score(c) + rr * 7.5
        c["v4_pre_vlm_score"] = round(combined, 4)
        return (round(combined, 4), rr, face)

    head.sort(key=_rerank_sort_key, reverse=True)
    for c in tail:
        c.setdefault("v4_pre_vlm_score", round(compute_pre_rerank_score(c), 4))
    return head + tail
