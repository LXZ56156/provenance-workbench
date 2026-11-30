#!/usr/bin/env node
/**
 * Refresh one public static poster for each scene in the Mike index.
 * Used for PervCity, whose catalog signed preview URLs expire.
 *
 * Public pages only; no login, no paywall bypass, no full media, no cloud.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews, ensurePreviewRow } from './lib/catalog-previews.mjs';
import { isStaticPreviewUrl } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'PikPakMikePreview/1.0 (+local research; public static previews only)';
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const indexFile = path.resolve(arg('index', path.join(ROOT, 'data/mike/index.json')));
const outFile = path.resolve(arg('out', path.join(ROOT, 'data/mike/pervcity-preview-refresh.json')));
const studio = arg('studio', 'pervcity');
const limit = Number(arg('limit', '0'));
const delayMs = Math.max(100, Number(arg('delay-ms', '300')) || 300);
const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
let scenes = index.confirmed.filter(scene => !studio || scene.studio === studio);
if (limit > 0) scenes = scenes.slice(0, limit);
const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), studio,
  selected: scenes.length, fetched: 0, blocked: 0, failed: 0, skipped: 0, results: [],
  cloud_writes: 0, full_media_saved: false, task_state_changed: false };

function posterUrls(html, pageUrl) {
  const urls = [];
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    if (!/class\s*=\s*["'][^"']*posterimg[^"']*["']/i.test(tag)) continue;
    const src = /(?:data-src|src)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) urls.push(src);
  }
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if (!/(?:property|name)\s*=\s*["'](?:og:image|twitter:image)["']/i.test(tag)) continue;
    const content = /content\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (content) urls.push(content);
  }
  return [...new Set(urls.map(value => {
    try { return new URL(value, pageUrl).href; } catch { return null; }
  }).filter(Boolean).filter(isStaticPreviewUrl))];
}

for (const scene of scenes) {
  try {
    const response = await fetch(scene.url, { redirect: 'follow', signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' } });
    if ([401, 403, 410, 429].includes(response.status)) {
      report.blocked++;
      report.results.push({ scene_id: scene.scene_id, status: 'blocked', http_status: response.status });
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
    if (!response.ok) {
      report.failed++;
      report.results.push({ scene_id: scene.scene_id, status: 'failed', http_status: response.status });
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
    const html = await response.text();
    const urls = posterUrls(html, response.url);
    if (!urls.length) {
      report.skipped++;
      report.results.push({ scene_id: scene.scene_id, status: 'skipped', reason: 'poster_url_missing' });
      if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
      continue;
    }
    let existing = [];
    try { existing = JSON.parse(db.prepare('SELECT preview_candidates_json FROM scenes WHERE id = ?').get(scene.scene_id).preview_candidates_json); } catch {}
    const merged = [...new Set([...urls, ...existing])].slice(0, 20);
    db.prepare('UPDATE scenes SET preview_candidates_json = ? WHERE id = ?').run(JSON.stringify(merged), scene.scene_id);
    const target = { scene_id: scene.scene_id, studio_id: scene.studio, url: urls[0] };
    ensurePreviewRow(db, target);
    const result = await downloadPreviews(db, { root: ROOT, targets: [target], concurrency: 1 });
    report.fetched++;
    report.results.push({ scene_id: scene.scene_id, status: result.downloaded ? 'fetched' : 'failed',
      url: urls[0], download: result });
  } catch (error) {
    report.failed++;
    report.results.push({ scene_id: scene.scene_id, status: 'failed', error: String(error?.message || error).slice(0, 300) });
  }
  if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
db.close();
console.log(JSON.stringify({ report: outFile, selected: report.selected, fetched: report.fetched,
  blocked: report.blocked, failed: report.failed, skipped: report.skipped, cloud_writes: 0 }, null, 2));
