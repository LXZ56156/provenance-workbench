#!/usr/bin/env python3
"""路径 A · Colab G4 / A100 80GB 云端 Stage 5 vLLM 高并发法医法庭批处理脚本（单文件自包含）。

核心特性：
1. 100% HuggingFace `hf_xet` 直拉权重（严禁从 Google Drive 拉取模型），落地 `/content/hf_cache`；
2. 下载与环境安装（`uv pip install --torch-backend=auto`，禁止编译 `flash-attn`）并行执行；
3. `vLLM` 满载参数：`--load-format fastsafetensors`（自动降级 `auto`）、`--enable-prefix-caching`、
   `--mm-processor-cache-gb 8`、`--limit-mm-per-prompt '{"image": 12}'`；
4. Query-First 提示词排序（固定 5 维法医 System Prompt + 查询帧 1..4 置前，候选剧照 + 元数据置后），
   同一任务跨候选 100% 复用视觉编码与 Prefix KV Cache；
5. Structured Output（`response_format=json_schema`）零格式重试 + `n=3` 单请求 Self-Consistency 共识投票
   + Top-1 vs Top-2 Pairwise 淘汰赛；
6. `asyncio` 并发队列 + 每条增量落盘 `checkpoint.jsonl` 断点续跑 + 25s 心跳与 VM Watchdog 续命。
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tarfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_MODEL = "huihui-ai/Huihui-Qwen3-VL-32B-Thinking-abliterated"
WORK_DIR = Path("/content/work")
HF_CACHE_DIR = Path("/content/hf_cache")
HEARTBEAT_FILE = Path("/tmp/v14_worker_heartbeat")

V14_FORENSIC_DIMENSIONS = (
    "performer_face_hair",
    "partner_consistency",
    "outfit_accessories",
    "body_marks",
    "set_and_lighting",
)

# 固定 5 维法医 System Prompt（与 Query 帧共同驻留 Prefix Cache）
FORENSIC_SYSTEM_PROMPT = (
    "You are a forensic video-scene verification judge. "
    "The first set of images are query frames from a short video clip (often mid-scene). "
    "The second set of images are official stills/covers of a candidate scene. "
    "CRITICAL OPEN-SET WARNING: Roughly 30% of query clips are NOT in the local catalog "
    "(same performer in a different shoot or external studio, or different performers on the same fixed studio room set). "
    "Studio room similarity alone is NEVER sufficient for EXACT_MATCH. "
    "Actively check all 5 forensic dimensions for physical contradictions (tattoos/piercings/hair/nails/outfit/partner/room). "
    "Output STRICT JSON matching the schema ONLY."
)

FORENSIC_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "performer_face_hair": {
            "type": "object",
            "properties": {
                "match": {"type": "string", "enum": ["yes", "no", "unclear"]},
                "evidence": {"type": "string"},
            },
            "required": ["match", "evidence"],
        },
        "partner_consistency": {
            "type": "object",
            "properties": {
                "match": {"type": "string", "enum": ["yes", "no", "unclear"]},
                "evidence": {"type": "string"},
            },
            "required": ["match", "evidence"],
        },
        "outfit_accessories": {
            "type": "object",
            "properties": {
                "match": {"type": "string", "enum": ["yes", "no", "unclear"]},
                "evidence": {"type": "string"},
            },
            "required": ["match", "evidence"],
        },
        "body_marks": {
            "type": "object",
            "properties": {
                "match": {"type": "string", "enum": ["yes", "no", "unclear"]},
                "tattoo_conflict": {"type": "boolean"},
                "evidence": {"type": "string"},
            },
            "required": ["match", "tattoo_conflict", "evidence"],
        },
        "set_and_lighting": {
            "type": "object",
            "properties": {
                "match": {"type": "string", "enum": ["yes", "no", "unclear"]},
                "shared_studio_set_only": {"type": "boolean"},
                "evidence": {"type": "string"},
            },
            "required": ["match", "shared_studio_set_only", "evidence"],
        },
        "counterfactual_contradictions": {"type": "array", "items": {"type": "string"}},
        "verdict": {"type": "string", "enum": ["EXACT_MATCH", "UNCERTAIN", "REJECTED", "OUT_OF_CATALOG"]},
        "confidence": {"type": "number"},
    },
    "required": [
        "performer_face_hair",
        "partner_consistency",
        "outfit_accessories",
        "body_marks",
        "set_and_lighting",
        "counterfactual_contradictions",
        "verdict",
        "confidence",
    ],
}

DUEL_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "winner": {"type": "string", "enum": ["A", "B", "NEITHER"]},
        "confidence": {"type": "number"},
        "decisive_anchors": {"type": "array", "items": {"type": "string"}},
        "reason": {"type": "string"},
    },
    "required": ["winner", "confidence", "decisive_anchors", "reason"],
}


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _log(msg: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


def _start_heartbeat(stop_evt: threading.Event) -> threading.Thread:
    def _loop() -> None:
        while not stop_evt.wait(25.0):
            try:
                HEARTBEAT_FILE.write_text(str(time.time()), encoding="utf-8")
            except OSError:
                pass
            _log("[heartbeat] colab_stage5_vllm_worker alive")

    t = threading.Thread(target=_loop, daemon=True)
    t.start()
    return t


def parse_v14_forensic_verdict(raw_text: str) -> dict[str, Any]:
    text = str(raw_text or "").strip()
    if "<think>" in text and "</think>" in text:
        text = text.split("</think>", 1)[1].strip()
    if "```" in text:
        s, e = text.find("{"), text.rfind("}")
        if s != -1 and e > s:
            text = text[s : e + 1]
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
    if body_marks.get("tattoo_conflict") is True or str(body_marks.get("match", "")).lower() == "no":
        guardrail = "v14_vlm_body_marks_conflict"
        verdict = "REJECTED"
    elif str(face_info.get("match", "")).lower() == "no":
        guardrail = "v14_vlm_face_conflict"
        verdict = "REJECTED"
    elif set_info.get("shared_studio_set_only") is True and verdict == "EXACT_MATCH":
        guardrail = "v14_vlm_shared_studio_set_only"
        verdict = "UNCERTAIN"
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


def aggregate_self_consistency_votes(votes: list[dict[str, Any]], *, min_consensus: float = 0.66) -> dict[str, Any]:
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


def _probe_vram_gb() -> float:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.total", "--format=csv,noheader,nounits"],
            text=True,
        ).strip().splitlines()[0]
        return round(float(out) / 1024.0, 1)
    except Exception:
        return 0.0


def _ensure_env_and_download(model_id: str, tar_path: Path, data_dir: Path, *, skip_install: bool = False) -> None:
    os.environ["HF_HOME"] = str(HF_CACHE_DIR)
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    os.environ["HF_HUB_DOWNLOAD_TIMEOUT"] = "60"
    HF_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)

    # 1. 解压预缩放 .tar 到本地 NVMe
    if tar_path.exists() and not (data_dir / "manifest.json").exists():
        _log(f"解压待审包 {tar_path} -> {data_dir} ...")
        with tarfile.open(tar_path, "r") as tf:
            tf.extractall(data_dir)
        _log("解压完成。")

    if skip_install:
        return

    # 2. 并行：后台先用 huggingface_hub + hf-xet 拉权重，前台 uv 装 vllm（零 flash-attn 源码编译）
    _log("安装 uv + hf-xet + huggingface_hub ...")
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "uv", "huggingface_hub", "hf-xet"], check=True)

    dl_err: list[str] = []

    def _bg_download() -> None:
        try:
            _log(f"[hf_xet] 后台直拉模型权重: {model_id} -> {HF_CACHE_DIR}")
            from huggingface_hub import snapshot_download
            snapshot_download(repo_id=model_id)
            _log(f"[hf_xet] 模型下载完成: {model_id}")
        except Exception as exc:
            dl_err.append(str(exc))

    dl_thread = threading.Thread(target=_bg_download, daemon=True)
    dl_thread.start()

    _log("使用 uv 安装预编译 vllm + fastsafetensors + aiohttp (禁止编译 flash-attn)...")
    uv_exe = shutil.which("uv") or "uv"
    subprocess.run(
        [uv_exe, "pip", "install", "--system", "--torch-backend=auto", "vllm", "aiohttp", "fastsafetensors", "qwen-vl-utils"],
        check=True,
    )
    dl_thread.join()
    if dl_err:
        raise RuntimeError(f"HF 模型下载失败: {dl_err[0]}")


def _start_vllm_server(model_id: str, port: int, *, max_model_len: int = 8192, mm_cache_gb: int = 8) -> subprocess.Popen[str]:
    vram_gb = _probe_vram_gb()
    _log(f"检测到 GPU 显存: {vram_gb} GB，准备拉起 vLLM ({model_id})...")
    for load_fmt in ("fastsafetensors", "auto"):
        cmd = [
            sys.executable, "-m", "vllm.entrypoints.openai.api_server",
            "--model", model_id,
            "--host", "127.0.0.1",
            "--port", str(port),
            "--load-format", load_fmt,
            "--enable-prefix-caching",
            "--mm-processor-cache-gb", str(mm_cache_gb),
            "--limit-mm-per-prompt", '{"image": 12}',
            "--max-model-len", str(max_model_len),
            "--max-num-seqs", "16",
            "--gpu-memory-utilization", "0.92",
            "--trust-remote-code",
        ]
        # 若显存 < 72GB（如异常降级或 40GB）尝试 FP8 量化以装下 32B
        if 0 < vram_gb < 72.0:
            cmd.extend(["--quantization", "fp8"])
        log_fp = open(WORK_DIR / "vllm_server.log", "w", encoding="utf-8")
        proc = subprocess.Popen(cmd, stdout=log_fp, stderr=subprocess.STDOUT, text=True)
        import urllib.request
        t0 = time.time()
        while time.time() - t0 < 420:
            if proc.poll() is not None:
                _log(f"[warn] vLLM (--load-format {load_fmt}) 退出 code={proc.returncode}，查看日志尾部...")
                try:
                    tail = (WORK_DIR / "vllm_server.log").read_text(encoding="utf-8", errors="replace").splitlines()[-25:]
                    print("\n".join(tail), flush=True)
                except Exception:
                    pass
                break
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2.0) as resp:
                    if resp.status == 200:
                        _log(f"vLLM 就绪! (--load-format {load_fmt}, 启动耗时 {time.time() - t0:.1f}s)")
                        return proc
            except Exception:
                time.sleep(3.0)
        if proc.poll() is None:
            proc.terminate()
    raise RuntimeError("vLLM 服务启动失败")


def _img_to_b64_url(path: Path) -> str:
    data = path.read_bytes()
    return "data:image/jpeg;base64," + base64.b64encode(data).decode("ascii")


def build_query_first_content(
    task: dict[str, Any],
    cand: dict[str, Any],
    query_b64_list: list[str],
    cand_b64_list: list[str],
) -> list[dict[str, Any]]:
    """Query-First 排序：固定前缀 + 查询帧置前，候选剧照 + 元数据置后，最大化 Prefix + MM Cache 命中。"""
    hints_txt = ", ".join((task.get("actor_hints") or [])[:6]) or "none"
    wm_txt = ", ".join((task.get("watermarks") or [])[:4]) or "none"
    notes_txt = str(task.get("user_notes") or "").strip()

    content: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": (
                f"[QUERY VIDEO] Task={task['task_id']} | ActorHints={hints_txt} | WatermarkOCR={wm_txt}"
                + (f"\nInspector Notes (must respect): {notes_txt[:400]}" if notes_txt else "")
                + f"\nQuery Frames ({len(query_b64_list)} views):"
            ),
        }
    ]
    for url in query_b64_list:
        content.append({"type": "image_url", "image_url": {"url": url}})

    cast = cand.get("cast") or []
    content.append({
        "type": "text",
        "text": (
            f"[CANDIDATE SCENE] scene_id={cand.get('scene_id')} | studio={cand.get('studio') or 'unknown'} "
            f"| title={cand.get('title') or 'unknown'} | cast={cast} | date={cand.get('date') or 'unknown'} "
            f"| cv_face={cand.get('face_similarity')} | fg_inliers={cand.get('fg_inliers')} | bg_inliers={cand.get('bg_inliers')}\n"
            f"Candidate Official Stills ({len(cand_b64_list)} views):"
        ),
    })
    for url in cand_b64_list:
        content.append({"type": "image_url", "image_url": {"url": url}})
    return content


async def _call_vllm_json(
    session: Any,
    api_url: str,
    model_id: str,
    system_prompt: str,
    user_content: list[dict[str, Any]],
    json_schema: dict[str, Any],
    *,
    n: int = 1,
    temperature: float = 0.0,
    max_tokens: int = 1024,
) -> tuple[list[str], dict[str, int], float]:
    payload: dict[str, Any] = {
        "model": model_id,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_content},
        ],
        "n": n,
        "temperature": temperature if n > 1 else 0.0,
        "max_tokens": max_tokens,
        "response_format": {
            "type": "json_schema",
            "json_schema": {"name": "v14_forensic_response", "schema": json_schema, "strict": True},
        },
        "chat_template_kwargs": {"enable_thinking": False},
    }
    t0 = time.time()
    async with session.post(f"{api_url}/v1/chat/completions", json=payload, timeout=180) as resp:
        body = await resp.json()
        if resp.status != 200:
            raise RuntimeError(f"vLLM HTTP {resp.status}: {str(body)[:300]}")
        choices = body.get("choices") or []
        texts = [str((c.get("message") or {}).get("content") or "") for c in choices]
        usage = body.get("usage") or {}
        return texts, {
            "prompt_tokens": int(usage.get("prompt_tokens") or 0),
            "completion_tokens": int(usage.get("completion_tokens") or 0),
        }, time.time() - t0


async def evaluate_task(
    session: Any,
    api_url: str,
    model_id: str,
    data_dir: Path,
    task: dict[str, Any],
    *,
    sc_n: int = 3,
    sc_temp: float = 0.2,
) -> dict[str, Any]:
    tid = task["task_id"]
    query_b64 = [_img_to_b64_url(data_dir / rel) for rel in (task.get("query_frames") or []) if (data_dir / rel).exists()]
    if not query_b64:
        return {"task_id": tid, "vlm": {"source": "vlm_skipped_no_frames", "verdict": "UNCERTAIN", "auto_eligible": False}}

    assessments: list[dict[str, Any]] = []
    evaluated: list[tuple[dict[str, Any], dict[str, Any]]] = []
    tot_pt = 0
    tot_ct = 0
    tot_lat = 0.0

    for idx, cand in enumerate(task.get("candidates") or [], 1):
        cand_b64 = [_img_to_b64_url(data_dir / rel) for rel in (cand.get("previews") or []) if (data_dir / rel).exists()]
        if not cand_b64:
            continue
        content = build_query_first_content(task, cand, query_b64, cand_b64)
        # 对 Top-1 候选直接单次请求 n=sc_n 共享 Prefill 做 Self-Consistency 投票；其余候选先 n=1，命中 EXACT_MATCH 再补 n=sc_n
        use_n = sc_n if (idx == 1 and sc_n > 1) else 1
        try:
            texts, usage, dt = await _call_vllm_json(
                session, api_url, model_id, FORENSIC_SYSTEM_PROMPT, content, FORENSIC_JSON_SCHEMA,
                n=use_n, temperature=sc_temp if use_n > 1 else 0.0,
            )
            tot_pt += usage["prompt_tokens"]
            tot_ct += usage["completion_tokens"]
            tot_lat += dt
            votes = [parse_v14_forensic_verdict(t) for t in texts]
            if len(votes) >= 2:
                agg = aggregate_self_consistency_votes(votes, min_consensus=0.66)
                parsed = {
                    **votes[0],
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
            else:
                parsed = votes[0]
                if sc_n > 1 and parsed.get("verdict") == "EXACT_MATCH":
                    t2, u2, dt2 = await _call_vllm_json(
                        session, api_url, model_id, FORENSIC_SYSTEM_PROMPT, content, FORENSIC_JSON_SCHEMA,
                        n=sc_n - 1, temperature=sc_temp,
                    )
                    tot_pt += u2["prompt_tokens"]
                    tot_ct += u2["completion_tokens"]
                    tot_lat += dt2
                    all_votes = [parsed] + [parse_v14_forensic_verdict(t) for t in t2]
                    agg = aggregate_self_consistency_votes(all_votes, min_consensus=0.66)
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
        parsed["index"] = idx
        parsed["scene_id"] = cand.get("scene_id")
        parsed["title"] = cand.get("title")
        assessments.append(parsed)
        evaluated.append((cand, parsed))

    if not evaluated:
        return {"task_id": tid, "vlm": {"source": "vlm_skipped_no_previews", "verdict": "UNCERTAIN", "auto_eligible": False}}

    exact_hits = [x for x in evaluated if x[1]["verdict"] == "EXACT_MATCH"]
    uncertain_hits = [x for x in evaluated if x[1]["verdict"] == "UNCERTAIN"]
    exact_hits.sort(key=lambda x: float(x[1]["confidence"]), reverse=True)
    uncertain_hits.sort(key=lambda x: float(x[1]["confidence"]), reverse=True)

    pool = exact_hits if exact_hits else uncertain_hits
    chosen_item = None
    duel_result: dict[str, Any] | None = None

    if len(pool) >= 2 and abs(float(pool[0][1]["confidence"]) - float(pool[1][1]["confidence"])) <= 0.12:
        cand_a, _ = pool[0]
        cand_b, _ = pool[1]
        a_b64 = [_img_to_b64_url(data_dir / rel) for rel in (cand_a.get("previews") or [])[:3] if (data_dir / rel).exists()]
        b_b64 = [_img_to_b64_url(data_dir / rel) for rel in (cand_b.get("previews") or [])[:3] if (data_dir / rel).exists()]
        duel_content: list[dict[str, Any]] = [{"type": "text", "text": f"[QUERY VIDEO] Task={tid} Query Frames:"}]
        for url in query_b64:
            duel_content.append({"type": "image_url", "image_url": {"url": url}})
        duel_content.append({"type": "text", "text": f"[CANDIDATE A] {cand_a.get('scene_id')} | {cand_a.get('studio')} | {cand_a.get('title')}:"})
        for url in a_b64:
            duel_content.append({"type": "image_url", "image_url": {"url": url}})
        duel_content.append({"type": "text", "text": f"[CANDIDATE B] {cand_b.get('scene_id')} | {cand_b.get('studio')} | {cand_b.get('title')}:"})
        for url in b_b64:
            duel_content.append({"type": "image_url", "image_url": {"url": url}})
        try:
            d_texts, d_usage, d_dt = await _call_vllm_json(
                session, api_url, model_id,
                "Compare Query frames against Candidate A and Candidate B side by side. Output STRICT JSON ONLY.",
                duel_content, DUEL_JSON_SCHEMA, n=1, temperature=0.0, max_tokens=512,
            )
            tot_pt += d_usage["prompt_tokens"]
            tot_ct += d_usage["completion_tokens"]
            tot_lat += d_dt
            duel_data = json.loads(d_texts[0])
            winner = str(duel_data.get("winner") or "NEITHER").upper()
            duel_result = {
                "ok": True,
                "winner": winner,
                "confidence": round(float(duel_data.get("confidence") or 0.0), 4),
                "decisive_anchors": list(duel_data.get("decisive_anchors") or []),
                "reason": str(duel_data.get("reason") or ""),
            }
            if winner == "B":
                chosen_item = pool[1]
            elif winner == "A":
                chosen_item = pool[0]
        except Exception:
            pass

    if chosen_item is None and pool:
        chosen_item = pool[0]

    if chosen_item is not None:
        cand, cres = chosen_item
        vlm_out: dict[str, Any] = {
            "source": "vlm_judge",
            "judge_mode": "v14_forensic_court",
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
        vlm_out = {
            "source": "vlm_judge",
            "judge_mode": "v14_forensic_court",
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

    vlm_out["model"] = model_id
    vlm_out["provider"] = "colab_vllm"
    vlm_out["pairwise"] = True
    vlm_out["hd_multiview"] = True
    vlm_out["pairs_evaluated"] = len(evaluated)
    vlm_out["usage"] = {"prompt_tokens": tot_pt, "completion_tokens": tot_ct}
    vlm_out["latency_s"] = round(tot_lat, 2)
    return {"task_id": tid, "is_pending_35b": bool(task.get("is_pending_35b")), "vlm": vlm_out, "completed_at_utc": _utc_now()}


async def run_batch(
    *,
    api_url: str,
    model_id: str,
    data_dir: Path,
    checkpoint_path: Path,
    concurrency: int = 16,
    sc_n: int = 3,
) -> dict[str, Any]:
    import aiohttp

    manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
    tasks = manifest.get("tasks") or []
    done_ids: set[str] = set()
    if checkpoint_path.exists():
        for line in checkpoint_path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                rec = json.loads(line)
                if rec.get("task_id"):
                    done_ids.add(str(rec["task_id"]))
            except Exception:
                pass

    todo = [t for t in tasks if t["task_id"] not in done_ids]
    _log(f"总任务={len(tasks)} | 断点已跳过={len(done_ids)} | 本轮待审={len(todo)} | 并发={concurrency} | SC n={sc_n}")
    if not todo:
        return {"total": len(tasks), "completed": len(done_ids), "newly_done": 0}

    sem = asyncio.Semaphore(max(1, concurrency))
    write_lock = asyncio.Lock()
    newly_done = 0
    t0 = time.time()

    connector = aiohttp.TCPConnector(limit=max(4, concurrency * 2))
    async with aiohttp.ClientSession(connector=connector) as http_sess:
        async def _worker(task: dict[str, Any]) -> None:
            nonlocal newly_done
            async with sem:
                res = await evaluate_task(http_sess, api_url, model_id, data_dir, task, sc_n=sc_n)
                async with write_lock:
                    with checkpoint_path.open("a", encoding="utf-8") as fp:
                        fp.write(json.dumps(res, ensure_ascii=False) + "\n")
                        fp.flush()
                    newly_done += 1
                    vm = res.get("vlm") or {}
                    if newly_done % 5 == 0 or newly_done == len(todo):
                        rate = newly_done / max(0.1, time.time() - t0)
                        _log(
                            f"[Stage 5 Cloud {newly_done}/{len(todo)}] {res['task_id']} -> "
                            f"{vm.get('verdict')} conf={vm.get('confidence')} ({rate * 60:.1f} tasks/min)"
                        )

        await asyncio.gather(*[_worker(t) for t in todo])

    return {"total": len(tasks), "completed": len(done_ids) + newly_done, "newly_done": newly_done, "elapsed_s": round(time.time() - t0, 1)}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Colab Stage 5 vLLM 高并发法医法庭")
    ap.add_argument("--tar", default=str(WORK_DIR / "colab_stage5_queue.tar"))
    ap.add_argument("--data-dir", default=str(WORK_DIR / "stage5_data"))
    ap.add_argument("--checkpoint", default=str(WORK_DIR / "stage5_verdicts.jsonl"))
    ap.add_argument("--model", default=DEFAULT_MODEL)
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--concurrency", type=int, default=16)
    ap.add_argument("--sc-n", type=int, default=3)
    ap.add_argument("--api-url", default="", help="复用已启动的 vLLM URL（调试/单测用）")
    ap.add_argument("--skip-install", action="store_true")
    args = ap.parse_args(argv)

    stop_evt = threading.Event()
    _start_heartbeat(stop_evt)
    vllm_proc: subprocess.Popen[str] | None = None
    try:
        data_dir = Path(args.data_dir)
        checkpoint_path = Path(args.checkpoint)
        checkpoint_path.parent.mkdir(parents=True, exist_ok=True)
        _ensure_env_and_download(args.model, Path(args.tar), data_dir, skip_install=args.skip_install or bool(args.api_url))

        api_url = args.api_url.rstrip("/") if args.api_url else f"http://127.0.0.1:{args.port}"
        if not args.api_url:
            vllm_proc = _start_vllm_server(args.model, args.port)

        summary = asyncio.run(
            run_batch(
                api_url=api_url,
                model_id=args.model,
                data_dir=data_dir,
                checkpoint_path=checkpoint_path,
                concurrency=args.concurrency,
                sc_n=args.sc_n,
            )
        )
        _log("Stage 5 云端批处理完成: " + json.dumps(summary, ensure_ascii=False))
        return 0
    finally:
        stop_evt.set()
        if vllm_proc is not None and vllm_proc.poll() is None:
            vllm_proc.terminate()
            try:
                vllm_proc.wait(timeout=15)
            except Exception:
                vllm_proc.kill()


if __name__ == "__main__":
    sys.exit(main())
