#!/usr/bin/env python3
"""V14 Colab 云端加速全链路单元测试（抢卡器 / 路径 A Stage 5 导出回填 / vLLM 法庭协议 / 路径 B 特征合并）。"""
from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import tarfile
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_script(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_grabber_classification_and_cu_abort(monkeypatch):
    grabber = _load_script("colab_gpu_grabber", "colab-gpu-grabber.py")
    assert grabber.classify_grab_output(0, "") == "ok"
    assert grabber.classify_grab_output(1, "400 Bad Request: entitlement") == "no_entitlement"
    assert grabber.classify_grab_output(1, "503 Service Unavailable") == "no_capacity"

    monkeypatch.setattr(grabber, "get_cu_balance", lambda: 12.5)
    rc = grabber.main(["--targets", "G4", "--min-cu", "20.0", "--max-attempts", "1"])
    assert rc == 2


def test_grabber_vram_rejection_and_auto_stop(monkeypatch, tmp_path):
    grabber = _load_script("colab_gpu_grabber_vram", "colab-gpu-grabber.py")
    monkeypatch.setattr(grabber, "STATE_DIR", tmp_path)
    monkeypatch.setattr(grabber, "SESSION_STATE_FILE", tmp_path / "colab-session.json")
    monkeypatch.setattr(grabber, "GNVITOP_SSH_CONFIG", tmp_path / "gnvitop-ssh.config")

    stops: list[str] = []
    probes = iter([("NVIDIA A100-SXM4-40GB", 40.0), ("NVIDIA A100-SXM4-80GB", 80.0)])

    monkeypatch.setattr(grabber, "get_cu_balance", lambda: 180.0)
    monkeypatch.setattr(grabber, "try_grab_once", lambda s, g, timeout_s=40: "ok")
    monkeypatch.setattr(grabber, "probe_remote_gpu", lambda s: next(probes))
    monkeypatch.setattr(grabber, "install_vm_watchdog", lambda s, **kw: True)
    def _fake_stop(s):
        stops.append(s)
        grabber._ACTIVE_SESSION = None
    monkeypatch.setattr(grabber, "stop_session", _fake_stop)

    rc = grabber.main(["--targets", "A100_HM", "--min-vram-gb", "75", "--session", "test-s", "--interval-min", "0", "--interval-max", "0"])
    assert rc == 0
    # 第 1 次 40GB 被拒自动 stop + 任务结束自动 stop = 2 次
    assert stops == ["test-s", "test-s"]


def test_stage5_worker_query_first_and_self_consistency():
    worker = _load_script("colab_stage5_vllm_worker", "colab_stage5_vllm_worker.py")
    task = {
        "task_id": "TW-9999",
        "actor_hints": ["Alice"],
        "watermarks": ["site.com"],
        "user_notes": "check tattoo",
    }
    cand = {"scene_id": "s1", "title": "Scene 1", "studio": "TrueAnal", "cast": ["Alice"], "date": "2025-01-01"}
    content = worker.build_query_first_content(task, cand, ["data:image/jpeg;base64,Q1"], ["data:image/jpeg;base64,C1"])
    # Query-First 校验：查询帧必须严格在候选元数据与候选剧照之前
    q_img_idx = next(i for i, x in enumerate(content) if x.get("type") == "image_url" and x["image_url"]["url"].endswith("Q1"))
    c_txt_idx = next(i for i, x in enumerate(content) if x.get("type") == "text" and "[CANDIDATE SCENE]" in x["text"])
    c_img_idx = next(i for i, x in enumerate(content) if x.get("type") == "image_url" and x["image_url"]["url"].endswith("C1"))
    assert q_img_idx < c_txt_idx < c_img_idx

    # 纹身冲突一票否决
    v_ok = worker.parse_v14_forensic_verdict(json.dumps({
        "performer_face_hair": {"match": "yes", "evidence": "same"},
        "partner_consistency": {"match": "yes", "evidence": "same"},
        "outfit_accessories": {"match": "yes", "evidence": "same"},
        "body_marks": {"match": "yes", "tattoo_conflict": False, "evidence": "same"},
        "set_and_lighting": {"match": "yes", "shared_studio_set_only": False, "evidence": "same"},
        "counterfactual_contradictions": [],
        "verdict": "EXACT_MATCH",
        "confidence": 0.94,
    }))
    assert v_ok["auto_eligible"] is True

    v_conflict = worker.parse_v14_forensic_verdict(json.dumps({
        "performer_face_hair": {"match": "yes", "evidence": "same"},
        "partner_consistency": {"match": "unclear", "evidence": ""},
        "outfit_accessories": {"match": "yes", "evidence": "same"},
        "body_marks": {"match": "no", "tattoo_conflict": True, "evidence": "diff tattoo"},
        "set_and_lighting": {"match": "yes", "shared_studio_set_only": False, "evidence": "same"},
        "counterfactual_contradictions": ["tattoo"],
        "verdict": "EXACT_MATCH",
        "confidence": 0.95,
    }))
    assert v_conflict["verdict"] == "REJECTED"
    assert v_conflict["guardrail_triggered"] == "v14_vlm_body_marks_conflict"

    # Self-Consistency: 3 轮中有 1 轮纹身冲突 → 一票否决
    agg_veto = worker.aggregate_self_consistency_votes([v_ok, v_ok, v_conflict])
    assert agg_veto["verdict"] == "REJECTED"
    assert agg_veto["auto_eligible"] is False

    # Self-Consistency: 3/3 一致高置信 → auto_eligible
    agg_pass = worker.aggregate_self_consistency_votes([v_ok, v_ok, v_ok])
    assert agg_pass["verdict"] == "EXACT_MATCH"
    assert agg_pass["auto_eligible"] is True


def test_stage5_export_resize_28_alignment():
    exp = _load_script("v14_colab_stage5_export", "v14_colab_stage5_export.py")
    im = Image.new("RGB", (1920, 1080), (120, 80, 40))
    raw = exp.resize_align_28(im, max_side=896, quality=92)
    import io
    out_im = Image.open(io.BytesIO(raw))
    assert out_im.width % 28 == 0 and out_im.height % 28 == 0
    assert max(out_im.width, out_im.height) <= 896


def test_feature_cache_incremental_merge(tmp_path):
    merger = _load_script("v14_feature_cache_merge", "v14_feature_cache_merge.py")
    local_db = tmp_path / "local.sqlite"
    cloud_db = tmp_path / "cloud.sqlite"

    # 初始化本地库（含 1 条旧记录）
    c_loc = sqlite3.connect(str(local_db))
    merger._ensure_schema(c_loc)
    v_old = np.ones((4,), dtype=np.float32).tobytes()
    c_loc.execute(
        "INSERT INTO features VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("f1.png", 100, 200, "qwen3_vl_emb", "2b_bf16_v1", '{"dtype":"float32","shape":[4]}', sqlite3.Binary(v_old)),
    )
    c_loc.commit()
    c_loc.close()

    # 初始化云端库（含 1 条冲突 + 1 条新 8B 向量 + 1 条 kv_json）
    c_cld = sqlite3.connect(str(cloud_db))
    merger._ensure_schema(c_cld)
    v_new = (np.ones((4,), dtype=np.float32) * 2.0).tobytes()
    c_cld.execute(
        "INSERT INTO features VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("f1.png", 100, 200, "qwen3_vl_emb", "2b_bf16_v1", '{"dtype":"float32","shape":[4]}', sqlite3.Binary(v_new)),
    )
    c_cld.execute(
        "INSERT INTO features VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("f1.png", 100, 200, "qwen3_vl_emb", "8b_bf16_v1", '{"dtype":"float32","shape":[4]}', sqlite3.Binary(v_new)),
    )
    c_cld.execute(
        "INSERT INTO kv_json VALUES (?, ?, ?, ?)",
        ("pair1", "geom_pair", "romav2_v1", '{"inliers": 42}'),
    )
    c_cld.commit()
    c_cld.close()

    # Dry-run 不写入
    res_dry = merger.merge_feature_caches(cloud_db, local_db, dry_run=True)
    assert res_dry["features_new"] == 1
    assert res_dry["features_conflict"] == 1
    assert res_dry["kv_new"] == 1
    assert res_dry["after_features"] == {"qwen3_vl_emb:2b_bf16_v1": 1}

    # 默认增量合并：保留本地冲突，新增 8B 与 kv_json
    res_inc = merger.merge_feature_caches(cloud_db, local_db, overwrite=False)
    assert res_inc["after_features"]["qwen3_vl_emb:2b_bf16_v1"] == 1
    assert res_inc["after_features"]["qwen3_vl_emb:8b_bf16_v1"] == 1
    assert res_inc["after_kv_json"]["geom_pair:romav2_v1"] == 1


def test_stage5_import_dry_run_and_apply(tmp_path, monkeypatch):
    imp = _load_script("v14_colab_stage5_import", "v14_colab_stage5_import.py")
    from lib.v14_run_store import V14RunStore

    run_dir = tmp_path / "runs" / "demo-s5"
    with V14RunStore(run_dir) as store:
        store.upsert_task(
            "TW-0001",
            {
                "task_id": "TW-0001",
                "stage": "needs_review",
                "frames": [],
                "watermarks": [],
                "candidates": [
                    {"scene_id": "sc1", "title": "Demo Scene", "studio": "TrueAnal", "score": 4.2, "previews": ["a.jpg", "b.jpg"], "max_preview_width": 800, "fg_inliers": 20, "face_similarity": 0.72},
                ],
                "best": {"scene_id": "sc1", "title": "Demo Scene", "score": 4.2},
            },
        )
        store.enqueue_35b("TW-0001", "borderline_conf:0.89")

    verdicts_file = tmp_path / "stage5_verdicts.jsonl"
    verdicts_file.write_text(
        json.dumps({
            "task_id": "TW-0001",
            "is_pending_35b": True,
            "vlm": {
                "source": "vlm_judge",
                "judge_mode": "v14_forensic_court",
                "verdict": "EXACT_MATCH",
                "raw_verdict": "EXACT_MATCH",
                "confidence": 0.96,
                "auto_eligible": True,
                "guardrail_triggered": None,
                "matched_candidate_index": 1,
                "matched_scene_id": "sc1",
                "matched_title": "Demo Scene",
                "model": "Huihui-Qwen3-VL-32B-Thinking-abliterated",
                "provider": "colab_vllm",
                "assessments": [{"scene_id": "sc1", "verdict": "EXACT_MATCH", "confidence": 0.96}],
            },
        }) + "\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(imp, "ROOT", tmp_path)
    # 准备空 catalog.sqlite 供 export_results_json 连接
    (tmp_path / "data").mkdir(parents=True, exist_ok=True)
    sqlite3.connect(str(tmp_path / "data" / "catalog.sqlite")).close()

    # Dry run 不修改数据库
    r_dry = imp.import_stage5_verdicts(run_id="demo-s5", verdicts_jsonl=verdicts_file, dry_run=True)
    assert r_dry["applied"] == 1
    assert r_dry["verdict_counts"]["EXACT_MATCH"] == 1
    with V14RunStore(run_dir) as store:
        assert len(store.list_pending_35b()) == 1
        assert store.get_task("TW-0001").get("vlm") is None

