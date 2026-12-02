#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTaskMonitorServer } from '../../scripts/lib/task-monitor.mjs';
import { startParentWatchdog } from '../../scripts/lib/process-watchdog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const port = Number(arg('port', process.env.TASK_MONITOR_PORT || '8793'));
const host = arg('host', '127.0.0.1');
const noOpen = process.argv.includes('--no-open');

const { server, address } = await startTaskMonitorServer({ root: ROOT, port, host });
console.log(`Task Monitor Workbench listening at ${address}`);

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1200).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGBREAK', shutdown);
startParentWatchdog({ onParentGone: shutdown });

if (!noOpen && process.platform === 'win32') {
  try {
    spawn('cmd', ['/c', 'start', '', address], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* ignore */ }
}
