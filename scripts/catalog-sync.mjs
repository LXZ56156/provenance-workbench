#!/usr/bin/env node
/**
 * Import the registered public catalog JSON files into data/catalog.sqlite.
 * Idempotent: re-running updates the same scene rows and keeps preview state.
 *
 * Usage:
 *   node scripts/catalog-sync.mjs [--db data/catalog.sqlite] [--studios config/studios.json]
 *     [--site trueanal,allanal] [--report data/catalog-sync-report.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb, importCatalog, catalogStats, sha256 } from './lib/catalog-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function has(name) { return process.argv.includes(`--${name}`); }

const dbPath = path.resolve(arg('db', path.join(ROOT, 'data/catalog.sqlite')));
const studiosPath = path.resolve(arg('studios', path.join(ROOT, 'config/studios.json')));
const reportPath = path.resolve(arg('report', path.join(ROOT, 'data/catalog-sync-report.json')));
const siteFilter = new Set(String(arg('site', '')).split(',').map(value => value.trim()).filter(Boolean));
const registry = JSON.parse(fs.readFileSync(studiosPath, 'utf8'));
if (!Array.isArray(registry.studios)) throw new Error('studios.json requires a studios array');
const selected = registry.studios.filter(studio => studio.enabled !== false && (!siteFilter.size || siteFilter.has(studio.id)));
if (!selected.length) throw new Error('No enabled studios selected');

const db = openCatalogDb(dbPath);
const startedAt = new Date().toISOString();
const results = [];
for (const studio of selected) {
  const catalogPath = path.resolve(ROOT, studio.catalog_path);
  try {
    const text = fs.readFileSync(catalogPath, 'utf8');
    const catalog = JSON.parse(text);
    const scenes = Array.isArray(catalog.scenes) ? catalog.scenes : [];
    const catalogDeclared = Number(catalog.scene_count ?? scenes.length);
    const summary = importCatalog(db, studio, catalog, { sourcePath: path.relative(ROOT, catalogPath).replaceAll('\\', '/'), sourceHash: sha256(text) });
    results.push({ ...summary, name: studio.name, catalog_path: studio.catalog_path,
      catalog_declared_scene_count: catalogDeclared, catalog_actual_scene_count: scenes.length,
      catalog_count_declared_matches_actual: catalogDeclared === scenes.length });
  } catch (error) {
    results.push({ studio_id: studio.id, name: studio.name, status: 'error', error: String(error?.message || error) });
  }
}
const stats = catalogStats(db);
const report = { schema_version: 1, started_at_utc: startedAt, finished_at_utc: new Date().toISOString(),
  db: path.relative(ROOT, dbPath).replaceAll('\\', '/'), registry: path.relative(ROOT, studiosPath).replaceAll('\\', '/'),
  results, totals: stats.totals, studios: stats.studios };
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ db: report.db, results, totals: report.totals }, null, 2));
if (results.some(result => result.status === 'error')) process.exitCode = 1;
