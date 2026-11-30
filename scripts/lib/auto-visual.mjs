/** Candidate-preview resolution and direct visual comparison for auto.mjs. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openCatalogDb } from './catalog-db.mjs';
import { downloadPreviews, ensurePreviewRow } from './catalog-previews.mjs';
import { isStaticPreviewUrl } from './image-file-meta.mjs';

function spawnJson(command, args, input = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 500)}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`invalid JSON: ${stdout.slice(0, 300)}`)); }
    });
    if (input !== null) child.stdin.end(JSON.stringify(input));
    else child.stdin.end();
  });
}

export async function resolveCandidatePreview({ root, candidateUrl, download = true, db = null, limit = 3, fetchImpl = fetch } = {}) {
  const database = db || openCatalogDb(path.join(root, 'data/catalog.sqlite'));
  const scene = database.prepare('SELECT * FROM scenes WHERE url = ?').get(candidateUrl);
  if (!scene) return { ok: false, reason: 'candidate_not_in_catalog' };
  const maxImages = Math.max(1, Math.min(Number(limit) || 3, 3));
  const queryOk = () => database.prepare(`SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL
    ORDER BY fetched_at_utc LIMIT ?`).all(scene.id, maxImages);
  let rows = queryOk();
  if (rows.length >= maxImages || !download) {
    return rows.length
      ? { ok: true, scene, images: rows.map(row => path.resolve(root, row.path)) }
      : { ok: false, reason: 'candidate_preview_missing', scene };
  }
  let urls = [];
  try { urls = JSON.parse(scene.preview_candidates_json); } catch {}
  const existing = new Map(database.prepare('SELECT url, status, attempts, path FROM previews WHERE scene_id = ?')
    .all(scene.id).map(row => [row.url, row]));
  const targets = [];
  for (const url of urls) {
    if (targets.length >= maxImages - rows.length) break;
    if (!isStaticPreviewUrl(url)) continue;
    const row = existing.get(url);
    if (row?.status === 'ok' && row.path) continue;
    if (row?.status === 'failed' && Number(row.attempts) >= 2) continue;
    if (row?.status?.startsWith('blocked') || row?.status === 'expired_410') continue;
    targets.push({ scene_id: scene.id, studio_id: scene.studio_id, url });
  }
  if (!targets.length) {
    return rows.length
      ? { ok: true, scene, images: rows.map(row => path.resolve(root, row.path)) }
      : { ok: false, reason: 'candidate_preview_url_missing', scene };
  }
  for (const target of targets) ensurePreviewRow(database, target);
  const result = await downloadPreviews(database, { root, targets, concurrency: 1, fetchImpl });
  rows = queryOk();
  if (!rows.length) return { ok: false, reason: 'candidate_preview_download_failed', scene, download: result };
  return { ok: true, scene, images: rows.map(row => path.resolve(root, row.path)), download: result };
}

export async function compareCandidate({ root, frames, images } = {}) {
  const python = path.join(root, '.venv-vision', 'Scripts', 'python.exe');
  if (!fs.existsSync(python)) throw new Error('vision venv missing');
  const args = ['-I', path.join(root, 'scripts/visual-compare.py')];
  for (const frame of frames) args.push('--frame', frame);
  for (const image of images.slice(0, 3)) args.push('--candidate', image);
  return spawnJson(python, args);
}

export async function compareCandidates({ root, frames, candidates } = {}) {
  const python = path.join(root, '.venv-vision', 'Scripts', 'python.exe');
  if (!fs.existsSync(python)) throw new Error('vision venv missing');
  const input = {
    frames,
    candidates: (candidates || []).map((images, index) => ({ id: String(index), images: (images || []).slice(0, 3) })),
  };
  const result = await spawnJson(python, ['-I', path.join(root, 'scripts/visual-compare-batch.py')], input);
  if (result?.error) throw new Error(result.error);
  return result.results || [];
}
