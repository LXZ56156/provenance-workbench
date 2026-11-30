import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  YANDEX_IMAGE_DOWNLOAD_ENDPOINT, buildYandexFullResultUrl, parseYandexImageDownload,
  parseYandexResultUrl, uploadYandexImage, yandexImageMime,
} from '../scripts/lib/yandex-api.mjs';

const payload = {
  cbir_id: '1486030/KBtF70CE2FOSSXtUIgNFfw7136',
  namespace: 'images-cbir',
  url: 'https://avatars.mds.yandex.net/get-images-cbir/1486030/KBtF70CE2FOSSXtUIgNFfw7136/preview',
  sizes: { orig: { path: 'https://avatars.mds.yandex.net/get-images-cbir/1486030/KBtF70CE2FOSSXtUIgNFfw7136/orig', width: 1920, height: 1080 } },
  image_id: 'KBtF70CE2FOSSXtUIgNFfw7136',
};

test('parses the image-download payload and prefers sizes.orig', () => {
  const parsed = parseYandexImageDownload(payload);
  assert.equal(parsed.cbirId, payload.cbir_id);
  assert.equal(parsed.originalImageUrl, payload.sizes.orig.path);
  assert.equal(parsed.previewUrl, payload.url);
  assert.equal(parsed.width, 1920);
  assert.equal(parsed.height, 1080);
  assert.equal(parsed.imageId, payload.image_id);
});

test('builds a read-only full-frame result URL with cbir_id and crop', () => {
  const href = buildYandexFullResultUrl(parseYandexImageDownload(payload));
  const url = new URL(href);
  assert.equal(url.origin, 'https://yandex.com');
  assert.equal(url.pathname, '/images/search');
  assert.equal(url.searchParams.get('rpt'), 'imageview');
  assert.equal(url.searchParams.get('cbir_id'), payload.cbir_id);
  assert.equal(url.searchParams.get('url'), payload.sizes.orig.path);
  assert.equal(url.searchParams.get('cbir_page'), 'sites');
  assert.equal(url.searchParams.get('crop'), '0;0;1;1');
  const parsed = parseYandexResultUrl(href);
  assert.equal(parsed.fullCrop, true);
  assert.equal(parsed.sites, true);
  assert.equal(parsed.captcha, false);
});

test('rejects malformed cbir ids, non-Yandex original URLs and captcha URLs', () => {
  assert.throws(() => parseYandexImageDownload({ cbir_id: '' }), /cbir_id/);
  assert.throws(() => parseYandexImageDownload({ cbir_id: 'broken' }), /CBIR_ID_INVALID/);
  assert.throws(() => parseYandexImageDownload({ cbir_id: '1/abcdef', sizes: { orig: { path: 'https://evil.example/x' } } }), /ORIGINAL_URL_INVALID/);
  assert.equal(parseYandexResultUrl('https://yandex.com/showcaptcha?retpath=x').captcha, true);
  assert.throws(() => parseYandexResultUrl('https://example.com/images/search'), /RESULT_URL_INVALID/);
});

test('detects supported image mime types and rejects others', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const jpeg = Buffer.from('ffd8ffe000104a4649460001010000010001', 'hex');
  const webp = Buffer.from('524946460000000057454250565038', 'hex');
  assert.equal(yandexImageMime(png), 'image/png');
  assert.equal(yandexImageMime(jpeg), 'image/jpeg');
  assert.equal(yandexImageMime(webp), 'image/webp');
  assert.throws(() => yandexImageMime(Buffer.from('GIF89a000000000000', 'ascii')), /Unsupported/);
});

function fakeTab(state) {
  let chunks = 0;
  return {
    async evaluate(fn, ...args) {
      const source = fn.toString();
      if (source.includes('chunks: []')) return true;
      if (source.includes('.chunks.push(value)')) { chunks++; return chunks; }
      if (source.includes('new Blob')) return true;
      if (source.includes('window[stateKey]?.state')) return state;
      return true;
    },
  };
}

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yandex-api-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('uploads one image in page chunks and returns the full result URL', async t => {
  const root = temporary(t);
  const image = path.join(root, 'frame.png');
  fs.writeFileSync(image, Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(64)]));
  const tab = fakeTab({ state: 'done', status: 200, payload });
  const result = await uploadYandexImage(tab, image, { chunkSize: 32 });
  assert.equal(result.cbirId, payload.cbir_id);
  assert.equal(result.originalImageUrl, payload.sizes.orig.path);
  assert.equal(result.endpoint, YANDEX_IMAGE_DOWNLOAD_ENDPOINT);
  assert.equal(new URL(result.resultUrl).searchParams.get('crop'), '0;0;1;1');
  assert.ok(result.uploadedBytes > 0);
});

test('maps captcha and rate-limit failures to stable error codes', async t => {
  const root = temporary(t);
  const image = path.join(root, 'frame.png');
  fs.writeFileSync(image, Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(64)]));
  await assert.rejects(uploadYandexImage(fakeTab({ state: 'error', code: 'YANDEX_API_CAPTCHA', captcha: true }), image),
    error => error.code === 'YANDEX_API_CAPTCHA');
  await assert.rejects(uploadYandexImage(fakeTab({ state: 'error', status: 429, code: 'YANDEX_API_RATE_LIMIT' }), image),
    error => error.code === 'YANDEX_API_RATE_LIMIT');
  await assert.rejects(uploadYandexImage(fakeTab(null), image, { timeoutMs: 300 }),
    error => error.code === 'YANDEX_API_TIMEOUT');
});
