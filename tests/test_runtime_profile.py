import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.runtime_profile import (  # noqa: E402
    apply_runtime_profile_to_env,
    check_pause_flag,
    read_runtime_profile,
    write_runtime_profile,
)


def test_default_and_write_runtime_profile(tmp_path):
    default_prof = read_runtime_profile(tmp_path)
    assert default_prof["profile"] == "desktop"
    assert default_prof["effective"]["max_threads"] == 3
    assert default_prof["effective"]["dense_ngl"] == 14

    written = write_runtime_profile("idle", root=tmp_path, overrides={"dense_ngl": 28})
    assert written["profile"] == "idle"
    assert written["effective"]["max_threads"] == 6
    assert written["effective"]["dense_ngl"] == 28
    assert (tmp_path / "state" / "runtime-profile.json").exists()


def test_apply_runtime_profile_to_env(tmp_path, monkeypatch):
    write_runtime_profile("low", root=tmp_path)
    prof = apply_runtime_profile_to_env(tmp_path)
    assert prof["profile"] == "low"
    assert os.environ["PIKPAK_RUNTIME_PROFILE"] == "low"
    assert os.environ["PIKPAK_MAX_THREADS"] == "2"
    assert os.environ["LOCAL_VLM_DENSE_NGL"] == "10"
    assert os.environ["PIKPAK_CUDA_MEM_FRACTION"] == "0.5"


def test_check_pause_flag(tmp_path):
    run_id = "test-run-pause"
    lock_file = tmp_path / "runs" / ".twitter-workbench-run.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    lock_file.write_text(json.dumps({"run_id": run_id, "pid": os.getpid()}), encoding="utf-8")

    assert check_pause_flag(root=tmp_path) is False
    pause_file = tmp_path / "runs" / run_id / "pause.flag"
    pause_file.parent.mkdir(parents=True, exist_ok=True)
    pause_file.write_text("{}", encoding="utf-8")
    assert check_pause_flag(root=tmp_path) is True
