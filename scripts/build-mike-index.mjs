#!/usr/bin/env node
/**
 * Build a local Mike Adriano scene index from the catalog.
 *
 * confirmed: Mike appears in the official cast/model field (Evil Angel actor,
 * PervCity model). site_prior: Mike-owned sites where the catalog lists only
 * female models; these are not proof that Mike is on camera.
 *
 * Read-only with respect to tasks and cloud. Writes only data/mike/index.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const outFile = path.resolve(arg('out', path.join(ROOT, 'data/mike/index.json')));
const MIKE_SITES = ['trueanal', 'allanal', 'analonly', 'nympho', 'swallowed'];
const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));

const rows = db.prepare(`
  SELECT s.id, s.studio_id, s.url, s.title, s.date, s.runtime, s.runtime_seconds,
         s.models_json, s.all_actors_json, s.preview_candidates_json, s.clip_id, s.movie_title, s.series,
         GROUP_CONCAT(DISTINCT sp.role) AS mike_roles
  FROM scenes s
  JOIN scene_performers sp ON sp.scene_id = s.id
  JOIN performers p ON p.id = sp.performer_id
  WHERE lower(p.name) = 'mike adriano'
  GROUP BY s.id
`).all();

function parseJson(value) {
  try { return JSON.parse(value || '[]'); } catch { return []; }
}
function parseRuntime(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  return match[3] ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}
function sceneRecord(row, castKind) {
  return {
    scene_id: row.id,
    studio: row.studio_id,
    url: row.url,
    title: row.title,
    date: row.date,
    runtime: row.runtime,
    runtime_seconds: row.runtime_seconds || parseRuntime(row.runtime),
    models: parseJson(row.models_json),
    all_actors: parseJson(row.all_actors_json),
    preview_candidates: parseJson(row.preview_candidates_json),
    clip_id: row.clip_id || null,
    movie_title: row.movie_title || null,
    series: row.series || null,
    cast_kind: castKind,
    on_camera: castKind === 'actor_field' || castKind === 'model_field',
    cast_evidence: castKind === 'actor_field' ? 'official all_actors field'
      : castKind === 'model_field' ? 'official models field' : 'Mike-owned site only; cast not confirmed',
  };
}

const confirmed = [];
for (const row of rows) {
  const roles = String(row.mike_roles || '').split(',');
  const castKind = roles.includes('actor') ? 'actor_field'
    : roles.includes('model') ? 'model_field' : 'unknown';
  confirmed.push(sceneRecord(row, castKind));
}

const priorRows = db.prepare(`
  SELECT s.id, s.studio_id, s.url, s.title, s.date, s.runtime, s.runtime_seconds,
         s.models_json, s.all_actors_json, s.preview_candidates_json, s.clip_id, s.movie_title, s.series
  FROM scenes s
  WHERE s.studio_id IN (${MIKE_SITES.map(() => '?').join(',')})
    AND s.id NOT IN (
      SELECT sp.scene_id FROM scene_performers sp JOIN performers p ON p.id = sp.performer_id
      WHERE lower(p.name) = 'mike adriano'
    )
`).all(...MIKE_SITES);
const sitePrior = priorRows.map(row => sceneRecord(row, 'site_prior'));

const byStudio = {};
for (const scene of [...confirmed, ...sitePrior]) {
  if (!byStudio[scene.studio]) byStudio[scene.studio] = { confirmed: 0, site_prior: 0, preview_urls: 0 };
  byStudio[scene.studio][scene.cast_kind === 'site_prior' ? 'site_prior' : 'confirmed']++;
  byStudio[scene.studio].preview_urls += scene.preview_candidates.length;
}
const report = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  scope: 'Mike Adriano local index; confirmed on-camera vs site prior',
  confirmed_count: confirmed.length,
  site_prior_count: sitePrior.length,
  by_studio: byStudio,
  notes: [
    'confirmed means Mike appears in the official actor/model field, not merely a text mention.',
    'site_prior means a Mike-owned site; it is not proof that Mike is on camera.',
    'Preview URLs are public static images; no full media is referenced.',
  ],
  confirmed,
  site_prior: sitePrior,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
db.close();
console.log(JSON.stringify({ output: outFile, confirmed: confirmed.length, site_prior: sitePrior.length,
  by_studio: byStudio, cloud_writes: 0 }, null, 2));
