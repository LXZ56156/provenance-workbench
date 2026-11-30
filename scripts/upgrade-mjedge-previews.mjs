#!/usr/bin/env node
/**
 * Upgrade low-resolution mjedge preview stills to the official 1920x1080 variants.
 *
 * Many mjedge-powered tour sites expose a small thumbnail in their HTML
 * (`2-c412x231.jpg`, `1.jpg`) while the same frame is available server-side as
 * `2-1920x1080.jpg`. This script probes those public static variants and stores
 * the high-resolution file in the local catalog. Low-resolution rows are kept;
 * the explorer build keeps the highest-resolution copy of each frame.
 *
 * Public static images only: no login, no paywall bypass, no full media.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { downloadPreviews } from './lib/catalog-previews.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = path.join(ROOT, 'data/catalog.sqlite');
const MIKE_SET = path.join(ROOT, 'data/catalog-explorer/mike-scene-set.json');
const OUT_FILE = path.join(ROOT, 'data/catalog-explorer/backfill/mjedge-hires-run.json');
const UA = 'PikPakMikePreviewUpgrade/1.0 (+local research; public static previews only)';
const VARIANTS = ['1920x1080', '1280x720'];

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

const studioFilter = arg('studio', null);
const studioSet = studioFilter
  ? new Set(String(studioFilter).split(',').map(value => value.trim()).filter(Boolean))
  : null;
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const concurrency = Math.max(1, Math.min(8, Number(arg('concurrency', '6')) || 6));
const probeConcurrency = Math.max(1, Math.min(16, Number(arg('probe-concurrency', '10')) || 10));
const dryRun = process.argv.includes('--dry-run');
const outFile = path.resolve(arg('out', OUT_FILE));

function frameKey(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  let stem = (parsed.pathname.split('/').pop() || '').replace(/\.(?:jpe?g|webp|png)$/i, '');
  stem = stem.replace(/-\d+x\d+$/i, '').replace(/-c\d+x\d+$/i, '');
  if (!stem) return null;
  return `${parsed.hostname}|${parsed.pathname.replace(/\/[^/]+$/, '')}|${stem}`;
}

function highResCandidates(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return []; }
  let stem = (parsed.pathname.split('/').pop() || '').replace(/\.(?:jpe?g|webp|png)$/i, '');
  stem = stem.replace(/-\d+x\d+$/i, '').replace(/-c\d+x\d+$/i, '');
  if (!stem) return [];
  const directory = parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1);
  return VARIANTS.map(size => `${parsed.origin}${directory}${stem}-${size}.jpg`);
}

async function probe(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'HEAD', redirect: 'follow',
        headers: { 'user-agent': UA, accept: 'image/avif,image/webp,image/png,image/jpeg;q=0.9,*/*;q=0.1' },
        signal: AbortSignal.timeout(20000),
      });
      if (response.status === 405 || response.status === 501) return { ok: true, status: response.status, unknown: true };
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      const length = Number(response.headers.get('content-length') || 0);
      return {
        ok: response.ok && type.startsWith('image/') && (length === 0 || length > 8000),
        status: response.status, type, length,
      };
    } catch (error) {
      if (attempt < 2) { await sleep(400); continue; }
      return { ok: false, status: 0, error: String(error?.message || error).slice(0, 200) };
    }
  }
  return { ok: false, status: 0 };
}

if (!fs.existsSync(CATALOG)) throw new Error(`catalog not found: ${CATALOG}`);
if (!fs.existsSync(MIKE_SET)) throw new Error(`Mike set not found: ${MIKE_SET}`);
const mike = JSON.parse(fs.readFileSync(MIKE_SET, 'utf8'));
const mikeIds = new Set((mike.scenes || []).map(row => row.id));

const db = new DatabaseSync(CATALOG);
db.exec('PRAGMA busy_timeout = 5000');
const rows = db.prepare(`
  SELECT p.id, p.scene_id, p.url, p.width, p.height, s.studio_id
  FROM previews p JOIN scenes s ON s.id = p.scene_id
  WHERE p.status = 'ok' AND p.path IS NOT NULL AND p.path != ''
    AND p.width >= 400 AND p.width < 1000
    AND p.url LIKE '%mjedge.net%'
  ORDER BY s.studio_id, p.scene_id, p.width
`).all().filter(row => mikeIds.has(row.scene_id) && (!studioSet || studioSet.has(row.studio_id)));

const frameTargets = new Map();
const highResFrames = new Set(db.prepare(`
  SELECT p.scene_id, p.url FROM previews p JOIN scenes s ON s.id = p.scene_id
  WHERE p.status = 'ok' AND p.width >= 1000 AND p.url LIKE '%mjedge.net%'
`).all().filter(row => mikeIds.has(row.scene_id)).map(row => `${row.scene_id}::${frameKey(row.url)}`));
for (const row of rows) {
  const key = `${row.scene_id}::${frameKey(row.url) || row.url}`;
  if (highResFrames.has(key)) continue;
  if (!frameTargets.has(key)) {
    frameTargets.set(key, { scene_id: row.scene_id, studio_id: row.studio_id, source_url: row.url });
  }
}
let frames = [...frameTargets.values()];
if (limit) frames = frames.slice(0, limit);

const report = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  mode: dryRun ? 'dry_run' : 'write',
  selected_frames: frames.length,
  by_studio: {},
  candidates: 0,
  probe_failed: 0,
  downloaded: 0,
  reused_sha: 0,
  failed: 0,
  blocked: 0,
  bytes: 0,
  backup: null,
  details: [],
  failures: [],
  cloud_writes: 0,
  full_media_saved: false,
};
const noteStudio = studio => {
  if (!report.by_studio[studio]) {
    report.by_studio[studio] = { frames: 0, candidates: 0, probe_failed: 0, downloaded: 0, reused_sha: 0, failed: 0, blocked: 0, bytes: 0 };
  }
  report.by_studio[studio].frames++;
  return report.by_studio[studio];
};

let cursor = 0;
const targets = [];
let probed = 0;
async function probeWorker() {
  while (cursor < frames.length) {
    const frame = frames[cursor++];
    const stats = noteStudio(frame.studio_id);
    let chosen = null;
    for (const candidate of highResCandidates(frame.source_url)) {
      const result = await probe(candidate);
      if (result.ok) { chosen = candidate; break; }
    }
    probed++;
    if (probed % 200 === 0) console.log(`[probe ${probed}/${frames.length}] candidates=${report.candidates} failed=${report.probe_failed}`);
    if (!chosen) {
      stats.probe_failed++;
      report.probe_failed++;
      if (report.failures.length < 100) {
        report.failures.push({ scene_id: frame.scene_id, source_url: frame.source_url, reason: 'no_high_res_variant' });
      }
      continue;
    }
    stats.candidates++;
    report.candidates++;
    targets.push({ scene_id: frame.scene_id, studio_id: frame.studio_id, url: chosen });
  }
}
await Promise.all(Array.from({ length: probeConcurrency }, () => probeWorker()));

if (!dryRun && targets.length) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const backup = `${CATALOG}.bak-${stamp}-mjedge-hires`;
  fs.copyFileSync(CATALOG, backup);
  report.backup = path.relative(ROOT, backup).replaceAll('\\', '/');
  for (let start = 0; start < targets.length; start += 400) {
    const chunk = targets.slice(start, start + 400);
    const summary = await downloadPreviews(db, {
      root: ROOT, targets: chunk, concurrency, timeoutMs: 25000, maxAttempts: 2,
    });
    report.downloaded += summary.downloaded;
    report.reused_sha += summary.reused_sha;
    report.failed += summary.failed;
    report.blocked += summary.blocked;
    report.bytes += summary.bytes;
    for (const [studio, stats] of Object.entries(summary.per_studio)) {
      const entry = report.by_studio[studio] || (report.by_studio[studio] = { frames: 0, candidates: 0, probe_failed: 0, downloaded: 0, reused_sha: 0, failed: 0, blocked: 0, bytes: 0 });
      entry.downloaded += stats.downloaded;
      entry.reused_sha += stats.reused_sha;
      entry.failed += stats.failed;
      entry.blocked += stats.blocked;
      entry.bytes += stats.bytes;
    }
    console.log(`[download ${Math.min(start + chunk.length, targets.length)}/${targets.length}] ` +
      `downloaded=${report.downloaded} reused=${report.reused_sha} failed=${report.failed} blocked=${report.blocked}`);
  }
}

db.close();
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  out: path.relative(ROOT, outFile).replaceAll('\\', '/'),
  mode: report.mode,
  selected_frames: report.selected_frames,
  candidates: report.candidates,
  probe_failed: report.probe_failed,
  downloaded: report.downloaded,
  reused_sha: report.reused_sha,
  failed: report.failed,
  blocked: report.blocked,
  bytes: report.bytes,
  backup: report.backup,
  cloud_writes: 0,
}, null, 2));
