/** Rolling first-pass scheduling. One coordinator owns the supplied Runner/browser. */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { WorkflowStore } from './workflow-store.mjs';
import { evidenceSupportsFrame } from './image-search-frame-evidence.mjs';
import { assessTriplet } from './image-search-triplet-policy.mjs';

const ENGINES = ['google_lens', 'yandex'];
const TERMINAL = new Set(['complete', 'done', 'archived', 'cancelled']);
const TECHNICAL = new Set(['submitting', 'submission_uncertain', 'needs_input_verification',
  'needs_scope_verification', 'query_expired', 'tab_unavailable']);
const FILE_RESTRICTIONS = new Set(['blocked_policy', 'blocked_age_verification']);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const stable = value => JSON.stringify(canonical(value));
const evidenceKey = candidate => stable({ url: candidate.content_key || candidateIdentity(candidate.url).content_key || candidate.url, work_keys: [...candidate.work_keys].sort(),
  public_credits: [...candidate.public_credits].sort(), publishers: [...candidate.publishers].sort() });
const integer = (value, min, max, name) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
};
const identifier = (value, name) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || value.includes('..')) throw new Error(`Invalid ${name}`);
  return value;
};

export function normalizeCandidateUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_.+|fbclid|gclid|yclid|ref|referrer)$/i.test(key)) url.searchParams.delete(key);
    url.searchParams.sort();
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch { return null; }
}

// Only these observed locale mirrors and exact item paths are interchangeable.
// Unknown hosts, path variants, ports and nontracking query differences stay distinct.
const EPORNER_MIRROR_HOSTS = new Set(['eporner.com', 'www.eporner.com', 'es.eporner.com', 'pl.eporner.com', 'fr.eporner.com']);
function candidateIdentity(normalizedUrl) {
  const url = new URL(normalizedUrl);
  const item = /^\/video-([A-Za-z0-9]{11})\/([^/]+)$/.exec(url.pathname);
  if (!url.port && EPORNER_MIRROR_HOSTS.has(url.hostname) && item) {
    return { url: `https://www.eporner.com${url.pathname}${url.search}`,
      content_key: `eporner:video:${item[1]}:${url.pathname}${url.search}` };
  }
  return { url: normalizedUrl, content_key: null };
}

export function normalizeCandidates(matchesByEngine = {}) {
  const candidates = new Map();
  for (const engine of ENGINES) for (const raw of matchesByEngine[engine] || []) {
    const normalizedUrl = normalizeCandidateUrl(raw.url);
    if (!normalizedUrl) continue;
    const identity = candidateIdentity(normalizedUrl), key = identity.content_key || identity.url;
    const title = String(raw.title || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const inferred = title.match(/\b[a-z]{2,8}\d{3,8}\b/ig) || [];
    const keys = [...new Set([raw.scene_key, raw.work_key, ...inferred].filter(x => typeof x === 'string' && x.trim()).map(x => x.trim().toLowerCase()))];
    const credits = Array.isArray(raw.public_credits) ? raw.public_credits.filter(x => typeof x === 'string' && x.trim()) : [];
    const previous = candidates.get(key) || { ...identity, urls: [], observations: [], titles: [], engines: [], work_keys: [], public_credits: [], publishers: [] };
    if (!previous.urls.includes(normalizedUrl)) previous.urls.push(normalizedUrl);
    // Keep all original match fields, including snippets/thumbnails and future collector metadata.
    const observation = { ...raw, engine, normalized_url: normalizedUrl };
    if (!previous.observations.some(value => stable(value) === stable(observation))) previous.observations.push(observation);
    if (title && !previous.titles.includes(title)) previous.titles.push(title);
    if (!previous.engines.includes(engine)) previous.engines.push(engine);
    previous.work_keys = [...new Set([...previous.work_keys, ...keys])];
    previous.public_credits = [...new Set([...previous.public_credits, ...credits])];
    if (typeof raw.publisher === 'string' && raw.publisher.trim() && !previous.publishers.includes(raw.publisher.trim())) previous.publishers.push(raw.publisher.trim());
    candidates.set(key, previous);
  }
  return [...candidates.values()];
}

/** Routing hints only: neither names nor scene attribution are confirmed here. */
export function classifyCandidates({ matchesByEngine = {}, visual = {}, blocked = false } = {}) {
  const candidates = normalizeCandidates(matchesByEngine);
  const keyed = new Map();
  for (const candidate of candidates) for (const key of candidate.work_keys) {
    if (!keyed.has(key)) keyed.set(key, []);
    keyed.get(key).push(candidate.url);
  }
  let route;
  if (blocked) route = 'blocked';
  else if (visual.multi_scene === true || visual.composite === true || visual.panel_count > 1) route = 'multi_scene';
  else if (keyed.size === 1) route = 'converged';
  else if (keyed.size > 1) route = 'noisy';
  else if (candidates.some(c => c.public_credits.length || c.publishers.length)) route = 'text_lead';
  else route = candidates.length ? 'noisy' : 'waiting';
  return { route, candidates, work_keys: [...keyed.keys()], source_confirmed: false,
    performer_confirmed: false, independent_sources_verified: false,
    scope: 'This frame/time point only; candidate grouping is a scheduling hint.' };
}

function validateManifest(manifest) {
  if (!manifest || manifest.schema_version !== 1 || !Array.isArray(manifest.items) || !manifest.items.length) throw new Error('Invalid batch manifest');
  identifier(manifest.batch_id, 'batch_id');
  const triplets = manifest.mode === 'video_triplets';
  if (manifest.mode != null && !triplets) throw new Error('Unsupported batch mode');
  if (triplets && (!Array.isArray(manifest.required_engines) || !manifest.required_engines.length
    || new Set(manifest.required_engines).size !== manifest.required_engines.length
    || manifest.required_engines.some(engine => !ENGINES.includes(engine)))) throw new Error('Triplet engines required');
  const seen = new Set();
  const items = manifest.items.map(raw => {
    identifier(raw.task_id, 'task_id');
    integer(raw.task_revision, 0, Number.MAX_SAFE_INTEGER, 'task_revision');
    if (!/^[a-f0-9]{40}$/i.test(raw.file_sha1 || '')) throw new Error('Invalid file_sha1');
    if (!raw.frame || typeof raw.frame.path !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.frame.sha256 || '')) throw new Error('Invalid frame');
    const supplementalIndex = integer(raw.supplemental_index ?? 0, 0, 2, 'supplemental_index');
    const item = { ...raw, file_sha1: raw.file_sha1.toUpperCase(), supplemental_index: supplementalIndex,
      frame: { ...raw.frame, sha256: raw.frame.sha256.toLowerCase() }, wake_evidence_refs: raw.wake_evidence_refs || [] };
    if (triplets) {
      item.round_index = integer(raw.round_index, 0, 1, 'round_index');
      item.frame_slot = integer(raw.frame_slot, 0, 2, 'frame_slot');
      if (!Number.isFinite(raw.frame.time_seconds) || raw.frame.time_seconds < 0) throw new Error('Triplet timestamp required');
      if (item.round_index > 0 && typeof raw.prior_round_ref !== 'string') throw new Error('Triplet retry proof required');
      if (raw.prior_decision_ref != null && typeof raw.prior_decision_ref !== 'string') throw new Error('Invalid triplet retry decision reference');
    }
    if (!Array.isArray(item.wake_evidence_refs) || !item.wake_evidence_refs.every(ref => typeof ref === 'string')) throw new Error('Invalid wake_evidence_refs');
    item.id = identifier(raw.id || `frame-${digest(`${raw.task_id}|${item.frame.sha256}`).slice(0, 24)}`, 'item id');
    if (seen.has(item.id)) throw new Error('Duplicate batch item id');
    seen.add(item.id);
    return item;
  });
  const groups = new Map();
  for (const item of items) {
    const key = `${item.task_id}|${item.file_sha1}${triplets ? `|${item.round_index}` : ''}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const frames = groups.get(key);
    const index = triplets ? item.frame_slot : item.supplemental_index;
    if (frames.has(index) && (triplets || frames.get(index) !== item.frame.sha256)) throw new Error('Distinct frames cannot reuse a frame slot');
    frames.set(index, item.frame.sha256);
  }
  for (const frames of groups.values()) {
    if (triplets && (frames.size !== 3 || ![0, 1, 2].every(slot => frames.has(slot)))) throw new Error('A triplet round requires all three slots');
    if (new Set(frames.values()).size > 3) throw new Error('Frame budget exceeded');
    for (const index of frames.keys()) for (let previous = 0; previous < index; previous++) if (!frames.has(previous)) throw new Error('Supplemental frame lacks prior frame');
  }
  if (triplets) for (const key of groups.keys()) {
    const group = items.filter(item => `${item.task_id}|${item.file_sha1}|${item.round_index}` === key);
    if (new Set(group.map(item => item.frame.time_seconds)).size !== 3) throw new Error('Triplet timestamps must be distinct');
    if (new Set(group.map(item => item.prior_round_ref)).size !== 1) throw new Error('Triplet retry proof must agree across slots');
    if (new Set(group.map(item => item.prior_decision_ref ?? null)).size !== 1) throw new Error('Triplet retry decision must agree across slots');
    if (group.some(item => typeof item.frame.evidence_ref !== 'string' || typeof item.file_id !== 'string')) throw new Error('Triplet source provenance required');
  }
  if (manifest.history_refs != null && (!Array.isArray(manifest.history_refs) || !manifest.history_refs.every(ref => typeof ref === 'string'))) throw new Error('Invalid history_refs');
  return { ...manifest, schema_version: 1, batch_id: manifest.batch_id, items };
}

export class ImageSearchBatch {
  static async open(options) { return new ImageSearchBatch(options).init(); }
  constructor({ root, runner, manifest, checkpointPath, run = 'image-search-batch', worker = 'scheduler',
    maxInFlight = 20, maxCollectRounds = 16, maxEngineWaitMs = 120000, pollDelayMs = 750,
    collectTimeoutMs = 12000, clock = Date.now,
    coordinationDirectory = 'runs/image-search-browser-coordination' } = {}) {
    this.root = path.resolve(root); this.runner = runner; this.manifestInput = manifest;
    this.run = identifier(run, 'run'); this.worker = identifier(worker, 'worker');
    this.options = { maxInFlight: integer(maxInFlight, 1, 20, 'maxInFlight'),
      maxCollectRounds: integer(maxCollectRounds, 1, 32, 'maxCollectRounds'),
      maxEngineWaitMs: integer(maxEngineWaitMs, 100, 3600000, 'maxEngineWaitMs'),
      pollDelayMs: integer(pollDelayMs, 0, 60000, 'pollDelayMs'),
      collectTimeoutMs: integer(collectTimeoutMs, 100, 12000, 'collectTimeoutMs') };
    if (typeof clock !== 'function' || !runner?.jobs || typeof runner.submit !== 'function' || typeof runner.collect !== 'function') throw new Error('Runner with initialized jobs is required');
    this.clock = clock;
    this.outputDirectory = path.join('runs', this.run, 'workers', this.worker);
    this.checkpointInput = checkpointPath || path.join(this.outputDirectory, 'batch-checkpoint.json');
    // All batches/runtimes using this project/browser must share this directory.
    this.coordinationDirectory = coordinationDirectory;
    this.running = false;
    this.closed = false;
    this.historyObservations = new Map();
  }
  async init() {
    // init is path/config discovery only. Never scan the global transaction history here.
    this.store = await new WorkflowStore(this.root).init();
    this.checkpointPath = await this.store.safe(this.checkpointInput);
    const coordination = await this.store.safe(this.coordinationDirectory);
    if (!path.relative(this.root, coordination).replaceAll('\\', '/').startsWith('runs/')) throw new Error('Browser coordination must stay in runs');
    this.fileHistoryDirectory = path.join(coordination, 'files');
    this.platformPath = path.join(coordination, 'platforms.json');
    const output = await this.store.safe(this.outputDirectory);
    if (path.relative(output, this.checkpointPath).startsWith('..') || path.isAbsolute(path.relative(output, this.checkpointPath))) throw new Error('Checkpoint must stay in this run worker directory');
    const source = typeof this.manifestInput === 'string' ? await this.read(this.manifestInput) : this.manifestInput;
    this.manifest = validateManifest(source);
    this.manifestHash = digest(stable(this.manifest));
    await fs.mkdir(path.dirname(this.checkpointPath), { recursive: true });
    const token = await this.acquireCheckpoint();
    try {
      const existing = await this.store.bytes(this.checkpointPath);
      if (existing) {
        this.checkpoint = JSON.parse(existing);
        if (this.checkpoint.schema_version !== 1 || this.checkpoint.manifest_sha256 !== this.manifestHash
          || stable(this.checkpoint.options) !== stable(this.options)) throw new Error('Checkpoint manifest/options mismatch');
        if (!this.checkpoint.items || !this.manifest.items.every(item => this.checkpoint.items[item.id])) throw new Error('Incomplete checkpoint');
      } else {
        this.checkpoint = { schema_version: 1, batch_id: this.manifest.batch_id, manifest_sha256: this.manifestHash,
          options: this.options, sequence: 0, items: Object.fromEntries(this.manifest.items.map(item => [item.id, {
            id: item.id, task_id: item.task_id, input_sha256: item.frame.sha256, state: 'pending', route: 'waiting',
            engine_budgets: Object.fromEntries(ENGINES.map(engine => [engine, { rounds: 0, started_at: null, next_poll_at: 0, last_polled: 0 }])),
            seen_evidence_refs: [...item.wake_evidence_refs], wake: null, no_increment: null,
          }])) };
        await this.save();
      }
    } finally { await this.releaseCheckpoint(token); }
    return this;
  }
  async read(ref) { return this.store.read(await this.store.safe(ref)); }
  engines() { return this.manifest.mode === 'video_triplets' ? this.manifest.required_engines : ENGINES; }
  async save() {
    this.checkpoint.updated_at = new Date(this.clock()).toISOString();
    await this.store.atomic(this.checkpointPath, `${JSON.stringify(this.checkpoint, null, 2)}\n`);
  }
  async readPlatforms() {
    const platforms = await this.loadPlatforms();
    this.checkpoint.platform_blocks = platforms.engines;
    return platforms;
  }
  async loadPlatforms() {
    const bytes = await this.store.bytes(this.platformPath);
    const platforms = bytes ? JSON.parse(bytes) : { schema_version: 1, engines: {}, events: [] };
    if (platforms.schema_version !== 1 || !platforms.engines || !Array.isArray(platforms.events)
      || Object.keys(platforms.engines).some(engine => !ENGINES.includes(engine)
        || typeof platforms.engines[engine].blocked !== 'boolean')) throw new Error('Invalid platform blocker record');
    return platforms;
  }
  async blockPlatform(engine, detail) { return this.updatePlatform(engine, detail, true); }
  async clearPlatform(engine, detail) { return this.updatePlatform(engine, detail, false); }
  async updatePlatform(engine, { reason, evidence_ref } = {}, blocked) {
    if (this.closed) throw new Error('Batch is disposed');
    if (this.running) throw new Error('Batch tick already running');
    if (!ENGINES.includes(engine) || typeof reason !== 'string' || !reason.trim() || typeof evidence_ref !== 'string') throw new Error('Platform change requires engine, reason and local evidence_ref');
    const [evidenceSha] = await this.evidence([evidence_ref]);
    this.running = true;
    let checkpointToken, platformToken;
    const lock = `${this.platformPath}.lock`;
    try {
      checkpointToken = await this.acquireCheckpoint();
      await this.reloadCheckpoint();
      await fs.mkdir(path.dirname(this.platformPath), { recursive: true });
      try { await fs.mkdir(lock); }
      catch (error) { if (error.code === 'EEXIST') throw new Error('Platform record lock busy; inspect before recovery'); throw error; }
      platformToken = crypto.randomUUID();
      try { await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ token: platformToken, run: this.run, worker: this.worker })); }
      catch (error) { await fs.rm(lock, { recursive: true }); platformToken = null; throw error; }
      const platforms = await this.readPlatforms();
      if (!blocked) {
        if (platforms.engines[engine]?.blocked !== true) throw new Error('Platform is not blocked');
        const prior = platforms.events.filter(event => event.engine === engine);
        if (prior.some(event => event.evidence_ref === evidence_ref || event.evidence_sha256 === evidenceSha)) throw new Error('Platform recovery requires previously unseen evidence');
      }
      const record = { engine, blocked, reason: reason.trim(), evidence_ref, evidence_sha256: evidenceSha,
        observed_at: new Date(this.clock()).toISOString(), run: this.run, worker: this.worker };
      platforms.engines[engine] = record; platforms.events.push(record);
      await this.store.atomic(this.platformPath, `${JSON.stringify(platforms, null, 2)}\n`);
      this.checkpoint.platform_blocks = platforms.engines;
      for (const item of this.manifest.items) await this.refresh(item);
      await this.save();
      return this.status();
    } finally {
      try {
        if (platformToken) {
          const owner = await this.store.read(path.join(lock, 'owner.json'));
          if (owner.token !== platformToken) throw new Error('Platform record owner changed; lock preserved');
          await fs.rm(lock, { recursive: true });
        }
      } finally {
        try { if (checkpointToken) await this.releaseCheckpoint(checkpointToken); }
        finally { this.running = false; }
      }
    }
  }
  entry(item) { return this.checkpoint.items[item.id]; }
  async evidence(refs) {
    if (!refs.length) throw new Error('New evidence references are required');
    const hashes = [];
    for (const ref of refs) {
      const file = await this.store.safe(ref);
      if (!(await fs.stat(file)).isFile()) throw new Error('Evidence reference is not a file');
      hashes.push(digest(await fs.readFile(file)));
    }
    return hashes;
  }
  async verifyReview(item) {
    if (typeof item.review_ref !== 'string') throw new Error('Missing view_image inspection record');
    const reviewFile = await this.store.safe(item.review_ref);
    const review = await this.store.read(reviewFile);
    const frameFile = await this.store.safe(item.frame.path);
    const actual = digest(await fs.readFile(frameFile));
    if (actual !== item.frame.sha256 || review.input_sha256?.toLowerCase() !== actual) throw new Error('Review/frame SHA256 mismatch');
    if (review.schema_version !== 1 || review.tool !== 'view_image' || review.task_id !== item.task_id
      || review.task_revision !== item.task_revision) throw new Error('Inspection task/tool binding mismatch');
    if (typeof review.image_path !== 'string' || await this.store.safe(review.image_path) !== frameFile) throw new Error('Inspection image path mismatch');
    if (review.full_frame !== true || review.uncropped !== true || !Number.isSafeInteger(review.panel_count)
      || review.panel_count < 1 || typeof review.composite !== 'boolean' || typeof review.multi_scene !== 'boolean'
      || !Array.isArray(review.visible_marks) || !review.visible_marks.every(mark => typeof mark === 'string')
      || typeof review.selection_reason !== 'string' || !review.selection_reason.trim()
      || !Number.isFinite(Date.parse(review.reviewed_at))) throw new Error('Incomplete original-frame inspection');
    if (typeof review.review_ref !== 'string' || await this.store.safe(review.review_ref) === reviewFile) throw new Error('Missing independent view_image execution reference');
    await this.evidence([review.review_ref]);
    return review;
  }
  async verifyHistoryBinding(taskId, fileSha1) {
    const task = await this.store.task(taskId);
    const hashes = [task.sha1, task.file_sha1, ...(task.members || []).flatMap(member => [member.sha1, member.file_sha1])]
      .filter(value => typeof value === 'string').map(value => value.toUpperCase());
    if (!hashes.includes(fileSha1)) throw new Error('Historical task/file SHA1 binding mismatch');
  }
  async associatedJobs() {
    if (this.jobAssociations) return this.jobAssociations;
    this.jobAssociations = new Map();
    const directory = this.runner.jobs.directory || await this.store.safe('state/image-search/jobs');
    let names;
    try { names = await fs.readdir(directory); } catch (error) { if (error.code === 'ENOENT') return this.jobAssociations; throw error; }
    for (const name of names.filter(value => value.endsWith('.json'))) {
      const job = await this.store.read(await this.store.safe(path.join(directory, name)));
      const sourceSha1 = job.file_sha1 || job.source_sha1 || job.input?.file_sha1 || job.input?.source_sha1;
      if (!/^[a-f0-9]{40}$/i.test(sourceSha1 || '') || !/^[a-f0-9]{64}$/i.test(job.input?.sha256 || '')) continue;
      const key = sourceSha1.toUpperCase();
      if (!this.jobAssociations.has(key)) this.jobAssociations.set(key, []);
      this.jobAssociations.get(key).push({ sha256: job.input.sha256.toLowerCase(), job_id: job.id,
        evidence_ref: path.relative(this.root, path.join(directory, name)) });
    }
    return this.jobAssociations;
  }
  async fileHistory(item, currentJob) {
    const file = await this.store.safe(path.join(this.fileHistoryDirectory, `${item.file_sha1}.json`));
    await fs.mkdir(path.dirname(file), { recursive: true });
    const lock = `${file}.lock`;
    const lockDeadline = Date.now() + 15000;
    while (true) {
      try { await fs.mkdir(lock); break; }
      catch (error) {
        if (error.code !== 'EEXIST' || Date.now() >= lockDeadline) throw error.code === 'EEXIST'
          ? new Error('File history lock wait expired; inspect owner before recovery') : error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    try {
      const stored = await this.store.bytes(file);
      const history = stored ? JSON.parse(stored) : { schema_version: 1, file_sha1: item.file_sha1, frames: {}, restrictions: {}, audit_refs: [] };
      if (history.schema_version !== 1 || history.file_sha1 !== item.file_sha1) throw new Error('File history identity mismatch');
      let submissionAllowed = false, submissionDenied = false;
      const audits = [...new Set([...(this.manifest.history_refs || []), ...(item.history_refs || [])])];
      const constrain = (engine, kind, evidenceRef, reason) => {
        if (!FILE_RESTRICTIONS.has(kind)) return;
        for (const name of engine === 'all' ? ENGINES : [engine]) {
          if (!ENGINES.includes(name)) throw new Error('Invalid historical constraint engine');
          history.restrictions[name] ||= [];
          if (!history.restrictions[name].some(value => value.kind === kind && value.evidence_ref === evidenceRef)) history.restrictions[name].push({ kind, evidence_ref: evidenceRef, reason: reason || null });
        }
      };
      const associate = frame => {
        if (!/^[a-f0-9]{64}$/i.test(frame.sha256 || '')) throw new Error('Invalid historical frame SHA256');
        const key = frame.sha256.toLowerCase();
        const previous = history.frames[key];
        if (previous?.job_id && frame.job_id && previous.job_id !== frame.job_id) throw new Error('Historical frame/job binding conflict');
        history.frames[key] = { job_id: frame.job_id || previous?.job_id || null,
          evidence_refs: [...new Set([...(previous?.evidence_refs || []), frame.evidence_ref].filter(Boolean))] };
      };
      for (const ref of audits) {
        const audit = await this.read(ref);
        if (audit.schema_version !== 1 || audit.verified !== true || !/^[a-f0-9]{40}$/i.test(audit.file_sha1 || '')
          || typeof audit.task_id !== 'string') throw new Error('Invalid verified historical audit binding');
        if (audit.file_sha1.toUpperCase() !== item.file_sha1) continue;
        await this.verifyHistoryBinding(audit.task_id, item.file_sha1);
        await this.evidence([audit.evidence_ref]);
        if (!['known', 'missing_job', 'unknown'].includes(audit.coverage_status) || typeof audit.submission_allowed !== 'boolean') throw new Error('Historical audit must explicitly assess coverage and submission');
        if (audit.constraints_ref) {
          const raw = await this.read(audit.constraints_ref);
          const constraints = Array.isArray(raw) ? raw : raw.constraints;
          if (!Array.isArray(constraints)) throw new Error('Invalid historical constraints file');
          for (const constraint of constraints) {
            if (constraint.file_sha1 && String(constraint.file_sha1).toUpperCase() !== item.file_sha1) continue;
            if (!constraint.file_sha1 && !constraint.task_id) throw new Error('Historical constraint lacks file/task binding');
            if (constraint.task_id) {
              const task = await this.store.task(constraint.task_id);
              const taskHashes = [task.sha1, task.file_sha1, ...(task.members || []).flatMap(member => [member.sha1, member.file_sha1])]
                .filter(value => typeof value === 'string').map(value => value.toUpperCase());
              if (!taskHashes.includes(item.file_sha1)) continue;
            }
            if (!FILE_RESTRICTIONS.has(constraint.kind)) throw new Error('Unsupported historical constraint kind');
            await this.evidence([constraint.evidence_ref]);
            constrain(constraint.engine, constraint.kind, constraint.evidence_ref, constraint.reason);
          }
        } else {
          for (const engine of ENGINES) {
            const assessment = audit.engines?.[engine];
            if (!assessment || !['none', ...FILE_RESTRICTIONS].includes(assessment.restriction)) throw new Error('Historical audit requires explicit per-engine assessment');
            await this.evidence([assessment.evidence_ref]);
            constrain(engine, assessment.restriction, assessment.evidence_ref);
          }
        }
        for (const frame of audit.known_frames || []) {
          await this.evidence([frame.evidence_ref]); associate(frame);
        }
        if (!history.audit_refs.includes(ref)) history.audit_refs.push(ref);
        if (audit.task_id === item.task_id && audit.coverage_status !== 'unknown' && audit.submission_allowed === true) submissionAllowed = true;
        if (audit.task_id === item.task_id && (audit.coverage_status === 'unknown' || audit.submission_allowed !== true)) submissionDenied = true;
      }
      for (const association of (await this.associatedJobs()).get(item.file_sha1) || []) associate(association);
      if (currentJob) {
        await this.verifyHistoryBinding(item.task_id, item.file_sha1);
        associate({ sha256: currentJob.input.sha256, job_id: currentJob.id, evidence_ref: `state/image-search/jobs/${currentJob.id}.json` });
      }
      for (const [sha256, association] of Object.entries(history.frames)) {
        const found = association.job_id ? { id: association.job_id } : await this.runner.jobs.findBySha(sha256);
        if (!found) continue;
        const job = await this.runner.jobs.get(found.id);
        if (job.input?.sha256?.toLowerCase() !== sha256) throw new Error('Historical job/input binding mismatch');
        association.job_id = job.id;
        for (const engine of ENGINES) if (FILE_RESTRICTIONS.has(job.engines[engine]?.status)) constrain(engine,
          job.engines[engine].status, `state/image-search/jobs/${job.id}.json`, 'Existing job records a file-level restriction');
      }
      const serialized = `${JSON.stringify(history, null, 2)}\n`;
      if (stored !== serialized) await this.store.atomic(file, serialized);
      const restrictedEngines = ENGINES.filter(engine => history.restrictions[engine]?.length);
      return { submission_allowed: submissionAllowed && !submissionDenied, restrictions: history.restrictions,
        restricted_engines: restrictedEngines, available_engines: ENGINES.filter(engine => !restrictedEngines.includes(engine)),
        history_ref: path.relative(this.root, file) };
    } finally { await fs.rm(lock, { recursive: true }); }
  }
  async taskGate(item) {
    await this.store.refreshPhase();
    const task = await this.store.task(item.task_id);
    if (task.revision !== item.task_revision) return 'task_revision_changed';
    const hashes = [task.sha1, task.file_sha1, ...(task.members || []).flatMap(member => [member.sha1, member.file_sha1])]
      .filter(value => typeof value === 'string').map(value => value.toUpperCase());
    if (!hashes.includes(item.file_sha1)) return 'task_file_sha1_mismatch';
    if (item.file_id) {
      const member = (task.members || []).find(value => value.file_id === item.file_id);
      if (!member) return 'task_member_mismatch';
      if ((member.sha1 || member.file_sha1) && String(member.sha1 || member.file_sha1).toUpperCase() !== item.file_sha1) return 'task_member_sha1_mismatch';
    } else {
      const memberHashes = (task.members || []).flatMap(member => [member.sha1, member.file_sha1])
        .filter(value => typeof value === 'string').map(value => value.toUpperCase());
      if (memberHashes.length && !memberHashes.includes(item.file_sha1)) return 'task_member_sha1_mismatch';
    }
    if (!this.store.phaseAllows(task)) return 'phase_paused';
    if (TERMINAL.has(task.status)) return 'task_terminal';
    const workState = this.store.workState(task);
    if (workState !== 'actionable') return `task_${workState}`;
    if (!task.claim || !Number.isFinite(Date.parse(task.claim.expires_at)) || Date.parse(task.claim.expires_at) <= this.clock()) return 'task_claim_required';
    if (task.claim.token !== item.claim_token || task.claim.run_id !== this.run || task.claim.worker_id !== this.worker) return 'task_claim_mismatch';
    return null;
  }
  budgetReason(entry, engine) {
    const budget = entry.engine_budgets[engine];
    if (budget.rounds >= this.options.maxCollectRounds) return 'collection_round_budget';
    if (budget.started_at !== null && this.options.maxEngineWaitMs - (this.clock() - budget.started_at) < 100) return 'engine_wait_budget';
    return null;
  }
  async refresh(item) {
    const entry = this.entry(item);
    const found = await this.runner.jobs.findBySha(item.frame.sha256);
    const job = found ? await this.runner.jobs.get(found.id) : null;
    if (job && job.input.sha256.toLowerCase() !== item.frame.sha256) throw new Error('Job SHA binding mismatch');
    entry.job_id = job?.id || null;
    const historyVersion = stable({ job_id: job?.id || null, revision: job?.revision ?? null });
    if (this.historyObservations.get(item.id) !== historyVersion || !entry.file_history) {
      try { entry.file_history = await this.fileHistory(item, job); }
      catch (error) { entry.file_history = { submission_allowed: false, restrictions: {}, error: String(error.message) }; }
      this.historyObservations.set(item.id, historyVersion);
    }
    entry.engine_states = Object.fromEntries(ENGINES.map(engine => [engine, job?.engines[engine]?.status || 'queued']));
    entry.raw_engine_states = { ...entry.engine_states };
    const active = [], blocked = [], queued = [];
    for (const engine of this.engines()) {
      const record = job?.engines[engine] || { status: 'queued' };
      if (['ready', 'query_complete_no_links'].includes(record.status)
        && (typeof record.input_sha256 !== 'string' || record.input_sha256.toLowerCase() !== item.frame.sha256)) {
        entry.engine_states[engine] = 'needs_input_verification';
        blocked.push({ engine, reason: 'needs_input_verification' }); continue;
      }
      if (record.status === 'ready' && record.query_ready === true && record.full_frame_verified === true && record.matches?.length) continue;
      if (record.status === 'query_complete_no_links') {
        if (record.query_ready === true && record.full_frame_verified === true) continue;
        const reason = record.query_ready === true ? 'needs_scope_verification' : 'needs_input_verification';
        entry.engine_states[engine] = reason;
        blocked.push({ engine, reason });
        continue;
      }
      const platform = this.checkpoint.platform_blocks?.[engine];
      if (platform?.blocked && !FILE_RESTRICTIONS.has(record.status)) {
        entry.engine_states[engine] = 'blocked_upload';
        blocked.push({ engine, reason: 'blocked_upload', platform: true, platform_reason: platform.reason, evidence_ref: platform.evidence_ref });
        continue;
      }
      if (TECHNICAL.has(record.status) || record.status.startsWith('blocked_')) { blocked.push({ engine, reason: record.status }); continue; }
      if (record.status === 'ready') {
        entry.engine_states[engine] = record.query_ready !== true ? 'needs_input_verification'
          : record.full_frame_verified !== true ? 'needs_scope_verification' : 'awaiting_query';
        blocked.push({ engine, reason: 'invalid_ready_evidence' }); continue;
      }
      if (record.status === 'queued') { queued.push(engine); continue; }
      const budget = entry.engine_budgets[engine];
      if (budget.started_at === null) budget.started_at = this.clock();
      const exhausted = this.budgetReason(entry, engine);
      if (exhausted) blocked.push({ engine, reason: exhausted }); else active.push(engine);
    }
    entry.collectable = active; entry.queued = queued; entry.engine_blockers = blocked;
    entry.usable_engines = this.engines().filter(engine => {
      const record = job?.engines[engine];
      return record && ['ready', 'query_complete_no_links'].includes(record.status)
        && record.query_ready === true && record.full_frame_verified === true;
    });
    const usablePartial = entry.usable_engines.length > 0 && blocked.length > 0 && blocked.every(value => value.platform === true);
    // Cached evidence remains readable while phase/task gates are closed. No browser is touched.
    let visual = {};
    if (item.review_ref) { try { visual = await this.read(item.review_ref); } catch {} }
    const classification = classifyCandidates({ matchesByEngine: Object.fromEntries(ENGINES.map(engine => [engine, job?.engines[engine]?.matches || []])), visual,
      blocked: !usablePartial && blocked.some(value => !/_budget$/.test(value.reason)) });
    Object.assign(entry, classification);
    if (active.length) entry.state = 'active';
    else if (queued.length) entry.state = 'pending';
    else entry.state = blocked.length && !usablePartial ? (blocked.every(value => /_budget$/.test(value.reason)) ? 'waiting' : 'blocked') : 'settled';
    if (entry.state === 'waiting') entry.route = 'waiting';
    entry.resume_condition = blocked.length ? 'New item-specific evidence or a verified repair of the recorded engine blocker; never automatic reupload.'
      : entry.route === 'waiting' ? 'A new full original frame, candidate or official page with an explicit information goal.' : null;
    if (['settled', 'waiting'].includes(entry.state) && entry.no_increment === null) {
      const prior = this.manifest.items.filter(other => other.task_id === item.task_id && other.file_sha1 === item.file_sha1
        && other.supplemental_index < item.supplemental_index).flatMap(other => this.entry(other).candidates || []);
      const seen = new Set(prior.map(evidenceKey));
      entry.no_increment = !entry.candidates.some(candidate => !seen.has(evidenceKey(candidate)));
    }
    return entry;
  }
  async supplementalGate(item) {
    if (this.manifest.mode === 'video_triplets') {
      const supports = async frame => {
        const task = await this.store.task(item.task_id);
        const duration = Number(task.metadata?.duration_seconds ?? task.source_metadata?.duration_seconds);
        if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(frame.seconds)
          || frame.seconds < 0 || frame.seconds >= duration) throw new Error('Triplet timestamp outside source duration');
        if (!frame.evidence_ref || !evidenceSupportsFrame(await this.read(frame.evidence_ref), frame,
          { sha1: item.file_sha1, file_id: item.file_id })) throw new Error('Triplet source/time provenance mismatch');
      };
      await supports({ ...item.frame, seconds: item.frame.time_seconds });
      if (item.round_index === 0) return;
      const prior = await this.read(item.prior_round_ref);
      if (prior.schema_version !== 1 || prior.kind !== 'video_triplet_round' || prior.task_id !== item.task_id
        || prior.file_sha1 !== item.file_sha1 || prior.round_index !== item.round_index - 1
        || !['all_empty', 'no_lead_results', 'results_captured'].includes(prior.outcome) || !Array.isArray(prior.frames) || prior.frames.length !== 3
        || new Set(prior.frames.map(frame => frame.frame_slot)).size !== 3
        || ![0,1,2].every(slot => prior.frames.some(frame => frame.frame_slot === slot))
        || new Set(prior.frames.map(frame => frame.time_seconds)).size !== 3
        || prior.frames.some(frame => !Number.isFinite(frame.time_seconds) || frame.time_seconds < 0
          || frame.time_seconds === item.frame.time_seconds)
        || JSON.stringify(prior.required_engines) !== JSON.stringify(this.manifest.required_engines)) throw new Error('Prior triplet is not a complete verified round');
      if (prior.outcome === 'results_captured') {
        if (typeof item.prior_decision_ref !== 'string') throw new Error('No-unique-source decision required before second round');
        const decisionDoc = await this.read(item.prior_decision_ref);
        const decision = decisionDoc.decisions?.find(row => row.task_id === item.task_id && row.file_sha1 === item.file_sha1
          && row.round_index === prior.round_index && row.prior_round_ref === item.prior_round_ref);
        if (decisionDoc.schema_version !== 1 || decisionDoc.kind !== 'video_triplet_round_decisions'
          || decisionDoc.run_id !== this.run || decisionDoc.worker_id !== this.worker
          || !decision || decision.decision !== 'no_unique_official_scene' || decision.unique_official_match_found !== false
          || typeof decision.review_ref !== 'string' || !Array.isArray(decision.evidence_refs)
          || !decision.evidence_refs.includes(decision.review_ref) || !decision.evidence_refs.includes(item.prior_round_ref)) {
          throw new Error('Invalid no-unique-official-scene retry decision');
        }
      }
      const priorFramesWithJobs = [];
      for (const frame of prior.frames) {
        await supports({ ...frame, seconds: frame.time_seconds });
        const found = await this.runner.jobs.findBySha(frame.sha256);
        if (!found || found.id !== frame.job_id) throw new Error('Prior triplet job identity mismatch');
        const job = await this.runner.jobs.get(found.id);
        priorFramesWithJobs.push({ ...frame, job });
        for (const engine of this.manifest.required_engines) {
          const record = job.engines[engine];
          const complete = record?.query_ready === true && record?.full_frame_verified === true
            && ['ready', 'query_complete_no_links'].includes(record.status) && Array.isArray(record.matches);
          const validEmpty = prior.outcome !== 'all_empty' || record?.status === 'query_complete_no_links' && record.matches.length === 0;
          if (job.input.sha256 !== frame.sha256 || record?.input_sha256 !== frame.sha256 || !complete || !validEmpty) {
            throw new Error('Prior triplet contains an unverified/blocked frame');
          }
        }
      }
      if (prior.outcome === 'no_lead_results'
        && assessTriplet(priorFramesWithJobs, this.manifest.required_engines).outcome !== 'no_lead_results') {
        throw new Error('Prior triplet has a candidate lead or incomplete result set');
      }
      if (['all_empty', 'no_lead_results'].includes(prior.outcome) && item.prior_decision_ref) {
        throw new Error('Automatic empty/no-lead retries use the verified round proof only');
      }
      return;
    }
    if (!item.supplemental_index) return;
    const refs = this.entry(item).wake?.evidence_refs || item.wake_evidence_refs;
    const goal = this.entry(item).wake?.information_goal || item.information_goal;
    if (typeof goal !== 'string' || !goal.trim()) throw new Error('Supplemental frame requires information_goal');
    const hashes = await this.evidence(refs);
    const prior = this.manifest.items.filter(other => other.task_id === item.task_id && other.file_sha1 === item.file_sha1
      && other.supplemental_index < item.supplemental_index).sort((a, b) => b.supplemental_index - a.supplemental_index);
    if (prior.some(other => this.entry(other).state === 'pending' || this.entry(other).state === 'active')) {
      const error = new Error('Prior frame has not completed first-pass processing');
      error.code = 'FRAME_DEPENDENCY_PENDING'; throw error;
    }
    if (prior.slice(0, 2).length === 2 && prior.slice(0, 2).every(other => this.entry(other).no_increment === true)) throw new Error('Two consecutive frames added no effective candidates');
    if (prior.some(other => this.entry(other).engine_blockers?.some(block => !/_budget$/.test(block.reason)
      && !(block.platform === true && this.entry(other).usable_engines?.length)))) throw new Error('Resolve the prior technical/policy blocker before supplemental search');
    const used = new Set(prior.flatMap(other => [...other.wake_evidence_refs, ...(this.entry(other).wake?.evidence_refs || [])]));
    if (!refs.some(ref => !used.has(ref))) throw new Error('Supplemental frame requires new evidence');
    const usedHashes = used.size ? new Set(await this.evidence([...used])) : new Set();
    if (!hashes.some(value => !usedHashes.has(value))) throw new Error('Supplemental evidence contents were already seen');
  }
  historyGate(item, history = this.entry(item).file_history) {
    if (history?.error) throw new Error(`history_audit_invalid:${history.error}`);
    const restricted = Object.keys(history?.restrictions || {}).filter(engine => history.restrictions[engine].length);
    if (restricted.length) throw new Error(`file_policy_restriction:${restricted.join(',')}; healthy engines require a separate reviewed single-engine plan`);
    if (history?.submission_allowed !== true) throw new Error('coverage_unverified: explicit historical audit must authorize every new submission, including queued jobs');
  }
  async wake(itemId, { evidence_refs, information_goal } = {}) {
    if (this.closed) throw new Error('Batch is disposed');
    if (this.running) throw new Error('Batch tick already running');
    this.running = true;
    let checkpointToken;
    try {
      checkpointToken = await this.acquireCheckpoint();
      await this.reloadCheckpoint();
      const item = this.manifest.items.find(value => value.id === itemId);
      if (!item) throw new Error('Unknown batch item');
      const entry = this.entry(item);
      if (!['waiting', 'blocked'].includes(entry.state)) throw new Error('Only waiting/blocked items can be awakened');
      if (typeof information_goal !== 'string' || !information_goal.trim() || !Array.isArray(evidence_refs)) throw new Error('Wake requires information goal and evidence references');
      const hashes = await this.evidence(evidence_refs);
      if (!evidence_refs.some(ref => !entry.seen_evidence_refs.includes(ref))) throw new Error('Wake requires previously unseen evidence');
      const seenHashes = entry.seen_evidence_refs.length ? new Set(await this.evidence(entry.seen_evidence_refs)) : new Set();
      if (!hashes.some(value => !seenHashes.has(value))) throw new Error('Wake requires previously unseen evidence contents');
      const gate = await this.taskGate(item);
      if (gate) throw new Error(`Task gate remains closed: ${gate}`);
      const found = await this.runner.jobs.findBySha(item.frame.sha256);
      const job = found ? await this.runner.jobs.get(found.id) : null;
      if (job && ENGINES.some(engine => TECHNICAL.has(job.engines[engine].status) || job.engines[engine].status.startsWith('blocked_'))) throw new Error('Repair the existing engine blocker before wake');
      entry.wake = { evidence_refs, information_goal, at: new Date(this.clock()).toISOString() };
      entry.seen_evidence_refs = [...new Set([...entry.seen_evidence_refs, ...evidence_refs])];
      for (const engine of ENGINES) if (!['ready', 'query_complete_no_links'].includes(job?.engines[engine]?.status)) {
        const submitted = job?.engines[engine]?.status && job.engines[engine].status !== 'queued';
        entry.engine_budgets[engine] = { rounds: 0, started_at: submitted ? this.clock() : null, next_poll_at: 0, last_polled: 0 };
      }
      entry.state = 'pending'; entry.gate = null;
      this.historyObservations.delete(item.id);
      await this.save();
      return this.status();
    } finally {
      try { if (checkpointToken) await this.releaseCheckpoint(checkpointToken); }
      finally { this.running = false; }
    }
  }
  status() {
    const entries = this.manifest.items.map(item => structuredClone(this.entry(item)));
    const counts = Object.fromEntries(['pending', 'active', 'settled', 'waiting', 'blocked'].map(state => [state, entries.filter(entry => entry.state === state).length]));
    return { batch_id: this.manifest.batch_id, checkpoint_path: this.checkpointPath, counts,
      first_pass_finished: counts.settled + counts.waiting + counts.blocked,
      platform_blocks: structuredClone(this.checkpoint.platform_blocks || {}), source_confirmed: 0, items: entries };
  }
  /** Autonomous bounded driver. Each tick retains all task/history/browser gates. */
  async runAutomatic({ maxDurationMs = 45000, maxTicks = 64, onProgress } = {}) {
    integer(maxDurationMs, 100, 60000, 'maxDurationMs');
    integer(maxTicks, 1, 128, 'maxTicks');
    if (onProgress !== undefined && typeof onProgress !== 'function') throw new Error('Invalid onProgress');
    const started = Date.now(); const actions = [];
    let latest;
    for (let ticks = 1; ticks <= maxTicks; ticks++) {
      latest = await this.tick();
      actions.push(...(latest.actions || (latest.action ? [latest.action] : [])));
      await onProgress?.({ tick: ticks, action: latest.action, actions: latest.actions || [], elapsed_ms: Date.now() - started,
        done: latest.done, counts: latest.summary.counts });
      if (latest.done) return { ...latest, exit_reason: 'complete', driver: { ticks, actions, elapsed_ms: Date.now() - started } };
      const remaining = maxDurationMs - (Date.now() - started);
      if (remaining <= 0 || ticks === maxTicks) return { ...latest, exit_reason: remaining <= 0 ? 'time_slice' : 'tick_limit',
        driver: { ticks, actions, elapsed_ms: Date.now() - started } };
      const delay = Math.min(1000, remaining, Math.max(0, (latest.next_due_at || this.clock()) - this.clock()));
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  async dispose() {
    if (this.running) throw new Error('Cannot dispose a running batch');
    this.closed = true;
  }
  async acquireCheckpoint() {
    const lock = `${this.checkpointPath}.lock`;
    try { await fs.mkdir(lock); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('Batch coordinator lock busy; inspect owner before recovery'); throw error; }
    const token = crypto.randomUUID();
    try {
      await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ token, run: this.run, worker: this.worker, at: new Date(this.clock()).toISOString() }));
    } catch (error) { await fs.rm(lock, { recursive: true }); throw error; }
    return token;
  }
  async releaseCheckpoint(token) {
    const lock = `${this.checkpointPath}.lock`;
    const owner = await this.store.read(path.join(lock, 'owner.json'));
    if (owner.token !== token) throw new Error('Batch lease owner changed; lock preserved');
    await fs.rm(lock, { recursive: true });
  }
  async reloadCheckpoint() {
    const persisted = JSON.parse(await this.store.bytes(this.checkpointPath));
    if (persisted.manifest_sha256 !== this.manifestHash || stable(persisted.options) !== stable(this.options)) throw new Error('Checkpoint manifest/options changed');
    this.checkpoint = persisted;
  }
  async tick() {
    if (this.closed) throw new Error('Batch is disposed');
    if (this.running) throw new Error('Batch tick already running');
    this.running = true;
    let checkpointToken = null;
    try {
      checkpointToken = await this.acquireCheckpoint();
      await this.reloadCheckpoint();
      await this.readPlatforms();
      for (const item of this.manifest.items) await this.refresh(item);
      this.checkpoint.interrupted_actions ||= [];
      const legacyPending = this.checkpoint.pending_action;
      if (legacyPending) this.checkpoint.interrupted_actions.push(legacyPending);
      this.checkpoint.pending_action = null;
      const liveTokens = new Set();
      for (const item of this.manifest.items) {
        const entry = this.entry(item), lease = entry.action_lease;
        if (!lease) continue;
        if (Date.parse(lease.expires_at) > this.clock()) liveTokens.add(lease.token);
        else {
          entry.interrupted_actions ||= [];
          entry.interrupted_actions.push(lease);
          entry.interrupted_actions = entry.interrupted_actions.slice(-8);
          delete entry.action_lease;
        }
      }
      this.checkpoint.pending_actions = (this.checkpoint.pending_actions || []).filter(action => liveTokens.has(action.token));
      this.checkpoint.interrupted_actions = this.checkpoint.interrupted_actions.slice(-32);
      for (const item of this.manifest.items) {
        const entry = this.entry(item);
        if (!['pending', 'active'].includes(entry.state)) continue;
        entry.gate = await this.taskGate(item);
        if (entry.gate) { entry.state = 'blocked'; entry.route = 'blocked'; entry.resume_condition = `Resolve ${entry.gate} in shared task/project state; scheduler cannot override it.`; }
      }
      const now = this.clock(), actionSpecs = [], activeItems = this.manifest.items.filter(item => this.entry(item).state === 'active');
      for (const item of activeItems) {
        const entry = this.entry(item);
        if (entry.action_lease || !entry.job_id) continue;
        const dueEngine = entry.collectable.filter(engine => entry.engine_budgets[engine].next_poll_at <= now)
          .sort((a, b) => entry.engine_budgets[a].last_polled - entry.engine_budgets[b].last_polled)[0];
        if (dueEngine) actionSpecs.push({ type: 'collect', item, engine: dueEngine, job_id: entry.job_id });
      }
      const pendingLeases = this.manifest.items.filter(item => this.entry(item).state === 'pending' && this.entry(item).action_lease).length;
      let submitSlots = Math.max(0, this.options.maxInFlight - activeItems.length - pendingLeases);
      const scheduledFrameHashes = new Set(actionSpecs.map(action => action.item.frame.sha256));
      for (const item of this.manifest.items) {
        if (!submitSlots) break;
        const entry = this.entry(item);
        if (entry.state !== 'pending' || entry.action_lease || (entry.next_submit_at || 0) > now
          || scheduledFrameHashes.has(item.frame.sha256)) continue;
        try {
          this.historyGate(item); await this.supplementalGate(item); await this.verifyReview(item);
          actionSpecs.push({ type: 'submit', item, job_id: entry.job_id });
          scheduledFrameHashes.add(item.frame.sha256); submitSlots--;
        } catch (error) {
          entry.gate = String(error.message);
          if (error.code !== 'FRAME_DEPENDENCY_PENDING') { entry.state = 'blocked'; entry.route = 'blocked'; }
        }
      }
      for (const spec of actionSpecs) {
        const entry = this.entry(spec.item), sequence = ++this.checkpoint.sequence, startedAt = this.clock();
        const action = { type: spec.type, item_id: spec.item.id, job_id: spec.job_id || null, engine: spec.engine || null };
        const token = crypto.randomUUID();
        entry.action_lease = { ...action, token, sequence, started_at: new Date(startedAt).toISOString(),
          expires_at: new Date(startedAt + 120000).toISOString() };
        spec.action = action; spec.token = token; spec.sequence = sequence; spec.started_at = startedAt;
        this.checkpoint.pending_actions.push({ ...action, token, sequence, at: new Date(startedAt).toISOString() });
        if (spec.type === 'collect') {
          const budget = entry.engine_budgets[spec.engine];
          budget.rounds++; budget.last_polled = sequence; budget.next_poll_at = startedAt + this.options.pollDelayMs;
        }
      }
      await this.save();
      await this.releaseCheckpoint(checkpointToken); checkpointToken = null;

      const outcomes = await Promise.all(actionSpecs.map(async spec => {
        const result = { spec, observations: [], error: null, gate: null };
        try {
          const gate = await this.taskGate(spec.item);
          if (gate) { result.gate = gate; return result; }
          if (spec.type === 'submit') {
            const platforms = await this.loadPlatforms();
            const allowed = this.engines().filter(engine => !platforms.engines?.[engine]?.blocked);
            if (!allowed.length) return result;
            const found = await this.runner.jobs.findBySha(spec.item.frame.sha256);
            const currentJob = found ? await this.runner.jobs.get(found.id) : null;
            const history = await this.fileHistory(spec.item, currentJob);
            this.historyGate(spec.item, history); await this.supplementalGate(spec.item); await this.verifyReview(spec.item);
            await this.runner.submit(spec.item.frame, { skipEngines: ENGINES.filter(engine => !allowed.includes(engine)) });
          } else {
            const budget = this.entry(spec.item).engine_budgets[spec.engine];
            const remaining = this.options.maxEngineWaitMs - (this.clock() - budget.started_at);
            const collected = await this.runner.collect(spec.job_id, { skipEngines: ENGINES.filter(engine => engine !== spec.engine),
              timeoutMs: Math.max(100, Math.min(this.options.collectTimeoutMs, remaining)) });
            result.observations = (collected.record?.results || []).filter(record => record.engine === spec.engine);
          }
        } catch (error) {
          if (error?.code === 'IMAGE_SEARCH_SLOTS_FULL') { result.slotBusy = true; return result; }
          result.error = String(error?.message ?? error).slice(0, 500);
          if (/^Task gate closed before browser action:/.test(result.error)) result.gate = result.error.slice('Task gate closed before browser action:'.length).trim();
          if (/^(coverage_unverified|history_audit_invalid|file_policy_restriction|review_|supplemental|Prior frame)/.test(result.error)) result.gate = result.error;
        }
        return result;
      }));

      checkpointToken = await this.acquireCheckpoint();
      await this.reloadCheckpoint();
      for (const outcome of outcomes) {
        const { spec } = outcome, entry = this.entry(spec.item);
        if (entry.action_lease?.token !== spec.token) continue;
        const completedAt = this.clock(), error = outcome.error;
        if (outcome.slotBusy) entry.next_submit_at = completedAt + 500;
        else delete entry.next_submit_at;
        if (error) {
          this.checkpoint.last_errors ||= [];
          this.checkpoint.last_errors.push({ ...spec.action, message: error, at: new Date(completedAt).toISOString() });
          this.checkpoint.last_errors = this.checkpoint.last_errors.slice(-50);
        }
        for (const observation of outcome.observations) {
          const budget = entry.engine_budgets[observation.engine], reason = observation.reason || observation.status;
          const passive = ['query_image_loading', 'query_navigation_processing', 'corner_geometry_not_ready',
            'exact_processing', 'exact_processing_after_scope', 'scope_processing', 'all_scope_processing',
            'sites_processing', 'results_loading_or_empty_unverified'].includes(reason);
          budget.idle_polls = passive ? (budget.last_reason === reason ? (budget.idle_polls || 0) + 1 : 1) : 0;
          budget.last_reason = reason;
          budget.next_poll_delay_ms = Math.max(this.options.pollDelayMs, passive ? Math.min(2000, 250 * 2 ** Math.min(budget.idle_polls, 3)) : 0);
          budget.next_poll_at = completedAt + budget.next_poll_delay_ms;
          entry.collection_observations ||= [];
          entry.collection_observations.push({ engine: observation.engine, at: new Date(completedAt).toISOString(), status: observation.status,
            reason, matches: observation.matches?.length || 0, full_frame_verified: observation.full_frame_verified === true,
            next_poll_delay_ms: budget.next_poll_delay_ms, stages_ms: observation.stage_timings_ms || {} });
          entry.collection_observations = entry.collection_observations.slice(-32);
        }
        entry.last_action_timing = { type: spec.type, engine: spec.engine || null, sequence: spec.sequence,
          started_at: new Date(spec.started_at).toISOString(), completed_at: new Date(completedAt).toISOString(),
          elapsed_ms: Math.max(0, completedAt - spec.started_at), outcome: outcome.slotBusy ? 'deferred'
            : error ? 'error' : 'completed' };
        entry.timings_ms ||= { submit: 0, collect: 0 };
        entry.timings_ms[spec.type] += entry.last_action_timing.elapsed_ms;
        delete entry.action_lease;
        this.checkpoint.pending_actions = this.checkpoint.pending_actions.filter(action => action.token !== spec.token);
        await this.refresh(spec.item);
        if (outcome.gate) {
          entry.state = 'blocked'; entry.route = 'blocked'; entry.gate = outcome.gate;
          entry.resume_condition = `Resolve ${outcome.gate} in shared task/project state; scheduler cannot override it.`;
        }
      }
      await this.save();
      const summary = this.status();
      const due = this.manifest.items.flatMap(item => {
        const entry = this.entry(item), values = entry.state === 'active' ? entry.collectable.map(engine => entry.engine_budgets[engine].next_poll_at) : [];
        if (entry.state === 'pending' && entry.next_submit_at) values.push(entry.next_submit_at);
        if (entry.action_lease) values.push(Date.parse(entry.action_lease.expires_at));
        return values;
      });
      const actions = actionSpecs.map(spec => spec.action);
      return { done: !summary.counts.pending && !summary.counts.active, action: actions[0] || null, actions,
        next_due_at: due.length ? Math.min(...due) : null, checkpoint_path: this.checkpointPath, summary };
    } finally {
      try { if (checkpointToken) await this.releaseCheckpoint(checkpointToken); }
      finally { this.running = false; }
    }
  }
}
