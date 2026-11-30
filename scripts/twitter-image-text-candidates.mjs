#!/usr/bin/env node
/**
 * Build catalog leads from third-party Lens/Yandex result text.
 *
 * Input is a completed twitter-image-search-pilot state. Every output is a
 * lead for visual review only: no scene is confirmed, no task state changes,
 * no archive approval, and no cloud writes.
 *
 * Usage:
 *   node scripts/twitter-image-text-candidates.mjs \
 *     --pilot runs/twitter-image-search-pilot-20261027-03/pilot-state.json \
 *     --tasks TW-0141,TW-0170,TW-0368 --write
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';
import {
  buildExternalLeads, buildPerformerIndex, buildSceneIndex, extractContextPerformers,
  matchScenes, parseResultMatch, rankConsensusPerformers, taskTokens, toResearchCandidate,
} from './lib/twitter-image-text.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`);
  try { fs.renameSync(temporary, file); }
  catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}
function relative(file) { return path.relative(ROOT, file).replaceAll('\\', '/'); }
function now() { return new Date().toISOString(); }

const pilotPath = path.resolve(ROOT, arg('pilot', ''));
if (!arg('pilot')) throw new Error('--pilot is required');
const pilot = readJson(pilotPath, null);
if (!pilot?.tasks) throw new Error(`PILOT_STATE_MISSING:${pilotPath}`);
const catalogPath = path.resolve(ROOT, arg('catalog', 'data/catalog.sqlite'));
const limit = Number(arg('limit', '5'));
const minScore = Number(arg('min-score', '30'));
const externalLimit = Number(arg('external-limit', '24'));
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('--limit must be 1–20');
if (!Number.isFinite(minScore) || minScore < 0 || minScore > 200) throw new Error('--min-score must be 0–200');
if (!Number.isSafeInteger(externalLimit) || externalLimit < 1 || externalLimit > 100) throw new Error('--external-limit must be 1–100');
const write = flag('write');
const includeWeak = flag('include-weak');
const outputDir = path.resolve(ROOT, arg('output-dir', 'research/items'));
const runId = arg('run-id', `twitter-image-text-${stamp()}`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) throw new Error('INVALID_RUN_ID');
const summaryPath = path.resolve(ROOT, arg('summary', `runs/${runId}/summary.json`));
const taskIds = String(arg('tasks', '')).split(',').map(value => value.trim()).filter(Boolean);
const selected = new Set((pilot.selected || []).map(row => row.task_id));
const targets = taskIds.length ? taskIds : [...selected];
if (!targets.length) throw new Error('NO_TASKS_SELECTED');

const db = openCatalogDb(catalogPath);
const scenes = [];
const performerIdsByScene = new Map();
for (const row of db.prepare('SELECT scene_id, performer_id FROM scene_performers').all()) {
  if (!performerIdsByScene.has(row.scene_id)) performerIdsByScene.set(row.scene_id, new Set());
  performerIdsByScene.get(row.scene_id).add(String(row.performer_id));
}
for (const row of db.prepare(`SELECT id, studio_id, url, title, date, runtime, runtime_seconds,
  models_json, all_actors_json, preview_candidates_json, movie_title, series FROM scenes`).all()) {
  let models = [], allActors = [], previews = [];
  try { models = JSON.parse(row.models_json || '[]'); } catch { /* keep empty */ }
  try { allActors = JSON.parse(row.all_actors_json || '[]'); } catch { /* keep empty */ }
  try { previews = JSON.parse(row.preview_candidates_json || '[]'); } catch { /* keep empty */ }
  scenes.push({
    id: row.id,
    studio_id: row.studio_id,
    url: row.url,
    title: row.title,
    date: row.date,
    runtime: row.runtime,
    runtime_seconds: row.runtime_seconds,
    models: Array.isArray(models) ? models.filter(value => typeof value === 'string') : [],
    all_actors: Array.isArray(allActors) ? allActors.filter(value => typeof value === 'string') : [],
    performer_ids: [...(performerIdsByScene.get(row.id) || [])],
    preview_images: Array.isArray(previews) ? previews.filter(value => typeof value === 'string') : [],
    movie_title: row.movie_title,
    series: row.series,
  });
}
const performerRows = db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT sp.scene_id) AS scene_count
  FROM performers p LEFT JOIN scene_performers sp ON sp.performer_id = p.id GROUP BY p.id`).all();
db.close();
const performerIndex = buildPerformerIndex(performerRows, { totalScenes: scenes.length });
const sceneIndex = buildSceneIndex(scenes);

function taskMatches(taskId) {
  const task = pilot.tasks?.[taskId];
  const frames = Array.isArray(task?.frames) ? task.frames : [];
  const matches = [];
  const sourceFrames = new Map();
  const errors = [];
  for (const frame of frames) {
    if (!frame?.job_id) continue;
    const jobPath = path.join(ROOT, 'state/image-search/jobs', `${frame.job_id}.json`);
    const job = readJson(jobPath, null);
    if (!job) { errors.push({ frame: frame.path, job_id: frame.job_id, error: 'JOB_MISSING' }); continue; }
    const engineStates = {};
    for (const engine of ['google_lens', 'yandex']) {
      const saved = job.engines?.[engine];
      if (!saved) continue;
      engineStates[engine] = { status: saved.status, query_ready: saved.query_ready === true,
        full_frame_verified: saved.full_frame_verified === true, matches: (saved.matches || []).length };
      if (saved.query_ready !== true || !Array.isArray(saved.matches)) continue;
      for (const match of saved.matches) {
        matches.push({ ...match, engine, frame_sha256: frame.sha256 || null,
          frame_path: frame.path || null, query_ready: true,
          full_frame_verified: saved.full_frame_verified === true });
      }
    }
    sourceFrames.set(frame.job_id, { job_id: frame.job_id, sha256: frame.sha256 || null,
      path: frame.path || null, engines: engineStates });
  }
  return { matches, sourceFrames: [...sourceFrames.values()], errors };
}

const summary = { schema_version: 1, run_id: runId, started_at_utc: now(), pilot_ref: relative(pilotPath),
  catalog_ref: relative(catalogPath), write, min_score: minScore, limit, external_limit: externalLimit,
  tasks: targets.length, rows: [], totals: { matches_scanned: 0, catalog_candidates: 0, strong: 0, lead: 0,
    weak: 0, tasks_with_catalog_candidates: 0, tasks_external_only: 0, tasks_without_leads: 0, errors: 0 },
  cloud_writes: 0 };

for (const taskId of targets) {
  const taskPath = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  const task = readJson(taskPath, null);
  if (!task) { summary.rows.push({ task_id: taskId, skipped: 'task_missing' }); summary.totals.errors += 1; continue; }
  if (['archived', 'complete'].includes(task.status)) {
    summary.rows.push({ task_id: taskId, skipped: 'task_terminal', status: task.status });
    continue;
  }
  const loaded = taskMatches(taskId);
  const contextPerformers = extractContextPerformers(task, performerIndex);
  const tokens = taskTokens(task);
  const parsed = loaded.matches.map(match => parseResultMatch(match, performerIndex));
  const watermarkPath = path.join(ROOT, 'research/items', taskId, 'watermark-evidence.json');
  const watermarkEvidence = readJson(watermarkPath, null);
  const taskWatermarks = [];
  if (watermarkEvidence?.frames) {
    for (const f of watermarkEvidence.frames) {
      for (const b of f.brands || []) {
        const compact = String(b).toLowerCase().replace(/[^a-z0-9]/g, '');
        if (compact && !taskWatermarks.includes(compact)) taskWatermarks.push(compact);
      }
    }
  }
  const consensusPerformers = rankConsensusPerformers(parsed);
  const matched = matchScenes(parsed, sceneIndex, performerIndex, {
    limit, minScore, contextPerformers, taskWatermarks,
  });
  const allCandidates = matched.map(item => toResearchCandidate(item, limit)).filter(Boolean);
  const candidates = includeWeak ? allCandidates : allCandidates.filter(item => item.tier !== 'C');
  const externalLeads = buildExternalLeads(parsed, { limit: externalLimit, contextPerformers, taskTokens: tokens });
  const strong = allCandidates.filter(item => item.tier === 'A').length;
  const lead = allCandidates.filter(item => item.tier === 'B').length;
  const weak = allCandidates.filter(item => item.tier === 'C').length;
  const noLeadReason = candidates.length ? null
    : externalLeads.length ? 'external_only'
      : parsed.length ? 'no_catalog_match' : 'no_matches';
  const payload = {
    schema_version: 1, task_id: taskId, generated_at_utc: now(), source: 'image-search-text',
    source_run_id: pilot.run_id || null, pilot_ref: relative(pilotPath),
    context_performers: contextPerformers.map(item => item.name),
    task_tokens: tokens,
    consensus_performers: consensusPerformers.map(item => ({
      name: item.name, count: item.count, score: item.score,
    })),
    task_watermarks: taskWatermarks,
    source_frames: loaded.sourceFrames, matches_scanned: loaded.matches.length,
    parsed_matches: parsed.length, catalog_candidates: candidates, external_leads: externalLeads,
    no_catalog_lead_reason: noLeadReason, errors: loaded.errors,
    caveat: 'Third-party result text leads only; not a confirmed scene. Verify official page and preview visually.',
    cloud_writes: 0,
  };
  const target = path.join(outputDir, taskId, 'image-text-candidates.json');
  if (write) writeJsonAtomic(target, payload);
  summary.rows.push({ task_id: taskId, matches: loaded.matches.length, parsed: parsed.length,
    catalog_candidates: candidates.length, strong, lead, weak, weak_available: weak, include_weak: includeWeak,
    context_performers: contextPerformers.map(item => item.name), external_leads: externalLeads.length,
    no_catalog_lead_reason: noLeadReason, ref: relative(target), written: write,
    top: candidates.slice(0, 3).map(item => ({ scene_id: item.official_url, tier: item.tier,
      title: item.title, score: item.score, performers: item.performers })) });
  summary.totals.matches_scanned += loaded.matches.length;
  summary.totals.catalog_candidates += candidates.length;
  summary.totals.strong += strong;
  summary.totals.lead += lead;
  summary.totals.weak += weak;
  summary.totals.errors += loaded.errors.length;
  if (candidates.length) summary.totals.tasks_with_catalog_candidates += 1;
  else if (externalLeads.length) summary.totals.tasks_external_only += 1;
  else summary.totals.tasks_without_leads += 1;
}
summary.finished_at_utc = now();
summary.summary_ref = relative(summaryPath);
if (write) writeJsonAtomic(summaryPath, summary);
console.log(JSON.stringify({ run_id: runId, write, summary_ref: relative(summaryPath), tasks: summary.tasks,
  totals: summary.totals, rows: summary.rows.map(row => ({ task_id: row.task_id, skipped: row.skipped || null,
    candidates: row.catalog_candidates, strong: row.strong, lead: row.lead, weak: row.weak,
    external_leads: row.external_leads, no_catalog_lead_reason: row.no_catalog_lead_reason })) }, null, 2));
