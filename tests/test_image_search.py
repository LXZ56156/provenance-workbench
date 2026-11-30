import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import contextlib
import io
import json

spec = importlib.util.spec_from_file_location('image_search', Path(__file__).resolve().parents[1] / 'scripts/image_search.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ImageSearchTests(unittest.TestCase):
    def test_blocking_classification(self):
        self.assertEqual(module.blocked_response('https://google.com/sorry/index', '', 200), 'blocked_captcha')
        self.assertEqual(module.blocked_response('https://yandex.com/showcaptcha', '', 200), 'blocked_captcha')
        self.assertEqual(module.blocked_response('https://consent.google.com/', '', 200), 'blocked_consent')
        self.assertEqual(module.blocked_response('https://yandex.com/images/search', '', 429), 'blocked_rate_limit')
        self.assertEqual(module.blocked_response('https://lens.google.com/v3/upload', '', 413), 'http_error')
        self.assertIsNone(module.blocked_response('https://yandex.com/images/search', 'normal result', 200))

    def test_independent_output_and_escape_rejection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertEqual(module.safe_output(root, 'run-1', 'worker-1'), root / 'runs/run-1/workers/worker-1')
            self.assertFalse((root / 'runs').exists())
            with self.assertRaises(ValueError):
                module.safe_output(root, '../evil', 'worker-1')

    def test_image_digest_dimensions_and_no_frame_claim(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp) / 'object.png'
            Image.new('RGB', (17, 23), 'blue').save(image)
            meta = module.image_metadata(image)
            self.assertEqual((meta['width'], meta['height']), (17, 23))
            self.assertEqual(len(meta['sha256']), 64)
            self.assertFalse(meta['full_frame_verified'])
            self.assertEqual(meta['submission'], 'original_local_file')

    def test_invalid_file_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            invalid = Path(tmp) / 'bad.jpg'
            invalid.write_text('not an image')
            with self.assertRaises(Exception):
                module.image_metadata(invalid)

    def test_inspect_does_not_search_or_create_run(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as tmp:
            image = Path(tmp) / 'object.png'
            Image.new('RGB', (17, 23), 'blue').save(image)
            output = io.StringIO()
            with patch('sys.argv', ['image_search.py', str(image), '--inspect']), \
                 patch.object(module.asyncio, 'run', side_effect=AssertionError('No search during inspect')), \
                 contextlib.redirect_stdout(output):
                self.assertEqual(module.main(), 0)
            self.assertEqual(json.loads(output.getvalue())['width'], 17)
            self.assertFalse((Path(tmp) / 'runs').exists())


if __name__ == '__main__':
    unittest.main()
