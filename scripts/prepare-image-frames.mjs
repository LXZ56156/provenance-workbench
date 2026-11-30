/** Reusable sparse still preparation; does not search, claim tasks, or change cloud state. */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readCli } from './lib/pikpak-cli.mjs';
import { archiveMetadata } from './lib/pikpak-archive.mjs';
import { WorkflowStore } from './lib/workflow-store.mjs';
import { evidenceSupportsFrame } from './lib/image-search-frame-evidence.mjs';
export { evidenceSupportsFrame } from './lib/image-search-frame-evidence.mjs';

const fail = code => { const error = new Error(code); error.code = code; throw error; };
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes('..') ? value : fail('INVALID_IDENTIFIER');
const hex = (value, length) => typeof value === 'string' && new RegExp(`^[a-fA-F0-9]{${length}}$`).test(value) ? value.toLowerCase() : fail('INVALID_SHA');
const number = (value, name, integer = false) => {
  if (value === null || value === '' || typeof value === 'boolean') fail(`INVALID_${name}`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isSafeInteger(parsed))) fail(`INVALID_${name}`);
  return parsed;
};
const codeOf = error => /^[A-Z][A-Z0-9_]{1,79}$/.test(error?.code || '') ? error.code : 'FRAME_PREPARATION_FAILED';
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const terminal = new Set(['complete', 'done', 'archived', 'cancelled']);
const sameTimes = (frames, times) => Array.isArray(frames) && frames.length === times.length
  && frames.every((frame, index) => Math.abs(Number(frame.seconds ?? frame.time_seconds) - times[index]) < 0.000001);

export function sampleTimes(duration, values) {
  duration = number(duration, 'DURATION');
  const selected = values ?? [0.15, 0.5, 0.85].map(ratio => Number((ratio * duration).toFixed(6)));
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || selected.some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v >= duration)) fail('INVALID_TIMESTAMPS');
  const rounded = selected.map(v => Number(v.toFixed(6)));
  if (new Set(rounded).size !== rounded.length || rounded.some(v => v >= duration)) fail('INVALID_TIMESTAMPS');
  return rounded;
}

function normalizeManifest(input) {
  if (input?.schema_version !== 1 || !Array.isArray(input.items) || !input.items.length || input.items.length > 100) fail('INVALID_BATCH_MANIFEST');
  const concurrency = input.concurrency ?? 2;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) fail('INVALID_CONCURRENCY');
  const frameConcurrency = input.frame_concurrency ?? 3;
  if (!Number.isSafeInteger(frameConcurrency) || frameConcurrency < 1 || frameConcurrency > 3) fail('INVALID_FRAME_CONCURRENCY');
  const proxy = input.proxy ?? 'http://127.0.0.1:7897';
  let proxyUrl;
  try { proxyUrl = new URL(proxy); } catch { fail('INVALID_PROXY'); }
  if (proxyUrl.protocol !== 'http:' || !proxyUrl.hostname || proxyUrl.username || proxyUrl.password || (proxyUrl.pathname !== '/' && proxyUrl.pathname !== '') || proxyUrl.search || proxyUrl.hash) fail('INVALID_PROXY');
  const items = input.items.map(item => {
    if (!Number.isSafeInteger(item.expected_revision) || item.expected_revision < 0) fail('INVALID_REVISION');
    if (typeof item.expected_parent_id !== 'string' || (item.expected_parent_id && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(item.expected_parent_id))) fail('INVALID_PARENT_ID');
    if (item.duration_evidence_ref !== undefined
      && (typeof item.duration_evidence_ref !== 'string' || !item.duration_evidence_ref)) fail('INVALID_DURATION_EVIDENCE_REF');
    return { task_id: id(item.task_id), expected_revision: item.expected_revision, file_id: id(item.file_id),
      expected_parent_id: item.expected_parent_id, claim_token: item.claim_token,
      timestamps_seconds: item.timestamps_seconds, reuse_frames: item.reuse_frames,
      duration_evidence_ref: item.duration_evidence_ref };
  });
  if (new Set(items.map(item => item.task_id)).size !== items.length) fail('DUPLICATE_TASK');
  return { schema_version: 1, run_id: id(input.run_id), worker_id: id(input.worker_id), concurrency, frame_concurrency: frameConcurrency, proxy, items };
}

function expectedIdentity(task, item) {
  if (task.revision !== item.expected_revision) fail('TASK_REVISION_CONFLICT');
  if (!(task.members || []).some(member => member.file_id === item.file_id)) fail('TASK_MEMBER_MISMATCH');
  const metadata = task.metadata || task.source_metadata || {};
  return { file_id: item.file_id, parent_id: item.expected_parent_id, sha1: hex(task.sha1, 40).toUpperCase(),
    size_bytes: number(metadata.size_bytes, 'SIZE', true), duration_seconds: number(metadata.duration_seconds, 'DURATION'),
    width: number(metadata.width, 'WIDTH', true), height: number(metadata.height, 'HEIGHT', true) };
}

export function validateLiveIdentity(raw, expected, durationOverride) {
  let actual;
  try { actual = archiveMetadata(raw); } catch { fail('LIVE_METADATA_INVALID'); }
  const duration = actual.duration === undefined ? durationOverride : Number(actual.duration);
  const checks = { file_id: actual.id === expected.file_id, parent_id: actual.parent_id === expected.parent_id,
    sha1: actual.sha1 === expected.sha1, size_bytes: Number(actual.size) === expected.size_bytes,
    duration_seconds: Number(duration) === expected.duration_seconds,
    width: Number(actual.width) === expected.width, height: Number(actual.height) === expected.height };
  if (!Object.values(checks).every(Boolean)) fail('LIVE_METADATA_CONFLICT');
  return checks;
}

async function liveParentFile(cliRead, expected) {
  let token = '';
  const seen = new Set();
  for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
    const args = ['ls', '--raw', '-F', 'json', '-l', '100', '-p', expected.parent_id];
    if (token) args.push('-t', token);
    const page = await cliRead(args);
    if (!Array.isArray(page?.files)) fail('LIVE_LISTING_INVALID');
    const found = page.files.find(file => file?.id === expected.file_id);
    if (found) {
      let metadata;
      try { metadata = archiveMetadata(found); } catch { fail('LIVE_LISTING_INVALID'); }
      const checks = { file_id: metadata.id === expected.file_id, parent_id: metadata.parent_id === expected.parent_id,
        sha1: metadata.sha1 === expected.sha1, size_bytes: Number(metadata.size) === expected.size_bytes,
        width: Number(metadata.width) === expected.width, height: Number(metadata.height) === expected.height };
      if (!Object.values(checks).every(Boolean)) fail('LIVE_METADATA_CONFLICT');
      return { metadata, pages_read: pageNumber + 1 };
    }
    token = page.next_page_token ?? '';
    if (typeof token !== 'string') fail('LIVE_LISTING_INVALID');
    if (!token) return null;
    if (seen.has(token)) fail('LIVE_LISTING_PAGINATION_INVALID');
    seen.add(token);
  }
  fail('LIVE_LISTING_PAGINATION_LIMIT');
}

async function verifiedDurationEvidence(store, item, expected) {
  if (!item.duration_evidence_ref) fail('LIVE_METADATA_CONFLICT');
  const evidence = await store.read(await store.safe(item.duration_evidence_ref));
  const live = evidence?.live_metadata;
  const preflight = evidence?.range_preflight;
  const measured = Number(live?.ffprobe_duration_seconds);
  const matches = evidence?.task_id === item.task_id
    && live?.file_id === expected.file_id
    && live?.parent_id === expected.parent_id
    && String(live?.sha1 || '').toUpperCase() === expected.sha1
    && Number(live?.size_bytes) === expected.size_bytes
    && Number(live?.width) === expected.width
    && Number(live?.height) === expected.height
    && measured === expected.duration_seconds
    && preflight?.passed === true && preflight?.status === 206
    && preflight?.content_range === `bytes 0-0/${expected.size_bytes}`
    && preflight?.bytes_received === 1
    && evidence?.full_video_saved === false;
  if (!matches) fail('DURATION_EVIDENCE_CONFLICT');
  return { duration_seconds: measured, evidence_ref: item.duration_evidence_ref,
    method: 'ffprobe_duration_seconds_on_verified_source_hash' };
}

function endpoint(raw) {
  const file = raw?.file || raw;
  const candidate = file.web_content_link || raw?.web_content_link || file.links?.['application/octet-stream']?.url || raw?.links?.['application/octet-stream']?.url;
  let url;
  try { url = new URL(candidate); } catch { fail('SIGNED_ENDPOINT_UNAVAILABLE'); }
  if (url.protocol !== 'https:' || !/^dl-[A-Za-z0-9-]+\.mypikpak\.com$/i.test(url.hostname) || (url.port && url.port !== '443') || url.username || url.password || url.hash) fail('ENDPOINT_NOT_APPROVED_HTTPS');
  return url.href;
}

async function guard(store, batch, item) {
  await store.refreshPhase();
  const task = await store.task(item.task_id);
  expectedIdentity(task, item);
  if (!store.phaseAllows(task)) fail('PROJECT_PHASE_BLOCKED');
  if (terminal.has(task.status)) fail('TASK_TERMINAL');
  if (['hold', 'blocked'].includes(task.status) || /^(?:await_|blocked_)/.test(task.next_action || '') || task.blocker) fail('TASK_NOT_ACTIONABLE');
  if (store.workState(task) !== 'actionable') fail('TASK_NOT_ACTIONABLE');
  const claim = task.claim;
  if (!claim || claim.worker_id !== batch.worker_id || claim.run_id !== batch.run_id || claim.token !== item.claim_token) fail('TASK_CLAIM_MISMATCH');
  if (!Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) fail('TASK_CLAIM_EXPIRED');
  return task;
}

async function reuseFrame(store, candidate, source, fallbackEvidence) {
  const seconds = candidate.time_seconds ?? candidate.seconds;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds >= source.duration_seconds) fail('REUSE_TIME_INVALID');
  if (candidate.file_id !== source.file_id || String(candidate.source_sha1 || '').toUpperCase() !== source.sha1) fail('REUSE_SOURCE_MISMATCH');
  const evidenceRef = candidate.evidence_ref || fallbackEvidence;
  if (typeof evidenceRef !== 'string' || !evidenceRef) fail('REUSE_PROVENANCE_REQUIRED');
  const filename = await store.safe(candidate.path);
  const evidence = await store.read(await store.safe(evidenceRef));
  const sha256 = hex(candidate.sha256, 64);
  const data = await fs.readFile(filename);
  if (data.length < 33 || !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || data.readUInt32BE(8) !== 13 || data.subarray(12, 16).toString('ascii') !== 'IHDR') fail('REUSE_INVALID_PNG');
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  if (crypto.createHash('sha256').update(data).digest('hex') !== sha256 || candidate.bytes !== data.length ||
    width !== source.width || height !== source.height || candidate.width !== width || candidate.height !== height) fail('REUSE_FRAME_MISMATCH');
  const relative = path.relative(store.root, filename).split(path.sep).join('/');
  if (!evidenceSupportsFrame(evidence, { path: relative, sha256, seconds }, source)) fail('REUSE_PROVENANCE_MISMATCH');
  return { path: relative, sha256, bytes: data.length, width, height, seconds, time_seconds: seconds,
    file_id: source.file_id, source_sha1: source.sha1, evidence_ref: evidenceRef,
    reused: true, visual_review_status: 'pending_view_image' };
}

export async function defaultHelper(config, { python } = {}) {
  python ??= process.env.PIKPAK_FRAME_PYTHON || (process.platform === 'win32'
    ? path.join(config.root, '.venv-image-search', 'Scripts', 'python.exe') : 'python3');
  const helper = fileURLToPath(new URL('./lib/static-frames.py', import.meta.url));
  return new Promise(resolve => {
    let settled = false, stdout = '';
    const child = spawn(python, [helper], { cwd: config.root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
    const timer = setTimeout(() => { child.kill(); finish({ status: 'blocked', error_code: 'FRAME_HELPER_TIMEOUT', frames: [] }); }, 125000);
    child.on('error', () => finish({ status: 'blocked', error_code: 'FRAME_HELPER_UNAVAILABLE', frames: [] }));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 2 * 1024 * 1024) { child.kill(); finish({ status: 'blocked', error_code: 'FRAME_HELPER_OUTPUT_LIMIT', frames: [] }); }
    });
    child.stdin.on('error', () => {});
    child.on('close', () => {
      try { finish(JSON.parse(stdout)); } catch { finish({ status: 'blocked', error_code: 'FRAME_HELPER_INVALID_OUTPUT', frames: [] }); }
    });
    // Do not use a shell, command argument, log file, or error string for this URL.
    child.stdin.end(JSON.stringify(config));
  });
}

export async function prepareImageFrames(input, { root = process.cwd(), dryRun = true, cliRead = readCli, helper = defaultHelper } = {}) {
  const batch = normalizeManifest(input);
  const store = await new WorkflowStore(root).init();
  const workerDir = `runs/${batch.run_id}/workers/${batch.worker_id}`;
  await store.safe(workerDir);
  const report = { schema_version: 1, run_id: batch.run_id, worker_id: batch.worker_id, dry_run: dryRun,
    created_at_utc: new Date().toISOString(), signed_endpoint_persisted: false, cloud_writes: 0,
    full_media_saved: false, audio_decoded: false, visual_review_performed: false, items: [] };
  const seenSha = new Map();
  // Plan all identities first. No backend request or write occurs during planning.
  const planned = [];
  for (const item of batch.items) {
    const row = { task_id: item.task_id, task_revision: item.expected_revision, status: 'blocked', frames: [], pending_view_image: [] };
    try {
      const task = await store.task(item.task_id);
      const source = expectedIdentity(task, item);
      row.source = source;
      row.timestamps_seconds = sampleTimes(source.duration_seconds, item.timestamps_seconds);
      if (seenSha.has(source.sha1)) { row.status = 'duplicate_source'; row.duplicate_of = seenSha.get(source.sha1); report.items.push(row); continue; }
      const requestKey = crypto.createHash('sha256').update(JSON.stringify({ source, times: row.timestamps_seconds })).digest('hex').slice(0, 16);
      const ownRef = `${workerDir}/${item.task_id}-frame-manifest-${requestKey}.json`;
      const ownBytes = await store.bytes(await store.safe(ownRef));
      const legacyBytes = ownBytes ? null : await store.bytes(await store.safe(`${workerDir}/${item.task_id}-frame-manifest.json`));
      const previous = ownBytes ? JSON.parse(ownBytes) : legacyBytes ? JSON.parse(legacyBytes) : null;
      const candidates = item.reuse_frames ?? (previous?.source?.sha1 === source.sha1 && previous?.source?.file_id === source.file_id
        && sameTimes(previous.frames, row.timestamps_seconds) ? previous.frames : []);
      if (!Array.isArray(candidates) || candidates.length > 3) fail('INVALID_REUSE_FRAMES');
      if (candidates.length && !sameTimes(candidates, row.timestamps_seconds)) fail('REUSE_TIMESTAMPS_MISMATCH');
      for (const candidate of candidates) {
        const normalized = { ...candidate, source_sha1: candidate.source_sha1 ?? previous?.source?.sha1,
          file_id: candidate.file_id ?? previous?.source?.file_id };
        row.frames.push(await reuseFrame(store, normalized, source, ownRef));
      }
      row.pending_view_image = row.frames.map(frame => ({ ...frame }));
      if (row.frames.length) { row.status = 'reused'; row.fresh_cloud_identity_verified = false; }
      else {
        const current = await guard(store, batch, item);
        row.status = 'planned';
        planned.push({ item, row, ownRef, claim_expires_at: current.claim.expires_at });
      }
      seenSha.set(source.sha1, item.task_id);
    } catch (error) { row.status = 'blocked'; row.error_code = codeOf(error); row.frames = []; row.pending_view_image = []; }
    report.items.push(row);
  }
  if (dryRun) return report;

  // Budget applies to this entire invocation, not independently to each source.
  // Three-frame sources use one source worker with three independent input seeks;
  // single-frame sources retain the existing cross-source overlap.
  const frameWorkers = Math.min(batch.frame_concurrency, Math.max(1, ...planned.map(value => value.row.timestamps_seconds.length)));
  const sourceWorkers = Math.min(batch.concurrency, planned.length, Math.floor(3 / frameWorkers));
  report.execution_plan = { source_workers: sourceWorkers, frames_per_source: frameWorkers, max_ffmpeg_processes: 3 };

  await fs.mkdir(await store.safe(workerDir), { recursive: true });
  // Worker-local lock prevents two invocations from duplicating the same extraction.
  let lock;
  const lockPath = await store.safe(`${workerDir}/.prepare-frames.lock`);
  try { lock = await fs.open(lockPath, 'wx'); } catch { fail('FRAME_WORKER_BUSY'); }
  try {
    await lock.writeFile(json({ pid: process.pid, run_id: batch.run_id, worker_id: batch.worker_id, created_at_utc: new Date().toISOString() }));
    let cursor = 0;
    const work = async () => {
      while (cursor < planned.length) {
        const { item, row, ownRef } = planned[cursor++];
        const preparationStarted = Date.now();
        row.timings_ms = {};
        try {
          expectedIdentity(await store.task(item.task_id), item);
          // Another invocation may have finished between the planning read and
          // acquiring this worker lock. Reuse its admitted result before I/O.
          const settledBytes = await store.bytes(await store.safe(ownRef));
          const settled = settledBytes ? JSON.parse(settledBytes) : null;
          if (settled?.source?.sha1 === row.source.sha1 && settled?.source?.file_id === row.source.file_id
            && sameTimes(settled.frames, row.timestamps_seconds)) {
            const reusable = [];
            for (const frame of settled.frames) reusable.push(await reuseFrame(store, frame, row.source, ownRef));
            row.frames = reusable; row.pending_view_image = reusable.map(frame => ({ ...frame }));
            row.status = 'reused'; row.fresh_cloud_identity_verified = false;
            await store.atomic(await store.safe(ownRef), json(row));
            continue;
          }
          await guard(store, batch, item);
          const cliStarted = Date.now();
          const raw = await cliRead(['get', item.file_id, '--raw', '-F', 'json']);
          row.timings_ms.cli = Date.now() - cliStarted;
          const currentLive = archiveMetadata(raw);
          const listed = await liveParentFile(cliRead, row.source);
          if (!listed) fail('LIVE_FILE_NOT_FOUND_IN_PARENT_LISTING');
          const durations = [currentLive.duration, listed.metadata.duration]
            .filter(value => value !== undefined).map(Number);
          if (durations.some(value => value !== row.source.duration_seconds)
            || (durations.length > 1 && durations[0] !== durations[1])) fail('LIVE_METADATA_CONFLICT');
          const durationProof = durations.length
            ? { duration_seconds: durations[0], evidence_ref: null, method: 'current_pikpak_raw_metadata' }
            : await verifiedDurationEvidence(store, item, row.source);
          row.identity_checks = validateLiveIdentity(raw, row.source, durationProof.duration_seconds);
          row.duration_verification = durationProof;
          row.live_readback = { at_utc: new Date().toISOString(), get: currentLive,
            parent_listing: { parent_id: row.source.parent_id, file_id: listed.metadata.id,
              sha1: listed.metadata.sha1, size: listed.metadata.size, width: listed.metadata.width,
              height: listed.metadata.height, duration: listed.metadata.duration, pages_read: listed.pages_read } };
          const current = await guard(store, batch, item);
          const helperStarted = Date.now();
          const result = await helper({ root: store.root, run_id: batch.run_id, worker_id: batch.worker_id,
            task_id: item.task_id, url: endpoint(raw), proxy: batch.proxy,
            expected_size: row.source.size_bytes, expected_width: row.source.width, expected_height: row.source.height,
            duration_seconds: row.source.duration_seconds, timestamps_seconds: row.timestamps_seconds,
            frame_concurrency: Math.min(frameWorkers, row.timestamps_seconds.length),
            claim_expires_at: current.claim.expires_at });
          row.timings_ms.helper = Date.now() - helperStarted;
          row.helper_timings_ms = Object.fromEntries(['neutral_https', 'range_preflight', 'frame_extraction', 'total']
            .filter(key => Number.isFinite(result.timings_ms?.[key]) && result.timings_ms[key] >= 0)
            .map(key => [key, result.timings_ms[key]]));
          // Recheck before admitting frames. A mid-flight task change cannot create
          // a usable pending-review item or silently reset the current task.
          await guard(store, batch, item);
          row.neutral_https = result.neutral_https?.passed === true ? { status: 200, passed: true } : null;
          const range = result.range_preflight;
          row.range_preflight = range?.passed === true && range.status === 206 && range.bytes_received === 1 &&
            range.content_range === `bytes 0-0/${row.source.size_bytes}` ? { status: 206, content_range: range.content_range, bytes_received: 1, passed: true } : null;
          if (result.status !== 'prepared' || !row.neutral_https || !row.range_preflight || !Array.isArray(result.frames) || result.frames.length !== row.timestamps_seconds.length) fail(/^[A-Z][A-Z0-9_]+$/.test(result.error_code || '') ? result.error_code : 'FRAME_HELPER_CONTRACT_FAILED');
          const fresh = [];
          for (let i = 0; i < result.frames.length; i++) {
            const frame = result.frames[i];
            const framePath = await store.safe(frame.path);
            const allowed = path.resolve(store.root, `${workerDir}/frames/${item.task_id}`) + path.sep;
            if (!framePath.startsWith(allowed) || frame.seconds !== row.timestamps_seconds[i]) fail('FRAME_HELPER_PATH_OR_TIME_MISMATCH');
            const data = await fs.readFile(framePath);
            if (crypto.createHash('sha256').update(data).digest('hex') !== frame.sha256 || data.length !== frame.bytes ||
              frame.width !== row.source.width || frame.height !== row.source.height || data.length < 33 ||
              !data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) || data.readUInt32BE(8) !== 13 ||
              data.subarray(12, 16).toString('ascii') !== 'IHDR' || data.readUInt32BE(16) !== frame.width || data.readUInt32BE(20) !== frame.height) fail('FRAME_HELPER_METADATA_MISMATCH');
            fresh.push({ path: path.relative(store.root, framePath).split(path.sep).join('/'), sha256: hex(frame.sha256, 64),
              bytes: frame.bytes, width: frame.width, height: frame.height, seconds: frame.seconds, time_seconds: frame.seconds,
              file_id: row.source.file_id, source_sha1: row.source.sha1, evidence_ref: ownRef,
              reused: false, visual_review_status: 'pending_view_image' });
          }
          row.frames = fresh; row.pending_view_image = fresh.map(frame => ({ ...frame }));
          row.fresh_cloud_identity_verified = true; row.status = 'prepared';
        } catch (error) { row.status = 'blocked'; row.error_code = codeOf(error); row.frames = []; row.pending_view_image = []; }
        row.timings_ms.total = Date.now() - preparationStarted;
        await store.atomic(await store.safe(ownRef), json(row));
      }
    };
    await Promise.all(Array.from({ length: sourceWorkers }, work));
    const target = await store.safe(`${workerDir}/frames-manifest.json`);
    report.manifest_ref = path.relative(store.root, target).split(path.sep).join('/');
    await store.atomic(target, json(report));
    return report;
  } finally { await lock.close(); await fs.rm(lockPath, { force: true }); }
}

export async function main(args = process.argv.slice(2)) {
  const action = args[0];
  if (!['plan', 'prepare'].includes(action) || !args[1]) {
    console.log('Usage: node scripts/prepare-image-frames.mjs plan|prepare <manifest.json> [--root DIR] [--dry-run]');
    return 1;
  }
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 ? args[rootIndex + 1] : process.cwd();
  try {
    const manifest = JSON.parse(await fs.readFile(path.resolve(args[1]), 'utf8'));
    const result = await prepareImageFrames(manifest, { root, dryRun: action === 'plan' || args.includes('--dry-run') });
    console.log(JSON.stringify(result));
    return result.items.some(item => item.status === 'blocked') ? 2 : 0;
  } catch (error) { console.log(JSON.stringify({ status: 'blocked', error_code: codeOf(error), signed_endpoint_persisted: false })); return 2; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
