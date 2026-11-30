#!/usr/bin/env node
/** Build the catalog source registry used by the explorer quality dashboard. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE_MODE = process.argv.includes('--stage') || process.env.EXPLORER_STAGE === '1';
const BASE_EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const EXPLORER = (STAGE_MODE || fs.existsSync(`${BASE_EXPLORER}.next`)) && fs.existsSync(`${BASE_EXPLORER}.next`)
  ? `${BASE_EXPLORER}.next`
  : BASE_EXPLORER;
const AUDIT_DIR = path.join(ROOT, 'data/catalog-explorer/source-audit');
const OUT = path.join(ROOT, 'data/catalog-explorer/sources.json');

function readAudit(name) {
  const file = path.join(AUDIT_DIR, `${name}.json`);
  if (!fs.existsSync(file)) return null;
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    audited_at_utc: payload.generated_at_utc,
    scenes: payload.scenes,
    mike_scenes: payload.mike_scenes,
    with_description: payload.with_description,
    with_4plus_images: payload.with_4plus_images,
    catalog_title_match: payload.catalog_title_match,
    catalog_slug_match: payload.catalog_slug_match,
    errors: payload.errors,
    ref: path.relative(ROOT, file).replaceAll('\\', '/'),
  };
}

if (!fs.existsSync(EXPLORER)) throw new Error(`explorer index missing: ${EXPLORER}; run scripts/build-explorer-index.mjs first`);
const db = new DatabaseSync(EXPLORER, { readOnly: true });
const rows = db.prepare(`
  SELECT studio_id, COUNT(*) AS scenes, SUM(is_mike) AS mike_scenes,
    SUM(CASE WHEN is_mike = 1 AND has_description = 0 THEN 1 ELSE 0 END) AS mike_missing_description,
    SUM(CASE WHEN is_mike = 1 AND (preview_count + COALESCE(json_array_length(remote_previews_json), 0)) < 4 THEN 1 ELSE 0 END) AS mike_fewer_than_4_previews,
    SUM(CASE WHEN is_mike = 1 AND (preview_count + COALESCE(json_array_length(remote_previews_json), 0)) = 0 THEN 1 ELSE 0 END) AS mike_no_preview
  FROM scenes GROUP BY studio_id ORDER BY mike_scenes DESC, scenes DESC
`).all();
db.close();

const registry = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  baseline_mike_scenes: rows.reduce((sum, row) => sum + Number(row.mike_scenes || 0), 0),
  sources: rows.map(row => ({
    id: row.studio_id,
    kind: ['allanal', 'analonly', 'nympho', 'swallowed', 'trueanal', 'pervcity', 'julesjordan', 'dirtyauditions'].includes(row.studio_id)
      ? 'dedicated_site'
      : row.studio_id === 'bangbros' ? 'mike_only_catalog' : row.studio_id === 'evilangel' ? 'mike_series_whitelist' : 'catalog',
    status: 'active',
    scenes: Number(row.scenes || 0),
    mike_scenes: Number(row.mike_scenes || 0),
    mike_missing_description: Number(row.mike_missing_description || 0),
    mike_fewer_than_4_previews: Number(row.mike_fewer_than_4_previews || 0),
    mike_no_preview: Number(row.mike_no_preview || 0),
  })),
  external: [
    {
      id: 'cum4k',
      name: 'Cum4K',
      kind: 'external_site',
      status: 'excluded',
      reason: 'Public catalog audited: 273 scenes, 0 with Mike Adriano in the official actor field. Site cast includes other male talent; not a Mike-only source.',
      audit: readAudit('cum4k'),
    },
    {
      id: 'realmikeadriano',
      name: 'RealMikeAdriano',
      kind: 'personal_platform',
      status: 'unavailable',
      reason: 'Public catalog URL is not reachable; only an OnlyFans profile is documented. Personal/paywalled platforms are outside the public catalog scope.',
      audit: null,
    },
  ],
};
fs.writeFileSync(OUT, `${JSON.stringify(registry, null, 2)}\n`);
console.log(JSON.stringify({ out: path.relative(ROOT, OUT).replaceAll('\\', '/'), baseline_mike_scenes: registry.baseline_mike_scenes,
  sources: registry.sources.length, external: registry.external.map(item => ({ id: item.id, status: item.status,
    audited_scenes: item.audit?.scenes ?? null, mike_scenes: item.audit?.mike_scenes ?? null })) }, null, 2));
