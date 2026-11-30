/** Resumable video rounds; sparse extraction runs in the CLI, browser work uses the existing Edge runner. */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { WorkflowStore } from './workflow-store.mjs';
import { ImageSearchBatch } from './image-search-batch.mjs';
import { TRIPLET_RATIOS, tripletTimes, assessTriplet } from './image-search-triplet-policy.mjs';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const stable = value => JSON.stringify(canonical(value));
const hash = value => crypto.createHash('sha256').update(stable(value)).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const identifier = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || value.includes('..')) throw new Error('Invalid triplet identifier');
  return value;
};
const timesFor = (group, roundIndex) => group.timestamps_by_round?.[roundIndex] ?? tripletTimes(group.duration_seconds, roundIndex);

export class ImageSearchTriplets {
  static async open(options) { return new ImageSearchTriplets(options).init(); }
  constructor({ root, config, runner, prepareFrames, openBatch = ImageSearchBatch.open } = {}) {
    this.root = path.resolve(root); this.configInput = config; this.runner = runner;
    this.prepareFrames = prepareFrames; this.openBatch = openBatch;
  }
  async init() {
    this.store = await new WorkflowStore(this.root).init();
    const config = typeof this.configInput === 'string' ? await this.read(this.configInput) : structuredClone(this.configInput);
    if (config?.schema_version !== 1 || !Array.isArray(config.groups) || !config.groups.length || config.groups.length > 100) throw new Error('Invalid triplet config');
    identifier(config.run_id); identifier(config.worker_id);
    const maxRounds = config.max_rounds ?? 2;
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 2) throw new Error('Invalid triplet max_rounds');
    if (config.frame_concurrency !== undefined
      && (!Number.isSafeInteger(config.frame_concurrency) || config.frame_concurrency < 1 || config.frame_concurrency > 3)) {
      throw new Error('Invalid triplet frame concurrency');
    }
    const engines = config.required_engines ?? ['google_lens'];
    assessTriplet([0, 1, 2].map(frame_slot => ({ frame_slot })), engines);
    if (new Set(config.groups.map(group => group.task_id)).size !== config.groups.length
      || new Set(config.groups.map(group => String(group.file_sha1).toUpperCase())).size !== config.groups.length) throw new Error('Duplicate triplet source');
    for (const group of config.groups) {
      identifier(group.task_id); identifier(group.file_id);
      if (!Number.isSafeInteger(group.task_revision) || group.task_revision < 0 || !/^[A-F0-9]{40}$/i.test(group.file_sha1 || '')
        || typeof group.parent_id !== 'string' || typeof group.claim_token !== 'string'
        || (group.duration_evidence_ref !== undefined && typeof group.duration_evidence_ref !== 'string')
        || !Array.isArray(group.history_refs) || !group.history_refs.length || !group.history_refs.every(ref => typeof ref === 'string')) throw new Error('Invalid triplet source identity');
      group.file_sha1 = group.file_sha1.toUpperCase();
      tripletTimes(group.duration_seconds);
      if (group.timestamps_by_round !== undefined) {
        if (!Array.isArray(group.timestamps_by_round) || group.timestamps_by_round.length > maxRounds
          || !group.timestamps_by_round.every(times => Array.isArray(times) && times.length === 3
            && times.every(time => typeof time === 'number' && Number.isFinite(time) && time >= 0 && time < group.duration_seconds))) {
          throw new Error('Invalid custom triplet timestamps');
        }
        const flatTimes = group.timestamps_by_round.flat();
        if (new Set(flatTimes).size !== flatTimes.length) throw new Error('Duplicate custom triplet timestamps');
      }
      if (maxRounds > TRIPLET_RATIOS.length && (group.timestamps_by_round?.length ?? 0) < maxRounds) {
        throw new Error('Custom triplet timestamps required beyond built-in rounds');
      }
    }
    this.config = { ...config, required_engines: engines, max_rounds: maxRounds };
    this.configHash = hash(this.config);
    this.directory = `runs/${config.run_id}/workers/${config.worker_id}`;
    this.checkpointPath = await this.store.safe(`${this.directory}/triplet-checkpoint.json`);
    await fs.mkdir(path.dirname(this.checkpointPath), { recursive: true });
    await this.locked(async () => {
      const bytes = await this.store.bytes(this.checkpointPath);
      if (bytes) this.state = JSON.parse(bytes);
      else {
        this.state = { schema_version: 1, config_sha256: this.configHash, phase: 'prepare_frames',
          round_index: 0, groups: Object.fromEntries(config.groups.map(group => [group.task_id, { outcome: 'pending', round_refs: [] }])),
          rounds: [{ round_index: 0, task_ids: config.groups.map(group => group.task_id), phase: 'prepare_frames' }] };
        await this.save();
      }
      this.check();
    });
    return this;
  }
  async read(ref) { return this.store.read(await this.store.safe(ref)); }
  check() { if (this.state.schema_version !== 1 || this.state.config_sha256 !== this.configHash) throw new Error('Triplet config/checkpoint mismatch'); }
  async save() { this.state.updated_at_utc = new Date().toISOString(); await this.store.atomic(this.checkpointPath, json(this.state)); }
  async immutable(ref, value) {
    const filename = await this.store.safe(ref), bytes = await this.store.bytes(filename);
    if (bytes && stable(JSON.parse(bytes)) !== stable(value)) throw new Error(`Immutable triplet artifact conflict: ${ref}`);
    if (!bytes) { await fs.mkdir(path.dirname(filename), { recursive: true }); await this.store.atomic(filename, json(value)); }
  }
  async locked(action) {
    const lockPath = `${this.checkpointPath}.lock`, token = crypto.randomUUID();
    let lock;
    try { lock = await fs.open(lockPath, 'wx'); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('Triplet coordinator busy; inspect owner before recovery'); throw error; }
    try {
      await lock.writeFile(json({ token, run: this.config.run_id, worker: this.config.worker_id,
        pid: typeof process === 'undefined' ? null : process.pid }));
      await lock.close();
      const bytes = await this.store.bytes(this.checkpointPath);
      if (bytes) { this.state = JSON.parse(bytes); this.check(); }
      return await action();
    } finally {
      await lock.close();
      if ((await this.read(lockPath)).token !== token) throw new Error('Triplet lock changed; preserved');
      await fs.unlink(lockPath);
    }
  }
  round() { return this.state.rounds[this.state.round_index]; }
  group(id) { return this.config.groups.find(group => group.task_id === id); }
  roundRef(suffix) { return `${this.directory}/triplet-round-${this.state.round_index}-${suffix}.json`; }
  finishPhase() {
    return Object.values(this.state.groups).some(group => ['preparation_blocked', 'blocked', 'partial_results'].includes(group.outcome)) ? 'blocked' : 'done';
  }
  status() {
    return { phase: this.state.phase, done: this.state.phase === 'done', round_index: this.state.round_index,
      processing_complete: ['done', 'blocked'].includes(this.state.phase),
      groups: structuredClone(this.state.groups), checkpoint_ref: `${this.directory}/triplet-checkpoint.json`,
      next_action: this.state.phase === 'prepare_frames' ? 'prepare' : this.state.phase === 'review_frames' ? 'view_image_each_frame_then_continue'
        : this.state.phase === 'searching' ? 'continue' : this.state.phase === 'blocked' ? 'repair_recorded_blocker_then_new_run_reusing_sha_jobs'
          : Object.values(this.state.groups).some(group => ['empty_after_rounds', 'no_lead_after_rounds', 'results_captured'].includes(group.outcome))
            ? 'continue_public_candidate_search' : null };
  }
  async prepare(options = {}) {
    return this.locked(async () => {
      if (this.state.phase !== 'prepare_frames') return this.status();
      const round = this.round();
      // Do not reset or claim a waiting task here. The shared coordinator must explicitly stage it first.
      for (const id of round.task_ids) {
        const group = this.group(id), task = await this.store.task(id);
        const taskDuration = Number(task.metadata?.duration_seconds ?? task.source_metadata?.duration_seconds);
        if (task.revision !== group.task_revision || task.sha1?.toUpperCase() !== group.file_sha1
          || taskDuration !== group.duration_seconds) throw new Error('Triplet task/source changed');
      }
      const preparationRef = this.roundRef('frames');
      const existing = await this.store.bytes(await this.store.safe(preparationRef));
      const prepareFrames = existing ? null : this.prepareFrames || (await import('../prepare-image-frames.mjs')).prepareImageFrames;
      const report = existing ? JSON.parse(existing) : await prepareFrames({ schema_version: 1,
        run_id: this.config.run_id, worker_id: this.config.worker_id, concurrency: 2,
        frame_concurrency: this.config.frame_concurrency ?? 3,
        items: round.task_ids.map(id => {
          const group = this.group(id);
          return { task_id: id, expected_revision: group.task_revision, claim_token: group.claim_token,
            file_id: group.file_id, expected_parent_id: group.parent_id,
            timestamps_seconds: timesFor(group, round.round_index),
            reuse_frames: round.round_index === 0 ? group.reuse_frames : group.reuse_frames_by_round?.[round.round_index],
            duration_evidence_ref: group.duration_evidence_ref };
        }) }, { ...options, root: this.root, dryRun: false });
      await this.immutable(preparationRef, report);
      round.preparation_ref = preparationRef;
      round.items = [];
      for (const id of round.task_ids) {
        const group = this.group(id), row = report.items.find(item => item.task_id === id);
        const times = timesFor(group, round.round_index);
        if (!['prepared', 'reused'].includes(row?.status) || row.frames?.length !== 3
          || row.frames.some((frame, index) => (frame.time_seconds ?? frame.seconds) !== times[index])) {
          this.state.groups[id].outcome = 'preparation_blocked';
          this.state.groups[id].blocker = row?.error_code || 'Incomplete triplet extraction';
          continue;
        }
        row.frames.forEach((frame, frame_slot) => round.items.push({ id: `${id}-r${round.round_index}-s${frame_slot}`,
          task_id: id, task_revision: group.task_revision, claim_token: group.claim_token, file_id: group.file_id,
          file_sha1: group.file_sha1, round_index: round.round_index, frame_slot,
          frame: { ...frame, time_seconds: times[frame_slot] }, history_refs: group.history_refs,
          review_ref: `${this.directory}/reviews/${id}-r${round.round_index}-s${frame_slot}.json`,
          ...(round.round_index ? { prior_round_ref: this.state.groups[id].round_refs.at(-1) } : {}),
          ...(round.round_index && this.state.groups[id].decision_ref
            ? { prior_decision_ref: this.state.groups[id].decision_ref } : {}) }));
      }
      round.phase = this.state.phase = round.items.length ? 'review_frames' : this.finishPhase();
      await this.save();
      return { ...this.status(), reviews_required: round.items.map(item => ({ task_id: item.task_id,
        task_revision: item.task_revision, frame_slot: item.frame_slot, frame: item.frame, review_ref: item.review_ref })) };
    });
  }
  async requestSecondRound(decisionRef) {
    if (typeof decisionRef !== 'string' || !decisionRef) throw new Error('Round decision reference required');
    return this.locked(async () => {
      await this.store.safe(decisionRef);
      const decisionDoc = await this.read(decisionRef);
      if (decisionDoc.schema_version !== 1 || decisionDoc.kind !== 'video_triplet_round_decisions'
        || decisionDoc.run_id !== this.config.run_id || decisionDoc.worker_id !== this.config.worker_id
        || !Array.isArray(decisionDoc.decisions) || !decisionDoc.decisions.length) throw new Error('Invalid triplet round decision document');
      const accepted = [];
      for (const decision of decisionDoc.decisions) {
        const group = this.group(decision.task_id), state = this.state.groups[decision.task_id];
        if (!group || !state || decision.file_sha1?.toUpperCase() !== group.file_sha1 || decision.round_index !== 0
          || decision.decision !== 'no_unique_official_scene' || decision.unique_official_match_found !== false
          || typeof decision.review_ref !== 'string' || typeof decision.rationale !== 'string' || !decision.rationale.trim()
          || typeof decision.reviewed_at_utc !== 'string' || !Number.isFinite(Date.parse(decision.reviewed_at_utc))
          || !Array.isArray(decision.evidence_refs) || !decision.evidence_refs.every(ref => typeof ref === 'string')
          || !decision.evidence_refs.includes(decision.review_ref)) throw new Error('Invalid no-unique-scene decision');
        const priorRef = state.round_refs[0], prior = priorRef ? await this.read(priorRef) : null;
        if (!prior || decision.prior_round_ref !== priorRef || !decision.evidence_refs.includes(priorRef)
          || prior.kind !== 'video_triplet_round' || prior.task_id !== decision.task_id
          || prior.file_sha1 !== group.file_sha1 || prior.round_index !== 0 || prior.outcome !== 'results_captured'
          || !Array.isArray(prior.frames) || prior.frames.length !== 3
          || new Set(prior.frames.map(frame => frame.frame_slot)).size !== 3
          || ![0, 1, 2].every(slot => prior.frames.some(frame => frame.frame_slot === slot))) throw new Error('Second round requires a complete results-captured first round');
        const task = await this.store.task(decision.task_id);
        if (task.revision !== group.task_revision || task.sha1?.toUpperCase() !== group.file_sha1) throw new Error('Triplet task/source changed before second round');
        if (state.outcome === 'retry_pending' && state.decision_ref === decisionRef) continue;
        if (state.outcome !== 'results_captured') throw new Error('Task is not awaiting a no-unique-scene decision');
        accepted.push(decision.task_id);
      }
      if (!accepted.length) return this.status();
      await this.immutable(decisionRef, decisionDoc);
      const round = this.state.rounds[1] || (this.state.rounds[1] = { round_index: 1, task_ids: [], phase: 'prepare_frames' });
      for (const id of accepted) {
        round.task_ids = [...new Set([...round.task_ids, id])];
        this.state.groups[id].outcome = 'retry_pending';
        this.state.groups[id].decision_ref = decisionRef;
      }
      round.phase = 'prepare_frames';
      this.state.round_index = 1;
      this.state.phase = 'prepare_frames';
      this.state.second_round_decision_ref = decisionRef;
      await this.save();
      return this.status();
    });
  }
  async runAutomatic(options = {}) {
    return this.locked(async () => {
      if (!['review_frames', 'searching'].includes(this.state.phase)) return this.status();
      if (!this.runner) throw new Error('Initialized browser runner required');
      const round = this.round(), missing = [];
      for (const item of round.items) if (!await this.store.bytes(await this.store.safe(item.review_ref))) missing.push(item.review_ref);
      if (missing.length) return { ...this.status(), reviews_required: missing };
      const manifest = { schema_version: 1, batch_id: `${this.config.run_id}-r${round.round_index}`, mode: 'video_triplets',
        required_engines: this.config.required_engines, items: round.items };
      round.manifest_ref = this.roundRef('batch');
      await this.immutable(round.manifest_ref, manifest);
      const batch = await this.openBatch({ ...this.config.batch_options, root: this.root, runner: this.runner,
        run: this.config.run_id, worker: this.config.worker_id, manifest: round.manifest_ref,
        checkpointPath: `${this.directory}/triplet-round-${round.round_index}-checkpoint.json` });
      try {
        for (const item of batch.manifest.items) await batch.verifyReview(item);
        this.state.phase = round.phase = 'searching'; await this.save();
        const progress = await batch.runAutomatic(options);
        if (!progress.done) return { ...this.status(), batch: progress };
        const retry = [];
        for (const id of round.task_ids) {
          const items = round.items.filter(item => item.task_id === id);
          if (!items.length) continue;
          const frames = [];
          for (const item of items) {
            const found = await this.runner.jobs.findBySha(item.frame.sha256);
            frames.push({ ...item.frame, frame_slot: item.frame_slot, job: found ? await this.runner.jobs.get(found.id) : null });
          }
          const result = assessTriplet(frames, this.config.required_engines);
          const proof = { schema_version: 1, kind: 'video_triplet_round', task_id: id, file_sha1: this.group(id).file_sha1,
            round_index: round.round_index, required_engines: this.config.required_engines, outcome: result.outcome,
            has_results: result.has_results, has_candidate_lead: result.has_candidate_lead,
            retry_reason: result.outcome === 'all_empty' ? 'all_queries_empty'
              : result.outcome === 'no_lead_results' ? 'no_identifiable_candidate_lead' : null,
            interpretation: 'deferred', batch_manifest_ref: round.manifest_ref,
            frames: frames.map(({ job, ...frame }) => ({ ...frame, job_id: job?.id || null })), observations: result.observations };
          const proofRef = `${this.directory}/${id}-triplet-round-${round.round_index}.json`;
          await this.immutable(proofRef, proof);
          const group = this.state.groups[id];
          if (!group.round_refs.includes(proofRef)) group.round_refs.push(proofRef);
          group.outcome = ['all_empty', 'no_lead_results'].includes(result.outcome)
            ? round.round_index + 1 < this.config.max_rounds ? 'retry_pending'
              : result.outcome === 'all_empty' ? 'empty_after_rounds' : 'no_lead_after_rounds'
            : result.outcome;
          if (group.outcome === 'retry_pending') retry.push(id);
        }
        round.phase = 'complete';
        if (retry.length) {
          const nextRoundIndex = round.round_index + 1;
          this.state.round_index = nextRoundIndex; this.state.phase = 'prepare_frames';
          this.state.rounds[nextRoundIndex] = { round_index: nextRoundIndex, task_ids: retry, phase: 'prepare_frames' };
        } else this.state.phase = this.finishPhase();
        await this.save();
        return { ...this.status(), batch: progress };
      } finally { await batch.dispose(); }
    });
  }
}
