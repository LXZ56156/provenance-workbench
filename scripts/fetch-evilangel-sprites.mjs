#!/usr/bin/env node
/**
 * Fetch public Evil Angel scene sprite sheets for confirmed Mike scenes.
 *
 * The sprite is a public static image showing 625 scene thumbnails; it is not
 * full media. The Algolia search key is read from the public page at runtime.
 * Local-only: writes data/mike/evilangel-sprites and a manifest.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { imageFileInfo, isStaticPreviewUrl } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const indexFile = path.join(ROOT, 'data/mike/index.json');
const outDir = path.resolve(arg('out-dir', path.join(ROOT, 'data/mike/evilangel-sprites')));
const reportFile = path.resolve(arg('report', path.join(ROOT, 'data/mike/evilangel-sprites.json')));
const limit = Number(arg('limit', '0'));
const delayMs = Math.max(100, Number(arg('delay-ms', '300')) || 300);
const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
let scenes = index.confirmed.filter(scene => scene.studio === 'evilangel');
if (limit > 0) scenes = scenes.slice(0, limit);
fs.mkdirSync(outDir, { recursive: true });

const seedUrl = scenes[0]?.url;
if (!seedUrl) throw new Error('no Evil Angel scenes');
const seedResponse = await fetch(seedUrl, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
if (!seedResponse.ok) throw new Error(`seed page HTTP ${seedResponse.status}`);
const seedHtml = await seedResponse.text();
const appId = /"applicationID"\s*:\s*"([^"]+)"/.exec(seedHtml)?.[1];
const apiKey = /"apiKey"\s*:\s*"([^"]+)"/.exec(seedHtml)?.[1];
if (!appId || !apiKey) throw new Error('public Algolia key not found');

async function queryClip(clipId) {
  const response = await fetch(`https://${appId}-dsn.algolia.net/1/indexes/all_scenes/query`, {
    method: 'POST',
    headers: { 'X-Algolia-Application-Id': appId, 'X-Algolia-API-Key': apiKey,
      'content-type': 'application/json', referer: 'https://www.evilangel.com/' },
    body: JSON.stringify({ query: '', filters: `clip_id:${clipId}`, hitsPerPage: 1 }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Algolia HTTP ${response.status}`);
  return (await response.json()).hits?.[0] || null;
}

const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), selected: scenes.length,
  fetched: 0, failed: 0, skipped: 0, results: [], cloud_writes: 0, full_media_saved: false };
for (const scene of scenes) {
  const clipId = /(\d+)\/?$/.exec(scene.url)?.[1];
  if (!clipId) { report.skipped++; report.results.push({ scene_id: scene.scene_id, status: 'skipped', reason: 'clip_id_missing' }); continue; }
  try {
    const hit = await queryClip(clipId);
    const spriteUrl = hit?.scrubbers?.full?.url || null;
    if (!spriteUrl || !isStaticPreviewUrl(spriteUrl)) {
      report.skipped++;
      report.results.push({ scene_id: scene.scene_id, clip_id: clipId, status: 'skipped', reason: 'sprite_url_missing' });
      continue;
    }
    const response = await fetch(spriteUrl, { headers: { 'user-agent': 'Mozilla/5.0',
      referer: 'https://www.evilangel.com/' }, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`sprite HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    const info = imageFileInfo(buffer);
    if (!info.valid) throw new Error(`invalid sprite: ${info.reason}`);
    // Windows treats "evilangel:<id>.jpg" as an NTFS alternate data stream.
    // Keep the on-disk name a normal file so glob/copy/backup can see it.
    const safeSceneId = String(scene.scene_id).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const file = path.join(outDir, `${safeSceneId}.jpg`);
    fs.writeFileSync(file, buffer);
    report.fetched++;
    report.results.push({
      scene_id: scene.scene_id, clip_id: clipId, status: 'fetched', sprite_url: spriteUrl,
      sprite_path: path.relative(ROOT, file).replaceAll('\\', '/'), bytes: buffer.length,
      width: info.width, height: info.height, actors: hit.actors || [], length_seconds: hit.length ?? null,
      release_date: hit.release_date || null, title: hit.title || scene.title,
    });
  } catch (error) {
    report.failed++;
    report.results.push({ scene_id: scene.scene_id, clip_id: clipId, status: 'failed',
      error: String(error?.message || error).slice(0, 300) });
  }
  if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
}
fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ report: reportFile, selected: report.selected, fetched: report.fetched,
  skipped: report.skipped, failed: report.failed, cloud_writes: 0 }, null, 2));
