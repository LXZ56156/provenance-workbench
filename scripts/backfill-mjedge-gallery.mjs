#!/usr/bin/env node
/**
 * Backfill the complete official still gallery for mjedge-powered tour sites.
 *
 * TrueAnal / AllAnal / AnalOnly / Nympho / Swallowed embed the current scene's
 * complete image set in `__NEXT_DATA__.props.pageProps.content.extra_thumbnails`.
 * The catalog only kept one or two size variants of the first frames, which made
 * detail pages look like "one clear cover + blurry duplicates". This script:
 *   1. fetches each Mike scene page,
 *   2. extracts every distinct frame (up to --max-frames),
 *   3. resolves the official 1920x1080 variant (fallback 1280x720, then the
 *      original frame URL),
 *   4. stores it in the local catalog. The explorer keeps the highest-resolution
 *      copy of each frame and hides anything below 600px from the main gallery.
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
const OUT_FILE = path.join(ROOT, 'data/catalog-explorer/backfill/mjedge-gallery-run.json');
const UA = 'PikPakMikeGalleryBackfill/1.0 (+local research; public static previews only)';
const STUDIOS = new Set(['trueanal', 'allanal', 'analonly', 'nympho', 'swallowed']);

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function frameKey(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  let stem = (parsed.pathname.split('/').pop() || '').replace(/\.(?:jpe?g|webp|png)$/i, '');
  stem = stem.replace(/-\d+x\d+$/i, '').replace(/-c\d+x\d+$/i, '');
  if (!stem) return null;
  return `${parsed.hostname}|${parsed.pathname.replace(/\/[^/]+$/, '')}|${stem}`;
}
function resolutionVariant(url, size) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  let stem = (parsed.pathname.split('/').pop() || '').replace(/\.(?:jpe?g|webp|png)$/i, '');
  stem = stem.replace(/-\d+x\d+$/i, '').replace(/-c\d+x\d+$/i, '');
  if (!stem) return null;
  const directory = parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1);
  return `${parsed.origin}${directory}${stem}-${size}.jpg`;
}
function isStaticImage(url) {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol)
      && /\.(?:jpe?g|png|webp)$/i.test(parsed.pathname);
  } catch { return false; }
}
function pageFrames(html) {
  const found = [];
  const add = url => {
    if (typeof url === 'string' && isStaticImage(url)) found.push(url.replace(/&amp;/g, '&'));
  };
  const nextData = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (nextData) {
    try {
      const content = JSON.parse(nextData[1])?.props?.pageProps?.content;
      for (const url of Array.isArray(content?.extra_thumbnails) ? content.extra_thumbnails : []) add(url);
      add(content?.thumb);
      add(content?.trailer_screencap);
    } catch { /* fall back to an empty list */ }
  }
  const unique = new Map();
  for (const url of found) {
    const key = frameKey(url) || url;
    if (!unique.has(key)) unique.set(key, url);
  }
  return [...unique.values()];
}
async function fetchHtml(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: 'follow',
        headers: { 'user-agent': UA, accept: 'text/html' },
        signal: AbortSignal.timeout(25000),
      });
      if ([401, 403, 410, 429].includes(response.status)) {
        const error = new Error(`blocked_${response.status}`);
        error.blocked = response.status;
        throw error;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    } catch (error) {
      if (error.blocked || attempt === 2) throw error;
      await sleep(500 * attempt);
    }
  }
  throw new Error('fetch_failed');
}

const studioFilter = arg('studio', null);
const studioSet = studioFilter
  ? new Set(String(studioFilter).split(',').map(value => value.trim()).filter(Boolean))
  : null;
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const maxFrames = Math.max(1, Math.min(12, Number(arg('max-frames', '6')) || 6));
const pageConcurrency = Math.max(1, Math.min(10, Number(arg('page-concurrency', '6')) || 6));
const downloadConcurrency = Math.max(1, Math.min(8, Number(arg('concurrency', '8')) || 8));
const dryRun = process.argv.includes('--dry-run');
const outFile = path.resolve(arg('out', OUT_FILE));

if (!fs.existsSync(CATALOG)) throw new Error(`catalog not found: ${CATALOG}`);
if (!fs.existsSync(MIKE_SET)) throw new Error(`Mike set not found: ${MIKE_SET}`);
const mike = JSON.parse(fs.readFileSync(MIKE_SET, 'utf8'));
const mikeIds = new Set((mike.scenes || []).map(row => row.id));

const db = new DatabaseSync(CATALOG);
db.exec('PRAGMA busy_timeout = 5000');
const sceneRows = db.prepare(`
  SELECT s.id, s.studio_id, s.title, s.url FROM scenes s
  WHERE s.url IS NOT NULL AND s.url != ''
  ORDER BY s.studio_id, s.date DESC, s.id
`).all().filter(row => mikeIds.has(row.id) && STUDIOS.has(row.studio_id)
  && (!studioSet || studioSet.has(row.studio_id)));
const selected = limit ? sceneRows.slice(0, limit) : sceneRows;

const highResFrames = new Set(db.prepare(`
  SELECT p.scene_id, p.url FROM previews p
  WHERE p.status = 'ok' AND p.width >= 1000 AND p.url LIKE '%mjedge.net%'
`).all().filter(row => mikeIds.has(row.scene_id))
  .map(row => `${row.scene_id}::${frameKey(row.url)}`));

const report = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  mode: dryRun ? 'dry_run' : 'write',
  selected_scenes: selected.length,
  by_studio: {},
  scenes_fetched: 0,
  scenes_failed: 0,
  frames_discovered: 0,
  frames_already_high: 0,
  targets_initial: 0,
  fallback_1280: 0,
  fallback_original: 0,
  resolved_frames: 0,
  unresolved_frames: 0,
  downloaded: 0,
  reused_sha: 0,
  failed: 0,
  blocked: 0,
  bytes: 0,
  backup: null,
  failures: [],
  unresolved: [],
  cloud_writes: 0,
  full_media_saved: false,
};
const statsFor = studio => {
  if (!report.by_studio[studio]) {
    report.by_studio[studio] = {
      scenes: 0, scenes_fetched: 0, scenes_failed: 0, frames_discovered: 0,
      frames_already_high: 0, targets_initial: 0, fallback_1280: 0, fallback_original: 0,
      resolved_frames: 0, unresolved_frames: 0, downloaded: 0, reused_sha: 0, failed: 0, blocked: 0, bytes: 0,
    };
  }
  return report.by_studio[studio];
};

// Phase 1: fetch pages and collect distinct official frames.
const frames = [];
let pageCursor = 0;
let pagesDone = 0;
async function pageWorker() {
  while (pageCursor < selected.length) {
    const scene = selected[pageCursor++];
    const stats = statsFor(scene.studio_id);
    stats.scenes++;
    try {
      const html = await fetchHtml(scene.url);
      const found = pageFrames(html).slice(0, maxFrames);
      report.scenes_fetched++;
      stats.scenes_fetched++;
      report.frames_discovered += found.length;
      stats.frames_discovered += found.length;
      for (const url of found) frames.push({ scene_id: scene.id, studio_id: scene.studio_id, url });
      pagesDone++;
      if (pagesDone % 50 === 0) console.log(`[page ${pagesDone}/${selected.length}] frames=${report.frames_discovered} failed=${report.scenes_failed}`);
    } catch (error) {
      report.scenes_failed++;
      stats.scenes_failed++;
      if (report.failures.length < 60) {
        report.failures.push({ scene_id: scene.id, stage: 'page', error: String(error?.message || error).slice(0, 200) });
      }
    }
  }
}
await Promise.all(Array.from({ length: pageConcurrency }, () => pageWorker()));
console.log(`[pages] fetched=${report.scenes_fetched} failed=${report.scenes_failed} frames=${report.frames_discovered}`);

// Phase 2: derive 1920x1080 targets for frames that are not already high-res.
const targets = [];
const targetByHigh = new Map();
for (const frame of frames) {
  const key = `${frame.scene_id}::${frameKey(frame.url) || frame.url}`;
  const stats = statsFor(frame.studio_id);
  if (highResFrames.has(key)) {
    report.frames_already_high++;
    stats.frames_already_high++;
    continue;
  }
  const high = resolutionVariant(frame.url, '1920x1080');
  if (!high) continue;
  if (targetByHigh.has(`${frame.scene_id}::${high}`)) continue;
  targetByHigh.set(`${frame.scene_id}::${high}`, frame);
  targets.push({ scene_id: frame.scene_id, studio_id: frame.studio_id, url: high });
}
report.targets_initial = targets.length;
for (const target of targets) statsFor(target.studio_id).targets_initial++;

async function runDownloads(list) {
  for (let start = 0; start < list.length; start += 400) {
    const chunk = list.slice(start, start + 400);
    const summary = await downloadPreviews(db, {
      root: ROOT, targets: chunk, concurrency: downloadConcurrency, timeoutMs: 25000, maxAttempts: 2,
    });
    report.downloaded += summary.downloaded;
    report.reused_sha += summary.reused_sha;
    report.failed += summary.failed;
    report.blocked += summary.blocked;
    report.bytes += summary.bytes;
    for (const [studio, stats] of Object.entries(summary.per_studio)) {
      const entry = report.by_studio[studio];
      if (!entry) continue;
      entry.downloaded += stats.downloaded;
      entry.reused_sha += stats.reused_sha;
      entry.failed += stats.failed;
      entry.blocked += stats.blocked;
      entry.bytes += stats.bytes;
    }
    console.log(`[download ${Math.min(start + chunk.length, list.length)}/${list.length}] ` +
      `downloaded=${report.downloaded} reused=${report.reused_sha} failed=${report.failed} blocked=${report.blocked}`);
  }
}

if (!dryRun && targets.length) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const backup = `${CATALOG}.bak-${stamp}-mjedge-gallery`;
  fs.copyFileSync(CATALOG, backup);
  report.backup = path.relative(ROOT, backup).replaceAll('\\', '/');
  await runDownloads(targets);

  // Fallback 1: frames whose 1920x1080 variant is unavailable.
  const failedHigh = new Map();
  for (const target of targets) {
    const row = db.prepare('SELECT status FROM previews WHERE scene_id = ? AND url = ?').get(target.scene_id, target.url);
    if (row?.status !== 'ok') failedHigh.set(`${target.scene_id}::${target.url}`, target);
  }
  const fallback1280 = [];
  for (const target of failedHigh.values()) {
    const url = target.url.replace(/-1920x1080\.jpg$/i, '-1280x720.jpg');
    fallback1280.push({ ...target, url, original_url: targetByHigh.get(`${target.scene_id}::${target.url}`)?.url });
  }
  report.fallback_1280 = fallback1280.length;
  for (const target of fallback1280) statsFor(target.studio_id).fallback_1280++;
  if (fallback1280.length) await runDownloads(fallback1280);

  // Fallback 2: original official frame when neither high-res variant exists.
  const fallbackOriginal = [];
  for (const target of fallback1280) {
    const row = db.prepare('SELECT status FROM previews WHERE scene_id = ? AND url = ?').get(target.scene_id, target.url);
    if (row?.status === 'ok' || !target.original_url) continue;
    fallbackOriginal.push({ scene_id: target.scene_id, studio_id: target.studio_id, url: target.original_url });
  }
  report.fallback_original = fallbackOriginal.length;
  for (const target of fallbackOriginal) statsFor(target.studio_id).fallback_original++;
  if (fallbackOriginal.length) await runDownloads(fallbackOriginal);
}

// Resolve final state per discovered frame from the catalog.
const selectedIds = new Set(frames.map(frame => frame.scene_id));
const okByScene = new Map();
for (const row of db.prepare("SELECT scene_id, url, width FROM previews WHERE status = 'ok' AND scene_id IN (SELECT id FROM scenes WHERE url IS NOT NULL)").all()) {
  if (!selectedIds.has(row.scene_id)) continue;
  if (!okByScene.has(row.scene_id)) okByScene.set(row.scene_id, new Map());
  okByScene.get(row.scene_id).set(row.url, row.width);
}
for (const frame of frames) {
  const stats = report.by_studio[frame.studio_id];
  const urls = new Set([
    frame.url,
    resolutionVariant(frame.url, '1920x1080'),
    resolutionVariant(frame.url, '1280x720'),
    frame.url.replace(/\.(?:jpe?g|webp|png)$/i, '-c1280x720.jpg'),
  ].filter(Boolean));
  const resolved = [...urls].some(url => okByScene.get(frame.scene_id)?.has(url));
  if (resolved) {
    report.resolved_frames++;
    stats.resolved_frames++;
  } else {
    report.unresolved_frames++;
    stats.unresolved_frames++;
    if (report.unresolved.length < 60) {
      report.unresolved.push({ scene_id: frame.scene_id, studio_id: frame.studio_id, url: frame.url });
    }
  }
}

db.close();
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({
  out: path.relative(ROOT, outFile).replaceAll('\\', '/'),
  mode: report.mode,
  selected_scenes: report.selected_scenes,
  scenes_fetched: report.scenes_fetched,
  scenes_failed: report.scenes_failed,
  frames_discovered: report.frames_discovered,
  frames_already_high: report.frames_already_high,
  targets_initial: report.targets_initial,
  fallback_1280: report.fallback_1280,
  fallback_original: report.fallback_original,
  resolved_frames: report.resolved_frames,
  unresolved_frames: report.unresolved_frames,
  downloaded: report.downloaded,
  reused_sha: report.reused_sha,
  failed: report.failed,
  blocked: report.blocked,
  bytes: report.bytes,
  backup: report.backup,
  cloud_writes: 0,
}, null, 2));
