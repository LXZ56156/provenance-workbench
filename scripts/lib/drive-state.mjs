/**
 * Unified real-time drive state store (data/drive-state.sqlite).
 *
 * Replaces static CSV snapshots + separate cloud-links.sqlite with a single
 * WAL-mode SQLite database supporting Write-Through single-row updates,
 * L1-L4 dedup groups, watch subscriptions, background cloud tasks and audit logs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_DRIVE_STATE_PATH = path.join(ROOT, 'data/drive-state.sqlite');
export const DEFAULT_LEGACY_CLOUD_LINKS_PATH = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');

export const DRIVE_STATE_SCHEMA_VERSION = '1';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_files (
  file_id TEXT PRIMARY KEY,
  parent_id TEXT,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  size INTEGER DEFAULT 0,
  sha1 TEXT,
  duration INTEGER DEFAULT 0,
  width INTEGER DEFAULT 0,
  height INTEGER DEFAULT 0,
  parsed_json TEXT,
  trashed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  verified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_cloud_files_path ON cloud_files(path);
CREATE INDEX IF NOT EXISTS idx_cloud_files_parent ON cloud_files(parent_id);
CREATE INDEX IF NOT EXISTS idx_cloud_files_sha1 ON cloud_files(sha1);
CREATE INDEX IF NOT EXISTS idx_cloud_files_trashed ON cloud_files(trashed);
CREATE INDEX IF NOT EXISTS idx_cloud_files_kind ON cloud_files(kind);

CREATE TABLE IF NOT EXISTS dedup_groups (
  group_id TEXT PRIMARY KEY,
  level TEXT NOT NULL,
  key_hash TEXT,
  keep_file_id TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  reclaimable_bytes INTEGER DEFAULT 0,
  evidence_json TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dedup_groups_level ON dedup_groups(level, status);

CREATE TABLE IF NOT EXISTS scene_cloud (
  scene_id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  tier TEXT NOT NULL,
  score REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scene_cloud_file ON scene_cloud(file_id);

CREATE TABLE IF NOT EXISTS cloud_tasks (
  scene_id TEXT PRIMARY KEY,
  task_id TEXT,
  status TEXT NOT NULL,
  magnet TEXT,
  info_hash TEXT,
  file_id TEXT,
  file_name TEXT,
  expected_name TEXT,
  collection_json TEXT,
  auto_archive INTEGER NOT NULL DEFAULT 1,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_tasks_status ON cloud_tasks(status);

CREATE TABLE IF NOT EXISTS watch_subscriptions (
  sub_id TEXT PRIMARY KEY,
  scene_id TEXT NOT NULL,
  min_height INTEGER NOT NULL DEFAULT 1080,
  mode TEXT NOT NULL DEFAULT 'missing',
  status TEXT NOT NULL DEFAULT 'active',
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watch_subs_status ON watch_subscriptions(status, scene_id);

CREATE TABLE IF NOT EXISTS cloud_ops_log (
  op_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  file_id TEXT,
  before_json TEXT,
  after_json TEXT,
  readback_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_ops_log_time ON cloud_ops_log(created_at DESC);
`;

export function ensureDriveStateSchema(db) {
  db.exec(SCHEMA_SQL);
  const ensureColumn = (table, column, definition) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  ensureColumn('cloud_files', 'kind', "TEXT NOT NULL DEFAULT 'file'");
  ensureColumn('cloud_files', 'sha1', 'TEXT');
  ensureColumn('cloud_files', 'trashed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('cloud_files', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('cloud_files', 'verified_at', 'TEXT');
  ensureColumn('cloud_tasks', 'collection_json', 'TEXT');
  ensureColumn('cloud_tasks', 'auto_archive', 'INTEGER NOT NULL DEFAULT 1');
}

export function openDriveState(dbPath = DEFAULT_DRIVE_STATE_PATH, { readOnly = false } = {}) {
  if (!readOnly) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 5000;');
  if (readOnly) {
    db.exec('PRAGMA query_only = ON;');
  } else {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    ensureDriveStateSchema(db);
  }
  return db;
}

export function runInTx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback errors */ }
    throw error;
  }
}

export function getMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function getAllMeta(db) {
  const rows = db.prepare('SELECT key, value FROM meta').all();
  return Object.fromEntries(rows.map(row => [row.key, row.value]));
}

export function setMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(String(key), String(value ?? ''));
}

export function upsertCloudFile(db, file, { now = new Date().toISOString() } = {}) {
  const parsedJson = typeof file.parsed_json === 'string'
    ? file.parsed_json
    : JSON.stringify(file.parsed || null);
  const sha1 = file.sha1 || file.hash || null;
  const kind = file.kind || (file.entry_type === 'folder' ? 'folder' : 'file');
  const trashed = file.trashed === true || file.trashed === 1 || String(file.trashed).toLowerCase() === 'true' ? 1 : 0;
  const updatedAt = file.updated_at || now;
  const verifiedAt = file.verified_at !== undefined ? file.verified_at : null;

  db.prepare(`
    INSERT INTO cloud_files (
      file_id, parent_id, name, path, kind, size, sha1, duration, width, height,
      parsed_json, trashed, updated_at, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_id) DO UPDATE SET
      parent_id = COALESCE(excluded.parent_id, cloud_files.parent_id),
      name = excluded.name,
      path = excluded.path,
      kind = excluded.kind,
      size = CASE WHEN excluded.size > 0 OR cloud_files.size IS NULL THEN excluded.size ELSE cloud_files.size END,
      sha1 = COALESCE(NULLIF(excluded.sha1, ''), cloud_files.sha1),
      duration = CASE WHEN excluded.duration > 0 OR cloud_files.duration IS NULL THEN excluded.duration ELSE cloud_files.duration END,
      width = CASE WHEN excluded.width > 0 OR cloud_files.width IS NULL THEN excluded.width ELSE cloud_files.width END,
      height = CASE WHEN excluded.height > 0 OR cloud_files.height IS NULL THEN excluded.height ELSE cloud_files.height END,
      parsed_json = COALESCE(excluded.parsed_json, cloud_files.parsed_json),
      trashed = excluded.trashed,
      updated_at = excluded.updated_at,
      verified_at = COALESCE(excluded.verified_at, cloud_files.verified_at)
  `).run(
    file.file_id || file.id,
    file.parent_id ?? null,
    file.name || '',
    file.path || file.name || '',
    kind,
    Math.round(Number(file.size) || 0),
    sha1 ? String(sha1).toUpperCase() : null,
    Math.round(Number(file.duration) || 0),
    Math.round(Number(file.width) || 0),
    Math.round(Number(file.height) || 0),
    parsedJson,
    trashed,
    updatedAt,
    verifiedAt,
  );
  return getCloudFile(db, file.file_id || file.id);
}

export function getCloudFile(db, fileId) {
  return db.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(fileId) || null;
}

export function markFileTrashed(db, fileId, { trashed = true, newPath = null, newParentId = null, now = new Date().toISOString() } = {}) {
  const existing = getCloudFile(db, fileId);
  if (!existing) return null;
  db.prepare(`
    UPDATE cloud_files
    SET trashed = ?,
        path = COALESCE(?, path),
        parent_id = COALESCE(?, parent_id),
        updated_at = ?,
        verified_at = ?
    WHERE file_id = ?
  `).run(trashed ? 1 : 0, newPath, newParentId, now, now, fileId);
  return getCloudFile(db, fileId);
}

export function deleteCloudFile(db, fileId) {
  const existing = getCloudFile(db, fileId);
  db.prepare('DELETE FROM cloud_files WHERE file_id = ?').run(fileId);
  db.prepare('DELETE FROM scene_cloud WHERE file_id = ?').run(fileId);
  return existing;
}

export function upsertSceneCloud(db, entry, { now = new Date().toISOString() } = {}) {
  const evidenceJson = typeof entry.evidence_json === 'string'
    ? entry.evidence_json
    : JSON.stringify(entry.evidence || {});
  const updatedAt = entry.updated_at || now;
  db.prepare(`
    INSERT OR REPLACE INTO scene_cloud
      (scene_id, file_id, tier, score, evidence_json, source, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.scene_id,
    entry.file_id,
    entry.tier,
    Number(entry.score) || 0,
    evidenceJson,
    entry.source || 'index',
    updatedAt,
  );
}

export function clearSceneCloud(db, sceneId) {
  db.prepare('DELETE FROM scene_cloud WHERE scene_id = ?').run(sceneId);
}

export function loadSceneCloudMap(db) {
  const map = new Map();
  const rows = db.prepare(`
    SELECT sc.scene_id, sc.file_id, sc.tier, sc.score, sc.evidence_json, sc.source, sc.updated_at,
           f.name, f.path, f.size, f.duration, f.width, f.height, f.trashed, f.sha1
    FROM scene_cloud sc
    JOIN cloud_files f ON f.file_id = sc.file_id
    WHERE f.trashed = 0
  `).all();
  for (const row of rows) {
    let evidence = null;
    try { evidence = JSON.parse(row.evidence_json); } catch { evidence = null; }
    map.set(row.scene_id, {
      file_id: row.file_id,
      tier: row.tier,
      score: row.score,
      source: row.source,
      updated_at: row.updated_at,
      evidence,
      file: {
        id: row.file_id,
        name: row.name,
        path: row.path,
        size: row.size,
        duration: row.duration,
        width: row.width,
        height: row.height,
        sha1: row.sha1 || null,
      },
    });
  }
  return map;
}

export function loadCloudTask(db, sceneId) {
  return db.prepare('SELECT * FROM cloud_tasks WHERE scene_id = ?').get(sceneId) || null;
}

export function listPendingCloudTasks(db) {
  return db.prepare(`
    SELECT * FROM cloud_tasks
    WHERE status IN ('queued', 'downloading', 'rename_pending')
    ORDER BY updated_at ASC
  `).all();
}

export function upsertCloudTask(db, row) {
  const collectionJson = row.collection
    ? JSON.stringify(row.collection)
    : (row.collection_json ?? null);
  const autoArchive = row.auto_archive === 0 || row.auto_archive === false ? 0 : 1;
  db.prepare(`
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
      auto_archive = excluded.auto_archive,
      error_code = excluded.error_code,
      created_at = CASE WHEN cloud_tasks.task_id = excluded.task_id THEN cloud_tasks.created_at ELSE excluded.created_at END,
      updated_at = excluded.updated_at
  `).run(
    row.scene_id,
    row.task_id ?? null,
    row.status,
    row.magnet ?? null,
    row.info_hash ?? null,
    row.file_id ?? null,
    row.file_name ?? null,
    row.expected_name ?? null,
    collectionJson,
    autoArchive,
    row.error_code ?? null,
    row.created_at,
    row.updated_at,
  );
  return loadCloudTask(db, row.scene_id);
}

export function upsertDedupGroup(db, group, { now = new Date().toISOString() } = {}) {
  const evidenceJson = typeof group.evidence_json === 'string'
    ? group.evidence_json
    : JSON.stringify(group.evidence || {});
  db.prepare(`
    INSERT INTO dedup_groups
      (group_id, level, key_hash, keep_file_id, status, reclaimable_bytes, evidence_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      level = excluded.level,
      key_hash = excluded.key_hash,
      keep_file_id = excluded.keep_file_id,
      status = excluded.status,
      reclaimable_bytes = excluded.reclaimable_bytes,
      evidence_json = excluded.evidence_json,
      updated_at = excluded.updated_at
  `).run(
    group.group_id,
    group.level,
    group.key_hash ?? null,
    group.keep_file_id ?? null,
    group.status || 'open',
    Math.round(Number(group.reclaimable_bytes) || 0),
    evidenceJson,
    group.updated_at || now,
  );
}

export function listDedupGroups(db, { level = null, status = null } = {}) {
  const clauses = [];
  const params = [];
  if (level) { clauses.push('level = ?'); params.push(level); }
  if (status) { clauses.push('status = ?'); params.push(status); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`SELECT * FROM dedup_groups ${where} ORDER BY reclaimable_bytes DESC, group_id ASC`).all(...params);
}

export function upsertWatchSubscription(db, sub, { now = new Date().toISOString() } = {}) {
  const subId = sub.sub_id || `sub:${sub.scene_id}`;
  const createdAt = sub.created_at || now;
  const updatedAt = sub.updated_at || now;
  db.prepare(`
    INSERT INTO watch_subscriptions
      (sub_id, scene_id, min_height, mode, status, last_checked_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sub_id) DO UPDATE SET
      min_height = excluded.min_height,
      mode = excluded.mode,
      status = excluded.status,
      last_checked_at = COALESCE(excluded.last_checked_at, watch_subscriptions.last_checked_at),
      updated_at = excluded.updated_at
  `).run(
    subId,
    sub.scene_id,
    Math.round(Number(sub.min_height) || 1080),
    sub.mode || 'missing',
    sub.status || 'active',
    sub.last_checked_at ?? null,
    createdAt,
    updatedAt,
  );
  return db.prepare('SELECT * FROM watch_subscriptions WHERE sub_id = ?').get(subId);
}

export function listWatchSubscriptions(db, { status = 'active' } = {}) {
  if (!status) return db.prepare('SELECT * FROM watch_subscriptions ORDER BY updated_at DESC').all();
  return db.prepare('SELECT * FROM watch_subscriptions WHERE status = ? ORDER BY updated_at ASC').all(status);
}

export function appendOpsLog(db, {
  opId = null,
  source,
  action,
  fileId = null,
  before = null,
  after = null,
  readbackOk = false,
  now = new Date().toISOString(),
}) {
  const id = opId || `op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(`
    INSERT INTO cloud_ops_log
      (op_id, source, action, file_id, before_json, after_json, readback_ok, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    source || 'system',
    action,
    fileId,
    before ? JSON.stringify(before) : null,
    after ? JSON.stringify(after) : null,
    readbackOk ? 1 : 0,
    now,
  );
  return id;
}

export function listOpsLog(db, { limit = 100 } = {}) {
  return db.prepare('SELECT * FROM cloud_ops_log ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(1000, Number(limit) || 100)));
}

/**
 * Mirror a scene_cloud / cloud_files write back to legacy cloud-links.sqlite
 * during the V5 transition window so legacy scripts stay consistent.
 */
export function mirrorToLegacyCloudLinks(legacyDb, { cloudFile = null, sceneCloud = null, deleteSceneId = null, cloudTask = null } = {}) {
  if (!legacyDb) return;
  try {
    if (cloudFile) {
      const cols = legacyDb.prepare('PRAGMA table_info(cloud_files)').all().map(c => c.name);
      if (cols.length) {
        const snapshotAt = cloudFile.updated_at || new Date().toISOString();
        legacyDb.prepare(`
          INSERT INTO cloud_files
            (file_id, name, path, parent_id, size, duration, width, height, parsed_json, snapshot_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(file_id) DO UPDATE SET
            name = excluded.name,
            path = excluded.path,
            parent_id = excluded.parent_id,
            size = excluded.size,
            duration = excluded.duration,
            width = excluded.width,
            height = excluded.height,
            parsed_json = excluded.parsed_json,
            snapshot_at = excluded.snapshot_at
        `).run(
          cloudFile.file_id,
          cloudFile.name,
          cloudFile.path,
          cloudFile.parent_id ?? '',
          cloudFile.size ?? 0,
          cloudFile.duration ?? 0,
          cloudFile.width ?? 0,
          cloudFile.height ?? 0,
          cloudFile.parsed_json || 'null',
          snapshotAt,
        );
      }
    }
    if (deleteSceneId) {
      legacyDb.prepare('DELETE FROM scene_cloud WHERE scene_id = ?').run(deleteSceneId);
    }
    if (sceneCloud) {
      const evidenceJson = typeof sceneCloud.evidence_json === 'string'
        ? sceneCloud.evidence_json
        : JSON.stringify(sceneCloud.evidence || {});
      legacyDb.prepare(`
        INSERT OR REPLACE INTO scene_cloud
          (scene_id, file_id, tier, score, evidence_json, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        sceneCloud.scene_id,
        sceneCloud.file_id,
        sceneCloud.tier,
        Number(sceneCloud.score) || 0,
        evidenceJson,
        sceneCloud.source || 'index',
        sceneCloud.updated_at || new Date().toISOString(),
      );
    }
    if (cloudTask) {
      const collectionJson = cloudTask.collection
        ? JSON.stringify(cloudTask.collection)
        : (cloudTask.collection_json ?? null);
      legacyDb.prepare(`
        INSERT INTO cloud_tasks
          (scene_id, task_id, status, magnet, info_hash, file_id, file_name, expected_name, error_code, created_at, updated_at, collection_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scene_id) DO UPDATE SET
          task_id = excluded.task_id,
          status = excluded.status,
          magnet = excluded.magnet,
          info_hash = excluded.info_hash,
          file_id = excluded.file_id,
          file_name = excluded.file_name,
          expected_name = excluded.expected_name,
          error_code = excluded.error_code,
          created_at = CASE WHEN cloud_tasks.task_id = excluded.task_id THEN cloud_tasks.created_at ELSE excluded.created_at END,
          updated_at = excluded.updated_at,
          collection_json = excluded.collection_json
      `).run(
        cloudTask.scene_id,
        cloudTask.task_id ?? null,
        cloudTask.status,
        cloudTask.magnet ?? null,
        cloudTask.info_hash ?? null,
        cloudTask.file_id ?? null,
        cloudTask.file_name ?? null,
        cloudTask.expected_name ?? null,
        cloudTask.error_code ?? null,
        cloudTask.created_at,
        cloudTask.updated_at,
        collectionJson,
      );
    }
  } catch {
    // Best-effort transition mirroring; drive-state.sqlite remains authoritative.
  }
}
