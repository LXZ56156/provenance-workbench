/**
 * Candidate generation and tiering for the source-discovery pipeline.
 *
 * This module consumes offline catalog matches. It never fetches a page,
 * confirms a scene, or writes task/cloud state.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  STAGES,
  normalizeText,
  parseFilename,
  parseDuration,
  readPipelineRecord,
  writePipelineRecord
} from './research-pipeline.mjs';

export const TIERS = Object.freeze(['A', 'B', 'C', 'D', 'E']);
export const MAX_CANDIDATES = 3;
export const MAX_WEAK_LEADS = 5;
const TIER_RANK = { A: 0, B: 1, C: 2, D: 3, E: 4 };

function words(value) {
  const normalized = normalizeText(value);
  return normalized ? normalized.split(' ') : [];
}

function jaccard(left, right) {
  const a = new Set(words(left));
  const b = new Set(words(right));
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / (a.size + b.size - common);
}

function parseDate(value) {
  if (!value) return null;
  const cleaned = String(value).replace(/(\d+)(st|nd|rd|th)/i, '$1');
  const time = Date.parse(cleaned);
  return Number.isFinite(time) ? time : null;
}

function taskPostDate(text) {
  const match = /Post(\d{4})[.\-](\d{2})[.\-](\d{2})/i.exec(String(text || ''));
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

function reasonMap(candidate) {
  const map = new Map();
  for (const reason of candidate.reasons || []) {
    const [key, ...rest] = String(reason).split(':');
    map.set(key, rest.join(':'));
  }
  return map;
}

function runtimeDeltaOf(candidate, taskSeconds) {
  if (Number.isFinite(candidate.runtime_seconds) && Number.isFinite(taskSeconds)) {
    return Math.abs(candidate.runtime_seconds - taskSeconds);
  }
  const reason = (candidate.reasons || []).find(item => /^runtime_(exact|close|near):/i.test(item));
  if (reason) {
    const match = /(\d+)s?$/i.exec(reason);
    if (match) return Number(match[1]);
  }
  return null;
}

function seriesExact(candidate, taskText) {
  const series = normalizeText(candidate.series);
  if (!series) return false;
  return normalizeText(taskText).includes(series);
}

function productExact(candidate, taskKeys) {
  if (!taskKeys?.product_codes?.length) return false;
  const text = normalizeText(`${candidate.title || ''} ${candidate.movie_title || ''} ${candidate.url || ''}`);
  return taskKeys.product_codes.some(code => {
    const normalized = normalizeText(code);
    return normalized && text.includes(normalized);
  });
}

export function candidateId(candidate) {
  const studio = candidate.site || candidate.studio || '';
  const movie = candidate.movie_title || '';
  const title = candidate.title || '';
  const runtime = Number.isFinite(candidate.runtime_seconds) ? candidate.runtime_seconds : (candidate.runtime || '');
  return crypto.createHash('sha256')
    .update(`${studio}|${movie}|${title}|${runtime}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Classify one catalog candidate. A/B/C are candidates; D/E are weak leads.
 */
export function tierCandidate(task, candidate, { keys = null } = {}) {
  const parsed = parseFilename(task.metadata?.name || task.members?.[0]?.path || '');
  const taskTitle = parsed.title || parsed.base || '';
  const taskText = `${parsed.original} ${taskTitle}`;
  const taskSeconds = parseDuration(task.metadata?.duration_seconds)
    ?? parseDuration(keys?.duration_seconds);
  const reasons = reasonMap(candidate);
  const models = (candidate.models || []).map(model => normalizeText(model)).filter(Boolean);
  const performerHit = reasons.has('model_in_name')
    || (models.length > 0 && (keys?.performers || []).some(performer => models.includes(normalizeText(performer))));
  const weakModel = !performerHit && (reasons.has('model_in_context') || reasons.size === 0);
  const delta = runtimeDeltaOf(candidate, taskSeconds);
  const titleJaccard = jaccard(candidate.title, taskTitle);
  const seriesMatch = seriesExact(candidate, taskText);
  const codeMatch = productExact(candidate, keys);
  const postDate = taskPostDate(JSON.stringify(task));
  const releaseDate = parseDate(candidate.date);
  const dateWithin45d = postDate && releaseDate
    ? Math.abs(postDate - releaseDate) <= 45 * 86400000 : false;
  const exactRuntime = delta !== null && delta <= 2;
  const closeRuntime = delta !== null && delta > 2 && delta <= 8;
  const nearRuntime = delta !== null && delta > 8 && delta <= 30;

  const tierReasons = [];
  if (performerHit) tierReasons.push('performer_exact');
  if (delta !== null) tierReasons.push(`runtime_delta:${delta}s`);
  if (titleJaccard > 0) tierReasons.push(`title_jaccard:${titleJaccard.toFixed(2)}`);
  if (seriesMatch) tierReasons.push('series_exact');
  if (codeMatch) tierReasons.push('product_code_exact');
  if (dateWithin45d) tierReasons.push('date_within_45d');
  if (weakModel) tierReasons.push('weak_model_context');

  let tier;
  if (performerHit && (delta !== null && delta <= 30 || titleJaccard >= 0.34
    || seriesMatch || codeMatch)) tier = 'A';
  else if (performerHit) tier = 'B';
  else if (titleJaccard >= 0.34 || seriesMatch || codeMatch) tier = 'C';
  else if (exactRuntime || closeRuntime || nearRuntime) tier = 'D';
  else if (weakModel) tier = 'E';
  else tier = 'E';

  return {
    tier,
    tier_reasons: tierReasons,
    metrics: {
      runtime_delta_seconds: delta,
      title_jaccard: Number(titleJaccard.toFixed(4)),
      series_exact: seriesMatch,
      product_code_exact: codeMatch,
      date_within_45d: dateWithin45d,
      performer_hit: performerHit
    }
  };
}

function normalizeCandidate(candidate, tierInfo) {
  return {
    candidate_id: candidateId(candidate),
    tier: tierInfo.tier,
    official_url: candidate.url,
    source_site: candidate.site || null,
    title: candidate.title || null,
    movie_title: candidate.movie_title || null,
    series: candidate.series || null,
    performers: Array.isArray(candidate.models) ? candidate.models : [],
    runtime: candidate.runtime || null,
    runtime_seconds: Number.isFinite(candidate.runtime_seconds) ? candidate.runtime_seconds : null,
    release_date: candidate.date || null,
    preview_url: candidate.preview_images?.[0] || null,
    preview_images: Array.isArray(candidate.preview_images) ? candidate.preview_images.slice(0, 3) : [],
    score: Number.isFinite(candidate.score) ? candidate.score : null,
    reasons: candidate.reasons || [],
    tier_reasons: tierInfo.tier_reasons,
    metrics: tierInfo.metrics,
    conflicts: []
  };
}

export function buildCandidateRecord(task, matchResult, {
  keys = null,
  matchesRef = null,
  maxCandidates = MAX_CANDIDATES,
  maxWeakLeads = MAX_WEAK_LEADS,
  now = new Date().toISOString()
} = {}) {
  const byId = new Map();
  for (const candidate of matchResult?.candidates || []) {
    const tierInfo = tierCandidate(task, candidate, { keys });
    const record = normalizeCandidate(candidate, tierInfo);
    const existing = byId.get(record.candidate_id);
    if (!existing || TIER_RANK[record.tier] < TIER_RANK[existing.tier]
      || (record.tier === existing.tier && (record.score || 0) > (existing.score || 0))) {
      byId.set(record.candidate_id, record);
    }
  }
  const all = [...byId.values()];
  const candidates = all.filter(candidate => ['A', 'B', 'C'].includes(candidate.tier))
    .sort((left, right) => TIER_RANK[left.tier] - TIER_RANK[right.tier]
      || (right.score || 0) - (left.score || 0)
      || left.title.localeCompare(right.title))
    .slice(0, maxCandidates);
  const weakLeads = all.filter(candidate => ['D', 'E'].includes(candidate.tier))
    .sort((left, right) => TIER_RANK[left.tier] - TIER_RANK[right.tier]
      || (right.score || 0) - (left.score || 0)
      || left.title.localeCompare(right.title))
    .slice(0, maxWeakLeads);
  const tierCounts = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  for (const candidate of all) tierCounts[candidate.tier]++;
  const negative = candidates.length === 0 && weakLeads.length === 0;
  return {
    schema_version: 1,
    task_id: task.task_id,
    generated_at_utc: now,
    matches_ref: matchesRef,
    task: {
      name: task.metadata?.name || null,
      sha1: task.sha1 || null,
      duration_seconds: parseDuration(task.metadata?.duration_seconds) ?? parseDuration(keys?.duration_seconds)
    },
    tier_counts: tierCounts,
    candidate_coverage: candidates.length > 0,
    candidates,
    weak_leads: weakLeads,
    negative,
    negative_reason: negative ? 'no_catalog_candidate' : (candidates.length ? null : 'no_a_b_c_candidate')
  };
}

export async function writeCandidateRecord(root, taskId, record) {
  const dir = path.join(root, 'research', 'items', taskId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'candidates.json');
  const temp = path.join(dir, `.candidates.json.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await fs.rename(temp, file);
}

function candidateSummary(record) {
  return {
    tier_counts: record.tier_counts,
    candidate_coverage: record.candidate_coverage,
    negative: record.negative,
    negative_reason: record.negative_reason,
    candidate_count: record.candidates.length,
    weak_lead_count: record.weak_leads.length,
    generated_at_utc: record.generated_at_utc,
    matches_ref: record.matches_ref
  };
}

export async function applyCandidateRecord(root, taskId, record, {
  dryRun = false,
  now = new Date().toISOString()
} = {}) {
  const pipeline = await readPipelineRecord(root, taskId);
  if (!pipeline) throw new Error(`Missing pipeline.json for ${taskId}; run profile first`);
  const desiredStage = record.candidate_coverage ? STAGES.TEXT_VERIFY : STAGES.KEY_EXPANSION;
  const decisionStage = pipeline.visual?.status === 'visual_confirmed'
    ? STAGES.READY_VISUAL
    : ['visual_inconclusive', 'visual_capability_blocked'].includes(pipeline.visual?.status)
      ? STAGES.WAIT_BLOCKED
      : pipeline.visual?.status === 'visual_rejected'
        ? ((pipeline.next_routes || []).length ? STAGES.KEY_EXPANSION : STAGES.WAIT_BLOCKED)
        : pipeline.decision?.status === 'needs_visual' || pipeline.decision?.status === 'confirmed_text'
          ? STAGES.READY_VISUAL
          : pipeline.decision?.status === 'blocked'
            ? STAGES.WAIT_BLOCKED
            : pipeline.decision?.status === 'reject'
              ? STAGES.KEY_EXPANSION
              : null;
  const downstreamStarted = (pipeline.attempts || []).length > 0 || Boolean(pipeline.decision)
    || [STAGES.READY_VISUAL, STAGES.WAIT_BLOCKED].includes(pipeline.stage);
  const preserveStage = !decisionStage && downstreamStarted
    && [STAGES.TEXT_VERIFY, STAGES.KEY_EXPANSION].includes(pipeline.stage);
  const stage = decisionStage || (preserveStage ? pipeline.stage : desiredStage);
  const stageReason = decisionStage
    ? pipeline.stage_reason
    : (record.candidate_coverage
      ? `candidates ready: ${record.candidates.length} (${record.candidates.map(candidate => candidate.tier).join('/')}); weak leads: ${record.weak_leads.length}`
      : `no A/B/C candidates; weak leads: ${record.weak_leads.length}; needs key expansion`);
  const next = {
    ...pipeline,
    candidates: record.candidates,
    weak_leads: record.weak_leads,
    candidate_summary: candidateSummary(record),
    stage,
    stage_reason: stageReason,
    updated_at_utc: pipeline.updated_at_utc
  };
  const comparable = value => JSON.stringify({
    candidates: value.candidates,
    weak_leads: value.weak_leads,
    candidate_summary: value.candidate_summary ? { ...value.candidate_summary, generated_at_utc: undefined } : null,
    stage: value.stage,
    stage_reason: value.stage_reason
  });
  const changed = comparable(next) !== comparable(pipeline);
  if (!changed) return { changed: false, written: false, record: pipeline };
  next.revision = (pipeline.revision || 0) + 1;
  next.updated_at_utc = now;
  if (!dryRun) {
    await writeCandidateRecord(root, taskId, record);
    await writePipelineRecord(root, taskId, next);
  }
  return { changed: true, written: !dryRun, record: next };
}

export function summarizeCandidates(results) {
  const tierCounts = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  let candidateTasks = 0;
  let weakOnly = 0;
  let negative = 0;
  let written = 0;
  let unchanged = 0;
  for (const result of results) {
    for (const tier of TIERS) tierCounts[tier] += result.record.tier_counts[tier] || 0;
    if (result.record.candidate_coverage) candidateTasks++;
    else if (result.record.weak_leads.length) weakOnly++;
    if (result.record.negative) negative++;
    if (result.written) written++;
    if (!result.changed) unchanged++;
  }
  return {
    tasks: results.length,
    written,
    unchanged,
    candidate_tasks: candidateTasks,
    weak_only_tasks: weakOnly,
    negative_tasks: negative,
    tier_counts: tierCounts
  };
}

export function buildCandidateIndex(results, { generatedAtUtc = new Date().toISOString(), matchesRef = null } = {}) {
  const groups = new Map();
  for (const result of results) {
    const taskId = result.record.task_id;
    for (const candidate of [...result.record.candidates, ...result.record.weak_leads]) {
      if (!groups.has(candidate.candidate_id)) {
        groups.set(candidate.candidate_id, {
          candidate_id: candidate.candidate_id,
          tier: candidate.tier,
          title: candidate.title,
          movie_title: candidate.movie_title,
          series: candidate.series,
          official_url: candidate.official_url,
          runtime_seconds: candidate.runtime_seconds,
          tasks: []
        });
      }
      const group = groups.get(candidate.candidate_id);
      if (!group.tasks.some(task => task.task_id === taskId)) {
        group.tasks.push({ task_id: taskId, tier: candidate.tier });
      }
      if (TIER_RANK[candidate.tier] < TIER_RANK[group.tier]) group.tier = candidate.tier;
    }
  }
  return {
    schema_version: 1,
    generated_at_utc: generatedAtUtc,
    matches_ref: matchesRef,
    candidates: [...groups.values()].sort((left, right) => TIER_RANK[left.tier] - TIER_RANK[right.tier]
      || left.candidate_id.localeCompare(right.candidate_id))
  };
}
