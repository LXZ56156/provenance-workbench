/** Checkpointed local state for auto.mjs. No cloud access. */
import fs from 'node:fs';
import path from 'node:path';

function now() { return new Date().toISOString(); }

export function stateDir(root) { return path.join(root, 'state', 'auto'); }
export function statePath(root, runId) { return path.join(stateDir(root), `${runId}.json`); }
export function lockPath(root, runId) { return path.join(stateDir(root), `${runId}.lock`); }

export function newRunState({ runId, scope, options }) {
  return {
    schema_version: 1, run_id: runId, scope, status: 'running', paused: false,
    created_at_utc: now(), updated_at_utc: now(), cursor: 0,
    options, counts: { selected: 0, processed: 0, ready_for_apply: 0, needs_review: 0,
      needs_frames: 0, needs_candidates: 0, blocked: 0, applied: 0, skipped: 0 },
    cloud_writes: 0, tasks: [], last_error: null,
  };
}

export function loadState(root, runId) {
  const file = statePath(root, runId);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function saveState(root, state) {
  fs.mkdirSync(stateDir(root), { recursive: true });
  state.updated_at_utc = now();
  const file = statePath(root, state.run_id);
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, file);
  return state;
}

export function acquireLock(root, runId, { ttlMs = 10 * 60 * 1000 } = {}) {
  fs.mkdirSync(stateDir(root), { recursive: true });
  const file = lockPath(root, runId);
  const payload = { pid: process.pid, acquired_at_utc: now(), expires_at: new Date(Date.now() + ttlMs).toISOString() };
  try {
    fs.writeFileSync(file, JSON.stringify(payload), { flag: 'wx' });
    return { acquired: true, file, payload };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let current = null;
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (current && Date.parse(current.expires_at) > Date.now()) {
      return { acquired: false, owner: current };
    }
    fs.writeFileSync(file, JSON.stringify(payload));
    return { acquired: true, file, payload, stale_owner: current };
  }
}

export function releaseLock(lock) {
  if (!lock?.file) return;
  try { fs.rmSync(lock.file, { force: true }); } catch {}
}
