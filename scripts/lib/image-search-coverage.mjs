import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const COVERAGE_ENGINES = ['google_lens', 'yandex'];
const terminal = new Set(['complete', 'done', 'archived', 'cancelled']);
const usableStates = new Set(['ready', 'query_complete_no_links']);
const pendingStates = new Set(['awaiting_query', 'collecting']);
const evidenceTypes = new Set(['new_frame', 'new_candidate', 'new_official_page', 'external_state_change']);
const validSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const sha256 = value => validSha256(value) ? value.toLowerCase() : null;
const sha1 = value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value) ? value.toUpperCase() : null;
const unique = values => [...new Set(values.filter(value => value != null))];
const uniqueRecords = values => [...new Map(values.map(value => [JSON.stringify(value), value])).values()];
const taskId = task => task.task_id || task.id;
const sorted = values => unique(values).sort();
const countBy = (rows, field) => rows.reduce((out, row) => { const key = typeof field === 'function' ? field(row) : row[field]; out[key] = (out[key] || 0) + 1; return out; }, {});

function localPath(value, root = '') {
  if (typeof value !== 'string' || !value.trim()) return null;
  let result = value.replaceAll('\\', '/').replace(/^\.\//, '');
  const prefix = root.replaceAll('\\', '/').replace(/\/$/, '');
  if (prefix && result.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) result = result.slice(prefix.length + 1);
  return result.replace(/\/+/g, '/').toLowerCase();
}

/** Exact tokens only: TW0007 is valid, TW00070 / NOTTW0007 / TW0007backup are not. */
export function taskIdsFromFramePath(value) {
  if (typeof value !== 'string') return [];
  return sorted([...value.matchAll(/(?:^|[^a-z0-9])TW-?(\d{4})(?=$|[^a-z0-9])/gi)].map(match => `TW-${match[1]}`));
}

function jobRefId(ref) {
  if (typeof ref !== 'string') return null;
  return ref.replaceAll('\\', '/').match(/(?:^|\/)state\/image-search\/jobs\/(image-[a-z0-9_.-]+)\.json$/i)?.[1] || null;
}

function phaseAllows(project, task) {
  const group = String(task.source_group || '').toUpperCase();
  if (project.phase === 'twitter') return project.twitter_paused !== true && (group === 'TW' || /TWITTER/.test(group));
  if (project.phase === 'organization') return ['ROOT', 'PACK', 'MP'].includes(group);
  return false;
}

function workState(task) {
  const action = String(task.next_action || '');
  if (action.startsWith('await_')) return 'waiting_evidence';
  if (task.status === 'blocked' || action.startsWith('blocked_') || task.blocker) return 'blocked';
  if (action.startsWith('manual_')) return 'manual_review';
  return action ? 'actionable' : 'needs_review';
}

function leaseState(lease, nowMs) {
  if (!lease) return 'none';
  const expires = Date.parse(lease.expires_at);
  return Number.isFinite(expires) ? (expires > nowMs ? 'active' : 'expired') : 'unverified';
}

function engineObservation(job, engine, frameSha) {
  const state = job.engines?.[engine] || {};
  const identityConflict = state.input_sha256 != null && sha256(state.input_sha256) !== frameSha;
  // A ready label without a result, or an explicit unready flag, is not usable evidence.
  const usable = !identityConflict && usableStates.has(state.status) && state.full_frame_verified === true &&
    state.query_ready === true && (state.status === 'query_complete_no_links' || (Array.isArray(state.matches) && state.matches.length > 0));
  let required_action;
  if (identityConflict || state.status === 'needs_input_verification') required_action = 'verify_input_identity';
  else if (usable) required_action = state.status === 'query_complete_no_links' ? 'reuse_explicit_empty_result' : 'reuse_results';
  else if (['submitting', 'submission_uncertain'].includes(state.status)) required_action = 'recover_existing_submission';
  else if (pendingStates.has(state.status) && state.tab_id && state.attempt_id) required_action = 'collect_existing_query';
  else if (state.status === 'queued') required_action = 'inspect_then_submit_once';
  else if (state.status === 'needs_scope_verification' || (usableStates.has(state.status) && state.full_frame_verified !== true)) required_action = 'verify_scope';
  else if (String(state.status || '').startsWith('blocked_')) required_action = 'diagnose_blocker';
  else if (['query_expired', 'tab_unavailable'].includes(state.status)) required_action = 'manual_recovery';
  else required_action = 'reconcile_query_state';
  return { job_id: job.id, job_revision: job.revision ?? null, status: state.status || 'unknown', usable,
    explicit_no_results: usable && state.status === 'query_complete_no_links', full_frame_verified: state.full_frame_verified === true,
    query_ready: state.query_ready ?? null, legacy_readiness_unverified: usableStates.has(state.status) && state.query_ready == null, input_identity_conflict: identityConflict,
    match_count: Array.isArray(state.matches) ? state.matches.length : 0,
    tab_id: state.tab_id || null, attempt_id: state.attempt_id || null, required_action };
}

/** Extract only embedded, explicitly SHA-bound local frame records. No historical traversal. */
function embeddedFrames(task) {
  const output = [];
  const roots = [task.frames, task.image_search?.frames, task.metadata?.frames, task.source_metadata?.frames].filter(Boolean);
  const visit = value => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    if (validSha256(value.sha256 || value.input_sha256)) output.push({ ...value, task_id: taskId(task), evidence_ref: task._coverage_ref || `state/tasks/${taskId(task)}.json` });
    else for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child);
  };
  roots.forEach(visit);
  return output;
}

function flattenManifest(input) {
  if (Array.isArray(input)) return input.flatMap(flattenManifest);
  if (!input || typeof input !== 'object') return [];
  if (input.task_id && Array.isArray(input.frames)) return input.frames.map(frame => ({ ...frame, task_id: frame.task_id || input.task_id, source_sha1: frame.source_sha1 || input.source_sha1 || input.sha1, evidence_ref: frame.evidence_ref || input.evidence_ref }));
  if (validSha256(input.sha256 || input.input_sha256)) return [input];
  return ['tasks', 'items', 'results', 'frames'].flatMap(key => input[key] ? flattenManifest(input[key]) : []);
}

function flattenConstraints(input) {
  if (Array.isArray(input)) return input.flatMap(flattenConstraints);
  if (!input || typeof input !== 'object') return [];
  if (input.kind) return [input];
  return input.constraints ? flattenConstraints(input.constraints) : [];
}

function validIndexedDocument(input, kind) {
  if (Array.isArray(input)) return input.every(item => validIndexedDocument(item, kind));
  if (!input || typeof input !== 'object') return false;
  if (kind === 'constraints') {
    if (input.kind) return ['blocked_policy', 'blocked_age_verification'].includes(input.kind) &&
      (input.kind === 'blocked_age_verification' || [...COVERAGE_ENGINES, 'all'].includes(input.engine)) &&
      typeof input.evidence_ref === 'string' && input.evidence_ref.trim().length > 0 &&
      (typeof input.task_id === 'string' || sha1(input.file_sha1 || input.source_sha1));
    return Array.isArray(input.constraints) && validIndexedDocument(input.constraints, kind);
  }
  if (input.sha256 != null || input.input_sha256 != null) return validSha256(input.sha256 || input.input_sha256);
  const containers = ['tasks', 'items', 'results', 'frames'].filter(key => key in input);
  return containers.length > 0 && containers.every(key => Array.isArray(input[key]) && validIndexedDocument(input[key], kind));
}

/** Pure analysis; never changes research state or treats absent jobs as proof of no prior search. */
export function analyzeImageSearchCoverage({ tasks = [], jobs = [], project = {}, knownFrames = [], knownConstraints = [], diagnostics = [], newEvidence = [], now = new Date().toISOString(), root = '' } = {}) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error('Invalid coverage time');
  const warnings = [...diagnostics];
  const incompleteTypes = new Set(['missing_directory', 'unreadable_json', 'duplicate_or_missing_task_id', 'duplicate_or_missing_job_id',
    'coverage_index_invalid', 'coverage_index_reference_invalid', 'coverage_index_reference_unreadable', 'coverage_index_reference_hash_mismatch']);
  const taskMap = new Map();
  for (const task of tasks) {
    const id = taskId(task);
    if (!id || taskMap.has(id)) { warnings.push({ type: 'duplicate_or_missing_task_id', task_id: id || null }); continue; }
    taskMap.set(id, task);
  }
  const jobMap = new Map();
  for (const job of jobs) {
    if (!job.id || jobMap.has(job.id)) { warnings.push({ type: 'duplicate_or_missing_job_id', job_id: job.id || null }); continue; }
    jobMap.set(job.id, job);
  }
  const frames = new Map(), associations = [], missing = new Map(), taskConflicts = new Map();
  const addConflict = (id, conflict) => {
    if (!taskConflicts.has(id)) taskConflicts.set(id, []);
    taskConflicts.get(id).push(conflict);
  };
  const getFrame = hash => {
    if (!frames.has(hash)) frames.set(hash, { sha256: hash, paths: [], seconds: [], job_ids: [], known_records: [], associations: [], conflicts: [] });
    return frames.get(hash);
  };
  const attach = (id, frame, kind, ref, inferred) => {
    if (!taskMap.has(id)) { warnings.push({ type: 'unknown_task_reference', task_id: id, frame_sha256: frame.sha256, evidence_ref: ref }); return; }
    if (frame.associations.some(a => a.task_id === id && a.kind === kind && a.evidence_ref === ref)) return;
    const item = { task_id: id, frame_sha256: frame.sha256, kind, inferred, evidence_ref: ref || null };
    frame.associations.push(item); associations.push(item);
  };
  const known = flattenManifest(knownFrames).concat([...taskMap.values()].flatMap(embeddedFrames));
  for (const record of known) {
    const hash = sha256(record.sha256 || record.input_sha256);
    if (!hash) continue;
    const frame = getFrame(hash), id = record.task_id;
    if (record.path) frame.paths.push(record.path);
    const seconds = Number(record.seconds ?? record.timestamp_seconds ?? record.time_seconds);
    if (Number.isFinite(seconds) && seconds >= 0 && (record.seconds != null || record.timestamp_seconds != null || record.time_seconds != null)) frame.seconds.push(seconds);
    frame.known_records.push({ task_id: id || null, path: record.path || null, seconds: Number.isFinite(seconds) ? seconds : null,
      evidence_ref: record.evidence_ref || null, selected_for_search: record.selected_for_search === true || record.representative === true,
      submission_history: record.submission_history || null });
    const declaredSource = sha1(record.source_sha1 || record.file_sha1);
    if (id && declaredSource && taskMap.has(id) && sha1(taskMap.get(id).sha1) !== declaredSource) {
      const conflict = { type: 'frame_source_sha1_mismatch', frame_sha256: hash, evidence_ref: record.evidence_ref || null };
      frame.conflicts.push(conflict); addConflict(id, conflict); continue;
    }
    if (id) attach(id, frame, 'known_frame_sha256', record.evidence_ref, false);
  }
  const pathFrames = new Map();
  for (const frame of frames.values()) for (const name of frame.paths) {
    const key = localPath(name, root);
    if (!pathFrames.has(key)) pathFrames.set(key, new Set());
    pathFrames.get(key).add(frame.sha256);
  }
  for (const [name, hashes] of pathFrames) if (hashes.size > 1) for (const hash of hashes) frames.get(hash).conflicts.push({ type: 'same_path_multiple_frame_hashes', path: name, sha256s: sorted([...hashes]) });

  for (const task of taskMap.values()) for (const ref of task.evidence_refs || []) {
    const id = jobRefId(ref);
    if (!id) continue;
    const job = jobMap.get(id), hash = sha256(job?.input?.sha256);
    if (!job || !hash) {
      if (!missing.has(taskId(task))) missing.set(taskId(task), []);
      missing.get(taskId(task)).push({ ref, reason: !job ? 'missing_referenced_job' : 'job_input_hash_missing_or_invalid' });
      continue;
    }
    attach(taskId(task), getFrame(hash), 'direct_job_reference', ref, false);
  }
  for (const job of jobMap.values()) {
    const hash = sha256(job.input?.sha256);
    if (!hash) { warnings.push({ type: 'invalid_job_input_sha256', job_id: job.id }); continue; }
    const frame = getFrame(hash);
    frame.job_ids.push(job.id);
    if (job.input.path) frame.paths.push(job.input.path);
    const ref = job._coverage_ref || `state/image-search/jobs/${job.id}.json`;
    const pathHashes = pathFrames.get(localPath(job.input.path, root));
    if (pathHashes && !pathHashes.has(hash)) frame.conflicts.push({ type: 'job_path_hash_mismatch', job_id: job.id, known_sha256s: sorted([...pathHashes]) });
    const ids = taskIdsFromFramePath(job.input.path).filter(id => taskMap.has(id));
    const explicit = frame.associations.filter(a => !a.inferred).map(a => a.task_id);
    const directHashes = unique(explicit.map(id => sha1(taskMap.get(id)?.sha1)).filter(Boolean));
    for (const id of ids) {
      const sourceHash = sha1(taskMap.get(id).sha1);
      if (explicit.length && !explicit.includes(id) && (!sourceHash || !directHashes.includes(sourceHash))) {
        const conflict = { type: 'path_task_conflicts_with_explicit_reference', job_id: job.id, path_task_id: id, explicit_task_ids: sorted(explicit) };
        frame.conflicts.push(conflict);
        for (const affected of [...explicit, id]) addConflict(affected, conflict);
        continue;
      }
      attach(id, frame, 'exact_task_token_in_frame_path', ref, true);
    }
  }
  // SHA-1 aliases share content coverage; each task keeps its own research and revision.
  const groups = new Map();
  for (const task of taskMap.values()) {
    const key = sha1(task.sha1) || `task:${taskId(task)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(taskId(task));
  }
  for (const ids of groups.values()) {
    const hashes = unique(associations.filter(a => ids.includes(a.task_id)).map(a => a.frame_sha256));
    for (const hash of hashes) for (const id of ids) if (!frames.get(hash).associations.some(a => a.task_id === id)) attach(id, frames.get(hash), 'same_file_sha1_alias', `sha1:${sha1(taskMap.get(id).sha1)}`, true);
  }
  // Refusal attaches to the source file/engine, not merely to one chosen frame.
  // A different SHA-256 or a new research purpose never bypasses that restriction.
  const constraintRows = [];
  const addConstraint = (constraint, fallbackTaskId) => {
    if (!['blocked_policy', 'blocked_age_verification'].includes(constraint.kind)) return;
    const id = constraint.task_id || fallbackTaskId;
    const source = sha1(constraint.file_sha1 || constraint.source_sha1);
    const task = taskMap.get(id);
    if (task && source && sha1(task.sha1) !== source) {
      addConflict(id, { type: 'constraint_source_sha1_mismatch', evidence_ref: constraint.evidence_ref || null }); return;
    }
    const key = source || (task && (sha1(task.sha1) || `task:${id}`));
    if (!key || !groups.has(key)) { warnings.push({ type: 'unbound_constraint_record', evidence_ref: constraint.evidence_ref || null, task_id: id || null }); return; }
    const engine = constraint.kind === 'blocked_age_verification' ? 'all' : constraint.engine;
    if (!COVERAGE_ENGINES.includes(engine) && engine !== 'all') { warnings.push({ type: 'constraint_engine_missing', task_id: id || null, evidence_ref: constraint.evidence_ref || null }); return; }
    constraintRows.push({ ...constraint, task_id: id || null, file_sha1: key.startsWith('task:') ? null : key,
      bound_file_key: key, task_ids: [...groups.get(key)].sort(), engine, evidence_ref: constraint.evidence_ref || null });
  };
  const inputConstraints = flattenConstraints(knownConstraints);
  for (const constraint of inputConstraints) addConstraint(constraint);
  for (const record of known) for (const constraint of record.constraints || []) addConstraint(constraint, record.task_id);
  for (const frame of frames.values()) for (const jobId of frame.job_ids) for (const engine of COVERAGE_ENGINES) if (jobMap.get(jobId).engines?.[engine]?.status === 'blocked_policy') {
    for (const association of frame.associations) addConstraint({ kind: 'blocked_policy', engine, task_id: association.task_id,
      evidence_ref: `state/image-search/jobs/${jobId}.json`, frame_sha256: frame.sha256, reason: 'Existing query explicitly blocked by engine policy; do not change input to evade it.' });
  }
  const normalizedConstraints = uniqueRecords(constraintRows);
  const frameRows = [...frames.values()].map(frame => {
    const engines = Object.fromEntries(COVERAGE_ENGINES.map(engine => {
      const observations = frame.job_ids.map(id => engineObservation(jobMap.get(id), engine, frame.sha256));
      const usable = observations.filter(item => item.usable);
      return [engine, { usable: frame.conflicts.length === 0 && usable.length > 0, usable_job_ids: usable.map(item => item.job_id), observations }];
    }));
    return { ...frame, paths: sorted(frame.paths), seconds: unique(frame.seconds).sort((a, b) => a - b), job_ids: sorted(frame.job_ids),
      task_ids: sorted(frame.associations.map(a => a.task_id)), engines, dual_engine_usable: COVERAGE_ENGINES.every(engine => engines[engine].usable),
      submission_history_unknown: frame.known_records.some(record => record.submission_history === 'unknown_historical_frame') };
  }).sort((a, b) => a.sha256.localeCompare(b.sha256));
  const frameMap = new Map(frameRows.map(frame => [frame.sha256, frame]));
  const priority = [], deferred = [], reconciliation = [];
  const taskRows = [...taskMap.values()].sort((a, b) => String(taskId(a)).localeCompare(String(taskId(b)))).map(task => {
    const id = taskId(task), linked = frameRows.filter(frame => frame.task_ids.includes(id));
    const conflicts = uniqueRecords([...(taskConflicts.get(id) || []), ...linked.flatMap(frame => frame.conflicts)]);
    const jobIds = sorted(linked.flatMap(frame => frame.job_ids));
    const knownHistory = (task.evidence_refs || []).filter(ref => !jobRefId(ref));
    const source = sha1(task.sha1), groupIds = groups.get(source || `task:${id}`);
    const engineConstraints = Object.fromEntries(COVERAGE_ENGINES.map(engine => [engine, normalizedConstraints.filter(constraint => constraint.bound_file_key === (source || `task:${id}`) && [engine, 'all'].includes(constraint.engine))]));
    const taskLease = leaseState(task.claim || task.lease, nowMs);
    const isTerminal = terminal.has(task.status), phaseAllowed = phaseAllows(project, task), work = workState(task);
    const usable = linked.filter(frame => frame.dual_engine_usable), one = linked.filter(frame => COVERAGE_ENGINES.some(engine => frame.engines[engine].usable));
    const observations = linked.flatMap(frame => COVERAGE_ENGINES.flatMap(engine => frame.engines[engine].observations));
    let state = 'coverage_unknown';
    if (conflicts.length) state = 'association_conflict';
    else if (usable.length) state = 'dual_engine_usable';
    else if (one.length) state = 'single_engine_usable';
    else if (observations.some(o => o.required_action === 'recover_existing_submission')) state = 'submission_uncertain';
    else if (observations.some(o => o.required_action === 'collect_existing_query')) state = 'pending_collection';
    else if (observations.some(o => o.required_action === 'verify_scope')) state = 'scope_unverified';
    else if (observations.some(o => o.required_action === 'diagnose_blocker' || o.required_action === 'manual_recovery')) state = 'blocked';
    else if (linked.some(frame => !frame.submission_history_unknown) && (!observations.length || observations.every(o => o.required_action === 'inspect_then_submit_once'))) state = 'pending_submission';
    const signals = newEvidence.filter(item => item.task_id === id && evidenceTypes.has(item.type) && typeof item.evidence_ref === 'string' && item.evidence_ref.trim() && typeof item.purpose === 'string' && item.purpose.trim() &&
      Number.isFinite(Date.parse(item.observed_at)) && Number.isFinite(Date.parse(task.updated_at)) && Date.parse(item.observed_at) > Date.parse(task.updated_at) &&
      (item.type !== 'new_frame' || (sha256(item.sha256) && !linked.some(frame => frame.sha256 === sha256(item.sha256) && frame.job_ids.length))));
    const activeJobIds = jobIds.filter(jobId => ['active', 'unverified'].includes(leaseState(jobMap.get(jobId).lease, nowMs)));
    const reasons = [];
    if (isTerminal) reasons.push('research_terminal');
    if (warnings.some(item => incompleteTypes.has(item.type))) reasons.push('inventory_incomplete');
    if (!phaseAllowed) reasons.push('phase_paused');
    if (['active', 'unverified'].includes(taskLease)) reasons.push(taskLease === 'active' ? 'active_task_lease' : 'task_lease_unverified');
    if (work === 'waiting_evidence' && !signals.length) reasons.push('waiting_for_explicit_new_evidence');
    if (work === 'blocked' && !signals.some(item => item.type === 'external_state_change')) reasons.push('research_blocker_not_resolved');
    if (missing.has(id)) reasons.push('missing_job_reference_requires_reconciliation');
    if (conflicts.length) reasons.push('association_conflict');
    if (groupIds.some(alias => terminal.has(taskMap.get(alias).status)) && !isTerminal) reasons.push('same_file_completed_task_requires_reuse_review');
    const eligible = reasons.length === 0;
    const base = { task_id: id, task_revision: task.revision ?? null, canonical_task_id: [...groupIds].sort()[0], file_sha1: source,
      job_ids: jobIds, new_evidence_ref: signals[0]?.evidence_ref || null };
    if (!isTerminal && (state === 'coverage_unknown' || conflicts.length || missing.has(id))) reconciliation.push({ ...base, coverage: state,
      required_action: conflicts.length ? 'resolve_association_conflict' : 'reconcile_historical_coverage',
      missing_evidence: missing.get(id) || [], historical_evidence_refs_not_indexed: knownHistory.length, phase_allowed: phaseAllowed, work_state: work, auto_dispatch: false });
    const steps = [];
    const unsubmitted = linked.filter(frame => !frame.submission_history_unknown && (!frame.job_ids.length || COVERAGE_ENGINES.every(engine => frame.engines[engine].observations.every(observation => observation.status === 'queued'))));
    const selected = unsubmitted.filter(frame => frame.known_records.some(record => record.task_id === id && record.selected_for_search) || signals.some(signal => signal.type === 'new_frame' && sha256(signal.sha256) === frame.sha256));
    const ambiguousSelection = unsubmitted.length > 1 && selected.length !== 1;
    const submittedFrameExists = linked.length > unsubmitted.length;
    if (!usable.length && !conflicts.length && ambiguousSelection) {
      const item = { ...base, frame_sha256: null, candidate_frame_sha256s: unsubmitted.map(frame => frame.sha256), missing_engines: COVERAGE_ENGINES,
        required_action: 'select_representative_frame', auto_dispatch: false, priority: 30, gating_reasons: [...reasons, 'representative_frame_not_selected'] };
      steps.push(item); deferred.push(item);
    }
    // One usable frame is enough for first-pass technical coverage. Extra frames need a specific new purpose.
    if (!usable.length && !conflicts.length) for (const frame of linked) {
      if (unsubmitted.includes(frame) && (ambiguousSelection || (selected.length === 1 && selected[0] !== frame))) continue;
      const missingEngines = COVERAGE_ENGINES.filter(engine => !frame.engines[engine].usable);
      if (!missingEngines.length) continue;
      const actions = new Map();
      for (const engine of missingEngines) {
        const choices = frame.engines[engine].observations;
        // A duplicate queued job never overrides an earlier blocker, uncertain upload or expired attempt.
        const preference = ['verify_input_identity', 'diagnose_blocker', 'manual_recovery', 'recover_existing_submission', 'collect_existing_query', 'verify_scope', 'reconcile_query_state', 'inspect_then_submit_once'];
        const chosen = [...choices].sort((a, b) => preference.indexOf(a.required_action) - preference.indexOf(b.required_action))[0];
        const action = engineConstraints[engine].length ? 'respect_inherited_constraint' : chosen?.required_action || (frame.submission_history_unknown ? 'reconcile_historical_query' : frame.job_ids.length ? 'reconcile_query_state' : 'inspect_then_submit_once');
        if (!actions.has(action)) actions.set(action, []);
        actions.get(action).push(engine);
      }
      for (const [action, engines] of actions) {
        const blockedByJobLease = frame.job_ids.some(jobId => activeJobIds.includes(jobId));
        const supplementaryFrameNeedsPurpose = unsubmitted.includes(frame) && submittedFrameExists && !signals.some(signal => signal.type === 'new_frame' && sha256(signal.sha256) === frame.sha256);
        const item = { ...base, frame_sha256: frame.sha256, job_ids: frame.job_ids, missing_engines: engines,
          required_action: action, auto_dispatch: eligible && !blockedByJobLease && !supplementaryFrameNeedsPurpose && ['collect_existing_query', 'inspect_then_submit_once'].includes(action),
          constraint_evidence: uniqueRecords(engines.flatMap(engine => engineConstraints[engine])),
          priority: action === 'collect_existing_query' ? 10 : action === 'inspect_then_submit_once' ? 20 : 40,
          gating_reasons: [...reasons, ...(blockedByJobLease ? ['active_or_unverified_job_lease'] : []), ...(supplementaryFrameNeedsPurpose ? ['additional_frame_requires_specific_new_evidence'] : [])] };
        steps.push(item);
        (item.auto_dispatch ? priority : deferred).push(item);
      }
    }
    return { task_id: id, task_revision: task.revision ?? null, source_group: task.source_group || null, file_sha1: source,
      canonical_task_id: base.canonical_task_id, research: { status: task.status, next_action: task.next_action ?? null, blocker: task.blocker ?? null, resume_condition: task.resume_condition ?? null, updated_at: task.updated_at || null },
      execution: { phase_allowed: phaseAllowed, work_state: work, state: isTerminal ? 'terminal' : !phaseAllowed ? 'phase_paused' : ['active', 'unverified'].includes(taskLease) ? 'leased' : work,
        task_lease: taskLease, active_or_unverified_job_ids: activeJobIds, new_evidence_refs: signals.map(item => item.evidence_ref), auto_dispatch_allowed: eligible, gating_reasons: reasons, engine_constraints: engineConstraints },
      coverage: { state, meaning: 'technical lower bound for at least one complete original frame; separate from provenance confirmation',
        frame_sha256s: linked.map(frame => frame.sha256), job_ids: jobIds, dual_engine_frame_sha256s: usable.map(frame => frame.sha256),
        single_or_dual_engine_frame_sha256s: one.map(frame => frame.sha256), historical_evidence_refs_not_indexed: knownHistory.length,
        unindexed_historical_frame_sha256s: linked.filter(frame => frame.submission_history_unknown && !frame.job_ids.length).map(frame => frame.sha256),
        unknown_is_unsearched: false },
      associations: linked.flatMap(frame => frame.associations.filter(a => a.task_id === id)), conflicts,
      missing_evidence: missing.get(id) || [], suggested_steps: steps };
  });
  // A SHA-1 alias must not dispatch the same SHA-256/engine work twice.
  const queued = new Map();
  for (const item of priority.sort((a, b) => a.priority - b.priority || a.task_id.localeCompare(b.task_id))) {
    const key = `${item.frame_sha256}:${item.required_action}:${[...item.missing_engines].sort().join(',')}`;
    if (!queued.has(key)) queued.set(key, { ...item, alias_task_ids: [item.task_id] });
    else queued.get(key).alias_task_ids.push(item.task_id);
  }
  const report = { schema_version: 1, generated_at_utc: new Date(nowMs).toISOString(), source: 'local_task_and_image_job_cache', cloud_facts_refreshed: false,
    phase: project.phase || null, twitter_paused: project.twitter_paused === true,
    tasks: taskRows, frames: frameRows, file_groups: [...groups.entries()].map(([key, ids]) => ({ file_sha1: key.startsWith('task:') ? null : key, task_ids: [...ids].sort(), canonical_task_id: [...ids].sort()[0] })),
    priority_queue: [...queued.values()], deferred_queue: deferred, reconciliation_queue: reconciliation, constraints: normalizedConstraints, diagnostics: warnings,
    inventory_complete: !warnings.some(item => incompleteTypes.has(item.type)) };
  report.summary = summarizeCoverage(report);
  return report;
}

export function summarizeCoverage(report) {
  const nonterminal = report.tasks.filter(task => !terminal.has(task.research.status));
  const tw = report.tasks.filter(task => task.source_group === 'TW' || task.task_id.startsWith('TW-'));
  const summarize = rows => ({ tasks: rows.length, research_status: countBy(rows, row => row.research.status), coverage: countBy(rows, row => row.coverage.state),
    work_state: countBy(rows, row => row.execution.work_state), execution: countBy(rows, row => row.execution.state),
    with_associated_job: rows.filter(row => row.coverage.job_ids.length).length,
    with_usable_dual_engine_frame: rows.filter(row => row.coverage.dual_engine_frame_sha256s.length).length,
    with_at_least_one_usable_engine: rows.filter(row => row.coverage.single_or_dual_engine_frame_sha256s.length).length });
  return { generated_at_utc: report.generated_at_utc, source: report.source, cloud_facts_refreshed: false, inventory_complete: report.inventory_complete,
    phase: report.phase, twitter_paused: report.twitter_paused, coverage_index: report.coverage_index || null, all: summarize(report.tasks), nonterminal: summarize(nonterminal),
    twitter: summarize(tw), twitter_nonterminal: summarize(tw.filter(task => !terminal.has(task.research.status))),
    unique_file_sha1_groups: report.file_groups.filter(group => group.file_sha1).length, unique_frame_sha256: report.frames.length,
    unique_job_ids: new Set(report.frames.flatMap(frame => frame.job_ids)).size,
    priority_queue: report.priority_queue.length, deferred_steps: report.deferred_queue.length, reconciliation_tasks: report.reconciliation_queue.length,
    conflicts: report.tasks.filter(task => task.conflicts.length).length, missing_job_references: report.tasks.reduce((total, task) => total + task.missing_evidence.length, 0), diagnostics: report.diagnostics.length,
    note: 'Unknown coverage is not evidence of no search. Technical coverage is a cached lower bound and does not confirm any source or performer.' };
}

/** Read JSON without WorkflowStore.init(): analysis must not recover transactions or create state. */
export async function buildImageSearchCoverage({ root = process.cwd(), now, knownFrames = [], knownConstraints = [], newEvidence = [] } = {}) {
  root = path.resolve(root);
  const diagnostics = [];
  const read = async relative => JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
  const indexInfo = { path: 'state/image-search/coverage-index.json', status: 'not_migrated', frame_refs: [], constraint_refs: [] };
  const loadIndex = async () => {
    const indexed = { frames: [], constraints: [] };
    let index;
    try { index = await read(indexInfo.path); }
    catch (error) {
      if (error.code === 'ENOENT') return indexed;
      diagnostics.push({ type: 'coverage_index_invalid', path: indexInfo.path, error: error.message }); indexInfo.status = 'invalid'; return indexed;
    }
    if (!index || index.schema_version !== 1 || !Array.isArray(index.frame_refs) || !Array.isArray(index.constraint_refs)) {
      diagnostics.push({ type: 'coverage_index_invalid', path: indexInfo.path, error: 'Expected schema_version=1 and frame_refs/constraint_refs arrays' }); indexInfo.status = 'invalid'; return indexed;
    }
    indexInfo.status = 'loaded';
    for (const [field, kind] of [['frame_refs', 'frames'], ['constraint_refs', 'constraints']]) for (const ref of index[field]) {
      const item = { path: typeof ref?.path === 'string' ? ref.path : null, sha256: ref?.sha256 || null, loaded: false };
      indexInfo[field].push(item);
      const absolute = typeof ref?.path === 'string' && ref.path.trim() ? path.resolve(root, ref.path.replaceAll('\\', '/')) : null;
      const relative = absolute && path.relative(root, absolute);
      if (!absolute || !relative || relative.startsWith('..') || path.isAbsolute(relative) || (ref.sha256 != null && !validSha256(ref.sha256))) {
        diagnostics.push({ type: 'coverage_index_reference_invalid', path: item.path, index: indexInfo.path }); indexInfo.status = 'invalid'; continue;
      }
      try {
        const bytes = await fs.readFile(absolute);
        const actual = crypto.createHash('sha256').update(bytes).digest('hex');
        if (ref.sha256 && actual !== ref.sha256.toLowerCase()) {
          diagnostics.push({ type: 'coverage_index_reference_hash_mismatch', path: item.path, expected_sha256: ref.sha256.toLowerCase(), actual_sha256: actual }); indexInfo.status = 'invalid'; continue;
        }
        const data = JSON.parse(bytes.toString('utf8'));
        if (!validIndexedDocument(data, kind)) throw new Error(`Invalid indexed ${kind} document`);
        indexed[kind].push(data); item.loaded = true; item.actual_sha256 = actual;
      } catch (error) {
        diagnostics.push({ type: 'coverage_index_reference_unreadable', path: item.path, error: error.message }); indexInfo.status = 'invalid';
      }
    }
    return indexed;
  };
  const load = async directory => {
    let names;
    try { names = await fs.readdir(path.join(root, directory)); }
    catch (error) { if (error.code === 'ENOENT') { diagnostics.push({ type: 'missing_directory', path: directory }); return []; } throw error; }
    const output = [];
    // The complete listing is intentional; no 20-item API limit and no recursive historical reads.
    for (const name of names.filter(name => name.endsWith('.json')).sort()) {
      const relative = `${directory}/${name}`;
      try { const item = await read(relative); output.push({ ...item, _coverage_ref: relative }); }
      catch (error) { diagnostics.push({ type: 'unreadable_json', path: relative, error: error.message }); }
    }
    return output;
  };
  const [project, tasks, jobs, indexed] = await Promise.all([read('state/project.json'), load('state/tasks'), load('state/image-search/jobs'), loadIndex()]);
  const report = analyzeImageSearchCoverage({ tasks, jobs, project, knownFrames: [...indexed.frames, knownFrames],
    knownConstraints: [...indexed.constraints, knownConstraints], newEvidence, diagnostics, now, root });
  report.coverage_index = indexInfo;
  report.summary = summarizeCoverage(report);
  return report;
}
