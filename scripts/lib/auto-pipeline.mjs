/**
 * Local-only auto pipeline: select task -> catalog candidate -> local frames ->
 * visual gate -> deterministic name -> approval gate -> optional archive write.
 * Every stop carries a reason, next_action and resume_condition.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildArchiveName } from './auto-naming.mjs';
import { loadState, newRunState, saveState } from './auto-state.mjs';
import { readQualityFrames } from './frame-quality.mjs';

const TERMINAL = new Set(['archived', 'complete', 'cancelled', 'done']);
const SITE_NAMES = { trueanal: 'TrueAnal', allanal: 'AllAnal', analonly: 'AnalOnly', nympho: 'Nympho',
  swallowed: 'Swallowed', pervcity: 'PervCity', evilangel: 'EvilAngel' };
const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

export function parseOfficialDate(value) {
  if (!value) return null;
  const text = String(value).trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso) return `${iso[1]}.${iso[2]}.${iso[3]}`;
  const named = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,})\s+(\d{4})$/.exec(text);
  if (named) {
    const month = MONTHS[named[2].slice(0, 3).toLowerCase()];
    if (month) return `${named[3]}.${month}.${named[1].padStart(2, '0')}`;
  }
  return null;
}

export function resolutionFromTask(task) {
  const text = `${task.metadata?.name || ''} ${task.members?.[0]?.path || ''}`;
  const named = /(2160|1080|720|480)p/i.exec(text);
  if (named) return `${named[1]}p`;
  const height = Number(task.metadata?.height);
  if ([2160, 1080, 720, 480].includes(height)) return `${height}p`;
  return null;
}

export function extensionFromTask(task) {
  const text = task.metadata?.name || task.members?.[0]?.path || '';
  const match = /\.([a-z0-9]{1,8})$/i.exec(text);
  return match ? `.${match[1].toLowerCase()}` : '.mp4';
}

export function buildFrameIndex(root) {
  const jobsDir = path.join(root, 'state', 'image-search', 'jobs');
  const byTask = new Map();
  if (fs.existsSync(jobsDir)) {
    for (const file of fs.readdirSync(jobsDir)) {
      if (!file.endsWith('.json')) continue;
      let job;
      try { job = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8')); } catch { continue; }
      const imagePath = job?.input?.path;
      if (!imagePath) continue;
      const absolute = path.resolve(root, imagePath);
      if (!fs.existsSync(absolute)) continue;
      const match = /(TW-\d{4})/.exec(imagePath);
      if (!match) continue;
      if (!byTask.has(match[1])) byTask.set(match[1], new Set());
      byTask.get(match[1]).add(absolute);
    }
  }
  const extraFile = path.join(root, 'state', 'auto', 'frame-index.json');
  if (fs.existsSync(extraFile)) {
    try {
      const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8'));
      for (const [taskId, refs] of Object.entries(extra.tasks || {})) {
        for (const ref of refs || []) {
          const absolute = path.resolve(root, ref);
          if (!fs.existsSync(absolute)) continue;
          if (!byTask.has(taskId)) byTask.set(taskId, new Set());
          byTask.get(taskId).add(absolute);
        }
      }
    } catch {}
  }
  return byTask;
}

export function findFrames(root, task, frameIndex, limit = 3) {
  const refs = [];
  for (const ref of readQualityFrames(root, task.task_id)) refs.push(ref);
  for (const member of task.members || []) {
    for (const ref of member.frame_refs || member.frames || []) refs.push(path.resolve(root, ref));
  }
  for (const ref of task.evidence_refs || []) {
    if (/\.(png|jpe?g|webp)$/i.test(ref)) refs.push(path.resolve(root, ref));
  }
  for (const ref of frameIndex?.get(task.task_id) || []) refs.push(ref);
  const max = Math.max(1, Math.min(Number(limit) || 3, 20));
  return [...new Set(refs)].filter(ref => fs.existsSync(ref)).slice(0, max);
}

export function selectTasks({ root, matches, scope = 'mike', limit = 20, explicitTasks = null }) {
  const candidateMap = new Map((matches?.results || []).filter(result => result.candidates?.length).map(result => [result.task_id, result]));
  const tasksDir = path.join(root, 'state', 'tasks');
  const ids = [];
  if (explicitTasks?.length) {
    ids.push(...explicitTasks);
  } else {
    const seenSha = new Set();
    for (const file of fs.readdirSync(tasksDir)) {
      if (!file.endsWith('.json')) continue;
      const id = file.slice(0, -5);
      if (!candidateMap.has(id)) continue;
      let task;
      try { task = JSON.parse(fs.readFileSync(path.join(tasksDir, file), 'utf8')); } catch { continue; }
      if (TERMINAL.has(task.status)) continue;
      if (scope === 'mike' && !/Mike Adriano|TrueAnal|AllAnal|AnalOnly|Nympho|Swallowed|PervCity|Evil Angel/i.test(JSON.stringify(task))) continue;
      const sha = String(task.sha1 || '').toUpperCase();
      if (sha) {
        if (seenSha.has(sha)) continue;
        seenSha.add(sha);
      }
      ids.push(id);
    }
    ids.sort();
  }
  return ids.slice(0, limit).map(id => ({ task_id: id, match: candidateMap.get(id) || null }));
}

export function readApproval(root, taskId) {
  const file = path.join(root, 'research', 'items', taskId, 'archive-approval.json');
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function result(task, stage, status, reason, nextAction, resumeCondition, extra = {}) {
  return { task_id: task.task_id, revision: task.revision ?? null, stage, status, reason, next_action: nextAction,
    resume_condition: resumeCondition || null, at_utc: new Date().toISOString(), ...extra };
}

export async function processTask({ root, taskId, match, apply = false, folderId = null,
  visualQuery = null, execute = null, frameIndex = null, candidateLimit = 5, frameLimit = 3,
  mikeOnly = false, mikeUrls = null } = {}) {
  const taskFile = path.join(root, 'state', 'tasks', `${taskId}.json`);
  if (!fs.existsSync(taskFile)) return { task_id: taskId, status: 'skipped', reason: 'task_not_found', next_action: 'refresh_task_state', resume_condition: null };
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  if (TERMINAL.has(task.status)) return result(task, 'select', 'skipped', `terminal_status:${task.status}`, 'none', null);
  let candidates = (match?.candidates || []).filter(item => item?.url);
  if (mikeOnly && mikeUrls) candidates = candidates.filter(item => mikeUrls.has(item.url));
  candidates = candidates.slice(0, Math.max(1, Number(candidateLimit) || 5));
  if (!candidates.length) {
    return result(task, 'catalog', 'needs_candidates',
      mikeOnly ? 'no_mike_cast_candidate' : 'no_catalog_candidate',
      mikeOnly ? 'refresh_mike_cast_index_or_actor_hints' : 'run_catalog_match',
      mikeOnly ? 'a public scene whose official cast includes Mike Adriano' : 'public catalog candidate available');
  }
  const frames = findFrames(root, task, frameIndex, frameLimit);
  if (!frames.length) return result(task, 'frames', 'needs_frames', 'no_local_frames', 'extract_full_frames', 'local frames for this task exist');
  let ranked = [];
  let visual = null;
  let chosen = candidates[0];
  let chosenRank = 1;
  let eligible = null;
  if (typeof visualQuery === 'function') {
    let response;
    try {
      response = await visualQuery({ task, frames, candidate: candidates[0], candidates });
    } catch (error) {
      return result(task, 'visual', 'needs_visual_check', 'visual_query_failed', 'retry_visual_query',
        'visual index and model available', { error: String(error?.message || error).slice(0, 500), candidate_count: candidates.length });
    }
    ranked = (response?.results || []).map((row, index) => {
      const scene = row?.scene || {};
      const base = candidates.find(item => item.url === scene.url) || candidates[index] || candidates[0];
      return { ...row, scene: { ...base, ...scene, url: scene.url || base.url } };
    });
    ranked.sort((left, right) => {
      const leftError = left?.error ? 1 : 0;
      const rightError = right?.error ? 1 : 0;
      if (leftError !== rightError) return leftError - rightError;
      return (Number(right?.score) || 0) - (Number(left?.score) || 0);
    });
    const successes = ranked.filter(row => !row?.error && row?.signals);
    if (!successes.length) {
      return result(task, 'visual', 'needs_visual_check', 'visual_query_failed', 'retry_visual_query',
        'visual index and model available', { candidate_count: candidates.length,
          candidate_errors: ranked.slice(0, 5).map(row => ({ url: row?.scene?.url || null, error: row?.error || 'no_signal' })) });
    }
    eligible = successes.find(row => row.auto_confirm_eligible === true) || null;
    const best = eligible || successes[0];
    chosen = candidates.find(item => item.url === best.scene?.url) || best.scene;
    chosenRank = ranked.indexOf(best) + 1;
    visual = { rank: chosenRank, signals: best.signals, gate: best.gate || null, eligible: Boolean(eligible),
      chosen_url: chosen.url || null, candidates: ranked };
  }
  let proposedName;
  try {
    proposedName = buildArchiveName({
      studio: SITE_NAMES[chosen.site] || chosen.site,
      title: chosen.title,
      performers: chosen.models || [],
      date: parseOfficialDate(chosen.date),
      resolution: resolutionFromTask(task),
      extension: extensionFromTask(task),
    });
  } catch (error) {
    return result(task, 'naming', 'naming_blocked', String(error?.code || 'NAMING_FAILED'), 'manual_naming_review',
      'official title and studio evidence available', { error: String(error?.message || error).slice(0, 500), visual });
  }
  if (visual && !eligible) {
    return result(task, 'visual', 'needs_review', 'visual_not_confirmed', 'manual_visual_review',
      'at least two strong visual signals with no conflict',
      { visual_rank: chosenRank, top_candidates: ranked.slice(0, 5), visual, proposed_name: proposedName,
        candidate_count: candidates.length });
  }
  const visualContext = { visual_rank: chosenRank, top_candidates: ranked.slice(0, 5), visual,
    candidate_count: candidates.length };
  const approval = readApproval(root, taskId);
  if (apply && approval?.status !== 'approved') {
    return result(task, 'approval', 'blocked_approval', 'apply_requires_approved_archive_approval', 'approve_or_withdraw_apply',
      'archive-approval.json status=approved', { ...visualContext, proposed_name: proposedName });
  }
  if (apply && !folderId) {
    return result(task, 'apply', 'blocked_apply_target', 'missing_folder_id', 'provide_folder_id', 'target folder id supplied',
      { ...visualContext, proposed_name: proposedName });
  }
  if (apply && approval?.status === 'approved' && typeof execute === 'function') {
    try {
      const archived = await execute({ taskId, folderId, name: proposedName, approval, task });
      return result(task, 'apply', 'applied', 'archived_and_readback', 'none', null,
        { ...visualContext, proposed_name: proposedName, archive: archived });
    } catch (error) {
      return result(task, 'apply', 'blocked', 'archive_write_failed', 'inspect_archive_transaction',
        'readback or transaction recovery completed',
        { ...visualContext, error: String(error?.message || error).slice(0, 500), proposed_name: proposedName });
    }
  }
  if (approval?.status === 'approved') {
    return result(task, 'approval', 'ready_for_apply', 'approved_but_dry_run', 'run_with_apply', 'user runs --apply',
      { ...visualContext, proposed_name: proposedName, approval_status: approval.status });
  }
  return result(task, 'approval', 'needs_approval', 'archive_approval_missing_or_rejected', 'review_and_approve',
    'archive-approval.json status=approved', { ...visualContext, proposed_name: proposedName,
      approval_status: approval?.status || 'missing' });
}

function bump(counts, status) {
  if (status === 'ready_for_apply') counts.ready_for_apply++;
  else if (status === 'needs_review' || status === 'needs_approval' || status === 'blocked_approval' || status === 'blocked_apply_target') counts.needs_review++;
  else if (status === 'needs_frames') counts.needs_frames++;
  else if (status === 'needs_candidates') counts.needs_candidates++;
  else if (status === 'applied') counts.applied++;
  else if (status === 'skipped') counts.skipped++;
  else counts.blocked++;
  counts.processed++;
}

export async function runAuto({ root, runId, scope = 'mike', limit = 20, explicitTasks = null,
  matches, apply = false, folderId = null, visualQuery = null, execute = null, frameIndex = null,
  candidateLimit = 5, frameLimit = 3, mikeOnly = false, mikeUrls = null,
  simulateKillAfter = null, pauseCheck = null } = {}) {
  let state = loadState(root, runId);
  if (!state) {
    state = newRunState({ runId, scope, options: { limit, apply, until: 'review', candidateLimit } });
    const selected = selectTasks({ root, matches, scope, limit, explicitTasks });
    state.selected_tasks = selected.map(item => item.task_id);
    state.counts.selected = state.selected_tasks.length;
    state._selectedMeta = Object.fromEntries(selected.map(item => [item.task_id, item.match]));
    saveState(root, state);
  }
  const selectedMeta = state._selectedMeta || {};
  while (state.cursor < (state.selected_tasks || []).length) {
    if (state.paused || (typeof pauseCheck === 'function' && pauseCheck())) {
      state.status = 'paused';
      saveState(root, state);
      return state;
    }
    const taskId = state.selected_tasks[state.cursor];
    const processed = await processTask({ root, taskId, match: selectedMeta[taskId] || null, apply, folderId,
      visualQuery, execute, frameIndex, candidateLimit, frameLimit, mikeOnly, mikeUrls });
    state.tasks.push(processed);
    bump(state.counts, processed.status);
    if (processed.status === 'applied') state.cloud_writes += 1;
    state.cursor++;
    saveState(root, state);
    if (Number.isSafeInteger(simulateKillAfter) && state.counts.processed >= simulateKillAfter) {
      state.status = 'interrupted';
      saveState(root, state);
      return state;
    }
  }
  state.status = 'completed';
  saveState(root, state);
  return state;
}
