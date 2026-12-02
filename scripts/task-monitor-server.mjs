#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTaskMonitorServer } from './lib/task-monitor.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const port = Number(arg('port', '8793'));
const host = arg('host', '127.0.0.1');
const noOpen = process.argv.includes('--no-open');

const { address } = await startTaskMonitorServer({ root: ROOT, port, host });
console.log(`Task Monitor Workbench listening at ${address}`);

if (!noOpen && process.platform === 'win32') {
  try {
    spawn('cmd', ['/c', 'start', '', address], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {}
}
