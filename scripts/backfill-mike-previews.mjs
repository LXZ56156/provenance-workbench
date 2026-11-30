#!/usr/bin/env node
/**
 * Backfill multiple public preview images for Mike catalog scenes.
 *
 * Studio-specific extractors:
 *   - pervcity: official trailer page contentthumbs frames (1x/2x/3x variants)
 *   - swallowed: official scene page numbered gallery (choose the scene's group)
 *   - bangbros: JSON-LD VideoObject thumbnailUrl (usually one official poster)
 *   - other studios: existing preview_candidates_json
 *
 * EvilAngel storyboard cells are handled by scripts/expand-evilangel-scrubbers.py.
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
const UA = 'PikPakMikePreviewBackfill/1.0 (+local research; public static previews only)';
const MAX_IMAGES = 6;
const PERVCITY_MAX_IMAGES = 4;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function normalize(value) {
  return String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
}
function imageUrls(html) {
  return [...new Set((html.match(/https?:\/\/[^"'\s>]+?\.(?:jpg|jpeg|webp|png)(?:\?[^"'\s>]*)?/gi) || [])
    .map(value => value.replace(/&amp;/g, '&')))];
}
function extractPervCity(html) {
  const frames = new Map();
  for (const url of imageUrls(html)) {
    const match = url.match(/contentthumbs\/([^/]+)\/([^/]+)\/(\d+)-(1x|2x|3x)\.(?:jpg|jpeg|webp|png)/i);
    if (!match) continue;
    const key = `${match[1]}/${match[2]}/${match[3]}`;
    const rank = { '1x': 1, '2x': 2, '3x': 3 }[match[4].toLowerCase()] || 0;
    const previous = frames.get(key);
    if (!previous || rank > previous.rank) frames.set(key, { url, rank, frame: Number(match[3]) });
  }
  return [...frames.values()].sort((a, b) => a.frame - b.frame).slice(0, PERVCITY_MAX_IMAGES).map(item => item.url);
}
function extractSwallowed(html, scene) {
  // The tour page embeds the exact current-scene gallery in __NEXT_DATA__.
  // This is more reliable than inferring a group from recommendation tiles.
  try {
    const nextData = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (nextData) {
      const content = JSON.parse(nextData[1])?.props?.pageProps?.content;
      const exact = [...new Set([
        ...(Array.isArray(content?.extra_thumbnails) ? content.extra_thumbnails : []),
        content?.thumb,
        content?.trailer_screencap,
      ].filter(value => typeof value === 'string' && /\.(?:jpg|jpeg|webp|png)(?:\?|$)/i.test(value)))];
      if (exact.length >= 2) return exact.slice(0, MAX_IMAGES);
    }
  } catch { /* fall through to the HTML gallery heuristic */ }
  const groups = new Map();
  for (const url of imageUrls(html)) {
    const match = url.match(/\/([a-z0-9]+(?:_[a-z0-9]+)*)_(\d+)\.(?:jpg|jpeg|webp|png)$/i);
    if (!match) continue;
    const key = match[1];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ url, index: Number(match[2]) });
  }
  if (!groups.size) return [];
  const hints = [
    normalize(scene.slug), normalize(scene.title),
    ...JSON.parse(scene.models_json || '[]').map(normalize),
  ].filter(Boolean);
  let best = null;
  for (const [key, items] of groups) {
    const normalizedKey = normalize(key);
    const normalizedSuffix = normalizedKey.replace(/^swa\d+/, '');
    let score = 0;
    for (const hint of hints) {
      if (!hint) continue;
      if (normalizedSuffix.includes(hint) || hint.includes(normalizedSuffix)) score += 4;
      // Match "lunastar" against "luna" + "star" without relying on a full title.
      if (normalizedSuffix.length >= 6 && hint.includes(normalizedSuffix.slice(0, 6))) score += 2;
    }
    if (!best || score > best.score) best = { key, items, score };
  }
  // Swallowed pages put the current scene's gallery first. If no cast/title
  // hint matched, trust the first gallery rather than a larger recommendation.
  if (!best || best.score === 0) {
    const [key, items] = groups.entries().next().value;
    best = { key, items, score: 0 };
  }
  return best.items.sort((a, b) => a.index - b.index).slice(0, MAX_IMAGES).map(item => item.url);
}
function extractBangbros(html, pageUrl) {
  const urls = [];
  for (const match of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const value = JSON.parse(match[1].trim());
      const objects = Array.isArray(value) ? value : value?.['@graph'] || [value];
      for (const object of objects) {
        if (!object || object['@type'] !== 'VideoObject') continue;
        const images = object.thumbnailUrl || object.image || [];
        const list = Array.isArray(images) ? images : [images];
        for (const image of list) {
          if (typeof image === 'string' && /\.(?:jpg|jpeg|webp|png)(?:\?|$)/i.test(image)) urls.push(image);
        }
      }
    } catch { /* ignore malformed JSON-LD */ }
  }
  return [...new Set(urls)].slice(0, MAX_IMAGES);
}
function extractCandidates(scene) {
  try {
    const values = JSON.parse(scene.preview_candidates_json || '[]');
    return Array.isArray(values) ? values.filter(value => typeof value === 'string').slice(0, MAX_IMAGES) : [];
  } catch {
    return [];
  }
}

const studioFilter = arg('studio', null);
const studioSet = studioFilter ? new Set(String(studioFilter).split(',').map(value => value.trim()).filter(Boolean)) : null;
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const concurrency = Math.max(1, Math.min(12, Number(arg('concurrency', '4')) || 4));
const delayMs = Math.max(100, Number(arg('delay-ms', '400')) || 400);
const dryRun = process.argv.includes('--dry-run');
const outFile = path.resolve(arg('out', path.join(ROOT, 'data/catalog-explorer/preview-backfill-report.json')));
const REMOTE_OUT = path.join(ROOT, 'data/catalog-explorer/remote-previews.json');

const mike = JSON.parse(fs.readFileSync(MIKE_SET, 'utf8'));
const mikeIds = new Set((mike.scenes || []).map(row => row.id));
const db = new DatabaseSync(CATALOG);
db.exec('PRAGMA busy_timeout = 5000');
const galleryCount = db.prepare(`
  SELECT COUNT(DISTINCT COALESCE(p.sha256, p.id)) AS n
  FROM previews p
  WHERE p.scene_id = ? AND p.status = 'ok' AND p.path IS NOT NULL AND p.width >= 400
`);
const rows = db.prepare(`
  SELECT s.id, s.studio_id, s.title, s.slug, s.url, s.models_json, s.preview_candidates_json
  FROM scenes s
  WHERE s.url IS NOT NULL AND s.url != ''
  ORDER BY s.studio_id, s.date DESC, s.title, s.id
`).all().filter(row => mikeIds.has(row.id) && (!studioSet || studioSet.has(row.studio_id)))
  .map(row => ({ ...row, gallery: galleryCount.get(row.id).n }))
  .filter(row => row.gallery < 4);
const selected = limit ? rows.slice(0, limit) : rows;
console.log(JSON.stringify({ selected: selected.length, by_studio: countBy(selected, row => row.studio_id), dry_run: dryRun }, null, 2));

function countBy(values, keyFn) {
  const result = {};
  for (const value of values) {
    const key = keyFn(value);
    result[key] = (result[key] || 0) + 1;
  }
  return result;
}

const report = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  mode: dryRun ? 'dry_run' : 'write',
  selected: selected.length,
  by_studio: countBy(selected, row => row.studio_id),
  processed: 0,
  scenes_with_candidates: 0,
  scenes_reached_4: 0,
  added_images: 0,
  skipped_official_limit: 0,
  blocked: 0,
  failed: 0,
  details: [],
  cloud_writes: 0,
  full_media_saved: false,
};

async function fetchHtml(url) {
  const response = await fetch(url, {
    redirect: 'follow', headers: { 'user-agent': UA, accept: 'text/html' },
    signal: AbortSignal.timeout(25000),
  });
  if ([401, 403, 410, 429].includes(response.status)) {
    const error = new Error(`blocked_${response.status}`);
    error.blocked = response.status;
    throw error;
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function extractForScene(scene) {
  if (scene.studio_id === 'evilangel') return { urls: [], status: 'storyboard_script_required' };
  if (scene.studio_id === 'bangbros') {
    const html = await fetchHtml(scene.url);
    const urls = extractBangbros(html, scene.url);
    // BangBros publicly exposes one poster plus a trailer; download the poster
    // but record the official static limit instead of pretending more exist.
    return { urls: urls.slice(0, 1), status: urls.length ? 'ok' : 'official_static_limit', official_limit: urls.length < 2 };
  }
  if (scene.studio_id === 'pervcity') {
    return { urls: extractPervCity(await fetchHtml(scene.url)), status: 'ok' };
  }
  if (scene.studio_id === 'swallowed') {
    return { urls: extractSwallowed(await fetchHtml(scene.url), scene), status: 'ok' };
  }
  let urls = extractCandidates(scene);
  if (!urls.length) {
    const html = await fetchHtml(scene.url);
    urls = imageUrls(html).filter(url => /contentthumbs|mjedge|preview|gallery/i.test(url)).slice(0, MAX_IMAGES);
  }
  return { urls, status: 'ok' };
}

const details = selected.map(scene => ({
  scene_id: scene.id, studio: scene.studio_id, title: scene.title,
  before: scene.gallery, after: scene.gallery, added: 0, status: 'ok', urls: 0,
}));
let cursor = 0;
let done = 0;
async function extractWorker() {
  while (cursor < selected.length) {
    const index = cursor++;
    const scene = selected[index];
    const detail = details[index];
    try {
      const result = await extractForScene(scene);
      detail.status = result.status;
      detail.urls = result.urls.length;
      detail.sample_urls = result.urls.slice(0, 2);
      detail._urls = result.urls;
      if (result.urls.length) report.scenes_with_candidates++;
      if (result.status === 'official_static_limit' || result.status === 'storyboard_script_required' || result.official_limit) {
        report.skipped_official_limit++;
        detail.official_limit = true;
      }
    } catch (error) {
      detail.status = error.blocked ? `blocked_${error.blocked}` : 'error';
      detail.error = String(error?.message || error).slice(0, 200);
      if (error.blocked) report.blocked++;
      else report.failed++;
    }
    done++;
    if (done % 50 === 0 || done === selected.length) {
      console.log(`[extract ${done}/${selected.length}] candidates=${report.scenes_with_candidates} ` +
        `blocked=${report.blocked} failed=${report.failed} last=${scene.id} ${detail.status}`);
    }
    await sleep(delayMs);
  }
}
await Promise.all(Array.from({ length: Math.min(8, Math.max(1, concurrency * 2)) }, extractWorker));

// Persist the public preview URLs even before local downloads finish. The app
// can render them immediately as an official remote fallback, while the batch
// downloader continues to build the offline cache.
let remoteExisting = {};
if (fs.existsSync(REMOTE_OUT)) {
  try {
    const payload = JSON.parse(fs.readFileSync(REMOTE_OUT, 'utf8'));
    for (const row of payload.scenes || []) {
      if (row?.scene_id) remoteExisting[row.scene_id] = row;
    }
  } catch { remoteExisting = {}; }
}
for (const detail of details) {
  if (!detail._urls?.length) continue;
  // PervCity contentthumbs are short-lived signed CDN URLs; rely on the local
  // stream-and-save downloader instead of exposing expiring remote URLs.
  if (detail.studio === 'pervcity') continue;
  remoteExisting[detail.scene_id] = {
    scene_id: detail.scene_id,
    studio: detail.studio,
    title: detail.title,
    urls: detail._urls,
    extracted_at_utc: new Date().toISOString(),
  };
}
for (const [sceneId, row] of Object.entries(remoteExisting)) {
  if (row?.studio === 'pervcity') delete remoteExisting[sceneId];
}
fs.writeFileSync(REMOTE_OUT, `${JSON.stringify({
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  scenes: Object.values(remoteExisting).sort((a, b) => a.scene_id.localeCompare(b.scene_id)),
}, null, 2)}\n`);

if (!dryRun) {
  const targets = [];
  for (const detail of details) {
    if (detail.status !== 'ok' || !detail._urls?.length) continue;
    for (const url of detail._urls) targets.push({ scene_id: detail.scene_id, studio_id: detail.studio, url });
  }
  console.log(`[download] targets=${targets.length} concurrency=${concurrency}`);
  for (let start = 0; start < targets.length; start += 400) {
    const chunk = targets.slice(start, start + 400);
    const summary = await downloadPreviews(db, { root: ROOT, targets: chunk, concurrency, timeoutMs: 25000, maxAttempts: 2 });
    report.added_images += summary.downloaded + summary.reused_sha;
    report.blocked += summary.blocked;
    report.failed += summary.failed;
    console.log(`[download ${Math.min(start + chunk.length, targets.length)}/${targets.length}] ` +
      `added=${report.added_images} blocked=${report.blocked} failed=${report.failed}`);
  }
}

for (const detail of details) {
  delete detail._urls;
  detail.after = galleryCount.get(detail.scene_id).n;
  detail.added = Math.max(0, detail.after - detail.before);
  if (detail.after >= 4) report.scenes_reached_4++;
  report.details.push(detail);
  report.processed++;
}

db.close();
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ out: path.relative(ROOT, outFile).replaceAll('\\', '/'), selected: report.selected,
  processed: report.processed, scenes_with_candidates: report.scenes_with_candidates,
  scenes_reached_4: report.scenes_reached_4, added_images: report.added_images,
  skipped_official_limit: report.skipped_official_limit, blocked: report.blocked, failed: report.failed,
  cloud_writes: 0 }, null, 2));
