/**
 * Yandex image-upload API used by the existing Edge session.
 *
 * The page itself posts a raw image blob to images-apphost/image-download and
 * receives { cbir_id, sizes: { orig: { path } } }. This module reproduces that
 * same-origin request; it never bypasses captcha, paywalls or access controls.
 */
import fs from 'node:fs';

export const YANDEX_IMAGE_DOWNLOAD_ENDPOINT =
  'https://yandex.com/images-apphost/image-download?cbird=111&images_avatars_size=preview&images_avatars_namespace=images-cbir';
export const YANDEX_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const YANDEX_API_STATE = '__pikpakYandexUpload';

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error(`${name} must be a non-empty string`);
  return value.trim();
}

export function yandexImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) throw new Error('Image buffer is too small');
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  throw new Error('Unsupported image type for Yandex upload');
}

export function parseYandexImageDownload(payload) {
  const value = typeof payload === 'string' ? JSON.parse(payload) : payload;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('YANDEX_API_RESPONSE_INVALID');
  const cbirId = nonEmptyString(value.cbir_id ?? value.cbirId, 'cbir_id');
  if (!/^[^/\s]+\/[A-Za-z0-9_-]{4,}$/.test(cbirId)) throw new Error('YANDEX_API_CBIR_ID_INVALID');
  const originalImageUrl = value.sizes?.orig?.path ?? value.originalImageUrl ?? value.url ?? null;
  if (originalImageUrl !== null) {
    const parsed = new URL(originalImageUrl);
    if (parsed.protocol !== 'https:' || !/(^|\.)yandex\.net$/.test(parsed.hostname)) throw new Error('YANDEX_API_ORIGINAL_URL_INVALID');
  }
  return {
    cbirId,
    originalImageUrl: originalImageUrl ?? null,
    previewUrl: value.url ?? null,
    width: Number(value.sizes?.orig?.width ?? value.width) || null,
    height: Number(value.sizes?.orig?.height ?? value.height) || null,
    imageId: value.image_id ?? null,
    namespace: value.namespace ?? null,
  };
}

export function buildYandexFullResultUrl({ cbirId, originalImageUrl = null }) {
  const id = nonEmptyString(cbirId, 'cbirId');
  const target = new URL('https://yandex.com/images/search');
  target.searchParams.set('rpt', 'imageview');
  target.searchParams.set('cbir_id', id);
  if (originalImageUrl) target.searchParams.set('url', originalImageUrl);
  target.searchParams.set('cbir_page', 'sites');
  target.searchParams.set('crop', '0;0;1;1');
  return target.href;
}

export function parseYandexResultUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error('YANDEX_RESULT_URL_INVALID'); }
  if (url.protocol !== 'https:' || !/(^|\.)yandex\.com$/.test(url.hostname)) throw new Error('YANDEX_RESULT_URL_INVALID');
  const crop = url.searchParams.get('crop');
  return {
    cbirId: url.searchParams.get('cbir_id'),
    originalImageUrl: url.searchParams.get('url'),
    crop,
    fullCrop: crop === '0;0;1;1',
    captcha: /\/showcaptcha/i.test(url.pathname),
    sites: url.searchParams.get('cbir_page') === 'sites',
  };
}

function apiError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function pageFailureCode(state) {
  if (state?.captcha) return 'YANDEX_API_CAPTCHA';
  if (state?.status === 429) return 'YANDEX_API_RATE_LIMIT';
  if (state?.status === 403) return 'YANDEX_API_ACCESS_DENIED';
  return state?.code || 'YANDEX_API_HTTP_ERROR';
}

/**
 * Upload one local image from inside the yandex.com page and return the parsed
 * cbir identity plus the read-only full-frame result URL.
 */
export async function uploadYandexImage(tab, imagePath, { timeoutMs = 60000, chunkSize = 200 * 1024 } = {}) {
  if (typeof tab?.evaluate !== 'function') throw new Error('A browser tab with evaluate is required');
  const buffer = await fs.promises.readFile(imagePath);
  if (!buffer.length) throw new Error('Yandex upload image is empty');
  if (buffer.length > YANDEX_MAX_UPLOAD_BYTES) throw new Error(`Yandex upload image exceeds 10 MB: ${buffer.length}`);
  const mime = yandexImageMime(buffer);
  const base64 = buffer.toString('base64');
  const chunks = [];
  for (let index = 0; index < base64.length; index += chunkSize) chunks.push(base64.slice(index, index + chunkSize));
  await tab.evaluate(stateKey => {
    window[stateKey] = { chunks: [], state: { state: 'preparing' } };
    return true;
  }, YANDEX_API_STATE);
  for (const chunk of chunks) {
    await tab.evaluate((stateKey, value) => {
      window[stateKey].chunks.push(value);
      return window[stateKey].chunks.length;
    }, YANDEX_API_STATE, chunk);
  }
  await tab.evaluate((stateKey, options) => {
    const store = window[stateKey];
    (async () => {
      try {
        const binary = atob(store.chunks.join(''));
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        delete store.chunks;
        const blob = new Blob([bytes], { type: options.mime });
        const response = await fetch(options.endpoint, {
          method: 'POST', body: blob, headers: { 'Content-Type': options.mime }, credentials: 'include',
        });
        const text = await response.text();
        if (/\/showcaptcha/i.test(response.url || '')) {
          store.state = { state: 'error', code: 'YANDEX_API_CAPTCHA', status: response.status, captcha: true, text_head: text.slice(0, 300) };
          return;
        }
        let json = null;
        try { json = JSON.parse(text); } catch {}
        if (!response.ok) {
          store.state = { state: 'error', status: response.status, captcha: /showcaptcha/i.test(response.url || ''),
            code: response.status === 429 ? 'YANDEX_API_RATE_LIMIT' : response.status === 403 ? 'YANDEX_API_ACCESS_DENIED' : 'YANDEX_API_HTTP_ERROR',
            text_head: text.slice(0, 300) };
          return;
        }
        if (!json || typeof json !== 'object') {
          store.state = { state: 'error', code: 'YANDEX_API_RESPONSE_INVALID', status: response.status, text_head: text.slice(0, 300) };
          return;
        }
        store.state = { state: 'done', status: response.status, response_url: response.url,
          content_type: response.headers.get('content-type') || null,
          payload: { cbir_id: json.cbir_id ?? json.cbirId ?? null, url: json.url ?? null,
            original_url: json.sizes?.orig?.path ?? null,
            width: json.sizes?.orig?.width ?? json.width ?? null,
            height: json.sizes?.orig?.height ?? json.height ?? null,
            image_id: json.image_id ?? null, namespace: json.namespace ?? null } };
      } catch (error) {
        store.state = { state: 'error', code: 'YANDEX_API_FETCH_FAILED', error: String(error?.message || error).slice(0, 500) };
      }
    })();
    return true;
  }, YANDEX_API_STATE, { endpoint: YANDEX_IMAGE_DOWNLOAD_ENDPOINT, mime });

  const deadline = Date.now() + timeoutMs;
  let state = null;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    state = await tab.evaluate(stateKey => window[stateKey]?.state ?? null, YANDEX_API_STATE);
    if (state?.state === 'done' || state?.state === 'error') break;
  }
  try { await tab.evaluate(stateKey => { delete window[stateKey]; return true; }, YANDEX_API_STATE); } catch {}
  if (!state) throw apiError('YANDEX_API_TIMEOUT', 'Yandex image upload timed out');
  if (state.state !== 'done') {
    const code = pageFailureCode(state);
    throw apiError(code, `Yandex image upload failed: ${code}${state.error ? ` (${state.error})` : ''}`, { api_status: state.status ?? null });
  }
  const parsed = parseYandexImageDownload(state.payload);
  return {
    ...parsed,
    apiStatus: state.status,
    endpoint: YANDEX_IMAGE_DOWNLOAD_ENDPOINT,
    resultUrl: buildYandexFullResultUrl(parsed),
    uploadedBytes: buffer.length,
    mime,
  };
}
