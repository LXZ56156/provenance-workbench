#!/usr/bin/env node
/**
 * Validate official scene links for Mike scenes.
 *
 * GET only; follows redirects; does not read/download media bodies. Records
 * status, final URL and HTTP code in data/catalog-explorer/link-check.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const OUT = path.join(ROOT, 'data/catalog-explorer/link-check.json');
const UA = 'PikPakCatalogLinkCheck/1.0 (+local research; public pages only)';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const limit = Math.max(0, Number(arg('limit', '0')) || 0);
const studio = arg('studio', null);
const concurrency = Math.max(1, Math.min(16, Number(arg('concurrency', '10')) || 10));
const delayMs = Math.max(0, Number(arg('delay-ms', '50')) || 50);
const outFile = path.resolve(arg('out', OUT));

const db = new DatabaseSync(EXPLORER, { readOnly: true });
const rows = db.prepare(`SELECT id, studio_id, official_url FROM scenes
  WHERE is_mike = 1 AND is_valid_scene = 1 AND official_url != ''
  ${studio ? 'AND studio_id = ?' : ''} ORDER BY studio_id, id`).all(...(studio ? [studio] : []));
db.close();
const selected = limit ? rows.slice(0, limit) : rows;
const results = [];
let cursor = 0;
let done = 0;
const started = Date.now();

function classify(response, error) {
  if (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
    return 'error';
  }
  if ([401, 403, 410, 429].includes(response.status)) return `blocked_${response.status}`;
  if (response.status >= 200 && response.status < 400) return 'ok';
  if (response.status === 404) return 'missing_404';
  if (response.status >= 500) return `http_${response.status}`;
  return `http_${response.status}`;
}

async function worker() {
  while (cursor < selected.length) {
    const index = cursor++;
    const row = selected[index];
    let status;
    let httpStatus = null;
    let finalUrl = row.official_url;
    let error = null;
    try {
      const response = await fetch(row.official_url, {
        redirect: 'follow', headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
        signal: AbortSignal.timeout(20000),
      });
      httpStatus = response.status;
      finalUrl = response.url;
      status = classify(response, null);
      try { await response.body?.cancel(); } catch { /* ignore */ }
    } catch (exc) {
      status = classify(null, exc);
      error = String(exc?.message || exc).slice(0, 200);
    }
    results.push({ scene_id: row.id, studio: row.studio_id, official_url: row.official_url,
      status, http_status: httpStatus, final_url: finalUrl, error });
    done++;
    if (done % 100 === 0 || done === selected.length) {
      const bad = results.filter(item => item.status !== 'ok').length;
      console.log(`[${done}/${selected.length}] bad=${bad} last=${row.id} ${status}`);
    }
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

console.log(JSON.stringify({ selected: selected.length, concurrency, studio: studio || 'all' }, null, 2));
await Promise.all(Array.from({ length: concurrency }, worker));
const summary = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  checked: results.length,
  ok: results.filter(item => item.status === 'ok').length,
  bad: results.filter(item => item.status !== 'ok').length,
  by_status: results.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, {}),
  elapsed_s: Math.round((Date.now() - started) / 1000),
  results: results.filter(item => item.status !== 'ok'),
  cloud_writes: 0,
};
fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ out: path.relative(ROOT, outFile).replaceAll('\\', '/'), checked: summary.checked,
  ok: summary.ok, bad: summary.bad, by_status: summary.by_status, elapsed_s: summary.elapsed_s }, null, 2));
