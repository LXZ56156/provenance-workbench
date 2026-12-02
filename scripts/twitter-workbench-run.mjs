#!/usr/bin/env node
/**
 * My Twitter workbench data front-end runner.
 *
 * Stages: scan -> ingest -> frames -> match -> image_search -> leads -> segments.
 * Defaults: 0 cloud writes, no full media download, no image-search submission.
 *
 * Usage:
 *   node scripts/twitter-workbench-run.mjs --run-id twitter-workbench-20261027 \
 *     --stages scan,ingest,frames,match,image_search,leads,segments [--limit N] [--image-limit N]
 *     [--image-concurrency N] [--image-frames N] [--leads-concurrency N] [--frame-selection quality|first] [--dry-run] [--force] [--fresh] [--quality]
 *     [--tasks TW-0001,TW-0002] [--force-task] [--scan-ref runs/<scan-run>/scan]
 */
import './lib/cache-paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanInventory } from './lib/pikpak-inventory.mjs';
import { listPage } from './lib/pikpak-cli.mjs';
import {
  MY_TWITTER_ROOT_ID, MY_TWITTER_ROOT_NAME,
  buildFrameIndex, discoverTasks, nextTaskNumber, planIngest, readAllTasks, readScanFiles,
  selectTasksNeedingFrames, taskStub,
} from './lib/twitter-workbench.mjs';
import { applyProfileToEnv, readRuntimeProfile } from './lib/runtime-profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_STAGES = ['scan', 'ingest', 'frames', 'match', 'image_search', 'leads', 'segments'];
const FRAME_RUN_ID = 'twitter-workbench-frames-current';
const IMAGE_SEARCH_CURRENT = 'runs/twitter-image-search-current/pilot-state.json';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function fail(code, detail = '') {
  const error = new Error(detail ? `${code}: ${detail}` : code);
  error.code = code;
  return error;
}
function now() { return new Date().toISOString(); }
function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`);
  try {
    fs.renameSync(temporary, file);
  } catch {
    fs.rmSync(file, { force: true });
    fs.renameSync(temporary, file);
  }
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function relative(file) { return path.relative(ROOT, file).replaceAll('\\', '/'); }
function logLine(file, message) {
  const line = `[${now()}] ${message}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${line}\n`);
  console.log(line);
}
function validateId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || value.includes('..')) {
    throw fail('INVALID_IDENTIFIER', label);
  }
}
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}
function acquireGlobalLock(runId) {
  const lock = path.join(ROOT, 'runs', '.twitter-workbench-run.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, run_id: runId, started_at_utc: now() }), { flag: 'wx' });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = readJson(lock, {});
      if (processAlive(Number(owner.pid))) throw fail('RUN_LOCK_BUSY', `pid ${owner.pid} run ${owner.run_id}`);
      fs.rmSync(lock, { force: true });
    }
  }
  throw fail('RUN_LOCK_BUSY');
}
function runProcess(command, args, { logFile, env = {}, onSpawn = null } = {}) {
  return new Promise((resolve, reject) => {
    const descriptor = fs.openSync(logFile, 'a');
    fs.writeSync(descriptor, `\n--- ${now()} ${command} ${args.join(' ')} ---\n`);
    const profileEnv = applyProfileToEnv(readRuntimeProfile(ROOT), process.env);
    const child = spawn(command, args, {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', descriptor, descriptor],
      env: { ...profileEnv, ...env },
    });
    fs.closeSync(descriptor);
    if (onSpawn) onSpawn(child);
    child.on('error', error => reject(fail('PROCESS_START_FAILED', String(error?.message || error))));
    child.on('close', code => resolve({ code, signal: null }));
  });
}
function readRootId() {
  const project = readJson(path.join(ROOT, 'state/project.json'), {});
  const value = project?.my_twitter?.latest_live_inventory_readback?.root_id;
  return typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) ? value : MY_TWITTER_ROOT_ID;
}

function latestPilotState() {
  const current = path.join(ROOT, IMAGE_SEARCH_CURRENT);
  const currentState = readJson(current, null);
  if (currentState && ['complete', 'blocked', 'partial'].includes(currentState.status)
    && Object.keys(currentState.tasks || {}).length) {
    return { path: current, mtime: Date.now(), current: true };
  }
  const runsDir = path.join(ROOT, 'runs');
  if (!fs.existsSync(runsDir)) return null;
  const rows = [];
  for (const name of fs.readdirSync(runsDir)) {
    if (!/^twitter-image-search-pilot-/.test(name)) continue;
    const file = path.join(runsDir, name, 'pilot-state.json');
    const value = readJson(file, null);
    if (value?.status !== 'complete') continue;
    try { rows.push({ path: file, mtime: fs.statSync(file).mtimeMs }); } catch { /* ignore */ }
  }
  rows.sort((left, right) => right.mtime - left.mtime);
  return rows[0] || null;
}

function imageSearchSlotCount() {
  const registry = readJson(path.join(ROOT, 'runs/image-search-browser-coordination/browser-slots.json'), null);
  return Object.keys(registry?.jobs || {}).length;
}

function shouldUnexcludeForImageSearch(taskId, taskRecord, frameIndex) {
  const fbPath = path.join(ROOT, 'state/search-feedback', `${taskId}.json`);
  if (fs.existsSync(fbPath)) {
    try {
      const fb = JSON.parse(fs.readFileSync(fbPath, 'utf8'));
      if ((fb?.events || []).some(e => e.label === 'wrong')) {
        return true;
      }
    } catch { /* ignore */ }
  }
  if (frameIndex && frameIndex.has(taskId)) {
    const currentFrameCount = (frameIndex.get(taskId) || []).length;
    const previouslySearchedFrames = Number(taskRecord?.frames || 0);
    if (currentFrameCount > previouslySearchedFrames && currentFrameCount >= 3) {
      return true;
    }
  }
  if (taskRecord?.status === 'blocked') {
    const outcome = String(taskRecord?.outcome || '');
    if (['blocked_bridge', 'blocked_captcha', 'blocked_policy'].includes(outcome)) {
      return true;
    }
  }
  return false;
}

function imageSearchProcessedTasks(frameIndex = null) {
  const tasks = {};
  const runsDir = path.join(ROOT, 'runs');
  if (fs.existsSync(runsDir)) {
    for (const name of fs.readdirSync(runsDir)) {
      const state = readJson(path.join(runsDir, name, 'pilot-state.json'), null);
      if (!state?.tasks) continue;
      for (const [taskId, task] of Object.entries(state.tasks)) {
        if (!/^TW-/.test(taskId)) continue;
        if (!['complete', 'blocked'].includes(task?.status)) continue;
        const frames = Array.isArray(task.frames) ? task.frames.length : 0;
        const available = Number.isSafeInteger(task.available_frames) ? task.available_frames : null;
        const isTransientError = ['error_budget', 'error', 'capacity_full'].includes(task?.outcome);
        const covered = (task.status === 'blocked' && !isTransientError)
          || (available !== null && frames >= Math.min(3, available))
          || (available === null && Number(state?.frames_per_task) >= 3 && frames >= 3);
        if (!covered) continue;
        if (shouldUnexcludeForImageSearch(taskId, task, frameIndex)) continue;
        tasks[taskId] = { status: task.status, outcome: task.outcome || null, frames, source: name };
      }
    }
  }
  const processed = readJson(path.join(ROOT, 'runs/twitter-image-search-current/processed.json'), null);
  for (const [taskId, task] of Object.entries(processed?.tasks || {})) {
    if (['error_budget', 'error', 'capacity_full'].includes(task?.outcome)) continue;
    if (shouldUnexcludeForImageSearch(taskId, task, frameIndex)) continue;
    if (!tasks[taskId]) tasks[taskId] = task;
  }
  return tasks;
}

const runId = arg('run-id', `twitter-workbench-${stamp()}`);
validateId(runId, '--run-id');
const runDir = path.resolve(ROOT, 'runs', runId);
if (path.relative(path.join(ROOT, 'runs'), runDir).startsWith('..')) throw fail('RUN_OUTSIDE_RUNS');
const stages = String(arg('stages', ALLOWED_STAGES.join(',')))
  .split(',').map(value => value.trim()).filter(Boolean);
if (!stages.length || stages.some(stage => !ALLOWED_STAGES.includes(stage))) {
  throw fail('INVALID_STAGES', stages.join(','));
}
const dryRun = flag('dry-run');
const force = flag('force');
const quality = !flag('no-quality');
const deepMode = flag('deep');
const extractFrames = arg('extract-frames', arg('frames', null));
const extractKeep = arg('keep', null);
const resume = flag('resume');
const forceTask = flag('force-task');
const freshMatches = flag('fresh');
const noVlm = flag('no-vlm');
const noRerank = flag('no-rerank');
const fastMode = flag('fast') || process.env.PIKPAK_PRECISION_MAX === '0';
const precisionMax = !fastMode;
const vlmBackend = String(arg('vlm-backend', 'auto') || 'auto').trim().toLowerCase();
if (!['auto', 'local', 'deepseek', 'venice', 'none'].includes(vlmBackend)) {
  throw fail('INVALID_VLM_BACKEND', vlmBackend);
}
const taskFilter = new Set(String(arg('tasks', '')).split(',').map(value => value.trim()).filter(Boolean));
for (const taskId of taskFilter) validateId(taskId, '--tasks');
const limit = Number(arg('limit', '0'));
if (!Number.isSafeInteger(limit) || limit < 0) throw fail('INVALID_LIMIT');
const mineReruns = flag('mine-reruns');
if (mineReruns && !taskFilter.size) {
  const { mineRerunOpportunities } = await import('./mine-rerun-opportunities.mjs');
  const opps = mineRerunOpportunities(ROOT);
  const minedLimit = limit > 0 ? limit : 5;
  for (const o of opps.slice(0, minedLimit)) taskFilter.add(o.task_id);
  console.log(`[mine-reruns] 自动锁定 ${taskFilter.size} 个高潜力重跑任务: ${[...taskFilter].join(',')}`);
}
const imageLimit = Number(arg('image-limit', '20'));
if (!Number.isSafeInteger(imageLimit) || imageLimit < 0 || imageLimit > 500) throw fail('INVALID_IMAGE_LIMIT');
const imageConcurrency = Number(arg('image-concurrency', '5'));
if (!Number.isSafeInteger(imageConcurrency) || imageConcurrency < 1 || imageConcurrency > 20) {
  throw fail('INVALID_IMAGE_CONCURRENCY');
}
const imageFrames = Number(arg('image-frames', '3'));
if (!Number.isSafeInteger(imageFrames) || imageFrames < 1 || imageFrames > 8) throw fail('INVALID_IMAGE_FRAMES');
const adaptive = !flag('no-adaptive');
const publishCurrent = !flag('no-publish-current');
const leadsConcurrency = Number(arg('leads-concurrency', '2'));
if (!Number.isSafeInteger(leadsConcurrency) || leadsConcurrency < 1 || leadsConcurrency > 4) {
  throw fail('INVALID_LEADS_CONCURRENCY');
}
const concurrency = Number(arg('concurrency', '2'));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw fail('INVALID_CONCURRENCY');
const proxy = String(arg('proxy', process.env.PIKPAK_FRAME_PROXY || 'http://127.0.0.1:7897'));
try {
  const parsed = new URL(proxy);
  if (parsed.protocol !== 'http:' || !parsed.hostname) throw new Error('invalid');
} catch { throw fail('INVALID_PROXY'); }
function findLatestScanRef() {
  const runsDir = path.join(ROOT, 'runs');
  if (!fs.existsSync(runsDir)) return null;
  const rows = [];
  for (const name of fs.readdirSync(runsDir)) {
    const checkpoint = path.join(runsDir, name, 'scan', 'checkpoint.json');
    if (!fs.existsSync(checkpoint)) continue;
    try { rows.push({ ref: path.join('runs', name, 'scan').replaceAll('\\', '/'), mtime: fs.statSync(checkpoint).mtimeMs }); }
    catch { /* ignore */ }
  }
  rows.sort((left, right) => right.mtime - left.mtime);
  return rows[0]?.ref || null;
}
const scanRef = arg('scan-ref', null) || (!stages.includes('scan') ? findLatestScanRef() : null);
const scanDir = scanRef
  ? path.resolve(ROOT, scanRef)
  : path.join(runDir, 'scan');
if (scanRef && (path.relative(path.join(ROOT, 'runs'), scanDir).startsWith('..') || !fs.existsSync(path.join(scanDir, 'checkpoint.json')))) {
  throw fail('INVALID_SCAN_REF');
}
const rootId = readRootId();
const runStatePath = path.join(runDir, 'run-state.json');
const publishedStatePath = path.join(ROOT, 'runs', 'twitter-match-current', 'run-state.json');
const runLogPath = path.join(runDir, 'run.log');
const autoStatePath = path.join(runDir, 'auto-state.json');
const pauseFile = path.join(runDir, 'pause.flag');

fs.mkdirSync(runDir, { recursive: true });
if (resume) fs.rmSync(pauseFile, { force: true });
let releaseLock = () => {};
const state = {
  schema_version: 1,
  run_id: runId,
  root_id: rootId,
  root_name: MY_TWITTER_ROOT_NAME,
  started_at_utc: now(),
  updated_at_utc: now(),
  status: 'running',
  dry_run: dryRun,
  target_tasks: [...taskFilter],
  stages: {},
  cloud_writes: 0,
  full_media_downloaded: false,
  image_search_submitted: false,
};
function persistState() {
  state.updated_at_utc = now();
  writeJsonAtomic(runStatePath, state);
  // A dry run is an inspection, not the workbench's current pipeline. Do not
  // replace the last real run state with dry-run placeholder stages.
  if (!state.dry_run && publishCurrent && publishedStatePath !== runStatePath) {
    try { writeJsonAtomic(publishedStatePath, state); } catch {}
  }
}
function updateStage(name, patch) {
  state.stages[name] = { ...(state.stages[name] || {}), ...patch, updated_at_utc: now() };
  persistState();
}
function pausedBefore(name) {
  if (!fs.existsSync(pauseFile)) return false;
  updateStage(name, { status: 'paused', reason: 'pause_flag' });
  state.status = 'paused';
  persistState();
  return true;
}
function finish(status, error = null) {
  state.status = status;
  if (error) state.error = error;
  state.finished_at_utc = now();
  persistState();
}

try {
  releaseLock = acquireGlobalLock(runId);
  persistState();
  logLine(runLogPath, `run ${runId} stages=${stages.join(',')} dry_run=${dryRun} root=${rootId}`);

  if (stages.includes('scan')) {
    if (pausedBefore('scan')) throw fail('PAUSED');
    updateStage('scan', { status: 'running', started_at_utc: now() });
    const result = await scanInventory({
      scanDir, listPage, rootId, recursive: true, limit: 500, maxPages: Infinity,
      onPageSaved: ({ ref }) => {
        updateStage('scan', {
          status: 'running',
          pages_saved: (state.stages.scan?.pages_saved || 0) + 1,
          last_page_ref: ref,
        });
      },
    });
    writeJsonAtomic(path.join(runDir, 'scan-summary.json'), result);
    updateStage('scan', {
      status: result.complete ? 'complete' : 'incomplete',
      finished_at_utc: now(),
      counts: result.counts,
      failures: result.failures,
      scan_ref: relative(scanDir),
      summary_ref: relative(path.join(runDir, 'scan-summary.json')),
    });
    logLine(runLogPath, `scan complete=${result.complete} objects=${result.counts?.objects ?? 0} failures=${result.failures?.length ?? 0}`);
    if (!result.complete) throw fail('SCAN_INCOMPLETE');
  } else if (stages.some(stage => ['ingest', 'frames', 'match'].includes(stage)) && !fs.existsSync(path.join(scanDir, 'checkpoint.json'))) {
    throw fail('SCAN_MISSING');
  }

  let ingestResult = null;
  if (stages.includes('ingest')) {
    if (pausedBefore('ingest')) throw fail('PAUSED');
    updateStage('ingest', { status: 'running', started_at_utc: now() });
    const { files } = readScanFiles(scanDir);
    const allTasks = readAllTasks(ROOT);
    const plan = planIngest({ scanFiles: files, tasks: allTasks, rootId, nextId: nextTaskNumber(allTasks) });
    const scanRef = relative(path.join(scanDir, 'checkpoint.json'));
    const ingestRef = relative(path.join(runDir, 'ingest.json'));
    const createdAt = now();
    const created = plan.create.map(item => ({
      task_id: item.task_id,
      sha1: item.sha1,
      file_ids: item.files.map(file => file.id),
      names: item.files.map(file => file.name),
    }));
    const record = {
      schema_version: 1,
      run_id: runId,
      generated_at_utc: createdAt,
      root_id: rootId,
      root_name: MY_TWITTER_ROOT_NAME,
      scan_ref: scanRef,
      scanned_files: files.length,
      created,
      skipped: plan.skipped,
      counts: {
        scanned_files: files.length,
        created: created.length,
        skipped: plan.skipped.length,
        skipped_by_reason: plan.skipped.reduce((counts, row) => {
          counts[row.reason] = (counts[row.reason] || 0) + 1;
          return counts;
        }, {}),
      },
      dry_run: dryRun,
      cloud_writes: 0,
    };
    writeJsonAtomic(path.join(runDir, 'ingest.json'), record);
    if (!dryRun) {
      for (const item of plan.create) {
        const taskFile = path.join(ROOT, 'state/tasks', `${item.task_id}.json`);
        if (fs.existsSync(taskFile)) throw fail('TASK_EXISTS', item.task_id);
        const stub = taskStub({
          taskId: item.task_id, sha1: item.sha1, files: item.files,
          rootName: MY_TWITTER_ROOT_NAME, scanRef, ingestRef, now: createdAt,
        });
        writeJsonAtomic(taskFile, stub);
      }
    }
    ingestResult = record;
    updateStage('ingest', {
      status: dryRun ? 'dry_run' : 'complete',
      finished_at_utc: now(),
      counts: record.counts,
      created: created.map(row => row.task_id),
      ingest_ref: ingestRef,
    });
    logLine(runLogPath, `ingest created=${created.length} skipped=${plan.skipped.length} dry_run=${dryRun}`);
  }

  let framesResult = null;
  if (stages.includes('frames')) {
    if (pausedBefore('frames')) throw fail('PAUSED');
    updateStage('frames', { status: 'running', started_at_utc: now() });
    const tasks = discoverTasks(ROOT);
    const frameIndex = buildFrameIndex(ROOT);
    const minFrames = (force && precisionMax) ? 14 : 3;
    let taskIds = selectTasksNeedingFrames(tasks, frameIndex, minFrames);
    if (!taskFilter.size && precisionMax) {
      // 备注标明合集/分段不彻底的任务，若当前帧数不足 18 帧也自动纳入补帧队列
      const needMore = new Set(taskIds);
      for (const task of tasks) {
        const tid = task.task_id;
        if (needMore.has(tid) || (frameIndex.get(tid) || []).length >= 18) continue;
        const lbl = readJson(path.join(ROOT, 'data/twitter-match/labels', `${tid}.json`), null);
        const notes = String(lbl?.notes || '');
        if (/合集|拼接|多个视频|分段不彻底|多段/.test(notes)) needMore.add(tid);
      }
      taskIds = [...needMore].sort();
    }
    if (taskFilter.size) {
      const known = new Set((tasks || []).map(task => task.task_id));
      taskIds = [...taskFilter].filter(taskId => known.has(taskId));
    }
    if (limit > 0) taskIds = taskIds.slice(0, limit);
    writeJsonAtomic(autoStatePath, {
      schema_version: 1,
      generated_at_utc: now(),
      run_id: runId,
      tasks: taskIds.map(taskId => ({ task_id: taskId, status: 'needs_frames' })),
      cloud_writes: 0,
    });
    if (!taskIds.length) {
      updateStage('frames', { status: 'complete', finished_at_utc: now(), selected: 0, prepared: 0, blocked: 0 });
      logLine(runLogPath, 'frames selected=0');
    } else if (dryRun) {
      updateStage('frames', {
        status: 'dry_run', finished_at_utc: now(), selected: taskIds.length,
        auto_state_ref: relative(autoStatePath),
      });
      logLine(runLogPath, `frames dry_run selected=${taskIds.length}`);
    } else {
      const extractor = path.join(ROOT, 'scripts/extract-frames-from-tasks.mjs');
      const args = [
        extractor, '--run-id', FRAME_RUN_ID, '--state', autoStatePath,
        '--concurrency', String(concurrency), '--proxy', proxy,
      ];
      if (quality) args.push('--quality');
      else args.push('--no-quality');
      if (deepMode) args.push('--deep');
      if (fastMode) args.push('--fast');
      if (extractFrames) args.push('--frames', String(extractFrames));
      if (extractKeep) args.push('--keep', String(extractKeep));
      if (force) args.push('--force');
      const framesLog = path.join(runDir, 'frames.log');
      const result = await runProcess(process.execPath, args, {
        logFile: framesLog,
        env: { ...process.env, PIKPAK_BIN: process.env.PIKPAK_BIN || process.env.PIKPAK_EXE || 'pikpak' },
      });
      const reportPath = path.join(ROOT, 'runs', FRAME_RUN_ID, 'extraction-report.json');
      const report = readJson(reportPath, null);
      if (!report) throw fail('FRAME_REPORT_MISSING', relative(reportPath));
      const preparedIds = (report.results || [])
        .filter(row => row.status === 'prepared')
        .map(row => row.task_id);
      framesResult = {
        exit_code: result.code,
        selected: taskIds.length,
        prepared: report?.prepared ?? null,
        blocked: report?.blocked ?? null,
        prepared_ids: preparedIds,
        report_ref: relative(reportPath),
        log_ref: relative(framesLog),
      };
      updateStage('frames', {
        status: result.code === 0 ? 'complete' : 'error',
        finished_at_utc: now(),
        ...framesResult,
        error: result.code === 0 ? undefined : `EXTRACTOR_EXIT_${result.code}`,
      });
      logLine(runLogPath, `frames exit=${result.code} selected=${taskIds.length} prepared=${report?.prepared ?? '?'} blocked=${report?.blocked ?? '?'}`);
      if (result.code !== 0) throw fail('FRAME_EXTRACTION_FAILED', `exit ${result.code}`);
    }
  }

  const isLikelyCompilation = tid => {
    const currentResults = readJson(path.join(ROOT, 'runs/twitter-match-current/results.json'), null);
    const entry = (currentResults?.tasks || []).find(row => row.task_id === tid);
    const lbl = readJson(path.join(ROOT, 'data/twitter-match/labels', `${tid}.json`), null);
    const notes = String(lbl?.notes || '');
    if (/合集|拼接|多个视频|分段不彻底|多段/.test(notes)) return true;
    const hasSingleSceneGt = Boolean(notes.trim()) && (
      /^[A-Za-z0-9 &.'’_-]+-[^\n-]{3,}/.test(notes.trim())
      || /(?:正解|肉眼确认|scene_id|https?:\/\/)/i.test(notes)
    );
    if (hasSingleSceneGt) return false;
    if (entry?.compilation) return true;
    return /\bcompilation\b|#pmv/i.test(String(entry?.task_name || ''));
  };

  if (stages.includes('match')) {
    if (pausedBefore('match')) throw fail('PAUSED');
    const preparedIds = framesResult?.prepared_ids || [];
    let matchTaskIds = taskFilter.size ? [...taskFilter] : null;
    if (matchTaskIds && stages.includes('segments')) {
      matchTaskIds = matchTaskIds.filter(tid => !isLikelyCompilation(tid));
    }
    if (dryRun) {
      updateStage('match', { status: 'dry_run', finished_at_utc: now(), targeted_tasks: preparedIds.length });
      logLine(runLogPath, `match dry_run targeted=${preparedIds.length}`);
    } else if (matchTaskIds && matchTaskIds.length === 0) {
      updateStage('match', { status: 'complete', finished_at_utc: now(), skipped_for_segments: true, targeted_tasks: 0 });
      logLine(runLogPath, 'match skipped=all_compilations_deferred_to_segments');
    } else {
      updateStage('match', { status: 'running', started_at_utc: now() });
      const python = path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
      if (!fs.existsSync(python)) throw fail('VISION_PYTHON_MISSING');
      const batch = path.join(ROOT, 'scripts/twitter-match-batch.py');
      // Recompute the full pool after new frames: previously blocked_no_frames
      // tasks extracted in an earlier run must also be reconsidered. Local
      // scoring is deterministic and cheap; no cloud/network is used.
      const skipPreLeadsVlm = Boolean(noVlm || (stages.includes('leads') && taskFilter.size > 0));
      const args = [batch, '--run-id', 'twitter-match-current', '--force', '--vlm-backend', vlmBackend];
      if (precisionMax) args.push('--precision-max');
      if (skipPreLeadsVlm) args.push('--no-vlm');
      if (noRerank) args.push('--no-rerank');
      if (freshMatches) args.push('--fresh');
      if (freshMatches && matchTaskIds?.length) args.push('--vlm-refresh');
      if (matchTaskIds?.length) args.push('--tasks', matchTaskIds.join(','));
      const matchLog = path.join(runDir, 'match.log');
      const result = await runProcess(python, args, { logFile: matchLog });
      const batchStatePath = path.join(ROOT, 'runs', 'twitter-match-current', 'batch-state.json');
      const batchState = readJson(batchStatePath, null);
      const isPaused = result.code === 75 || fs.existsSync(pauseFile);
      updateStage('match', {
        status: result.code === 0 ? 'complete' : (isPaused ? 'paused' : 'error'),
        finished_at_utc: now(),
        exit_code: result.code,
        targeted_tasks: preparedIds.length,
        batch_state: batchState ? {
          status: batchState.status,
          progress: batchState.progress,
          counts: batchState.counts,
        } : null,
        batch_state_ref: relative(batchStatePath),
        log_ref: relative(matchLog),
        reason: isPaused ? 'pause_flag' : undefined,
        error: (result.code === 0 || isPaused) ? undefined : `BATCH_EXIT_${result.code}`,
      });
      logLine(runLogPath, `match exit=${result.code} targeted=${preparedIds.length} batch=${batchState?.status || '?'}`);
      if (isPaused) throw fail('PAUSED');
      if (result.code !== 0) throw fail('MATCH_FAILED', `exit ${result.code}`);
    }
  }

  if (stages.includes('image_search')) {
    if (pausedBefore('image_search')) throw fail('PAUSED');
    const pilotRunId = `${runId}-image-search`;
    const pilotStatePath = path.join(ROOT, 'runs', pilotRunId, 'pilot-state.json');
    const currentPilotPath = path.join(ROOT, IMAGE_SEARCH_CURRENT);
    const pilotLimit = imageLimit === 0 ? 500 : imageLimit;
    const pilotArgs = [path.join(ROOT, 'scripts/twitter-image-search-pilot.mjs'),
      '--run-id', pilotRunId, '--limit', String(pilotLimit), '--frames', String(Math.min(6, imageFrames)),
      '--concurrency', String(imageConcurrency), '--slot-wait-ms', '120000',
      '--pause-file', pauseFile,
      '--results', 'runs/twitter-match-current/results.json'];
    if (!adaptive) pilotArgs.push('--no-adaptive');
    if (!publishCurrent) pilotArgs.push('--no-publish-current');
    if (taskFilter.size) {
      pilotArgs.push('--task', [...taskFilter].join(','));
      if (forceTask) pilotArgs.push('--force-task');
    }
    const processedTasks = imageSearchProcessedTasks(buildFrameIndex(ROOT));
    const excludePath = path.join(runDir, 'image-search-exclude.json');
    writeJsonAtomic(excludePath, { schema_version: 1, tasks: processedTasks });
    pilotArgs.push('--exclude-state', excludePath);
    if (dryRun) pilotArgs.push('--dry-run');
    updateStage('image_search', { status: 'running', started_at_utc: now(), image_limit: imageLimit,
      image_concurrency: imageConcurrency, adaptive, pilot_ref: relative(pilotStatePath),
      results_ref: 'runs/twitter-match-current/results.json' });
    const pilotLog = path.join(runDir, 'image-search.log');
    let latestPilot = null;
    const result = await runProcess(process.execPath, pilotArgs, { logFile: pilotLog,
      onSpawn: child => {
        if (dryRun) return;
        const timer = setInterval(() => {
          const snapshot = readJson(pilotStatePath, null);
          if (!snapshot) return;
          latestPilot = snapshot;
          const running = Object.entries(snapshot.tasks || {})
            .filter(([, value]) => value?.status === 'running').map(([taskId]) => taskId);
          updateStage('image_search', {
            status: snapshot.status === 'paused' ? 'paused' : 'running',
            tasks_selected: snapshot.totals?.tasks_selected ?? null,
            tasks_complete: snapshot.totals?.tasks_complete ?? null,
            frames: snapshot.totals?.frames ?? null,
            official_matches: snapshot.totals?.official_matches ?? null,
            mapped_scenes: snapshot.totals?.mapped_scenes ?? null,
            no_official_match: snapshot.totals?.no_official_match ?? null,
            feedback_excluded: snapshot.totals?.feedback_excluded ?? null,
            blocked_policy: snapshot.totals?.blocked_policy ?? null,
            blocked_captcha: snapshot.totals?.blocked_captcha ?? null,
            errors: snapshot.totals?.errors ?? null,
            current_task: running[0] || null,
            active_tasks: running.length,
            active_frames: snapshot.active_frames ?? null,
            adaptive_limit: snapshot.adaptive_limit ?? null,
            frame_jobs_done: snapshot.frame_jobs_done ?? null,
            frame_jobs_total: snapshot.frame_jobs_total ?? null,
            active_slots: imageSearchSlotCount(),
            state_ref: relative(pilotStatePath),
          });
        }, 1000);
        child.on('close', () => clearInterval(timer));
      } });
    const finalPilot = readJson(pilotStatePath, latestPilot) || {};
    const selectedCount = Number(finalPilot.totals?.tasks_selected || 0);
    const base = {
      finished_at_utc: now(), exit_code: result.code, image_limit: imageLimit,
      image_concurrency: imageConcurrency, adaptive,
      active_frames: 0, adaptive_limit: finalPilot.adaptive_limit ?? null,
      frame_jobs_done: finalPilot.frame_jobs_done ?? null,
      frame_jobs_total: finalPilot.frame_jobs_total ?? null,
      tasks_selected: finalPilot.totals?.tasks_selected ?? 0,
      tasks_complete: finalPilot.totals?.tasks_complete ?? 0,
      frames: finalPilot.totals?.frames ?? 0,
      official_matches: finalPilot.totals?.official_matches ?? 0,
      mapped_scenes: finalPilot.totals?.mapped_scenes ?? 0,
      no_official_match: finalPilot.totals?.no_official_match ?? 0,
      feedback_excluded: finalPilot.totals?.feedback_excluded ?? 0,
      blocked_policy: finalPilot.totals?.blocked_policy ?? 0,
      blocked_captcha: finalPilot.totals?.blocked_captcha ?? 0,
      errors: finalPilot.totals?.errors ?? 0,
      state_ref: relative(pilotStatePath), log_ref: relative(pilotLog),
    };
    if (result.code !== 0 || finalPilot.status === 'error') {
      updateStage('image_search', { ...base, status: 'error', error: `IMAGE_SEARCH_EXIT_${result.code}` });
      throw fail('IMAGE_SEARCH_FAILED', `exit ${result.code}`);
    }
    if (dryRun) {
      updateStage('image_search', { ...base, status: 'dry_run' });
      logLine(runLogPath, `image_search dry_run selected=${selectedCount}`);
    } else if (!selectedCount) {
      updateStage('image_search', { ...base, status: 'complete_no_eligible' });
      logLine(runLogPath, 'image_search complete: no eligible tasks');
    } else {
      const published = { ...finalPilot, published_from_run_id: pilotRunId, published_at_utc: now() };
      if (publishCurrent) {
        if (taskFilter.size > 0 && fs.existsSync(currentPilotPath)) {
          const existingCurrent = readJson(currentPilotPath, null);
          if (existingCurrent && existingCurrent.tasks) {
            const merged = {
              ...existingCurrent,
              published_from_run_id: pilotRunId,
              published_at_utc: now(),
              tasks: { ...existingCurrent.tasks, ...(finalPilot.tasks || {}) },
            };
            writeJsonAtomic(currentPilotPath, merged);
          } else {
            writeJsonAtomic(currentPilotPath, published);
          }
        } else {
          writeJsonAtomic(currentPilotPath, published);
        }
      }
      const processedPath = path.join(ROOT, 'runs/twitter-image-search-current/processed.json');
      const previousProcessed = readJson(processedPath, { tasks: {} }) || { tasks: {} };
      const nextProcessed = { schema_version: 1, updated_at_utc: now(),
        tasks: { ...(previousProcessed.tasks || {}) } };
      for (const [taskId, task] of Object.entries(finalPilot.tasks || {})) {
        if (['complete', 'blocked'].includes(task?.status)) {
          nextProcessed.tasks[taskId] = { status: task.status, outcome: task.outcome || null,
            run_id: pilotRunId, updated_at_utc: now() };
        }
      }
      writeJsonAtomic(processedPath, nextProcessed);
      const stageStatus = finalPilot.status === 'complete' ? 'complete' : finalPilot.status;
      updateStage('image_search', { ...base, status: stageStatus,
        published_ref: publishCurrent ? relative(currentPilotPath) : relative(pilotStatePath),
        tasks_selected: selectedCount });
      updateStage('image_search', { processed_total: Object.keys(nextProcessed.tasks).length });
      logLine(runLogPath, `image_search ${stageStatus} selected=${selectedCount} frames=${base.frames} official=${base.official_matches} errors=${base.errors}`);
    }
  }

  if (stages.includes('leads')) {
    if (pausedBefore('leads')) throw fail('PAUSED');
    const pilotOverride = arg('leads-pilot', null);
    const ownPilotPath = path.join(ROOT, 'runs', `${runId}-image-search`, 'pilot-state.json');
    const pilot = pilotOverride ? { path: path.resolve(ROOT, pilotOverride), current: false }
      : (stages.includes('image_search') && fs.existsSync(ownPilotPath)
        ? { path: ownPilotPath, current: false } : latestPilotState());
    if (!pilot) {
      updateStage('leads', { status: 'skipped_no_pilot', finished_at_utc: now(),
        error: 'No completed twitter-image-search pilot state found' });
      logLine(runLogPath, 'leads skipped: no completed image-search pilot');
    } else if (dryRun) {
      const pilotState = readJson(pilot.path, {});
      updateStage('leads', { status: 'dry_run', finished_at_utc: now(), pilot_ref: relative(pilot.path),
        targeted_tasks: (pilotState.selected || []).length });
      logLine(runLogPath, `leads dry_run pilot=${relative(pilot.path)}`);
    } else {
      updateStage('leads', { status: 'running', started_at_utc: now(), pilot_ref: relative(pilot.path) });
      const textRunId = `${runId}-text`;
      const textLog = path.join(runDir, 'leads-text.log');
      const textResult = await runProcess(process.execPath, [
        path.join(ROOT, 'scripts/twitter-image-text-candidates.mjs'),
        '--pilot', pilot.path, '--run-id', textRunId, '--write',
        ...(taskFilter.size ? ['--tasks', [...taskFilter].join(',')] : []),
      ], { logFile: textLog });
      const textSummary = readJson(path.join(ROOT, 'runs', textRunId, 'summary.json'), null);
      if (textResult.code !== 0) {
        updateStage('leads', { status: 'error', finished_at_utc: now(), exit_code: textResult.code,
          phase: 'text_candidates', log_ref: relative(textLog), error: `TEXT_CANDIDATES_EXIT_${textResult.code}` });
        throw fail('LEADS_TEXT_FAILED', `exit ${textResult.code}`);
      }
      const taskIds = (readJson(pilot.path, {})?.selected || []).map(row => row.task_id)
        .filter(taskId => taskId && (!taskFilter.size || taskFilter.has(taskId)));
      const watermarkRunId = `${runId}-watermark`;
      const watermarkLog = path.join(runDir, 'leads-watermark.log');
      const watermarkResult = await runProcess(process.execPath, [
        path.join(ROOT, 'scripts/twitter-watermark-scan.mjs'),
        '--run-id', watermarkRunId, '--tasks', taskIds.join(','), '--write',
      ], { logFile: watermarkLog });
      if (watermarkResult.code !== 0) {
        updateStage('leads', { status: 'error', finished_at_utc: now(), exit_code: watermarkResult.code,
          phase: 'watermark', log_ref: relative(watermarkLog), error: `WATERMARK_EXIT_${watermarkResult.code}` });
        throw fail('LEADS_WATERMARK_FAILED', `exit ${watermarkResult.code}`);
      }
      const watermarkSummary = readJson(path.join(ROOT, 'runs', watermarkRunId, 'summary.json'), null);
      const groupSize = Math.max(1, Math.ceil(taskIds.length / leadsConcurrency));
      const groups = [];
      for (let index = 0; index < taskIds.length; index += groupSize) groups.push(taskIds.slice(index, index + groupSize));
      if (!groups.length) groups.push([]);
      const officialRuns = await Promise.all(groups.map(async (group, index) => {
        const groupSuffix = leadsConcurrency > 1 ? `-${index}` : '';
        const officialRunId = `${runId}-official${groupSuffix}`;
        const officialLog = path.join(runDir, `leads-official${groupSuffix}.log`);
        const args = [path.join(ROOT, 'scripts/twitter-official-page-lookup.mjs'),
          '--run-id', officialRunId, '--tasks', group.join(','), '--max-leads', '10', '--write'];
        const result = await runProcess(process.execPath, args, { logFile: officialLog });
        return { run_id: officialRunId, log: officialLog, result,
          summary: readJson(path.join(ROOT, 'runs', officialRunId, 'summary.json'), null) };
      }));
      const sumField = field => officialRuns.reduce((sum, row) => sum + Number(row.summary?.[field] || 0), 0);
      const providers = {};
      for (const row of officialRuns) {
        for (const [key, value] of Object.entries(row.summary?.providers || {})) {
          providers[key] = (providers[key] || 0) + Number(value || 0);
        }
      }
      const blockedGroup = officialRuns.find(row => ['blocked_bridge', 'blocked_captcha', 'blocked_policy']
        .includes(row.summary?.status));
      const officialSummary = {
        status: blockedGroup?.summary?.status
          || (sumField('search_errors') ? 'partial' : (sumField('official_found') ? 'official_found' : 'complete')),
        official_found: sumField('official_found'), official_weak: sumField('official_weak'),
        no_official_result: sumField('no_official_result'), blocked_bridge: sumField('blocked_bridge'),
        blocked_captcha: sumField('blocked_captcha'), blocked_policy: sumField('blocked_policy'),
        search_errors: sumField('search_errors'), bridge_retries: sumField('bridge_retries'),
        cache_hits: sumField('cache_hits'), visual_verified: sumField('visual_verified'),
        visual_needs_review: sumField('visual_needs_review'), visual_unavailable: sumField('visual_unavailable'),
        visual_errors: sumField('visual_errors'), partial: officialRuns.some(row => row.summary?.partial),
        providers,
      };
      const officialResult = { code: Math.max(...officialRuns.map(row => Number(row.result?.code || 0))) };
      const officialLog = officialRuns[0].log;
      const status = officialSummary.status === 'blocked_bridge' ? 'blocked_bridge'
        : officialSummary.status === 'blocked_captcha' || officialSummary.status === 'blocked_policy'
          ? officialSummary.status : officialResult.code === 0 ? 'complete' : 'error';
      updateStage('leads', {
        status, finished_at_utc: now(),
        exit_code: officialResult.code,
        leads_concurrency: leadsConcurrency,
        official_groups: officialRuns.length,
        pilot_ref: relative(pilot.path),
        text_summary_ref: relative(path.join(ROOT, 'runs', textRunId, 'summary.json')),
        watermark_summary_ref: relative(path.join(ROOT, 'runs', watermarkRunId, 'summary.json')),
        watermark_handles: watermarkSummary?.handles ?? null,
        watermark_brands: watermarkSummary?.brands ?? null,
        official_summary_ref: relative(path.join(ROOT, 'runs', officialRuns[0].run_id, 'summary.json')),
        official_summary_refs: officialRuns.map(row => relative(path.join(ROOT, 'runs', row.run_id, 'summary.json'))),
        catalog_leads: textSummary?.totals?.catalog_candidates ?? null,
        strong_leads: textSummary?.totals?.strong ?? null,
        external_only_tasks: textSummary?.totals?.tasks_external_only ?? null,
        official_found: officialSummary.official_found,
        official_weak: officialSummary.official_weak,
        no_official_result: officialSummary.no_official_result,
        blocked_bridge: officialSummary.blocked_bridge,
        visual_verified: officialSummary.visual_verified,
        visual_needs_review: officialSummary.visual_needs_review,
        partial: officialSummary.partial,
        log_ref: relative(officialLog),
        error: status === 'error' ? `OFFICIAL_LOOKUP_EXIT_${officialResult.code}` : undefined,
      });
      logLine(runLogPath, `leads text=${textSummary?.totals?.catalog_candidates ?? '?'} watermark=${watermarkSummary?.handles ?? '?'} official=${officialSummary.official_found} groups=${officialRuns.length} status=${status}`);
      if (status === 'error') throw fail('LEADS_OFFICIAL_FAILED', `exit ${officialResult.code}`);

      // Leads 阶段产生最新候选后，若流水线包含了 match，自动针对目标任务执行增量重匹配
      if (stages.includes('match') && !dryRun) {
        logLine(runLogPath, 're-running visual match with freshly discovered leads and candidates');
        const python = path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
        if (fs.existsSync(python)) {
          const batch = path.join(ROOT, 'scripts/twitter-match-batch.py');
          const rematchArgs = [batch, '--run-id', 'twitter-match-current', '--force', '--fresh', '--vlm-refresh', '--vlm-backend', vlmBackend];
          if (precisionMax) rematchArgs.push('--precision-max');
          if (noVlm) rematchArgs.push('--no-vlm');
          if (noRerank) rematchArgs.push('--no-rerank');
          if (taskFilter.size) rematchArgs.push('--tasks', [...taskFilter].join(','));
          const rematchLog = path.join(runDir, 'rematch-after-leads.log');
          const rematchResult = await runProcess(python, rematchArgs, { logFile: rematchLog });
          logLine(runLogPath, `rematch after leads exit=${rematchResult.code}`);
        }
      }
    }
  }

  if (stages.includes('segments')) {
    if (pausedBefore('segments')) throw fail('PAUSED');
    let segmentTaskIds = taskFilter.size ? [...taskFilter] : null;
    if (segmentTaskIds && stages.includes('match')) {
      const currentResults = readJson(path.join(ROOT, 'runs/twitter-match-current/results.json'), null);
      const resultMap = new Map((currentResults?.tasks || []).map(row => [row.task_id, row]));
      segmentTaskIds = segmentTaskIds.filter(tid => {
        if (isLikelyCompilation(tid)) return true;
        const entry = resultMap.get(tid);
        // Skip single-scene tasks that already passed auto_accept in match.
        if (entry?.stage === 'auto_accept') return false;
        return true;
      });
    }
    if (dryRun) {
      updateStage('segments', { status: 'dry_run', finished_at_utc: now() });
      logLine(runLogPath, 'segments dry_run');
    } else if (segmentTaskIds && segmentTaskIds.length === 0) {
      updateStage('segments', { status: 'complete', finished_at_utc: now(), progress: 100, skipped_no_compilations: true });
      logLine(runLogPath, 'segments skipped=no_compilations');
    } else {
      updateStage('segments', { status: 'running', started_at_utc: now(), progress: 0 });
      const python = path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
      if (!fs.existsSync(python)) throw fail('VISION_PYTHON_MISSING');
      const segmentRunId = `${runId}-segments`;
      const segmentLog = path.join(runDir, 'segments.log');
      const segmentProgressPath = path.join(ROOT, 'runs', segmentRunId, 'segments-progress.json');
      const args = [path.join(ROOT, 'scripts/twitter-segment-match.py'),
        '--run-id', segmentRunId, '--results', 'runs/twitter-match-current/results.json',
        '--catalog', 'data/catalog.sqlite', '--vlm-backend', vlmBackend, '--write'];
      if (noVlm) args.push('--no-vlm');
      if (segmentTaskIds?.length) args.push('--tasks', segmentTaskIds.join(','));
      else args.push('--all');
      const pollTimer = setInterval(() => {
        const segProg = readJson(segmentProgressPath, null);
        if (!segProg) return;
        updateStage('segments', {
          status: 'running',
          progress: Number.isFinite(Number(segProg.progress)) ? Number(segProg.progress) : 0,
          tasks_done: segProg.tasks_done ?? 0,
          tasks_total: segProg.tasks_total ?? null,
          tasks_compilation: segProg.tasks_compilation ?? 0,
          segments: segProg.segments_done ?? 0,
          auto_segments: segProg.auto_segments ?? 0,
          review_segments: segProg.review_segments ?? 0,
          current_task: segProg.current_task || null,
        });
      }, 2000);
      pollTimer.unref?.();
      let result;
      try {
        result = await runProcess(python, args, { logFile: segmentLog });
      } finally {
        clearInterval(pollTimer);
      }
      const summaryPath = path.join(ROOT, 'runs', segmentRunId, 'summary.json');
      const segmentSummary = readJson(summaryPath, null);
      const isPaused = result.code === 75 || fs.existsSync(pauseFile);
      const status = result.code === 0 ? 'complete' : (isPaused ? 'paused' : 'error');
      updateStage('segments', {
        status, finished_at_utc: now(), exit_code: result.code,
        progress: result.code === 0 ? 100 : (state.stages.segments?.progress ?? 0),
        tasks_considered: segmentSummary?.tasks_considered ?? state.stages.segments?.tasks_total ?? null,
        tasks_compilation: segmentSummary?.tasks_compilation ?? state.stages.segments?.tasks_compilation ?? null,
        segments: segmentSummary?.segments ?? state.stages.segments?.segments ?? null,
        auto_segments: segmentSummary?.auto_segments ?? state.stages.segments?.auto_segments ?? null,
        review_segments: segmentSummary?.review_segments ?? state.stages.segments?.review_segments ?? null,
        blocked_segments: segmentSummary?.blocked_segments ?? null,
        feedback_excluded: segmentSummary?.feedback_excluded ?? null,
        summary_ref: relative(summaryPath),
        log_ref: relative(segmentLog),
        reason: isPaused ? 'pause_flag' : undefined,
        error: (result.code === 0 || isPaused) ? undefined : `SEGMENT_MATCH_EXIT_${result.code}`,
      });
      logLine(runLogPath, `segments exit=${result.code} compilation=${segmentSummary?.tasks_compilation ?? '?'} segments=${segmentSummary?.segments ?? '?'}`);
      if (isPaused) throw fail('PAUSED');
      if (result.code !== 0) throw fail('SEGMENT_MATCH_FAILED', `exit ${result.code}`);
    }
  }

  finish('complete');
  console.log(JSON.stringify({
    run_id: runId,
    run_state: runStatePath,
    status: state.status,
    stages: Object.fromEntries(Object.entries(state.stages).map(([name, value]) => [name, value.status])),
    cloud_writes: 0,
  }, null, 2));
} catch (error) {
  const code = error?.code || 'RUN_FAILED';
  const message = String(error?.message || error);
  state.failed_stage = Object.entries(state.stages).reverse().find(([, value]) => value.status === 'running')?.[0] || null;
  finish(code === 'PAUSED' ? 'paused' : 'error', { code, message });
  logLine(runLogPath, `run failed code=${code} message=${message}`);
  console.error(JSON.stringify({ run_id: runId, status: state.status, error: { code, message } }, null, 2));
  process.exitCode = 1;
} finally {
  releaseLock();
}
