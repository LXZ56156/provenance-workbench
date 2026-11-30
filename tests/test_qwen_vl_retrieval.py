from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest
import torch
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import lib.qwen_vl_retrieval as qvr


def test_smart_resize_pil_aligns_to_32_grid(tmp_path: Path) -> None:
    p = tmp_path / "wide.jpg"
    Image.new("RGB", (1920, 1080), (120, 80, 60)).save(p, format="JPEG")
    out = qvr._smart_resize_pil(p, max_pixels=448 * 32 * 32)
    w, h = out.size
    assert w % 32 == 0 and h % 32 == 0
    assert w * h <= 448 * 32 * 32
    assert w > h


def test_pooling_last_respects_right_padding_mask() -> None:
    hidden = torch.tensor(
        [
            [[1.0, 0.0], [2.0, 0.0], [9.0, 9.0], [0.0, 0.0]],
            [[3.0, 1.0], [5.0, 2.0], [7.0, 4.0], [8.0, 6.0]],
        ]
    )
    mask = torch.tensor([[1, 1, 1, 0], [1, 1, 1, 1]])
    pooled = qvr._pooling_last(hidden, mask)
    assert pooled.tolist() == [[9.0, 9.0], [8.0, 6.0]]


def test_v4_visual_index_search_and_studio_filter(tmp_path: Path) -> None:
    vecs = np.array(
        [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.9, 0.1, 0.0, 0.0],
        ],
        dtype=np.float32,
    )
    vecs = vecs / np.linalg.norm(vecs, axis=1, keepdims=True)
    bin_path = tmp_path / "idx.bin"
    json_path = tmp_path / "idx.json"
    vecs.tofile(str(bin_path))
    meta = {
        "dim": 4,
        "count": 3,
        "items": [
            {"scene_id": "trueanal:a", "studio_id": "trueanal", "title": "A", "url": "", "path": "a.jpg"},
            {"scene_id": "evilangel:b", "studio_id": "evilangel", "title": "B", "url": "", "path": "b.jpg"},
            {"scene_id": "nympho:c", "studio_id": "nympho", "title": "C", "url": "", "path": "c.jpg"},
        ],
    }
    json_path.write_text(json.dumps(meta), encoding="utf-8")

    hits = qvr.search_v4_visual_index(
        np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32),
        top_k=3,
        bin_path=bin_path,
        json_path=json_path,
    )
    assert [h["scene_id"] for h in hits[:2]] == ["trueanal:a", "nympho:c"]

    filtered = qvr.search_v4_visual_index(
        np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32),
        top_k=3,
        studio_filter="nympho",
        bin_path=bin_path,
        json_path=json_path,
    )
    assert len(filtered) == 1 and filtered[0]["scene_id"] == "nympho:c"


def test_rerank_scene_candidates_sorts_by_blended_v4_score(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    q = tmp_path / "q.jpg"
    p1 = tmp_path / "p1.jpg"
    p2 = tmp_path / "p2.jpg"
    for p, col in ((q, (100, 100, 100)), (p1, (50, 50, 50)), (p2, (200, 200, 200))):
        Image.new("RGB", (64, 64), col).save(p, format="JPEG")

    monkeypatch.setattr(qvr, "is_qwen_rerank_available", lambda model_dir=None: True)

    def fake_score_pair(query_image, doc_image, **kwargs):
        # 粗排第2候选实际上跨注意力极高
        arr = np.asarray(doc_image)
        return 0.92 if float(arr.mean()) > 150 else 0.18

    monkeypatch.setattr(qvr, "score_reranker_pair", fake_score_pair)

    cands = [
        {"scene_id": "s1", "score": 5.2, "matched_preview": str(p1), "previews": [str(p1)]},
        {"scene_id": "s2", "score": 4.9, "matched_preview": str(p2), "previews": [str(p2)]},
    ]
    out = qvr.rerank_scene_candidates([str(q)], cands)
    assert out[0]["scene_id"] == "s2"
    assert out[0]["qwen_rerank_score"] == pytest.approx(0.92)
    assert out[1]["qwen_rerank_score"] == pytest.approx(0.18)


def test_compute_pre_rerank_lifts_high_biometric_candidate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    q = tmp_path / "q2.jpg"
    p1 = tmp_path / "p2_1.jpg"
    p2 = tmp_path / "p2_2.jpg"
    for p, col in ((q, (100, 100, 100)), (p1, (50, 50, 50)), (p2, (200, 200, 200))):
        Image.new("RGB", (64, 64), col).save(p, format="JPEG")

    monkeypatch.setattr(qvr, "is_qwen_rerank_available", lambda model_dir=None: True)
    seen_sids: list[str] = []

    def fake_score_pair(query_image, doc_image, **kwargs):
        arr = np.asarray(doc_image)
        score = 0.81 if float(arr.mean()) > 150 else 0.42
        seen_sids.append("hi" if score > 0.5 else "lo")
        return score

    monkeypatch.setattr(qvr, "score_reranker_pair", fake_score_pair)

    # 旧分被文本池拉虚高，但真正高 V4 向量+高人脸候选排在末尾，max_candidates=1 仍应优先选中它进入精排
    cands = [
        {"scene_id": "noisy_text", "score": 25.0, "v4_embed_sim": 0.72, "face_similarity": 0.25, "dino_similarity": 0.45, "matched_preview": str(p1), "previews": [str(p1)]},
        {"scene_id": "true_face", "score": 7.5, "v4_embed_sim": 0.91, "face_similarity": 0.78, "dino_similarity": 0.79, "watermark_aligned": True, "matched_preview": str(p2), "previews": [str(p2)]},
    ]
    out = qvr.rerank_scene_candidates([str(q)], cands, max_candidates=1)
    assert out[0]["scene_id"] == "true_face"
    assert seen_sids == ["hi"]
