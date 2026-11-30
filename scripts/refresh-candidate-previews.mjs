#!/usr/bin/env node
/**
 * Refresh one public static preview for candidate scenes whose catalog URL
 * has expired. Reads the public scene/trailer page and records its og:image or
 * twitter:image. No login, no paywall bypass, no video download, no cloud write.
 *
 * Usage:
 *   node scripts/refresh-candidate-previews.mjs --run-id auto-phase4-frames-20261025
 *   node scripts/refresh-candidate-previews.mjs --task TW-0220,TW-0241
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews, ensurePreviewRow } from './lib/catalog-previews.mjs';
import { isStaticPreviewUrl } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'PikPakPreviewRefresh/1.0 (+local research; public static previews only)';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function list(name) {
  const values = [];
  for (let index = 0; index < process.argv.length; index++) {
    if (process.argv[index] === `--${name}` && index + 1 < process.argv.length) {
      values.push(...process.argv[index + 1].split(',').map(value => value.trim()).filter(Boolean));
    }
  }
  return values;
}

const runId = arg('run-id');
const explicitTasks = list('task');
const outFile = path.resolve(arg('out', path.join(ROOT, 'runs/optimization-20261025/preview-refresh.json')));
const limit = Number(arg('limit', '0'));
if (!runId && !explicitTasks.length) throw new Error('--run-id or --task is required');

const matchesFile = path.join(ROOT, 'research/catalogs/matches-all.json');
const matches = fs.existsSync(matchesFile) ? JSON.parse(fs.readFileSync(matchesFile, 'utf8')) : { results: [] };
const matchByTask = new Map((matches.results || []).map(result => [result.task_id, result]));

let taskIds = explicitTasks;
if (runId) {
  const stateFile = path.join(ROOT, 'state/auto', `${runId}.json`);
  if (!fs.existsSync(stateFile)) throw new Error(`auto run not found: ${runId}`);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  taskIds = (state.tasks || []).filter(task => task.status !== 'applied').map(task => task.task_id);
}
taskIds = [...new Set(taskIds)];
if (limit > 0) taskIds = taskIds.slice(0, limit);

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), run_id: runId || null,
  selected_tasks: taskIds.length, pages: [], results: [], downloaded: 0, blocked: 0, failed: 0,
  task_state_changed: false, cloud_writes: 0, full_media_saved: false };

function pageImageUrls(html, pageUrl) {
  const urls = [];
  // Some public trailer pages expose the scene poster in a hidden posterimg;
  // prefer it over og:image, which can point at a path that returns 404.
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    if (!/class\s*=\s*["'][^"']*posterimg[^"']*["']/i.test(tag)) continue;
    const src = /(?:data-src|src)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (src) urls.push(src);
  }
  const meta = /<meta\b[^>]*>/gi;
  for (const tag of html.match(meta) || []) {
    if (!/(?:property|name)\s*=\s*["'](?:og:image|twitter:image|image)["']/i.test(tag)) continue;
    const content = /content\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (content) urls.push(content);
  }
  for (const match of html.matchAll(/<link\b[^>]+rel\s*=\s*["']image_src["'][^>]*>/gi)) {
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(match[0])?.[1];
    if (href) urls.push(href);
  }
  return [...new Set(urls.map(value => {
    try { return new URL(value, pageUrl).href; } catch { return null; }
  }).filter(Boolean).filter(isStaticPreviewUrl))];
}

async function refreshOne(candidateUrl) {
  const scene = db.prepare('SELECT * FROM scenes WHERE url = ?').get(candidateUrl);
  if (!scene) return { candidate_url: candidateUrl, status: 'skipped', reason: 'candidate_not_in_catalog' };
  let response;
  try {
    response = await fetch(candidateUrl, { redirect: 'follow', signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' } });
  } catch (error) {
    return { candidate_url: candidateUrl, status: 'failed', reason: 'FETCH_FAILED', error: String(error?.message || error).slice(0, 300) };
  }
  const page = { candidate_url: candidateUrl, http_status: response.status, final_url: response.url,
    content_type: response.headers.get('content-type'), action: 'public_page_fetch', accepted_terms: false };
  report.pages.push(page);
  if ([401, 403, 410, 429].includes(response.status)) {
    report.blocked++;
    return { candidate_url: candidateUrl, status: 'blocked', http_status: response.status, scene_id: scene.id };
  }
  if (!response.ok) {
    report.failed++;
    return { candidate_url: candidateUrl, status: 'failed', http_status: response.status, scene_id: scene.id };
  }
  const html = await response.text();
  const urls = pageImageUrls(html, response.url);
  page.image_urls = urls;
  if (!urls.length) {
    report.failed++;
    return { candidate_url: candidateUrl, status: 'failed', reason: 'NO_PUBLIC_PREVIEW_URL', scene_id: scene.id };
  }
  let existing = [];
  try { existing = JSON.parse(scene.preview_candidates_json); } catch {}
  const merged = [...new Set([...urls, ...existing])].slice(0, 20);
  db.prepare('UPDATE scenes SET preview_candidates_json = ? WHERE id = ?').run(JSON.stringify(merged), scene.id);
  const images = [];
  for (const url of urls.slice(0, 3)) {
    const target = { scene_id: scene.id, studio_id: scene.studio_id, url };
    ensurePreviewRow(db, target);
    const result = await downloadPreviews(db, { root: ROOT, targets: [target], concurrency: 1 });
    report.downloaded += result.downloaded;
    report.blocked += result.blocked;
    report.failed += result.failed + result.invalid;
    const row = db.prepare(`SELECT path, status, http_status FROM previews WHERE scene_id = ? AND url = ?`).get(scene.id, url);
    images.push({ url, status: row?.status || null, http_status: row?.http_status || null,
      path: row?.path || null, download: result });
  }
  return { candidate_url: candidateUrl, status: images.some(image => image.status === 'ok') ? 'refreshed' : 'failed',
    scene_id: scene.id, page, images };
}

try {
  const seen = new Set();
  for (const taskId of taskIds) {
    const taskFile = path.join(ROOT, 'state/tasks', `${taskId}.json`);
    let taskCandidateUrl = null;
    if (fs.existsSync(taskFile)) {
      try { taskCandidateUrl = JSON.parse(fs.readFileSync(taskFile, 'utf8')).candidate_url || null; } catch {}
    }
    const candidateUrl = matchByTask.get(taskId)?.candidates?.[0]?.url || taskCandidateUrl;
    if (!candidateUrl) { report.results.push({ task_id: taskId, status: 'skipped', reason: 'candidate_url_missing' }); continue; }
    let result;
    if (seen.has(candidateUrl)) result = { ...report.results.find(row => row.candidate_url === candidateUrl), task_id: taskId };
    else { seen.add(candidateUrl); result = await refreshOne(candidateUrl); result.task_id = taskId; }
    report.results.push(result);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: outFile, selected_tasks: report.selected_tasks, pages: report.pages.length,
    refreshed: report.results.filter(row => row.status === 'refreshed').length,
    blocked: report.blocked, failed: report.failed, downloaded: report.downloaded, cloud_writes: 0 }, null, 2));
} finally { db.close(); }
