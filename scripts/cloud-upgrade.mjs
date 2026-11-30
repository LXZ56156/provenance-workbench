#!/usr/bin/env node
/**
 * Batch upgrade workflow for Mike catalog scenes already in the cloud.
 *
 * plan    Search higher-resolution candidates for complete low-res managed files.
 * apply   Add approved candidates, wait for PikPak tasks, then isolate old files.
 *
 * The script talks to the local 8791 catalog explorer for search/add/task APIs
 * and uses the official pikpak CLI for the old-file move. Signed URLs and
 * magnets are never written to the run files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createDownloadsBackend } from './lib/pikpak-downloads.mjs';
import {
  DEFAULT_MAX_HEIGHT, DEFAULT_ROOT_PREFIXES, selectUpgradeTargets,
  classifyCandidate, chooseUpgradeCandidate, candidateSummary, buildPlanMarkdown,
} from './lib/cloud-upgrade.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD_DB = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
const EXPLORER_DB = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const STAMP = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
const ACTIVE_STATUSES = new Set(['queued', 'downloading', 'rename_pending', 'ready']);

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}
function numberArg(name, fallback) {
  const value = Number(arg(name, fallback));
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function rel(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/');
}
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const BASE = String(arg('base', 'http://127.0.0.1:8791')).replace(/\/$/, '');
const API_TIMEOUT = 120_000;

async function api(pathname, { method = 'GET', body = null, timeout = API_TIMEOUT } = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      origin: BASE,
      'sec-fetch-site': 'same-origin',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (!response.ok) {
    const error = new Error(payload?.error || `HTTP_${response.status}`);
    error.status = response.status;
    error.code = payload?.error || `HTTP_${response.status}`;
    error.detail = payload?.detail || null;
    throw error;
  }
  return payload;
}

function isFolder(item) {
  return item?.type === 'folder' || item?.kind === 'drive#folder' || item?.mime_type === 'folder';
}

async function listAll(backend, parent = '') {
  const files = [];
  let token = '';
  const seen = new Set();
  do {
    const page = await backend.list(parent, token);
    if (!page || !Array.isArray(page.files)) throw new Error('INVALID_LIST_RESPONSE');
    files.push(...page.files);
    token = page.next_page_token || '';
    if (token && seen.has(token)) throw new Error('PAGINATION_INVALID');
    if (token) seen.add(token);
  } while (token);
  return files;
}

async function ensureChild(backend, parentId, name) {
  const files = await listAll(backend, parentId);
  const existing = files.find(item => item.name === name);
  if (existing) {
    if (isFolder(existing) || !existing.type) return existing.id;
    throw new Error(`TARGET_NAME_TAKEN:${name}`);
  }
  const created = await backend.mkdir(name, parentId);
  const id = created?.id || created?.file?.id;
  if (id) return id;
  const refreshed = await listAll(backend, parentId);
  const found = refreshed.find(item => item.name === name);
  if (!found) throw new Error(`FOLDER_CREATE_UNCONFIRMED:${name}`);
  return found.id;
}

export async function ensureTrashFolder(backend) {
  let parent = '';
  for (const name of ['_trash', '片库补全', '旧版本']) {
    parent = await ensureChild(backend, parent, name);
  }
  return parent;
}

async function rawFile(backend, id) {
  const raw = await backend.getRaw(id);
  return raw?.file || raw || null;
}

async function fileInFolder(backend, folderId, name) {
  try {
    const files = await listAll(backend, folderId);
    return files.find(item => item.name === name) || null;
  } catch {
    return null;
  }
}

export async function moveOldFile(backend, task, trashFolderId) {
  const old = task.old_file;
  if (!old?.file_id) return { status: 'skipped', reason: 'no_old_file' };
  if (String(task.file_id || '') === old.file_id) return { status: 'skipped', reason: 'same_file' };
  let current = null;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      current = await rawFile(backend, old.file_id);
      break;
    } catch (error) {
      lastError = error;
      if (String(error.code || error.message).includes('FILE_NOT_FOUND')) break;
      await sleep(1500);
    }
  }
  if (!current) {
    const found = await fileInFolder(backend, trashFolderId, old.name);
    if (found) return { status: 'moved', reason: 'already_in_trash', file_id: found.id };
    return { status: 'missing', reason: lastError?.code || 'FILE_NOT_FOUND' };
  }
  if (String(current.parent_id || '') === trashFolderId) {
    return { status: 'moved', reason: 'already_in_trash', file_id: old.file_id };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await backend.moveMany([old.file_id], trashFolderId);
      const confirmed = await rawFile(backend, old.file_id).catch(() => null);
      if (confirmed && String(confirmed.parent_id || '') === trashFolderId) {
        return { status: 'moved', file_id: old.file_id, name: confirmed.name || old.name };
      }
      const found = await fileInFolder(backend, trashFolderId, old.name);
      if (found) return { status: 'moved', file_id: old.file_id, name: found.name || old.name };
      await sleep(1200);
    } catch (error) {
      lastError = error;
      await sleep(1200);
    }
  }
  return { status: 'move_failed', error: lastError?.code || lastError?.message || 'MOVE_UNCONFIRMED' };
}

function loadCloudSnapshot() {
  const db = new DatabaseSync(CLOUD_DB, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'snapshot_at'").get();
    return row?.value || null;
  } finally {
    db.close();
  }
}

async function runPlan() {
  const maxHeight = numberArg('max-height', DEFAULT_MAX_HEIGHT);
  const limit = numberArg('limit', 0);
  const concurrency = Math.max(1, Math.min(4, numberArg('concurrency', 2)));
  const delay = numberArg('delay-ms', 400);
  const runDir = path.resolve(ROOT, arg('run-dir', `runs/cloud-upgrade-${STAMP}`));
  fs.mkdirSync(runDir, { recursive: true });

  const health = await api('/api/health');
  const cloudDb = new DatabaseSync(CLOUD_DB, { readOnly: true });
  const explorerDb = new DatabaseSync(EXPLORER_DB, { readOnly: true });
  let selection;
  try {
    selection = selectUpgradeTargets({ cloudDb, explorerDb, maxHeight, rootPrefixes: DEFAULT_ROOT_PREFIXES });
    const taskRows = cloudDb.prepare('SELECT scene_id, status FROM cloud_tasks').all();
    const activeScenes = new Set(taskRows.filter(row => ACTIVE_STATUSES.has(row.status)).map(row => row.scene_id));
    if (activeScenes.size) {
      selection.skipped.push(...selection.targets.filter(item => activeScenes.has(item.scene_id))
        .map(item => ({ file_id: item.current_file.file_id, reason: 'existing_active_task', path: item.current_file.path, scene_ids: [item.scene_id] })));
      selection.targets = selection.targets.filter(item => !activeScenes.has(item.scene_id));
    }
  } finally {
    cloudDb.close();
    explorerDb.close();
  }

  const targets = limit > 0 ? selection.targets.slice(0, limit) : selection.targets;
  const items = new Array(targets.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, targets.length || 1) }, async () => {
    while (cursor < targets.length) {
      const index = cursor;
      cursor += 1;
      const target = targets[index];
      try {
        const result = await api('/api/cloud/search', {
          method: 'POST', body: { scene_id: target.scene_id, upgrade: true },
        });
        const best = chooseUpgradeCandidate(result.candidates || [], target.current_file.height);
        const candidates = (result.candidates || [])
          .map(candidate => ({ ...candidateSummary(candidate), ...classifyCandidate(candidate, target.current_file.height) }))
          .sort((left, right) => right.resolution - left.resolution || right.size_bytes - left.size_bytes)
          .slice(0, 12);
        items[index] = {
          ...target,
          queries: result.queries || [],
          raw_count: Number(result.raw_count) || 0,
          candidates,
          best_candidate: candidateSummary(best),
          recommendation: best ? 'upgrade' : 'no_higher',
          search_error: null,
        };
      } catch (error) {
        items[index] = {
          ...target,
          queries: [],
          raw_count: 0,
          candidates: [],
          best_candidate: null,
          recommendation: 'search_failed',
          search_error: error.code || error.message || 'SEARCH_FAILED',
        };
      }
      if (delay) await sleep(delay);
    }
  });
  await Promise.all(workers);

  const plan = {
    generated_at: new Date().toISOString(),
    run_dir: rel(runDir),
    cloud_snapshot_at: loadCloudSnapshot(),
    health_cloud_links: health.cloud_links || null,
    max_height: maxHeight,
    roots: DEFAULT_ROOT_PREFIXES,
    items,
    skipped: selection.skipped,
  };
  writeJson(path.join(runDir, 'plan.json'), plan);
  fs.writeFileSync(path.join(runDir, 'plan.md'), buildPlanMarkdown(plan));
  const summary = {
    run_dir: plan.run_dir,
    max_height: maxHeight,
    targets: selection.targets.length,
    planned: items.length,
    upgrade: items.filter(item => item.recommendation === 'upgrade').length,
    no_higher: items.filter(item => item.recommendation === 'no_higher').length,
    search_failed: items.filter(item => item.recommendation === 'search_failed').length,
    skipped: selection.skipped.length,
    plan: `${plan.run_dir}/plan.json`,
    markdown: `${plan.run_dir}/plan.md`,
  };
  writeJson(path.join(runDir, 'summary.json'), summary);
  console.log(JSON.stringify(summary, null, 2));
}

function planTargets(plan, limit) {
  let items = plan.items.filter(item => item.recommendation === 'upgrade' && item.best_candidate?.info_hash);
  const only = String(arg('only', '')).trim();
  if (only) items = items.filter(item => item.scene_id === only);
  return limit > 0 ? items.slice(0, limit) : items;
}

async function runApply() {
  const planPath = path.resolve(ROOT, String(arg('plan', '')));
  if (!arg('plan') || !fs.existsSync(planPath)) throw new Error('--plan <path> required');
  if (!flag('yes')) throw new Error('apply requires --yes after reviewing plan.md');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const runDir = path.dirname(planPath);
  const statePath = path.join(runDir, 'apply-state.json');
  const state = fs.existsSync(statePath)
    ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
    : { plan: rel(planPath), started_at: new Date().toISOString(), tasks: {} };
  const wait = !flag('no-wait');
  const pollSeconds = Math.max(3, numberArg('poll-seconds', 10));
  const timeoutMs = Math.max(60_000, numberArg('timeout-min', 45) * 60_000);
  const limit = numberArg('limit', 0);
  const targets = planTargets(plan, limit);
  const backend = createDownloadsBackend();
  let trashFolderId = null;

  const save = () => {
    state.updated_at = new Date().toISOString();
    writeJson(statePath, state);
  };
  const taskView = (sceneId, fallback = {}) => {
    if (!state.tasks[sceneId]) {
      state.tasks[sceneId] = {
        scene_id: sceneId,
        info_hash: fallback.info_hash || null,
        old_file: fallback.old_file || null,
        task_id: null,
        status: 'pending',
        file_id: null,
        file_name: null,
        error_code: null,
        old_file_move: null,
        updated_at: new Date().toISOString(),
      };
    }
    return state.tasks[sceneId];
  };

  // Add phase: each request is independent; state is persisted after every task.
  for (const item of targets) {
    const existing = state.tasks[item.scene_id];
    if (existing && !['failed', 'add_failed', 'current_changed'].includes(existing.status)) continue;
    const task = taskView(item.scene_id, {
      info_hash: item.best_candidate.info_hash,
      old_file: {
        file_id: item.current_file.file_id,
        name: item.current_file.name,
        path: item.current_file.path,
        height: item.current_file.height,
      },
    });
    // Re-check the live current file before writing the cloud.
    try {
      const live = await api(`/api/cloud/status?ids=${encodeURIComponent(item.scene_id)}`);
      const cloud = live.items?.[0]?.cloud || null;
      const liveFileId = cloud?.file_id || cloud?.file?.id || null;
      if (!liveFileId || liveFileId !== item.current_file.file_id) {
        task.status = 'current_changed';
        task.error_code = 'CURRENT_FILE_CHANGED';
        task.updated_at = new Date().toISOString();
        save();
        continue;
      }
    } catch (error) {
      task.status = 'add_failed';
      task.error_code = error.code || 'STATUS_CHECK_FAILED';
      task.updated_at = new Date().toISOString();
      save();
      continue;
    }
    try {
      const result = await api('/api/cloud/add', {
        method: 'POST', body: {
          scene_id: item.scene_id, info_hash: item.best_candidate.info_hash, upgrade: true,
        },
      });
      task.task_id = result?.task?.task_id || null;
      task.status = result?.task?.status || 'queued';
      task.file_id = result?.task?.file_id || null;
      task.file_name = result?.task?.file_name || null;
      task.error_code = result?.task?.error_code || null;
      task.updated_at = new Date().toISOString();
    } catch (error) {
      task.status = 'add_failed';
      task.error_code = error.code || 'ADD_FAILED';
      task.updated_at = new Date().toISOString();
    }
    save();
  }

  // Poll phase: wait for ready, then move the old file and confirm the move.
  const deadline = Date.now() + timeoutMs;
  while (wait) {
    const pending = Object.values(state.tasks).filter(task => {
      if (['failed', 'add_failed', 'current_changed', 'cancelled'].includes(task.status)) return false;
      if (task.status === 'ready') {
        return !['moved', 'same_file', 'missing', 'skipped'].includes(task.old_file_move?.status);
      }
      return true;
    });
    if (!pending.length) break;
    if (Date.now() > deadline) break;
    for (const task of pending) {
      try {
        const payload = await api(`/api/cloud/task?scene_id=${encodeURIComponent(task.scene_id)}`);
        const remote = payload.task || {};
        task.status = remote.status || task.status;
        task.task_id = remote.task_id || task.task_id;
        task.file_id = remote.file_id || task.file_id;
        task.file_name = remote.file_name || task.file_name;
        task.error_code = remote.error_code || null;
        task.updated_at = new Date().toISOString();
      } catch (error) {
        task.error_code = error.code || 'TASK_POLL_FAILED';
        task.updated_at = new Date().toISOString();
      }
      if (task.status === 'ready' && !task.old_file_move) {
        try {
          trashFolderId = trashFolderId || await ensureTrashFolder(backend);
          task.old_file_move = await moveOldFile(backend, task, trashFolderId);
        } catch (error) {
          task.old_file_move = { status: 'move_failed', error: error.code || error.message || 'TRASH_FOLDER_FAILED' };
        }
        task.updated_at = new Date().toISOString();
      }
      save();
    }
    const remaining = Object.values(state.tasks).some(task => task.status === 'ready'
      ? !['moved', 'same_file', 'missing', 'skipped'].includes(task.old_file_move?.status)
      : !['failed', 'add_failed', 'current_changed', 'cancelled'].includes(task.status));
    if (!remaining) break;
    await sleep(pollSeconds * 1000);
  }

  const tasks = Object.values(state.tasks);
  const summary = {
    plan: rel(planPath),
    state: rel(statePath),
    added: tasks.filter(task => task.task_id).length,
    ready: tasks.filter(task => task.status === 'ready').length,
    failed: tasks.filter(task => ['failed', 'add_failed', 'current_changed'].includes(task.status)).length,
    old_moved: tasks.filter(task => task.old_file_move?.status === 'moved').length,
    old_move_failed: tasks.filter(task => task.old_file_move?.status === 'move_failed').length,
    pending: tasks.filter(task => !['ready', 'failed', 'add_failed', 'current_changed', 'cancelled'].includes(task.status)).length,
    index_refresh: 'pending: stop the 8791 server, then run node scripts/refresh-cloud-links.mjs',
  };
  writeJson(path.join(runDir, 'apply-summary.json'), summary);
  console.log(JSON.stringify(summary, null, 2));
}

async function main() {
  const command = process.argv[2];
  if (command === 'plan') return runPlan();
  if (command === 'apply') return runApply();
  console.error('usage: node scripts/cloud-upgrade.mjs plan|apply [options]');
  process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ error: error.code || 'UPGRADE_FAILED', message: error.message }));
    process.exitCode = 1;
  });
}
