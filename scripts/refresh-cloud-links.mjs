#!/usr/bin/env node
/**
 * Refresh the catalog-explorer cloud index from live PikPak metadata.
 *
 * - Scans only Actress + 片库补全 (metadata; no media download).
 * - Merges the live rows into the legacy reports/drive-index.csv rows for
 *   paths not covered by those two roots.
 * - Rebuilds data/catalog-explorer/cloud-links.sqlite via build-cloud-links.
 *
 * This script never writes the drive and never persists signed URLs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanInventory } from './lib/pikpak-inventory.mjs';
import { listPage } from './lib/pikpak-cli.mjs';
import { parseCsv, buildCloudLinks, syncSceneCloudToDriveState } from './build-cloud-links.mjs';
import { readScan } from './cloud-organize.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CSV = path.join(ROOT, 'reports/drive-index.csv');
const LIVE_CSV = path.join(ROOT, 'reports/drive-index-live.csv');
const CLOUD_DB = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
const ROOTS = [
  { name: 'Actress', id: process.env.PIKPAK_ACTRESS_ID || 'VNvZmbxUXl6jEof1GOC5Afoqo1' },
  { name: '片库补全', id: process.env.PIKPAK_DOWNLOAD_ID || 'VP6_Jz7gsTfPIty-1gYrwEj9o2' },
];
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
const DEFAULT_RUN_DIR = path.join(ROOT, 'runs', `cloud-index-refresh-${STAMP}`);
const REUSE = (() => {
  const index = process.argv.indexOf('--reuse');
  return index >= 0 && process.argv[index + 1] ? path.resolve(ROOT, process.argv[index + 1]) : null;
})();
const REUSE_ACTRESS = (() => {
  const index = process.argv.indexOf('--reuse-actress');
  return index >= 0 && process.argv[index + 1] ? path.resolve(ROOT, process.argv[index + 1]) : null;
})();
const EXCLUDE_IDS = new Set(String((() => {
  const index = process.argv.indexOf('--exclude-ids');
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : '';
})()).split(',').map(value => value.trim()).filter(Boolean));
const RUN_DIR = REUSE || DEFAULT_RUN_DIR;

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function readLegacyRows(csvPath) {
  if (!fs.existsSync(csvPath)) return [];
  const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const header = (parsed.shift() || []).map(value => String(value).replace(/^﻿/, '').trim());
  return parsed.filter(values => values.length && !(values.length === 1 && !values[0])).map(values => {
    const record = {};
    for (let i = 0; i < header.length; i += 1) record[header[i]] = values[i] ?? '';
    return record;
  });
}

async function scanRoot(root) {
  const scanDir = path.join(RUN_DIR, root.name === 'Actress' ? 'actress' : 'downloads');
  fs.mkdirSync(scanDir, { recursive: true });
  let result;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    result = await scanInventory({
      scanDir, listPage, rootId: root.id, recursive: true, limit: 500, maxPages: 1000,
    });
    if (!result.failures.length) break;
  }
  if (result.failures.length) throw new Error(`scan failed for ${root.name}: ${JSON.stringify(result.failures.slice(0, 5))}`);
  const scan = readScan(scanDir);
  return { root, scanDir, scan };
}

function liveRows(root, scan) {
  const prefix = root.name;
  return scan.files.map(file => ({
    id: file.id,
    entry_type: 'file',
    trashed: 'false',
    name: file.name,
    path: `${prefix}/${file.path}`,
    parent_id: file.parent_id,
    size_bytes: String(file.size || 0),
    duration_seconds: String(file.duration || 0),
    width: String(file.width || 0),
    height: String(file.height || 0),
    hash: file.hash || '',
  }));
}

async function main() {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const scans = [];
  for (const root of ROOTS) {
    if (REUSE_ACTRESS && root.name === 'Actress') {
      const scanDir = path.join(REUSE_ACTRESS, 'actress');
      scans.push({ root, scanDir, scan: readScan(scanDir) });
    } else if (REUSE) {
      const scanDir = path.join(REUSE, root.name === 'Actress' ? 'actress' : 'downloads');
      scans.push({ root, scanDir, scan: readScan(scanDir) });
    } else {
      scans.push(await scanRoot(root));
    }
  }

  const covered = new Set(ROOTS.map(root => `${root.name}/`));
  const legacy = readLegacyRows(DEFAULT_CSV).filter(row => row.entry_type === 'file'
    && ![...covered].some(prefix => String(row.path || '').startsWith(prefix)));
  const live = scans.flatMap(({ root, scan }) => liveRows(root, scan));
  const byId = new Map();
  for (const row of [...legacy, ...live]) byId.set(row.id || `${row.path}`, row);
  const merged = [...byId.values()].filter(row => !EXCLUDE_IDS.has(row.id));

  const header = ['id', 'entry_type', 'trashed', 'name', 'path', 'parent_id', 'size_bytes', 'duration_seconds', 'width', 'height', 'hash'];
  const lines = [header.join(',')];
  for (const row of merged) lines.push(header.map(key => csvCell(row[key])).join(','));
  fs.writeFileSync(LIVE_CSV, `${lines.join('\n')}\n`);

  const result = buildCloudLinks({
    csvPath: LIVE_CSV, outPath: CLOUD_DB, force: true,
    snapshotSource: 'reports/drive-index-live.csv (Actress + 片库补全 live scan)',
  });
  const driveSync = syncSceneCloudToDriveState({ cloudLinksPath: CLOUD_DB });
  const summary = {
    run_dir: path.relative(ROOT, RUN_DIR).replace(/\\/g, '/'),
    live_csv: path.relative(ROOT, LIVE_CSV).replace(/\\/g, '/'),
    roots: scans.map(({ root, scan }) => ({
      name: root.name, root_id: root.id, files: scan.files.length, folders: scan.folders.length,
    })),
    merged_files: merged.length,
    legacy_files: legacy.length,
    live_files: live.length,
    reuse_actress_from: REUSE_ACTRESS ? path.relative(ROOT, REUSE_ACTRESS).replace(/\\/g, '/') : null,
    excluded_ids: [...EXCLUDE_IDS],
    build: { built: result.built, snapshot_at: result.snapshot_at, elapsed_ms: result.elapsed_ms, drive_state_sync: driveSync },
  };
  fs.writeFileSync(path.join(RUN_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(error => {
  console.error(JSON.stringify({ error: error.code || 'REFRESH_FAILED', message: error.message }));
  process.exitCode = 1;
});
