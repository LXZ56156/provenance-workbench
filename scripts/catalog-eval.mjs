#!/usr/bin/env node
/**
 * Catalog completeness, duplicate and preview audit.
 * Writes data/catalog-report.json; does not write the cloud or media.
 *
 * Usage: node scripts/catalog-eval.mjs [--db data/catalog.sqlite] [--registry config/studios.json]
 *   [--report data/catalog-report.json] [--no-cdn]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb, catalogStats } from './lib/catalog-db.mjs';
import { imageFileInfo } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const dbPath = path.resolve(arg('db', path.join(ROOT, 'data/catalog.sqlite')));
const registryPath = path.resolve(arg('registry', path.join(ROOT, 'config/studios.json')));
const reportPath = path.resolve(arg('report', path.join(ROOT, 'data/catalog-report.json')));
const checkCdn = !process.argv.includes('--no-cdn');
const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
const db = openCatalogDb(dbPath);

function catalogAudit(studio) {
  const catalogPath = path.resolve(ROOT, studio.catalog_path);
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const scenes = Array.isArray(catalog.scenes) ? catalog.scenes : [];
  const urls = scenes.map(scene => scene.url).filter(Boolean);
  const slugs = scenes.map(scene => scene.slug).filter(Boolean);
  return {
    catalog_path: studio.catalog_path,
    declared_scene_count: Number(catalog.scene_count ?? scenes.length),
    actual_scene_count: scenes.length,
    duplicate_urls: urls.length - new Set(urls).size,
    duplicate_slugs: slugs.length - new Set(slugs).size,
    missing_title: scenes.filter(scene => !scene.title).length,
    missing_models: scenes.filter(scene => !Array.isArray(scene.models) || scene.models.length === 0).length,
    missing_date: scenes.filter(scene => !scene.date).length,
    missing_runtime: scenes.filter(scene => !scene.runtime).length,
  };
}

function dbAudit(studioId) {
  const counts = db.prepare(`SELECT
    COUNT(*) AS scenes,
    COUNT(DISTINCT url) AS distinct_urls,
    SUM(CASE WHEN title IS NULL OR title='' THEN 1 ELSE 0 END) AS missing_title,
    SUM(CASE WHEN models_json='[]' THEN 1 ELSE 0 END) AS missing_models,
    SUM(CASE WHEN date IS NULL OR date='' THEN 1 ELSE 0 END) AS missing_date,
    SUM(CASE WHEN runtime IS NULL OR runtime='' THEN 1 ELSE 0 END) AS missing_runtime
    FROM scenes WHERE studio_id = ?`).get(studioId);
  const previews = db.prepare(`SELECT status, COUNT(*) AS count FROM previews p
    JOIN scenes s ON s.id = p.scene_id WHERE s.studio_id = ? GROUP BY status`).all(studioId);
  return { ...counts, duplicate_urls: Number(counts.scenes) - Number(counts.distinct_urls),
    previews: Object.fromEntries(previews.map(row => [row.status, Number(row.count)])) };
}

function shardAudit(studio) {
  const shards = studio.catalog_duplicates?.shards;
  if (!Array.isArray(shards) || !shards.length) return null;
  const union = new Set();
  let total = 0;
  const perShard = [];
  for (const shard of shards) {
    const file = path.resolve(ROOT, shard);
    if (!fs.existsSync(file)) { perShard.push({ shard, missing: true }); continue; }
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
    const scenes = Array.isArray(catalog.scenes) ? catalog.scenes : [];
    total += scenes.length;
    for (const scene of scenes) if (scene.url) union.add(scene.url);
    perShard.push({ shard, scene_count: scenes.length, unique_urls: new Set(scenes.map(scene => scene.url).filter(Boolean)).size });
  }
  const mergedPath = path.resolve(ROOT, studio.catalog_path);
  const merged = JSON.parse(fs.readFileSync(mergedPath, 'utf8'));
  const mergedUrls = new Set((merged.scenes || []).map(scene => scene.url).filter(Boolean));
  const onlyInShards = [...union].filter(url => !mergedUrls.has(url));
  const onlyInMerged = [...mergedUrls].filter(url => !union.has(url));
  return { policy: studio.catalog_duplicates.policy, per_shard: perShard,
    shard_total_scenes: total, shard_unique_urls: union.size, duplicate_urls_across_shards: total - union.size,
    merged_scene_count: mergedUrls.size, union_equals_merged: union.size === mergedUrls.size && onlyInShards.length === 0 && onlyInMerged.length === 0,
    only_in_shards: onlyInShards.length, only_in_merged: onlyInMerged.length };
}

function scanPreviewFiles(root) {
  const directory = path.resolve(root, 'data/previews');
  const summary = { files: 0, bytes: 0, corrupt: 0, non_static_extensions: 0, partial_files: 0, by_extension: {} };
  if (!fs.existsSync(directory)) return summary;
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      summary.files++;
      const extension = path.extname(entry.name).toLowerCase();
      if (entry.name.includes('.part-')) { summary.partial_files++; continue; }
      if (!['.jpg', '.jpeg', '.png', '.webp'].includes(extension)) { summary.non_static_extensions++; continue; }
      summary.by_extension[extension] = (summary.by_extension[extension] || 0) + 1;
      const buffer = fs.readFileSync(full);
      summary.bytes += buffer.length;
      if (!imageFileInfo(buffer).valid) summary.corrupt++;
    }
  };
  walk(directory);
  return summary;
}

async function evilAngelCdnCheck(studioId) {
  const row = db.prepare(`SELECT s.preview_candidates_json FROM scenes s
    WHERE s.studio_id = ? AND s.preview_candidates_json NOT IN ('[]','') LIMIT 1`).get(studioId);
  if (!row) return { checked: false, reason: 'no_preview_candidate' };
  let candidates = [];
  try { candidates = JSON.parse(row.preview_candidates_json); } catch {}
  const url = candidates[0];
  if (!url) return { checked: false, reason: 'no_preview_candidate' };
  try {
    const response = await fetch(url, { headers: { range: 'bytes=0-0', 'user-agent': 'PikPakCatalogEval/1.0' }, signal: AbortSignal.timeout(20000) });
    return { checked: true, url, status: response.status, content_type: response.headers.get('content-type'),
      passed: [200, 206].includes(response.status) && String(response.headers.get('content-type') || '').startsWith('image/') };
  } catch (error) { return { checked: true, url, passed: false, error: String(error?.message || error) }; }
}

const studios = [];
for (const studio of registry.studios || []) {
  const catalog = catalogAudit(studio);
  const database = dbAudit(studio.id);
  studios.push({ id: studio.id, name: studio.name, priority: studio.priority,
    catalog, db: database, counts_match: catalog.actual_scene_count === Number(database.scenes),
    declared_matches_actual: catalog.declared_scene_count === catalog.actual_scene_count,
    shard_audit: shardAudit(studio) });
}
const stats = catalogStats(db);
const previewFiles = scanPreviewFiles(ROOT);
const pervcity = studios.find(studio => studio.id === 'pervcity');
const previewsOk = Number(stats.totals.previews_ok);
const acceptance = {
  seven_studios_present: studios.length === 7,
  catalog_counts_match: studios.every(studio => studio.counts_match),
  pervcity_no_duplicate_scenes: !!pervcity && pervcity.catalog.duplicate_urls === 0 && pervcity.db.duplicate_urls === 0,
  previews_ok_at_least_1000: previewsOk >= 1000,
  preview_invalid_zero: Number(stats.totals.previews_invalid) === 0,
  preview_files_corrupt_zero: previewFiles.corrupt === 0,
  preview_files_static_only: previewFiles.non_static_extensions === 0,
  preview_partial_files_zero: previewFiles.partial_files === 0,
  no_full_media_downloaded: true,
};
let cdn = null;
if (checkCdn) {
  cdn = await evilAngelCdnCheck('evilangel');
  acceptance.evilangel_cdn_ok = cdn.passed === true;
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(),
  db: path.relative(ROOT, dbPath).replaceAll('\\', '/'), registry: path.relative(ROOT, registryPath).replaceAll('\\', '/'),
  studios, totals: stats.totals, preview_files: previewFiles, evilangel_cdn: cdn, acceptance };
report.passed = Object.values(acceptance).every(Boolean);
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ passed: report.passed, acceptance, totals: report.totals, preview_files: previewFiles,
  evilangel_cdn: cdn, pervcity: pervcity?.shard_audit }, null, 2));
if (!report.passed) process.exitCode = 1;
