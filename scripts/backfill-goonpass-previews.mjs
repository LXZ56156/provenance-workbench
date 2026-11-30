#!/usr/bin/env node
/**
 * Backfill public scene stills from goonpass for a catalog scene that only has
 * one official poster.
 *
 * goonpass exposes 10 public scene screenshots per video at
 *   https://edge.goonpass.com/contents/videos_screenshots/<group>/<id>/640x360/1..10.jpg
 * It never downloads the full video, never logs in, and never bypasses a paywall.
 *
 * Usage:
 *   node scripts/backfill-goonpass-previews.mjs --scene-id evilangel:055337a6ef1abf78
 *   node scripts/backfill-goonpass-previews.mjs --scene-id evilangel:055337a6ef1abf78 --goonpass-id 60963
 *   node scripts/backfill-goonpass-previews.mjs --scene-id ... --goonpass-url https://goonpass.com/zh/video/60963/...
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { downloadPreviews } from './lib/catalog-previews.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';
const MAX_STILLS = 10;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
function scoreLink(href, slug, scene) {
  const title = normalize(scene.title);
  const tokens = title.split('-').filter(token => token.length >= 3);
  let score = 0;
  if (slug.includes(title)) score += 10;
  else score += tokens.filter(token => slug.includes(token)).length;
  const date = String(scene.date || '');
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (dateMatch) {
    const alt = `${dateMatch[2]}-${dateMatch[3]}-${dateMatch[1]}`;
    if (slug.includes(alt)) score += 3;
  }
  if (/mike-adriano/i.test(slug)) score += 1;
  return score;
}

const sceneId = arg('scene-id');
if (!sceneId) throw new Error('--scene-id is required');
const explicitGoonpassId = arg('goonpass-id');
const explicitUrl = arg('goonpass-url');
const limit = Math.min(MAX_STILLS, Math.max(1, Number(arg('limit', String(MAX_STILLS))) || MAX_STILLS));
const dryRun = process.argv.includes('--dry-run');

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const scene = db.prepare('SELECT id, studio_id, title, date, models_json FROM scenes WHERE id = ?').get(sceneId);
if (!scene) throw new Error(`scene not found: ${sceneId}`);
const before = db.prepare(`SELECT COUNT(*) AS n FROM previews
  WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL AND width >= 240`).get(sceneId).n;

let goonpassUrl = explicitUrl;
if (!goonpassUrl && explicitGoonpassId) {
  goonpassUrl = `https://goonpass.com/zh/video/${explicitGoonpassId}/`;
}
if (!goonpassUrl) {
  const performers = (() => { try { return JSON.parse(scene.models_json || '[]'); } catch { return []; } })();
  const query = [scene.title, ...performers].filter(Boolean).join(' ');
  const searchUrl = `https://goonpass.com/zh/search/?q=${encodeURIComponent(query)}`;
  const response = await fetch(searchUrl, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`goonpass search HTTP ${response.status}`);
  const html = await response.text();
  const links = new Map();
  for (const match of html.matchAll(/https:\/\/goonpass\.com\/zh\/video\/(\d+)\/([^"'\s<>]+)/g)) {
    const id = match[1];
    const slug = match[2].replace(/\/$/, '');
    if (!links.has(id)) links.set(id, { id, slug, href: `https://goonpass.com/zh/video/${id}/${slug}/` });
  }
  let best = null;
  for (const link of links.values()) {
    const score = scoreLink(link.href, link.slug, scene);
    if (!best || score > best.score) best = { ...link, score };
  }
  if (!best || best.score < 2) {
    throw new Error(`goonpass match not found for ${sceneId}; pass --goonpass-id or --goonpass-url`);
  }
  goonpassUrl = best.href;
}
const idMatch = /\/video\/(\d+)\//.exec(goonpassUrl);
if (!idMatch) throw new Error(`invalid goonpass URL: ${goonpassUrl}`);
const goonpassId = idMatch[1];
const group = String(Math.floor(Number(goonpassId) / 1000) * 1000).padStart(5, '0');
const base = `https://edge.goonpass.com/contents/videos_screenshots/${group}/${goonpassId}/640x360`;
const urls = Array.from({ length: limit }, (_, index) => `${base}/${index + 1}.jpg`);

console.log(JSON.stringify({
  scene_id: sceneId, title: scene.title, goonpass_url: goonpassUrl,
  goonpass_id: goonpassId, before, urls, dry_run: dryRun,
}, null, 2));
if (dryRun) { db.close(); process.exit(0); }

const targets = urls.map(url => ({ scene_id: scene.id, studio_id: scene.studio_id, url }));
const summary = await downloadPreviews(db, {
  root: ROOT, targets, concurrency: 3, timeoutMs: 25000, maxAttempts: 2,
});
const after = db.prepare(`SELECT COUNT(*) AS n FROM previews
  WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL AND width >= 240`).get(sceneId).n;
console.log(JSON.stringify({ scene_id: sceneId, before, after, added: after - before, summary }, null, 2));
db.close();
