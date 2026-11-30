import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_THUMB_BYTES = 512 * 1024;
function format(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['image/png', 'png'];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['image/jpeg', 'jpg'];
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return ['image/webp', 'webp'];
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString())) return ['image/gif', 'gif'];
  throw new Error('thumbnail_not_supported_image');
}
function remote(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null; } catch { return null; }
}

/** Save already-rendered result thumbnails, never the source/full media. */
export async function materializeResultThumbnails(store, outputDirectory, jobId, matches) {
  const output = [];
  for (const match of matches) {
    const source = match.thumbnail;
    if (!source) { output.push({ ...match, thumbnail: null }); continue; }
    const thumb = { alt: String(source.alt || '').slice(0, 500), width: Number(source.width) || null,
      height: Number(source.height) || null };
    const sourceUrl = remote(source.src || source.url);
    if (sourceUrl) thumb.url = sourceUrl;
    try {
      let bytes;
      if (source.path && /^[a-f0-9]{64}$/i.test(source.sha256 || '')) {
        bytes = await fs.readFile(await store.safe(source.path));
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== source.sha256) throw new Error('thumbnail_hash_mismatch');
      } else if (typeof source.src === 'string' && source.src.startsWith('data:')) {
        if (source.src.length > MAX_THUMB_BYTES * 1.4) throw new Error('thumbnail_too_large');
        const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([a-z0-9+/=\r\n]+)$/i.exec(source.src);
        if (!data) throw new Error('thumbnail_invalid_data_url');
        bytes = Buffer.from(data[2], 'base64');
      } else if (source.download_path) {
        const stat = await fs.stat(source.download_path);
        if (!stat.isFile() || stat.size > MAX_THUMB_BYTES) throw new Error('thumbnail_too_large');
        bytes = await fs.readFile(source.download_path);
      } else {
        output.push({ ...match, thumbnail: { ...thumb, capture_status: sourceUrl ? 'remote_url_only' : 'unavailable',
          ...(source.capture_error ? { capture_error: source.capture_error } : {}) } });
        continue;
      }
      if (!bytes.length || bytes.length > MAX_THUMB_BYTES) throw new Error('thumbnail_too_large');
      const [mime, extension] = format(bytes);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const relative = path.join(outputDirectory, 'thumbnails', jobId, `${sha256}.${extension}`).replaceAll('\\', '/');
      const file = await store.safe(relative);
      await fs.mkdir(path.dirname(file), { recursive: true });
      try { await fs.writeFile(file, bytes, { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error;
        if (crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex') !== sha256) throw new Error('thumbnail_file_conflict'); }
      output.push({ ...match, thumbnail: { ...thumb, path: relative, sha256, bytes: bytes.length,
        mime_type: mime, capture_status: 'saved' } });
    } catch (error) {
      output.push({ ...match, thumbnail: { ...thumb, capture_status: 'unavailable', capture_error: String(error.message).slice(0, 120) } });
    }
  }
  return output;
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
/** Offline result sheet. It displays only saved thumbnails and never fetches media. */
export async function writeImageSearchResultReport(store, outputDirectory, job) {
  const target = await store.safe(path.join(outputDirectory, `${job.id}-results.html`));
  const sections = [];
  for (const [engine, state] of Object.entries(job.engines)) {
    const rows = [];
    for (const match of state.matches || []) {
      let image = '<span class="missing">Thumbnail unavailable</span>';
      if (match.thumbnail?.path) {
        const file = await store.safe(match.thumbnail.path);
        image = `<img loading="lazy" src="${escapeHtml(path.relative(path.dirname(target), file).replaceAll('\\', '/'))}" alt="${escapeHtml(match.thumbnail.alt)}">`;
      }
      rows.push(`<article>${image}<div><a href="${escapeHtml(remote(match.url) || '#')}" target="_blank" rel="noreferrer noopener">${escapeHtml(match.title || match.url)}</a><p class="url">${escapeHtml(match.url)}</p><p>${escapeHtml(match.result_text || match.snippet || '')}</p><p class="meta">${escapeHtml(match.thumbnail?.capture_status || 'no_thumbnail')}</p></div></article>`);
    }
    sections.push(`<section><h2>${escapeHtml(engine)}</h2><p>Status: ${escapeHtml(state.status)} · query ready: ${state.query_ready === true} · full frame: ${state.full_frame_verified === true} · ${rows.length} URL results</p>${rows.join('') || '<p>No captured result links.</p>'}</section>`);
  }
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'"><title>Image search results</title><style>body{font:15px system-ui;margin:28px auto;max-width:1040px;padding:0 20px;color:#20242c;background:#f6f7f9}h1{font-size:24px}h2{font-size:19px}article{display:grid;grid-template-columns:180px 1fr;gap:20px;padding:18px;margin:12px 0;background:white;border:1px solid #dce1e7;border-radius:8px}img{width:180px;height:125px;object-fit:contain;background:#eef0f3}.url,.meta{font-size:12px;color:#66707d;overflow-wrap:anywhere}a{color:#174e9a}.missing{color:#66707d}p{overflow-wrap:anywhere}</style><h1>Image search results</h1><p class="meta">Input SHA-256: ${escapeHtml(job.input.sha256)} · ${job.input.width} × ${job.input.height}</p><p>Search candidates only. Scene and performer attribution are unconfirmed.</p>${sections.join('')}</html>`;
  await store.atomic(target, html);
  return path.relative(store.root, target).replaceAll('\\', '/');
}
