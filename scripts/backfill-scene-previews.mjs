#!/usr/bin/env node
/**
 * Backfill multiple public stills for catalog scenes that only have one image.
 *
 * Reads the scene's public page, extracts static gallery images (prefers the
 * largest published variant), downloads them into data/previews, and records
 * them in catalog.sqlite. Public static images only: no login, no paywall
 * bypass, no full media, no cloud write.
 *
 * Usage:
 *   node scripts/backfill-scene-previews.mjs --results runs/twitter-match-current/results.json --min-previews 3
 *   node scripts/backfill-scene-previews.mjs --studio pervcity --limit 50 --min-previews 3
 *   node scripts/backfill-scene-previews.mjs --scene-id pervcity:abc --min-previews 3
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews } from './lib/catalog-previews.mjs';
import { isStaticPreviewUrl } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'PikPakPreviewBackfill/1.0 (+local research; public static previews only)';
const MAX_IMAGES = 9;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

const resultsFile = arg('results', null);
const studioFilter = arg('studio', null);
const studioWhitelist = studioFilter
  ? new Set(String(studioFilter).split(',').map(value => value.trim()).filter(Boolean))
  : null;
const sceneIdArg = arg('scene-id', null);
const minPreviews = Math.max(2, Number(arg('min-previews', '3')) || 3);
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const concurrency = Math.min(6, Math.max(1, Number(arg('concurrency', '4')) || 4));
const delayMs = Math.max(150, Number(arg('delay-ms', '450')) || 450);
const outFile = path.resolve(arg('out', path.join(ROOT, 'runs',
  `preview-backfill-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')}`,
  'summary.json')));

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const previewCount = db.prepare(`SELECT COUNT(*) AS n FROM previews
  WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL AND width >= 240`);
const sceneRow = db.prepare('SELECT id, studio_id, title, url FROM scenes WHERE id = ?');

const wanted = new Map();
if (sceneIdArg) {
  for (const value of String(sceneIdArg).split(',').map(item => item.trim()).filter(Boolean)) {
    const row = sceneRow.get(value);
    if (row) wanted.set(value, row);
  }
}
if (resultsFile) {
  const payload = JSON.parse(fs.readFileSync(path.resolve(resultsFile), 'utf8'));
  for (const task of payload.tasks || []) {
    for (const candidate of task.candidates || []) {
      const sceneId = candidate.scene_id;
      if (!sceneId || !String(sceneId).includes(':')) continue;
      if ((candidate.previews || []).length >= minPreviews) continue;
      const row = sceneRow.get(sceneId);
      if (row && (!studioWhitelist || studioWhitelist.has(row.studio_id))) wanted.set(sceneId, row);
    }
  }
}
if (!sceneIdArg && !resultsFile) {
  const studios = studioFilter
    ? [studioFilter]
    : db.prepare('SELECT DISTINCT studio_id FROM scenes ORDER BY studio_id').all().map(row => row.studio_id);
  for (const studio of studios) {
    const rows = db.prepare(`SELECT s.id, s.studio_id, s.title, s.url FROM scenes s
      WHERE s.studio_id = ? AND s.url IS NOT NULL AND s.url != ''
      ORDER BY s.date DESC, s.title, s.id`).all(studio);
    for (const row of rows) {
      const count = previewCount.get(row.id).n;
      if (count >= minPreviews) continue;
      wanted.set(row.id, row);
      if (limit && wanted.size >= limit) break;
    }
    if (limit && wanted.size >= limit) break;
  }
}

function extractImageUrls(html, pageUrl) {
  const preferred = [];
  const other = [];
  const add = (value, prefer = false) => {
    if (!value) return;
    const trimmed = String(value).trim().replace(/^['"]|['"]$/g, '');
    if (!trimmed || trimmed.startsWith('data:')) return;
    try {
      const absolute = new URL(trimmed, pageUrl).href;
      if (!isStaticPreviewUrl(absolute)) return;
      if (/assets\/images|login|signup|enter|exit|logo|icon|favicon|sprite|avatar|flag|visa|mastercard|amex/i.test(absolute)) return;
      (prefer ? preferred : other).push(absolute);
    } catch { /* ignore malformed URLs */ }
  };
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    let picked = null;
    let prefer = false;
    for (const attribute of ['src0_3x', 'src0_2x', 'data-src', 'src']) {
      const match = new RegExp(`${attribute}\\s*=\\s*["']([^"']+)`, 'i').exec(tag);
      if (match) {
        picked = match[1];
        prefer = attribute.startsWith('src0_') || /contentthumbs|mjedge/i.test(match[1]);
        break;
      }
    }
    add(picked, prefer);
  }
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (!/(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["']/i.test(tag)) continue;
    const match = /content\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (match) add(match[1], true);
  }
  return [...new Set([...preferred, ...other])].slice(0, MAX_IMAGES);
}

const report = {
  schema_version: 1, generated_at_utc: new Date().toISOString(),
  min_previews: minPreviews, selected_scenes: wanted.size,
  processed: 0, improved: 0, unchanged: 0, blocked: 0, failed: 0,
  added_images: 0, details: [], cloud_writes: 0,
};

const scenes = [...wanted.values()];
for (const [index, scene] of scenes.entries()) {
  const before = previewCount.get(scene.id).n;
  const detail = { scene_id: scene.id, studio: scene.studio_id, title: scene.title,
    url: scene.url, before, after: before, added: 0, status: 'ok' };
  try {
    const response = await fetch(scene.url, {
      redirect: 'follow', headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(25000),
    });
    if ([401, 403, 410, 429].includes(response.status)) {
      detail.status = `blocked_${response.status}`;
      report.blocked++;
      report.details.push(detail);
      await sleep(delayMs);
      continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    const imageUrls = extractImageUrls(html, scene.url);
    const targets = imageUrls.map(url => ({ scene_id: scene.id, studio_id: scene.studio_id, url }));
    if (targets.length) {
      const summary = await downloadPreviews(db, {
        root: ROOT, targets, concurrency, timeoutMs: 25000, maxAttempts: 2,
      });
      detail.download = { downloaded: summary.downloaded, reused_sha: summary.reused_sha,
        failed: summary.failed, invalid: summary.invalid, blocked: summary.blocked };
    }
    const after = previewCount.get(scene.id).n;
    detail.after = after;
    detail.added = Math.max(0, after - before);
    report.added_images += detail.added;
    if (detail.added > 0) report.improved++; else report.unchanged++;
  } catch (error) {
    detail.status = 'error';
    detail.error = String(error?.message || error).slice(0, 200);
    report.failed++;
  }
  report.processed++;
  report.details.push(detail);
  if ((index + 1) % 10 === 0 || index + 1 === scenes.length) {
    console.log(`[${index + 1}/${scenes.length}] improved=${report.improved} added=${report.added_images} ` +
      `blocked=${report.blocked} failed=${report.failed} last=${scene.id} ${detail.status}`);
  }
  await sleep(delayMs);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
db.close();
console.log(JSON.stringify({ out: path.relative(ROOT, outFile).replaceAll('\\', '/'),
  selected_scenes: report.selected_scenes, processed: report.processed,
  improved: report.improved, added_images: report.added_images,
  unchanged: report.unchanged, blocked: report.blocked, failed: report.failed }, null, 2));
