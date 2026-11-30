/**
 * Local catalog database (SQLite via node:sqlite).
 * Catalog JSON is the import source; SQLite is the single local fact source
 * for scenes, performers and preview download state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CATALOG_SCHEMA_VERSION = 1;

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS studios (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  catalog_path TEXT NOT NULL,
  source_url TEXT,
  source_kind TEXT,
  catalog_crawled_at_utc TEXT,
  config_json TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  scene_count INTEGER NOT NULL DEFAULT 0,
  imported_at_utc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scenes (
  id TEXT PRIMARY KEY,
  studio_id TEXT NOT NULL REFERENCES studios(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  slug TEXT,
  title TEXT,
  date TEXT,
  runtime TEXT,
  runtime_seconds INTEGER,
  models_json TEXT NOT NULL DEFAULT '[]',
  all_actors_json TEXT NOT NULL DEFAULT '[]',
  description TEXT,
  clip_id TEXT,
  object_id TEXT,
  movie_id TEXT,
  movie_title TEXT,
  series TEXT,
  site TEXT,
  compilation INTEGER,
  upcoming INTEGER,
  available_on_site_json TEXT NOT NULL DEFAULT '[]',
  preview_candidates_json TEXT NOT NULL DEFAULT '[]',
  source_json_hash TEXT,
  fetched_at_utc TEXT,
  UNIQUE(studio_id, url)
);
CREATE INDEX IF NOT EXISTS scenes_studio_idx ON scenes(studio_id);
CREATE INDEX IF NOT EXISTS scenes_title_idx ON scenes(title);
CREATE INDEX IF NOT EXISTS scenes_date_idx ON scenes(date);
CREATE TABLE IF NOT EXISTS performers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS scene_performers (
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  performer_id TEXT NOT NULL REFERENCES performers(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'model',
  PRIMARY KEY(scene_id, performer_id, role)
);
CREATE INDEX IF NOT EXISTS scene_performers_performer_idx ON scene_performers(performer_id);
CREATE VIRTUAL TABLE IF NOT EXISTS scene_search USING fts5(
  scene_id UNINDEXED,
  title,
  movie_title,
  series,
  performers,
  description,
  studio_id UNINDEXED,
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS previews (
  id TEXT PRIMARY KEY,
  scene_id TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  source_url TEXT,
  path TEXT,
  sha256 TEXT,
  bytes INTEGER,
  width INTEGER,
  height INTEGER,
  content_type TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  http_status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error TEXT,
  fetched_at_utc TEXT,
  UNIQUE(scene_id, url)
);
CREATE INDEX IF NOT EXISTS previews_status_idx ON previews(status);
CREATE INDEX IF NOT EXISTS previews_sha_idx ON previews(sha256);
CREATE TABLE IF NOT EXISTS catalog_sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  studio_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  imported_at_utc TEXT NOT NULL,
  scene_count INTEGER NOT NULL,
  inserted INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  removed INTEGER NOT NULL,
  duplicates_skipped INTEGER NOT NULL,
  status TEXT NOT NULL,
  error TEXT
);
`;

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function openCatalogDb(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(path.resolve(dbPath));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
  if (version < CATALOG_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${CATALOG_SCHEMA_VERSION}`);
  ensureCatalogFts(db);
  return db;
}

/** Create/refresh the FTS index without changing any source scene rows. */
export function ensureCatalogFts(db) {
  const indexed = db.prepare('SELECT COUNT(*) AS count FROM scene_search').get()?.count || 0;
  const scenes = db.prepare('SELECT COUNT(*) AS count FROM scenes').get()?.count || 0;
  if (scenes > 0 && indexed !== scenes) rebuildCatalogFts(db);
}

export function rebuildCatalogFts(db) {
  db.prepare('DELETE FROM scene_search').run();
  db.prepare(`INSERT INTO scene_search (scene_id, title, movie_title, series, performers, description, studio_id)
    SELECT s.id, COALESCE(s.title, ''), COALESCE(s.movie_title, ''), COALESCE(s.series, ''),
      COALESCE((SELECT GROUP_CONCAT(p.name, ' ') FROM scene_performers sp
        JOIN performers p ON p.id = sp.performer_id WHERE sp.scene_id = s.id), ''),
      COALESCE(s.description, ''), s.studio_id
    FROM scenes s`).run();
}

export function refreshCatalogFts(db, studioId = null) {
  if (studioId) {
    db.prepare('DELETE FROM scene_search WHERE studio_id = ?').run(String(studioId));
    db.prepare(`INSERT INTO scene_search (scene_id, title, movie_title, series, performers, description, studio_id)
      SELECT s.id, COALESCE(s.title, ''), COALESCE(s.movie_title, ''), COALESCE(s.series, ''),
        COALESCE((SELECT GROUP_CONCAT(p.name, ' ') FROM scene_performers sp
          JOIN performers p ON p.id = sp.performer_id WHERE sp.scene_id = s.id), ''),
        COALESCE(s.description, ''), s.studio_id
      FROM scenes s WHERE s.studio_id = ?`).run(String(studioId));
    return;
  }
  rebuildCatalogFts(db);
}

export function searchCatalogFts(db, { terms = [], performers = [], studioId = null, limit = 800 } = {}) {
  const clean = value => String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/["']/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  const unique = [...new Set([...performers.map(clean), ...terms.map(clean)].filter(Boolean))];
  if (!unique.length) return [];
  const match = unique.map(value => `"${value}"`).join(' OR ');
  const bounded = Math.max(1, Math.min(2000, Number(limit) || 800));
  const sql = `SELECT scene_id FROM scene_search WHERE scene_search MATCH ?${studioId ? ' AND studio_id = ?' : ''}
    ORDER BY bm25(scene_search) LIMIT ?`;
  const rows = studioId
    ? db.prepare(sql).all(match, String(studioId), bounded)
    : db.prepare(sql).all(match, bounded);
  return rows.map(row => row.scene_id);
}

export function sceneId(studioId, url) {
  return `${studioId}:${sha256(url).slice(0, 16)}`;
}

function cleanText(value, max = 4000) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function normaliseUrl(value, baseUrl = null) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const raw = value.trim();
  const candidate = raw.startsWith('//') ? `https:${raw}` : raw;
  try {
    const base = baseUrl ? (baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`) : null;
    const relative = base && candidate.startsWith('/') ? candidate.slice(1) : candidate;
    const url = base ? new URL(relative, base) : new URL(candidate);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.href;
  } catch { return null; }
}

function uniqueStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export function previewCandidates(scene, studio) {
  const preview = studio.preview || {};
  if (preview.enabled === false) return [];
  if (preview.field === 'preview_images') {
    const list = Array.isArray(scene.preview_images) ? scene.preview_images : [];
    return uniqueStrings(list.map(value => normaliseUrl(value)).filter(Boolean)).slice(0, 20);
  }
  if (preview.field === 'pictures') {
    const pictures = scene.pictures || {};
    const relative = [
      pictures.resized,
      pictures['1920x1080'],
      pictures.nsfw?.top?.resized,
      pictures.nsfw?.top?.['1920x1080'],
    ];
    const base = preview.base_url || null;
    return uniqueStrings(relative.map(value => normaliseUrl(value, base)).filter(Boolean));
  }
  return [];
}

function sceneFields(scene) {
  return {
    slug: cleanText(scene.slug, 500),
    title: cleanText(scene.title, 500),
    date: cleanText(scene.date, 80),
    runtime: cleanText(scene.runtime, 40),
    runtime_seconds: scene.runtime_seconds === undefined || scene.runtime_seconds === null || !Number.isFinite(Number(scene.runtime_seconds))
      ? null : Number(scene.runtime_seconds),
    models: uniqueStrings(Array.isArray(scene.models) ? scene.models : []),
    all_actors: uniqueStrings(Array.isArray(scene.all_actors) ? scene.all_actors : []),
    description: cleanText(scene.description, 4000),
    clip_id: cleanText(scene.clip_id, 80),
    object_id: cleanText(scene.object_id, 120),
    movie_id: cleanText(scene.movie_id, 120),
    movie_title: cleanText(scene.movie_title, 500),
    series: cleanText(scene.series, 300),
    site: cleanText(scene.site, 120),
    compilation: scene.compilation === undefined || scene.compilation === null ? null : Number(scene.compilation),
    upcoming: scene.upcoming === undefined || scene.upcoming === null ? null : Number(scene.upcoming),
    available_on_site: uniqueStrings(Array.isArray(scene.available_on_site) ? scene.available_on_site : []),
  };
}

export function importCatalog(db, studio, catalog, { sourcePath, sourceHash }) {
  if (!studio?.id) throw new Error('studio.id is required');
  const scenes = Array.isArray(catalog?.scenes) ? catalog.scenes : [];
  const now = new Date().toISOString();
  const seen = new Set();
  let duplicates = 0;
  let inserted = 0;
  let updated = 0;
  const importedIds = [];
  const sceneStatement = db.prepare(`
    INSERT INTO scenes (id, studio_id, url, slug, title, date, runtime, runtime_seconds, models_json, all_actors_json,
      description, clip_id, object_id, movie_id, movie_title, series, site, compilation, upcoming, available_on_site_json,
      preview_candidates_json, source_json_hash, fetched_at_utc)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      studio_id=excluded.studio_id, url=excluded.url, slug=excluded.slug, title=excluded.title, date=excluded.date,
      runtime=excluded.runtime, runtime_seconds=excluded.runtime_seconds, models_json=excluded.models_json,
      all_actors_json=excluded.all_actors_json, description=excluded.description, clip_id=excluded.clip_id,
      object_id=excluded.object_id, movie_id=excluded.movie_id, movie_title=excluded.movie_title, series=excluded.series,
      site=excluded.site, compilation=excluded.compilation, upcoming=excluded.upcoming,
      available_on_site_json=excluded.available_on_site_json, preview_candidates_json=excluded.preview_candidates_json,
      source_json_hash=excluded.source_json_hash, fetched_at_utc=excluded.fetched_at_utc
  `);
  const existing = db.prepare('SELECT id FROM scenes WHERE studio_id = ?');
  const performerStatement = db.prepare('INSERT INTO performers (id, name) VALUES (?, ?) ON CONFLICT(id) DO NOTHING');
  const performerByName = db.prepare('SELECT id FROM performers WHERE name = ?');
  const linkStatement = db.prepare('INSERT OR IGNORE INTO scene_performers (scene_id, performer_id, role) VALUES (?, ?, ?)');
  const clearLinks = db.prepare('DELETE FROM scene_performers WHERE scene_id = ?');
  const beforeIds = new Set(existing.all(studio.id).map(row => row.id));

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO studios (id, name, priority, enabled, catalog_path, source_url, source_kind, catalog_crawled_at_utc,
        config_json, source_sha256, scene_count, imported_at_utc)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, priority=excluded.priority, enabled=excluded.enabled,
        catalog_path=excluded.catalog_path, source_url=excluded.source_url, source_kind=excluded.source_kind,
        catalog_crawled_at_utc=excluded.catalog_crawled_at_utc, config_json=excluded.config_json,
        source_sha256=excluded.source_sha256, scene_count=excluded.scene_count, imported_at_utc=excluded.imported_at_utc
    `).run(studio.id, studio.name || studio.id, Number(studio.priority) || 100, studio.enabled === false ? 0 : 1,
      studio.catalog_path || sourcePath, studio.source_url || null, studio.source_kind || null,
      studio.catalog_crawled_at_utc || null, JSON.stringify(studio), sourceHash, 0, now);
    db.exec('CREATE TEMP TABLE IF NOT EXISTS import_scene_ids (id TEXT PRIMARY KEY)');
    db.exec('DELETE FROM import_scene_ids');

    for (const scene of scenes) {
      const url = normaliseUrl(scene.url);
      if (!url) continue;
      if (seen.has(url)) { duplicates++; continue; }
      seen.add(url);
      const id = sceneId(studio.id, url);
      const fields = sceneFields(scene);
      const candidates = previewCandidates(scene, studio);
      const sourceJsonHash = sha256(JSON.stringify(scene));
      sceneStatement.run(id, studio.id, url, fields.slug, fields.title, fields.date, fields.runtime, fields.runtime_seconds,
        JSON.stringify(fields.models), JSON.stringify(fields.all_actors), fields.description, fields.clip_id,
        fields.object_id, fields.movie_id, fields.movie_title, fields.series, fields.site, fields.compilation,
        fields.upcoming, JSON.stringify(fields.available_on_site), JSON.stringify(candidates), sourceJsonHash, now);
      importedIds.push(id);
      if (beforeIds.has(id)) updated++; else inserted++;
      db.prepare('INSERT OR IGNORE INTO import_scene_ids (id) VALUES (?)').run(id);
      clearLinks.run(id);
      const roleNames = [...fields.models.map(name => [name, 'model']), ...fields.all_actors.map(name => [name, 'actor'])];
      const linked = new Set();
      for (const [name, role] of roleNames) {
        const key = `${name}\u0000${role}`;
        if (!name || linked.has(key)) continue;
        linked.add(key);
        let performer = performerByName.get(name);
        if (!performer) {
          const performerId = `performer:${sha256(name.toLowerCase()).slice(0, 16)}`;
          performerStatement.run(performerId, name);
          performer = { id: performerId };
        }
        linkStatement.run(id, performer.id, role);
      }
    }
    const removed = db.prepare('DELETE FROM scenes WHERE studio_id = ? AND id NOT IN (SELECT id FROM import_scene_ids)').run(studio.id).changes;
    db.prepare('UPDATE studios SET scene_count = ?, imported_at_utc = ? WHERE id = ?').run(importedIds.length, now, studio.id);
    db.prepare(`INSERT INTO catalog_sync_runs (studio_id, source_path, source_sha256, imported_at_utc, scene_count,
      inserted, updated, removed, duplicates_skipped, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok')`)
      .run(studio.id, sourcePath, sourceHash, now, importedIds.length, inserted, updated, Number(removed), duplicates);
    db.exec('COMMIT');
    try { refreshCatalogFts(db, studio.id); }
    catch { /* FTS is an optimization; the next open can rebuild it. */ }
    return { studio_id: studio.id, scene_count: importedIds.length, catalog_scene_count: scenes.length,
      inserted, updated, removed: Number(removed), duplicate_urls_skipped: duplicates,
      catalog_count_matches: importedIds.length === scenes.length, imported_at_utc: now };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('DROP TABLE IF EXISTS import_scene_ids');
  }
}

export function catalogStats(db) {
  const studios = db.prepare(`
    SELECT s.id, s.name, s.priority, s.enabled, s.scene_count,
      (SELECT COUNT(*) FROM scenes sc WHERE sc.studio_id = s.id) AS db_scene_count,
      (SELECT COUNT(*) FROM previews p JOIN scenes sc ON sc.id = p.scene_id WHERE sc.studio_id = s.id AND p.status = 'ok') AS previews_ok,
      (SELECT COUNT(*) FROM previews p JOIN scenes sc ON sc.id = p.scene_id WHERE sc.studio_id = s.id AND p.status IN ('failed','blocked','invalid')) AS previews_problem
    FROM studios s ORDER BY s.priority, s.id
  `).all();
  const totals = db.prepare(`SELECT
    (SELECT COUNT(*) FROM scenes) AS scenes,
    (SELECT COUNT(*) FROM performers) AS performers,
    (SELECT COUNT(*) FROM previews) AS previews,
    (SELECT COUNT(*) FROM previews WHERE status='ok') AS previews_ok,
    (SELECT COUNT(*) FROM previews WHERE status='invalid') AS previews_invalid,
    (SELECT COUNT(*) FROM previews WHERE status='failed') AS previews_failed,
    (SELECT COUNT(*) FROM previews WHERE status IN ('blocked_401','blocked_403','blocked_429','expired_410','blocked')) AS previews_blocked,
    (SELECT COUNT(*) FROM previews WHERE status IN ('failed','blocked','invalid')) AS previews_problem
  `).get();
  return { schema_version: CATALOG_SCHEMA_VERSION, studios, totals };
}
