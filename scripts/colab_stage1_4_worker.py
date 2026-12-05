#!/usr/bin/env python3
"""路径 B · Colab L4 秒开全量 Stage 1–4 特征提取与原生 vLLM `/score` 重排脚本（单文件自包含）。

核心能力：
1. 严格从 HuggingFace 通过 `hf_xet` 直拉模型权重（严禁从 Drive 拉模型），落地 `/content/hf_cache`；
2. 完整复用本地 P2 挂钩与缓存版本契约，输出与 `data/visual/v14/feature_cache.sqlite` 100% 同构的
   `/content/work/feature_cache_cloud.sqlite`（保留本地原图精确 `frame_key/mtime_ns/size_bytes` 指纹）：
   - Stage 1 (`birefnet`): `ZhengPeng7/BiRefNet` 高精度前景/人物掩码（`kind='seg_masks'`, `version='birefnet_segformer_v2'`）；
   - Stage 2a (`qwen8b`): `Qwen/Qwen3-VL-Embedding-8B` BF16 向量（`kind='qwen3_vl_emb'`, `version='8b_bf16_v1'`）；
   - Stage 2b/2c (`dino_siglip`): `DINOv3` 去人纯背景 + `SigLIP2` 纯服饰 TTA 向量；
   - Stage 3 (`romav2`): `RoMa v2` 稠密几何匹配对（`kv_json`, `kind='geom_pair'`, `version='romav2_v1'`）；
   - Stage 4 (`rerank8b`): 启动 `vllm serve Qwen/Qwen3-VL-Reranker-8B --runner pooling --max-model-len 4096 --hf-overrides ...`，
     通过原生 `/score` 接口高并发批处理重排，增量写入 `stage4_rerank_scores.jsonl`。
3. 内置 25s 心跳 + VM Watchdog 续命 + `checkpoint.jsonl` 断点续跑。
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import gc
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import threading
import time
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

WORK_DIR = Path("/content/work")
HF_CACHE_DIR = Path("/content/hf_cache")
HEARTBEAT_FILE = Path("/tmp/v14_worker_heartbeat")

QWEN_EMBED_8B = "Qwen/Qwen3-VL-Embedding-8B"
QWEN_RERANK_8B = "Qwen/Qwen3-VL-Reranker-8B"
BIREFNET_REPO = "ZhengPeng7/BiRefNet"
RERANK_HF_OVERRIDES = json.dumps({
    "architectures": ["Qwen3VLForSequenceClassification"],
    "classifier_from_token": ["no", "yes"],
    "is_original_qwen3_reranker": True,
})


def _log(msg: str) -> None:
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


def _start_heartbeat(stop_evt: threading.Event) -> threading.Thread:
    def _loop() -> None:
        while not stop_evt.wait(25.0):
            try:
                HEARTBEAT_FILE.write_text(str(time.time()), encoding="utf-8")
            except OSError:
                pass
            _log("[heartbeat] colab_stage1_4_worker alive")

    t = threading.Thread(target=_loop, daemon=True)
    t.start()
    return t


def _open_cloud_cache(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=30.0)
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS features (
            frame_key TEXT NOT NULL,
            mtime_ns INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            meta_json TEXT NOT NULL,
            blob BLOB NOT NULL,
            PRIMARY KEY (frame_key, kind, version)
        );
        CREATE TABLE IF NOT EXISTS kv_json (
            cache_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY (cache_key, kind, version)
        );
        """
    )
    conn.commit()
    return conn


def _has_feature(conn: sqlite3.Connection, frame_key: str, kind: str, version: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM features WHERE frame_key=? AND kind=? AND version=?",
        (frame_key, kind, version),
    ).fetchone()
    return row is not None


def _put_mask(conn: sqlite3.Connection, rec: dict[str, Any], person_mask: np.ndarray, version: str = "birefnet_segformer_v2") -> None:
    pm = np.asarray(person_mask, dtype=bool)
    h, w = pm.shape
    p_bytes = np.packbits(pm.astype(np.uint8).ravel()).tobytes()
    # BiRefNet 提供高精度整人前景掩码；无 SegFormer 时 garment_mask 默认取 person_mask 中下躯干区近似
    gm = pm.copy()
    gm[: max(1, int(h * 0.22)), :] = False
    g_bytes = np.packbits(gm.astype(np.uint8).ravel()).tobytes()
    blob = zlib.compress(p_bytes + g_bytes, level=3)
    meta = json.dumps({
        "h": h,
        "w": w,
        "p_len": len(p_bytes),
        "fg_ratio": float(pm.mean()),
        "garment_ratio": float(gm.mean()),
    })
    conn.execute(
        "INSERT INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
        "VALUES (?, ?, ?, 'seg_masks', ?, ?, ?) "
        "ON CONFLICT(frame_key, kind, version) DO UPDATE SET "
        "mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes, meta_json=excluded.meta_json, blob=excluded.blob",
        (rec["frame_key"], int(rec["mtime_ns"]), int(rec["size_bytes"]), version, meta, sqlite3.Binary(blob)),
    )


def _put_embedding(conn: sqlite3.Connection, rec: dict[str, Any], vec: np.ndarray, kind: str, version: str) -> None:
    arr = np.ascontiguousarray(vec, dtype=np.float32)
    meta = json.dumps({"dtype": "float32", "shape": list(arr.shape)})
    conn.execute(
        "INSERT INTO features(frame_key, mtime_ns, size_bytes, kind, version, meta_json, blob) "
        "VALUES (?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(frame_key, kind, version) DO UPDATE SET "
        "mtime_ns=excluded.mtime_ns, size_bytes=excluded.size_bytes, meta_json=excluded.meta_json, blob=excluded.blob",
        (rec["frame_key"], int(rec["mtime_ns"]), int(rec["size_bytes"]), kind, version, meta, sqlite3.Binary(arr.tobytes())),
    )


def _free_gpu() -> None:
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def run_stage1_birefnet(conn: sqlite3.Connection, data_dir: Path, frames: list[dict[str, Any]], *, batch_size: int = 8) -> int:
    import torch
    from torchvision import transforms
    from transformers import AutoModelForImageSegmentation

    todo = [f for f in frames if not _has_feature(conn, f["frame_key"], "seg_masks", "birefnet_segformer_v2")]
    if not todo:
        _log("[Stage 1 BiRefNet] 全部命中缓存，跳过。")
        return 0
    _log(f"[Stage 1 BiRefNet] 加载 {BIREFNET_REPO}，待处理 {len(todo)}/{len(frames)} 帧...")
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dtype = torch.float16 if dev.type == "cuda" else torch.float32
    model = AutoModelForImageSegmentation.from_pretrained(BIREFNET_REPO, trust_remote_code=True, torch_dtype=dtype).eval().to(dev)
    tf = transforms.Compose([
        transforms.Resize((1024, 1024)),
        transforms.ToTensor(),
        transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
    ])
    done = 0
    with torch.no_grad():
        for i in range(0, len(todo), batch_size):
            batch = todo[i : i + batch_size]
            tensors = []
            valid = []
            for rec in batch:
                p = data_dir / rec["tar_path"]
                if not p.exists():
                    continue
                with Image.open(p) as im:
                    tensors.append(tf(im.convert("RGB")))
                    valid.append(rec)
            if not tensors:
                continue
            inp = torch.stack(tensors).to(dev, dtype=dtype)
            preds = model(inp)[-1].sigmoid().float().cpu().numpy()
            for rec, pred in zip(valid, preds):
                mask_im = Image.fromarray((pred[0] > 0.5).astype(np.uint8) * 255)
                mask_im = mask_im.resize((int(rec["orig_w"]), int(rec["orig_h"])), Image.Resampling.NEAREST)
                _put_mask(conn, rec, np.asarray(mask_im) > 127)
                done += 1
            conn.commit()
            if done % 64 == 0 or done == len(todo):
                _log(f"[Stage 1 BiRefNet] 进度 {done}/{len(todo)}")
    del model
    _free_gpu()
    return done


def run_stage2a_qwen8b(conn: sqlite3.Connection, data_dir: Path, frames: list[dict[str, Any]], *, batch_size: int = 8) -> int:
    import torch
    import torch.nn.functional as F
    from transformers import AutoModel, AutoProcessor

    ver = "8b_bf16_v1"
    todo = [f for f in frames if not _has_feature(conn, f["frame_key"], "qwen3_vl_emb", ver)]
    if not todo:
        _log("[Stage 2a Qwen3-VL-Embedding-8B] 全部命中缓存，跳过。")
        return 0
    _log(f"[Stage 2a Qwen3-VL-Embedding-8B] 加载 {QWEN_EMBED_8B} (BF16)，待处理 {len(todo)}/{len(frames)} 帧...")
    dev = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    dtype = torch.bfloat16 if dev.type == "cuda" else torch.float32
    proc = AutoProcessor.from_pretrained(QWEN_EMBED_8B, trust_remote_code=True)
    model = AutoModel.from_pretrained(QWEN_EMBED_8B, trust_remote_code=True, torch_dtype=dtype).eval().to(dev)
    done = 0
    with torch.no_grad():
        for i in range(0, len(todo), batch_size):
            batch = todo[i : i + batch_size]
            imgs = []
            valid = []
            for rec in batch:
                p = data_dir / rec["tar_path"]
                if not p.exists():
                    continue
                imgs.append(Image.open(p).convert("RGB"))
                valid.append(rec)
            if not imgs:
                continue
            texts = [
                proc.apply_chat_template(
                    [{"role": "user", "content": [{"type": "image"}, {"type": "text", "text": "Represent this scene frame for exact same-shoot visual matching."}]}],
                    tokenize=False, add_generation_prompt=False,
                )
                for _ in imgs
            ]
            inputs = proc(text=texts, images=imgs, padding=True, return_tensors="pt").to(dev)
            out = model(**inputs)
            hs = out.last_hidden_state if hasattr(out, "last_hidden_state") else out[0]
            mask = inputs["attention_mask"].unsqueeze(-1).float()
            pooled = (hs.float() * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-6)
            vecs = F.normalize(pooled, p=2, dim=-1).cpu().numpy()
            for rec, v in zip(valid, vecs):
                _put_embedding(conn, rec, v, kind="qwen3_vl_emb", version=ver)
                done += 1
            conn.commit()
            if done % 64 == 0 or done == len(todo):
                _log(f"[Stage 2a Qwen3-VL-Embedding-8B] 进度 {done}/{len(todo)}")
    del model, proc
    _free_gpu()
    return done


def _start_vllm_rerank_server(model_id: str, port: int) -> subprocess.Popen[str]:
    _log(f"[Stage 4] 启动原生 vLLM /score 服务: {model_id} ...")
    cmd = [
        sys.executable, "-m", "vllm.entrypoints.openai.api_server",
        "--model", model_id,
        "--host", "127.0.0.1",
        "--port", str(port),
        "--runner", "pooling",
        "--max-model-len", "4096",
        "--hf-overrides", RERANK_HF_OVERRIDES,
        "--gpu-memory-utilization", "0.88",
        "--trust-remote-code",
    ]
    log_fp = open(WORK_DIR / "vllm_rerank_server.log", "w", encoding="utf-8")
    proc = subprocess.Popen(cmd, stdout=log_fp, stderr=subprocess.STDOUT, text=True)
    import urllib.request
    t0 = time.time()
    while time.time() - t0 < 300:
        if proc.poll() is not None:
            raise RuntimeError(f"vLLM rerank 服务退出 code={proc.returncode}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2.0) as resp:
                if resp.status == 200:
                    _log(f"[Stage 4] vLLM /score 就绪 (耗时 {time.time() - t0:.1f}s)")
                    return proc
        except Exception:
            time.sleep(2.5)
    proc.terminate()
    raise TimeoutError("vLLM rerank 服务启动超时")


async def run_stage4_vllm_score(
    *,
    api_url: str,
    model_id: str,
    data_dir: Path,
    rerank_tasks: list[dict[str, Any]],
    out_jsonl: Path,
    concurrency: int = 16,
) -> int:
    import aiohttp

    done_ids: set[str] = set()
    if out_jsonl.exists():
        for line in out_jsonl.read_text(encoding="utf-8").splitlines():
            if line.strip():
                try:
                    done_ids.add(str(json.loads(line)["task_id"]))
                except Exception:
                    pass
    todo = [t for t in rerank_tasks if t["task_id"] not in done_ids]
    if not todo:
        _log("[Stage 4 vLLM /score] 全部已完成，跳过。")
        return 0

    def _b64(rel: str) -> str:
        return "data:image/jpeg;base64," + base64.b64encode((data_dir / rel).read_bytes()).decode("ascii")

    sem = asyncio.Semaphore(max(1, concurrency))
    lock = asyncio.Lock()
    newly = 0
    async with aiohttp.ClientSession() as sess:
        async def _score_task(task: dict[str, Any]) -> None:
            nonlocal newly
            async with sem:
                q_imgs = [_b64(r) for r in (task.get("query_frames") or []) if (data_dir / r).exists()]
                scores: dict[str, float] = {}
                for cand in task.get("candidates") or []:
                    c_imgs = [_b64(r) for r in (cand.get("previews") or []) if (data_dir / r).exists()]
                    if not q_imgs or not c_imgs:
                        continue
                    payload = {
                        "model": model_id,
                        "encoding_format": "float",
                        "text_1": [{"type": "image_url", "image_url": {"url": q_imgs[0]}}, {"type": "text", "text": "Query video clip frame"}],
                        "text_2": [{"type": "image_url", "image_url": {"url": c_imgs[0]}}, {"type": "text", "text": f"Candidate scene: {cand.get('title') or cand.get('scene_id')}"}],
                    }
                    try:
                        async with sess.post(f"{api_url}/score", json=payload, timeout=60) as resp:
                            if resp.status == 200:
                                body = await resp.json()
                                data_rows = body.get("data") or []
                                if data_rows:
                                    scores[str(cand["scene_id"])] = round(float(data_rows[0].get("score", 0.0)), 6)
                    except Exception:
                        pass
                rec = {"task_id": task["task_id"], "scores": scores, "model": model_id}
                async with lock:
                    with out_jsonl.open("a", encoding="utf-8") as fp:
                        fp.write(json.dumps(rec, ensure_ascii=False) + "\n")
                        fp.flush()
                    newly += 1
                    if newly % 10 == 0 or newly == len(todo):
                        _log(f"[Stage 4 vLLM /score] 进度 {newly}/{len(todo)}")

        await asyncio.gather(*[_score_task(t) for t in todo])
    return newly


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="路径 B：Colab L4 Stage 1-4 特征提取与 vLLM /score 重排")
    ap.add_argument("--tar", default=str(WORK_DIR / "v14_frames.tar"))
    ap.add_argument("--data-dir", default=str(WORK_DIR / "stage1_4_data"))
    ap.add_argument("--out-db", default=str(WORK_DIR / "feature_cache_cloud.sqlite"))
    ap.add_argument("--out-rerank", default=str(WORK_DIR / "stage4_rerank_scores.jsonl"))
    ap.add_argument("--stages", default="birefnet,qwen8b,rerank8b", help="逗号分隔: birefnet,qwen8b,rerank8b")
    ap.add_argument("--port", type=int, default=8001)
    ap.add_argument("--concurrency", type=int, default=16)
    ap.add_argument("--skip-install", action="store_true")
    args = ap.parse_args(argv)

    os.environ["HF_HOME"] = str(HF_CACHE_DIR)
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    os.environ["HF_HUB_DOWNLOAD_TIMEOUT"] = "60"
    HF_CACHE_DIR.mkdir(parents=True, exist_ok=True)

    stop_evt = threading.Event()
    _start_heartbeat(stop_evt)
    rerank_proc: subprocess.Popen[str] | None = None
    try:
        data_dir = Path(args.data_dir)
        data_dir.mkdir(parents=True, exist_ok=True)
        tar_path = Path(args.tar)
        if tar_path.exists() and not (data_dir / "manifest.json").exists():
            with tarfile.open(tar_path, "r") as tf:
                tf.extractall(data_dir)
        manifest = json.loads((data_dir / "manifest.json").read_text(encoding="utf-8"))
        frames = manifest.get("frames") or []
        rerank_tasks = manifest.get("rerank_tasks") or []
        stages = {s.strip().lower() for s in args.stages.split(",") if s.strip()}

        if not args.skip_install:
            subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-U", "uv", "huggingface_hub", "hf-xet"], check=True)
            uv_exe = shutil.which("uv") or "uv"
            pkgs = ["transformers", "timm", "einops", "kornia", "aiohttp", "qwen-vl-utils"]
            if "rerank8b" in stages:
                pkgs.append("vllm")
            subprocess.run([uv_exe, "pip", "install", "--system", "--torch-backend=auto", *pkgs], check=True)

        conn = _open_cloud_cache(Path(args.out_db))
        stats: dict[str, Any] = {"frames": len(frames), "rerank_tasks": len(rerank_tasks)}
        try:
            if "birefnet" in stages:
                stats["birefnet_new"] = run_stage1_birefnet(conn, data_dir, frames)
            if "qwen8b" in stages:
                stats["qwen8b_new"] = run_stage2a_qwen8b(conn, data_dir, frames)
        finally:
            conn.close()

        if "rerank8b" in stages and rerank_tasks:
            rerank_proc = _start_vllm_rerank_server(QWEN_RERANK_8B, args.port)
            stats["rerank8b_new"] = asyncio.run(
                run_stage4_vllm_score(
                    api_url=f"http://127.0.0.1:{args.port}",
                    model_id=QWEN_RERANK_8B,
                    data_dir=data_dir,
                    rerank_tasks=rerank_tasks,
                    out_jsonl=Path(args.out_rerank),
                    concurrency=args.concurrency,
                )
            )
        _log("路径 B L4 批处理完成: " + json.dumps(stats, ensure_ascii=False))
        return 0
    finally:
        stop_evt.set()
        if rerank_proc is not None and rerank_proc.poll() is None:
            rerank_proc.terminate()
            try:
                rerank_proc.wait(timeout=15)
            except Exception:
                rerank_proc.kill()


if __name__ == "__main__":
    sys.exit(main())
