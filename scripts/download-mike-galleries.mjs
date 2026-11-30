#!/usr/bin/env node
/**
 * Download public static Mike-scene previews (not full media).
 *
 * Uses the local Mike index. Confirmed scenes are official cast matches;
 * site_prior scenes are Mike-owned sites whose cast field does not confirm
 * on-camera presence. Both are local-only; no task or cloud writes.
 *
 * Usage:
 *   node scripts/download-mike-galleries.mjs --scope site-prior --limit 100 --per-scene 5
 *   node scripts/download-mike-galleries.mjs --scope confirmed --studio evilangel
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews, ensurePreviewRow } from './lib/catalog-previews.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const indexFile = path.resolve(arg('index', path.join(ROOT, 'data/mike/index.json')));
const outFile = path.resolve(arg('out', path.join(ROOT, 'data/mike/gallery-report.json')));
const scope = arg('scope', 'site-prior');
const studio = arg('studio', null);
const limit = Number(arg('limit', '0'));
const perScene = Math.max(1, Math.min(Number(arg('per-scene', '5')) || 5, 10));
const concurrency = Math.max(1, Math.min(Number(arg('concurrency', '4')) || 4, 8));
if (!['confirmed', 'site-prior', 'all'].includes(scope)) throw new Error('invalid --scope');
const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
let scenes = scope === 'confirmed' ? index.confirmed : scope === 'site-prior' ? index.site_prior
  : [...index.confirmed, ...index.site_prior];
if (studio) scenes = scenes.filter(scene => scene.studio === studio);
if (limit > 0) scenes = scenes.slice(0, limit);

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const targets = [];
const skipped = [];
for (const scene of scenes) {
  const existing = db.prepare(`SELECT url, path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL`).all(scene.scene_id);
  const existingUrls = new Set(existing.map(row => row.url));
  if (existing.length >= perScene) { skipped.push({ scene_id: scene.scene_id, reason: 'enough_previews', count: existing.length }); continue; }
  const urls = [...new Set(scene.preview_candidates || [])].filter(url => !existingUrls.has(url));
  if (!urls.length) { skipped.push({ scene_id: scene.scene_id, reason: 'no_preview_url', count: existing.length, studio: scene.studio }); continue; }
  for (const url of urls.slice(0, perScene - existing.length)) {
    targets.push({ scene_id: scene.scene_id, studio_id: scene.studio, url });
  }
}
for (const target of targets) ensurePreviewRow(db, target);
const result = targets.length
  ? await downloadPreviews(db, { root: ROOT, targets, concurrency })
  : { downloaded: 0, reused_sha: 0, failed: 0, invalid: 0, blocked: 0, expired: 0,
      skipped_blocked_studio: 0, attempts: 0, bytes: 0, per_studio: {}, blocked_studios: {} };
const report = {
  schema_version: 1, generated_at_utc: new Date().toISOString(), index: path.relative(ROOT, indexFile),
  scope, studio, selected_scenes: scenes.length, per_scene: perScene, target_count: targets.length,
  downloaded: result.downloaded, reused_sha: result.reused_sha, failed: result.failed, invalid: result.invalid,
  blocked: result.blocked, expired: result.expired, skipped_blocked_studio: result.skipped_blocked_studio,
  bytes: result.bytes, per_studio: result.per_studio, blocked_studios: result.blocked_studios,
  skipped: skipped.slice(0, 200), skipped_count: skipped.length,
  cloud_writes: 0, full_media_saved: false, task_state_changed: false,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
db.close();
console.log(JSON.stringify({ report: outFile, scope, selected_scenes: scenes.length, target_count: targets.length,
  downloaded: result.downloaded, reused_sha: result.reused_sha, failed: result.failed, invalid: result.invalid,
  blocked: result.blocked, skipped_count: skipped.length, cloud_writes: 0 }, null, 2));
