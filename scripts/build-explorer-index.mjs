#!/usr/bin/env node
/**
 * Build the independent catalog-explorer database.
 *
 * Inputs (read-only):
 *   data/catalog.sqlite
 *   data/catalog-explorer/mike-scene-set.json (exported by export-mike-scene-set.py)
 *
 * Output:
 *   data/catalog-explorer/explorer.sqlite
 *
 * The source catalog is never mutated. The explorer DB contains all catalog
 * scenes (for the "full catalog" view) plus Mike evidence, preview aggregates
 * and an FTS5 index used by the local UI.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { imageFileInfo } from './lib/image-file-meta.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = path.join(ROOT, 'data/catalog.sqlite');
const MIKE_SET = path.join(ROOT, 'data/catalog-explorer/mike-scene-set.json');
const ENRICHMENT = path.join(ROOT, 'data/catalog-explorer/enrichment.json');
const CAST_OVERRIDES = path.join(ROOT, 'data/catalog-explorer/cast-overrides.json');
const REMOTE_PREVIEWS = path.join(ROOT, 'data/catalog-explorer/remote-previews.json');
const BLACK_PREVIEWS = path.join(ROOT, 'data/catalog-explorer/black-previews.json');
const LINK_CHECK = path.join(ROOT, 'data/catalog-explorer/link-check.json');
const SCENE_EQUIVALENTS = path.join(ROOT, 'data/catalog-explorer/scene-equivalents.json');
const OUT_DIR = path.join(ROOT, 'data/catalog-explorer');
const OUT = path.join(OUT_DIR, 'explorer.sqlite');
const TMP = path.join(OUT_DIR, 'explorer.sqlite.tmp');
const STAGE_MODE = process.argv.includes('--stage') || process.env.EXPLORER_STAGE === '1';
const NEXT_OUT = `${OUT}.next`;

const SCHEMA_VERSION = 1;
const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const STUDIO_FALLBACK_NAMES = {
  allanal: 'AllAnal',
  analonly: 'AnalOnly',
  bangbros: 'Bang Bros',
  evilangel: 'Evil Angel',
  julesjordan: 'Jules Jordan Video',
  nympho: 'Nympho',
  pervcity: 'PervCity',
  swallowed: 'Swallowed',
  trueanal: 'TrueAnal',
};

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function cleanText(value, max = 20000) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}
function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function normalizeDate(value) {
  const text = cleanText(value);
  if (!text) return null;
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return `${match[1]}-${match[2]}-${match[3]}`;
  match = text.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (match) return `${match[3]}-${match[1]}-${match[2]}`;
  match = text.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (match) {
    const month = MONTHS[match[2].toLowerCase()];
    if (month) return `${match[3]}-${String(month).padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }
  match = text.match(/^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),?\s+(\d{4})$/);
  if (match) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month) return `${match[3]}-${String(month).padStart(2, '0')}-${match[2].padStart(2, '0')}`;
  }
  return null;
}
function previewKind(row) {
  const width = Number(row.width || 0);
  if (String(row.url || '').startsWith('sprite:') || (width > 0 && width < 240)) return 'storyboard';
  if (width >= 600) return 'gallery';
  return 'other';
}
/**
 * Identify the same official still across its size variants. mjedge and
 * PervCity expose the same frame as e.g. `2-c412x231.jpg`, `2.jpg` and
 * `2-1920x1080.jpg`; the explorer keeps only the largest copy.
 */
function previewFrameKey(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const contentthumb = parsed.pathname.match(/contentthumbs\/[^/]+\/[^/]+\/(\d+)-\d+x\.(?:jpe?g|webp|png)$/i);
  if (contentthumb) return `contentthumb:${contentthumb[1]}`;
  // EvilAngel/Gamma exposes the same still under top_1_resized and
  // top_1_1920x1080; normalize both to the same frame path.
  const normalizedPath = parsed.pathname
    .replace(/\/top_(\d+)_resized\//i, '/top_$1/')
    .replace(/\/top_(\d+)_\d+x\d+\//i, '/top_$1/');
  let stem = (normalizedPath.split('/').pop() || '').replace(/\.(?:jpe?g|webp|png)$/i, '');
  stem = stem.replace(/-\d+x\d+$/i, '').replace(/-c\d+x\d+$/i, '');
  if (!stem) return null;
  return `${parsed.hostname}|${normalizedPath.replace(/\/[^/]+$/, '')}|${stem}`;
}
function remotePreviewWidth(url) {
  const match = String(url || '').match(/-c?(\d+)x\d+\.(?:jpe?g|webp|png)(?:\?|$)/i);
  return match ? Number(match[1]) : 0;
}
const localDimensionCache = new Map();
function resolveDimensions(row) {
  let width = Number(row.width || 0);
  let height = Number(row.height || 0);
  if ((!width || !height) && row.path) {
    const relative = String(row.path).replaceAll('\\', '/');
    if (!localDimensionCache.has(relative)) {
      let info = null;
      try {
        const absolute = path.resolve(ROOT, relative);
        const handle = fs.openSync(absolute, 'r');
        const buffer = Buffer.alloc(262144);
        const bytes = fs.readSync(handle, buffer, 0, buffer.length, 0);
        fs.closeSync(handle);
        info = imageFileInfo(buffer.subarray(0, bytes));
      } catch { info = null; }
      localDimensionCache.set(relative, info?.valid
        ? { width: Number(info.width || 0), height: Number(info.height || 0) }
        : { width: 0, height: 0 });
    }
    const cached = localDimensionCache.get(relative);
    width = cached.width || width;
    height = cached.height || height;
  }
  return { ...row, width: width || null, height: height || null };
}
function invalidReason(row) {
  const url = String(row.url || row.official_url || '');
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch {
    return 'invalid_url';
  }
  if (/\.(?:jpg|jpeg|png|webp|gif|mp4|m4v|zip)$/i.test(pathname)) return 'media_url';
  const title = String(row.title || '').trim();
  if (/^\d+\s+large\.(?:jpg|jpeg|png|webp)$/i.test(title)) return 'image_title';
  const studioId = String(row.studio_id || '').toLowerCase();
  const synMatch = /\s+-\s+(allanal|analonly|nympho|swallowed|trueanal)\s*$/i.exec(title);
  if (synMatch && synMatch[1].toLowerCase() !== studioId) return 'cross_site_syndicated_repost';
  return null;
}
function autoSummary({ title, studioName, actors, runtime, dateRaw, series, movieTitle }) {
  const cast = actors.length ? actors.slice(0, 6).join('、') : '未标注';
  const parts = [
    `《${title || '未命名场次'}》`,
    `由 ${studioName} 出品`,
    `主演 ${cast}`,
    `片长 ${runtime || '未标注'}`,
    `发行日期 ${dateRaw || '未标注'}`,
  ];
  const extra = [];
  if (series) extra.push(`系列：${series}`);
  if (movieTitle) extra.push(`影片：${movieTitle}`);
  return `${parts.join('，')}。${extra.length ? `${extra.join('；')}。` : ''}`;
}

if (!fs.existsSync(CATALOG)) throw new Error(`catalog not found: ${CATALOG}`);
if (!fs.existsSync(MIKE_SET)) throw new Error(`Mike scene set not found: ${MIKE_SET}; run scripts/export-mike-scene-set.py first`);
fs.mkdirSync(OUT_DIR, { recursive: true });

const mikePayload = JSON.parse(fs.readFileSync(MIKE_SET, 'utf8'));
const mikeById = new Map((mikePayload.scenes || []).map(row => [row.id, row]));
const enrichmentById = new Map();
if (fs.existsSync(ENRICHMENT)) {
  const payload = JSON.parse(fs.readFileSync(ENRICHMENT, 'utf8'));
  for (const row of payload.scenes || []) {
    if (row?.scene_id) enrichmentById.set(row.scene_id, row);
  }
}
const castOverrideById = new Map();
if (fs.existsSync(CAST_OVERRIDES)) {
  const payload = JSON.parse(fs.readFileSync(CAST_OVERRIDES, 'utf8'));
  for (const row of payload.scenes || []) {
    if (row?.scene_id) castOverrideById.set(row.scene_id, row);
  }
}
const remotePreviewsById = new Map();
if (fs.existsSync(REMOTE_PREVIEWS)) {
  const payload = JSON.parse(fs.readFileSync(REMOTE_PREVIEWS, 'utf8'));
  for (const row of payload.scenes || []) {
    if (row?.scene_id && Array.isArray(row.urls) && row.urls.length) remotePreviewsById.set(row.scene_id, row.urls);
  }
}
const blackPreviewPaths = new Set();
if (fs.existsSync(BLACK_PREVIEWS)) {
  try {
    const payload = JSON.parse(fs.readFileSync(BLACK_PREVIEWS, 'utf8'));
    for (const value of payload.black_paths || []) {
      if (value) blackPreviewPaths.add(String(value).replaceAll('\\', '/'));
    }
  } catch { /* ignore malformed blacklist */ }
}
const linkStatusById = new Map();
let linkCheckComplete = false;
if (fs.existsSync(LINK_CHECK)) {
  try {
    const payload = JSON.parse(fs.readFileSync(LINK_CHECK, 'utf8'));
    linkCheckComplete = Number(payload.checked || 0) >= 4959;
    for (const row of payload.results || []) {
      if (row?.scene_id) linkStatusById.set(row.scene_id, row.status || 'bad');
    }
  } catch { /* ignore malformed link report */ }
}
const eqMemberById = new Map();
const eqGroups = [];
const eqSiblingsById = new Map();
if (fs.existsSync(SCENE_EQUIVALENTS)) {
  try {
    const payload = JSON.parse(fs.readFileSync(SCENE_EQUIVALENTS, 'utf8'));
    for (const group of payload.groups || []) {
      eqGroups.push(group);
      const members = group.members || [];
      for (const member of members) {
        if (member?.scene_id) {
          eqMemberById.set(member.scene_id, {
            group_id: group.group_id,
            canonical_scene_id: group.canonical_scene_id,
            is_canonical: member.is_canonical ? 1 : 0,
            member_count: members.length,
          });
          eqSiblingsById.set(member.scene_id, members.filter(m => m.scene_id && m.scene_id !== member.scene_id));
        }
      }
    }
  } catch { /* ignore malformed scene-equivalents */ }
}
const catalogStat = fs.statSync(CATALOG, { bigint: true });

for (const file of [TMP, `${TMP}-wal`, `${TMP}-shm`, `${TMP}-journal`]) fs.rmSync(file, { force: true });
const db = new DatabaseSync(TMP);
db.exec(`
  PRAGMA journal_mode = DELETE;
  PRAGMA synchronous = OFF;
  PRAGMA temp_store = MEMORY;
  PRAGMA foreign_keys = OFF;
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE studios (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scene_count INTEGER NOT NULL DEFAULT 0,
    mike_scene_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE scenes (
    id TEXT PRIMARY KEY,
    studio_id TEXT NOT NULL,
    studio_name TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    date_raw TEXT,
    date_iso TEXT,
    runtime TEXT,
    runtime_seconds INTEGER,
    series TEXT,
    movie_title TEXT,
    description TEXT NOT NULL DEFAULT '',
    official_url TEXT NOT NULL DEFAULT '',
    trailer_url TEXT,
    poster_url TEXT,
    link_status TEXT NOT NULL DEFAULT 'unchecked',
    is_valid_scene INTEGER NOT NULL DEFAULT 1,
    invalid_reason TEXT,
    is_mike INTEGER NOT NULL DEFAULT 0,
    mike_evidence TEXT,
    mike_evidence_level TEXT,
    mike_confidence TEXT,
    mike_cast INTEGER NOT NULL DEFAULT 0,
    preview_count INTEGER NOT NULL DEFAULT 0,
    gallery_count INTEGER NOT NULL DEFAULT 0,
    storyboard_count INTEGER NOT NULL DEFAULT 0,
    preview_max_width INTEGER NOT NULL DEFAULT 0,
    has_description INTEGER NOT NULL DEFAULT 0,
    description_source TEXT,
    description_status TEXT NOT NULL DEFAULT 'missing',
    cover_path TEXT,
    preview_paths_json TEXT,
    remote_previews_json TEXT,
    actors_json TEXT,
    eq_group_id TEXT,
    is_canonical INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE scene_equivalents (
    group_id TEXT NOT NULL,
    scene_id TEXT NOT NULL PRIMARY KEY,
    canonical_scene_id TEXT NOT NULL,
    is_canonical INTEGER NOT NULL DEFAULT 0,
    studio_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    date_iso TEXT,
    runtime_seconds INTEGER,
    series TEXT,
    movie_title TEXT,
    scene_number INTEGER
  );
  CREATE TABLE scene_actors (
    scene_id TEXT NOT NULL,
    performer_id TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'model',
    source TEXT NOT NULL DEFAULT 'catalog',
    PRIMARY KEY (scene_id, performer_id, role)
  );
  CREATE TABLE scene_previews (
    preview_id TEXT PRIMARY KEY,
    scene_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    path TEXT,
    url TEXT,
    width INTEGER,
    height INTEGER,
    sha256 TEXT
  );
  CREATE VIRTUAL TABLE scene_fts USING fts5(
    scene_id UNINDEXED,
    title,
    actors,
    studio,
    series,
    movie_title,
    description,
    tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE INDEX scenes_studio_idx ON scenes(studio_id);
  CREATE INDEX scenes_mike_idx ON scenes(is_mike, is_valid_scene, studio_id);
  CREATE INDEX scenes_date_idx ON scenes(date_iso);
  CREATE INDEX scenes_valid_idx ON scenes(is_valid_scene);
  CREATE INDEX scene_actors_performer_idx ON scene_actors(performer_id);
  CREATE INDEX scene_actors_name_idx ON scene_actors(lower(name), scene_id);
  CREATE INDEX scene_previews_scene_idx ON scene_previews(scene_id);
  CREATE INDEX scenes_eq_group_idx ON scenes(eq_group_id);
  CREATE INDEX scene_equivalents_group_idx ON scene_equivalents(group_id);
`);

const catalog = new DatabaseSync(CATALOG, { readOnly: true });
catalog.exec('BEGIN');
const sceneRows = catalog.prepare('SELECT * FROM scenes ORDER BY studio_id, date, title, id').all();
const studioRows = catalog.prepare('SELECT id, name FROM studios').all();
const studioNames = new Map(studioRows.map(row => [row.id, row.name]));
const sceneActors = new Map();
for (const row of catalog.prepare(`
  SELECT sp.scene_id, sp.performer_id, p.name, sp.role
  FROM scene_performers sp JOIN performers p ON p.id = sp.performer_id
`).all()) {
  if (!sceneActors.has(row.scene_id)) sceneActors.set(row.scene_id, []);
  sceneActors.get(row.scene_id).push(row);
}

const previewsByScene = new Map();
for (const row of catalog.prepare(`
  SELECT id, scene_id, url, path, sha256, width, height
  FROM previews
  WHERE status = 'ok' AND path IS NOT NULL AND path != ''
  ORDER BY scene_id, COALESCE(width, 0) DESC, url
`).all()) {
  if (!previewsByScene.has(row.scene_id)) previewsByScene.set(row.scene_id, []);
  previewsByScene.get(row.scene_id).push(row);
}

const studioStats = new Map();
const insertScene = db.prepare(`
  INSERT INTO scenes (id, studio_id, studio_name, title, date_raw, date_iso, runtime, runtime_seconds,
    series, movie_title, description, official_url, trailer_url, poster_url, link_status,
    is_valid_scene, invalid_reason, is_mike, mike_evidence, mike_evidence_level, mike_confidence,
    mike_cast, preview_count, gallery_count, storyboard_count, preview_max_width, has_description,
    description_source, description_status, cover_path, preview_paths_json, remote_previews_json, actors_json, eq_group_id, is_canonical)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertActor = db.prepare(`
  INSERT OR IGNORE INTO scene_actors (scene_id, performer_id, name, role, source)
  VALUES (?, ?, ?, ?, ?)
`);
const insertPreview = db.prepare(`
  INSERT OR IGNORE INTO scene_previews (preview_id, scene_id, kind, path, url, width, height, sha256)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertFts = db.prepare(`
  INSERT INTO scene_fts (scene_id, title, actors, studio, series, movie_title, description)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

let mikeCount = 0;
let explicitCount = 0;
let descriptionCount = 0;
let officialDescriptionCount = 0;
let autoSummaryCount = 0;
let invalidSceneCount = 0;
let previewCount = 0;
let blacklistedPreviewCount = 0;
let galleryScenes = 0;
db.exec('BEGIN');
for (const row of sceneRows) {
  const studioId = row.studio_id || '';
  const studioName = studioNames.get(studioId) || STUDIO_FALLBACK_NAMES[studioId] || studioId;
  const mike = mikeById.get(row.id);
  const isMike = mike ? 1 : 0;
  if (isMike) mikeCount++;
  if (mike?.confidence === 'confirmed') explicitCount++;

  const actorLinks = [...(sceneActors.get(row.id) || [])].sort((a, b) =>
    (a.role === 'model' ? 0 : 1) - (b.role === 'model' ? 0 : 1));
  const actorNames = new Set();
  const seenActorKeys = new Set();
  for (const actor of actorLinks) {
    const name = cleanText(actor.name, 200);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seenActorKeys.has(key)) continue;
    seenActorKeys.add(key);
    actorNames.add(name);
    insertActor.run(row.id, actor.performer_id, name, actor.role || 'model', 'catalog');
  }
  // Fallback cast for scenes without performer links (or to include named male talent
  // that is only present in the JSON fields).
  const jsonNames = [
    ...parseJsonArray(row.all_actors_json),
    ...parseJsonArray(row.models_json),
  ];
  for (const rawName of jsonNames) {
    const name = cleanText(rawName, 200);
    if (!name || [...actorNames].some(existing => existing.toLowerCase() === name.toLowerCase())) continue;
    actorNames.add(name);
    insertActor.run(row.id, `name:${sha256(name.toLowerCase()).slice(0, 16)}`, name, 'model', 'json');
  }
  const castOverride = castOverrideById.get(row.id);
  for (const rawName of castOverride?.actors || []) {
    const name = cleanText(rawName, 200);
    if (!name || [...actorNames].some(existing => existing.toLowerCase() === name.toLowerCase())) continue;
    actorNames.add(name);
    insertActor.run(row.id, `name:${sha256(name.toLowerCase()).slice(0, 16)}`, name, 'model', 'override');
  }

  const previewRows = previewsByScene.get(row.id) || [];
  const blackPreviewUrls = new Set();
  const usablePreviewRows = [];
  for (const preview of previewRows) {
    const relative = String(preview.path || '').replaceAll('\\', '/');
    if (blackPreviewPaths.has(relative)) {
      blacklistedPreviewCount++;
      if (preview.url) blackPreviewUrls.add(preview.url);
      continue;
    }
    usablePreviewRows.push(resolveDimensions(preview));
  }
  const distinct = new Map();
  for (const preview of usablePreviewRows) {
    const kind = previewKind(preview);
    const hashKey = preview.sha256 ? `sha:${preview.sha256}` : `id:${preview.id}`;
    const frame = kind === 'gallery' ? previewFrameKey(preview.url) : null;
    const key = frame ? `frame:${frame}` : hashKey;
    const previous = distinct.get(key);
    const width = Number(preview.width || 0);
    const previousWidth = Number(previous?.width || 0);
    if (!previous || width > previousWidth
      || (width === previousWidth && Number(preview.height || 0) > Number(previous.height || 0))) {
      distinct.set(key, preview);
    }
  }
  let gallery = 0;
  let storyboard = 0;
  let maxWidth = 0;
  for (const preview of distinct.values()) {
    const kind = previewKind(preview);
    if (kind === 'gallery') gallery++;
    if (kind === 'storyboard') storyboard++;
    maxWidth = Math.max(maxWidth, Number(preview.width || 0));
    const previewId = preview.id || `preview:${row.id}:${sha256(preview.url || preview.path || '')}`;
    insertPreview.run(previewId, row.id, kind, preview.path || null, preview.url || null,
      Number(preview.width || 0) || null, Number(preview.height || 0) || null, preview.sha256 || null);
    previewCount++;
  }
  if (gallery > 0) galleryScenes++;
  const kindRank = { gallery: 0, other: 1, storyboard: 2 };
  const orderedPreviews = [...distinct.values()].sort((a, b) =>
    (kindRank[previewKind(a)] - kindRank[previewKind(b)]) || (Number(b.width || 0) - Number(a.width || 0)));
  const coverPath = orderedPreviews.find(item => previewKind(item) === 'gallery' && item.path)?.path
    || orderedPreviews.find(item => item.path)?.path || null;
  const previewPathsJson = JSON.stringify(orderedPreviews
    .filter(item => previewKind(item) === 'gallery' && item.path)
    .slice(0, 6).map(item => item.path));
  const localPreviewUrls = new Set([...distinct.values()].map(item => item.url).filter(Boolean));
  const localGalleryFrames = new Set([...distinct.values()]
    .filter(item => previewKind(item) === 'gallery')
    .map(item => previewFrameKey(item.url))
    .filter(Boolean));
  const candidateUrls = parseJsonArray(row.preview_candidates_json);
  const knownRemoteUrls = remotePreviewsById.get(row.id) || [];
  const mergedRemoteUrls = [...new Set([...knownRemoteUrls, ...candidateUrls])];
  const validRemotePreviews = (studioId === 'pervcity' ? [] : mergedRemoteUrls)
    .filter(url => {
      if (localPreviewUrls.has(url) || blackPreviewUrls.has(url)) return false;
      const frame = previewFrameKey(url);
      if (frame && localGalleryFrames.has(frame)) return false;
      const remoteWidth = remotePreviewWidth(url);
      return !remoteWidth || remoteWidth >= 800;
    })
    .slice(0, 8);
  const remotePreviewsJson = JSON.stringify(validRemotePreviews);
  const actorsJson = JSON.stringify([...actorNames].slice(0, 8));

  const enrichment = enrichmentById.get(row.id) || null;
  const invalid = invalidReason(row);
  let description = cleanText(row.description, 20000);
  let descriptionSource = null;
  let descriptionStatus = description ? 'official' : 'missing';
  if (description) {
    descriptionSource = enrichment?.description && cleanText(enrichment.description, 20000) === description
      ? enrichment.description_source || 'official_page'
      : 'catalog';
  } else if (isMike && !invalid) {
    description = autoSummary({
      title: cleanText(row.title, 500),
      studioName,
      actors: [...actorNames],
      runtime: cleanText(row.runtime, 40),
      dateRaw: cleanText(row.date, 80),
      series: cleanText(row.series, 500),
      movieTitle: cleanText(row.movie_title, 500),
    });
    descriptionSource = 'auto_summary';
    descriptionStatus = 'auto_summary';
  }
  if (invalid) {
    descriptionStatus = 'invalid';
    descriptionSource = null;
  }
  if (description) descriptionCount++;
  if (descriptionStatus === 'official') officialDescriptionCount++;
  if (descriptionStatus === 'auto_summary') autoSummaryCount++;
  if (invalid) invalidSceneCount++;
  const eqInfo = eqMemberById.get(row.id) || null;
  insertScene.run(
    row.id, studioId, studioName, cleanText(row.title, 500) || '', cleanText(row.date, 80) || null,
    normalizeDate(row.date), cleanText(row.runtime, 40) || null,
    Number.isFinite(Number(row.runtime_seconds)) ? Number(row.runtime_seconds) : null,
    cleanText(row.series, 500) || null, cleanText(row.movie_title, 500) || null,
    description, cleanText(row.url, 2000) || '',
    enrichment?.trailer_url || null, enrichment?.poster_url || null,
    linkStatusById.get(row.id) || (linkCheckComplete && isMike ? 'ok' : 'unchecked'),
    invalid ? 0 : 1, invalid,
    isMike, mike ? JSON.stringify(mike.evidence || []) : null,
    mike?.evidence_level || null, mike?.confidence || null, mike?.mike_cast ? 1 : 0,
    distinct.size, gallery, storyboard, maxWidth, description ? 1 : 0,
    descriptionSource, descriptionStatus, coverPath, previewPathsJson, remotePreviewsJson, actorsJson,
    eqInfo?.group_id || row.id, eqInfo ? eqInfo.is_canonical : 1
  );
  const eqSiblings = eqSiblingsById.get(row.id) || [];
  const ftsTitle = [cleanText(row.title, 500), ...eqSiblings.map(s => cleanText(s.title, 500))].filter(Boolean).join(' | ');
  const ftsStudio = [studioName, ...eqSiblings.map(s => studioNames.get(s.studio_id) || STUDIO_FALLBACK_NAMES[s.studio_id] || s.studio_id)].filter(Boolean).join(' ');
  const ftsSeries = [cleanText(row.series, 500), ...eqSiblings.map(s => cleanText(s.series, 500))].filter(Boolean).join(' ');
  const ftsMovie = [cleanText(row.movie_title, 500), ...eqSiblings.map(s => cleanText(s.movie_title, 500))].filter(Boolean).join(' ');
  insertFts.run(row.id, ftsTitle, [...actorNames].join(' '), ftsStudio, ftsSeries, ftsMovie, description);

  if (!studioStats.has(studioId)) studioStats.set(studioId, { scenes: 0, mike: 0 });
  studioStats.get(studioId).scenes++;
  if (isMike) studioStats.get(studioId).mike++;
}
for (const [id, stats] of studioStats) {
  db.prepare('INSERT INTO studios (id, name, scene_count, mike_scene_count) VALUES (?, ?, ?, ?)')
    .run(id, studioNames.get(id) || STUDIO_FALLBACK_NAMES[id] || id, stats.scenes, stats.mike);
}
const insertEq = db.prepare(`
  INSERT OR REPLACE INTO scene_equivalents
    (group_id, scene_id, canonical_scene_id, is_canonical, studio_id, title, date_iso, runtime_seconds, series, movie_title, scene_number)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
for (const group of eqGroups) {
  for (const m of group.members || []) {
    insertEq.run(
      group.group_id, m.scene_id, group.canonical_scene_id, m.is_canonical ? 1 : 0,
      m.studio_id || '', m.title || '', m.date_iso || null,
      Number.isFinite(Number(m.runtime_seconds)) ? Number(m.runtime_seconds) : null,
      m.series || null, m.movie_title || null,
      Number.isFinite(Number(m.scene_number)) ? Number(m.scene_number) : null
    );
  }
}
for (const [key, value] of Object.entries({
  schema_version: String(SCHEMA_VERSION),
  generated_at_utc: new Date().toISOString(),
  source: 'data/catalog.sqlite',
  source_mtime_ns: String(catalogStat.mtimeNs),
  source_bytes: String(catalogStat.size),
  mike_set: 'data/catalog-explorer/mike-scene-set.json',
  mike_set_generated_at_utc: mikePayload.generated_at_utc || '',
  mike_set_mike_scenes: String(mikePayload.mike_scenes || mikeById.size),
  total_scenes: String(sceneRows.length),
  mike_scenes: String(mikeCount),
  explicit_cast_scenes: String(explicitCount),
  scenes_with_description: String(descriptionCount),
  scenes_with_official_description: String(officialDescriptionCount),
  scenes_with_auto_summary: String(autoSummaryCount),
  invalid_scenes: String(invalidSceneCount),
  scenes_with_gallery: String(galleryScenes),
  preview_rows: String(previewCount),
  blacklisted_previews: String(blacklistedPreviewCount),
})) db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value);
db.exec('COMMIT');
db.exec('INSERT INTO scene_fts (scene_fts) VALUES (\'optimize\')');
db.close();
catalog.exec('COMMIT');
catalog.close();

let finalOut = STAGE_MODE ? NEXT_OUT : OUT;
if (!STAGE_MODE) {
  try {
    fs.rmSync(OUT, { force: true });
    fs.renameSync(TMP, OUT);
    for (const file of [`${OUT}-wal`, `${OUT}-shm`, `${OUT}-journal`]) fs.rmSync(file, { force: true });
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EBUSY') {
      finalOut = NEXT_OUT;
      fs.rmSync(finalOut, { force: true });
      fs.renameSync(TMP, finalOut);
    } else {
      throw err;
    }
  }
} else {
  fs.rmSync(finalOut, { force: true });
  fs.renameSync(TMP, finalOut);
}

const report = {
  out: path.relative(ROOT, finalOut).replaceAll('\\', '/'),
  staged: finalOut !== OUT,
  total_scenes: sceneRows.length,
  mike_scenes: mikeCount,
  explicit_cast_scenes: explicitCount,
  scenes_with_description: descriptionCount,
  scenes_with_official_description: officialDescriptionCount,
  scenes_with_auto_summary: autoSummaryCount,
  invalid_scenes: invalidSceneCount,
  scenes_with_gallery: galleryScenes,
  preview_rows: previewCount,
  blacklisted_previews: blacklistedPreviewCount,
  bytes: fs.statSync(finalOut).size,
  source_mtime_ns: String(catalogStat.mtimeNs),
  mike_set_generated_at_utc: mikePayload.generated_at_utc,
  cloud_writes: 0,
  cloud_writes_note: 'build_time_zero_runtime_recorded',
};
fs.writeFileSync(path.join(OUT_DIR, 'index-report.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
