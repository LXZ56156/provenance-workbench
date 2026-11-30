#!/usr/bin/env node
/**
 * Initialize or migrate data/drive-state.sqlite from:
 *   1. reports/drive-index-live.csv (fallback: reports/drive-index.csv)
 *   2. data/catalog-explorer/cloud-links.sqlite (scene_cloud, cloud_tasks, meta)
 *   3. data/catalog.sqlite (for filename parsing dictionaries)
 *
 * Non-destructive: existing dedup_groups, watch_subscriptions and cloud_ops_log
 * are preserved on re-migration. Zero cloud writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseCsv } from './build-cloud-links.mjs';
import { createNameParser } from './lib/name-parse.mjs';
import {
  DEFAULT_DRIVE_STATE_PATH,
  DEFAULT_LEGACY_CLOUD_LINKS_PATH,
  DRIVE_STATE_SCHEMA_VERSION,
  appendOpsLog,
  openDriveState,
  runInTx,
  setMeta,
} from './lib/drive-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDEO_EXT = /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i;

function parentNameOf(filePath) {
  const parts = String(filePath || '').split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

function loadNameParser(catalogPath) {
  const performers = [];
  const studios = [];
  if (catalogPath && fs.existsSync(catalogPath)) {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      const byId = new Map();
      for (const row of db.prepare('SELECT id, name FROM performers').all()) {
        const entry = { name: row.name, aliases: [] };
        byId.set(row.id, entry);
        performers.push(entry);
      }
      for (const row of db.prepare('SELECT performer_id, alias FROM performer_aliases').all()) {
        byId.get(row.performer_id)?.aliases.push(row.alias);
      }
      for (const row of db.prepare('SELECT id, name FROM studios').all()) {
        studios.push({ name: row.name, aliases: [row.id] });
      }
    } catch {
      // ignore optional catalog dictionaries
    } finally {
      db.close();
    }
  }
  return createNameParser({ performers, studios });
}

function readCsvRecords(csvPath) {
  const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const header = (parsed.shift() || []).map(value => String(value).replace(/^\uFEFF/, '').trim());
  const records = [];
  for (const values of parsed) {
    if (!values.length || (values.length === 1 && !values[0])) continue;
    const rec = {};
    for (let i = 0; i < header.length; i += 1) rec[header[i]] = values[i] ?? '';
    if (!rec.id) continue;
    records.push(rec);
  }
  return records;
}

export function migrateDriveState({
  csvPath = null,
  legacyDbPath = DEFAULT_LEGACY_CLOUD_LINKS_PATH,
  catalogPath = path.join(ROOT, 'data/catalog.sqlite'),
  outPath = DEFAULT_DRIVE_STATE_PATH,
  now = new Date(),
} = {}) {
  const started = Date.now();
  const liveCsv = path.join(ROOT, 'reports/drive-index-live.csv');
  const fallbackCsv = path.join(ROOT, 'reports/drive-index.csv');
  const resolvedCsv = csvPath
    ? path.resolve(csvPath)
    : (fs.existsSync(liveCsv) ? liveCsv : fallbackCsv);

  if (!fs.existsSync(resolvedCsv)) {
    throw new Error(`drive index CSV not found: ${resolvedCsv}`);
  }
  const csvStat = fs.statSync(resolvedCsv);
  const snapshotAt = csvStat.mtime.toISOString();
  const nowIso = now.toISOString();
  const parser = loadNameParser(catalogPath);
  const csvRows = readCsvRecords(resolvedCsv);

  const db = openDriveState(outPath);
  let migratedFiles = 0;
  let migratedScenes = 0;
  let migratedTasks = 0;
  const legacyMeta = {};

  try {
    const stmtUpsertFile = db.prepare(`
      INSERT INTO cloud_files (
        file_id, parent_id, name, path, kind, size, sha1, duration, width, height,
        parsed_json, trashed, updated_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET
        parent_id = COALESCE(excluded.parent_id, cloud_files.parent_id),
        name = excluded.name,
        path = excluded.path,
        kind = excluded.kind,
        size = excluded.size,
        sha1 = COALESCE(NULLIF(excluded.sha1, ''), cloud_files.sha1),
        duration = excluded.duration,
        width = excluded.width,
        height = excluded.height,
        parsed_json = excluded.parsed_json,
        trashed = excluded.trashed,
        updated_at = excluded.updated_at
    `);

    const stmtUpsertScene = db.prepare(`
      INSERT OR REPLACE INTO scene_cloud
        (scene_id, file_id, tier, score, evidence_json, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const stmtUpsertTask = db.prepare(`
      INSERT INTO cloud_tasks
        (scene_id, task_id, status, magnet, info_hash, file_id, file_name, expected_name, collection_json, auto_archive, error_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scene_id) DO UPDATE SET
        task_id = excluded.task_id,
        status = excluded.status,
        magnet = excluded.magnet,
        info_hash = excluded.info_hash,
        file_id = excluded.file_id,
        file_name = excluded.file_name,
        expected_name = excluded.expected_name,
        collection_json = excluded.collection_json,
        error_code = excluded.error_code,
        updated_at = excluded.updated_at
    `);

    let legacyRows = { files: [], scenes: [], tasks: [] };
    if (legacyDbPath && fs.existsSync(legacyDbPath)) {
      const legacyDb = new DatabaseSync(legacyDbPath, { readOnly: true });
      try {
        for (const row of legacyDb.prepare('SELECT key, value FROM meta').all()) {
          legacyMeta[row.key] = row.value;
        }
        legacyRows.files = legacyDb.prepare('SELECT * FROM cloud_files').all();
        legacyRows.scenes = legacyDb.prepare('SELECT * FROM scene_cloud').all();
        legacyRows.tasks = legacyDb.prepare('SELECT * FROM cloud_tasks').all();
      } finally {
        legacyDb.close();
      }
    }

    runInTx(db, () => {
      const seenIds = new Set();
      for (const rec of csvRows) {
        seenIds.add(rec.id);
        const kind = rec.entry_type === 'folder' ? 'folder' : 'file';
        const trashed = String(rec.trashed).toLowerCase() === 'true' ? 1 : 0;
        const name = rec.name || path.posix.basename(rec.path || '') || rec.id;
        const fullPath = rec.path || name;
        const parsed = kind === 'file' && VIDEO_EXT.test(name)
          ? parser.parseName(name, { parentName: parentNameOf(fullPath) })
          : null;
        stmtUpsertFile.run(
          rec.id,
          rec.parent_id || null,
          name,
          fullPath,
          kind,
          Math.round(Number(rec.size_bytes) || 0),
          rec.hash ? String(rec.hash).toUpperCase() : null,
          Math.round(Number(rec.duration_seconds) || 0),
          Math.round(Number(rec.width) || 0),
          Math.round(Number(rec.height) || 0),
          parsed ? JSON.stringify(parsed) : null,
          trashed,
          snapshotAt,
          null,
        );
        migratedFiles += 1;
      }

      for (const f of legacyRows.files) {
        if (seenIds.has(f.file_id)) continue;
        stmtUpsertFile.run(
          f.file_id,
          f.parent_id ?? null,
          f.name,
          f.path,
          'file',
          Math.round(Number(f.size) || 0),
          null,
          Math.round(Number(f.duration) || 0),
          Math.round(Number(f.width) || 0),
          Math.round(Number(f.height) || 0),
          f.parsed_json || null,
          0,
          f.snapshot_at || snapshotAt,
          null,
        );
        migratedFiles += 1;
      }

      for (const sc of legacyRows.scenes) {
        stmtUpsertScene.run(
          sc.scene_id,
          sc.file_id,
          sc.tier,
          Number(sc.score) || 0,
          sc.evidence_json || '{}',
          sc.source || 'index',
          sc.updated_at || nowIso,
        );
        migratedScenes += 1;
      }

      for (const t of legacyRows.tasks) {
        stmtUpsertTask.run(
          t.scene_id,
          t.task_id ?? null,
          t.status,
          t.magnet ?? null,
          t.info_hash ?? null,
          t.file_id ?? null,
          t.file_name ?? null,
          t.expected_name ?? null,
          t.collection_json ?? null,
          1,
          t.error_code ?? null,
          t.created_at,
          t.updated_at,
        );
        migratedTasks += 1;
      }

      setMeta(db, 'schema_version', DRIVE_STATE_SCHEMA_VERSION);
      setMeta(db, 'snapshot_at', legacyMeta.snapshot_at || snapshotAt);
      setMeta(db, 'last_full_scan_at', snapshotAt);
      setMeta(db, 'migrated_at', nowIso);
      setMeta(db, 'csv_source', path.relative(ROOT, resolvedCsv).replace(/\\/g, '/'));
      if (legacyMeta.download_folder_id) {
        setMeta(db, 'download_folder_id', legacyMeta.download_folder_id);
      }
      setMeta(db, 'scenes_matched', String(migratedScenes));

      appendOpsLog(db, {
        source: 'migrate',
        action: 'migrate_drive_state',
        after: {
          csv_source: path.relative(ROOT, resolvedCsv).replace(/\\/g, '/'),
          migrated_files: migratedFiles,
          migrated_scenes: migratedScenes,
          migrated_tasks: migratedTasks,
        },
        readbackOk: true,
        now: nowIso,
      });
    });
  } finally {
    db.close();
  }

  return {
    ok: true,
    out: outPath,
    csv_source: resolvedCsv,
    snapshot_at: legacyMeta.snapshot_at || snapshotAt,
    migrated_files: migratedFiles,
    migrated_scenes: migratedScenes,
    migrated_tasks: migratedTasks,
    elapsed_ms: Date.now() - started,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const opt = name => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
  };
  try {
    const result = migrateDriveState({
      csvPath: opt('--csv'),
      legacyDbPath: opt('--legacy') || DEFAULT_LEGACY_CLOUD_LINKS_PATH,
      catalogPath: opt('--catalog') || path.join(ROOT, 'data/catalog.sqlite'),
      outPath: opt('--out') || DEFAULT_DRIVE_STATE_PATH,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  }
}
