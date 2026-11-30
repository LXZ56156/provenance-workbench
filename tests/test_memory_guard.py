import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib import memory_guard


def test_bounded_dict_put_lru_eviction():
    cache: dict[str, int] = {}
    for i in range(10):
        memory_guard.bounded_dict_put(cache, f"k{i}", i, max_entries=4)
    assert len(cache) == 4
    assert list(cache.keys()) == ["k6", "k7", "k8", "k9"]
    # 访问已存在键应刷新其最近使用顺序
    memory_guard.bounded_dict_put(cache, "k6", 60, max_entries=4)
    memory_guard.bounded_dict_put(cache, "k10", 10, max_entries=4)
    assert list(cache.keys()) == ["k8", "k9", "k6", "k10"]
    assert cache["k6"] == 60


def test_system_memory_status_and_trim():
    status = memory_guard.get_system_memory_status()
    assert isinstance(status, dict)
    assert "total_gb" in status and "avail_gb" in status
    if sys.platform == "win32":
        assert status["total_gb"] > 1.0
        assert status["avail_gb"] >= 0.0
    memory_guard.trim_process_working_set(release_cuda=False)


def test_spawn_with_memory_limit_win32():
    if sys.platform != "win32":
        return
    proc, job = memory_guard.spawn_with_memory_limit(
        [sys.executable, "-c", "import time; time.sleep(0.4)"],
        max_ram_gb=1.0,
        below_normal=True,
        kill_on_close=True,
    )
    try:
        assert job is not None
        info = memory_guard.query_job_memory_info(job)
        assert abs(info["job_limit_gb"] - 1.0) < 0.01
        assert abs(info["process_limit_gb"] - 1.0) < 0.01
        assert info["peak_process_mb"] >= 0.0
    finally:
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        memory_guard.close_process_job(proc.pid)


def test_discover_local_vlm_assets_prefers_low_ram_and_skips_heavy(tmp_path, monkeypatch):
    from lib import local_vlm_server

    fake_exe = tmp_path / "llama-server.exe"
    fake_exe.write_bytes(b"exe")
    monkeypatch.setattr(local_vlm_server, "DEFAULT_LLAMA_SERVER", fake_exe)
    monkeypatch.setattr(local_vlm_server, "DEFAULT_MODELS_DIR", tmp_path)
    monkeypatch.delenv("LOCAL_VLM_MODEL_PATH", raising=False)
    monkeypatch.delenv("LOCAL_VLM_MMPROJ_PATH", raising=False)
    monkeypatch.delenv("LOCAL_VLM_ALLOW_HEAVY", raising=False)
    monkeypatch.delenv("LOCAL_VLM_MODEL", raising=False)
    monkeypatch.setenv("LOCAL_VLM_MAX_GGUF_GB", "0.001")

    heavy_dir = tmp_path / "qwen3.6-35b-a3b-heretic" / "Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M"
    heavy_dir.mkdir(parents=True)
    heavy_gguf = heavy_dir / "Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M.gguf"
    heavy_gguf.write_bytes(b"0" * (3 * 1024 * 1024))  # ~0.0028 GB > 0.001 GB
    (tmp_path / "qwen3.6-35b-a3b-heretic" / "mmproj-Qwen3.6-35B-A3B-Abliterated-Heretic.gguf").write_bytes(b"mm")

    light_dir = tmp_path / "qwen3.5-9b-uncensored"
    light_dir.mkdir(parents=True)
    (light_dir / "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf").write_bytes(b"1" * 1024)
    (light_dir / "mmproj-Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-BF16.gguf").write_bytes(b"mm")

    picked = local_vlm_server.discover_local_vlm_assets()
    assert picked is not None
    assert picked["name"] == "qwen3.5-9b-uncensored"
    assert picked["is_moe"] is False

    # 删除轻量模型后，仅剩超过 LOCAL_VLM_MAX_GGUF_GB 的重量模型应被默认跳过
    (light_dir / "Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf").unlink()
    assert local_vlm_server.discover_local_vlm_assets() is None

    monkeypatch.setenv("LOCAL_VLM_ALLOW_HEAVY", "1")
    monkeypatch.delenv("LOCAL_VLM_MAX_GGUF_GB", raising=False)
    heavy_picked = local_vlm_server.discover_local_vlm_assets()
    assert heavy_picked is not None
    assert heavy_picked["name"] == "qwen3.6-35b-a3b-heretic"

