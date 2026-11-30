/**
 * Public static preview downloader for the local catalog.
 * Only HTTP(S) image URLs from registered catalog preview fields are fetched.
 * 401/403/410/robots/login walls stop that studio; no bypass is attempted.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extensionForImageType, imageFileInfo, isStaticPreviewUrl } from './image-file-meta.mjs';
import { sha256 } from './catalog-db.mjs';

const USER_AGENT = 'PikPakCatalogPreview/1.0 (+local research; public static previews only)';

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function existingRows(db, sceneId) {
  const rows = db.prepare('SELECT id, url, status, attempts, path, sha256 FROM previews WHERE scene_id = ?').all(sceneId);
  return new Map(rows.map(row => [row.url, row]));
}

export function buildPreviewTargets(db, { limit = 1000, studioIds = null, sceneIds = null } = {}) {
  const studios = db.prepare(`SELECT id, name, priority FROM studios WHERE enabled = 1 ${studioIds?.length ? `AND id IN (${studioIds.map(() => '?').join(',')})` : ''} ORDER BY priority, id`)
    .all(...(studioIds?.length ? studioIds : []));
  const queues = [];
  const stats = { candidates: 0, scenes_scanned: 0, skipped_no_usable_candidate: 0 };
  const sceneFilter = Array.isArray(sceneIds) && sceneIds.length
    ? `AND s.id IN (${sceneIds.map(() => '?').join(',')})` : '';
  for (const studio of studios) {
    const rows = db.prepare(`
      SELECT s.id AS scene_id, s.studio_id, s.preview_candidates_json
      FROM scenes s
      WHERE s.studio_id = ? AND s.preview_candidates_json NOT IN ('[]', '') ${sceneFilter}
        AND NOT EXISTS (SELECT 1 FROM previews p WHERE p.scene_id = s.id AND p.status = 'ok')
      ORDER BY s.date DESC, s.title, s.id
    `).all(studio.id, ...(sceneFilter ? sceneIds : []));
    const queue = [];
    for (const row of rows) {
      stats.scenes_scanned++;
      let candidates = [];
      try { candidates = JSON.parse(row.preview_candidates_json); } catch { candidates = []; }
      const existing = existingRows(db, row.scene_id);
      const usable = candidates.filter(url => isStaticPreviewUrl(url)).find(url => {
        const current = existing.get(url);
        return !current || (current.status === 'pending') || (current.status === 'failed' && Number(current.attempts) < 2);
      });
      if (!usable) { stats.skipped_no_usable_candidate++; continue; }
      stats.candidates++;
      queue.push({ scene_id: row.scene_id, studio_id: row.studio_id, studio_name: studio.name, url: usable });
    }
    queues.push(queue);
  }
  const targets = [];
  let cursor = 0;
  while (targets.length < limit && queues.some(queue => queue.length)) {
    const queue = queues[cursor % queues.length];
    if (queue.length) targets.push(queue.shift());
    cursor++;
  }
  return { targets, stats, studio_count: studios.length };
}

export function ensurePreviewRow(db, target) {
  const id = `preview:${target.scene_id}:${sha256(target.url).slice(0, 12)}`;
  db.prepare(`INSERT INTO previews (id, scene_id, url, status, attempts) VALUES (?, ?, ?, 'pending', 0)
    ON CONFLICT(scene_id, url) DO NOTHING`).run(id, target.scene_id, target.url);
  return db.prepare('SELECT * FROM previews WHERE scene_id = ? AND url = ?').get(target.scene_id, target.url);
}

function markPreview(db, row, patch) {
  const fields = Object.keys(patch);
  const values = fields.map(field => patch[field]);
  db.prepare(`UPDATE previews SET ${fields.map(field => `${field} = ?`).join(', ')}, attempts = attempts + 1 WHERE id = ?`)
    .run(...values, row.id);
}

function blockedStatus(status) {
  if (status === 401) return 'blocked_401';
  if (status === 403) return 'blocked_403';
  if (status === 410) return 'expired_410';
  return 'blocked';
}

export async function downloadPreviews(db, {
  root, targets, concurrency = 6, fetchImpl = fetch, timeoutMs = 30000,
  previewDir = 'data/previews', maxAttempts = 2, retryDelayMs = 500,
} = {}) {
  const previewRoot = path.resolve(root, previewDir);
  const blockedStudios = new Map();
  const rateLimit = new Map();
  const summary = { downloaded: 0, reused_sha: 0, failed: 0, invalid: 0, blocked: 0, expired: 0,
    skipped_blocked_studio: 0, attempts: 0, bytes: 0, per_studio: {} };
  const note = studioId => {
    if (!summary.per_studio[studioId]) summary.per_studio[studioId] = { downloaded: 0, reused_sha: 0, failed: 0, invalid: 0, blocked: 0, expired: 0, bytes: 0 };
    return summary.per_studio[studioId];
  };

  const downloadOne = async target => {
    const studio = note(target.studio_id);
    if (blockedStudios.has(target.studio_id)) { summary.skipped_blocked_studio++; return; }
    if ((rateLimit.get(target.studio_id) || 0) > 0) {
      summary.skipped_blocked_studio++;
      return;
    }
    let row = ensurePreviewRow(db, target);
    if (!row || row.status === 'ok') return;
    if (!isStaticPreviewUrl(target.url)) {
      markPreview(db, row, { status: 'invalid', error_code: 'NOT_STATIC_IMAGE_URL', error: 'catalog preview URL is not a static image' });
      summary.invalid++; studio.invalid++; return;
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      summary.attempts++;
      try {
        const response = await fetchImpl(target.url, {
          redirect: 'follow', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'user-agent': USER_AGENT, accept: 'image/avif,image/webp,image/png,image/jpeg;q=0.9,*/*;q=0.1' },
        });
        if ([401, 403, 410].includes(response.status)) {
          const status = blockedStatus(response.status);
          markPreview(db, row, { status, http_status: response.status, error_code: status.toUpperCase(),
            error: `HTTP ${response.status}; studio download stopped` });
          blockedStudios.set(target.studio_id, { status, http_status: response.status });
          summary.blocked++; studio.blocked++;
          if (response.status === 410) { summary.expired++; studio.expired++; }
          return;
        }
        if (response.status === 429) {
          const count = (rateLimit.get(target.studio_id) || 0) + 1;
          rateLimit.set(target.studio_id, count);
          markPreview(db, row, { status: 'failed', http_status: 429, error_code: 'RATE_LIMITED', error: 'HTTP 429' });
          summary.failed++; studio.failed++;
          if (count >= 3) blockedStudios.set(target.studio_id, { status: 'blocked_429', http_status: 429 });
          return;
        }
        if (!response.ok) {
          const error = `HTTP ${response.status}`;
          if (response.status >= 500 && attempt < maxAttempts) { await sleep(retryDelayMs * attempt); continue; }
          markPreview(db, row, { status: 'failed', http_status: response.status, error_code: 'HTTP_ERROR', error });
          summary.failed++; studio.failed++; return;
        }
        const contentType = String(response.headers.get('content-type') || '').toLowerCase();
        const buffer = Buffer.from(await response.arrayBuffer());
        const info = imageFileInfo(buffer);
        if (!contentType.startsWith('image/') || !info.valid) {
          const reason = !contentType.startsWith('image/') ? `NON_IMAGE_CONTENT:${contentType || 'missing'}` : `INVALID_IMAGE:${info.reason}`;
          markPreview(db, row, { status: 'invalid', http_status: response.status, content_type: contentType || null,
            bytes: buffer.length, error_code: 'INVALID_IMAGE', error: reason });
          summary.invalid++; studio.invalid++; return;
        }
        const digest = crypto.createHash('sha256').update(buffer).digest('hex');
        const extension = extensionForImageType(info.type);
        const relative = path.posix.join(previewDir, target.studio_id, digest.slice(0, 2), `${digest}${extension}`);
        const absolute = path.resolve(root, relative);
        if (fs.existsSync(absolute)) {
          summary.reused_sha++; studio.reused_sha++;
        } else {
          fs.mkdirSync(path.dirname(absolute), { recursive: true });
          const temporary = `${absolute}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          fs.writeFileSync(temporary, buffer);
          const check = crypto.createHash('sha256').update(fs.readFileSync(temporary)).digest('hex');
          if (check !== digest) { fs.rmSync(temporary, { force: true }); throw new Error('TEMP_HASH_MISMATCH'); }
          fs.renameSync(temporary, absolute);
          summary.downloaded++; studio.downloaded++;
        }
        summary.bytes += buffer.length; studio.bytes += buffer.length;
        markPreview(db, row, { status: 'ok', http_status: response.status, path: relative, sha256: digest,
          bytes: buffer.length, width: info.width, height: info.height, content_type: info.type,
          error_code: null, error: null, fetched_at_utc: new Date().toISOString() });
        return;
      } catch (error) {
        if (attempt < maxAttempts) { await sleep(retryDelayMs * attempt); continue; }
        markPreview(db, row, { status: 'failed', error_code: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH_FAILED',
          error: String(error?.message || error).slice(0, 500) });
        summary.failed++; studio.failed++;
      }
    }
  };

  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(Number(concurrency) || 1, 8)) }, async () => {
    while (cursor < targets.length) {
      const target = targets[cursor++];
      await downloadOne(target);
    }
  });
  await Promise.all(workers);
  return { ...summary, blocked_studios: Object.fromEntries(blockedStudios), preview_dir: previewDir };
}
