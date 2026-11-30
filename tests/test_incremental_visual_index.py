import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from PIL import Image
import numpy as np

import sys
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "scripts" / "lib"))

from gpu_lease import acquire_gpu_lease, release_gpu_lease, read_gpu_lease, GpuLease
import update_visual_index_incremental as uvi


class IncrementalVisualIndexTests(unittest.TestCase):
    def test_gpu_lease_acquire_and_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            lease_file = Path(tmp) / ".gpu-lease.json"
            with GpuLease("worker-a", "embed", lease_file=lease_file) as lease:
                self.assertEqual(lease["holder"], "worker-a")
                self.assertIsNotNone(read_gpu_lease(lease_file))
                with self.assertRaises(TimeoutError):
                    acquire_gpu_lease("worker-b", "vlm", wait_timeout_s=0.1, lease_file=lease_file)
            self.assertIsNone(read_gpu_lease(lease_file))
            acquired = acquire_gpu_lease("worker-b", "vlm", wait_timeout_s=0.1, lease_file=lease_file)
            self.assertEqual(acquired["holder"], "worker-b")
            release_gpu_lease("worker-b", lease_file=lease_file)

    def test_incremental_qwen_and_face_append(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "catalog.sqlite"
            bin_path = tmp_path / "v4.bin"
            json_path = tmp_path / "v4.json"
            face_dir = tmp_path / "face-index"
            lease_file = tmp_path / ".gpu-lease.json"

            img1 = tmp_path / "p1.jpg"
            img2 = tmp_path / "p2.jpg"
            Image.new("RGB", (320, 240), (120, 80, 40)).save(img1)
            Image.new("RGB", (320, 240), (40, 120, 80)).save(img2)

            conn = sqlite3.connect(db_path)
            conn.executescript("""
                CREATE TABLE scenes (id TEXT PRIMARY KEY, studio_id TEXT, title TEXT, url TEXT, models_json TEXT);
                CREATE TABLE previews (id TEXT PRIMARY KEY, scene_id TEXT, path TEXT, sha256 TEXT, width INTEGER, height INTEGER, status TEXT);
            """)
            conn.execute("INSERT INTO scenes VALUES ('trueanal:1', 'trueanal', 'S1', 'http://x/1', '[\"Jane Doe\"]')")
            conn.execute("INSERT INTO previews VALUES ('pr1', 'trueanal:1', ?, 'sha1', 320, 240, 'ok')", (str(img1),))
            conn.commit()
            conn.close()

            def fake_embed(pils):
                out = []
                for idx, _ in enumerate(pils):
                    v = np.zeros(2048, dtype=np.float32)
                    v[idx % 2048] = 1.0
                    out.append(v)
                return out

            def fake_face(_abs_p):
                v = np.zeros(512, dtype=np.float32)
                v[0] = 1.0
                return [{"embedding": v.tolist(), "gender": 0}]

            # First incremental build (from empty)
            r1 = uvi.update_qwen_index_incremental(
                db_path=db_path, bin_path=bin_path, json_path=json_path,
                embed_fn=fake_embed, lease_file=lease_file,
            )
            self.assertTrue(r1["updated"])
            self.assertEqual(r1["added_qwen"], 1)
            self.assertEqual(r1["total_qwen"], 1)

            f1 = uvi.update_face_index_incremental(
                db_path=db_path, face_dir=face_dir, studios=["trueanal"],
                face_extract_fn=fake_face, lease_file=lease_file,
            )
            self.assertTrue(f1["updated"])
            self.assertEqual(f1["added_faces"], 1)

            # Second run with no new previews -> 0 work
            r2 = uvi.update_qwen_index_incremental(
                db_path=db_path, bin_path=bin_path, json_path=json_path,
                embed_fn=fake_embed, lease_file=lease_file,
            )
            self.assertFalse(r2["updated"])
            self.assertEqual(r2["added_qwen"], 0)

            # Add second scene + preview and verify atomic append
            conn = sqlite3.connect(db_path)
            conn.execute("INSERT INTO scenes VALUES ('trueanal:2', 'trueanal', 'S2', 'http://x/2', '[\"Bob\", \"Alice\"]')")
            conn.execute("INSERT INTO previews VALUES ('pr2', 'trueanal:2', ?, 'sha2', 320, 240, 'ok')", (str(img2),))
            conn.commit()
            conn.close()

            r3 = uvi.update_qwen_index_incremental(
                db_path=db_path, bin_path=bin_path, json_path=json_path,
                embed_fn=fake_embed, lease_file=lease_file,
            )
            self.assertTrue(r3["updated"])
            self.assertEqual(r3["added_qwen"], 1)
            self.assertEqual(r3["total_qwen"], 2)

            meta = json.loads(json_path.read_text(encoding="utf-8"))
            self.assertEqual(meta["count"], 2)
            mat = np.memmap(str(bin_path), dtype=np.float32, mode="r", shape=(2, 2048))
            self.assertEqual(mat.shape, (2, 2048))
            try:
                mat._mmap.close()
            except Exception:
                pass
            del mat

            f2 = uvi.update_face_index_incremental(
                db_path=db_path, face_dir=face_dir, studios=["trueanal"],
                face_extract_fn=fake_face, lease_file=lease_file,
            )
            self.assertTrue(f2["updated"])
            self.assertEqual(f2["added_faces"], 1)
            with np.load(face_dir / "trueanal.npz") as npz:
                self.assertEqual(npz["vectors"].shape, (2, 512))


if __name__ == "__main__":
    unittest.main()
