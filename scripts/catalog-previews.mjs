#!/usr/bin/env node
/**
 * Download one public static cover per scene from the local catalog, with
 * SHA-256 deduplication, bounded concurrency and resumable state.
 *
 * Usage:
 *   node scripts/catalog-previews.mjs --limit 1000 [--site trueanal,swallowed]
 *     [--db data/catalog.sqlite] [--concurrency 6] [--report data/preview-report.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { buildPreviewTargets, downloadPreviews } from './lib/catalog-previews.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const dbPath = path.resolve(arg('db', path.join(ROOT, 'data/catalog.sqlite')));
const limit = Number(arg('limit', '1000'));
const concurrency = Number(arg('concurrency', '6'));
const reportPath = path.resolve(arg('report', path.join(ROOT, 'data/preview-report.json')));
const studioIds = String(arg('site', '')).split(',').map(value => value.trim()).filter(Boolean);
const scenesFile = arg('scenes-file', null);
let sceneIds = null;
if (scenesFile) {
  const file = path.resolve(ROOT, scenesFile);
  if (!fs.existsSync(file)) throw new Error(`scenes file not found: ${file}`);
  sceneIds = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .map(value => value.trim()).filter(Boolean);
  if (!sceneIds.length) throw new Error('--scenes-file is empty');
  if (sceneIds.some(value => !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/.test(value))) {
    throw new Error('--scenes-file contains an invalid scene id');
  }
}
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25000) throw new Error('--limit must be 1–25000');
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('--concurrency must be 1–8');
if (!fs.existsSync(dbPath)) throw new Error(`catalog database not found: ${dbPath}; run catalog-sync.mjs first`);

const db = openCatalogDb(dbPath);
const startedAt = new Date().toISOString();
const { targets, stats, studio_count } = buildPreviewTargets(db, { limit, studioIds, sceneIds });
console.error(JSON.stringify({ planned: targets.length, studios: studio_count, ...stats }));
const result = await downloadPreviews(db, { root: ROOT, targets, concurrency });
const totals = db.prepare(`SELECT
  (SELECT COUNT(*) FROM previews) AS rows,
  (SELECT COUNT(*) FROM previews WHERE status='ok') AS ok,
  (SELECT COUNT(*) FROM previews WHERE status='failed') AS failed,
  (SELECT COUNT(*) FROM previews WHERE status='invalid') AS invalid,
  (SELECT COUNT(*) FROM previews WHERE status IN ('blocked_401','blocked_403','blocked_429','expired_410','blocked')) AS blocked
`).get();
const report = { schema_version: 1, started_at_utc: startedAt, finished_at_utc: new Date().toISOString(),
  db: path.relative(ROOT, dbPath).replaceAll('\\', '/'), limit, concurrency, studio_ids: studioIds,
  scene_ids: sceneIds ? sceneIds.length : null,
  planned: targets.length, plan: stats, result, totals };
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ planned: targets.length, result, totals }, null, 2));
