#!/usr/bin/env node
/**
 * Fetch higher-resolution variants of already-downloaded public previews.
 *
 * 412x231 thumbnails are enough to find a candidate but not enough to prove a
 * same-set/same-performer scene: SIFT matches skin/background and DINO is
 * dominated by the performer. The studios publish 1920x1080 variants next to
 * the thumbnails; this script derives those URLs and stores them as separate
 * catalog rows. It never downloads full media and never writes the cloud.
 *
 * Usage:
 *   node scripts/upgrade-preview-resolution.mjs \
 *     --from-segment-candidates --from-results runs/.../results-sprites-v5-multimodal.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews } from './lib/catalog-previews.mjs';

const ROOT = process.cwd();
const args = process.argv.slice(2);
const values = name => {
  const result = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === `--${name}`) result.push(args[index + 1]);
  }
  return result;
};
const has = name => args.includes(`--${name}`);

function highResolutionUrl(url) {
  if (/\/top_1_1920x1080\//.test(url)) return null;
  if (/\/top_1_resized\//.test(url)) return url.replace('/top_1_resized/', '/top_1_1920x1080/');
  if (/-c?\d+x\d+\.(jpe?g|webp)(\?.*)?$/i.test(url)) {
    return url.replace(/-c?\d+x\d+(\.(jpe?g|webp))(\?.*)?$/i, '-1920x1080$1$3');
  }
  if (/\/[^/]+\.(jpe?g|webp)(\?.*)?$/i.test(url)) {
    return url.replace(/(\.(jpe?g|webp))(\?.*)?$/i, '-1920x1080$1$3');
  }
  return null;
}

const sceneIds = new Set();
for (const value of values('scene')) {
  for (const id of String(value || '').split(',')) if (id.trim()) sceneIds.add(id.trim());
}
if (has('from-segment-candidates')) {
  const file = path.join(ROOT, 'data/mike/segment-candidates.json');
  if (fs.existsSync(file)) {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const task of payload.tasks || []) {
      for (const segment of task.segments || []) {
        for (const candidate of segment.candidates || []) sceneIds.add(candidate.scene_id);
      }
    }
  }
}
for (const file of values('from-results')) {
  const absolute = path.resolve(file);
  if (!fs.existsSync(absolute)) continue;
  const payload = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  for (const task of payload.tasks || []) {
    for (const candidate of task.candidates || []) sceneIds.add(candidate.scene_id);
  }
}

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const existingStmt = db.prepare(`SELECT url, width, height, path, status FROM previews
  WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL ORDER BY width DESC`);
const presentStmt = db.prepare('SELECT id, status FROM previews WHERE scene_id = ? AND url = ?');
const targets = [];
const seen = new Set();
const skipped = { already_high_res: 0, no_pattern: 0, already_present: 0 };
for (const sceneId of sceneIds) {
  const rows = existingStmt.all(sceneId);
  if (!rows.length) continue;
  const studioId = sceneId.split(':')[0];
  for (const row of rows) {
    if (Number(row.width) >= 1200) { skipped.already_high_res++; continue; }
    const url = highResolutionUrl(row.url);
    if (!url) { skipped.no_pattern++; continue; }
    const key = `${sceneId}|${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (presentStmt.get(sceneId, url)) { skipped.already_present++; continue; }
    targets.push({ scene_id: sceneId, studio_id: studioId, url });
  }
}
db.close();

const summary = has('dry-run')
  ? { dry_run: true, scenes: sceneIds.size, targets: targets.length, skipped, sample: targets.slice(0, 10) }
  : await (async () => {
    const writable = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
    const result = await downloadPreviews(writable, { root: ROOT, targets, concurrency: 6 });
    writable.close();
    return { scenes: sceneIds.size, targets: targets.length, skipped, result };
  })();
console.log(JSON.stringify({ ...summary, cloud_writes: 0 }, null, 2));
