#!/usr/bin/env node
/**
 * Independent catalog explorer server.
 *
 * Reads data/catalog-explorer/explorer.sqlite read-only and serves a local
 * search UI on 127.0.0.1:8791. Completely separate from the 8790 workbench.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { handlePikPakAuthRoutes, isAuthError, readCli } from '../../scripts/lib/pikpak-cli.mjs';
import { searchScene, femaleActors, mapCollectionTarget, rankOptimalSource } from '../../scripts/lib/magnet-search.mjs';
import { createDownloadsBackend, ensureDownloadFolder } from '../../scripts/lib/pikpak-downloads.mjs';
import { resolveCollectionFile, resolveSingleVideoInFolder, isCloudFolder } from '../../scripts/lib/cloud-collection.mjs';
import { buildArchiveName, parseName } from '../../scripts/lib/name-parse.mjs';
import { renameWithRetry, unlinkWithRetry } from '../../scripts/lib/fs-atomic.mjs';
import { startParentWatchdog } from '../../scripts/lib/process-watchdog.mjs';
import { buildPlayerLaunch, resolvePlayTarget } from '../../scripts/lib/stream-proxy.mjs';
import { checkServicesStatus, ensureWorkspaceServices, handleUiPrefsRequest, resolvePythonExecutable, sendJsonCompressed, serveSharedAsset } from '../../scripts/lib/workspace-services.mjs';
import {
  DEFAULT_DRIVE_STATE_PATH,
  openDriveState,
  getMeta as getDriveMeta,
  setMeta as setDriveMeta,
  upsertCloudFile,
  upsertSceneCloud,
  clearSceneCloud,
  loadSceneCloudMap,
  loadCloudTask as loadDriveTask,
  listPendingCloudTasks,
  upsertCloudTask as upsertDriveTask,
  upsertWatchSubscription,
  listWatchSubscriptions,
  appendOpsLog,
  mirrorToLegacyCloudLinks,
} from '../../scripts/lib/drive-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC = path.join(ROOT, 'apps/catalog-explorer/public');
const EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const CLOUD_LINKS = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
const DRIVE_STATE_PATH = process.env.PIKPAK_DRIVE_STATE
  ? path.resolve(ROOT, process.env.PIKPAK_DRIVE_STATE)
  : DEFAULT_DRIVE_STATE_PATH;
const CONFIG_PATH = path.join(ROOT, 'config/catalog-explorer.json');
const PREVIEW_ROOT = path.join(ROOT, 'data/previews');
const CO_STAR_DIR = path.join(ROOT, 'data/cloud-organize');

function loadExplorerConfig() {
  const defaults = {
    potplayer_exe: 'D:\\Soft\\PotPlayer\\PotPlayerMini64.exe',
    cloud_add_folder_name: '片库补全',
    auto_archive: true,
    actress_root_id: process.env.PIKPAK_ACTRESS_ID || 'VNvZmbxUXl6jEof1GOC5Afoqo1',
    magnet: { primary: 'cilidog', fallbacks: ['bitsearch', 'knaben', 'apibay', 'torrents-csv', 'bt4g'] },
  };
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...defaults, ...parsed, magnet: { ...defaults.magnet, ...(parsed.magnet || {}) } };
  } catch {
    return defaults;
  }
}
const CONFIG = loadExplorerConfig();
const downloads = createDownloadsBackend();
const SEARCH_CACHE_TTL = 10 * 60_000;
const TASK_POLL_INTERVAL = 5000;
const TASK_TIMEOUT = 30 * 60_000;
const POLLER_INTERVAL_MS = Number(process.env.PIKPAK_POLLER_INTERVAL_MS ?? 15000);
const WATCH_CHECK_INTERVAL_MS = 6 * 3600_000;
const sceneSearches = new Map();
const taskPollAt = new Map();

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const PORT = Number(arg('port', '8791'));
const HOST = arg('host', '127.0.0.1');
const OPEN_BROWSER = process.argv.includes('--open');
const AUTO_SYNC = process.argv.includes('--auto-sync');
if (!Number.isSafeInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('invalid --port');
if (HOST !== '127.0.0.1') throw new Error('catalog explorer must bind to 127.0.0.1');

if (!fs.existsSync(EXPLORER)) {
  console.error(`Missing ${path.relative(ROOT, EXPLORER)}. Run:`);
  console.error('  python -I scripts/export-mike-scene-set.py');
  console.error('  node scripts/build-explorer-index.mjs');
  process.exit(1);
}

function openExplorerDbHandle() {
  const handle = new DatabaseSync(EXPLORER, { readOnly: true });
  handle.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -32768; PRAGMA mmap_size = 268435456;');
  return handle;
}

let db = openExplorerDbHandle();

// Unified drive-state.sqlite (primary) + legacy cloud-links.sqlite (best-effort transition mirror).
let driveDb = null;
let cloudDb = null;
let cloudByScene = new Map();
let cloudMeta = { snapshot_at: null, scenes_matched: 0, backend: 'none' };
let lastCloudLinksStamp = '';

function ensureFreshCloudLinks() {
  if (!driveDb) return;
  try {
    const stamp = String(getDriveMeta(driveDb, 'cloud_links_updated_at', '') || '');
    if (stamp && stamp !== lastCloudLinksStamp) {
      loadCloudLinks();
    }
  } catch { /* ignore */ }
}

function loadCloudLinks() {
  cloudByScene = new Map();
  cloudMeta = { snapshot_at: null, scenes_matched: 0, backend: 'none' };
  const primaryDb = driveDb || cloudDb;
  if (!primaryDb) return;
  try {
    if (driveDb) {
      cloudByScene = loadSceneCloudMap(driveDb);
      const snapshotAt = getDriveMeta(driveDb, 'snapshot_at', null);
      const stamp = String(getDriveMeta(driveDb, 'cloud_links_updated_at', '') || '');
      lastCloudLinksStamp = stamp;
      const matched = Number(getDriveMeta(driveDb, 'scenes_matched', String(cloudByScene.size)) || cloudByScene.size);
      cloudMeta = {
        snapshot_at: snapshotAt,
        scenes_matched: cloudByScene.size || matched,
        backend: 'drive-state.sqlite',
      };
      return;
    }
    const rows = cloudDb.prepare(`
      SELECT sc.scene_id, sc.file_id, sc.tier, sc.score, sc.evidence_json, sc.source, sc.updated_at,
             f.name, f.path, f.size, f.duration, f.width, f.height
      FROM scene_cloud sc JOIN cloud_files f ON f.file_id = sc.file_id
    `).all();
    for (const row of rows) {
      let evidence = null;
      try { evidence = JSON.parse(row.evidence_json); } catch { evidence = null; }
      cloudByScene.set(row.scene_id, {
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
        },
      });
    }
    const meta = Object.fromEntries(cloudDb.prepare('SELECT key, value FROM meta').all().map(row => [row.key, row.value]));
    cloudMeta = {
      snapshot_at: meta.snapshot_at || null,
      scenes_matched: Number(meta.scenes_matched || rows.length),
      backend: 'cloud-links.sqlite',
    };
  } catch (error) {
    console.error(`cloud links unavailable: ${error.message}`);
    cloudByScene = new Map();
  }
}

if (fs.existsSync(DRIVE_STATE_PATH)) {
  try {
    driveDb = openDriveState(DRIVE_STATE_PATH);
  } catch (error) {
    console.error(`drive-state unavailable: ${error.message}`);
    driveDb = null;
  }
}
if (fs.existsSync(CLOUD_LINKS)) {
  try {
    cloudDb = new DatabaseSync(CLOUD_LINKS);
    cloudDb.exec('PRAGMA busy_timeout = 5000;');
    try { cloudDb.exec('ALTER TABLE cloud_tasks ADD COLUMN collection_json TEXT'); } catch { /* already migrated */ }
  } catch (error) {
    console.error(`legacy cloud-links unavailable: ${error.message}`);
    cloudDb = null;
  }
}
loadCloudLinks();

const DEFAULT_SCOPE = 'mike';
const PAGE_SIZE = 48;
const MAX_PAGE_SIZE = 96;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
function fail(res, status, message) { json(res, status, { error: message }); }
function text(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

function cleanFtsToken(value) {
  return String(value || '')
    .replace(/["'^*:()\[\]{}&|+@#\\/!~`?=<>;,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function formatFtsTerm(token, prefix = false) {
  const cleaned = cleanFtsToken(token);
  if (!cleaned) return '';
  return `"${cleaned}"${prefix ? '*' : ''}`;
}
function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}
function parseQuery(raw) {
  const fields = {};
  let rest = String(raw || '');
  for (const key of ['actor', 'studio', 'title', 'desc', 'series', 'movie']) {
    const pattern = new RegExp(`(?:^|\\s)${key}:("([^"]+)"|(\\S+))`, 'gi');
    rest = rest.replace(pattern, (_, _value, quoted, plain) => {
      if (!fields[key]) fields[key] = quoted || plain;
      return ' ';
    });
  }
  const phrases = [];
  rest = rest.replace(/"([^"]+)"/g, (_, phrase) => {
    phrases.push(phrase);
    return ' ';
  });
  const rawTokens = rest.split(/\s+/).map(t => t.trim()).filter(Boolean);
  const matchParts = [];
  for (const phrase of phrases) {
    const cleaned = cleanFtsToken(phrase);
    if (cleaned) matchParts.push(`"${cleaned}"`);
  }
  const fieldColumns = { title: 'title', desc: 'description', series: 'series', movie: 'movie_title', actor: 'actors' };
  for (const [key, column] of Object.entries(fieldColumns)) {
    const value = cleanFtsToken(fields[key]);
    if (value) matchParts.push(`${column}:"${value}"`);
  }
  const positive = [];
  const negative = [];
  for (const rawToken of rawTokens) {
    const isNeg = rawToken.startsWith('-') && rawToken.length > 1;
    const cleaned = cleanFtsToken(isNeg ? rawToken.slice(1) : rawToken);
    if (!cleaned) continue;
    for (const part of cleaned.split(/\s+/).filter(Boolean)) {
      if (isNeg) negative.push(part);
      else positive.push(part);
    }
  }
  const positiveExpr = positive
    .map((token, index) => formatFtsTerm(token, index === positive.length - 1))
    .filter(Boolean)
    .join(' AND ');
  if (positiveExpr) matchParts.push(`(${positiveExpr})`);
  for (const token of negative) {
    const term = formatFtsTerm(token, false);
    if (term) matchParts.push(`NOT ${term}`);
  }
  return {
    match: matchParts.join(' AND '),
    fields,
    positive,
    negative,
    phrases,
    raw: String(raw || '').trim(),
    hasText: matchParts.length > 0,
  };
}

function baseWhere(scope, includeInvalid) {
  const clauses = [];
  const params = [];
  if (!includeInvalid) clauses.push('s.is_valid_scene = 1');
  if (scope !== 'all') clauses.push('s.is_mike = 1');
  return { clauses, params };
}

function addDataFilters(where, params, search) {
  const evidence = search.get('evidence');
  const hasDesc = search.get('has_desc');
  const minPreviews = Number(search.get('min_previews') || 0);
  if (evidence === 'explicit') where.clauses.push("s.mike_confidence = 'confirmed'");
  else if (evidence === 'dedicated') where.clauses.push("s.mike_evidence_level = 'dedicated_site'");
  else if (evidence === 'series') where.clauses.push("s.mike_evidence_level = 'series'");
  else if (evidence === 'text') where.clauses.push("s.mike_evidence_level = 'text'");
  if (hasDesc === '1') where.clauses.push('s.has_description = 1');
  if (minPreviews > 0) {
    where.clauses.push('(s.gallery_count + COALESCE(json_array_length(s.remote_previews_json), 0)) >= ?');
    params.push(minPreviews);
  }
}

function addFilters(where, params, search) {
  const actor = search.get('actor');
  const studio = search.get('studio');
  if (actor) {
    where.clauses.push(`EXISTS (SELECT 1 FROM scene_actors a WHERE a.scene_id = s.id AND lower(a.name) LIKE '%' || lower(?) || '%')`);
    params.push(actor);
  }
  if (studio) {
    where.clauses.push('s.studio_id = ?');
    params.push(studio);
  }
  addDataFilters(where, params, search);
}

function orderClause(sort, hasText) {
  if (sort === 'title') return 's.title COLLATE NOCASE';
  if (sort === 'previews') {
    const totalPreviews = '(s.gallery_count + COALESCE(json_array_length(s.remote_previews_json), 0))';
    return `${totalPreviews} DESC, s.date_iso DESC, s.title`;
  }
  if (sort === 'date') return 's.date_iso DESC, s.title';
  return hasText ? 'bm25(scene_fts, 0, 10, 6, 2, 3, 3, 1)' : 's.date_iso DESC, s.title';
}

function tableExists(name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}
function hasColumn(table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(col => col.name === column);
}

let eqSummaryByScene = new Map();

function buildEqSummaryMap(targetDb) {
  const map = new Map();
  const hasEq = Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scene_equivalents'").get());
  if (!hasEq) return map;
  const counts = new Map();
  const rows = targetDb.prepare('SELECT group_id, scene_id, studio_id FROM scene_equivalents').all();
  for (const r of rows) {
    if (!counts.has(r.group_id)) counts.set(r.group_id, []);
    counts.get(r.group_id).push(r);
  }
  for (const [, members] of counts) {
    if (members.length < 2) continue;
    const studios = [...new Set(members.map(m => m.studio_id))];
    for (const m of members) {
      map.set(m.scene_id, { count: members.length, studios });
    }
  }
  return map;
}

eqSummaryByScene = buildEqSummaryMap(db);

function reloadExplorerDb() {
  const stagedPath = `${EXPLORER}.next`;
  if (fs.existsSync(stagedPath)) {
    const testDb = new DatabaseSync(stagedPath, { readOnly: true });
    try {
      testDb.prepare('SELECT COUNT(*) AS n FROM scenes').get();
      buildEqSummaryMap(testDb);
    } finally {
      try { testDb.close(); } catch { /* ignore */ }
    }
    try { db?.close(); } catch { /* ignore */ }
    db = null;
    const backupPath = `${EXPLORER}.bak-swap`;
    let backedUp = false;
    try {
      if (fs.existsSync(EXPLORER)) {
        try { unlinkWithRetry(backupPath); } catch { /* ignore */ }
        renameWithRetry(EXPLORER, backupPath);
        backedUp = true;
      }
      renameWithRetry(stagedPath, EXPLORER);
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try { unlinkWithRetry(`${EXPLORER}${suffix}`); } catch { /* ignore */ }
      }
      if (backedUp) {
        try { unlinkWithRetry(backupPath); } catch { /* ignore */ }
      }
    } catch (swapErr) {
      if (backedUp && !fs.existsSync(EXPLORER) && fs.existsSync(backupPath)) {
        try { renameWithRetry(backupPath, EXPLORER); } catch { /* ignore */ }
      }
      throw swapErr;
    } finally {
      db = openExplorerDbHandle();
      eqSummaryByScene = buildEqSummaryMap(db);
    }
    return {
      reloaded_at: new Date().toISOString(),
      equivalents: eqSummaryByScene.size,
      swapped_staged: true,
    };
  }
  const nextDb = openExplorerDbHandle();
  let nextEq;
  try {
    nextDb.prepare('SELECT COUNT(*) AS n FROM scenes').get();
    nextEq = buildEqSummaryMap(nextDb);
  } catch (error) {
    try { nextDb.close(); } catch { /* ignore */ }
    throw error;
  }
  const prevDb = db;
  db = nextDb;
  eqSummaryByScene = nextEq;
  try { prevDb?.close(); } catch { /* ignore */ }
  return {
    reloaded_at: new Date().toISOString(),
    equivalents: eqSummaryByScene.size,
  };
}

function sceneRow(row) {
  const eqSum = eqSummaryByScene.get(row.id) || null;
  return {
    id: row.id,
    studio: row.studio_id,
    studio_name: row.studio_name,
    title: row.title,
    equivalents_count: eqSum ? eqSum.count : 1,
    equivalent_studios: eqSum ? eqSum.studios : [row.studio_id],
    date: row.date_raw,
    date_iso: row.date_iso,
    runtime: row.runtime,
    series: row.series,
    movie_title: row.movie_title,
    url: row.official_url,
    trailer_url: row.trailer_url,
    poster_url: row.poster_url,
    link_status: row.link_status,
    valid: !!row.is_valid_scene,
    invalid_reason: row.invalid_reason,
    mike: !!row.is_mike,
    mike_evidence: (() => {
      try { return row.mike_evidence ? JSON.parse(row.mike_evidence) : []; } catch { return []; }
    })(),
    mike_level: row.mike_evidence_level,
    mike_confidence: row.mike_confidence,
    mike_cast: !!row.mike_cast,
    preview_count: row.preview_count,
    gallery_count: row.gallery_count,
    storyboard_count: row.storyboard_count,
    has_description: !!row.has_description,
    description_source: row.description_source,
    description_status: row.description_status,
    snippet: row.snippet || null,
    cover_path: row.cover_path || null,
    actors: (() => {
      try { return row.actors_json ? JSON.parse(row.actors_json) : []; } catch { return []; }
    })(),
    preview_paths: (() => {
      try { return row.preview_paths ? JSON.parse(row.preview_paths) : []; } catch { return []; }
    })(),
    remote_previews: (() => {
      try { return row.remote_previews ? JSON.parse(row.remote_previews) : []; } catch { return []; }
    })(),
    cloud: (() => {
      let c = cloudByScene.get(row.id) || null;
      if (!c) {
        const task = loadCloudTask(row.id);
        if (task && task.status === 'ready' && task.file_id) {
          const fileRow = cloudDb?.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(task.file_id);
          if (fileRow) {
            c = {
              file_id: task.file_id,
              tier: 'complete',
              score: 100,
              source: 'download',
              updated_at: task.updated_at,
              evidence: { source: 'download', task_id: task.task_id, file_name: task.file_name },
              file: {
                id: fileRow.file_id,
                name: fileRow.name,
                path: fileRow.path,
                size: fileRow.size,
                duration: fileRow.duration,
                width: fileRow.width,
                height: fileRow.height,
              },
            };
            cloudByScene.set(row.id, c);
          }
        }
      }
      return c;
    })(),
  };
}

const sceneColumns = `s.id, s.studio_id, s.studio_name, s.title, s.date_raw, s.date_iso, s.runtime,
  s.series, s.movie_title, s.official_url, s.trailer_url, s.poster_url, s.link_status,
  s.is_valid_scene, s.invalid_reason, s.is_mike, s.mike_evidence, s.mike_evidence_level,
  s.mike_confidence, s.mike_cast, s.preview_count, s.gallery_count, s.storyboard_count,
  s.has_description, s.description_source, s.description_status,
  s.cover_path, s.preview_paths_json AS preview_paths, s.remote_previews_json AS remote_previews, s.actors_json`;

const VALID_CLOUD_STATES = new Set(['missing', 'complete', 'clip_only', 'upgrade_needed']);

function matchesCloudState(sceneId, cloudState) {
  if (!cloudState || !VALID_CLOUD_STATES.has(cloudState)) return true;
  const c = cloudByScene.get(sceneId) || null;
  if (cloudState === 'missing') return !c;
  if (cloudState === 'complete') return c?.tier === 'complete';
  if (cloudState === 'clip_only') return c?.tier === 'clip';
  if (cloudState === 'upgrade_needed') {
    return Boolean(c && (c.tier !== 'complete' || (Number(c.file?.height) > 0 && Number(c.file?.height) <= 720)));
  }
  return true;
}

function queryPagedScenes({ countSql, sql, baseParams, page, pageSize, cloudState }) {
  const offset = (page - 1) * pageSize;
  if (VALID_CLOUD_STATES.has(cloudState)) {
    const allSql = sql.replace(/\s+LIMIT\s+\?\s+OFFSET\s+\?\s*$/i, '');
    const allRows = db.prepare(allSql).all(...baseParams);
    const filtered = allRows.filter(row => matchesCloudState(row.id, cloudState));
    return {
      total: filtered.length,
      items: filtered.slice(offset, offset + pageSize).map(sceneRow),
    };
  }
  const total = db.prepare(countSql).get(...baseParams).n;
  const rows = db.prepare(sql).all(...baseParams, pageSize, offset);
  return { total, items: rows.map(sceneRow) };
}

function searchHandler(search) {
  ensureFreshCloudLinks();
  const scope = search.get('scope') === 'all' ? 'all' : DEFAULT_SCOPE;
  const parsed = parseQuery(search.get('q') || '');
  const where = baseWhere(scope, false);
  const filterSource = new URLSearchParams(search);
  for (const [key, value] of Object.entries(parsed.fields)) {
    if (value && !filterSource.has(key)) filterSource.set(key, value);
  }
  addFilters(where, where.params, filterSource);
  const dedupe = search.get('dedupe') !== '0'
    && !filterSource.get('studio')
    && !filterSource.get('mike_cast')
    && !filterSource.get('evidence')
    && hasColumn('scenes', 'is_canonical');
  if (dedupe) {
    where.clauses.push('s.is_canonical = 1');
  }
  const page = positiveInt(search.get('page'), 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, positiveInt(search.get('page_size'), PAGE_SIZE));
  const sort = search.get('sort') || 'relevance';
  const cloudState = filterSource.get('cloud_state') || '';
  const params = [...where.params];
  if (parsed.hasText) {
    const match = parsed.match;
    const matchClauses = [`scene_fts MATCH ?`, ...where.clauses];
    const baseParams = [match, ...params];
    const countSql = `SELECT COUNT(*) AS n FROM scene_fts JOIN scenes s ON s.id = scene_fts.scene_id
      WHERE ${matchClauses.join(' AND ')}`;
    const order = orderClause(sort, true);
    const sql = `SELECT ${sceneColumns},
        snippet(scene_fts, 6, '<mark>', '</mark>', '…', 18) AS snippet
      FROM scene_fts JOIN scenes s ON s.id = scene_fts.scene_id
      WHERE ${matchClauses.join(' AND ')}
      ORDER BY ${order} LIMIT ? OFFSET ?`;
    try {
      const result = queryPagedScenes({ countSql, sql, baseParams, page, pageSize, cloudState });
      const rawQ = String(search.get('q') || '').trim();
      const uncataloged = (page === 1 && rawQ) ? queryUncatalogedDriveFiles(rawQ, 16) : [];
      return { ...result, page, page_size: pageSize, scope, query: parsed, uncataloged_cloud: uncataloged };
    } catch (err) {
      if (err?.code !== 'ERR_SQLITE_ERROR' && !/fts5/i.test(String(err?.message || ''))) {
        throw err;
      }
      const likeClauses = [...where.clauses];
      const likeParams = [...params];
      const likeTerms = [...(parsed.phrases || []), ...(parsed.positive || [])].filter(Boolean);
      if (!likeTerms.length && parsed.raw) likeTerms.push(parsed.raw);
      for (const term of likeTerms) {
        likeClauses.push(`(lower(COALESCE(s.title, '')) LIKE '%' || lower(?) || '%' OR lower(COALESCE(s.description, '')) LIKE '%' || lower(?) || '%' OR lower(COALESCE(s.series, '')) LIKE '%' || lower(?) || '%' OR lower(COALESCE(s.movie_title, '')) LIKE '%' || lower(?) || '%' OR EXISTS (SELECT 1 FROM scene_actors sa WHERE sa.scene_id = s.id AND lower(sa.name) LIKE '%' || lower(?) || '%'))`);
        likeParams.push(term, term, term, term, term);
      }
      for (const neg of parsed.negative || []) {
        likeClauses.push(`NOT (lower(COALESCE(s.title, '')) LIKE '%' || lower(?) || '%' OR lower(COALESCE(s.description, '')) LIKE '%' || lower(?) || '%')`);
        likeParams.push(neg, neg);
      }
      const fbWhere = likeClauses.join(' AND ') || '1=1';
      const fbCountSql = `SELECT COUNT(*) AS n FROM scenes s WHERE ${fbWhere}`;
      const fbOrder = orderClause(sort, false);
      const fbSql = `SELECT ${sceneColumns}, NULL AS snippet FROM scenes s WHERE ${fbWhere} ORDER BY ${fbOrder} LIMIT ? OFFSET ?`;
      const result = queryPagedScenes({ countSql: fbCountSql, sql: fbSql, baseParams: likeParams, page, pageSize, cloudState });
      const uncataloged = (page === 1 && parsed.raw) ? queryUncatalogedDriveFiles(parsed.raw, 16) : [];
      return { ...result, page, page_size: pageSize, scope, query: { ...parsed, fallback: 'like' }, uncataloged_cloud: uncataloged };
    }
  }
  const countSql = `SELECT COUNT(*) AS n FROM scenes s WHERE ${where.clauses.join(' AND ') || '1=1'}`;
  const order = orderClause(sort, false);
  const sql = `SELECT ${sceneColumns}, NULL AS snippet FROM scenes s
    WHERE ${where.clauses.join(' AND ') || '1=1'}
    ORDER BY ${order} LIMIT ? OFFSET ?`;
  const result = queryPagedScenes({ countSql, sql, baseParams: params, page, pageSize, cloudState });
  const rawQ = String(search.get('q') || '').trim();
  const uncataloged = (page === 1 && rawQ) ? queryUncatalogedDriveFiles(rawQ, 16) : [];
  return { ...result, page, page_size: pageSize, scope, query: parsed, uncataloged_cloud: uncataloged };
}

function queryUncatalogedDriveFiles(rawQuery, limit = 16) {
  if (!driveDb) return [];
  const terms = String(rawQuery || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!terms.length) return [];
  try {
    const clauses = [
      'cf.trashed = 0',
      'cf.size >= 52428800',
      "cf.file_id NOT IN (SELECT file_id FROM scene_cloud WHERE file_id IS NOT NULL)",
      "(cf.path LIKE 'Actress/%' OR lower(cf.name) LIKE '%mike%' OR lower(cf.name) LIKE '%manyvids%' OR lower(cf.name) LIKE '%dirtyauditions%')",
    ];
    const params = [];
    for (const t of terms) {
      clauses.push("(lower(cf.name || ' ' || cf.path) LIKE '%' || ? || '%')");
      params.push(t);
    }
    const rows = driveDb.prepare(`
      SELECT cf.file_id, cf.name, cf.path, cf.size, cf.duration, cf.width, cf.height
      FROM cloud_files cf
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE WHEN lower(cf.name) LIKE '%mike%' OR lower(cf.name) LIKE '%manyvids%' THEN 0 ELSE 1 END, cf.size DESC
      LIMIT ?
    `).all(...params, limit * 5);
    const normTitle = (s) => String(s || '').toLowerCase().replace(/[’'`]/g, "'").replace(/[^a-z0-9]+/g, ' ').trim();
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const parts = String(r.name || '').split('-');
      if (parts.length >= 2) {
        const stGuess = parts[0].toLowerCase().replace(/[^a-z0-9]+/g, '');
        const tNorm = normTitle(parts[1]);
        if (stGuess && tNorm) {
          const studioScenes = db.prepare('SELECT id, title FROM scenes WHERE lower(studio_id) = ?').all(stGuess);
          if (studioScenes.some((s) => normTitle(s.title) === tNorm)) continue;
        }
      }
      const key = `${r.name}|${r.size}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function sceneHandler(id) {
  ensureFreshCloudLinks();
  const row = db.prepare(`SELECT ${sceneColumns}, s.description FROM scenes s WHERE s.id = ?`).get(id);
  if (!row) return null;
  const rawActors = db.prepare(`SELECT name, role, source FROM scene_actors WHERE scene_id = ? ORDER BY CASE role WHEN 'model' THEN 0 ELSE 1 END, name`).all(id);
  const seenActors = new Set();
  const actors = [];
  for (const item of rawActors) {
    const key = String(item.name || '').trim().toLowerCase();
    if (!key || seenActors.has(key)) continue;
    seenActors.add(key);
    actors.push(item);
  }
  const previews = db.prepare(`SELECT preview_id, kind, path, url, width, height, sha256
    FROM scene_previews WHERE scene_id = ?
    ORDER BY CASE kind WHEN 'gallery' THEN 0 WHEN 'other' THEN 1 ELSE 2 END, width DESC, preview_id`).all(id);

  let cloud = cloudByScene.get(id) || null;
  let task = loadCloudTask(id);
  if (!cloud && task && (task.status !== 'failed' || String(task.error_code || '').startsWith('FILE_TOO_SMALL:0'))) {
    try {
      task = await pollCloudTask(id, true);
      cloud = cloudByScene.get(id) || null;
    } catch { /* best effort */ }
  }
  if (!cloud && task && task.status === 'ready' && task.file_id) {
    const fileRow = cloudDb?.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(task.file_id);
    if (fileRow) {
      cloud = {
        file_id: task.file_id,
        tier: 'complete',
        score: 100,
        source: 'download',
        updated_at: task.updated_at,
        evidence: { source: 'download', task_id: task.task_id, file_name: task.file_name },
        file: {
          id: fileRow.file_id,
          name: fileRow.name,
          path: fileRow.path,
          size: fileRow.size,
          duration: fileRow.duration,
          width: fileRow.width,
          height: fileRow.height,
        },
      };
      cloudByScene.set(id, cloud);
    }
  }

  const base = sceneRow(row);
  let equivalents = [];
  if (tableExists('scene_equivalents')) {
    equivalents = db.prepare(`
      SELECT e.scene_id, e.studio_id, COALESCE(st.name, e.studio_id) AS studio_name,
             e.title, e.date_iso, e.series, e.movie_title, e.scene_number, e.is_canonical, s.official_url
      FROM scene_equivalents e
      JOIN scene_equivalents self ON self.group_id = e.group_id AND self.scene_id = ?
      LEFT JOIN studios st ON st.id = e.studio_id
      LEFT JOIN scenes s ON s.id = e.scene_id
      WHERE e.scene_id != ?
      ORDER BY e.is_canonical DESC, e.date_iso ASC, e.scene_id ASC
    `).all(id, id);
  }
  return {
    ...base,
    cloud: cloud || base.cloud,
    cloud_task: cloudTaskView(task),
    description: row.description,
    actors,
    previews,
    equivalents,
    workbench_tasks: workbenchTasksForScene(id),
  };
}

let workbenchSceneCache = { mtimeMs: 0, byScene: new Map() };
function workbenchTasksForScene(sceneId) {
  if (!sceneId) return [];
  const file = path.join(ROOT, 'runs', 'twitter-match-current', 'results.json');
  try {
    const stat = fs.statSync(file);
    if (stat.mtimeMs !== workbenchSceneCache.mtimeMs) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const byScene = new Map();
      const addRef = (sid, task, role) => {
        if (!sid || !task?.task_id) return;
        let list = byScene.get(sid);
        if (!list) { list = []; byScene.set(sid, list); }
        if (!list.some(x => x.task_id === task.task_id)) {
          list.push({
            task_id: task.task_id,
            role,
            stage: task.stage || null,
            compilation: Boolean(task.compilation),
          });
        }
      };
      for (const t of parsed?.tasks || []) {
        if (t?.vlm?.matched_scene_id) addRef(t.vlm.matched_scene_id, t, 'vlm');
        if (t?.auto?.scene_id) addRef(t.auto.scene_id, t, 'auto');
        if (t?.best?.scene_id) addRef(t.best.scene_id, t, 'best');
        for (const seg of Array.isArray(t?.segments) ? t.segments : []) {
          if (seg?.match?.scene_id) addRef(seg.match.scene_id, t, 'segment');
        }
      }
      workbenchSceneCache = { mtimeMs: stat.mtimeMs, byScene };
    }
    return (workbenchSceneCache.byScene.get(sceneId) || []).slice(0, 6);
  } catch {
    return [];
  }
}

function studiosHandler() {
  return db.prepare(`SELECT id, name, scene_count, mike_scene_count FROM studios ORDER BY mike_scene_count DESC, scene_count DESC`).all();
}

function facetsHandler(search) {
  const scope = search.get('scope') === 'all' ? 'all' : DEFAULT_SCOPE;
  const where = baseWhere(scope, false);
  const params = [...where.params];
  const scopeSql = `SELECT id FROM scenes s WHERE ${where.clauses.join(' AND ')}`;
  const actors = db.prepare(`SELECT lower(a.name) AS key, MIN(a.name) AS name, COUNT(DISTINCT a.scene_id) AS n
    FROM scene_actors a WHERE a.scene_id IN (${scopeSql})
    GROUP BY lower(a.name) ORDER BY n DESC, name LIMIT 8000`).all(...params);
  const studios = db.prepare(`SELECT s.studio_id AS id, s.studio_name AS name, COUNT(*) AS n
    FROM scenes s WHERE ${where.clauses.join(' AND ')} GROUP BY s.studio_id ORDER BY n DESC`).all(...params);
  return { actors, studios };
}

function actorHandler(name, search) {
  ensureFreshCloudLinks();
  const scope = search.get('scope') === 'all' ? 'all' : DEFAULT_SCOPE;
  const page = positiveInt(search.get('page'), 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, positiveInt(search.get('page_size'), PAGE_SIZE));
  const cloudState = search.get('cloud_state') || '';
  const where = baseWhere(scope, false);
  where.clauses.push(`EXISTS (SELECT 1 FROM scene_actors a WHERE a.scene_id = s.id AND lower(a.name) = lower(?))`);
  where.params.push(name);
  addDataFilters(where, where.params, search);
  const countSql = `SELECT COUNT(*) AS n FROM scenes s WHERE ${where.clauses.join(' AND ')}`;
  const sql = `SELECT ${sceneColumns}, NULL AS snippet FROM scenes s
    WHERE ${where.clauses.join(' AND ')} ORDER BY ${orderClause(search.get('sort'), false)} LIMIT ? OFFSET ?`;
  const result = queryPagedScenes({ countSql, sql, baseParams: where.params, page, pageSize, cloudState });
  const coActors = db.prepare(`SELECT lower(a2.name) AS key, MIN(a2.name) AS name, COUNT(DISTINCT a2.scene_id) AS n
    FROM scene_actors a1 JOIN scene_actors a2 ON a1.scene_id = a2.scene_id
    WHERE lower(a1.name) = lower(?) AND a1.scene_id IN (SELECT id FROM scenes s WHERE ${where.clauses.join(' AND ')})
      AND lower(a2.name) != lower(?)
    GROUP BY lower(a2.name) ORDER BY n DESC, name LIMIT 24`).all(name, ...where.params, name);
  const uncataloged = page === 1 ? queryUncatalogedDriveFiles(name, 24) : [];
  return { name, ...result, page, page_size: pageSize, co_actors: coActors, scope, uncataloged_cloud: uncataloged };
}

function studioHandler(id, search) {
  ensureFreshCloudLinks();
  const page = positiveInt(search.get('page'), 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, positiveInt(search.get('page_size'), PAGE_SIZE));
  const scope = search.get('scope') === 'all' ? 'all' : DEFAULT_SCOPE;
  const cloudState = search.get('cloud_state') || '';
  const where = baseWhere(scope, false);
  where.clauses.push('s.studio_id = ?');
  where.params.push(id);
  addDataFilters(where, where.params, search);
  const countSql = `SELECT COUNT(*) AS n FROM scenes s WHERE ${where.clauses.join(' AND ')}`;
  const sql = `SELECT ${sceneColumns}, NULL AS snippet FROM scenes s
    WHERE ${where.clauses.join(' AND ')} ORDER BY ${orderClause(search.get('sort'), false)} LIMIT ? OFFSET ?`;
  const result = queryPagedScenes({ countSql, sql, baseParams: where.params, page, pageSize, cloudState });
  const studioName = db.prepare('SELECT name FROM studios WHERE id = ?').get(id)?.name || id;
  return { studio: id, studio_name: studioName, ...result, page, page_size: pageSize, scope };
}

function qualityHandler() {
  const rows = db.prepare(`SELECT studio_id, studio_name, COUNT(*) AS mike_scenes,
      SUM(CASE WHEN description_status = 'official' THEN 1 ELSE 0 END) AS official_descriptions,
      SUM(CASE WHEN description_status = 'auto_summary' THEN 1 ELSE 0 END) AS auto_summaries,
      SUM(CASE WHEN description_status = 'missing' THEN 1 ELSE 0 END) AS missing_descriptions,
      SUM(CASE WHEN is_valid_scene = 0 THEN 1 ELSE 0 END) AS invalid_scenes,
      SUM(CASE WHEN (gallery_count + COALESCE(json_array_length(remote_previews_json), 0)) >= 4 THEN 1 ELSE 0 END) AS previews_4plus,
      SUM(CASE WHEN (gallery_count + COALESCE(json_array_length(remote_previews_json), 0)) = 0 THEN 1 ELSE 0 END) AS no_preview,
      SUM(CASE WHEN trailer_url IS NOT NULL THEN 1 ELSE 0 END) AS trailers
    FROM scenes WHERE is_mike = 1 GROUP BY studio_id ORDER BY mike_scenes DESC`).all();
  const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(row => [row.key, row.value]));
  return { meta, studios: rows };
}

function mediaHandler(res, search) {
  const relative = String(search.get('path') || '');
  if (!relative.startsWith('data/previews/')) return fail(res, 400, 'invalid preview path');
  const absolute = path.resolve(ROOT, relative);
  if (!absolute.startsWith(PREVIEW_ROOT + path.sep)) return fail(res, 403, 'path outside preview root');
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return fail(res, 404, 'preview not found');
  const extension = path.extname(absolute).toLowerCase();
  const type = extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg';
  const stat = fs.statSync(absolute);
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': 'public, max-age=86400, immutable',
  });
  fs.createReadStream(absolute).pipe(res);
}

function cloudStatusHandler(search) {
  ensureFreshCloudLinks();
  const raw = String(search.get('ids') || '').trim();
  if (!raw) return { items: [] };
  const ids = [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))];
  if (ids.length > 100) {
    const error = new Error('too many ids (max 100)');
    error.status = 400;
    throw error;
  }
  return { items: ids.map(id => ({ id, cloud: cloudByScene.get(id) || null })) };
}

// POST endpoints are restricted to same-origin calls from the local page.
function localWriteAllowed(req) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (origin && origin !== `http://${HOST}:${PORT}`) return false;
  if (site && site !== 'same-origin') return false;
  return Boolean(origin || site);
}

function readJsonBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function clearCloudLink(sceneId) {
  cloudByScene.delete(sceneId);
  try { if (driveDb) clearSceneCloud(driveDb, sceneId); } catch { /* best effort */ }
  try { cloudDb?.prepare('DELETE FROM scene_cloud WHERE scene_id = ?').run(sceneId); } catch { /* best effort */ }
}

async function verifyHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  let body;
  try { body = await readJsonBody(req); } catch (error) { return fail(res, error.status || 400, error.message); }
  const sceneId = typeof body?.scene_id === 'string' ? body.scene_id : '';
  if (!sceneId) return fail(res, 400, 'scene_id required');
  let cloud = cloudByScene.get(sceneId);
  if (!cloud) {
    let task = null;
    try {
      task = await pollCloudTask(sceneId, true);
    } catch { /* best effort */ }
    cloud = cloudByScene.get(sceneId);
    if (!cloud && task && task.status === 'ready' && task.file_id) {
      const fileRow = (driveDb || cloudDb)?.prepare('SELECT * FROM cloud_files WHERE file_id = ?').get(task.file_id);
      if (fileRow) {
        cloud = {
          file_id: task.file_id,
          tier: 'complete',
          score: 100,
          source: 'download',
          updated_at: task.updated_at,
          evidence: { source: 'download', task_id: task.task_id, file_name: task.file_name },
          file: fileRow,
        };
        cloudByScene.set(sceneId, cloud);
      }
    }
    if (!cloud && task && (task.status === 'downloading' || task.status === 'queued' || task.status === 'rename_pending')) {
      return json(res, 200, { ok: true, in_progress: true, task: cloudTaskView(task) });
    }
  }
  if (!cloud) return fail(res, 404, '云盘未匹配到该场次文件，可使用“找片源”或先添加至云盘');
  let raw;
  try {
    raw = await readCli(['get', cloud.file_id, '--raw', '-F', 'json']);
  } catch (error) {
    if (error.code === 'FILE_NOT_FOUND') {
      clearCloudLink(sceneId);
      return json(res, 200, { ok: false, stale: true, reason: 'file_missing' });
    }
    return json(res, 200, { ok: false, error: error.code || 'CLI_FAILED', ...(isAuthError(error) ? { auth_required: true } : {}) });
  }
  const file = raw?.file || raw;
  const live = {
    name: typeof file?.name === 'string' ? file.name : null,
    size: Number(file?.size),
    duration: Number(file?.params?.duration ?? file?.duration),
    width: Number(file?.params?.width ?? file?.width),
    height: Number(file?.params?.height ?? file?.height),
  };
  const changed = ['duration', 'width', 'height'].some(key => {
    const before = Number(cloud.file[key]);
    const after = live[key];
    return Number.isFinite(before) && before > 0 && Number.isFinite(after) && after > 0 && before !== after;
  });
  if (changed) {
    clearCloudLink(sceneId);
    return json(res, 200, { ok: false, stale: true, reason: 'metadata_changed' });
  }
  const nowIso = new Date().toISOString();
  if (live.name && live.name !== cloud.file.name) {
    cloud.file.name = live.name;
    if (cloud.file.path) {
      cloud.file.path = cloud.file.path.replace(/[^/]+$/, live.name);
    }
    try {
      if (driveDb) {
        upsertCloudFile(driveDb, {
          file_id: cloud.file_id,
          name: live.name,
          path: cloud.file.path || live.name,
          size: Number.isFinite(live.size) && live.size > 0 ? live.size : cloud.file.size,
          verified_at: nowIso,
          updated_at: nowIso,
        });
        driveDb.prepare('UPDATE cloud_tasks SET file_name = ?, updated_at = ? WHERE file_id = ?')
          .run(live.name, nowIso, cloud.file_id);
      }
      cloudDb?.prepare('UPDATE cloud_files SET name = ?, path = ? WHERE file_id = ?')
        .run(live.name, cloud.file.path || live.name, cloud.file_id);
      cloudDb?.prepare('UPDATE cloud_tasks SET file_name = ?, updated_at = ? WHERE file_id = ?')
        .run(live.name, nowIso, cloud.file_id);
    } catch { /* best effort */ }
  }
  if (Number.isFinite(live.size) && live.size > 0 && live.size !== Number(cloud.file.size)) {
    cloud.file.size = live.size;
    try {
      if (driveDb) {
        driveDb.prepare('UPDATE cloud_files SET size = ?, verified_at = ?, updated_at = ? WHERE file_id = ?')
          .run(live.size, nowIso, nowIso, cloud.file_id);
      }
      cloudDb?.prepare('UPDATE cloud_files SET size = ? WHERE file_id = ?').run(live.size, cloud.file_id);
    } catch { /* best effort */ }
  }
  return json(res, 200, { ok: true, verified_at: nowIso, file: cloud.file });
}

const taskProgress = new Map();

function parseRuntimeSeconds(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return 0;
  return match[3]
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}

function sceneNumberFor(row) {
  const explicit = String(row.title || row.movie_title || '').match(/\b(?:scene|sc)\s*[.#:_-]*\s*(\d{1,3})\b/i)?.[1];
  if (explicit && Number(explicit) > 0) return Number(explicit);
  if (!row.movie_title) return null;
  const siblings = db.prepare(`
    SELECT id FROM scenes
    WHERE movie_title = ? AND is_valid_scene = 1
    ORDER BY COALESCE(date_iso, date_raw), id
  `).all(row.movie_title);
  const index = siblings.findIndex(item => item.id === row.id);
  return index >= 0 ? index + 1 : null;
}

function sceneForCloud(id) {
  const row = db.prepare(`SELECT ${sceneColumns} FROM scenes s WHERE s.id = ?`).get(id);
  if (!row) return null;
  let actors = [];
  try { actors = JSON.parse(row.actors_json || '[]'); } catch { actors = []; }
  if (!Array.isArray(actors)) actors = [];
  const roleRows = db.prepare('SELECT name, role FROM scene_actors WHERE scene_id = ? ORDER BY role, name').all(id);
  for (const item of roleRows) if (item.name && !actors.includes(item.name)) actors.push(item.name);
  const models = [...new Set(roleRows.filter(item => item.role === 'model').map(item => item.name).filter(Boolean))];
  const sceneNumber = sceneNumberFor(row);
  let equivalents = [];
  if (tableExists('scene_equivalents')) {
    const eqRows = db.prepare(`
      SELECT e.scene_id AS id, e.studio_id, COALESCE(st.name, e.studio_id) AS studio_name,
             e.title, e.movie_title, e.series, e.date_iso, e.runtime_seconds AS duration,
             e.scene_number, s.official_url
      FROM scene_equivalents e
      JOIN scene_equivalents self ON self.group_id = e.group_id AND self.scene_id = ?
      LEFT JOIN studios st ON st.id = e.studio_id
      LEFT JOIN scenes s ON s.id = e.scene_id
      WHERE e.scene_id != ?
      ORDER BY e.is_canonical DESC, e.date_iso ASC, e.scene_id ASC
    `).all(id, id);
    equivalents = eqRows.map(eq => ({
      ...eq,
      scene_number: eq.scene_number || sceneNumberFor(eq),
    }));
  }
  return {
    id: row.id,
    title: row.title,
    movie_title: row.movie_title,
    series: row.series,
    studio_name: row.studio_name,
    studio_id: row.studio_id,
    date_iso: row.date_iso,
    duration: Number(row.runtime_seconds) > 0 ? Number(row.runtime_seconds) : parseRuntimeSeconds(row.runtime),
    official_url: row.official_url || '',
    scene_number: sceneNumber,
    actors,
    female_actors: models.length ? femaleActors(models) : femaleActors(actors),
    equivalents,
  };
}

function searchInputFor(scene) {
  return { ...scene, actors: scene.female_actors?.length ? scene.female_actors : scene.actors };
}

function expectedArchiveName(scene, resolution, extension = '.mp4') {
  const ext = /^\.[a-z0-9]{1,8}$/i.test(extension) ? extension : '.mp4';
  return buildArchiveName({
    studio: scene.studio_name,
    title: scene.title,
    actors: scene.female_actors?.length ? scene.female_actors : femaleActors(scene.actors),
    date: scene.date_iso,
    resolution: resolution || null,
    extension: ext,
    isClip: false,
  });
}

function cloudEntryFromRow(row) {
  let evidence = null;
  try { evidence = JSON.parse(row.evidence_json); } catch { evidence = null; }
  return {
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
    },
  };
}

function loadCloudTask(sceneId) {
  try {
    if (driveDb) return loadDriveTask(driveDb, sceneId);
    if (cloudDb) return cloudDb.prepare('SELECT * FROM cloud_tasks WHERE scene_id = ?').get(sceneId) || null;
  } catch {
    return null;
  }
  return null;
}

function upsertCloudTask(row) {
  if (driveDb) {
    upsertDriveTask(driveDb, row);
  }
  if (cloudDb) {
    mirrorToLegacyCloudLinks(cloudDb, { cloudTask: row });
  }
}

function parseCollection(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function cloudTaskView(row) {
  if (!row) return null;
  return {
    scene_id: row.scene_id,
    task_id: row.task_id,
    status: row.status,
    info_hash: row.info_hash,
    file_id: row.file_id,
    file_name: row.file_name,
    expected_name: row.expected_name,
    auto_archive: row.auto_archive === 0 ? false : true,
    error_code: row.error_code,
    collection: parseCollection(row.collection_json || row.collection),
    created_at: row.created_at,
    updated_at: row.updated_at,
    progress: taskProgress.get(row.task_id) || null,
  };
}

function writeThroughCloudFile(fileRecord) {
  if (driveDb) {
    upsertCloudFile(driveDb, fileRecord);
  }
  if (cloudDb) {
    mirrorToLegacyCloudLinks(cloudDb, { cloudFile: fileRecord });
  }
}

function linkSceneToFile(sceneId, fileId, evidence) {
  const now = new Date().toISOString();
  const entry = {
    scene_id: sceneId,
    file_id: fileId,
    tier: 'complete',
    score: 100,
    evidence,
    source: 'download',
    updated_at: now,
  };
  if (driveDb) {
    upsertSceneCloud(driveDb, entry, { now });
    const row = driveDb.prepare(`
      SELECT sc.scene_id, sc.file_id, sc.tier, sc.score, sc.evidence_json, sc.source, sc.updated_at,
             f.name, f.path, f.size, f.duration, f.width, f.height
      FROM scene_cloud sc JOIN cloud_files f ON f.file_id = sc.file_id
      WHERE sc.scene_id = ?
    `).get(sceneId);
    if (row) cloudByScene.set(sceneId, cloudEntryFromRow(row));
    cloudMeta.scenes_matched = Number(driveDb.prepare('SELECT COUNT(*) AS n FROM scene_cloud').get().n);
  }
  if (cloudDb) {
    mirrorToLegacyCloudLinks(cloudDb, { sceneCloud: entry });
    if (!driveDb) {
      const row = cloudDb.prepare(`
        SELECT sc.scene_id, sc.file_id, sc.tier, sc.score, sc.evidence_json, sc.source, sc.updated_at,
               f.name, f.path, f.size, f.duration, f.width, f.height
        FROM scene_cloud sc JOIN cloud_files f ON f.file_id = sc.file_id
        WHERE sc.scene_id = ?
      `).get(sceneId);
      if (row) cloudByScene.set(sceneId, cloudEntryFromRow(row));
      cloudMeta.scenes_matched = Number(cloudDb.prepare('SELECT COUNT(*) AS n FROM scene_cloud').get().n);
    }
  }
}

function resolutionForTask(row) {
  const cached = sceneSearches.get(row.scene_id);
  const candidate = cached?.candidates.find(item => item.info_hash === row.info_hash);
  return candidate?.resolution || null;
}

async function finalizeCloudTask(row, raw) {
  const scene = sceneForCloud(row.scene_id);
  let fileId = raw?.file_id || row.file_id;
  const now = new Date().toISOString();
  const collection = parseCollection(row.collection_json);
  if (!scene || !fileId) {
    const failed = { ...row, status: 'failed', error_code: scene ? 'TASK_NO_FILE_ID' : 'SCENE_MISSING', updated_at: now };
    upsertCloudTask(failed);
    return failed;
  }
  let fileRaw;
  try {
    fileRaw = await downloads.getRaw(fileId);
  } catch (error) {
    const waiting = { ...row, status: 'downloading', file_id: fileId, error_code: null, updated_at: now };
    upsertCloudTask(waiting);
    return waiting;
  }
  let file = fileRaw?.file || fileRaw;
  if (collection && (isCloudFolder(file) || !/\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i.test(file?.name || ''))) {
    let target = null;
    try { target = await resolveCollectionFile(downloads, fileId, collection); }
    catch { target = null; }
    if (!target) {
      const failed = {
        ...row, status: 'failed', file_id: fileId, file_name: file?.name || null,
        error_code: 'COLLECTION_TARGET_MISSING', updated_at: now,
      };
      upsertCloudTask(failed);
      return failed;
    }
    fileId = target.id;
    file = target;
    try {
      const targetRaw = await downloads.getRaw(fileId);
      file = targetRaw?.file || file;
    } catch { /* list metadata is enough */ }
    fileRaw = { file };
  } else if (!collection && isCloudFolder(file)) {
    let target = null;
    try { target = await resolveSingleVideoInFolder(downloads, fileId); }
    catch { target = null; }
    if (target) {
      fileId = target.id;
      file = target;
      try {
        const targetRaw = await downloads.getRaw(fileId);
        file = targetRaw?.file || file;
      } catch { /* list metadata is enough */ }
      fileRaw = { file };
    }
  }
  const liveName = String(file?.name || raw?.file_name || row.file_name || '');
  const extension = path.extname(liveName) || '.mp4';
  const liveSize = Number(file?.size) || 0;
  const liveDuration = Number(file?.params?.duration ?? file?.duration) || 0;
  if (scene.duration > 0 && liveDuration > scene.duration * 1.8 && liveDuration >= 5400) {
    const failed = {
      ...row, status: 'failed', file_id: fileId, file_name: liveName,
      error_code: `MERGED_FULL_MOVIE:${liveDuration}s`,
      updated_at: now,
    };
    upsertCloudTask(failed);
    return failed;
  }
  if (!/^\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i.test(extension) || liveSize < 50 * 1024 ** 2) {
    const failed = {
      ...row, status: 'failed', file_id: fileId, file_name: liveName,
      error_code: liveSize < 50 * 1024 ** 2 ? `FILE_TOO_SMALL:${liveSize}` : 'NOT_VIDEO',
      updated_at: now,
    };
    upsertCloudTask(failed);
    return failed;
  }
  const liveHeight = Number(file?.params?.height ?? file?.height) || 0;
  const parsedLive = (() => { try { return parseName(liveName); } catch { return null; } })();
  const resolution = resolutionForTask(row) || parsedLive?.resolution
    || (liveHeight ? Math.min(liveHeight, 2160) : null);
  let expected = null;
  try { expected = expectedArchiveName(scene, resolution, extension); } catch { expected = null; }
  const target = expected || liveName;
  if (liveName && target && liveName !== target) {
    try {
      await downloads.rename(fileId, target);
    } catch (error) {
      const pending = {
        ...row, status: 'rename_pending', file_id: fileId, file_name: liveName,
        expected_name: target, error_code: error.code || 'RENAME_FAILED', updated_at: now,
      };
      upsertCloudTask(pending);
      return pending;
    }
  }
  let finalRaw;
  try { finalRaw = await downloads.getRaw(fileId); }
  catch { finalRaw = fileRaw; }
  const meta = finalRaw?.file || finalRaw;
  const finalName = String(meta?.name || target || liveName);
  if (target && finalName !== target) {
    const pending = {
      ...row, status: 'rename_pending', file_id: fileId, file_name: finalName,
      expected_name: target, error_code: 'RENAME_UNCONFIRMED', updated_at: now,
    };
    upsertCloudTask(pending);
    return pending;
  }
  let folderName = collection?.folder_name || CONFIG.cloud_add_folder_name;
  let finalParentId = meta?.parent_id || '';
  let finalPath = `${folderName}/${finalName}`;
  const duration = Number(meta?.params?.duration ?? meta?.duration) || 0;
  const width = Number(meta?.params?.width ?? meta?.width) || 0;
  const height = Number(meta?.params?.height ?? meta?.height) || 0;
  const size = Number(meta?.size) || 0;
  const parsed = (() => { try { return parseName(finalName, { parentName: folderName }); } catch { return null; } })();

  // Auto-archive to Actress/<PrimaryFemaleActor>/ when enabled (default true)
  const shouldArchive = row.auto_archive !== 0 && CONFIG.auto_archive !== false;
  const primaryActor = (scene.female_actors?.[0] || scene.actors?.[0] || '').replace(/[\\/:*?"<>|]/g, '').trim();
  if (shouldArchive && primaryActor && !collection) {
    try {
      const actressRootId = (driveDb && getDriveMeta(driveDb, 'actress_root_id')) || CONFIG.actress_root_id;
      if (actressRootId) {
        const actorFolderId = await ensureDownloadFolder({
          backend: downloads,
          name: primaryActor,
          rootId: actressRootId,
        });
        if (actorFolderId && actorFolderId !== finalParentId) {
          await downloads.move(fileId, actorFolderId);
          const verifyRaw = await downloads.getRaw(fileId);
          const verifyFile = verifyRaw?.file || verifyRaw;
          if (verifyFile?.parent_id === actorFolderId) {
            finalParentId = actorFolderId;
            folderName = primaryActor;
            finalPath = `Actress/${primaryActor}/${finalName}`;
            if (driveDb) {
              appendOpsLog(driveDb, {
                source: '8791',
                action: 'auto_archive',
                fileId,
                before: { parent_id: meta?.parent_id || '', name: finalName },
                after: { parent_id: actorFolderId, path: finalPath },
                readbackOk: true,
                now,
              });
            }
          }
        }
      }
      if ((scene.female_actors || []).length >= 2) {
        recordCoStarLink(scene.id, fileId, scene.female_actors);
      }
    } catch {
      // Non-fatal: file remains safely in 片库补全 with canonical name.
    }
  }

  writeThroughCloudFile({
    file_id: fileId,
    name: finalName,
    path: finalPath,
    parent_id: finalParentId,
    size,
    duration,
    width,
    height,
    parsed,
    trashed: 0,
    updated_at: now,
    verified_at: now,
  });
  linkSceneToFile(row.scene_id, fileId, {
    source: 'download', task_id: row.task_id, info_hash: row.info_hash,
    file_name: finalName, path: finalPath, size, duration, width, height,
    collection: Boolean(collection),
    naming_fallback: expected ? null : 'NAMING_MISSING_EVIDENCE',
  });
  // Best-effort: link other split-scene videos in the same collection folder to sibling scenes
  if (collection && Number(collection.video_count) > 1 && meta?.parent_id && scene.movie_title) {
    try {
      const folderEntries = await downloads.list(meta.parent_id);
      const entryList = Array.isArray(folderEntries) ? folderEntries : (folderEntries?.files || []);
      const siblingVideos = entryList.filter(item =>
        item?.id && item.id !== fileId && /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i.test(item.name || '')
      ).map(item => ({
        id: item.id,
        name: item.name,
        path: `${folderName}/${item.name}`,
        size_bytes: Number(item.size) || 0,
        duration: Number(item.params?.duration ?? item.duration) || 0,
        width: Number(item.params?.width ?? item.width) || 0,
        height: Number(item.params?.height ?? item.height) || 0,
      }));
      if (siblingVideos.length) {
        const siblingIds = db.prepare('SELECT id FROM scenes WHERE movie_title = ? AND id != ? AND is_valid_scene = 1')
          .all(scene.movie_title, row.scene_id).map(r => r.id);
        for (const sibId of siblingIds) {
          if (cloudByScene.has(sibId)) continue;
          const sibScene = sceneForCloud(sibId);
          if (!sibScene) continue;
          const sibMap = mapCollectionTarget(sibScene, siblingVideos);
          if (!sibMap.target_file || !['high', 'medium'].includes(sibMap.confidence)) continue;
          const matchedFile = siblingVideos.find(v => v.name === sibMap.target_file);
          if (!matchedFile) continue;
          if (sibScene.duration > 0 && matchedFile.duration > sibScene.duration * 1.8 && matchedFile.duration >= 5400) continue;
          writeThroughCloudFile({
            file_id: matchedFile.id,
            name: matchedFile.name,
            path: matchedFile.path,
            parent_id: meta.parent_id,
            size: matchedFile.size_bytes,
            duration: matchedFile.duration,
            width: matchedFile.width,
            height: matchedFile.height,
            parsed: {},
            trashed: 0,
            updated_at: now,
          });
          linkSceneToFile(sibId, matchedFile.id, {
            source: 'collection_sibling', parent_task_id: row.task_id, info_hash: row.info_hash,
            file_name: matchedFile.name, matched_by: sibMap.matched_by,
          });
        }
      }
    } catch { /* best-effort sibling linking */ }
  }
  const ready = {
    ...row, status: 'ready', file_id: fileId, file_name: finalName,
    expected_name: target || finalName, error_code: null, updated_at: now,
  };
  upsertCloudTask(ready);
  return ready;
}

async function pollCloudTask(sceneId, force = false) {
  let row = loadCloudTask(sceneId);
  const canRetryFolder = row?.status === 'failed'
    && Boolean(row.file_id)
    && (String(row.error_code || '').startsWith('FILE_TOO_SMALL:0')
      || (force && row.error_code === 'TASK_TIMEOUT'));
  if (!row || row.status === 'ready' || (row.status === 'failed' && !canRetryFolder)) return row;
  const now = Date.now();
  const last = taskPollAt.get(row.task_id) || 0;
  if (!force && (now - last < TASK_POLL_INTERVAL)) return row;
  taskPollAt.set(row.task_id, now);
  const created = Date.parse(row.created_at);
  if (Number.isFinite(created) && now - created > TASK_TIMEOUT) {
    if (row.file_id) {
      try {
        const fileRaw = await downloads.getRaw(row.file_id);
        const file = fileRaw?.file || fileRaw;
        const size = Number(file?.size) || 0;
        if (size > 50 * 1024 ** 2) {
          return await finalizeCloudTask(row, { file_id: row.file_id, file_name: file.name });
        }
        if (isCloudFolder(file)) {
          const collection = parseCollection(row.collection_json);
          const inner = collection
            ? await resolveCollectionFile(downloads, row.file_id, collection)
            : await resolveSingleVideoInFolder(downloads, row.file_id);
          if (inner) {
            return await finalizeCloudTask(row, { file_id: inner.id, file_name: inner.name });
          }
        }
      } catch { /* fall through to timeout */ }
    }
    row = { ...row, status: 'failed', error_code: 'TASK_TIMEOUT', updated_at: new Date().toISOString() };
    upsertCloudTask(row);
    return row;
  }
  let raw;
  try {
    raw = await downloads.taskGet(row.task_id);
  } catch (error) {
    if (row.file_id) {
      try {
        const fileRaw = await downloads.getRaw(row.file_id);
        const file = fileRaw?.file || fileRaw;
        const size = Number(file?.size) || 0;
        if (size > 50 * 1024 ** 2) {
          return await finalizeCloudTask(row, { file_id: row.file_id, file_name: file.name });
        }
        if (isCloudFolder(file)) {
          const inner = await resolveSingleVideoInFolder(downloads, row.file_id);
          if (inner) {
            return await finalizeCloudTask(row, { file_id: inner.id, file_name: inner.name });
          }
        }
      } catch { /* file really not ready */ }
    }
    taskProgress.set(row.task_id, { error: error.code || 'CLI_FAILED' });
    return row;
  }
  const statusText = String(raw?.status || '');
  taskProgress.set(row.task_id, { progress: raw?.progress || null, message: raw?.message || null });
  if (/complete/i.test(statusText)) return finalizeCloudTask(row, raw);
  if (row.collection_json && /saving/i.test(String(raw?.message || ''))
    && Number.parseFloat(String(raw?.progress || '0')) >= 99) {
    try {
      const collection = parseCollection(row.collection_json);
      const target = collection ? await resolveCollectionFile(downloads, raw?.file_id || row.file_id, collection) : null;
      const targetMeta = target ? await downloads.getRaw(target.id).catch(() => null) : null;
      const targetFile = targetMeta?.file || targetMeta;
      const actualSize = Number(targetFile?.size) || 0;
      const expectedSize = Number(collection?.target_size) || 0;
      if (target && actualSize > 0 && (!expectedSize || actualSize >= expectedSize * 0.95)) {
        return finalizeCloudTask(row, raw);
      }
    } catch {
      // Keep waiting; the task may still be writing files.
    }
  }
  if (/error|fail/i.test(statusText)) {
    row = {
      ...row, status: 'failed',
      error_code: String(raw?.message || raw?.error_code || 'TASK_ERROR').slice(0, 160),
      updated_at: new Date().toISOString(),
    };
    upsertCloudTask(row);
    return row;
  }
  row = {
    ...row, status: 'downloading',
    file_id: raw?.file_id || row.file_id,
    file_name: raw?.file_name || row.file_name,
    updated_at: new Date().toISOString(),
  };
  upsertCloudTask(row);
  return row;
}

function recordCoStarLink(sceneId, fileId, actors) {
  try {
    fs.mkdirSync(CO_STAR_DIR, { recursive: true });
    const canonicalPath = path.join(CO_STAR_DIR, 'co-star-links.json');
    let payload = { plan_id: 'live-8791', generated_at_utc: new Date().toISOString(), links: [] };
    if (fs.existsSync(canonicalPath)) {
      payload = JSON.parse(fs.readFileSync(canonicalPath, 'utf8'));
    } else {
      const existing = fs.readdirSync(CO_STAR_DIR).filter(f => /^co-star-links.*\.json$/i.test(f)).sort().pop();
      if (existing) payload = JSON.parse(fs.readFileSync(path.join(CO_STAR_DIR, existing), 'utf8'));
    }
    const links = Array.isArray(payload.links) ? payload.links : [];
    if (!links.some(item => item.source_file_id === fileId || (sceneId && item.scene_id === sceneId))) {
      links.push({ scene_id: sceneId, source_file_id: fileId, actors: [...new Set(actors)] });
      payload.links = links;
      payload.generated_at_utc = new Date().toISOString();
      fs.writeFileSync(canonicalPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    }
  } catch { /* best effort */ }
}

async function cloudSearchHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  let body;
  try { body = await readJsonBody(req); } catch (error) { return fail(res, error.status || 400, error.message); }
  const sceneId = typeof body?.scene_id === 'string' ? body.scene_id : '';
  if (!sceneId) return fail(res, 400, 'scene_id required');
  const scene = sceneForCloud(sceneId);
  if (!scene) return fail(res, 404, 'scene not found');
  const existing = cloudByScene.get(sceneId);
  const upgrade = body?.upgrade === true;
  if (existing?.tier === 'complete' && !upgrade) {
    return json(res, 200, { scene_id: sceneId, already_matched: existing, queries: [], raw_count: 0, candidates: [] });
  }
  const providers = [CONFIG.magnet.primary, ...(CONFIG.magnet.fallbacks || [])].filter(Boolean);
  try {
    const result = await searchScene(searchInputFor(scene), { providers, mergeProviders: true });
    const currentHeight = Number(existing?.file?.height) || 0;
    const rankedCandidates = rankOptimalSource(scene, result.candidates);
    const candidates = rankedCandidates.map(candidate => ({
      ...candidate,
      current_height: currentHeight || null,
      higher_resolution: Boolean(currentHeight && candidate.resolution > currentHeight),
      same_resolution: Boolean(currentHeight && candidate.resolution === currentHeight),
      lower_resolution: Boolean(currentHeight && candidate.resolution && candidate.resolution < currentHeight),
    }));
    sceneSearches.set(sceneId, { at: Date.now(), scene, candidates });
    return json(res, 200, {
      scene_id: sceneId, ...result, candidates,
      upgrade,
      current_file: existing?.file ? {
        file_id: existing.file.file_id || existing.file.id || null,
        name: existing.file.name || null,
        height: currentHeight || null,
        size: Number(existing.file.size) || null,
      } : null,
    });
  } catch (error) {
    return json(res, 502, { error: 'SOURCE_UNAVAILABLE', detail: error.code || null });
  }
}

async function cloudAddHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  const activeDb = driveDb || cloudDb;
  if (!activeDb) return fail(res, 503, 'cloud index unavailable');
  let body;
  try { body = await readJsonBody(req); } catch (error) { return fail(res, error.status || 400, error.message); }
  const sceneId = typeof body?.scene_id === 'string' ? body.scene_id : '';
  const infoHash = typeof body?.info_hash === 'string' ? body.info_hash.toLowerCase() : '';
  if (!sceneId || !/^[a-f0-9]{40}$/.test(infoHash)) return fail(res, 400, 'scene_id and info_hash required');
  const scene = sceneForCloud(sceneId);
  if (!scene) return fail(res, 404, 'scene not found');
  const upgrade = body?.upgrade === true;
  const autoArchive = body?.auto_archive === false ? 0 : 1;
  const existingScene = cloudByScene.get(sceneId);
  if (existingScene?.tier === 'complete' && !upgrade) return json(res, 200, { ok: true, already_matched: true });

  const active = activeDb.prepare(`SELECT * FROM cloud_tasks
    WHERE info_hash = ? AND status IN ('queued','downloading','rename_pending','ready') LIMIT 1`).get(infoHash);
  if (active) {
    if (active.scene_id !== sceneId && active.status === 'ready' && active.file_id) {
      linkSceneToFile(sceneId, active.file_id, {
        source: 'download', task_id: active.task_id, info_hash: active.info_hash,
        file_name: active.file_name, duplicate_of: active.scene_id,
      });
    }
    return json(res, 200, { ok: true, existing: true, task: cloudTaskView(active), cloud: cloudByScene.get(sceneId) || null });
  }

  let cached = sceneSearches.get(sceneId);
  const candidateFor = value => value?.candidates.find(item => item.info_hash === infoHash) || null;
  if (!cached || Date.now() - cached.at > SEARCH_CACHE_TTL || !candidateFor(cached)) {
    const providers = [CONFIG.magnet.primary, ...(CONFIG.magnet.fallbacks || [])].filter(Boolean);
    try {
      const result = await searchScene(searchInputFor(scene), { providers, mergeProviders: true });
      cached = { at: Date.now(), scene, candidates: result.candidates };
      sceneSearches.set(sceneId, cached);
    } catch (error) {
      return json(res, 502, { error: 'SOURCE_UNAVAILABLE', detail: error.code || null });
    }
  }
  const candidate = candidateFor(cached);
  if (!candidate) return fail(res, 400, 'candidate not found; search again');
  if (candidate.is_merged_full_movie || candidate.collection?.is_merged_full_movie || candidate.collection?.confidence === 'rejected') {
    return fail(res, 409, 'candidate is a merged full-movie file, not split scenes');
  }
  if (upgrade && existingScene?.tier === 'complete') {
    const currentHeight = Number(existingScene.file?.height) || 0;
    if (currentHeight && candidate.resolution && candidate.resolution < currentHeight) {
      return fail(res, 409, 'candidate is lower resolution than the current cloud file');
    }
  }

  const folderName = CONFIG.cloud_add_folder_name || '片库补全';
  let folderId;
  try {
    const stored = activeDb.prepare("SELECT value FROM meta WHERE key = 'download_folder_id'").get();
    folderId = stored?.value || await ensureDownloadFolder({ backend: downloads, name: folderName });
    if (driveDb) setDriveMeta(driveDb, 'download_folder_id', folderId);
    cloudDb?.prepare("INSERT INTO meta (key, value) VALUES ('download_folder_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(folderId);
  } catch (error) {
    if (isAuthError(error)) {
      return json(res, 401, { ok: false, error: error.code || 'UNAUTHENTICATED', auth_required: true });
    }
    return json(res, 502, { error: 'FOLDER_UNAVAILABLE', detail: error.code || null });
  }

  let expectedName = null;
  try { expectedName = expectedArchiveName(scene, candidate.resolution, '.mp4'); } catch { expectedName = null; }
  const collection = candidate.kind === 'collection' ? candidate.collection || null : null;
  if (collection && !collection.target_file) {
    return json(res, 409, { error: 'COLLECTION_TARGET_MISSING' });
  }
  let created;
  try {
    created = await downloads.taskAdd(candidate.magnet, folderId);
  } catch (error) {
    if (isAuthError(error)) {
      return json(res, 401, { ok: false, error: error.code || 'UNAUTHENTICATED', auth_required: true });
    }
    return json(res, 502, { error: 'TASK_ADD_FAILED', detail: error.code || null });
  }
  const taskId = created?.id || created?.task?.id || created?.task_id;
  if (!taskId) return json(res, 502, { error: 'TASK_ID_MISSING' });
  const now = new Date().toISOString();
  const row = {
    scene_id: sceneId, task_id: taskId, status: 'queued', magnet: candidate.magnet,
    info_hash: candidate.info_hash, file_id: null, file_name: null,
    expected_name: expectedName, auto_archive: autoArchive, error_code: null, created_at: now, updated_at: now,
    collection: collection ? {
      target_file: collection.target_file,
      target_path: collection.target_path || null,
      target_size: collection.target_size || null,
      folder_name: collection.target_path?.split('/')[0] || null,
      confidence: collection.confidence || 'unknown',
      matched_by: collection.matched_by || null,
      scene_number: collection.scene_number ?? null,
      video_count: collection.video_count ?? null,
      total_files: collection.total_files ?? collection.files?.length ?? null,
    } : null,
  };
  upsertCloudTask(row);
  if (driveDb) {
    appendOpsLog(driveDb, {
      source: '8791',
      action: 'cloud_add',
      fileId: null,
      after: { scene_id: sceneId, task_id: taskId, info_hash: candidate.info_hash, expected_name: expectedName },
      readbackOk: true,
      now,
    });
  }
  return json(res, 200, {
    ok: true,
    task: cloudTaskView(row),
    candidate: { ...candidate, magnet: undefined },
  });
}

async function cloudTaskHandler(search, res) {
  const sceneId = String(search.get('scene_id') || '');
  if (!sceneId) return fail(res, 400, 'scene_id required');
  if (!driveDb && !cloudDb) return fail(res, 503, 'cloud index unavailable');
  const force = search.get('force') === '1';
  const row = await pollCloudTask(sceneId, force);
  if (!row) return fail(res, 404, 'task not found');
  return json(res, 200, { task: cloudTaskView(row), cloud: cloudByScene.get(sceneId) || null });
}

function cloudWatchListHandler() {
  ensureFreshCloudLinks();
  if (!driveDb) return { items: [] };
  const subs = listWatchSubscriptions(driveDb, { status: null });
  const stmt = db.prepare(`
    SELECT s.id, s.title, s.studio_id, s.studio_name, s.date_iso, s.cover_path, s.poster_url
    FROM scenes s WHERE s.id = ?
  `);
  const rank = { active: 0, queued: 1, satisfied: 2, fulfilled: 2, cancelled: 3 };
  const items = subs.map(sub => {
    const sc = stmt.get(sub.scene_id) || null;
    const cloud = cloudByScene.get(sub.scene_id) || null;
    return {
      ...sub,
      scene_title: sc?.title || sub.scene_id,
      studio_id: sc?.studio_id || null,
      studio_name: sc?.studio_name || sc?.studio_id || null,
      date_iso: sc?.date_iso || null,
      cover_path: sc?.cover_path || null,
      poster_url: sc?.poster_url || null,
      cloud,
    };
  });
  items.sort((a, b) => {
    const ra = rank[a.status] ?? 9;
    const rb = rank[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
  return { items };
}

async function cloudWatchPostHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  if (!driveDb) return fail(res, 503, 'drive-state unavailable');
  let body;
  try { body = await readJsonBody(req); } catch (error) { return fail(res, error.status || 400, error.message); }
  const sceneId = typeof body?.scene_id === 'string' ? body.scene_id : '';
  if (!sceneId) return fail(res, 400, 'scene_id required');
  const action = body?.action === 'remove' ? 'remove' : 'add';
  const minHeight = Number(body?.min_height) || 1080;
  const mode = body?.mode === 'upgrade' ? 'upgrade' : 'missing';
  const sub = upsertWatchSubscription(driveDb, {
    scene_id: sceneId,
    min_height: minHeight,
    mode,
    status: action === 'remove' ? 'cancelled' : 'active',
  });
  return json(res, 200, { ok: true, subscription: sub });
}

async function cloudPlayHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  let body;
  try { body = await readJsonBody(req); } catch (error) { return fail(res, error.status || 400, error.message); }
  const sceneId = typeof body?.scene_id === 'string' ? body.scene_id : '';
  const directFileId = typeof body?.file_id === 'string' ? body.file_id.trim() : '';
  if (!sceneId && !directFileId) return fail(res, 400, 'scene_id or file_id required');
  let fileId = null;
  if (sceneId) {
    fileId = cloudByScene.get(sceneId)?.file_id || null;
    if (!fileId) {
      const task = loadCloudTask(sceneId);
      if (task?.status === 'ready') fileId = task.file_id;
    }
  } else if (directFileId && driveDb) {
    const row = driveDb.prepare('SELECT file_id FROM cloud_files WHERE file_id = ? AND trashed = 0').get(directFileId);
    if (row?.file_id) fileId = row.file_id;
  }
  if (!fileId) return fail(res, 404, 'no playable cloud file');
  if (!fs.existsSync(CONFIG.potplayer_exe)) return fail(res, 500, 'PotPlayer not found');
  let raw;
  try {
    raw = await readCli(['get', fileId, '--url-type', 'play', '-F', 'json']);
  } catch (error) {
    return json(res, 200, { ok: false, error: error.code || 'CLI_FAILED', ...(isAuthError(error) ? { auth_required: true } : {}) });
  }
  const playUrl = raw?.play_url || raw?.file?.play_url;
  if (typeof playUrl !== 'string' || !/^https?:\/\//i.test(playUrl)) {
    return json(res, 200, { ok: false, error: 'PLAY_URL_MISSING' });
  }
  const playFileName = raw?.name || raw?.file?.name || 'video.mp4';
  const playTarget = await resolvePlayTarget({ root: ROOT, playUrl, filename: playFileName });
  const launch = buildPlayerLaunch({
    player: playTarget.player,
    targetUrl: playTarget.targetUrl,
    filename: playFileName,
    potplayerExe: CONFIG.potplayer_exe,
  });
  if (!launch.ok) return fail(res, 500, launch.error);
  const child = spawn(launch.exe, launch.args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  // The signed play URL is intentionally never returned or logged.
  return json(res, 200, { ok: true, proxied: playTarget.proxied, threads: playTarget.threads, player: playTarget.player });
}

const syncState = {
  status: 'idle',
  stage: '',
  pct: 0,
  detail: '',
  logs: [],
  heartbeat_at: null,
  started_at: null,
  finished_at: null,
  last_result: null,
  error: null,
};

function pushSyncLog(line) {
  const s = String(line || '').trim();
  if (!s) return;
  syncState.logs.push(s.slice(0, 240));
  if (syncState.logs.length > 60) syncState.logs.splice(0, syncState.logs.length - 60);
  syncState.heartbeat_at = new Date().toISOString();
}

function spawnAsync(command, args, { cwd = ROOT, env = process.env, onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    const flushLines = chunk => {
      lineBuf += chunk;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || '';
      for (const l of parts) {
        if (typeof onLine === 'function') onLine(l);
      }
    };
    child.stdout.on('data', d => {
      const s = d.toString();
      stdout += s;
      flushLines(s);
    });
    child.stderr.on('data', d => {
      const s = d.toString();
      stderr += s;
      flushLines(s);
    });
    child.on('close', code => {
      if (lineBuf && typeof onLine === 'function') onLine(lineBuf);
      if (code === 0) resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      else reject(new Error(`${command} ${args[0] || ''} exit ${code}: ${(stderr || stdout).slice(-600)}`));
    });
    child.on('error', reject);
  });
}

async function runCatalogSyncPipeline({ pages = 1, studios = '', force = false } = {}) {
  if (syncState.status === 'running') {
    const err = new Error('SYNC_IN_PROGRESS');
    err.code = 'SYNC_IN_PROGRESS';
    throw err;
  }
  syncState.status = 'running';
  syncState.stage = 'fetching_latest';
  syncState.pct = 4;
  syncState.detail = '正在启动全厂牌增量拉取…';
  syncState.logs = [];
  syncState.started_at = new Date().toISOString();
  syncState.heartbeat_at = syncState.started_at;
  syncState.finished_at = null;
  syncState.error = null;
  try {
    const python = resolvePythonExecutable({ requiredModules: ['bs4', 'PIL'] });
    const fetchArgs = ['-I', path.join(ROOT, 'scripts', 'fetch_latest_scenes.py'), '--pages', String(pages), '--json'];
    if (studios) fetchArgs.push('--studios', studios);
    let fetchLineCount = 0;
    const fetchRes = await spawnAsync(python, fetchArgs, {
      onLine: line => {
        const clean = line.trim();
        if (!clean || clean.startsWith('{')) return;
        pushSyncLog(clean);
        fetchLineCount += 1;
        syncState.pct = Math.min(44, 6 + fetchLineCount * 3);
        syncState.detail = clean.slice(0, 80);
      },
    });
    let fetchSummary = {};
    try {
      const jsonStart = fetchRes.stdout.lastIndexOf('{');
      if (jsonStart >= 0) fetchSummary = JSON.parse(fetchRes.stdout.slice(jsonStart));
    } catch { fetchSummary = { raw: fetchRes.stdout }; }

    const newScenes = Number(fetchSummary.new_scenes || 0);
    const downloadedPreviews = Number(fetchSummary.downloaded_previews || 0);
    const updatedDates = Number(fetchSummary.updated_dates || 0);
    const healed = Number(fetchSummary.healed || 0);
    const hasChanges = (newScenes + downloadedPreviews + updatedDates + healed) > 0;

    let reloadInfo = null;
    let skippedIndexRebuild = false;
    if (!hasChanges && !force && fs.existsSync(EXPLORER)) {
      skippedIndexRebuild = true;
      pushSyncLog('全厂牌检查完成：0 新增 / 0 剧照 / 0 日期补全 / 0 自愈，跳过索引重建');
    } else {
      syncState.stage = 'refreshing_explorer_index';
      syncState.pct = 46;
      syncState.detail = '正在重建检索索引与等价片源映射…';
      syncState.heartbeat_at = new Date().toISOString();
      await spawnAsync(process.execPath, [path.join(ROOT, 'scripts', 'refresh-catalog-explorer.mjs'), '--stage'], {
        env: { ...process.env, PYTHON: python, EXPLORER_STAGE: '1' },
        onLine: line => {
          pushSyncLog(line);
          const m = /\[STAGE\s+(\d+)\/(\d+)\]\s*(.+)/.exec(line);
          if (m) {
            const cur = Number(m[1]);
            const tot = Math.max(1, Number(m[2]));
            syncState.pct = Math.min(86, 46 + Math.round(((cur - 0.4) / tot) * 40));
            syncState.detail = `索引子步骤 ${cur}/${tot}：${m[3].trim()}`;
          }
        },
      });

      syncState.stage = 'hot_reloading_db';
      syncState.pct = 89;
      syncState.detail = '正在原子热切换 explorer.sqlite…';
      syncState.heartbeat_at = new Date().toISOString();
      reloadInfo = reloadExplorerDb();
      pushSyncLog(`热切换完成 (equivalents=${reloadInfo.equivalents})`);

      const vecScript = path.join(ROOT, 'scripts', 'update_visual_index_incremental.py');
      if (newScenes > 0 && fs.existsSync(vecScript)) {
        syncState.stage = 'updating_visual_index';
        syncState.pct = 94;
        syncState.detail = `正在为 ${newScenes} 部新片追加视觉向量…`;
        syncState.heartbeat_at = new Date().toISOString();
        const visionPython = process.env.VISION_PYTHON || path.join(
          ROOT, '.venv-vision', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
        );
        const pyExe = fs.existsSync(visionPython) ? visionPython : python;
        try {
          await spawnAsync(pyExe, ['-I', vecScript], { onLine: line => pushSyncLog(line) });
        } catch (vecErr) {
          pushSyncLog(`[warn] 增量向量更新跳过: ${vecErr.message}`);
          console.warn(`[sync-latest] 增量向量更新跳过: ${vecErr.message}`);
        }
      }
    }

    syncState.status = 'done';
    syncState.stage = 'completed';
    syncState.pct = 100;
    syncState.detail = skippedIndexRebuild
      ? '全厂牌检查完成：暂无新片或变更（已跳过索引重建）'
      : `同步完成：新增 ${newScenes} 部`;
    syncState.finished_at = new Date().toISOString();
    syncState.heartbeat_at = syncState.finished_at;
    syncState.last_result = {
      ok: true,
      new_scenes: newScenes,
      downloaded_previews: downloadedPreviews,
      updated_dates: updatedDates,
      healed,
      skipped_index_rebuild: skippedIndexRebuild,
      by_studio: fetchSummary.by_studio || {},
      reload: reloadInfo,
      finished_at: syncState.finished_at,
    };
    return syncState.last_result;
  } catch (error) {
    syncState.status = 'error';
    syncState.stage = 'failed';
    syncState.detail = error.message;
    syncState.finished_at = new Date().toISOString();
    syncState.heartbeat_at = syncState.finished_at;
    syncState.error = error.message;
    pushSyncLog(`[ERROR] ${error.message}`);
    throw error;
  }
}

async function catalogSyncLatestHandler(req, res) {
  if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
  if (syncState.status === 'running') return json(res, 409, { ok: false, error: 'SYNC_IN_PROGRESS', sync: syncState });
  let body = {};
  try { body = await readJsonBody(req); } catch { body = {}; }
  const pages = Math.max(1, Math.min(5, Number(body?.pages || 1) || 1));
  const studios = typeof body?.studios === 'string' ? body.studios : '';
  const force = body?.force === true;
  const asyncMode = body?.async === true;

  if (asyncMode) {
    runCatalogSyncPipeline({ pages, studios, force }).catch(err => {
      console.error('[sync-latest async]', err.message);
    });
    return json(res, 202, { ok: true, accepted: true, sync: syncState });
  }
  try {
    const result = await runCatalogSyncPipeline({ pages, studios, force });
    return json(res, 200, result);
  } catch (error) {
    return json(res, 500, { ok: false, error: error.message, sync: syncState });
  }
}

let pollerBusy = false;
async function runBackgroundPollerTick() {
  if (pollerBusy || !driveDb) return;
  pollerBusy = true;
  try {
    const pending = listPendingCloudTasks(driveDb);
    for (const row of pending) {
      try { await pollCloudTask(row.scene_id, false); } catch { /* keep going */ }
    }
    const subs = listWatchSubscriptions(driveDb, { status: 'active' });
    const nowMs = Date.now();
    let checkedThisTick = 0;
    for (const sub of subs) {
      if (checkedThisTick >= 1) break;
      const last = sub.last_checked_at ? Date.parse(sub.last_checked_at) : 0;
      if (last && nowMs - last < WATCH_CHECK_INTERVAL_MS) continue;
      checkedThisTick += 1;
      const existing = cloudByScene.get(sub.scene_id);
      if (existing?.tier === 'complete' && Number(existing.file?.height || 0) >= sub.min_height) {
        upsertWatchSubscription(driveDb, { ...sub, status: 'satisfied', last_checked_at: new Date().toISOString() });
        continue;
      }
      const scene = sceneForCloud(sub.scene_id);
      if (!scene) continue;
      upsertWatchSubscription(driveDb, { ...sub, last_checked_at: new Date().toISOString() });
      try {
        const providers = [CONFIG.magnet.primary, ...(CONFIG.magnet.fallbacks || [])].filter(Boolean);
        const searchRes = await searchScene(searchInputFor(scene), { providers, mergeProviders: true });
        const best = (searchRes.candidates || []).find(c => !c.is_merged_full_movie
          && (!c.collection || c.collection.target_file)
          && (!sub.min_height || !c.resolution || c.resolution >= sub.min_height));
        if (best) {
          const folderName = CONFIG.cloud_add_folder_name || '片库补全';
          const folderId = getDriveMeta(driveDb, 'download_folder_id')
            || await ensureDownloadFolder({ backend: downloads, name: folderName });
          const created = await downloads.taskAdd(best.magnet, folderId);
          const taskId = created?.id || created?.task?.id || created?.task_id;
          if (taskId) {
            const now = new Date().toISOString();
            upsertCloudTask({
              scene_id: sub.scene_id,
              task_id: taskId,
              status: 'queued',
              magnet: best.magnet,
              info_hash: best.info_hash,
              expected_name: expectedArchiveName(scene, best.resolution, '.mp4'),
              auto_archive: 1,
              created_at: now,
              updated_at: now,
              collection: best.kind === 'collection' ? best.collection : null,
            });
            upsertWatchSubscription(driveDb, { ...sub, status: 'queued', last_checked_at: now });
          }
        }
      } catch { /* retry next watch window */ }
    }
  } finally {
    pollerBusy = false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(url.pathname);
    if (handleUiPrefsRequest(ROOT, req, res, pathname, { port: server.address()?.port || PORT })) return;
    if (await handlePikPakAuthRoutes(req, res, pathname, { localWriteAllowed })) return;
    if (req.method === 'POST') {
      if (pathname === '/api/cloud/verify') return await verifyHandler(req, res);
      if (pathname === '/api/cloud/search') return await cloudSearchHandler(req, res);
      if (pathname === '/api/cloud/add') return await cloudAddHandler(req, res);
      if (pathname === '/api/cloud/play') return await cloudPlayHandler(req, res);
      if (pathname === '/api/cloud/watch') return await cloudWatchPostHandler(req, res);
      if (pathname === '/api/cloud/reload-index') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        loadCloudLinks();
        return json(res, 200, { ok: true, cloud_links: cloudMeta });
      }
      if (pathname === '/api/ensure-services') {
        if (!localWriteAllowed(req)) return fail(res, 403, 'local same-origin request required');
        let body = {};
        try { body = await readJsonBody(req); } catch { body = {}; }
        const targets = Array.isArray(body?.targets) ? body.targets : [8790, 8792, 8793];
        const services = await ensureWorkspaceServices({ root: ROOT, targets });
        return json(res, 200, { ok: true, services });
      }
      if (pathname === '/api/catalog/sync-latest') return await catalogSyncLatestHandler(req, res);
      return fail(res, 405, 'method not allowed');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
    if (serveSharedAsset(ROOT, pathname, res)) return;
    if (pathname === '/' || pathname === '/index.html') {
      return text(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), 'text/html; charset=utf-8');
    }
    if (pathname === '/app.js') return text(res, 200, fs.readFileSync(path.join(PUBLIC, 'app.js')), 'application/javascript; charset=utf-8');
    if (pathname === '/style.css') return text(res, 200, fs.readFileSync(path.join(PUBLIC, 'style.css')), 'text/css; charset=utf-8');
    if (pathname === '/api/search') return sendJsonCompressed(req, res, 200, searchHandler(url.searchParams));
    if (pathname === '/api/facets') return sendJsonCompressed(req, res, 200, facetsHandler(url.searchParams));
    if (pathname === '/api/studios') return json(res, 200, studiosHandler());
    if (pathname === '/api/quality') return json(res, 200, qualityHandler());
    if (pathname === '/api/scene') {
      const scene = await sceneHandler(url.searchParams.get('id') || '');
      return scene ? json(res, 200, scene) : fail(res, 404, 'scene not found');
    }
    if (pathname === '/api/actor') {
      const name = url.searchParams.get('name') || '';
      return name ? json(res, 200, actorHandler(name, url.searchParams)) : fail(res, 400, 'actor name required');
    }
    if (pathname === '/api/studio') {
      const id = url.searchParams.get('id') || '';
      return id ? json(res, 200, studioHandler(id, url.searchParams)) : fail(res, 400, 'studio id required');
    }
    if (pathname === '/media/preview') return mediaHandler(res, url.searchParams);
    if (pathname === '/api/cloud/status') return json(res, 200, cloudStatusHandler(url.searchParams));
    if (pathname === '/api/cloud/task') return await cloudTaskHandler(url.searchParams, res);
    if (pathname === '/api/cloud/watch') return json(res, 200, cloudWatchListHandler());
    if (pathname === '/api/catalog/sync-status') return json(res, 200, syncState);
    if (pathname === '/api/services-status') return json(res, 200, { ok: true, services: await checkServicesStatus([8790, 8791, 8792, 8793]) });
    if (pathname === '/api/health') {
      ensureFreshCloudLinks();
      const counts = db.prepare(`
        SELECT
          SUM(CASE WHEN is_valid_scene = 1 THEN 1 ELSE 0 END) AS total_scenes,
          SUM(CASE WHEN is_valid_scene = 1 AND is_mike = 1 THEN 1 ELSE 0 END) AS mike_scenes
        FROM scenes
      `).get() || {};
      return json(res, 200, {
        ok: true,
        explorer: path.relative(ROOT, EXPLORER),
        counts: {
          mike_scenes: Number(counts.mike_scenes || 0),
          total_scenes: Number(counts.total_scenes || 0),
        },
        cloud_links: cloudMeta,
        sync: syncState,
      });
    }
    return fail(res, 404, 'not found');
  } catch (error) {
    console.error(error);
    return fail(res, error?.status || 500, String(error?.message || error));
  }
});

server.on('error', error => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. The explorer may already be running at http://${HOST}:${PORT}`);
    process.exit(2);
  }
  throw error;
});
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(JSON.stringify({
    url,
    explorer: path.relative(ROOT, EXPLORER),
    cloud_links: cloudMeta,
    cloud_writes: 0,
    cloud_writes_note: 'startup_zero_runtime_recorded',
  }, null, 2));
  if (POLLER_INTERVAL_MS > 0 && driveDb) {
    const timer = setInterval(() => {
      runBackgroundPollerTick().catch(() => {});
    }, POLLER_INTERVAL_MS);
    timer.unref();
    setTimeout(() => { runBackgroundPollerTick().catch(() => {}); }, 2000).unref();
  }
  if (AUTO_SYNC) {
    setTimeout(() => {
      runCatalogSyncPipeline({ pages: 1 }).catch(err => {
        console.warn('[auto-sync]', err.message);
      });
    }, 500).unref();
  }
  if (OPEN_BROWSER) {
    const command = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try { spawn(command, args, { detached: true, stdio: 'ignore' }).unref(); } catch { /* browser open is best-effort */ }
  }
  const shutdown = () => {
    try { db?.close(); } catch {}
    try { driveDb?.close(); } catch {}
    try { cloudDb?.close(); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
  startParentWatchdog({ onParentGone: shutdown });
});
