#!/usr/bin/env node
/**
 * P2 acceptance: sample real catalog scenes, search public magnet indexes and
 * measure ranking correctness. Read-only; never adds a torrent to the cloud.
 *
 * Correctness: title token coverage >= 0.9, plus actress or studio evidence,
 * and no conflicting release date (<= 3 days when both dates exist).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { searchScenes, femaleActors } from './lib/magnet-search.mjs';
import { stopTokens, compactName, parseDate } from './lib/name-parse.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const POOL = Math.max(1, Number(arg('pool', '60')) || 60);
const LIMIT = Math.max(1, Number(arg('limit', '20')) || 20);
const CONCURRENCY = Math.max(1, Number(arg('concurrency', '3')) || 3);

function runtimeSeconds(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value || '').trim());
  if (!match) return 0;
  return match[3]
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}

function isCorrect(scene, candidate) {
  const titleTokens = [...new Set(stopTokens(scene.title))];
  if (titleTokens.length < 2) return false;
  const candidateTokens = new Set(stopTokens(candidate.title));
  const coverage = titleTokens.filter(token => candidateTokens.has(token)).length / titleTokens.length;
  const compact = compactName(candidate.title);
  const actresses = femaleActors(scene.actors);
  const actressHit = actresses.some(name => compact.includes(compactName(name)));
  const studio = compactName(scene.studio_name);
  const studioHit = studio.length >= 5 && compact.includes(studio);
  const candidateDate = parseDate(candidate.title);
  const delta = candidateDate && scene.date_iso
    ? Math.round(Math.abs(Date.parse(candidateDate) - Date.parse(scene.date_iso)) / 86400000)
    : null;
  return coverage >= 0.9 && (actressHit || studioHit) && (delta == null || delta <= 3);
}

const db = new DatabaseSync(EXPLORER, { readOnly: true });
const rows = db.prepare(`
  SELECT id, studio_id, studio_name, title, date_iso, runtime, runtime_seconds, actors_json
  FROM scenes
  WHERE is_mike = 1 AND is_valid_scene = 1 AND actors_json != '[]'
  ORDER BY RANDOM() LIMIT ?
`).all(POOL);
db.close();

const scenes = rows.map(row => {
  let actors = [];
  try { actors = JSON.parse(row.actors_json); } catch { actors = []; }
  return {
    id: row.id,
    title: row.title,
    studio_name: row.studio_name,
    date_iso: row.date_iso,
    duration: Number(row.runtime_seconds) > 0 ? Number(row.runtime_seconds) : runtimeSeconds(row.runtime),
    actors: Array.isArray(actors) ? actors : [],
  };
});

const searches = await searchScenes(scenes, { concurrency: CONCURRENCY });
const available = [];
for (let index = 0; index < scenes.length; index += 1) {
  const search = searches[index];
  if (search?.candidates?.length) available.push({ scene: scenes[index], search });
}

const evaluated = available.slice(0, LIMIT);
let top1 = 0;
let top3 = 0;
const details = evaluated.map(({ scene, search }) => {
  const flags = search.candidates.map(candidate => isCorrect(scene, candidate));
  if (flags[0]) top1 += 1;
  if (flags.slice(0, 3).some(Boolean)) top3 += 1;
  return {
    scene_id: scene.id,
    title: scene.title,
    date_iso: scene.date_iso,
    queries: search.queries,
    candidates: search.candidates.map((candidate, index) => ({
      info_hash: candidate.info_hash,
      title: candidate.title,
      resolution: candidate.resolution,
      size_bytes: candidate.size_bytes,
      source: candidate.source,
      coverage: candidate.coverage,
      actor_hits: candidate.actor_hits,
      studio_hit: candidate.studio_hit,
      date_delta_days: candidate.date_delta_days,
      correct: flags[index],
    })),
    top1_correct: Boolean(flags[0]),
    top3_contains_correct: flags.slice(0, 3).some(Boolean),
  };
});

const denominator = evaluated.length || 1;
const summary = {
  generated_at_utc: new Date().toISOString(),
  pool: POOL,
  searched: scenes.length,
  with_candidates: available.length,
  evaluated: evaluated.length,
  top1_correct: top1,
  top3_correct: top3,
  top1_rate: Number((top1 / denominator).toFixed(4)),
  top3_rate: Number((top3 / denominator).toFixed(4)),
  pass: evaluated.length >= LIMIT && top1 / denominator >= 0.8 && top3 / denominator >= 0.95,
  scenes: details,
};

const runId = `magnet-search-validation-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}`;
const outDir = path.join(ROOT, 'runs', runId);
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'summary.json');
fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ out: path.relative(ROOT, outPath), ...summary, scenes: undefined }, null, 2));
