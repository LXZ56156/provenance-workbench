/**
 * Visual comparison inputs and results.
 *
 * This module only prepares static images (target frame + official candidate
 * previews) and records a subagent's visual decision. It never downloads a
 * complete video, archives, or writes cloud state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STAGES, normalizeText, readPipelineRecord, writePipelineRecord } from './research-pipeline.mjs';

export const VISUAL_DIMENSIONS = Object.freeze([
  'face', 'hair', 'makeup', 'clothing', 'body', 'pose', 'scene', 'props', 'camera'
]);
export const VISUAL_DECISIONS = new Set([
  'visual_confirmed', 'visual_rejected', 'visual_inconclusive', 'visual_capability_blocked'
]);
const IMAGE_EXTENSION = /\.(?:png|jpe?g|webp|gif)$/i;
const TASK_ID_IN_PATH = /(?:^|[\\/])((?:TW|ROOT|MP)-\d{4})(?:[^0-9]|$)/i;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

const jobFrameIndexes = new Map();
const fileFrameIndexes = new Map();

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

function relative(root, file) {
  return path.relative(root, file).replace(/\\/g, '/');
}

export async function loadJobFrameIndex(root) {
  if (jobFrameIndexes.has(root)) return jobFrameIndexes.get(root);
  const dir = path.join(root, 'state', 'image-search', 'jobs');
  const index = new Map();
  let names = [];
  try { names = (await fs.readdir(dir)).filter(name => name.endsWith('.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    try {
      const job = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      const inputPath = job.input?.path;
      if (!inputPath) continue;
      const match = TASK_ID_IN_PATH.exec(inputPath);
      if (!match) continue;
      const taskId = match[1].toUpperCase();
      if (!index.has(taskId)) index.set(taskId, []);
      index.get(taskId).push({
        path: inputPath.replace(/\\/g, '/'),
        sha256: job.input.sha256 || null,
        bytes: job.input.bytes || null,
        width: job.input.width || null,
        height: job.input.height || null,
        job_id: job.id
      });
    } catch {}
  }
  jobFrameIndexes.set(root, index);
  return index;
}

export function invalidateFrameIndexes(root) {
  fileFrameIndexes.delete(root);
}

export async function loadFileFrameIndex(root) {
  if (fileFrameIndexes.has(root)) return fileFrameIndexes.get(root);
  const index = new Map();
  const skip = new Set(['node_modules', '.git', 'archive', 'state', 'visual', 'candidate-images']);
  async function walk(dir, depth) {
    if (depth > 8) return;
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !IMAGE_EXTENSION.test(entry.name)) continue;
      const match = TASK_ID_IN_PATH.exec(full);
      if (!match) continue;
      const taskId = match[1].toUpperCase();
      if (!index.has(taskId)) index.set(taskId, []);
      index.get(taskId).push(relative(root, full));
    }
  }
  await walk(path.join(root, 'reports'), 0);
  await walk(path.join(root, 'runs'), 0);
  fileFrameIndexes.set(root, index);
  return index;
}

async function resolveImageRef(root, ref) {
  if (!ref || typeof ref !== 'string') return null;
  if (/^https?:\/\//i.test(ref)) return { kind: 'url', ref };
  const file = path.resolve(root, ref);
  if (!(await exists(file))) return null;
  const bytes = await fs.readFile(file);
  return { kind: 'file', ref, file, sha256: hash(bytes), bytes: bytes.length };
}

export async function findTargetFrames(root, taskId, pipeline) {
  const candidates = [];
  const refs = [
    ...(pipeline?.profile?.evidence_refs || []),
    ...(pipeline?.decision?.evidence_refs || []),
    ...(pipeline?.attempts || []).map(attempt => attempt.evidence_ref).filter(Boolean)
  ];
  for (const ref of refs) {
    if (!IMAGE_EXTENSION.test(ref)) continue;
    const resolved = await resolveImageRef(root, ref);
    if (resolved?.kind === 'file') candidates.push({
      ref: resolved.ref, path: resolved.file, sha256: resolved.sha256, bytes: resolved.bytes
    });
  }
  const jobs = (await loadJobFrameIndex(root)).get(taskId) || [];
  for (const job of jobs) {
    const resolved = await resolveImageRef(root, job.path);
    if (resolved?.kind === 'file') candidates.push({
      ref: job.path, path: resolved.file, sha256: resolved.sha256, bytes: resolved.bytes,
      width: job.width, height: job.height, job_id: job.job_id
    });
  }
  const files = (await loadFileFrameIndex(root)).get(taskId) || [];
  for (const ref of files) {
    const resolved = await resolveImageRef(root, ref);
    if (resolved?.kind === 'file') candidates.push({
      ref, path: resolved.file, sha256: resolved.sha256, bytes: resolved.bytes
    });
  }
  const seen = new Set();
  return candidates.filter(item => {
    const key = item.sha256 || item.ref;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 3);
}

async function fetchImage(url, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept: 'image/avif,image/webp,image/png,image/jpeg' },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`image_http_${response.status}`);
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (type && !type.startsWith('image/')) throw new Error(`not_an_image:${type}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('empty_image');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('image_too_large');
  return { buffer, type };
}

export async function prepareCandidateImages(root, {
  runId, taskId, candidate, fetchImpl = fetch
} = {}) {
  const urls = [...(candidate.preview_images || []), candidate.preview_url].filter(Boolean);
  const unique = [...new Set(urls)].slice(0, 3);
  const outDir = path.join(root, 'runs', runId, 'visual', taskId, candidate.candidate_id);
  await fs.mkdir(outDir, { recursive: true });
  const images = [];
  const errors = [];
  for (const [index, url] of unique.entries()) {
    try {
      if (/^https?:\/\//i.test(url)) {
        const { buffer, type } = await fetchImage(url, { fetchImpl });
        const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : 'jpg';
        const file = path.join(outDir, `candidate-${index + 1}.${ext}`);
        await fs.writeFile(file, buffer);
        images.push({ ref: relative(root, file), path: file, sha256: hash(buffer), bytes: buffer.length, source_url: url });
      } else {
        const resolved = await resolveImageRef(root, url);
        if (resolved?.kind === 'file') images.push({
          ref: resolved.ref, path: resolved.file, sha256: resolved.sha256, bytes: resolved.bytes, source_url: null
        });
      }
    } catch (error) {
      errors.push({ url, error: String(error.message || error).slice(0, 200) });
    }
  }
  return { images, errors };
}

export async function prepareVisualInput(root, {
  runId, workerId = null, taskId, pipeline, candidate, fetchImpl = fetch,
  outputName = 'visual-input.json'
} = {}) {
  if (!candidate) throw new Error('candidate is required');
  const targetFrames = await findTargetFrames(root, taskId, pipeline);
  const candidateImages = await prepareCandidateImages(root, { runId, taskId, candidate, fetchImpl });
  const visualInput = {
    schema_version: 1,
    task_id: taskId,
    run_id: runId,
    worker_id: workerId,
    candidate_id: candidate.candidate_id,
    candidate_url: candidate.official_url,
    candidate_title: candidate.title,
    candidate_performers: candidate.performers || [],
    target_frames: targetFrames.map(item => ({
      ref: item.ref, sha256: item.sha256, bytes: item.bytes, width: item.width || null, height: item.height || null
    })),
    candidate_images: candidateImages.images.map(item => ({
      ref: item.ref, sha256: item.sha256, bytes: item.bytes, source_url: item.source_url
    })),
    image_errors: candidateImages.errors,
    ready: targetFrames.length > 0 && candidateImages.images.length > 0,
    created_at_utc: new Date().toISOString(),
    instructions_ref: 'docs/templates/research-visual-result.schema.json'
  };
  const file = path.join(root, 'research', 'items', taskId, outputName);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(visualInput, null, 2)}\n`, 'utf8');
  return { ...visualInput, input_ref: relative(root, file) };
}

function dimensionStatus(value) {
  return value === 'match' || value === 'conflict' || value === 'unknown';
}

export async function validateVisualResult(root, result, { pipeline = null, candidatesRecord = null } = {}) {
  const failures = [];
  const fail = (code, pathName, message) => failures.push({ code, path: pathName, message });
  if (!result || typeof result !== 'object') return { ok: false, failures: [{ code: 'not_object', path: '$', message: 'visual result must be an object' }] };
  if (!result.task_id || typeof result.task_id !== 'string') return { ok: false, failures: [{ code: 'missing_task_id', path: 'task_id', message: 'task_id required' }] };
  pipeline = pipeline || await readPipelineRecord(root, result.task_id);
  if (!pipeline) return { ok: false, failures: [{ code: 'missing_pipeline', path: 'pipeline', message: 'pipeline.json not found' }] };
  if (result.schema_version !== 1) fail('bad_schema_version', 'schema_version', 'must be 1');
  if (!VISUAL_DECISIONS.has(result.decision)) fail('bad_visual_decision', 'decision', 'invalid visual decision');
  if (!isText(result.worker_id)) fail('missing_worker_id', 'worker_id', 'worker_id required');
  if (!isText(result.run_id)) fail('missing_run_id', 'run_id', 'run_id required');
  if (!isText(result.candidate_id)) fail('missing_candidate_id', 'candidate_id', 'candidate_id required');
  const candidate = (candidatesRecord?.candidates || pipeline.candidates || [])
    .find(item => item.candidate_id === result.candidate_id);
  if (!candidate) fail('unknown_candidate', 'candidate_id', 'candidate_id is not in pipeline candidates');
  if (!result.dimensions || typeof result.dimensions !== 'object') fail('missing_dimensions', 'dimensions', 'dimensions required');
  else {
    for (const dimension of VISUAL_DIMENSIONS) {
      const value = result.dimensions[dimension];
      if (!value || !dimensionStatus(value.status)) {
        fail(`bad_dimension_${dimension}`, `dimensions.${dimension}`, 'status must be match/conflict/unknown');
      }
    }
  }
  const strongMatches = Number(result.strong_matches || 0);
  const keyConflicts = Number(result.key_conflicts || 0);
  if (!Number.isInteger(strongMatches) || strongMatches < 0) fail('bad_strong_matches', 'strong_matches', 'non-negative integer required');
  if (!Number.isInteger(keyConflicts) || keyConflicts < 0) fail('bad_key_conflicts', 'key_conflicts', 'non-negative integer required');
  if (!Array.isArray(result.target_frame_refs) || !result.target_frame_refs.length) fail('missing_target_frames', 'target_frame_refs', 'at least one target frame required');
  if (!Array.isArray(result.candidate_image_refs)) fail('bad_candidate_image_refs', 'candidate_image_refs', 'must be an array');
  else if (result.decision !== 'visual_capability_blocked' && !result.candidate_image_refs.length) {
    fail('missing_candidate_images', 'candidate_image_refs', 'at least one candidate image required');
  }
  for (const ref of [...(result.target_frame_refs || []), ...(result.candidate_image_refs || [])]) {
    if (!(await resolveImageRef(root, ref))) fail('missing_image_ref', 'image_refs', `missing image: ${ref}`);
  }
  if (result.decision === 'visual_confirmed') {
    if (strongMatches < 2) fail('confirmed_without_two_matches', 'strong_matches', 'visual_confirmed needs at least two strong matches');
    if (keyConflicts !== 0) fail('confirmed_with_conflicts', 'key_conflicts', 'visual_confirmed cannot have key conflicts');
    if (!candidate) fail('confirmed_without_candidate', 'candidate_id', 'visual_confirmed needs a pipeline candidate');
    if (!isText(result.summary)) fail('missing_summary', 'summary', 'visual_confirmed needs summary');
  }
  if (result.decision === 'visual_rejected' && keyConflicts < 1) {
    fail('rejected_without_conflict', 'key_conflicts', 'visual_rejected needs at least one key conflict');
  }
  if (result.decision === 'visual_inconclusive' && !isText(result.summary)) {
    fail('inconclusive_without_reason', 'summary', 'visual_inconclusive needs summary');
  }
  if (result.decision === 'visual_capability_blocked' && !isText(result.error_code)) {
    fail('capability_without_error', 'error_code', 'capability_blocked needs error_code');
  }
  if (!Array.isArray(result.evidence_refs)) fail('bad_evidence_refs', 'evidence_refs', 'must be string array');
  else for (const ref of result.evidence_refs) {
    if (!(await resolveImageRef(root, ref)) && !(await exists(path.resolve(root, ref)))) {
      fail('bad_evidence_ref', 'evidence_refs', `missing: ${ref}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function applyVisualResult(root, result, { dryRun = false, now = new Date().toISOString() } = {}) {
  const validation = await validateVisualResult(root, result);
  if (!validation.ok) return { ok: false, failures: validation.failures };
  const pipeline = await readPipelineRecord(root, result.task_id);
  const stage = result.decision === 'visual_confirmed'
    ? STAGES.READY_VISUAL
    : result.decision === 'visual_rejected'
      ? STAGES.KEY_EXPANSION
      : STAGES.WAIT_BLOCKED;
  const visual = {
    status: result.decision,
    candidate_id: result.candidate_id,
    candidate_url: result.candidate_url || null,
    strong_matches: result.strong_matches,
    key_conflicts: result.key_conflicts,
    summary: result.summary || '',
    evidence_refs: result.evidence_refs || [],
    target_frame_refs: result.target_frame_refs || [],
    candidate_image_refs: result.candidate_image_refs || [],
    run_id: result.run_id,
    worker_id: result.worker_id,
    decided_at_utc: result.decided_at_utc || now,
    result_ref: `research/items/${result.task_id}/visual-result.json`,
    ...(result.decision === 'visual_inconclusive' ? {
      resume_condition: 'clearer target frames or additional official candidate preview images'
    } : {}),
    ...(result.decision === 'visual_capability_blocked' ? {
      error_code: result.error_code || 'visual_capability_blocked',
      resume_condition: 'official candidate preview images become readable'
    } : {})
  };
  const next = {
    ...pipeline,
    visual,
    stage,
    stage_reason: `visual ${result.decision}; ${result.strong_matches} strong matches; ${result.key_conflicts} key conflicts`,
    updated_at_utc: pipeline.updated_at_utc
  };
  const comparable = value => JSON.stringify({
    visual: value.visual ? { ...value.visual, decided_at_utc: undefined } : null,
    stage: value.stage,
    stage_reason: value.stage_reason
  });
  const changed = comparable(next) !== comparable(pipeline);
  if (changed) {
    next.revision = (pipeline.revision || 0) + 1;
    next.updated_at_utc = now;
    if (!dryRun) {
      const resultPath = path.join(root, 'research', 'items', result.task_id, 'visual-result.json');
      await fs.mkdir(path.dirname(resultPath), { recursive: true });
      await fs.writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      await writePipelineRecord(root, result.task_id, next);
    }
  }
  return { ok: true, changed, written: changed && !dryRun, stage, status: result.decision };
}
