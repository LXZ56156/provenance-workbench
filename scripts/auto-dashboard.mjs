#!/usr/bin/env node
/** Loopback-only dashboard for auto.mjs. */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDashboardServer, dashboardAddress } from './lib/auto-dashboard.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const runId = arg('run-id', null);
if (!runId) throw new Error('--run-id is required');
const port = Number(arg('port', '8787'));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port');

function continueRun() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts/auto.mjs'), 'run', '--run-id', runId,
      '--scope', 'mike', '--until', 'review', '--limit', '20'], { cwd: ROOT, windowsHide: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`auto run exited ${code}`)));
  });
}

const server = await createDashboardServer({ root: ROOT, runId, autoRunner: continueRun, port });
console.log(JSON.stringify({ dashboard: dashboardAddress(server), run_id: runId }));
