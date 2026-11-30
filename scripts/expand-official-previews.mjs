#!/usr/bin/env node
/**
 * Download one public static official preview per catalog scene.
 *
 * The sprite expansion only gives 100x56 storyboard cells, which face
 * detection cannot use. This script reads the catalog's public
 * preview_candidates_json, prefers the largest listed variant, and records it
 * through the normal preview downloader. No login, no paywall bypass, no video
 * download, no cloud writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews, ensurePreviewRow } from './lib/catalog-previews.mjs';
import { isStaticPreviewUrl } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function prefer(url) {
  const text = String(url);
  if (/1920x1080/.test(text)) return 5;
  if (/1280x720/.test(text)) return 4;
  if (/_resized/.test(text)) return 3;
  if (/\/(?:1|2|3|4)\.jpg$/.test(text)) return 2;
  return 1;
}

const sceneIdsFile = arg('scene-ids-file');
if (!sceneIdsFile) throw new Error('--scene-ids-file is required');
const sceneIds = fs.readFileSync(sceneIdsFile, 'utf8').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
const limit = Number(arg('limit', '0'));
const dryRun = process.argv.includes('--dry-run');
const outFile = path.resolve(arg('out', path.join(ROOT, 'runs/visual-auto-20261026/official-preview-expand.json')));
const concurrency = Number(arg('concurrency', '4'));
const targets = [];
const skipped = [];

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
for (const sceneId of (limit > 0 ? sceneIds.slice(0, limit) : sceneIds)) {
  const scene = db.prepare('SELECT id, studio_id, preview_candidates_json FROM scenes WHERE id = ?').get(sceneId);
  if (!scene) { skipped.push({ scene_id: sceneId, reason: 'scene_not_found' }); continue; }
  let candidates = [];
  try { candidates = JSON.parse(scene.preview_candidates_json || '[]'); } catch { candidates = []; }
  candidates = candidates.filter(isStaticPreviewUrl).sort((left, right) => prefer(right) - prefer(left));
  if (!candidates.length) { skipped.push({ scene_id: sceneId, reason: 'no_public_preview_url' }); continue; }
  const url = candidates[0];
  const existing = db.prepare('SELECT status, width, height FROM previews WHERE scene_id = ? AND url = ?').get(sceneId, url);
  if (existing?.status === 'ok' && Number(existing.width) >= 320) {
    skipped.push({ scene_id: sceneId, reason: 'high_res_preview_exists', width: existing.width });
    continue;
  }
  const target = { scene_id: sceneId, studio_id: scene.studio_id, url };
  ensurePreviewRow(db, target);
  targets.push(target);
}

const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), dry_run: dryRun,
  scene_ids: sceneIds.length, targets: targets.length, skipped: skipped.length, skipped_rows: skipped,
  downloaded: 0, blocked: 0, failed: 0, results: [], cloud_writes: 0, full_media_saved: false };

if (!dryRun && targets.length) {
  const result = await downloadPreviews(db, { root: ROOT, targets, concurrency: Math.max(1, Math.min(concurrency, 8)) });
  report.downloaded = result.downloaded + result.reused_sha;
  report.blocked = result.blocked;
  report.failed = result.failed + result.invalid;
  report.download_summary = result;
  for (const target of targets) {
    const row = db.prepare('SELECT status, width, height, path, http_status FROM previews WHERE scene_id = ? AND url = ?')
      .get(target.scene_id, target.url);
    report.results.push({ scene_id: target.scene_id, url: target.url, status: row?.status || null,
      width: row?.width || null, height: row?.height || null, path: row?.path || null,
      http_status: row?.http_status || null });
  }
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ report: outFile, scene_ids: report.scene_ids, targets: report.targets,
  skipped: report.skipped, downloaded: report.downloaded, blocked: report.blocked,
  failed: report.failed, cloud_writes: 0 }, null, 2));
db.close();
