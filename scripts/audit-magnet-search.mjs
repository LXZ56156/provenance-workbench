#!/usr/bin/env node
/**
 * Read-only live audit of magnet search across Mike studios.
 *
 * Samples recent scenes per studio plus curated regression cases, reports:
 * hit/miss, single vs collection, target file, and mapping confidence.
 * It never writes the drive, creates a task, or persists magnets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { searchScene } from './lib/magnet-search.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
const RUN_DIR = path.join(ROOT, 'runs', `magnet-search-audit-${STAMP}`);

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function numberArg(name, fallback) {
  const value = Number(arg(name, fallback));
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}
function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}
function safeCandidate(candidate) {
  return {
    info_hash: candidate.info_hash,
    title: candidate.title,
    kind: candidate.kind || 'single',
    resolution: candidate.resolution || 0,
    coverage: candidate.coverage,
    actor_hits: candidate.actor_hits || [],
    studio_hit: Boolean(candidate.studio_hit),
    series_hit: Boolean(candidate.series_hit),
    scene_match: Boolean(candidate.scene_match),
    volume_match: Boolean(candidate.volume_match),
    collection: candidate.collection ? {
      video_count: candidate.collection.video_count ?? null,
      target_file: candidate.collection.target_file || null,
      target_path: candidate.collection.target_path || null,
      confidence: candidate.collection.confidence || 'unknown',
      matched_by: candidate.collection.matched_by || null,
      scene_number: candidate.collection.scene_number ?? null,
    } : null,
    target_file: candidate.target_file || null,
    mapping_confidence: candidate.mapping_confidence || null,
  };
}

const db = new DatabaseSync(EXPLORER, { readOnly: true });
const studioIds = db.prepare(`
  SELECT studio_id, COUNT(*) AS n FROM scenes
  WHERE is_mike = 1 AND is_valid_scene = 1
  GROUP BY studio_id ORDER BY n DESC
`).all().map(row => row.studio_id);
const requested = String(arg('studios', '')).split(',').map(value => value.trim()).filter(Boolean);
const studios = requested.length ? requested : studioIds;
const perStudio = numberArg('limit-per-studio', 3);
const only = arg('only', null);

function sceneRow(row) {
  let actors = [];
  try { actors = JSON.parse(row.actors_json || '[]'); } catch { actors = []; }
  return {
    id: row.id, title: row.title, movie_title: row.movie_title, series: row.series,
    studio_name: row.studio_name, studio_id: row.studio_id, date_iso: row.date_iso,
    duration: Number(row.runtime_seconds) || 0, actors, official_url: row.official_url,
  };
}

const cases = [];
if (!only || only === 'samples') {
  for (const studio of studios) {
    const rows = db.prepare(`
      SELECT id, studio_id, studio_name, title, movie_title, series, date_iso,
             runtime_seconds, actors_json, official_url
      FROM scenes WHERE is_mike = 1 AND is_valid_scene = 1 AND studio_id = ?
      ORDER BY (date_iso IS NULL), date_iso DESC LIMIT ?
    `).all(studio, perStudio);
    for (const row of rows) cases.push({ type: 'sample', ...sceneRow(row) });
  }
}
if (!only || only === 'fixtures') {
  cases.push({
    type: 'fixture',
    id: 'fixture:allanal-spaced-title',
    title: 'A Big Dick For Isabel and Sophia', movie_title: null, series: null,
    studio_name: 'AllAnal', studio_id: 'allanal', date_iso: '2026-10-19', duration: 0,
    actors: ['Isabel Love', 'Sweet Sophia'], official_url: '',
    expectation: 'at_least_3_candidates',
  });
  cases.push({
    type: 'fixture',
    id: 'fixture:straight-up-anal-3-scene-2',
    title: 'Straight Up Anal #03, Scene #02', movie_title: 'Straight Up Anal #03',
    series: 'Straight Up Anal', studio_name: 'Evil Angel', studio_id: 'evilangel',
    date_iso: '2016-03-14', duration: 1800, actors: ['August Taylor'], official_url: '',
    expectation: 'collection_target:50981_02_hd.mp4',
  });
  cases.push({
    type: 'fixture',
    id: 'pervcity:a91f21b249871671',
    title: 'Jillian Janson Begs For More Anal From Mike Adriano',
    movie_title: null, series: null, studio_name: 'PervCity', studio_id: 'pervcity',
    date_iso: '2022-07-25', duration: 2776, actors: ['Jillian Janson'],
    official_url: 'https://pervcity.com/trailers/Jillian-Jansons-Midwestern-Style-Anal.html',
    expectation: 'no_false_positive',
  });
  cases.push({
    type: 'fixture',
    id: 'pervcity:60c289363efc99f7',
    title: 'Tattooed Beauty Lorelai Suicide First Anal Ends With Facial',
    movie_title: null, series: null, studio_name: 'PervCity', studio_id: 'pervcity',
    date_iso: '2024-12-19', duration: 0, actors: ['Lorelai Leigh'],
    official_url: 'https://pervcity.com/trailers/Tattooed-Beauty-Lorelai-Suicide-First-Anal-Ends-With-Facial.html',
    expectation: 'at_least_1_candidate',
  });
}
db.close();

const started = Date.now();
const results = [];
for (const scene of cases) {
  let candidates = [];
  let queries = [];
  let errors = [];
  try {
    const result = await searchScene(scene);
    candidates = result.candidates || [];
    queries = result.queries || [];
    errors = result.errors || [];
  } catch (error) {
    errors = [{ code: error.code || 'SEARCH_FAILED', message: String(error.message || '').slice(0, 160) }];
  }
  results.push({
    type: scene.type,
    scene_id: scene.id,
    studio: scene.studio_id,
    title: scene.title,
    date_iso: scene.date_iso,
    expectation: scene.expectation || null,
    hit: candidates.length > 0,
    queries,
    errors,
    candidates: candidates.slice(0, 3).map(safeCandidate),
  });
  console.log(`[${results.length}/${cases.length}] ${scene.studio_id} ${candidates.length ? 'HIT' : 'MISS'} ${String(scene.title).slice(0, 70)}`);
}

fs.mkdirSync(RUN_DIR, { recursive: true });
const summary = {
  generated_at: new Date().toISOString(),
  elapsed_s: Math.round((Date.now() - started) / 1000),
  per_studio: perStudio,
  total: results.length,
  hit: results.filter(item => item.hit).length,
  miss: results.filter(item => !item.hit).length,
  collection_cases: results.filter(item => item.candidates.some(candidate => candidate.kind === 'collection')).length,
  mapped_targets: results.filter(item => item.candidates.some(candidate => candidate.target_file)).length,
  by_studio: Object.fromEntries(studios.map(studio => {
    const rows = results.filter(item => item.studio === studio && item.type === 'sample');
    return [studio, { hit: rows.filter(item => item.hit).length, total: rows.length }];
  })),
};
const payload = { ...summary, results };
fs.writeFileSync(path.join(RUN_DIR, 'audit.json'), `${JSON.stringify(payload, null, 2)}\n`);
const lines = [
  '# 磁力搜索全厂牌审计',
  '',
  `- 生成时间：${payload.generated_at}`,
  `- 样本：${payload.total}，命中 ${payload.hit}，未命中 ${payload.miss}`,
  `- 合集候选：${payload.collection_cases}，带目标文件：${payload.mapped_targets}`,
  '',
  '## 分厂牌',
  '',
  ...Object.entries(payload.by_studio).map(([studio, value]) => `- ${studio}: ${value.hit}/${value.total}`),
  '',
  '## 明细',
  '',
  '| 类型 | 厂牌 | 场次 | 结果 | 候选 | 目标 |',
  '|---|---|---|---|---|---|',
  ...results.map(item => {
    const top = item.candidates[0];
    return `| ${item.type} | ${item.studio} | ${item.title.replace(/\|/g, '/')} | ${item.hit ? 'HIT' : 'MISS'} | ${top ? `${top.kind}/${top.resolution}p/${Math.round(top.coverage * 100)}%` : '—'} | ${top?.target_file || '—'} |`;
  }),
  '',
];
fs.writeFileSync(path.join(RUN_DIR, 'audit.md'), lines.join('\n'));
console.log(JSON.stringify({
  run_dir: rel(RUN_DIR), total: payload.total, hit: payload.hit, miss: payload.miss,
  by_studio: payload.by_studio, collection_cases: payload.collection_cases,
  mapped_targets: payload.mapped_targets,
}, null, 2));
