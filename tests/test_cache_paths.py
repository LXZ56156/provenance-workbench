import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.cache_paths import configure_cache_env


def test_configure_cache_env_redirects_temp_and_caches(tmp_path, monkeypatch):
    cache = tmp_path / "cache"
    temp = tmp_path / "temp"
    for key in (
        "HF_HOME",
        "HUGGINGFACE_HUB_CACHE",
        "TRANSFORMERS_CACHE",
        "HF_DATASETS_CACHE",
        "TORCH_HOME",
        "XDG_CACHE_HOME",
        "CUDA_CACHE_PATH",
        "PIP_CACHE_DIR",
        "TMP",
        "TEMP",
        "TMPDIR",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("TMP", r"C:\Users\example\AppData\Local\Temp")
    monkeypatch.setenv("TEMP", r"C:\Users\example\AppData\Local\Temp")

    values = configure_cache_env(cache_root=cache, temp_root=temp)

    assert values["HF_HOME"] == str(cache / "huggingface")
    assert values["HUGGINGFACE_HUB_CACHE"] == str(cache / "huggingface" / "hub")
    assert values["TORCH_HOME"] == str(cache / "torch")
    assert values["TMP"] == str(temp)
    assert values["TEMP"] == str(temp)
    assert values["TMPDIR"] == str(temp)
    assert (cache / "huggingface" / "hub").is_dir()
    assert temp.is_dir()


def test_configure_cache_env_preserves_existing_hf_home(tmp_path, monkeypatch):
    cache = tmp_path / "cache"
    temp = tmp_path / "temp"
    monkeypatch.setenv("HF_HOME", r"D:\existing\hf")

    values = configure_cache_env(cache_root=cache, temp_root=temp)

    assert values["HF_HOME"] == r"D:\existing\hf"
