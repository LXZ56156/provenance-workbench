import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
import zlib


spec = importlib.util.spec_from_file_location("static_frames", Path(__file__).parents[1] / "scripts/lib/static-frames.py")
frames = importlib.util.module_from_spec(spec)
spec.loader.exec_module(frames)


def png(width=2, height=3):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress((b"\x00" + b"\x00" * width * 3) * height)) + chunk(b"IEND", b"")


class Response:
    def __init__(self, status, body, headers=None):
        self.status, self.body, self.headers = status, body, headers or {}
        self.read_requests = []

    def getheader(self, key):
        return self.headers.get(key)

    def read(self, limit):
        self.read_requests.append(limit)
        return self.body[:limit]


class Connection:
    def __init__(self, response):
        self.response, self.calls, self.closed = response, [], False

    def set_tunnel(self, *args, **kwargs):
        self.calls.append(("tunnel", args, kwargs))

    def request(self, *args, **kwargs):
        self.calls.append(("request", args, kwargs))

    def getresponse(self):
        return self.response

    def close(self):
        self.closed = True


class StaticFramesTests(unittest.TestCase):
    def config(self, root):
        return {"root": str(root), "run_id": "test-run", "worker_id": "frames", "task_id": "TW-0001",
                "url": "https://dl-fixture.mypikpak.com/file?token=VERY_SECRET", "proxy": "http://127.0.0.1:7897",
                "expected_size": 98765, "expected_width": 2, "expected_height": 3,
                "duration_seconds": 20, "timestamps_seconds": [3, 10, 17],
                "claim_expires_at": (datetime.now(timezone.utc) + timedelta(minutes=10)).isoformat()}

    def factory(self, responses):
        connections = [Connection(response) for response in responses]
        factory = Mock(side_effect=connections)
        return factory, connections

    def good_responses(self):
        return [Response(200, b"neutral"), Response(206, b"x", {"Content-Range": "bytes 0-0/98765", "Content-Length": "1"})]

    def test_range_requires_exact_206_size_header_and_one_byte(self):
        cases = [(200, b"x", "bytes 0-0/98765", "1"), (206, b"x", "bytes 0-1/98765", "1"),
                 (206, b"x", "bytes 0-0/98766", "1"), (206, b"x", "bytes 0-0/98765", "2"),
                 (206, b"", "bytes 0-0/98765", "1"), (206, b"xx", "bytes 0-0/98765", "1")]
        for status, body, content_range, length in cases:
            with self.subTest(status=status, body=body, content_range=content_range, length=length):
                factory, connections = self.factory([Response(status, body, {"Content-Range": content_range, "Content-Length": length})])
                with self.assertRaises(frames.FrameError):
                    frames.range_preflight("https://dl-fixture.mypikpak.com/a?secret=yes", 98765, "http://127.0.0.1:7897", connection_factory=factory)
                self.assertEqual(factory.call_count, 1)
                self.assertTrue(connections[0].closed)
                request = connections[0].calls[1]
                self.assertEqual(request[2]["headers"]["Range"], "bytes=0-0")

    def test_successful_range_uses_bounded_read_and_whitelisted_report(self):
        factory, connections = self.factory(self.good_responses()[1:])
        result = frames.range_preflight("https://dl-fixture.mypikpak.com/a?token=VERY_SECRET", 98765, "http://127.0.0.1:7897", connection_factory=factory)
        self.assertEqual(result["bytes_received"], 1)
        self.assertEqual(connections[0].response.read_requests, [2])
        self.assertNotIn("VERY_SECRET", json.dumps(result))

    def test_neutral_failure_stops_before_media_or_process_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as root:
            factory, _ = self.factory([Response(502, b"failed")])
            process = Mock()
            result = frames.extract(self.config(root), connection_factory=factory, process_run=process, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "NEUTRAL_HTTPS_FAILED")
            self.assertEqual(factory.call_count, 1)
            process.assert_not_called()
            self.assertFalse((Path(root) / "runs").exists())

    def test_range_failure_does_not_fallback_or_start_ffmpeg(self):
        with tempfile.TemporaryDirectory() as root:
            factory, _ = self.factory([Response(200, b"neutral"), Response(200, b"full media")])
            process = Mock()
            result = frames.extract(self.config(root), connection_factory=factory, process_run=process, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "RANGE_CONTRACT_FAILED")
            self.assertEqual(factory.call_count, 2)
            process.assert_not_called()

    def test_command_is_input_seek_video_single_frame_with_no_audio(self):
        command = frames.ffmpeg_command("ffmpeg", "http://127.0.0.1:7897", "https://dl-fixture.mypikpak.com/f", 3, "frame.png")
        self.assertLess(command.index("-ss"), command.index("-i"))
        self.assertEqual(command[command.index("-frames:v") + 1], "1")
        self.assertEqual(command[command.index("-map") + 1], "0:v:0")
        self.assertIn("-an", command)
        self.assertIn("-n", command)
        self.assertNotIn("-y", command)
        self.assertNotIn("-vf", command)

    def test_sparse_success_has_png_metadata_no_secrets_and_no_visual_claim(self):
        with tempfile.TemporaryDirectory() as root:
            factory, _ = self.factory(self.good_responses())
            commands = []
            def run(command, **kwargs):
                commands.append(command)
                self.assertIs(kwargs["stderr"], subprocess.DEVNULL)
                Path(command[-1]).write_bytes(png())
                return Mock(returncode=0)
            result = frames.extract(self.config(root), connection_factory=factory, process_run=run, which=lambda _: "ffmpeg")
            self.assertEqual(result["status"], "prepared")
            self.assertEqual(len(result["frames"]), 3)
            self.assertEqual([frame["seconds"] for frame in result["frames"]], [3, 10, 17])
            self.assertTrue(all(frame["path"].startswith("runs/test-run/workers/frames/frames/TW-0001/") for frame in result["frames"]))
            self.assertTrue(all(frame["visual_review_status"] == "pending_view_image" for frame in result["frames"]))
            self.assertFalse(result["visual_review_performed"])
            self.assertNotIn("VERY_SECRET", json.dumps(result))
            self.assertEqual(len(commands), 3)
            for file in Path(root).rglob("*"):
                if file.is_file():
                    self.assertNotIn(b"VERY_SECRET", file.read_bytes())

    def test_expired_lease_stops_before_network(self):
        with tempfile.TemporaryDirectory() as root:
            config = self.config(root)
            config["claim_expires_at"] = "2000-01-01T00:00:00Z"
            network = Mock()
            result = frames.extract(config, connection_factory=network, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "CLAIM_EXPIRED")
            network.assert_not_called()

    def test_timeout_sanitizes_secret_and_removes_partial_output(self):
        with tempfile.TemporaryDirectory() as root:
            factory, _ = self.factory(self.good_responses())
            def run(command, **kwargs):
                Path(command[-1]).write_bytes(b"partial")
                raise subprocess.TimeoutExpired(command, kwargs["timeout"], stderr=b"VERY_SECRET")
            result = frames.extract(self.config(root), connection_factory=factory, process_run=run, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "FFMPEG_TIMEOUT")
            self.assertNotIn("VERY_SECRET", json.dumps(result))
            self.assertEqual(list(Path(root).rglob("*.png")), [])

    def test_invalid_endpoints_do_not_reach_network(self):
        invalid = ["http://dl-fixture.mypikpak.com/f", "https://example.com/f", "https://user:pass@dl-fixture.mypikpak.com/f", "https://dl-fixture.mypikpak.com:444/f"]
        for url in invalid:
            with self.subTest(url=url), tempfile.TemporaryDirectory() as root:
                config = self.config(root); config["url"] = url
                network = Mock()
                result = frames.extract(config, connection_factory=network, which=lambda _: "ffmpeg")
                self.assertEqual(result["error_code"], "ENDPOINT_NOT_APPROVED_HTTPS")
                network.assert_not_called()

    def test_worker_path_traversal_is_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            for run, worker, task in [("../escape", "frames", "TW-0001"), ("run", "../outside", "TW-0001"), ("run", "frames", "../outside")]:
                with self.assertRaises(frames.FrameError):
                    frames.safe_worker_path(root, run, worker, task)

    def test_symlink_worker_ancestor_is_rejected(self):
        with tempfile.TemporaryDirectory() as root:
            outside = Path(root) / "outside"; outside.mkdir()
            try:
                (Path(root) / "runs").symlink_to(outside, target_is_directory=True)
            except OSError:
                self.skipTest("OS does not permit this process to create a symlink")
            with self.assertRaises(frames.FrameError):
                frames.safe_worker_path(root, "run", "frames", "TW-0001")

    def test_png_crc_and_source_dimensions_must_match(self):
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / "frame.png"; output.write_bytes(png())
            self.assertEqual(frames.png_metadata(output, 2, 3)["width"], 2)
            with self.assertRaises(frames.FrameError):
                frames.png_metadata(output, 3, 2)
            output.write_bytes(png()[:-1] + b"x")
            with self.assertRaises(frames.FrameError):
                frames.png_metadata(output, 2, 3)

    def test_at_most_three_distinct_in_range_points(self):
        self.assertEqual(frames.timestamps(20), [3, 10, 17])
        self.assertEqual(frames.timestamps(20, [0, 19]), [0, 19])
        self.assertEqual(len(frames.timestamps(100, list(range(1, 21)), max_frames=20)), 20)
        with self.assertRaises(frames.FrameError):
            frames.timestamps(100, list(range(1, 22)), max_frames=20)
        for values in [[], [1, 2, 3, 4], [1, 1], [-1], [20], [True], [float("nan")]]:
            with self.subTest(values=values), self.assertRaises(frames.FrameError):
                frames.timestamps(20, values)

    def test_parallel_input_seeks_are_bounded_and_results_keep_timestamp_order(self):
        with tempfile.TemporaryDirectory() as root:
            config = self.config(root)
            config["frame_concurrency"] = 3
            factory, _ = self.factory(self.good_responses())
            barrier, lock = threading.Barrier(3), threading.Lock()
            active = maximum = 0
            def run(command, **kwargs):
                nonlocal active, maximum
                with lock:
                    active += 1
                    maximum = max(maximum, active)
                barrier.wait(timeout=2)
                seconds = float(command[command.index("-ss") + 1])
                time.sleep((20 - seconds) / 1000)
                Path(command[-1]).write_bytes(png())
                with lock:
                    active -= 1
                return Mock(returncode=0)
            result = frames.extract(config, connection_factory=factory, process_run=run, which=lambda _: "ffmpeg")
            self.assertEqual(result["status"], "prepared")
            self.assertEqual(maximum, 3)
            self.assertEqual([frame["seconds"] for frame in result["frames"]], [3, 10, 17])
            self.assertEqual(factory.call_count, 2)
            self.assertTrue(all(frame["timings_ms"]["ffmpeg"] >= 0 for frame in result["frames"]))
            self.assertNotIn("VERY_SECRET", json.dumps(result))

    def test_parallel_failure_waits_for_writers_then_removes_only_own_outputs(self):
        with tempfile.TemporaryDirectory() as root:
            config = self.config(root)
            config["frame_concurrency"] = 3
            output_dir = frames.safe_worker_path(root, "test-run", "frames", "TW-0001")
            output_dir.mkdir(parents=True)
            previous = output_dir / "previous-evidence.png"
            previous.write_bytes(png())
            factory, _ = self.factory(self.good_responses())
            barrier = threading.Barrier(3)
            def run(command, **kwargs):
                barrier.wait(timeout=2)
                if command[command.index("-ss") + 1] == "3.000000":
                    Path(command[-1]).write_bytes(b"partial")
                    raise subprocess.TimeoutExpired(command, kwargs["timeout"], stderr=b"VERY_SECRET")
                time.sleep(0.02)
                Path(command[-1]).write_bytes(png())
                return Mock(returncode=0)
            result = frames.extract(config, connection_factory=factory, process_run=run, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "FFMPEG_TIMEOUT")
            self.assertEqual(result["frames"], [])
            self.assertEqual(list(output_dir.glob("*.png")), [previous])
            self.assertNotIn("VERY_SECRET", json.dumps(result))

    def test_parallel_lease_expiry_does_not_admit_finished_frames(self):
        with tempfile.TemporaryDirectory() as root:
            config = self.config(root)
            config["frame_concurrency"] = 3
            factory, _ = self.factory(self.good_responses())
            barrier = threading.Barrier(3)
            def run(command, **kwargs):
                barrier.wait(timeout=2)
                config["claim_expires_at"] = "2000-01-01T00:00:00Z"
                Path(command[-1]).write_bytes(png())
                return Mock(returncode=0)
            result = frames.extract(config, connection_factory=factory, process_run=run, which=lambda _: "ffmpeg")
            self.assertEqual(result["error_code"], "CLAIM_EXPIRED")
            self.assertEqual(list(Path(root).rglob("*.png")), [])

    def test_invalid_frame_concurrency_stops_before_network(self):
        for value in [0, 4, True, 1.5, "3"]:
            with self.subTest(value=value), tempfile.TemporaryDirectory() as root:
                config = self.config(root)
                config["frame_concurrency"] = value
                network = Mock()
                result = frames.extract(config, connection_factory=network, which=lambda _: "ffmpeg")
                self.assertEqual(result["error_code"], "INVALID_FRAME_CONCURRENCY")
                network.assert_not_called()


if __name__ == "__main__":
    unittest.main()
