#!/usr/bin/env node
/**
 * Read-only target frame backfill runner.
 * Extracts missing target frames into persistent data/twitter-match/frames/<TW-xxxx>/
 * and progressively re-links missing paths in runs/twitter-match-current/results.json
 * without touching any verdict, candidate, score, or label (0 cloud writes).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from './lib/fs-atomic.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_FILE = path.join(ROOT, 'runs', 'twitter-match-current', 'results.json');
const FRAMES_ROOT = path.join(ROOT, 'data', 'twitter-match', 'frames');
const RUN_ID = `frames-backfill-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')}`;
const STATE_FILE = path.join(ROOT, 'runs', RUN_ID, 'auto-state.json');
const LOG_FILE = path.join(ROOT, 'runs', RUN_ID, 'backfill.log');

function listTaskPersistentFrames(taskId) {
  const dir = path.join(FRAMES_ROOT, taskId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(n => n.toLowerCase().endsWith('.png'))
    .sort()
    .map(n => `data/twitter-match/frames/${taskId}/${n}`);
}

function syncResultsFramePaths() {
  if (!fs.existsSync(RESULTS_FILE)) return 0;
  const data = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
  let updated = 0;
  for (const tk of data.tasks || []) {
    const existing = (tk.frames || []).filter(f => typeof f === 'string' && fs.existsSync(path.join(ROOT, f)));
    const fresh = listTaskPersistentFrames(tk.task_id);
    if (fresh.length && existing.length < fresh.length) {
      tk.frames = fresh;
      tk.frame_count = fresh.length;
      updated += 1;
    }
    if (Array.isArray(tk.segments) && fresh.length) {
      const parseSec = p => { const m = String(p || '').match(/-(\d+(?:\.\d+)?)s(?:-[a-f0-9]+)?\.png$/i); return m ? Number(m[1]) : null; };
      const withSec = fresh.map(p => ({ p, s: parseSec(p) })).filter(x => x.s != null).sort((a, b) => a.s - b.s);
      for (const seg of tk.segments) {
        const segOk = (seg.frames || []).filter(f => typeof f === 'string' && fs.existsSync(path.join(ROOT, f)));
        if (!segOk.length && Array.isArray(seg.frames) && seg.frames.length && withSec.length) {
          const st = Number(seg.start_seconds ?? 0);
          const en = Number(seg.end_seconds ?? st);
          const inWin = withSec.filter(x => x.s >= st - 1 && x.s <= en + 1);
          const picked = inWin.length ? inWin.slice(0, 4) : [...withSec].sort((a, b) => Math.abs(a.s - (st + en) / 2) - Math.abs(b.s - (st + en) / 2)).slice(0, 1);
          seg.frames = picked.map(x => x.p);
        }
      }
    }
  }
  if (updated > 0) {
    data.frames_backfilled_at_utc = new Date().toISOString();
    writeJsonAtomic(RESULTS_FILE, data, 1);
  }
  return updated;
}

const results = JSON.parse(fs.readFileSync(RESULTS_FILE, 'utf8'));
const missingTaskIds = [];
for (const tk of results.tasks || []) {
  const okCount = (tk.frames || []).filter(f => typeof f === 'string' && fs.existsSync(path.join(ROOT, f))).length;
  const freshCount = listTaskPersistentFrames(tk.task_id).length;
  if (okCount === 0 && freshCount === 0) missingTaskIds.push(tk.task_id);
}

fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
writeJsonAtomic(STATE_FILE, {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  run_id: RUN_ID,
  tasks: missingTaskIds.map(task_id => ({ task_id, status: 'needs_frames' })),
  cloud_writes: 0,
});

const log = msg => {
  const line = `[${new Date().toISOString()}] ${msg}`;
  fs.appendFileSync(LOG_FILE, `${line}\n`);
  console.log(line);
};

log(`Starting target frame backfill: run_id=${RUN_ID}, missing_tasks=${missingTaskIds.length}, out=data/twitter-match/frames/`);
if (!missingTaskIds.length) {
  const synced = syncResultsFramePaths();
  log(`No missing tasks to extract. Synced ${synced} tasks in results.json.`);
  process.exit(0);
}

const child = spawn(process.execPath, [
  path.join(ROOT, 'scripts', 'extract-frames-from-tasks.mjs'),
  '--run-id', RUN_ID,
  '--state', STATE_FILE,
  '--concurrency', '3',
  '--quality',
  '--frames', '8',
  '--keep', '6',
], {
  cwd: ROOT,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PIKPAK_BIN: process.env.PIKPAK_BIN || process.env.PIKPAK_EXE || 'pikpak' },
});

child.stdout.on('data', chunk => fs.appendFileSync(LOG_FILE, chunk));
child.stderr.on('data', chunk => fs.appendFileSync(LOG_FILE, chunk));

const syncTimer = setInterval(() => {
  try {
    const n = syncResultsFramePaths();
    if (n > 0) log(`Progressive sync: updated ${n} tasks in results.json`);
  } catch { /* ignore */ }
}, 15000);

child.on('close', code => {
  clearInterval(syncTimer);
  const n = syncResultsFramePaths();
  log(`Backfill finished: exit_code=${code}, final_synced=${n}`);
  process.exit(code || 0);
});
