#!/usr/bin/env node
/**
 * Bounded 3-task image-search acceptance pilot for My Twitter.
 *
 * Uses the existing Edge extension bridge, one frame per task by default,
 * both Lens/Yandex, and only maps official studio URLs to catalog scenes.
 * No cloud writes, no full media, no captcha/policy bypass.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CodexBridgeClient } from './lib/codex-bridge-client.mjs';
import { CodexBridgeCua } from './lib/cua-bridge-adapter.mjs';
import { ImageSearchRunner, summarizeImageSearch } from './image-search-runner.mjs';
import { AdaptiveConcurrency } from './lib/adaptive-concurrency.mjs';
import { feedbackForTask, feedbackExcludesResult } from './lib/search-feedback.mjs';
import { openCatalogDb } from './lib/catalog-db.mjs';
import { rankFramesByScore, scoreFramePaths } from './lib/frame-quality-select.mjs';
import { detectCollages, isCollageSignals } from './lib/collage-detect.mjs';
import {
  buildFrameMetadata, buildSceneUrlIndex, classifyEngineBlocks, mapOfficialMatches, recordsFromResult,
  selectPilotTasks, studioHostsFromConfig,
} from './lib/twitter-image-search.mjs';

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
function log(message) { console.log(`[${now()}] ${message}`); }

const runId = arg('run-id', `twitter-image-search-pilot-${stamp()}`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) throw new Error('INVALID_RUN_ID');
const runDir = path.join(ROOT, 'runs', runId);
const limit = Number(arg('limit', '3'));
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error('--limit must be 1–500');
const framesPerTask = Number(arg('frames', '1'));
if (!Number.isSafeInteger(framesPerTask) || framesPerTask < 1 || framesPerTask > 6) throw new Error('--frames must be 1–6');
const maxCollects = Number(arg('max-collects', '8'));
if (!Number.isSafeInteger(maxCollects) || maxCollects < 1 || maxCollects > 8) throw new Error('--max-collects must be 1–8');
const maxErrors = Number(arg('max-errors', '3'));
if (!Number.isSafeInteger(maxErrors) || maxErrors < 1 || maxErrors > 20) throw new Error('--max-errors must be 1–20');
const frameSelection = String(arg('frame-selection', 'quality'));
if (!['quality', 'first'].includes(frameSelection)) throw new Error('--frame-selection must be quality or first');
const collageScan = !flag('no-collage-scan');
const engines = String(arg('engines', 'google_lens,yandex')).split(',').map(value => value.trim()).filter(Boolean);
if (!engines.length || engines.some(engine => !['google_lens', 'yandex'].includes(engine))) throw new Error('INVALID_ENGINES');
const concurrency = Number(arg('concurrency', '5'));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 20) throw new Error('--concurrency must be 1–20');
const adaptiveEnabled = !flag('no-adaptive');
const adaptiveMin = Number(arg('adaptive-min', String(Math.min(5, concurrency))));
if (!Number.isSafeInteger(adaptiveMin) || adaptiveMin < 1 || adaptiveMin > 20) throw new Error('--adaptive-min must be 1–20');
if (adaptiveMin > concurrency) throw new Error('--adaptive-min cannot exceed --concurrency');
const adaptiveStep = Number(arg('adaptive-step', '5'));
if (!Number.isSafeInteger(adaptiveStep) || adaptiveStep < 1 || adaptiveStep > 20) throw new Error('--adaptive-step must be 1–20');
const slotWaitMs = Number(arg('slot-wait-ms', '30000'));
if (!Number.isSafeInteger(slotWaitMs) || slotWaitMs < 0 || slotWaitMs > 300000) throw new Error('--slot-wait-ms must be 0–300000');
const pauseFilePath = arg('pause-file', null) ? path.resolve(ROOT, arg('pause-file')) : null;
const onlyTasks = new Set(String(arg('task', '')).split(',').map(value => value.trim()).filter(Boolean));
const forceTask = flag('force-task');
const dryRun = flag('dry-run');
const outDir = path.join(runDir, 'tasks');
const statePath = path.join(runDir, 'pilot-state.json');
const resultsPath = path.resolve(ROOT, arg('results', 'runs/twitter-match-current/results.json'));
const results = readJson(resultsPath, null);
const studiosConfig = readJson(path.join(ROOT, 'config/studios.json'), { studios: [] });
const studioHosts = studioHostsFromConfig(studiosConfig.studios || []);
if (!results?.tasks) throw new Error('RESULTS_MISSING');
const taskById = new Map();
for (const name of fs.readdirSync(path.join(ROOT, 'state/tasks'))) {
  if (!/^TW-.*\.json$/.test(name)) continue;
  const task = readJson(path.join(ROOT, 'state/tasks', name), null);
  if (task?.task_id) taskById.set(task.task_id, task);
}
const excludeTaskIds = new Set();
const excludeStatePath = arg('exclude-state', null);
if (excludeStatePath) {
  const excluded = readJson(path.resolve(ROOT, excludeStatePath), null);
  for (const taskId of Object.keys(excluded?.tasks || {})) excludeTaskIds.add(taskId);
}
if (onlyTasks.size) excludeTaskIds.clear();
let plan;
let selected;
if (forceTask && onlyTasks.size) {
  const byId = new Map((results.tasks || []).map(task => [task.task_id, task]));
  selected = [...onlyTasks]
    .map(taskId => byId.get(taskId))
    .filter(Boolean)
    .map(task => ({ ...task, frames: (task.frames || []).slice(0, framesPerTask), frame_count: (task.frames || []).length }));
  selected = selected.slice(0, limit);
  plan = { selected, skipped: [] };
} else {
  plan = selectPilotTasks({ results, taskById, limit: onlyTasks.size ? 1000 : limit, excludeTaskIds,
    frameLimit: framesPerTask });
  selected = plan.selected;
  if (onlyTasks.size) selected = selected.filter(row => onlyTasks.has(row.task_id));
  selected = selected.slice(0, limit);
}
const state = {
  schema_version: 1,
  run_id: runId,
  started_at_utc: now(),
  updated_at_utc: now(),
  status: 'selecting',
  dry_run: dryRun,
  engines,
  frames_per_task: framesPerTask,
  concurrency,
  adaptive: adaptiveEnabled,
  adaptive_min: adaptiveEnabled ? adaptiveMin : concurrency,
  adaptive_step: adaptiveStep,
  adaptive_limit: adaptiveEnabled ? adaptiveMin : concurrency,
  active_frames: 0,
  frame_jobs_total: 0,
  frame_jobs_done: 0,
  adaptive_events: [],
  slot_wait_ms: slotWaitMs,
  max_errors: maxErrors,
  error_count: 0,
  frame_selection: frameSelection,
  frames_quality_scored: 0,
  collage_scan: collageScan,
  collage_tasks: 0,
  selected,
  skipped: plan.skipped,
  tasks: {},
  totals: { tasks_selected: selected.length, tasks_complete: 0, frames: 0, official_matches: 0,
    mapped_scenes: 0, no_official_match: 0, blocked_policy: 0, blocked_captcha: 0, errors: 0,
    feedback_excluded: 0 },
  stop_reason: null,
  cloud_writes: 0,
  full_media_downloaded: false,
};
function save() {
  state.updated_at_utc = now();
  writeJsonAtomic(statePath, state);
}
function paused() {
  return Boolean(pauseFilePath && fs.existsSync(pauseFilePath));
}

async function waitIfPaused() {
  if (!paused()) return false;
  state.status = 'paused';
  state.paused_at_utc = now();
  save();
  log(`paused: ${path.relative(ROOT, pauseFilePath)}`);
  while (paused()) await new Promise(resolve => setTimeout(resolve, 1000));
  state.status = 'running';
  state.paused_at_utc = null;
  save();
  log('resumed');
  return true;
}

function recomputeTotals() {
  const rows = Object.values(state.tasks);
  state.totals.tasks_complete = rows.filter(row => ['complete', 'blocked', 'error'].includes(row.status)).length;
  state.totals.frames = rows.reduce((sum, row) => sum + (row.frames || []).length, 0);
  state.totals.official_matches = rows.reduce((sum, row) => sum + (row.official_matches || []).length, 0);
  state.totals.mapped_scenes = rows.reduce((sum, row) => sum + (row.mapped_scenes || []).length, 0);
  state.totals.no_official_match = rows.filter(row => row.outcome === 'no_official_match').length;
  state.totals.blocked_policy = rows.filter(row => row.outcome === 'blocked_policy').length;
  state.totals.blocked_captcha = rows.filter(row => row.outcome === 'blocked_captcha').length;
  state.totals.errors = rows.filter(row => row.outcome === 'error').length;
  state.totals.collage = rows.filter(row => row.outcome === 'collage_needs_review').length;
  state.totals.feedback_excluded = rows.reduce((sum, row) => sum + Number(row.feedback_excluded || 0), 0);
}

save();
log(`pilot ${runId} selected=${selected.length} frames_per_task=${framesPerTask} engines=${engines.join(',')}`);
console.log(JSON.stringify({ selected: selected.map(row => ({ task_id: row.task_id, stage: row.stage, frames: row.frame_count })),
  skipped: plan.skipped.slice(0, 20) }, null, 1));
if (!selected.length) {
  state.status = 'complete';
  state.totals.tasks_selected = 0;
  save();
  process.exit(0);
}
if (dryRun) {
  state.status = 'dry_run';
  save();
  process.exit(0);
}

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const urlMap = buildSceneUrlIndex(db.prepare('SELECT id, url FROM scenes WHERE url IS NOT NULL').all());
db.close();

let client = null;
let fatal = null;
const bridgeUploadBase = path.join(ROOT, 'runs/image-search-bridge-uploads');
const bridgeLogPath = path.join(runDir, 'bridge.log');
function isBridgeDisconnect(error) {
  const code = String(error?.code || '');
  if (code === 'BRIDGE_CLOSED' || code === 'BRIDGE_EXITED') return true;
  const message = String(error?.message || error);
  return /codex-browser-bridge (is closed|exited|stdin)/i.test(message) || /write EOF/i.test(message);
}
try {
  async function startClient() {
    const next = new CodexBridgeClient({
      uploadBase: bridgeUploadBase,
      profile: 'full',
      logFile: bridgeLogPath,
    });
    await next.init();
    if (next.info?.family !== 'edge' || next.info?.type !== 'extension') {
      throw new Error('EDGE_EXTENSION_NOT_CONNECTED');
    }
    return next;
  }
  client = await startClient();
  const cua = new CodexBridgeCua({ client, root: ROOT, uploadBase: bridgeUploadBase });
  let bridgeRestarts = 0;
  async function restartClient() {
    const previous = client;
    const next = await startClient();
    client = next;
    cua.client = next;
    bridgeRestarts += 1;
    try { await previous?.close(); } catch {}
    log(`bridge restarted #${bridgeRestarts}`
      + (previous?.exitInfo ? ` previous_exit=${JSON.stringify(previous.exitInfo)}` : ''));
  }
  const runner = await ImageSearchRunner.fromExistingEdge({ root: ROOT, cua, run: runId, worker: 'coordinator',
    slotWaitMs, engineLimit: 12 });
  const skipEngines = ['google_lens', 'yandex'].filter(engine => !engines.includes(engine));
  const qualityScores = new Map();
  if (frameSelection === 'quality') {
    const candidates = [...new Set(selected.flatMap(row => (row.frames || []).slice(0, 6))
      .filter(ref => fs.existsSync(path.resolve(ROOT, ref))))];
    try {
      const scored = await scoreFramePaths({ root: ROOT, paths: candidates });
      for (const item of scored?.items || []) {
        if (item?.valid !== false) qualityScores.set(path.resolve(ROOT, item.path), Number(item.score));
      }
      state.frames_quality_scored = qualityScores.size;
      log(`frame selection=quality scored=${qualityScores.size}/${candidates.length}`);
    } catch (error) {
      log(`frame quality unavailable; using first frames: ${String(error?.message || error).slice(0, 160)}`);
    }
  }
  const collageTasks = new Set();
  const panelsByPath = new Map();
  if (collageScan) {
    const candidates = [...new Set(selected.flatMap(row => (row.frames || []).slice(0, 6))
      .filter(ref => fs.existsSync(path.resolve(ROOT, ref))))];
    try {
      const detected = await detectCollages({ root: ROOT, paths: candidates,
        outDir: path.join(runDir, 'collage-panels') });
      const byPath = new Map((detected?.items || []).map(item => [path.resolve(ROOT, item.path), item]));
      for (const selectedTask of selected) {
        const refs = (selectedTask.frames || []).filter(ref => fs.existsSync(path.resolve(ROOT, ref)));
        let hits = 0;
        for (const ref of refs) {
          const item = byPath.get(path.resolve(ROOT, ref));
          if (item?.panel_paths?.length) {
            panelsByPath.set(path.resolve(ROOT, ref), {
              layout: item.layout || 'panels', panels: item.panel_paths,
            });
            hits += 1;
          } else if (isCollageSignals(item)) {
            hits += 1;
          }
        }
        if (refs.length && hits >= Math.ceil(Math.min(3, refs.length) * 0.6)) {
          collageTasks.add(selectedTask.task_id);
        }
      }
      state.collage_tasks = collageTasks.size;
      state.collage_panels = panelsByPath.size;
      log(`collage scan tasks=${collageTasks.size}/${selected.length} panel-frames=${panelsByPath.size}`);
    } catch (error) {
      log(`collage scan unavailable; continuing: ${String(error?.message || error).slice(0, 160)}`);
    }
  }

  function frameSeconds(ref) {
    const match = /-(\d+(?:\.\d+)?)s(?:-|\.|$)/.exec(String(ref || '').split('/').pop() || '');
    return match ? Number(match[1]) : null;
  }
  function spreadByTime(candidates, limit) {
    const rows = candidates.map(ref => ({ ref, seconds: frameSeconds(ref),
      score: qualityScores.get(path.resolve(ROOT, ref)) ?? -1 }))
      .filter(row => row.seconds !== null)
      .sort((left, right) => left.seconds - right.seconds);
    if (rows.length <= limit) return rows.map(row => row.ref);
    const min = rows[0].seconds, max = rows.at(-1).seconds;
    const span = Math.max(0.001, max - min);
    const bins = new Map();
    for (const row of rows) {
      const index = Math.min(limit - 1, Math.floor((row.seconds - min) / span * limit));
      if (!bins.has(index)) bins.set(index, []);
      bins.get(index).push(row);
    }
    const selected = [];
    for (let index = 0; index < limit; index++) {
      const bin = bins.get(index);
      if (!bin?.length) continue;
      selected.push(bin.sort((left, right) => right.score - left.score)[0]);
    }
    for (const row of [...rows].sort((left, right) => right.score - left.score)) {
      if (selected.length >= limit) break;
      if (!selected.some(item => item.ref === row.ref)) selected.push(row);
    }
    return selected.sort((left, right) => left.seconds - right.seconds).map(row => row.ref);
  }
  function framesForTask(selectedTask) {
    const candidates = (selectedTask.frames || []).filter(ref => fs.existsSync(path.resolve(ROOT, ref)));
    if (!candidates.length) return selectedTask.frames.slice(0, framesPerTask);
    if (frameSelection === 'quality' && qualityScores.size) {
      if (framesPerTask >= 4 && candidates.length > framesPerTask) {
        return spreadByTime(candidates, framesPerTask);
      }
      const ranked = rankFramesByScore(candidates.map(ref => ({
        path: ref, score: qualityScores.get(path.resolve(ROOT, ref)) ?? -1,
      })), { limit: framesPerTask });
      return ranked.map(row => row.path);
    }
    return selectedTask.frames.slice(0, framesPerTask);
  }
  state.status = 'running';
  const gate = new AdaptiveConcurrency({
    min: adaptiveEnabled ? adaptiveMin : concurrency,
    max: concurrency,
    step: adaptiveStep,
    successesToRaise: 5,
    failuresToLower: 2,
  });
  state.adaptive_limit = gate.limit;
  const resetJobsThisRun = new Set();
  const frameJobs = [];
  for (const selectedTask of selected) {
    const row = {
      task_id: selectedTask.task_id, stage: selectedTask.stage, status: 'queued',
      available_frames: selectedTask.frame_count, started_at_utc: null,
      frames: [], official_matches: [], mapped_scenes: [], outcome: null,
      frames_planned: 0, frames_done: 0, pending_frames: 0, skipped_frames: 0,
      errors: 0, finalized: false, feedback_excluded: 0, feedback_counts: null,
    };
    state.tasks[selectedTask.task_id] = row;
    if (collageTasks.has(selectedTask.task_id)) {
      row.collage = true;
      row.collage_layouts = [];
      log(`task ${selectedTask.task_id} collage detected; searching panels separately`);
    }
    const frames = framesForTask(selectedTask);
    const expanded = [];
    let panelBudget = 8;
    for (const ref of frames) {
      const panelInfo = panelsByPath.get(path.resolve(ROOT, ref));
      if (panelInfo?.panels?.length) {
        if (row.collage_layouts && !row.collage_layouts.includes(panelInfo.layout)) {
          row.collage_layouts.push(panelInfo.layout);
        }
        if (panelBudget <= 0) continue;
        const take = panelInfo.panels.slice(0, panelBudget);
        expanded.push(...take);
        panelBudget -= take.length;
      } else {
        expanded.push(ref);
      }
    }
    row.frames_planned = expanded.length;
    row.pending_frames = expanded.length;
    if (!expanded.length) {
      row.status = 'blocked';
      row.outcome = 'no_frames';
      row.finalized = true;
      row.finished_at_utc = now();
      continue;
    }
    for (const frame of expanded) {
      frameJobs.push({ task_id: selectedTask.task_id, frame, state: 'queued' });
    }
  }
  state.frame_jobs_total = frameJobs.length;
  recomputeTotals();
  save();
  log(`global frame scheduler jobs=${frameJobs.length} max=${concurrency} adaptive=${adaptiveEnabled ? `${adaptiveMin}→${concurrency}` : 'off'}`);

  function syncGateState() {
    state.active_frames = gate.active;
    state.adaptive_limit = gate.limit;
    state.adaptive_events = gate.events.slice(-20);
  }

  function finalizeTask(row) {
    if (!row || row.finalized) return;
    row.finalized = true;
    if (!row.outcome) {
      const blockedFrame = row.frames.find(frame => frame.status === 'blocked');
      if (blockedFrame) {
        row.status = 'blocked';
        row.outcome = blockedFrame.error || blockedFrame.blocked_reason || 'frame_blocked';
      } else if (state.stop_reason) {
        row.status = 'blocked';
        row.outcome = state.stop_reason;
      } else if (row.errors && !row.frames.some(frame => frame.status === 'complete')) {
        row.status = 'error';
        row.outcome = 'error';
      } else {
        row.status = 'complete';
        row.outcome = row.mapped_scenes.length ? 'official_mapped'
          : row.official_matches.length ? 'official_unmapped' : 'no_official_match';
      }
    }
    row.finished_at_utc = row.finished_at_utc || now();
    recomputeTotals();
    save();
  }

  function skipFrame(job, reason) {
    if (job.state !== 'queued') return;
    job.state = 'skipped';
    const row = state.tasks[job.task_id];
    row.skipped_frames += 1;
    row.frames.push({ path: job.frame, status: 'skipped', error: reason });
    row.frames_done += 1;
    row.pending_frames = Math.max(0, row.pending_frames - 1);
    state.frame_jobs_done += 1;
    if (row.pending_frames === 0) finalizeTask(row);
  }

  async function runFrame(job) {
    const taskId = job.task_id;
    const row = state.tasks[taskId];
    row.status = 'running';
    row.started_at_utc ||= now();
    const frame = job.frame;
    const absolute = path.resolve(ROOT, frame);
    if (!fs.existsSync(absolute)) {
      row.frames.push({ path: frame, status: 'blocked', error: 'FRAME_MISSING' });
      log(`frame ${taskId} ${path.basename(frame)} missing`);
      return { neutral: true };
    }
    await waitIfPaused();
    if (state.stop_reason) {
      skipFrame(job, state.stop_reason);
      return { neutral: true };
    }
    let metadata;
    try {
      metadata = buildFrameMetadata(fs.readFileSync(absolute), frame);
      if (forceTask && runner?.jobs?.resetJob) {
        try {
          const jobId = runner.jobs.idForSha(metadata.sha256);
          await runner.jobs.resetJob(jobId, { keepReady: false });
        } catch {
          /* ignore non-existent jobs */
        }
      }
      log(`frame ${taskId} ${path.basename(frame)} run active=${gate.active}/${gate.limit}`);
      let result;
      try {
        result = await runner.runImage(metadata, { maxCollects, retryDelayMs: 750, skipEngines });
      } catch (error) {
        if (!job.bridge_retry && isBridgeDisconnect(error)) {
          job.bridge_retry = true;
          log(`frame ${taskId} ${path.basename(frame)} bridge lost (${error?.code || 'EOF'}); restarting and retrying once`);
          await restartClient();
          result = await runner.runImage(metadata, { maxCollects, retryDelayMs: 750, skipEngines });
        } else {
          throw error;
        }
      }
      const summary = summarizeImageSearch(result);
      // A cached or partially collected job has no new result record for
      // engines that were already settled; read the committed job state so
      // prior official matches are not silently dropped.
      const records = recordsFromResult(result);
      const feedback = feedbackForTask(ROOT, taskId);
      row.feedback_counts = feedback.counts;
      const mappedAll = mapOfficialMatches(records, urlMap, { studioHosts });
      const official = mappedAll.official.filter(item => !feedbackExcludesResult(feedback, item));
      const excludedCount = mappedAll.official.length - official.length;
      const mapped = {
        official,
        mapped: official.filter(item => item.mapped),
        unmapped: official.filter(item => !item.mapped),
      };
      const classification = classifyEngineBlocks(result);
      const stop = classification.stop;
      const engineBlocks = classification.blocked;
      const frameRow = {
        path: frame,
        sha256: metadata.sha256,
        job_id: result.job_id,
        status: 'complete',
        blocked_reason: stop,
        blocked_engines: engineBlocks,
        engines: summary.engines,
        official_matches: mapped.official,
        mapped_scenes: mapped.mapped,
        unmapped_official: mapped.unmapped,
        collected_rounds: result.collected_rounds,
        pretab_retries: result.pretab_retries || [],
        pretab_retry_errors: result.pretab_retry_errors || [],
        unselected_retries: result.unselected_retries || [],
        recovery_errors: result.recovery_errors || [],
        timings_ms: result.timings_ms,
        tab_cleanup: result.record?.tab_cleanup || [],
        feedback_excluded: excludedCount,
      };
      row.frames.push(frameRow);
      row.feedback_excluded += excludedCount;
      for (const match of mapped.official) {
        if (!row.official_matches.some(item => item.url === match.url)) row.official_matches.push(match);
      }
      for (const match of mapped.mapped) {
        if (!row.mapped_scenes.some(item => item.scene_id === match.scene_id)) row.mapped_scenes.push(match);
      }
      writeJsonAtomic(path.join(outDir, `${taskId}-${metadata.sha256.slice(0, 12)}.json`), frameRow);
      recomputeTotals();
      save();
      log(`frame ${taskId} ${path.basename(frame)} ${stop || (mapped.mapped.length ? `mapped=${mapped.mapped.length}` : 'no_official_match')}`
        + (excludedCount ? ` feedback_excluded=${excludedCount}` : '')
        + (engineBlocks.length ? ` blocked_engines=${engineBlocks.map(item => `${item.engine}:${item.status}`).join(',')}` : ''));
      if (stop) {
        row.status = 'blocked';
        row.outcome = stop;
        if (!state.stop_reason) state.stop_reason = stop;
        return { blocked: true };
      }
      return { success: true };
    } catch (error) {
      row.frames.push({ path: frame, status: 'error', error: String(error?.message || error).slice(0, 500) });
      row.errors += 1;
      row.error = String(error?.message || error).slice(0, 500);
      state.error_count = (state.error_count || 0) + 1;
      log(`frame ${taskId} ${path.basename(frame)} error ${row.error}`);
      if (!state.stop_reason && state.error_count >= maxErrors) {
        state.stop_reason = 'error_budget';
        log(`error budget reached (${state.error_count}/${maxErrors})`);
      }
      return { failure: true };
    } finally {
      row.frames_done += 1;
      row.pending_frames = Math.max(0, row.pending_frames - 1);
      state.frame_jobs_done += 1;
      if (row.pending_frames === 0) finalizeTask(row);
    }
  }

  let cursor = 0;
  async function worker() {
    for (;;) {
      await waitIfPaused();
      if (state.stop_reason) return;
      await gate.acquire();
      syncGateState();
      let outcome = {};
      try {
        if (state.stop_reason) return;
        const index = cursor++;
        if (index >= frameJobs.length) return;
        const job = frameJobs[index];
        if (job.state !== 'queued') continue;
        job.state = 'running';
        const row = state.tasks[job.task_id];
        if (row.finalized || row.status === 'blocked') {
          skipFrame(job, row.outcome || 'task_blocked');
          continue;
        }
        outcome = await runFrame(job);
        if (job.state !== 'skipped') job.state = 'done';
      } finally {
        gate.release(outcome);
        syncGateState();
      }
    }
  }

  if (frameJobs.length) await Promise.all(Array.from({ length: Math.min(concurrency, frameJobs.length) }, () => worker()));
  gate.close();
  for (const job of frameJobs) if (job.state === 'queued') {
    job.state = 'skipped';
    state.frame_jobs_done += 1;
    const row = state.tasks[job.task_id];
    if (!row) continue;
    row.skipped_frames += 1;
    row.frames.push({ path: job.frame, status: 'skipped', error: state.stop_reason || 'stopped' });
    row.frames_done += 1;
    row.pending_frames = Math.max(0, row.pending_frames - 1);
  }
  for (const row of Object.values(state.tasks)) finalizeTask(row);
  syncGateState();
  for (const ownedTab of runner.tabs.values()) { try { await ownedTab.close(); } catch { /* already gone */ } }
  runner.tabs.clear();
  try { await runner.reapSettledSearchSlots(); } catch { /* slots settle on the next run */ }
  recomputeTotals();
  state.status = state.stop_reason ? 'blocked' : 'complete';
  state.finished_at_utc = now();
  recomputeTotals();
  save();
} catch (error) {
  fatal = String(error?.message || error).slice(0, 800);
  state.status = 'error';
  state.error = fatal;
  state.finished_at_utc = now();
  save();
  log(`fatal ${fatal}`);
} finally {
  try { await client?.close(); } catch {}
}
console.log(JSON.stringify({ run_id: runId, state: relative(statePath), status: state.status,
  totals: state.totals, stop_reason: state.stop_reason, fatal, cloud_writes: 0 }, null, 1));
if (fatal) process.exitCode = 1;
