#!/usr/bin/env node
/**
 * Build the read-only cloud index used by the catalog explorer.
 *
 * Input: reports/drive-index.csv + data/catalog-explorer/explorer.sqlite
 * Output: data/catalog-explorer/cloud-links.sqlite
 *   meta, cloud_files, scene_cloud, cloud_tasks
 *
 * This script never calls the PikPak CLI and never writes the drive. It only
 * reads local snapshots and rebuilds the derived SQLite file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createNameParser, compactName, stopTokens } from './lib/name-parse.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIDEO_EXT = /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i;
const DAY_MS = 86400000;

/** Minimal RFC4180 parser: quotes, escaped quotes and embedded newlines. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  const source = String(text || '').replace(/^﻿/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 1; }
        else quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      pushField();
    } else if (char === '\n') {
      pushRow();
    } else if (char === '\r') {
      // handled by the following \n
    } else {
      field += char;
    }
  }
  if (field.length || row.length) pushRow();
  return rows;
}

function parentNameOf(filePath) {
  const parts = String(filePath || '').split('/');
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

function readVideoRows(csvPath) {
  const parsed = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const header = (parsed.shift() || []).map(value => String(value).replace(/^﻿/, '').trim());
  const rows = [];
  for (const values of parsed) {
    if (!values.length || (values.length === 1 && !values[0])) continue;
    const record = {};
    for (let i = 0; i < header.length; i += 1) record[header[i]] = values[i] ?? '';
    if (record.entry_type !== 'file') continue;
    if (String(record.trashed).toLowerCase() === 'true') continue;
    if (!VIDEO_EXT.test(record.name || record.path)) continue;
    rows.push(record);
  }
  return rows;
}

function parseRuntimeText(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return 0;
  return match[3]
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}

function loadEquivalents(explorerPath) {
  const db = new DatabaseSync(explorerPath, { readOnly: true });
  const groupByScene = new Map();
  const membersByGroup = new Map();
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scene_equivalents'").get();
    if (hasTable) {
      for (const row of db.prepare('SELECT group_id, scene_id FROM scene_equivalents').all()) {
        groupByScene.set(row.scene_id, row.group_id);
        if (!membersByGroup.has(row.group_id)) membersByGroup.set(row.group_id, []);
        membersByGroup.get(row.group_id).push(row.scene_id);
      }
    }
  } finally {
    db.close();
  }
  return { groupByScene, membersByGroup };
}

function loadScenes(explorerPath) {
  const db = new DatabaseSync(explorerPath, { readOnly: true });
  try {
    const columns = db.prepare('PRAGMA table_info(scenes)').all().map(row => row.name);
    const validFilter = columns.includes('is_valid_scene') ? 'WHERE is_valid_scene = 1' : '';
    const rows = db.prepare(`
      SELECT id, studio_id, studio_name, title, movie_title, series, date_iso,
             runtime, runtime_seconds, actors_json
      FROM scenes ${validFilter}
    `).all();
    const actorsByScene = new Map();
    try {
      for (const row of db.prepare('SELECT scene_id, name FROM scene_actors').all()) {
        if (!actorsByScene.has(row.scene_id)) actorsByScene.set(row.scene_id, []);
        actorsByScene.get(row.scene_id).push(row.name);
      }
    } catch {
      // scene_actors is optional in minimal fixtures.
    }
    return rows.map(row => {
      let actors = [];
      try { actors = JSON.parse(row.actors_json || '[]'); } catch { actors = []; }
      if (!Array.isArray(actors)) actors = [];
      if (!actors.length) actors = actorsByScene.get(row.id) || [];
      return {
        id: row.id,
        studio_id: row.studio_id,
        studio_name: row.studio_name,
        title: row.title || '',
        movie_title: row.movie_title || '',
        series: row.series || '',
        date_iso: row.date_iso || null,
        duration: Number(row.runtime_seconds) > 0 ? Number(row.runtime_seconds) : parseRuntimeText(row.runtime),
        actors: actors.filter(name => typeof name === 'string' && name.trim()),
      };
    });
  } finally {
    db.close();
  }
}

function loadDictionaries(catalogPath, scenes) {
  const performers = new Map();
  const studios = new Map();
  const addPerformer = (name, alias = null) => {
    if (!name) return;
    if (!performers.has(name)) performers.set(name, { name, aliases: new Set() });
    if (alias && alias !== name) performers.get(name).aliases.add(alias);
  };
  const addStudio = (name, alias = null) => {
    if (!name) return;
    if (!studios.has(name)) studios.set(name, { name, aliases: new Set() });
    if (alias && alias !== name) studios.get(name).aliases.add(alias);
  };
  let loadedCatalog = false;
  if (catalogPath && fs.existsSync(catalogPath)) {
    const db = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      const byId = new Map();
      for (const row of db.prepare('SELECT id, name FROM performers').all()) {
        addPerformer(row.name);
        byId.set(row.id, row.name);
      }
      for (const row of db.prepare('SELECT performer_id, alias FROM performer_aliases').all()) {
        addPerformer(byId.get(row.performer_id), row.alias);
      }
      for (const row of db.prepare('SELECT id, name FROM studios').all()) addStudio(row.name, row.id);
      loadedCatalog = true;
    } catch {
      loadedCatalog = false;
    } finally {
      db.close();
    }
  }
  if (!loadedCatalog) {
    for (const scene of scenes) {
      for (const actor of scene.actors) addPerformer(actor);
      addStudio(scene.studio_name, scene.studio_id);
    }
  }
  return {
    performers: [...performers.values()].map(entry => ({ name: entry.name, aliases: [...entry.aliases] })),
    studios: [...studios.values()].map(entry => ({ name: entry.name, aliases: [...entry.aliases] })),
  };
}

const GENERIC_MATCH_TOKENS = new Set([
  'anal', 'slut', 'sluts', 'ass', 'butt', 'fuck', 'fucked', 'fucking', 'hard', 'big', 'tits',
  'cock', 'dick', 'cum', 'oral', 'creampie', 'threesome', 'gangbang', 'milf', 'milfs', 'teen',
  'teens', 'girl', 'girls', 'dirty', 'naughty', 'evil', 'perv', 'angel', 'audition', 'auditions',
]);

function extractExplicitSceneNum(text) {
  const m = /\b(?:scene|sc|ep)\s*#?\s*0*(\d{1,3})\b/i.exec(String(text || ''));
  return m ? m[1] : null;
}

function extractFolderActor(filePath) {
  const m = /^Actress\/([^/]+)\//i.exec(String(filePath || ''));
  if (!m) return '';
  const name = m[1].trim();
  if (!name || /^(?:多人|unknown|合集|misc|other|temp)$/i.test(name) || /[&+]/.test(name)) return '';
  return name;
}

function dayDelta(left, right) {
  const a = Date.parse(`${left}T00:00:00Z`);
  const b = Date.parse(`${right}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round(Math.abs(a - b) / DAY_MS);
}

function tierFor({ coverage, strong, duration, sceneDuration }) {
  if (coverage >= 0.85 && strong.length >= 2) {
    if (sceneDuration > 0) {
      if (duration > 0 && Math.abs(duration - sceneDuration) <= 120) return { tier: 'complete', duration_reason: 'within_120s' };
      if (duration > 0 && duration < sceneDuration * 0.7) return { tier: 'clip', duration_reason: 'below_70_percent' };
    } else if (duration >= 900) {
      return { tier: 'complete', duration_reason: 'scene_runtime_unknown_cloud_ge_900s' };
    } else if (duration > 0 && duration < 600) {
      return { tier: 'clip', duration_reason: 'scene_runtime_unknown_cloud_lt_600s' };
    }
  }
  return { tier: 'likely', duration_reason: 'duration_or_evidence_insufficient' };
}

function readExistingMeta(outPath) {
  if (!fs.existsSync(outPath)) return null;
  let db;
  try {
    db = new DatabaseSync(outPath, { readOnly: true });
    const rows = db.prepare('SELECT key, value FROM meta').all();
    return Object.fromEntries(rows.map(row => [row.key, row.value]));
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cloud_files (
      file_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      parent_id TEXT,
      size INTEGER,
      duration INTEGER,
      width INTEGER,
      height INTEGER,
      parsed_json TEXT,
      snapshot_at TEXT NOT NULL
    );
    CREATE INDEX idx_cloud_files_path ON cloud_files(path);
    CREATE TABLE scene_cloud (
      scene_id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      score REAL NOT NULL,
      evidence_json TEXT NOT NULL,
      source TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX idx_scene_cloud_file ON scene_cloud(file_id);
    CREATE TABLE cloud_tasks (
      scene_id TEXT PRIMARY KEY,
      task_id TEXT,
      status TEXT NOT NULL,
      magnet TEXT,
      info_hash TEXT,
      file_id TEXT,
      file_name TEXT,
      expected_name TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      collection_json TEXT
    );
  `);
}

/**
 * Build cloud-links.sqlite.
 * Returns a summary; when inputs are unchanged and force is false, skips.
 */
export function buildCloudLinks({
  csvPath = path.join(ROOT, 'reports/drive-index.csv'),
  explorerPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite'),
  catalogPath = path.join(ROOT, 'data/catalog.sqlite'),
  outPath = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite'),
  force = false,
  snapshotSource = 'reports/drive-index.csv mtime',
  now = new Date(),
} = {}) {
  const started = Date.now();
  if (!fs.existsSync(csvPath)) throw new Error(`drive index not found: ${csvPath}`);
  if (!fs.existsSync(explorerPath)) throw new Error(`explorer not found: ${explorerPath}`);
  const csvStat = fs.statSync(csvPath);
  const explorerStat = fs.statSync(explorerPath);
  const catalogStat = catalogPath && fs.existsSync(catalogPath) ? fs.statSync(catalogPath) : null;
  const snapshotAt = csvStat.mtime.toISOString();
  const builtAt = now.toISOString();
  const fingerprint = {
    drive_index_mtime_ms: String(csvStat.mtimeMs),
    explorer_mtime_ms: String(explorerStat.mtimeMs),
    catalog_mtime_ms: catalogStat ? String(catalogStat.mtimeMs) : '',
  };

  if (!force) {
    const meta = readExistingMeta(outPath);
    if (meta
      && meta.drive_index_mtime_ms === fingerprint.drive_index_mtime_ms
      && meta.explorer_mtime_ms === fingerprint.explorer_mtime_ms
      && (meta.catalog_mtime_ms ?? '') === fingerprint.catalog_mtime_ms) {
      return { built: false, skipped: true, out: outPath, snapshot_at: meta.snapshot_at, elapsed_ms: Date.now() - started };
    }
  }

  const scenes = loadScenes(explorerPath);
  const dictionaries = loadDictionaries(catalogPath, scenes);
  const parser = createNameParser(dictionaries);
  const rows = readVideoRows(csvPath);

  const files = rows.map(row => {
    const parentName = parentNameOf(row.path);
    const parsed = parser.parseName(row.name, { parentName });
    const folderActor = extractFolderActor(row.path);
    const tokens = [];
    const seen = new Set();
    for (const token of stopTokens(`${parentName} ${row.name}`)) {
      if (seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
    const actorCompacts = [...new Set([
      ...(parsed.actors || []).map(a => compactName(a)),
      ...(folderActor ? [compactName(folderActor)] : []),
    ].filter(a => a.length >= 5))];
    return {
      file_id: row.id,
      name: row.name,
      path: row.path,
      parent_id: row.parent_id || null,
      size: Number(row.size_bytes) || 0,
      duration: Math.round(Number(row.duration_seconds) || 0),
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      parsed,
      folderActor,
      actorCompacts,
      explicitSceneNum: extractExplicitSceneNum(row.name),
      tokens,
      tokenSet: new Set(tokens),
      compact: compactName(`${parentName} ${row.name}`),
    };
  });

  const postings = new Map();
  files.forEach((file, index) => {
    for (const token of file.tokens) {
      if (!postings.has(token)) postings.set(token, []);
      postings.get(token).push(index);
    }
  });
  const maxDf = Math.max(60, Math.ceil(files.length * 0.05));

  const preparedScenes = scenes.map(scene => {
    const titleTokens = [...new Set(stopTokens(scene.title))];
    const movieTokens = [...new Set(stopTokens(scene.movie_title))];
    const extraTokens = [...new Set(stopTokens(`${scene.movie_title} ${scene.series}`))];
    const allTokens = [...new Set([...titleTokens, ...extraTokens])];
    const studioTokenSet = new Set(stopTokens(`${scene.studio_name} ${scene.studio_id}`));
    return {
      ...scene,
      titleTokens,
      titleTokenSet: new Set(titleTokens),
      movieTokens,
      movieTokenSet: new Set(movieTokens),
      studioTokenSet,
      explicitSceneNum: extractExplicitSceneNum(scene.title),
      allTokens,
      denominator: titleTokens.length >= 2 ? titleTokens : allTokens,
    };
  }).filter(scene => scene.denominator.length >= 2);

  const matches = [];
  for (const scene of preparedScenes) {
    const seeds = scene.allTokens.filter(token => (postings.get(token)?.length || 0) <= maxDf);
    if (!seeds.length) continue;
    const counts = new Map();
    for (const token of seeds) {
      for (const index of postings.get(token) || []) counts.set(index, (counts.get(index) || 0) + 1);
    }
    const candidates = [...counts.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 500);
    const sceneActors = scene.actors
      .map(name => ({ name, compact: compactName(name) }))
      .filter(entry => entry.compact.length >= 5);
    const sceneActorTokens = new Set(scene.actors.flatMap(name => stopTokens(name)));
    const titleDistinctive = scene.titleTokens.filter(
      t => !/^\d+$/.test(t) && !scene.studioTokenSet.has(t) && !GENERIC_MATCH_TOKENS.has(t) && !sceneActorTokens.has(t)
    );
    let best = null;
    for (const [index] of candidates) {
      const file = files[index];
      if (scene.explicitSceneNum && file.explicitSceneNum && scene.explicitSceneNum !== file.explicitSceneNum) {
        continue;
      }

      const matched = scene.allTokens.filter(token => file.tokenSet.has(token));
      if (matched.length < 2) continue;
      const matchedTitle = matched.filter(token => scene.titleTokenSet.has(token));
      const rawTitleCoverage = scene.titleTokens.length >= 2
        ? matchedTitle.length / scene.titleTokens.length
        : matched.length / scene.denominator.length;
      const movieCoverage = scene.movieTokens.length >= 2
        ? matched.filter(token => scene.movieTokenSet.has(token)).length / scene.movieTokens.length
        : 0;
      if (scene.explicitSceneNum && !file.explicitSceneNum && movieCoverage >= 0.8) {
        const sceneTagRe = new RegExp(`(?:\\b(?:scene|sc|ep)\\s*#?|#)\\s*0*${scene.explicitSceneNum}\\b`, 'i');
        if (!sceneTagRe.test(file.name)) continue;
      }

      const delta = scene.date_iso && file.parsed.date ? dayDelta(file.parsed.date, scene.date_iso) : null;
      const sceneStudios = [...new Set([scene.studio_name, scene.studio_id]
        .map(value => compactName(value)).filter(value => value.length >= 4))];
      const parsedStudio = file.parsed.studio ? compactName(file.parsed.studio) : '';
      const studioHit = Boolean(parsedStudio && sceneStudios.includes(parsedStudio))
        || sceneStudios.some(value => file.compact.includes(value));

      const actorHits = sceneActors
        .filter(entry => file.compact.includes(entry.compact)
          || file.parsed.actors.some(name => compactName(name) === entry.compact)
          || file.actorCompacts.some(a => a === entry.compact || a.includes(entry.compact) || entry.compact.includes(a)))
        .map(entry => entry.name);

      // Hard gate 1: Actor contradiction — when the file names an actor (or lives under Actress/<Name>/)
      // and the catalog scene has known actors, require at least one overlapping actor.
      if (sceneActors.length > 0 && file.actorCompacts.length > 0 && actorHits.length === 0) {
        continue;
      }

      // Compute effective coverage: allow movie_title + actor + studio/date rescue for DVD/compilation scenes
      // (e.g. "Evil Angel-Slut Auditions 3-Scene 02-Mandy Muse" -> "Big-Assed Mandy's Anal Audition" / movie "Slut Auditions #03").
      const movieRescued = movieCoverage >= 0.85 && actorHits.length >= 1 && (studioHit || (delta !== null && delta <= 30));
      const coverage = movieRescued ? Math.max(rawTitleCoverage, movieCoverage * 0.92) : rawTitleCoverage;

      if (delta !== null && delta > 30 && coverage < 0.95) continue;
      if (delta !== null && delta > 365 && !(actorHits.length >= 1 && coverage >= 0.98 && delta <= 730)) continue;

      // Hard gate 2: Prevent bare numbers + studio/generic/actor words from false-matching unrelated titles.
      const matchedDistinctive = titleDistinctive.filter(t => file.tokenSet.has(t));
      if (!movieRescued && titleDistinctive.length >= 1 && matchedDistinctive.length === 0 && rawTitleCoverage < 0.9) {
        continue;
      }
      const distinctiveTitleTokens = matchedTitle.filter(t => !/^\d+$/.test(t) && !scene.studioTokenSet.has(t) && !GENERIC_MATCH_TOKENS.has(t));
      if (!movieRescued && actorHits.length === 0) {
        if (distinctiveTitleTokens.length < 2 && !(distinctiveTitleTokens.length >= 1 && rawTitleCoverage >= 0.95 && delta !== null && delta <= 7)) {
          continue;
        }
        if (sceneActors.length > 0 && rawTitleCoverage < 0.9) continue;
      }

      const strong = [];
      if (actorHits.length) strong.push('actor');
      if (studioHit) strong.push('studio');
      if (delta !== null && delta <= 1) strong.push('date');
      if (coverage < 0.75 || !strong.length) continue;

      const isMergedFullMovie = (
        (scene.duration > 0 && file.duration > scene.duration * 1.8 && file.duration >= 5400)
        || (/\bfull[\s._-]*movie\b/i.test(file.name) && (file.duration >= 5400 || file.size >= 5.5 * 1024 ** 3))
      );
      if (isMergedFullMovie) continue;

      const { tier, duration_reason } = tierFor({
        coverage, strong, duration: file.duration, sceneDuration: scene.duration,
      });
      // Strongly prefer complete > clip > likely; then higher resolution and non-TwitterClip.
      const tierBonus = tier === 'complete' ? 50 : tier === 'clip' ? 10 : 0;
      const resolutionBonus = file.height >= 2000 ? 4 : file.height >= 1000 ? 3 : file.height >= 700 ? 2 : file.height ? 1 : 0;
      const clipPenalty = file.parsed.isClip ? -8 : 0;
      const score = coverage * 100 + strong.length * 10 + actorHits.length * 3
        + (movieRescued ? 4 : 0)
        + (delta === 0 ? 4 : delta !== null && delta <= 1 ? 2 : 0)
        + tierBonus + resolutionBonus + clipPenalty;
      if (best && score <= best.score) continue;
      best = {
        scene_id: scene.id,
        file_id: file.file_id,
        tier,
        score,
        source: 'index',
        updated_at: builtAt,
        evidence: {
          coverage: Number(coverage.toFixed(3)),
          raw_title_coverage: Number(rawTitleCoverage.toFixed(3)),
          matched_tokens: matched,
          title_tokens: scene.denominator,
          actor_hits: actorHits,
          studio_hit: studioHit,
          movie_rescued: movieRescued,
          date_delta_days: delta,
          scene_duration: scene.duration || null,
          cloud_duration: file.duration || null,
          duration_reason,
          tier,
        },
      };
    }
    if (best) matches.push(best);
  }

  // Prune anthology 1:N spill: when a file directly matches a scene's actual title (raw_title_coverage >= 0.75),
  // drop weaker movie_rescued sibling matches pointing to that same file_id.
  const byFileId = new Map();
  for (const m of matches) {
    if (!byFileId.has(m.file_id)) byFileId.set(m.file_id, []);
    byFileId.get(m.file_id).push(m);
  }
  const filteredMatches = [];
  for (const list of byFileId.values()) {
    const hasDirectTitleHit = list.some(m => !m.evidence.movie_rescued && m.evidence.raw_title_coverage >= 0.75);
    if (!hasDirectTitleHit || list.length <= 1) {
      filteredMatches.push(...list);
    } else {
      filteredMatches.push(...list.filter(m => !m.evidence.movie_rescued || m.evidence.raw_title_coverage >= 0.75));
    }
  }

  // Propagate cloud matches across equivalent scenes (e.g. EvilAngel <-> PervCity)
  const { membersByGroup } = loadEquivalents(explorerPath);
  const tierWeight = { complete: 3, clip: 2, likely: 1 };
  const matchByScene = new Map(filteredMatches.map(item => [item.scene_id, item]));
  let equivalentPropagated = 0;
  for (const [, memberIds] of membersByGroup) {
    if (memberIds.length < 2) continue;
    let donor = null;
    for (const sid of memberIds) {
      const m = matchByScene.get(sid);
      if (!m) continue;
      if (!donor || (tierWeight[m.tier] || 0) > (tierWeight[donor.tier] || 0)
        || ((tierWeight[m.tier] || 0) === (tierWeight[donor.tier] || 0) && m.score > donor.score)) {
        donor = m;
      }
    }
    if (!donor) continue;
    for (const sid of memberIds) {
      if (sid === donor.scene_id) continue;
      const existing = matchByScene.get(sid);
      if (existing && (tierWeight[existing.tier] || 0) >= (tierWeight[donor.tier] || 0)) continue;
      const propagated = {
        ...donor,
        scene_id: sid,
        source: 'equivalent',
        evidence: {
          ...donor.evidence,
          equivalent_from: donor.scene_id,
        },
      };
      matchByScene.set(sid, propagated);
      equivalentPropagated += 1;
    }
  }
  const finalMatches = [...matchByScene.values()];

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tempPath = `${outPath}.tmp-${process.pid}`;
  if (fs.existsSync(tempPath)) fs.rmSync(tempPath);
  const db = new DatabaseSync(tempPath);
  try {
    createSchema(db);
    const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    const insertFile = db.prepare(`INSERT INTO cloud_files
      (file_id, name, path, parent_id, size, duration, width, height, parsed_json, snapshot_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertScene = db.prepare(`INSERT INTO scene_cloud
      (scene_id, file_id, tier, score, evidence_json, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const tx = () => {
      for (const file of files) {
        insertFile.run(file.file_id, file.name, file.path, file.parent_id, file.size,
          file.duration, file.width, file.height, JSON.stringify(file.parsed), snapshotAt);
      }
      for (const match of finalMatches) {
        insertScene.run(match.scene_id, match.file_id, match.tier, match.score,
          JSON.stringify(match.evidence), match.source, match.updated_at);
      }
      const counts = { complete: 0, clip: 0, likely: 0 };
      for (const match of finalMatches) counts[match.tier] += 1;
      const meta = {
        schema_version: '1',
        snapshot_at: snapshotAt,
        snapshot_source: snapshotSource,
        built_at: builtAt,
        ...fingerprint,
        cloud_videos: String(files.length),
        scenes_total: String(scenes.length),
        scenes_matched: String(finalMatches.length),
        equivalent_propagated: String(equivalentPropagated),
        tier_complete: String(counts.complete),
        tier_clip: String(counts.clip),
        tier_likely: String(counts.likely),
      };
      for (const [key, value] of Object.entries(meta)) insertMeta.run(key, value);
    };
    db.exec('BEGIN');
    try {
      tx();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
  if (fs.existsSync(outPath)) fs.rmSync(outPath);
  fs.renameSync(tempPath, outPath);

  const counts = { complete: 0, clip: 0, likely: 0 };
  for (const match of finalMatches) counts[match.tier] += 1;
  return {
    built: true,
    skipped: false,
    out: outPath,
    snapshot_at: snapshotAt,
    cloud_videos: files.length,
    scenes_total: scenes.length,
    scenes_matched: finalMatches.length,
    equivalent_propagated: equivalentPropagated,
    tiers: counts,
    elapsed_ms: Date.now() - started,
  };
}

/**
 * Sync derived scene_cloud rows from cloud-links.sqlite into drive-state.sqlite,
 * replacing stale index/equivalent rows while preserving runtime-verified overrides.
 */
export function syncSceneCloudToDriveState({
  cloudLinksPath = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite'),
  driveStatePath = path.join(ROOT, 'data/drive-state.sqlite'),
  now = new Date().toISOString(),
} = {}) {
  if (!fs.existsSync(cloudLinksPath) || !fs.existsSync(driveStatePath)) return { synced: false };
  const src = new DatabaseSync(cloudLinksPath, { readOnly: true });
  const dst = new DatabaseSync(driveStatePath);
  try {
    const rows = src.prepare('SELECT scene_id, file_id, tier, score, evidence_json, source, updated_at FROM scene_cloud').all();
    const activeFiles = new Set(dst.prepare('SELECT file_id FROM cloud_files WHERE trashed = 0').all().map(r => r.file_id));
    dst.exec('BEGIN');
    try {
      dst.prepare("DELETE FROM scene_cloud WHERE source IN ('index', 'equivalent')").run();
      const stmt = dst.prepare(`
        INSERT OR IGNORE INTO scene_cloud
          (scene_id, file_id, tier, score, evidence_json, source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      let inserted = 0;
      for (const r of rows) {
        if (!activeFiles.has(r.file_id)) continue;
        stmt.run(r.scene_id, r.file_id, r.tier, r.score, r.evidence_json, r.source, r.updated_at);
        inserted += 1;
      }
      const totalMatched = Number(dst.prepare('SELECT COUNT(*) AS n FROM scene_cloud').get().n || 0);
      const setMetaStmt = dst.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
      setMetaStmt.run('scenes_matched', String(totalMatched));
      setMetaStmt.run('cloud_links_updated_at', now);
      dst.exec('COMMIT');
      return { synced: true, inserted, total_matched: totalMatched };
    } catch (err) {
      dst.exec('ROLLBACK');
      throw err;
    }
  } finally {
    src.close();
    dst.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const option = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : null;
  };
  try {
    const outPath = option('--out') || path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
    const summary = buildCloudLinks({
      csvPath: option('--csv') || path.join(ROOT, 'reports/drive-index.csv'),
      explorerPath: option('--explorer') || path.join(ROOT, 'data/catalog-explorer/explorer.sqlite'),
      catalogPath: option('--catalog') || path.join(ROOT, 'data/catalog.sqlite'),
      outPath,
      force: args.includes('--force'),
    });
    if (args.includes('--sync-drive-state')) {
      summary.drive_state_sync = syncSceneCloudToDriveState({
        cloudLinksPath: outPath,
        driveStatePath: option('--drive-state') || path.join(ROOT, 'data/drive-state.sqlite'),
      });
    }
    console.log(JSON.stringify(summary, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
