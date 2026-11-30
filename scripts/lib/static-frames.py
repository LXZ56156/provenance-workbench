"""Bounded still extraction. Signed endpoints enter through stdin and never leave it.

This helper is intentionally not a player or a downloader. The JS coordinator owns
fresh official metadata/claim validation; this module checks the network contract
and writes at most three original-resolution PNG stills in its worker directory.
"""

import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit
import uuid
import zlib


class FrameError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def identifier(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value) or ".." in value:
        raise FrameError("INVALID_IDENTIFIER")
    return value


def positive(value, name, integer=False):
    if isinstance(value, bool):
        raise FrameError("INVALID_" + name)
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise FrameError("INVALID_" + name) from None
    if not math.isfinite(result) or result <= 0 or (integer and not result.is_integer()):
        raise FrameError("INVALID_" + name)
    return int(result) if integer else result


def timestamps(duration, values=None, max_frames=3):
    duration = positive(duration, "DURATION")
    if isinstance(max_frames, bool) or not isinstance(max_frames, int) or not 1 <= max_frames <= 20:
        raise FrameError("INVALID_MAX_FRAMES")
    if values is None:
        values = [round(duration * ratio, 6) for ratio in (0.15, 0.5, 0.85)]
    if not isinstance(values, list) or not 1 <= len(values) <= max_frames:
        raise FrameError("INVALID_TIMESTAMPS")
    result = []
    for value in values:
        if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) or not 0 <= value < duration:
            raise FrameError("INVALID_TIMESTAMPS")
        rounded = round(value, 6)
        if rounded >= duration or rounded in result:
            raise FrameError("INVALID_TIMESTAMPS")
        result.append(rounded)
    return result


def safe_worker_path(root, run_id, worker_id, task_id):
    root = Path(root).absolute()
    relative = Path("runs") / identifier(run_id) / "workers" / identifier(worker_id) / "frames" / identifier(task_id)
    target = root / relative
    # Check all existing ancestors, including the configured root, before mkdir.
    for candidate in (root, *target.parents, target):
        if candidate.is_symlink():
            raise FrameError("SYMLINK_PATH_REJECTED")
    if not target.resolve().is_relative_to(root.resolve()):
        raise FrameError("OUTPUT_PATH_ESCAPE")
    return target


def endpoint_parts(url):
    try:
        target = urlsplit(url)
        if target.scheme != "https" or not re.fullmatch(r"dl-[A-Za-z0-9-]+\.mypikpak\.com", target.hostname or "", re.I) or target.port not in (None, 443) or target.username or target.password or target.fragment:
            raise FrameError("ENDPOINT_NOT_APPROVED_HTTPS")
        return target
    except (TypeError, ValueError):
        raise FrameError("ENDPOINT_NOT_APPROVED_HTTPS") from None


def proxy_parts(proxy):
    try:
        parsed = urlsplit(proxy)
        if parsed.scheme != "http" or not parsed.hostname or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
            raise FrameError("INVALID_PROXY")
        return parsed.hostname, parsed.port or 80
    except (TypeError, ValueError):
        raise FrameError("INVALID_PROXY") from None


def open_https(proxy, hostname, timeout, connection_factory=http.client.HTTPSConnection):
    host, port = proxy_parts(proxy)
    connection = connection_factory(host, port, timeout=timeout)
    connection.set_tunnel(hostname, port=443, headers={"Host": hostname})
    return connection


def neutral_preflight(proxy, timeout=12, connection_factory=http.client.HTTPSConnection):
    connection = None
    try:
        connection = open_https(proxy, "example.com", timeout, connection_factory)
        connection.request("GET", "/", headers={"Host": "example.com", "Accept-Encoding": "identity", "Connection": "close"})
        response = connection.getresponse()
        if response.status != 200:
            raise FrameError("NEUTRAL_HTTPS_FAILED")
        received = len(response.read(2048))
        if not received:
            raise FrameError("NEUTRAL_HTTPS_FAILED")
        return {"status": 200, "response_bytes": received, "passed": True}
    except FrameError:
        raise
    except Exception:
        raise FrameError("NEUTRAL_HTTPS_FAILED") from None
    finally:
        if connection is not None:
            connection.close()


def range_preflight(url, expected_size, proxy, timeout=12, connection_factory=http.client.HTTPSConnection):
    target = endpoint_parts(url)
    expected_size = positive(expected_size, "SIZE", integer=True)
    connection = None
    try:
        connection = open_https(proxy, target.hostname, timeout, connection_factory)
        request_target = urlunsplit(("", "", target.path or "/", target.query, ""))
        connection.request("GET", request_target, headers={"Host": target.hostname, "Range": "bytes=0-0", "Accept-Encoding": "identity", "Connection": "close"})
        response = connection.getresponse()
        content_range = response.getheader("Content-Range")
        content_length = response.getheader("Content-Length")
        match = re.fullmatch(r"bytes\s+0-0/(\d+)", content_range or "", re.I)
        if response.status != 206 or not match or int(match.group(1)) != expected_size or content_length != "1":
            raise FrameError("RANGE_CONTRACT_FAILED")
        if len(response.read(2)) != 1:
            raise FrameError("RANGE_BYTE_COUNT_FAILED")
        # Persist only normalized values, never untrusted headers or endpoint URL.
        return {"status": 206, "content_range": f"bytes 0-0/{expected_size}", "content_length": 1, "bytes_received": 1, "passed": True}
    except FrameError:
        raise
    except Exception:
        raise FrameError("RANGE_REQUEST_FAILED") from None
    finally:
        if connection is not None:
            connection.close()


def png_metadata(filename, expected_width, expected_height):
    data = Path(filename).read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise FrameError("INVALID_PNG")
    offset, width, height, saw_idat, saw_end = 8, None, None, False, False
    while offset + 12 <= len(data):
        length = struct.unpack(">I", data[offset:offset + 4])[0]
        kind = data[offset + 4:offset + 8]
        end = offset + 12 + length
        if end > len(data):
            raise FrameError("INVALID_PNG")
        body = data[offset + 8:offset + 8 + length]
        crc = struct.unpack(">I", data[offset + 8 + length:end])[0]
        if zlib.crc32(kind + body) & 0xFFFFFFFF != crc:
            raise FrameError("INVALID_PNG")
        if offset == 8:
            if kind != b"IHDR" or length != 13:
                raise FrameError("INVALID_PNG")
            width, height = struct.unpack(">II", body[:8])
        if kind == b"IDAT":
            saw_idat = True
        if kind == b"IEND":
            if length or end != len(data):
                raise FrameError("INVALID_PNG")
            saw_end = True
            break
        offset = end
    if not saw_idat or not saw_end or (width, height) != (expected_width, expected_height):
        raise FrameError("PNG_DIMENSION_OR_STRUCTURE_MISMATCH")
    return {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "width": width, "height": height}


def ffmpeg_command(executable, proxy, url, seconds, output):
    return [executable, "-nostdin", "-hide_banner", "-loglevel", "error", "-http_proxy", proxy,
            "-seekable", "1", "-rw_timeout", "15000000", "-ss", f"{seconds:.6f}", "-noautorotate", "-i", url,
            "-map", "0:v:0", "-frames:v", "1", "-an", "-sn", "-dn", "-n", str(output)]


def lease_deadline(expires_at):
    try:
        expiry = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
        if expiry.tzinfo is None or expiry <= datetime.now(timezone.utc):
            raise FrameError("CLAIM_EXPIRED")
        return expiry
    except (AttributeError, TypeError, ValueError):
        raise FrameError("CLAIM_EXPIRED") from None


def extract(config, connection_factory=http.client.HTTPSConnection, process_run=subprocess.run, which=shutil.which):
    started = time.perf_counter()
    outputs = []
    result = {"schema_version": 1, "status": "blocked", "frames": [], "full_media_saved": False,
              "audio_decoded": False, "signed_endpoint_persisted": False, "visual_review_performed": False,
              "timings_ms": {}}
    def elapsed(since):
        return round((time.perf_counter() - since) * 1000, 3)
    try:
        endpoint_parts(config.get("url"))
        proxy = config.get("proxy", "http://127.0.0.1:7897")
        proxy_parts(proxy)
        size = positive(config.get("expected_size"), "SIZE", integer=True)
        width = positive(config.get("expected_width"), "WIDTH", integer=True)
        height = positive(config.get("expected_height"), "HEIGHT", integer=True)
        planned = timestamps(config.get("duration_seconds"), config.get("timestamps_seconds"),
                             config.get("max_frames", 3))
        concurrency = config.get("frame_concurrency", 1)
        if isinstance(concurrency, bool) or not isinstance(concurrency, int) or not 1 <= concurrency <= 3:
            raise FrameError("INVALID_FRAME_CONCURRENCY")
        concurrency = min(concurrency, len(planned))
        result["frame_concurrency"] = concurrency
        output_dir = safe_worker_path(config["root"], config["run_id"], config["worker_id"], config["task_id"])
        executable = which("ffmpeg")
        if not executable:
            raise FrameError("FFMPEG_UNAVAILABLE")
        lease_deadline(config.get("claim_expires_at"))
        stage_started = time.perf_counter()
        result["neutral_https"] = neutral_preflight(proxy, connection_factory=connection_factory)
        result["timings_ms"]["neutral_https"] = elapsed(stage_started)
        lease_deadline(config.get("claim_expires_at"))
        stage_started = time.perf_counter()
        result["range_preflight"] = range_preflight(config["url"], size, proxy, connection_factory=connection_factory)
        result["timings_ms"]["range_preflight"] = elapsed(stage_started)
        output_dir.mkdir(parents=True, exist_ok=True)
        outputs = [output_dir / f"{identifier(config['task_id'])}-{seconds:.6f}s-{uuid.uuid4().hex[:12]}.png" for seconds in planned]
        def extract_one(index):
            frame_started = time.perf_counter()
            seconds, output = planned[index], outputs[index]
            expiry = lease_deadline(config.get("claim_expires_at"))
            seconds_left = (expiry - datetime.now(timezone.utc)).total_seconds()
            command = ffmpeg_command(executable, proxy, config["url"], seconds, output)
            process = process_run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  timeout=min(30, seconds_left), check=False)
            ffmpeg_ms = elapsed(frame_started)
            if process.returncode != 0 or not output.is_file():
                raise FrameError("FFMPEG_FRAME_FAILED")
            validation_started = time.perf_counter()
            metadata = png_metadata(output, width, height)
            lease_deadline(config.get("claim_expires_at"))
            return {**metadata, "path": output.relative_to(Path(config["root"]).absolute()).as_posix(),
                    "seconds": seconds, "time_seconds": seconds, "visual_review_status": "pending_view_image",
                    "timings_ms": {"ffmpeg": ffmpeg_ms, "png_validation": elapsed(validation_started), "total": elapsed(frame_started)}}
        stage_started = time.perf_counter()
        if concurrency == 1:
            result["frames"] = [extract_one(index) for index in range(len(planned))]
        else:
            # map returns input order. The context waits for every started process
            # even after failure, so cleanup cannot race a late PNG writer.
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                result["frames"] = list(pool.map(extract_one, range(len(planned))))
        result["timings_ms"]["frame_extraction"] = elapsed(stage_started)
        lease_deadline(config.get("claim_expires_at"))
        result["status"] = "prepared"
    except FrameError as error:
        result["error_code"] = error.code
    except subprocess.TimeoutExpired:
        result["error_code"] = "FFMPEG_TIMEOUT"
    except Exception:
        result["error_code"] = "FRAME_PREPARATION_FAILED"
    if result["status"] != "prepared":
        # Only UUID outputs owned by this invocation, after all workers joined.
        for output in outputs:
            output.unlink(missing_ok=True)
        result["frames"] = []
    result["timings_ms"]["total"] = elapsed(started)
    return result


def main():
    try:
        config = json.load(sys.stdin)
        result = extract(config)
    except Exception:
        result = {"schema_version": 1, "status": "blocked", "error_code": "INVALID_HELPER_INPUT", "signed_endpoint_persisted": False}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["status"] == "prepared" else 2


if __name__ == "__main__":
    raise SystemExit(main())
