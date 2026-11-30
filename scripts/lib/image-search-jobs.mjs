import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { WorkflowStore } from './workflow-store.mjs';

export const ENGINES = ['google_lens', 'yandex'];
export const ENGINE_STATES = ['queued', 'submitting', 'submission_uncertain', 'awaiting_query', 'collecting', 'ready', 'query_complete_no_links', 'needs_scope_verification', 'needs_input_verification', 'query_expired', 'tab_unavailable', 'blocked_policy', 'blocked_captcha', 'blocked_upload'];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const serialize = value => `${JSON.stringify(value, null, 2)}\n`;
const now = () => new Date().toISOString();
const validId = value => { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || value.includes('..')) throw new Error('Invalid identifier'); return value; };
const positiveInteger = (value, min, max) => { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid numeric option'); return value; };
const resultArray = data => Array.isArray(data) ? data : data.results;
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const equal = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
function validateCursor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cursor');
  const allowed = ['resume', 'normalization', 'normalization_all', 'historical_all_scope'];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('Unsupported cursor field');
  if (value.normalization != null) {
    const normalization = value.normalization;
    if (!normalization || typeof normalization !== 'object' || Array.isArray(normalization) || Object.keys(normalization).some(key => key !== 'drags') || !Array.isArray(normalization.drags)) throw new Error('Invalid cursor normalization');
    if (!normalization.drags.every(drag => drag && typeof drag === 'object' && !Array.isArray(drag) && Object.keys(drag).length === 1 && typeof drag.corner === 'string' && drag.corner.length <= 64)) throw new Error('Cursor normalization only accepts drag corners');
  }
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded, 'utf8') > 8192) throw new Error('Cursor exceeds 8KB');
  const copy = JSON.parse(encoded);
  const inspect = item => {
    if (!item || typeof item !== 'object') return;
    for (const [key, field] of Object.entries(item)) {
      if (['before', 'after', 'dom', 'html', 'base64', 'screenshot'].includes(key.toLowerCase())) throw new Error('Cursor must not contain DOM/image snapshots');
      if (typeof field === 'string' && /^data:image\/.*;base64,/i.test(field)) throw new Error('Cursor must not contain image base64');
      inspect(field);
    }
  };
  inspect(copy);
  return copy;
}

export class ImageSearchJobs {
  constructor(root) { this.root = path.resolve(root); }
  async init() {
    this.store = await new WorkflowStore(this.root).init();
    this.directory = await this.store.safe('state/image-search/jobs');
    this.events = await this.store.safe('state/image-search/events');
    return this;
  }
  file(id) { return path.join(this.directory, `${validId(id)}.json`); }
  async get(id) {
    try {
      return await this.store.read(await this.store.safe(this.file(id)));
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }
  async list({ limit = 20 } = {}) {
    positiveInteger(limit, 1, 100);
    let names;
    try { names = await fs.readdir(this.directory); } catch (error) { if (error.code === 'ENOENT') return { total: 0, jobs: [] }; throw error; }
    names = names.filter(name => name.endsWith('.json')).sort();
    const jobs = await Promise.all(names.slice(0, limit).map(name => this.get(name.slice(0, -5))));
    return { total: names.length, jobs: jobs.map(job => this.summary(job)) };
  }
  summary(job) {
    return { id: job.id, input_sha256: job.input.sha256, revision: job.revision, cached: this.cached(job), lease: job.lease || null,
      engines: Object.fromEntries(ENGINES.map(engine => [engine, { status: job.engines[engine].status, tab_id: job.engines[engine].tab_id, attempt_id: job.engines[engine].attempt_id, query_url: job.engines[engine].query_url, matches: job.engines[engine].matches.length }])) };
  }
  idForSha(sha256) {
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) throw new Error('Invalid input SHA256');
    return `image-${sha(`${sha256.toLowerCase()}|${ENGINES.join(',')}|whole_image`).slice(0, 32)}`;
  }
  async findBySha(sha256) {
    const content = await this.store.bytes(this.file(this.idForSha(sha256)));
    return content === null ? null : this.summary(JSON.parse(content));
  }
  cached(job) {
    return ENGINES.every(engine => { const item = job.engines[engine]; return item.status === 'ready' && item.query_ready === true && item.full_frame_verified === true && item.matches.length > 0; });
  }
  async metadata(meta) {
    const input = meta.input || meta;
    for (const field of ['width', 'height']) {
      if (input[field] != null && (!Number.isSafeInteger(input[field]) || input[field] <= 0)) throw new Error(`Invalid input ${field}`);
    }
    const file = await this.store.safe(input.path || input.file);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error('Input is not a file');
    const bytes = await fs.readFile(file);
    const actual = sha(bytes);
    if (!/^[a-f0-9]{64}$/i.test(input.sha256 || '') || actual !== input.sha256.toLowerCase()) throw new Error('Input SHA256 mismatch');
    if (input.bytes !== undefined && input.bytes !== bytes.length) throw new Error('Input byte count mismatch');
    return { path: path.relative(this.root, file), sha256: actual, bytes: bytes.length,
      width: input.width ?? null, height: input.height ?? null };
  }
  initial(input) {
    const id = this.idForSha(input.sha256);
    return { schema_version: 1, id, input, mode: 'whole_image', revision: 0, created_at: now(), updated_at: now(), negative_query_cached: false,
      engines: Object.fromEntries(ENGINES.map(engine => [engine, { status: 'queued', tab_id: null, attempt_id: null, query_url: null, query_ready: false, full_frame_verified: false, matches: [] }])) };
  }
  async create(meta, { run = 'image-search', worker = 'coordinator' } = {}) {
    validId(run); validId(worker);
    const input = await this.metadata(meta), candidate = this.initial(input);
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      await this.metadata(input);
      const existing = await this.store.bytes(this.file(candidate.id));
      if (existing !== null) { const job = JSON.parse(existing); return { job, created: false, cached: this.cached(job) }; }
      candidate.created_by = { run, worker };
      await this.store.atomic(this.file(candidate.id), serialize(candidate));
      return { job: candidate, created: true, cached: false };
    });
  }
  async guard(job, { revision, token, worker }) {
    if (job.revision !== revision) throw new Error('Revision conflict');
    if (!job.lease || job.lease.token !== token || job.lease.owner !== worker) throw new Error('Lease owner/token mismatch');
    if (Date.parse(job.lease.expires_at) <= Date.now()) throw new Error('Lease expired');
    await this.metadata(job.input);
  }
  async save(job, type, metadata = {}) {
    job.updated_at = now(); job.revision++;
    const eventId = crypto.randomUUID();
    const event = { event_id: eventId, job_id: job.id, type, revision: job.revision, at: job.updated_at, ...metadata };
    const writes = [[this.file(job.id), serialize(job)]];
    if (['results_committed', 'ready_imported'].includes(type)) writes.push([path.join(this.events, `${eventId}.json`), serialize(event)]);
    await this.store.apply(await this.store.prepare('image-search-job', writes, { job_id: job.id, type }));
    return job;
  }
  async claim(id, { worker, run = 'image-search', ttl = 900 }) {
    validId(worker); validId(run); positiveInteger(ttl, 1, 86400);
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.metadata(job.input);
      if (this.cached(job)) return { job, cached: true };
      if (job.lease && Date.parse(job.lease.expires_at) > Date.now()) throw new Error('Job already leased');
      job.lease = { owner: worker, run, token: crypto.randomUUID(), expires_at: new Date(Date.now() + ttl * 1000).toISOString() };
      return { job: await this.save(job, 'claimed', { worker, run }), cached: false };
    });
  }
  async plan(id) {
    const job = await this.get(id); await this.metadata(job.input);
    const engines = ENGINES.map(engine => {
      const item = job.engines[engine]; let action;
      if (item.status === 'ready' && item.full_frame_verified && item.query_ready && item.matches.length) action = 'reuse_results';
      else if (item.status === 'query_complete_no_links') action = 'await_new_evidence';
      // An existing tab query does not prove it belongs to this input SHA.
      // Keep it outside automatic recovery/collection until identity is verified.
      else if (item.status === 'needs_input_verification') action = 'verify_existing_query_identity';
      else if (['query_expired', 'tab_unavailable'].includes(item.status)) action = 'needs_manual_recovery';
      else if (['submitting', 'submission_uncertain'].includes(item.status)) action = 'recover_existing_query';
      else if (item.status === 'queued') action = 'submit_once';
      else if (item.status === 'needs_scope_verification') action = 'verify_scope';
      else if (item.status.startsWith('blocked_')) action = 'blocked';
      else action = 'collect_existing_query';
      return { engine, action, status: item.status, tab_id: item.tab_id, attempt_id: item.attempt_id, query_url: item.query_url };
    });
    return { job_id: id, revision: job.revision, cached: this.cached(job), negative_query_cached: false, lease: job.lease || null, engines };
  }
  async progress(id, engine, patch, credentials) {
    if (!ENGINES.includes(engine)) throw new Error('Unsupported engine');
    if (!patch || typeof patch !== 'object' || !Object.keys(patch).length) throw new Error('Empty progress');
    const fields = ['status', 'tab_id', 'attempt_id', 'query_url', 'cursor'];
    for (const [key, value] of Object.entries(patch)) {
      if (!fields.includes(key)) throw new Error(`Unsupported progress field: ${key}`);
      if (key === 'cursor') validateCursor(value);
      else if (key === 'status') { if (!ENGINE_STATES.includes(value) || ['ready', 'query_complete_no_links'].includes(value)) throw new Error('Invalid progress status; terminal query requires results'); }
      else if (value !== null && typeof value !== 'string') throw new Error(`Invalid ${key}`);
    }
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.guard(job, credentials);
      const current = job.engines[engine];
      if (current.status !== 'queued' && patch.status === 'queued') throw new Error('Resubmission forbidden; recover existing query');
      if (current.attempt_id && Object.hasOwn(patch, 'attempt_id') && current.attempt_id !== patch.attempt_id) throw new Error('Attempt binding mismatch');
      if (current.tab_id && Object.hasOwn(patch, 'tab_id') && current.tab_id !== patch.tab_id) throw new Error('Tab binding mismatch');
      const updated = { ...current, ...patch };
      if (Object.hasOwn(patch, 'cursor')) updated.cursor = validateCursor(patch.cursor);
      if (updated.status === 'submitting' && (!updated.tab_id || !updated.attempt_id)) throw new Error('submitting requires tab_id and attempt_id before file selection');
      if (patch.status === 'submitting' && current.status !== 'queued') throw new Error('Resubmission forbidden; recover existing query');
      if (current.status === 'ready') throw new Error('Ready results are immutable');
      job.engines[engine] = updated;
      return this.save(job, 'progress', { worker: credentials.worker, engine, status: updated.status });
    });
  }
  async requeueUnselected(id, engine, evidence, credentials) {
    const noSelectedInput = evidence?.file_input_empty === true
      || evidence?.file_input_present === false && evidence?.chooser_never_received === true;
    if (!ENGINES.includes(engine) || !evidence || typeof evidence !== 'object'
      || evidence.prior_file_selected !== false || evidence.prior_selection_performed !== false
      || evidence.entry_page !== true || evidence.popup_present !== true
      || !noSelectedInput || evidence.query_image_loaded !== false) throw new Error('Unselected upload proof required');
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.guard(job, credentials);
      const current = job.engines[engine];
      if (current.status !== 'submission_uncertain' || !current.tab_id || !current.attempt_id
        || current.tab_id !== evidence.tab_id || current.attempt_id !== evidence.attempt_id
        || current.query_url || current.query_ready || current.full_frame_verified || current.matches.length) throw new Error('Unselected upload recovery state mismatch');
      current.status = 'queued';
      return this.save(job, 'unselected_upload_requeued', { worker: credentials.worker, engine,
        tab_id: current.tab_id, attempt_id: current.attempt_id });
    });
  }
  async requeueUnsubmitted(id, engines, evidence, credentials) {
    if (!Array.isArray(engines) || !engines.length || engines.some(engine => !ENGINES.includes(engine))
      || new Set(engines).size !== engines.length || !evidence || typeof evidence !== 'object'
      || evidence.browser_state_fresh !== true || typeof evidence.browser_id !== 'string' || !evidence.browser_id
      || evidence.original_failure_before_tab !== true) throw new Error('Fresh pre-tab recovery evidence required');
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.guard(job, credentials);
      const created = job.created_by;
      if (!created?.run || !created?.worker) throw new Error('Original submission identity missing');
      const submittedPath = await this.store.safe(path.join('runs', created.run, 'workers', created.worker, `${id}-submitted.json`));
      const content = await this.store.bytes(submittedPath);
      if (!content) throw new Error('Original submission record missing');
      const original = JSON.parse(content);
      for (const engine of engines) {
        const current = job.engines[engine];
        const attempt = original.results?.find(record => record.engine === engine);
        if (current?.status !== 'blocked_upload' || current.tab_id || current.attempt_id || current.query_url
          || current.query_ready || current.full_frame_verified || current.matches?.length
          || !attempt || !['upload_failed', 'timeout'].includes(attempt.status)
          || attempt.upload_attempted !== false || attempt.file_selected !== false || attempt.selection_performed !== false
          || attempt.chooser_requested !== false || attempt.chooser_received !== false
          || attempt.query_performed === true || attempt.tab_id) throw new Error(`Unsubmitted recovery state mismatch: ${engine}`);
      }
      for (const engine of engines) job.engines[engine] = { ...job.engines[engine], status: 'queued' };
      return this.save(job, 'pre_tab_upload_requeued', { worker: credentials.worker, engines,
        browser_id: evidence.browser_id, original_failure: 'browser_unavailable_before_tab' });
    });
  }
  validateResults(job, records, importing = false) {
    const results = resultArray(records);
    if (!Array.isArray(results) || !results.length || results.length > 2) throw new Error('Expected one or two result records');
    const seen = new Set();
    return results.map(record => {
      if (!ENGINES.includes(record.engine) || seen.has(record.engine)) throw new Error('Invalid/duplicate result engine');
      seen.add(record.engine);
      if (record.input_sha256 !== job.input.sha256) throw new Error('Result input SHA256 mismatch');
      if (typeof record.query_ready !== 'boolean' || typeof record.full_frame_verified !== 'boolean' || !Array.isArray(record.matches)) throw new Error('Invalid result record');
      if (!record.matches.every(match => match && typeof match === 'object' && typeof match.url === 'string' && /^https?:\/\//.test(match.url))) throw new Error('Invalid match URL');
      const current = job.engines[record.engine];
      if (!importing && current.status === 'needs_input_verification') throw new Error('Existing query input identity must be verified before collecting results');
      if (importing && (!record.query_ready || !record.full_frame_verified || !record.matches.length)) throw new Error('Import requires verified positive ready results');
      if (record.query_url != null && (typeof record.query_url !== 'string' || !/^https?:\/\//.test(record.query_url))) throw new Error('Invalid query URL');
      const output = { status: record.query_ready ? (record.full_frame_verified ? (record.matches.length ? 'ready' : 'query_complete_no_links') : 'needs_scope_verification') : 'awaiting_query',
        tab_id: record.tab_id ?? current.tab_id, attempt_id: record.attempt_id ?? current.attempt_id,
        query_url: record.query_url ?? current.query_url, query_ready: record.query_ready, full_frame_verified: record.full_frame_verified,
        matches: record.matches, input_sha256: record.input_sha256 };
      if (Object.hasOwn(record, 'cursor')) output.cursor = validateCursor(record.cursor);
      else if (Object.hasOwn(current, 'cursor')) output.cursor = current.cursor;
      if (current.status === 'ready' && current.full_frame_verified && current.query_ready && current.matches.length) {
        if (!equal(current, output)) throw new Error('Verified ready results cannot be changed or downgraded');
      } else if (!importing && (!current.attempt_id || !current.tab_id || current.attempt_id !== record.attempt_id || current.tab_id !== record.tab_id)) throw new Error('Result attempt/tab binding mismatch');
      return { engine: record.engine, ...output };
    });
  }
  async commitResults(id, records, credentials) {
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.guard(job, credentials);
      const validated = this.validateResults(job, records);
      const changed = validated.filter(({ engine, ...fields }) => !equal(job.engines[engine], fields));
      if (!changed.length) return job;
      for (const result of changed) { const { engine, ...fields } = result; job.engines[engine] = fields; }
      return this.save(job, 'results_committed', { worker: credentials.worker, engines: changed.map(r => r.engine), input_sha256: job.input.sha256 });
    });
  }
  async release(id, credentials) {
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id); await this.guard(job, credentials);
      for (const item of Object.values(job.engines)) if (item.status === 'submitting') item.status = 'submission_uncertain';
      delete job.lease;
      return this.save(job, 'released', { worker: credentials.worker });
    });
  }
  async importReady(meta, records, { run = 'image-search', worker = 'coordinator' } = {}) {
    validId(run); validId(worker);
    const input = await this.metadata(meta), candidate = this.initial(input);
    // Validate before any write. Import cannot claim unsupported or negative cached data.
    const validated = this.validateResults(candidate, records, true);
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      await this.metadata(input);
      const content = await this.store.bytes(this.file(candidate.id));
      const job = content ? JSON.parse(content) : candidate;
      if (job.lease && Date.parse(job.lease.expires_at) > Date.now()) throw new Error('Cannot import over active lease');
      if (this.cached(job)) return { job, cached: true };
      for (const result of validated) { const { engine, ...fields } = result; job.engines[engine] = fields; }
      return { job: await this.save(job, 'ready_imported', { worker, run, input_sha256: input.sha256 }), cached: this.cached(job) };
    });
  }
  async resetJob(id, { keepReady = true } = {}) {
    return this.store.locked(async () => {
      await this.store.recoverUnlocked();
      const job = await this.get(id);
      if (!job) return null;
      let resetCount = 0;
      for (const engine of ENGINES) {
        const item = job.engines[engine];
        if (keepReady && item.status === 'ready' && item.matches.length > 0) continue;
        job.engines[engine] = {
          status: 'queued',
          tab_id: null,
          attempt_id: null,
          query_url: null,
          query_ready: false,
          full_frame_verified: false,
          matches: []
        };
        resetCount++;
      }
      delete job.lease;
      if (resetCount > 0) {
        job.updated_at = now();
        job.revision++;
        await this.store.atomic(this.file(job.id), serialize(job));
      }
      return job;
    });
  }
}
