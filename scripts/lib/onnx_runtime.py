"""ONNX Runtime CUDA 初始化与 InsightFace 共享加载助手。

优先在 RTX 4060 上启用 `CUDAExecutionProvider`（依赖 PyTorch 内置的 CUDA 12 / cuDNN 9 DLL），
失败或无 GPU 时自动回退 `CPUExecutionProvider`，消除各视觉模块重复初始化与 CPU 瓶颈。
"""
from __future__ import annotations

import os
import pathlib
import threading
from typing import Any

_DLL_LOCK = threading.Lock()
_DLL_READY = False
_FACE_APPS: dict[tuple[str, tuple[str, ...] | None, tuple[int, int]], Any] = {}
_FACE_LOCK = threading.Lock()


def ensure_cuda_dlls() -> None:
    """在导入 onnxruntime 前预加载 PyTorch CUDA/cuDNN 动态库（仅执行一次）。"""
    global _DLL_READY
    if _DLL_READY:
        return
    with _DLL_LOCK:
        if _DLL_READY:
            return
        try:
            import torch  # noqa: F401
            torch_lib = pathlib.Path(torch.__file__).parent / "lib"
            if torch_lib.is_dir():
                lib_str = str(torch_lib)
                if hasattr(os, "add_dll_directory"):
                    try:
                        os.add_dll_directory(lib_str)
                    except OSError:
                        pass
                if lib_str not in os.environ.get("PATH", ""):
                    os.environ["PATH"] = lib_str + os.pathsep + os.environ.get("PATH", "")
        except Exception:
            pass
        try:
            import onnxruntime as ort
            if hasattr(ort, "preload_dlls"):
                ort.preload_dlls(cuda=True, cudnn=True, directory="")
        except Exception:
            pass
        _DLL_READY = True


def preferred_providers(*, allow_cuda: bool = True) -> list[str]:
    """返回可用的 ONNX Runtime 执行后端列表（支持 PIKPAK_ORT_FORCE_CPU 互斥让渡显存）。"""
    import os
    if not allow_cuda or os.environ.get("PIKPAK_ORT_FORCE_CPU", "").strip().lower() in ("1", "true", "yes"):
        return ["CPUExecutionProvider"]
    ensure_cuda_dlls()
    try:
        import onnxruntime as ort
        avail = set(ort.get_available_providers())
    except Exception:
        avail = {"CPUExecutionProvider"}
    if "CUDAExecutionProvider" in avail:
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]
    return ["CPUExecutionProvider"]


def create_ort_session(
    model_path: str | pathlib.Path,
    *,
    allow_cuda: bool = True,
    intra_threads: int = 4,
):
    """创建优先 CUDA 的 ONNX InferenceSession，并带 CPU 安全回退。"""
    ensure_cuda_dlls()
    import onnxruntime as ort

    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.intra_op_num_threads = intra_threads
    providers = preferred_providers(allow_cuda=allow_cuda)
    try:
        return ort.InferenceSession(str(model_path), sess_options=opts, providers=providers)
    except Exception:
        return ort.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])


def get_shared_face_app(
    model_root: str | pathlib.Path,
    *,
    allowed_modules: list[str] | None = None,
    det_size: tuple[int, int] = (640, 640),
    allow_cuda: bool = True,
):
    """获取线程安全的共享 InsightFace FaceAnalysis 实例（默认开启 CUDA）。"""
    key_mods = tuple(allowed_modules) if allowed_modules is not None else None
    key = (str(pathlib.Path(model_root).resolve()), key_mods, det_size)
    with _FACE_LOCK:
        if key in _FACE_APPS:
            return _FACE_APPS[key]
        ensure_cuda_dlls()
        providers = preferred_providers(allow_cuda=allow_cuda)
        ctx_id = 0 if "CUDAExecutionProvider" in providers else -1
        try:
            from insightface.app import FaceAnalysis
            app = FaceAnalysis(
                name="buffalo_l",
                root=str(model_root),
                providers=providers,
                allowed_modules=allowed_modules,
            )
            app.prepare(ctx_id=ctx_id, det_size=det_size)
        except Exception:
            try:
                from insightface.app import FaceAnalysis
                app = FaceAnalysis(
                    name="buffalo_l",
                    root=str(model_root),
                    providers=["CPUExecutionProvider"],
                    allowed_modules=allowed_modules,
                )
                app.prepare(ctx_id=-1, det_size=det_size)
            except Exception:
                app = None
        _FACE_APPS[key] = app
        return app


def is_plausible_face_detection(
    face: Any,
    *,
    min_score: float = 0.45,
    min_size: float = 24.0,
) -> bool:
    """结合检测框长宽比与 5 点关键点几何分布过滤皮肤/肢体类误检假脸。"""
    det = float(getattr(face, "det_score", 0.0))
    if det < min_score:
        return False
    bbox = getattr(face, "bbox", None)
    if bbox is None:
        return False
    x1, y1, x2, y2 = [float(v) for v in bbox]
    bw, bh = x2 - x1, y2 - y1
    if min(bw, bh) < min_size:
        return False
    # 过滤极端扁平或瘦长框（真实人脸即便歪头/侧脸一般也不超过 1.5:1 宽高比）
    if (bw / bh) > 1.50 or (bh / bw) > 1.90:
        return False
    kps = getattr(face, "kps", None)
    if kps is not None:
        try:
            pts = [[float(p[0]), float(p[1])] for p in kps]
        except Exception:
            pts = []
        if len(pts) >= 5:
            xs = [p[0] for p in pts[:5]]
            ys = [p[1] for p in pts[:5]]
            span_x = (max(xs) - min(xs)) / bw
            span_y = (max(ys) - min(ys)) / bh
            # 五官聚集在同一小点（如臀部/皮肤褶皱误检 span_x~0.11）直接剔除
            if max(span_x, span_y) < 0.28 or min(span_x, span_y) < 0.18:
                return False
            eye_cx = (pts[0][0] + pts[1][0]) * 0.5
            eye_cy = (pts[0][1] + pts[1][1]) * 0.5
            mouth_cx = (pts[3][0] + pts[4][0]) * 0.5
            mouth_cy = (pts[3][1] + pts[4][1]) * 0.5
            eye_mouth_dist = (((mouth_cx - eye_cx) ** 2 + (mouth_cy - eye_cy) ** 2) ** 0.5) / max(bw, bh)
            if eye_mouth_dist < 0.12:
                return False
            if det < 0.58 and eye_mouth_dist < 0.16:
                return False
    return True


def extract_face_records(
    app: Any,
    image_bgr: Any,
    *,
    min_score: float = 0.45,
    min_size: float = 24.0,
    prefer_female: bool = False,
) -> list[dict[str, Any]]:
    """从 BGR 图像中提取人脸向量、关键点与性别（可选优先女演员过滤）。"""
    if app is None or image_bgr is None:
        return []
    try:
        faces = app.get(image_bgr)
    except Exception:
        return []

    records: list[dict[str, Any]] = []
    for face in faces:
        if not is_plausible_face_detection(face, min_score=min_score, min_size=min_size):
            continue
        det = float(getattr(face, "det_score", 0.0))
        x1, y1, x2, y2 = [float(v) for v in face.bbox]
        bw, bh = x2 - x1, y2 - y1
        emb = getattr(face, "embedding", None)
        vec = None
        if emb is not None:
            import numpy as np
            arr = np.asarray(emb, dtype=np.float32)
            norm = float(np.linalg.norm(arr))
            if norm > 0:
                vec = arr / norm
        raw_gender = getattr(face, "gender", None)
        gender = int(raw_gender) if raw_gender is not None else None
        kps = getattr(face, "kps", None)
        lmk106 = getattr(face, "landmark_2d_106", None)
        records.append({
            "bbox": (x1, y1, x2, y2),
            "area": bw * bh,
            "det_score": det,
            "gender": gender,  # 0=女性, 1=男性
            "embedding": vec,
            "kps": kps,
            "landmark_2d_106": lmk106,
        })

    if prefer_female and len(records) >= 2:
        females = [r for r in records if r["gender"] == 0]
        if females:
            return females
    return records


def clear_shared_face_apps() -> None:
    """释放共享 InsightFace ONNX CUDA 实例，避免与 PyTorch Reranker / llama-server 争抢显存。"""
    import gc
    with _FACE_LOCK:
        _FACE_APPS.clear()
    gc.collect()
