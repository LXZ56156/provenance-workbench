/**
 * Mechanical validation and apply for research worker results.
 *
 * Workers never call apply; the coordinator does. Validation is deliberately
 * strict: a result with a missing ledger entry, copied route, unknown
 * candidate, or unsupported confirmation is rejected rather than normalized.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { STAGES, readPipelineRecord, writePipelineRecord } from './research-pipeline.mjs';

const VERDICTS = new Set(['confirmed_text', 'needs_visual', 'reject', 'need_new_key', 'blocked']);
const RESULT_STATES = new Set(['candidate', 'empty', 'blocked', 'error', 'reused']);
const OFFICIAL_HOSTS = new Set([
  'evilangel.com', 'www.evilangel.com',
  'allanal.com', 'www.allanal.com', 'tour.allanal.com',
  'trueanal.com', 'www.trueanal.com', 'tour.trueanal.com',
  'analonly.com', 'www.analonly.com', 'tour.analonly.com',
  'nympho.com', 'www.nympho.com', 'tour.nympho.com',
  'pervcity.com', 'www.pervcity.com', 'tour.pervcity.com',
  'swallowed.com', 'www.swallowed.com', 'tour.swallowed.com',
  'x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'
]);
const SECONDARY_HOSTS = new Set(['iafd.com', 'www.iafd.com', 'theporndb.net', 'www.theporndb.net', 'imdb.com', 'www.imdb.com']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const normalize = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
const queryHash = (provider, query) => crypto.createHash('sha256')
  .update(`${normalize(provider)}\n${normalize(query)}`).digest('hex');

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function readLedger(root, taskId) {
  const file = path.join(root, 'state', 'search-ledger', `${taskId}.jsonl`);
  let raw = '';
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return raw.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch { return { _invalid_line: index + 1 }; }
  });
}

async function evidenceExists(root, ref) {
  if (!isText(ref)) return false;
  if (/^https?:\/\//i.test(ref)) return true;
  const resolved = path.resolve(root, ref);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  try { await fs.access(resolved); return true; } catch { return false; }
}

function candidateIdsOf(packet, candidatesRecord) {
  const ids = new Set();
  for (const candidate of packet.candidates || []) if (candidate.candidate_id) ids.add(candidate.candidate_id);
  for (const candidate of candidatesRecord?.candidates || []) if (candidate.candidate_id) ids.add(candidate.candidate_id);
  return ids;
}

function routeKeys(route) {
  return `${normalize(route.provider)}\n${normalize(route.query)}`;
}

export async function validateResult(root, result, {
  packet = null,
  pipeline = null,
  candidatesRecord = null,
  ledger = null
} = {}) {
  const failures = [];
  const fail = (code, pathName, message) => failures.push({ code, path: pathName, message });
  if (!isObject(result)) return { ok: false, failures: [{ code: 'not_object', path: '$', message: 'result must be an object' }] };
  if (!isText(result.task_id)) {
    fail('missing_task_id', 'task_id', 'task_id is required');
    return { ok: false, failures };
  }
  const taskId = result.task_id;
  packet = packet || await readJson(path.join(root, 'research', 'items', taskId, 'packet.json')).catch(() => null);
  pipeline = pipeline || await readPipelineRecord(root, taskId);
  candidatesRecord = candidatesRecord || await readJson(path.join(root, 'research', 'items', taskId, 'candidates.json')).catch(() => null);
  ledger = ledger || await readLedger(root, taskId);
  if (!packet) fail('missing_packet', 'packet', 'packet.json not found');
  if (!pipeline) fail('missing_pipeline', 'pipeline', 'pipeline.json not found');
  if (!packet || !pipeline) return { ok: false, failures };

  if (result.schema_version !== 1) fail('bad_schema_version', 'schema_version', 'must be 1');
  for (const field of ['packet_id', 'run_id', 'worker_id', 'summary']) {
    if (!isText(result[field])) fail(`missing_${field}`, field, `${field} is required`);
  }
  if (!isIso(result.started_at_utc)) fail('bad_timestamp', 'started_at_utc', 'ISO timestamp required');
  if (!isIso(result.completed_at_utc)) fail('bad_timestamp', 'completed_at_utc', 'ISO timestamp required');
  if (result.task_id !== packet.task_id || result.task_id !== pipeline.task_id) {
    fail('task_mismatch', 'task_id', 'result, packet, and pipeline task ids must match');
  }
  if (result.packet_id !== packet.packet_id) fail('packet_mismatch', 'packet_id', 'packet_id does not match packet.json');

  const oldRoutes = packet.pipeline?.old_next_routes || pipeline.next_routes || [];
  if (oldRoutes.length) {
    const old = result.old_next_route;
    if (!isObject(old)) fail('missing_old_route', 'old_next_route', 'old route is required for a subsequent round');
    else if (!oldRoutes.some(route => route.route_id === old.route_id
      && normalize(route.provider) === normalize(old.provider)
      && normalize(route.query) === normalize(old.query))) {
      fail('old_route_mismatch', 'old_next_route', 'old route must match a previously recorded route');
    }
  } else if (result.old_next_route !== null && result.old_next_route !== undefined
    && !isObject(result.old_next_route)) {
    fail('bad_old_route', 'old_next_route', 'must be null or an object');
  }

  const allowedRoutes = new Map((packet.allowed_routes || []).map(route => [route.route_id, route]));
  const attempts = result.attempts;
  if (!Array.isArray(attempts)) fail('missing_attempts', 'attempts', 'attempts must be an array');
  else if (!attempts.length) fail('empty_attempts', 'attempts', 'at least one actual query attempt is required');
  else if (packet.limits?.max_queries && attempts.length > packet.limits.max_queries) {
    fail('query_budget_exceeded', 'attempts', `at most ${packet.limits.max_queries} queries are allowed`);
  }
  const attemptHashes = new Set();
  const attemptKeys = new Set();
  for (const [index, attempt] of (Array.isArray(attempts) ? attempts : []).entries()) {
    const at = `attempts[${index}]`;
    if (!isObject(attempt)) { fail('bad_attempt', at, 'attempt must be an object'); continue; }
    for (const field of ['attempt_id', 'route_id', 'provider', 'query']) {
      if (!isText(attempt[field])) fail(`missing_attempt_${field}`, `${at}.${field}`, `${field} is required`);
    }
    if (!isIso(attempt.observed_at)) fail('bad_attempt_time', `${at}.observed_at`, 'ISO timestamp required');
    if (!RESULT_STATES.has(attempt.result_state)) fail('bad_result_state', `${at}.result_state`, 'invalid result_state');
    const route = allowedRoutes.get(attempt.route_id);
    if (!route) fail('route_not_allowed', `${at}.route_id`, 'route_id is not in packet.allowed_routes');
    else if (isText(attempt.provider) && normalize(route.provider) !== normalize(attempt.provider)) {
      fail('route_provider_mismatch', `${at}.provider`, 'provider does not match the allowed route');
    } else if (isText(attempt.query) && normalize(route.query) !== normalize(attempt.query)) {
      fail('route_query_mismatch', `${at}.query`, 'query does not match the allowed route');
    }
    const hash = isText(attempt.provider) && isText(attempt.query)
      ? queryHash(attempt.provider, attempt.query) : null;
    if (hash) {
      if (attemptHashes.has(hash)) fail('duplicate_query', `${at}.query`, 'duplicate provider/query within result');
      attemptHashes.add(hash);
      attemptKeys.add(routeKeys(attempt));
      const earlier = ledger.filter(entry => entry.query_hash === hash && entry.run_id !== result.run_id);
      if (earlier.length && attempt.result_state !== 'reused') {
        fail('duplicate_query_history', `${at}.query`, 'query was already attempted in an earlier run');
      }
      const current = ledger.filter(entry => entry.query_hash === hash && entry.run_id === result.run_id);
      if (!current.length) {
        fail('ledger_missing', `${at}.query`, 'query has no matching ledger entry for this run');
      }
    }
    if (attempt.result_state === 'blocked' && (!isText(attempt.error_code) || !isText(attempt.resume_condition))) {
      fail('blocked_without_recovery', at, 'blocked attempt needs error_code and resume_condition');
    }
    if (attempt.evidence_ref && !(await evidenceExists(root, attempt.evidence_ref))) {
      fail('bad_evidence_ref', `${at}.evidence_ref`, `evidence ref does not exist: ${attempt.evidence_ref}`);
    }
  }

  const candidateIds = candidateIdsOf(packet, candidatesRecord);
  const candidateResults = result.candidate_results;
  if (!Array.isArray(candidateResults)) fail('missing_candidate_results', 'candidate_results', 'candidate_results must be an array');
  else if (packet.limits?.max_candidates && candidateResults.length > packet.limits.max_candidates) {
    fail('candidate_budget_exceeded', 'candidate_results', `at most ${packet.limits.max_candidates} candidates are allowed`);
  }
  const seenCandidates = new Set();
  let confirmed = 0;
  let needsVisual = 0;
  for (const [index, item] of (Array.isArray(candidateResults) ? candidateResults : []).entries()) {
    const at = `candidate_results[${index}]`;
    if (!isObject(item)) { fail('bad_candidate_result', at, 'candidate result must be an object'); continue; }
    if (!isText(item.candidate_id) || !candidateIds.has(item.candidate_id)) {
      fail('unknown_candidate', `${at}.candidate_id`, 'candidate_id is not in packet/candidates');
    }
    if (seenCandidates.has(item.candidate_id)) fail('duplicate_candidate', `${at}.candidate_id`, 'duplicate candidate result');
    seenCandidates.add(item.candidate_id);
    if (!VERDICTS.has(item.verdict)) fail('bad_verdict', `${at}.verdict`, 'invalid verdict');
    if (!isObject(item.fields)) fail('missing_fields', `${at}.fields`, 'fields object required');
    else {
      for (const field of ['title_match', 'movie_match', 'performer_match', 'release_date_match',
        'runtime_match', 'scene_specific_credit', 'direct_status_bridge']) {
        if (!(field in item.fields)) fail(`missing_field_${field}`, `${at}.fields.${field}`, `${field} is required`);
        else if (item.fields[field] !== null && typeof item.fields[field] !== 'boolean') {
          fail(`bad_field_${field}`, `${at}.fields.${field}`, 'must be boolean or null');
        }
      }
    }
    if (item.official_url !== null && item.official_url !== undefined) {
      if (!isText(item.official_url)) fail('bad_official_url', `${at}.official_url`, 'must be string or null');
      else {
        const host = hostOf(item.official_url);
        const packetUrls = new Set((packet.candidates || []).map(candidate => candidate.official_url));
        if (!packetUrls.has(item.official_url)) {
          fail('official_url_not_in_packet', `${at}.official_url`, 'official_url is not one of the packet candidates');
        }
        if (!OFFICIAL_HOSTS.has(host) && !SECONDARY_HOSTS.has(host)) {
          fail('official_host_not_allowed', `${at}.official_url`, `host not allowlisted: ${host}`);
        }
      }
    }
    if (!isStringArray(item.supporting_evidence_refs)) fail('bad_supporting_refs', `${at}.supporting_evidence_refs`, 'must be a string array');
    else {
      for (const ref of item.supporting_evidence_refs) {
        if (!(await evidenceExists(root, ref))) fail('bad_supporting_ref', `${at}.supporting_evidence_refs`, `missing: ${ref}`);
      }
    }
    if (!Array.isArray(item.conflicts)) fail('bad_conflicts', `${at}.conflicts`, 'must be an array');
    if (item.verdict === 'confirmed_text') {
      confirmed++;
      const fields = item.fields || {};
      const matches = ['title_match', 'movie_match', 'performer_match', 'release_date_match', 'runtime_match']
        .filter(field => fields[field] === true).length;
      if (!isText(item.official_url)) fail('confirmed_without_url', `${at}.official_url`, 'confirmed_text needs an official URL');
      if (fields.scene_specific_credit !== true) {
        fail('confirmed_without_credit', `${at}.fields`, 'confirmed_text needs an official scene-specific performer credit');
      }
      if (matches < 2) fail('confirmed_without_two_matches', `${at}.fields`, 'confirmed_text needs at least two matching fields');
      if ((item.conflicts || []).length) fail('confirmed_with_conflicts', `${at}.conflicts`, 'confirmed_text cannot carry unresolved conflicts');
    }
    if (item.verdict === 'needs_visual' && !(item.conflicts || []).length && !isText(item.notes)) {
      fail('needs_visual_without_explanation', at, 'needs_visual needs conflicts or notes');
    }
    if (item.verdict === 'needs_visual') needsVisual++;
    if (item.verdict === 'reject' && !(item.conflicts || []).length) {
      fail('reject_without_conflicts', `${at}.conflicts`, 'reject needs conflict evidence');
    }
    if (item.verdict === 'blocked' && (!isText(item.error_code) || !isText(item.resume_condition))) {
      fail('blocked_without_recovery', at, 'blocked candidate needs error_code and resume_condition');
    }
  }
  if (confirmed > 1) fail('multiple_confirmations', 'candidate_results', 'only one candidate may be confirmed_text');
  if (!VERDICTS.has(result.overall_verdict)) fail('bad_overall_verdict', 'overall_verdict', 'invalid overall verdict');
  if (result.overall_verdict === 'confirmed_text' && confirmed !== 1) {
    fail('overall_not_supported', 'overall_verdict', 'confirmed_text requires exactly one confirmed candidate');
  }
  if (result.overall_verdict === 'needs_visual' && needsVisual === 0) {
    const anyNeeds = (Array.isArray(candidateResults) ? candidateResults : []).some(item => item.verdict === 'needs_visual');
    if (!anyNeeds) fail('overall_not_supported', 'overall_verdict', 'needs_visual requires a needs_visual candidate');
  }
  if (result.overall_verdict === 'blocked') {
    const blocked = (Array.isArray(candidateResults) ? candidateResults : []).some(item => item.verdict === 'blocked')
      || (Array.isArray(attempts) ? attempts : []).some(item => item.result_state === 'blocked');
    if (!blocked) fail('overall_not_supported', 'overall_verdict', 'blocked requires a blocked candidate or attempt');
  }

  const nextRoutes = result.next_routes;
  if (!Array.isArray(nextRoutes)) fail('missing_next_routes', 'next_routes', 'next_routes must be an array');
  else {
    if (!nextRoutes.length && result.overall_verdict !== 'blocked'
      && !['confirmed_text', 'needs_visual'].includes(result.overall_verdict)) {
      fail('missing_next_route', 'next_routes', 'need at least one concrete untried route');
    }
    for (const [index, route] of nextRoutes.entries()) {
      const at = `next_routes[${index}]`;
      if (!isObject(route)) { fail('bad_next_route', at, 'route must be an object'); continue; }
      for (const field of ['route_id', 'provider', 'query', 'expected_evidence']) {
        if (!isText(route[field])) fail(`missing_next_route_${field}`, `${at}.${field}`, `${field} is required`);
      }
      const key = routeKeys(route);
      if (attemptKeys.has(key)) fail('next_route_already_tried', at, 'next route repeats an attempted provider/query');
      if (oldRoutes.some(old => routeKeys(old) === key)) {
        fail('copied_old_route', at, 'next route copies the previous next route');
      }
    }
  }
  if (!isStringArray(result.evidence_refs)) fail('bad_evidence_refs', 'evidence_refs', 'must be a string array');
  else {
    for (const ref of result.evidence_refs) {
      if (!(await evidenceExists(root, ref))) fail('bad_evidence_ref', 'evidence_refs', `missing: ${ref}`);
    }
  }
  if (result.new_keys !== undefined) {
    if (!isObject(result.new_keys)) fail('bad_new_keys', 'new_keys', 'new_keys must be an object');
    else for (const field of ['performers', 'titles', 'series', 'product_codes']) {
      if (result.new_keys[field] !== undefined && !isStringArray(result.new_keys[field])) {
        fail(`bad_new_keys_${field}`, `new_keys.${field}`, 'must be a string array');
      }
    }
  }
  return { ok: failures.length === 0, failures };
}

export async function appendResultLedger(root, result) {
  const taskId = result.task_id;
  const ledgerFile = path.join(root, 'state', 'search-ledger', `${taskId}.jsonl`);
  const entries = await readLedger(root, taskId);
  const existing = new Set(entries.map(entry => entry.query_hash));
  const appended = [];
  for (const attempt of result.attempts || []) {
    const hash = queryHash(attempt.provider, attempt.query);
    if (existing.has(hash)) continue;
    const entry = {
      schema_version: 1,
      task_id: taskId,
      run_id: result.run_id,
      worker_id: result.worker_id,
      provider: attempt.provider,
      query: attempt.query,
      query_hash: hash,
      url: attempt.url || null,
      observed_at: attempt.observed_at,
      result_state: attempt.result_state,
      candidates: Array.isArray(attempt.candidates) ? attempt.candidates : [],
      supports: Array.isArray(attempt.supports) ? attempt.supports : [],
      conflicts: Array.isArray(attempt.conflicts) ? attempt.conflicts : [],
      next_route: attempt.next_route || result.next_routes?.[0] || null,
      evidence_ref: attempt.evidence_ref || null,
      source: 'research-pipeline-apply'
    };
    await fs.mkdir(path.dirname(ledgerFile), { recursive: true });
    await fs.appendFile(ledgerFile, `${JSON.stringify(entry)}\n`);
    existing.add(hash);
    appended.push(hash);
  }
  return appended;
}

function stageForVerdict(verdict, nextRoutes) {
  if (verdict === 'confirmed_text' || verdict === 'needs_visual') return STAGES.READY_VISUAL;
  if (verdict === 'blocked') return STAGES.WAIT_BLOCKED;
  if (verdict === 'reject' && !nextRoutes.length) return STAGES.WAIT_BLOCKED;
  return STAGES.KEY_EXPANSION;
}

function taskNextAction(verdict) {
  if (verdict === 'confirmed_text' || verdict === 'needs_visual') return 'ready_for_visual_confirmation';
  if (verdict === 'blocked') return 'blocked_access';
  if (verdict === 'reject') return 'reject_no_source';
  return 'needs_new_key';
}

export async function applyResult(root, result, { dryRun = false, now = new Date().toISOString() } = {}) {
  const validation = await validateResult(root, result);
  if (!validation.ok) return { ok: false, failures: validation.failures };
  const pipeline = await readPipelineRecord(root, result.task_id);
  const resultRef = path.relative(root, path.join(root, 'research', 'items', result.task_id, 'result.json')).replace(/\\/g, '/');
  const existingAttempts = new Map((pipeline.attempts || []).map(attempt => [attempt.attempt_id, attempt]));
  for (const attempt of result.attempts || []) existingAttempts.set(attempt.attempt_id, attempt);
  const nextRoutes = result.next_routes || [];
  const stage = stageForVerdict(result.overall_verdict, nextRoutes);
  const confirming = (result.candidate_results || []).find(item => item.verdict === 'confirmed_text')
    || (result.candidate_results || []).find(item => item.verdict === 'needs_visual') || null;
  const decision = {
    status: result.overall_verdict,
    candidate_id: confirming?.candidate_id || null,
    official_url: confirming?.official_url || null,
    evidence_refs: result.evidence_refs || [],
    run_id: result.run_id,
    result_ref: resultRef,
    decided_at_utc: now,
    ...(result.overall_verdict === 'blocked' ? {
      error_code: result.blocked?.error_code
        || (result.candidate_results || []).find(item => item.verdict === 'blocked')?.error_code || null,
      resume_condition: result.blocked?.resume_condition
        || (result.candidate_results || []).find(item => item.verdict === 'blocked')?.resume_condition || null
    } : {})
  };
  const mergedKeys = { ...(pipeline.keys || {}) };
  const keyExpansion = result.new_keys ? {
    run_id: result.run_id,
    worker_id: result.worker_id,
    new_keys: result.new_keys,
    evidence_refs: result.evidence_refs || [],
    expanded_at_utc: now
  } : null;
  if (keyExpansion) {
    for (const field of ['performers', 'titles', 'series', 'product_codes']) {
      const values = result.new_keys[field] || [];
      mergedKeys[field] = [...new Set([...(mergedKeys[field] || []), ...values])];
    }
  }
  const appliedResults = pipeline.applied_results || [];
  const alreadyApplied = appliedResults.some(item => item.run_id === result.run_id && item.result_ref === resultRef);
  const next = {
    ...pipeline,
    keys: mergedKeys,
    ...(keyExpansion ? { key_expansion: keyExpansion } : {}),
    attempts: [...existingAttempts.values()],
    next_routes: nextRoutes,
    decision,
    stage,
    stage_reason: `result ${result.overall_verdict}; ${result.attempts.length} attempts; ${nextRoutes.length} next routes`,
    applied_results: alreadyApplied ? appliedResults : [...appliedResults, {
      run_id: result.run_id,
      worker_id: result.worker_id,
      result_ref: resultRef,
      overall_verdict: result.overall_verdict,
      applied_at_utc: now
    }],
    updated_at_utc: pipeline.updated_at_utc
  };
  const comparable = value => JSON.stringify({
    keys: value.keys,
    key_expansion: value.key_expansion ? { ...value.key_expansion, expanded_at_utc: undefined } : null,
    attempts: value.attempts,
    next_routes: value.next_routes,
    decision: value.decision ? { ...value.decision, decided_at_utc: undefined } : null,
    stage: value.stage,
    stage_reason: value.stage_reason,
    applied_results: value.applied_results ? value.applied_results.map(item => ({
      ...item, applied_at_utc: undefined
    })) : null
  });
  const changed = comparable(next) !== comparable(pipeline);
  if (changed) {
    next.revision = (pipeline.revision || 0) + 1;
    next.updated_at_utc = now;
    if (!dryRun) {
      await appendResultLedger(root, result);
      await writePipelineRecord(root, result.task_id, next);
      const task = JSON.parse(await fs.readFile(path.join(root, 'state', 'tasks', `${result.task_id}.json`), 'utf8'));
      const existingRefs = task.evidence_refs || [];
      const proposal = {
        schema_version: 1,
        task_id: result.task_id,
        expected_revision: task.revision,
        run_id: result.run_id,
        patch: {
          next_action: taskNextAction(result.overall_verdict),
          evidence_refs: [...new Set([...existingRefs, resultRef, ...(result.evidence_refs || [])])],
          ...(result.overall_verdict === 'blocked' ? {
            blocker: result.summary,
            resume_condition: result.next_routes?.[0]?.expected_evidence || 'await a new public text route'
          } : {})
        },
        note: 'Coordinator must claim and commit this patch through scripts/workflow.mjs; this file is not a task-state commit.'
      };
      const proposalPath = path.join(root, 'research', 'items', result.task_id, 'commit-proposal.json');
      await fs.writeFile(proposalPath, `${JSON.stringify(proposal, null, 2)}\n`, 'utf8');
    }
  }
  return {
    ok: true,
    changed,
    written: changed && !dryRun,
    stage: next.stage,
    overall_verdict: result.overall_verdict,
    attempt_count: next.attempts.length,
    next_route_count: nextRoutes.length,
    decision
  };
}

export async function progressSummary(root) {
  const itemsDir = path.join(root, 'research', 'items');
  const ids = (await fs.readdir(itemsDir)).sort();
  const stages = {};
  const verdicts = {};
  const visualStatuses = {};
  const tiers = {};
  let tasks = 0;
  let candidates = 0;
  let weakOnly = 0;
  let negative = 0;
  let durationUnresolved = 0;
  for (const id of ids) {
    const pipeline = await readPipelineRecord(root, id);
    if (!pipeline) continue;
    tasks++;
    stages[pipeline.stage] = (stages[pipeline.stage] || 0) + 1;
    if (pipeline.decision?.status) verdicts[pipeline.decision.status] = (verdicts[pipeline.decision.status] || 0) + 1;
    if (pipeline.visual?.status) visualStatuses[pipeline.visual.status] = (visualStatuses[pipeline.visual.status] || 0) + 1;
    const tier = pipeline.candidates?.[0]?.tier || 'none';
    tiers[tier] = (tiers[tier] || 0) + 1;
    if (pipeline.candidates?.length) candidates++;
    else if (pipeline.weak_leads?.length) weakOnly++;
    else negative++;
    if (!pipeline.keys?.duration_seconds) durationUnresolved++;
  }
  return { tasks, stages, tiers, decision_status: verdicts, visual_status: visualStatuses, candidate_tasks: candidates,
    weak_only_tasks: weakOnly, negative_tasks: negative, duration_unresolved: durationUnresolved };
}
