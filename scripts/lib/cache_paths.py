"""统一把项目运行期的模型缓存、CUDA/PIP 缓存和临时目录指到 D/E 盘。

必须在 import torch / insightface / cv2 等三方库之前调用，否则部分库会在
import 阶段就确定缓存目录。
"""
from __future__ import annotations

import os
from pathlib import Path

DEFAULT_CACHE_ROOT = Path(r"D:\Relocated\LIZIXUAN\Caches")
DEFAULT_TEMP_ROOT = Path(r"E:\Relocated\LIZIXUAN\Temp")


def configure_cache_env(
    cache_root: str | os.PathLike[str] | None = None,
    temp_root: str | os.PathLike[str] | None = None,
) -> dict[str, str]:
    """设置项目进程专用的缓存/临时环境变量并返回最终值。

    - HF/Torch/CUDA/PIP 等缓存使用 setdefault，尊重用户已有配置；
    - TMP/TEMP/TMPDIR 直接覆盖，因为用户级变量当前指向 C 盘 Temp。
    """
    root = Path(cache_root or os.environ.get("PIKPAK_CACHE_ROOT") or DEFAULT_CACHE_ROOT)
    temp = Path(temp_root or os.environ.get("PIKPAK_TEMP_ROOT") or DEFAULT_TEMP_ROOT)

    targets = {
        "HF_HOME": root / "huggingface",
        "HUGGINGFACE_HUB_CACHE": root / "huggingface" / "hub",
        "TRANSFORMERS_CACHE": root / "huggingface" / "hub",
        "HF_DATASETS_CACHE": root / "huggingface" / "datasets",
        "TORCH_HOME": root / "torch",
        "XDG_CACHE_HOME": root,
        "CUDA_CACHE_PATH": root / "cuda",
        "PIP_CACHE_DIR": root / "pip",
        "TMP": temp,
        "TEMP": temp,
        "TMPDIR": temp,
    }

    for key, path in targets.items():
        path.mkdir(parents=True, exist_ok=True)
        if key in ("TMP", "TEMP", "TMPDIR"):
            os.environ[key] = str(path)
        else:
            os.environ.setdefault(key, str(path))

    return {key: os.environ.get(key, "") for key in targets}
