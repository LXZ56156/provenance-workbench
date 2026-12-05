#!/usr/bin/env node
/**
 * Double-click launcher for the My Twitter visual-match batch.
 *
 * Starts the resumable Python batch runner in the background, serves the
 * loopback workbench, and opens the browser. Closing this process stops both.
 */
import './lib/cache-paths.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from './lib/mike-workbench.mjs';
import { startParentWatchdog } from './lib/process-watchdog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}
const runId = arg('run-id', 'twitter-match-current');
const port = Number(arg('port', '8790'));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port');
const outDir = path.join(ROOT, 'runs', runId);
const resultsFile = path.join(outDir, 'results.json');
const stateFile = path.join(outDir, 'batch-state.json');
const logFile = path.join(outDir, 'batch.log');
const url = `http://127.0.0.1:${port}`;

function openBrowser(target) {
  const platform = process.platform;
  if (platform === 'win32') {
    const edgeCandidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
        'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files',
        'Microsoft/Edge/Application/msedge.exe'),
    ];
    const edge = edgeCandidates.find(candidate => fs.existsSync(candidate));
    if (edge) {
      spawn(edge, [target], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      return;
    }
  }
  const command = platform === 'win32' ? 'cmd.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', target] : [target];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
function writeIfMissing(file, value) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`);
}

// If this port is already in use, kill the stale process and take over.
let server = null;
for (let attempt = 0; attempt < 2; attempt++) {
  try {
    server = await createMikeWorkbenchServer({
      root: ROOT, resultsFile, labelsDir: 'data/twitter-match/labels',
      batchStateFile: stateFile, pageTitle: 'My Twitter 视觉匹配', port, host: '127.0.0.1',
      enableRunControls: true,
    });
    break;
  } catch (error) {
    if (error?.code !== 'EADDRINUSE') throw error;
    if (attempt === 0) {
      console.log(`Port ${port} is in use, terminating stale process...`);
      try {
        if (process.platform === 'win32') {
          const { execSync } = await import('node:child_process');
          const netstat = execSync(`netstat -ano -p tcp`, { encoding: 'utf8' });
          for (const line of netstat.split('\n')) {
            if (line.includes(`:${port}`) && line.includes('LISTENING')) {
              const parts = line.trim().split(/\s+/);
              const pid = Number(parts[parts.length - 1]);
              if (pid > 0 && pid !== process.pid) {
                try { process.kill(pid, 'SIGKILL'); } catch {}
              }
            }
          }
        }
      } catch {}
      await new Promise(r => setTimeout(r, 600));
      continue;
    }
    throw new Error(`Port ${port} is in use by another program. Pass --port <port>.`);
  }
}

fs.mkdirSync(outDir, { recursive: true });
writeIfMissing(resultsFile, { schema_version: 1, run_id: runId, cloud_writes: 0, tasks: [] });
writeIfMissing(stateFile, {
  schema_version: 1, run_id: runId, status: 'starting', progress: 0,
  counts: { total: 0, queued: 0, running: 0, done: 0, auto_accept: 0,
    needs_review: 0, abstain: 0, blocked_no_frames: 0, blocked_no_candidates: 0, error: 0 },
  tasks: [], cloud_writes: 0,
});

let batch = null;
let lockAcquired = false;
const lockFile = path.join(outDir, '.batch.lock');
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
if (!flag('no-batch')) {
  let alreadyComplete = false;
  if (!flag('force') && !arg('tasks', null) && fs.existsSync(stateFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const c = existing?.counts || {};
      const total = Number(c.total || 0);
      const done = Number(c.done || 0);
      const queued = Number(c.queued || 0);
      const running = Number(c.running || 0);
      const errors = Number(c.error || 0);
      if (existing?.status === 'complete' && total > 0 && done >= total && queued === 0 && running === 0 && errors === 0) {
        alreadyComplete = true;
        console.log(`Batch already complete (${done}/${total}); serving existing state. Pass --force to recompute.`);
      }
    } catch { /* fallback to normal batch check */ }
  }
  if (!alreadyComplete) {
  try {
    fs.writeFileSync(lockFile, JSON.stringify({
      pid: process.pid, started_at_utc: new Date().toISOString(),
    }), { flag: 'wx' });
    lockAcquired = true;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let lock = {};
    try { lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch {}
    if (processAlive(Number(lock.pid))) {
      console.log(`Batch already running (pid ${lock.pid}); serving existing state only.`);
    } else {
      fs.rmSync(lockFile, { force: true });
      fs.writeFileSync(lockFile, JSON.stringify({
        pid: process.pid, started_at_utc: new Date().toISOString(),
      }), { flag: 'wx' });
      lockAcquired = true;
    }
  }
  }
  if (lockAcquired) {
    const python = path.join(ROOT, '.venv-vision/Scripts/python.exe');
    if (!fs.existsSync(python)) {
      fs.rmSync(lockFile, { force: true });
      throw new Error(`Python venv missing: ${python}`);
    }
    const batchArgs = [path.join(ROOT, 'scripts/twitter-match-batch.py'), '--run-id', runId];
    const fastMode = flag('fast') || process.env.PIKPAK_PRECISION_MAX === '0';
    if (fastMode) batchArgs.push('--fast');
    else batchArgs.push('--precision-max');
    for (const name of ['limit', 'tasks', 'threshold', 'max-frames', 'max-previews',
      'max-candidates', 'new-candidate-limit', 'vlm-backend']) {
      const value = arg(name, null);
      if (value !== null) batchArgs.push(`--${name}`, value);
    }
    if (flag('force')) batchArgs.push('--force');
    if (flag('no-vlm')) batchArgs.push('--no-vlm');
    if (flag('no-rerank')) batchArgs.push('--no-rerank');
    const logHandle = fs.openSync(logFile, 'a');
    fs.writeSync(logHandle, `\n--- launcher ${new Date().toISOString()} ---\n`);
    batch = spawn(python, batchArgs, {
      cwd: ROOT,
      stdio: ['ignore', logHandle, logHandle],
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    fs.closeSync(logHandle);
    fs.writeFileSync(lockFile, JSON.stringify({
      pid: batch.pid, launcher_pid: process.pid, started_at_utc: new Date().toISOString(),
    }));
    batch.on('exit', code => {
      console.log(`[batch] exited with code ${code}; log: ${logFile}`);
      try {
        const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (Number(lock.pid) === Number(batch.pid)) fs.rmSync(lockFile, { force: true });
      } catch {}
      lockAcquired = false;
    });
  }
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try { batch?.kill(); } catch {}
  try { if (lockAcquired) fs.rmSync(lockFile, { force: true }); } catch {}
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 1200).unref();
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
process.on('SIGBREAK', () => stop(0));
startParentWatchdog({ onParentGone: () => stop(0) });

console.log(JSON.stringify({
  workbench: mikeWorkbenchAddress(server),
  results: resultsFile,
  batch_state: stateFile,
  batch_log: logFile,
  batch_started: Boolean(batch),
  cloud_writes: 0,
}, null, 2));
if (!flag('no-open')) openBrowser(url);
