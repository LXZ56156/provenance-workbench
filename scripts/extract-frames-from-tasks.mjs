#!/usr/bin/env node
/**
 * Read-only batch frame extraction for tasks that lack local frames.
 *
 * Uses the official pikpak CLI for current file metadata and the existing
 * static-frames helper for bounded HTTP range extraction. It does not change
 * task state, claim tasks, download complete media, or write the cloud.
 *
 * Usage:
 *   node scripts/extract-frames-from-tasks.mjs --run-id phase4-frames-20261025 \
 *     --state state/auto/auto-phase4-20261025.json --concurrency 2
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultHelper, sampleTimes } from './prepare-image-frames.mjs';
import { archiveMetadata } from './lib/pikpak-archive.mjs';
import { rankFrameRecords } from './lib/frame-quality.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const runId = arg('run-id');
if (!runId || !ID.test(runId)) throw new Error('valid --run-id is required');
const statePath = path.resolve(arg('state', path.join(ROOT, 'state/auto/auto-phase4-20261025.json')));
const concurrency = Number(arg('concurrency', '2'));
if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error('--concurrency must be 1–3');
const limit = Number(arg('limit', '0'));
const qualityMode = !process.argv.includes('--no-quality');
const force = process.argv.includes('--force');
const fastMode = process.argv.includes('--fast');
const precisionMax = process.argv.includes('--precision-max') || (!fastMode && process.env.PIKPAK_PRECISION_MAX !== '0');
const deepMode = precisionMax || process.argv.includes('--deep') || Number(arg('frames', '0')) > 3;
const defaultFrames = precisionMax ? '16' : '20';
const defaultKeep = precisionMax ? '14' : '12';
const frameCount = Math.max(4, Math.min(Number(arg('frames', defaultFrames)) || 16, 20));
const keepCount = Math.max(3, Math.min(Number(arg('keep', defaultKeep)) || 14, frameCount));
const visionPython = process.env.PIKPAK_VISION_PYTHON || path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
const proxy = arg('proxy', process.env.PIKPAK_FRAME_PROXY || 'http://127.0.0.1:7897');
const runDir = path.join(ROOT, 'runs', runId);
const workersDir = path.join(runDir, 'workers', 'auto');
const stateFile = path.join(runDir, 'extraction-state.json');
const reportFile = path.join(runDir, 'extraction-report.json');
const indexPath = path.join(ROOT, 'state', 'auto', 'frame-index.json');
fs.mkdirSync(workersDir, { recursive: true });

const autoState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
let taskIds = [...new Set((autoState.tasks || []).filter(task => task.status === 'needs_frames').map(task => task.task_id))];
if (limit > 0) taskIds = taskIds.slice(0, limit);
const extraction = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { schema_version: 1, run_id: runId, tasks: {} };
const existingIndex = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, 'utf8')) : { schema_version: 1, tasks: {} };
const frameIndex = existingIndex.tasks || {};

function save() {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(extraction, null, 2));
}
function saveIndex() {
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });
  const temporary = `${indexPath}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify({ schema_version: 1, updated_at_utc: new Date().toISOString(), tasks: frameIndex }, null, 2));
  fs.renameSync(temporary, indexPath);
}

async function getLive(fileId) {
  let last;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { stdout } = await execFileAsync(process.env.PIKPAK_BIN || 'pikpak', ['get', fileId, '--raw', '-F', 'json'],
        { timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
      const raw = JSON.parse(stdout);
      return { ...archiveMetadata(raw), url: raw.web_content_link };
    } catch (error) {
      last = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 800 * attempt));
    }
  }
  throw new Error(`PIKPAK_GET_FAILED: ${String(last?.message || last).slice(0, 200)}`);
}

function positive(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

async function probeDuration(url) {
  try {
    const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-http_proxy', proxy,
      '-show_entries', 'format=duration', '-of', 'json', url], { timeout: 60000, maxBuffer: 1024 * 1024, windowsHide: true });
    const duration = Number(JSON.parse(stdout)?.format?.duration);
    return Number.isFinite(duration) && duration > 0 ? Number(duration.toFixed(3)) : null;
  } catch { return null; }
}

function evenTimestamps(duration, count) {
  if (count < 2) return [Number((duration * 0.5).toFixed(6))];
  return Array.from({ length: count }, (_, index) =>
    Number((duration * (0.05 + 0.9 * index / (count - 1))).toFixed(6)));
}

function scoreFrames(frames) {
  if (!fs.existsSync(visionPython)) return Promise.reject(new Error('VISION_PYTHON_MISSING'));
  return new Promise((resolve, reject) => {
    const child = spawn(visionPython, ['-I', path.join(ROOT, 'scripts/frame-quality.py')],
      { cwd: ROOT, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`FRAME_QUALITY_FAILED:${stderr.slice(0, 300)}`));
      try { resolve(JSON.parse(stdout).items || []); } catch { reject(new Error('FRAME_QUALITY_INVALID_JSON')); }
    });
    child.stdin.end(JSON.stringify({ paths: frames.map(frame => path.resolve(ROOT, frame.path)) }));
  });
}

function isCompilationTask(taskId, task) {
  const name = String(task?.metadata?.name || '');
  if (/\b(?:compilation|pmv|mashup)\b|合集|拼接/i.test(name)) return true;
  const labelPath = path.join(ROOT, 'data/twitter-match/labels', `${taskId}.json`);
  try {
    if (fs.existsSync(labelPath)) {
      const lbl = JSON.parse(fs.readFileSync(labelPath, 'utf8'));
      const notes = String(lbl?.notes || '');
      if (/合集|拼接|多个视频|分段不彻底|多段|拼凑|多部/i.test(notes)) return true;
    }
  } catch {}
  return false;
}

async function extractOne(taskId) {
  const previous = extraction.tasks[taskId];
  const taskPath = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  if (!fs.existsSync(taskPath)) return { task_id: taskId, status: 'blocked', error_code: 'TASK_NOT_FOUND' };
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  const compBoost = precisionMax && !arg('frames', null) && isCompilationTask(taskId, task);
  const taskFrameCount = compBoost ? 24 : frameCount;
  const keep = deepMode ? (compBoost ? 20 : keepCount) : 3;
  if (!force && previous?.status === 'prepared' && (previous.frames?.length >= keep)) return previous;
  const member = task.members?.[0];
  if (!member?.file_id) return { task_id: taskId, status: 'blocked', error_code: 'TASK_FILE_ID_MISSING' };
  const expectedSha1 = String(task.sha1 || '').toUpperCase();
  if (!/^[A-F0-9]{40}$/.test(expectedSha1)) return { task_id: taskId, status: 'blocked', error_code: 'TASK_SHA1_MISSING' };
  const startedAt = new Date().toISOString();
  try {
    const live = await getLive(member.file_id);
    const metadata = task.metadata || {};
    const expectedSize = positive(metadata.size_bytes, positive(live.size));
    const expectedWidth = positive(metadata.width, positive(live.width));
    const expectedHeight = positive(metadata.height, positive(live.height));
    let expectedDuration = positive(metadata.duration_seconds, positive(live.duration));
    let durationProbe = null;
    if (!expectedDuration) {
      const probed = await probeDuration(live.url);
      if (probed) { expectedDuration = probed; durationProbe = { duration_seconds: probed, method: 'ffprobe_http_format' }; }
    }
    if (!expectedDuration) {
      return { task_id: taskId, status: 'blocked', error_code: 'DURATION_EVIDENCE_MISSING', started_at_utc: startedAt };
    }
    const liveDuration = positive(live.duration);
    const checks = {
      file_id: live.id === member.file_id,
      sha1: String(live.sha1 || '').toUpperCase() === expectedSha1,
      size: Number(live.size) === expectedSize,
      duration: liveDuration ? Math.abs(Number(live.duration) - expectedDuration) <= 1.5 : Boolean(durationProbe || positive(metadata.duration_seconds)),
      width: Number(live.width) === expectedWidth,
      height: Number(live.height) === expectedHeight,
    };
    const metadataFallbacks = {
      size: !positive(metadata.size_bytes), duration: !positive(metadata.duration_seconds),
      width: !positive(metadata.width), height: !positive(metadata.height),
    };
    if (!Object.values(checks).every(Boolean)) {
      return { task_id: taskId, status: 'blocked', error_code: 'LIVE_METADATA_CONFLICT', started_at_utc: startedAt,
        checks, metadata_fallbacks: metadataFallbacks, live: { file_id: live.id, sha1: live.sha1, size: live.size,
          duration: live.duration, width: live.width, height: live.height } };
    }
    const rawTimes = deepMode ? evenTimestamps(expectedDuration, taskFrameCount) : null;
    const timestampSets = deepMode
      ? Array.from({ length: Math.ceil(rawTimes.length / 16) }, (_, i) => rawTimes.slice(i * 16, (i + 1) * 16))
      : qualityMode
        ? [[0.08, 0.22, 0.38], [0.54, 0.70, 0.86]].map(ratios => ratios.map(ratio => Number((ratio * expectedDuration).toFixed(6))))
        : [sampleTimes(expectedDuration)];
    const extracted = [];
    const helperRuns = [];
    for (const timestamps of timestampSets) {
      const result = await defaultHelper({
        root: ROOT, run_id: runId, worker_id: 'auto', task_id: taskId, url: live.url,
        proxy, expected_size: expectedSize, expected_width: expectedWidth, expected_height: expectedHeight,
        duration_seconds: expectedDuration, timestamps_seconds: timestamps, frame_concurrency: 3,
        max_frames: timestamps.length,
        claim_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
      helperRuns.push({ timestamps_seconds: timestamps, timings_ms: result.timings_ms, status: result.status });
      if (result.status !== 'prepared' || !result.neutral_https?.passed || !result.range_preflight?.passed
        || result.frames?.length !== timestamps.length) {
        return { task_id: taskId, status: 'blocked', error_code: result.error_code || 'FRAME_HELPER_CONTRACT_FAILED',
          started_at_utc: startedAt, checks, metadata_fallbacks: metadataFallbacks, timings_ms: result.timings_ms,
          helper_runs: helperRuns };
      }
      extracted.push(...result.frames);
    }
    let selected = extracted;
    let quality = null;
    if (qualityMode || deepMode) {
      const scored = await scoreFrames(extracted);
      const byPath = new Map(extracted.map(frame => [path.resolve(ROOT, frame.path), frame]));
      selected = rankFrameRecords(scored, keep).map(row => byPath.get(path.resolve(row.path))).filter(Boolean);
      quality = { method: 'sharpness_exposure_detail', requested: qualityMode, deep: deepMode, keep,
        extracted: extracted.length, selected: selected.map(frame => frame.path),
        scores: scored.map(row => ({ path: path.relative(ROOT, row.path).replaceAll('\\', '/'),
          score: row.score, sharpness: row.sharpness, brightness: row.brightness, dark_fraction: row.dark_fraction })) };
    }
    if (selected.length !== keep) {
      return { task_id: taskId, status: 'blocked', error_code: 'QUALITY_SELECTION_FAILED',
        started_at_utc: startedAt, checks, metadata_fallbacks: metadataFallbacks, helper_runs: helperRuns, quality };
    }
    // Persist final selected frames into data/twitter-match/frames/<taskId>/ (separated from ephemeral runs/)
    const persistentDir = path.join(ROOT, 'data', 'twitter-match', 'frames', taskId);
    fs.mkdirSync(persistentDir, { recursive: true });
    const frames = selected.map(frame => {
      const srcAbs = path.resolve(ROOT, frame.path);
      const dstAbs = path.join(persistentDir, path.basename(srcAbs));
      let finalRel = frame.path;
      try {
        if (srcAbs !== dstAbs && fs.existsSync(srcAbs)) {
          fs.copyFileSync(srcAbs, dstAbs);
          finalRel = path.relative(ROOT, dstAbs).replaceAll('\\', '/');
        }
      } catch { /* fallback to original path */ }
      return { path: finalRel, sha256: frame.sha256, bytes: frame.bytes,
        width: frame.width, height: frame.height, seconds: frame.seconds, time_seconds: frame.time_seconds,
        visual_review_status: 'pending_view_image' };
    });
    frameIndex[taskId] = frames.map(frame => path.resolve(ROOT, frame.path));
    saveIndex();
    const last = helperRuns.at(-1);
    const manifest = { schema_version: 1, task_id: taskId, run_id: runId, worker_id: 'auto',
      created_at_utc: new Date().toISOString(), source: { file_id: live.id, sha1: live.sha1, size_bytes: live.size,
        duration_seconds: live.duration, width: live.width, height: live.height },
      identity_checks: checks, metadata_fallbacks: metadataFallbacks,
      timestamps_seconds: timestampSets.flat(), duration_probe: durationProbe,
      neutral_https: { passed: true, status: 200 }, range_preflight: { passed: true, status: 206,
        content_range: `bytes 0-0/${expectedSize}` },
      frames, helper_runs: helperRuns, quality_selection: quality,
      helper_timings_ms: last?.timings_ms || null, full_media_saved: false, audio_decoded: false,
      visual_review_performed: false, cloud_writes: 0 };
    fs.writeFileSync(path.join(workersDir, `${taskId}-frame-manifest.json`), JSON.stringify(manifest, null, 2));
    return { task_id: taskId, status: 'prepared', started_at_utc: startedAt, finished_at_utc: new Date().toISOString(),
      checks, metadata_fallbacks: metadataFallbacks, duration_probe: durationProbe, frames,
      helper_runs: helperRuns, quality_selection: quality, helper_timings_ms: last?.timings_ms || null };
  } catch (error) {
    return { task_id: taskId, status: 'blocked', error_code: String(error?.message || error).startsWith('PIKPAK_GET_FAILED')
      ? 'PIKPAK_GET_FAILED' : 'FRAME_EXTRACTION_FAILED', started_at_utc: startedAt,
      error: String(error?.message || error).slice(0, 400) };
  }
}

let cursor = 0;
const results = [];
async function worker() {
  while (cursor < taskIds.length) {
    const taskId = taskIds[cursor++];
    const result = await extractOne(taskId);
    extraction.tasks[taskId] = result;
    results.push(result);
    save();
    console.log(JSON.stringify({ task_id: taskId, status: result.status, error_code: result.error_code || null,
      frames: result.frames?.length || 0 }));
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const summary = { schema_version: 1, run_id: runId, generated_at_utc: new Date().toISOString(), selected: taskIds.length,
  prepared: results.filter(result => result.status === 'prepared').length,
  blocked: results.filter(result => result.status !== 'prepared').length,
  results: taskIds.map(taskId => extraction.tasks[taskId]).filter(Boolean),
  cloud_writes: 0, full_media_saved: false, task_state_changed: false };
fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ report: reportFile, selected: summary.selected, prepared: summary.prepared, blocked: summary.blocked,
  frame_index: indexPath }, null, 2));
