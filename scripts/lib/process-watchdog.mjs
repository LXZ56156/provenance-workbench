import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './fs-atomic.mjs';

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function startParentWatchdog({
  parentPid = Number(process.env.STUDIO_SUPERVISOR_PID || 0),
  intervalMs = 3000,
  onParentGone = null,
} = {}) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0 || parentPid === process.pid) {
    return { stop() {} };
  }
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    if (!isProcessAlive(parentPid)) {
      stopped = true;
      clearInterval(timer);
      if (typeof onParentGone === 'function') {
        try {
          onParentGone(parentPid);
        } catch {
          process.exit(0);
        }
      } else {
        process.exit(0);
      }
    }
  }, Math.max(500, Number(intervalMs) || 3000));
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export function findListeningPidsByPorts(ports = []) {
  const wanted = new Set(ports.map(Number).filter(p => Number.isSafeInteger(p) && p > 0));
  const result = new Map([...wanted].map(p => [p, []]));
  if (!wanted.size || process.platform !== 'win32') return result;
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 4000 }).stdout || '';
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const cols = line.trim().split(/\s+/);
      if (cols.length < 5) continue;
      const idx = cols[1].lastIndexOf(':');
      if (idx < 0) continue;
      const port = Number(cols[1].slice(idx + 1));
      if (!wanted.has(port)) continue;
      const pid = Number(cols[cols.length - 1]);
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
        const arr = result.get(port);
        if (arr && !arr.includes(pid)) arr.push(pid);
      }
    }
  } catch { /* ignore */ }
  return result;
}

function queryProcessDetailsBatch(pids = []) {
  const unique = [...new Set(pids.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const map = new Map();
  if (!unique.length || process.platform !== 'win32') return map;
  const filter = unique.map(id => `ProcessId=${id}`).join(' OR ');
  const ps = `Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | Select-Object @{N='pid';E={[int]$_.ProcessId}},@{N='name';E={[string]$_.Name}},@{N='cmd';E={[string]$_.CommandLine}} | ConvertTo-Json -Compress -Depth 2`;
  try {
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4500,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      const parsed = JSON.parse(res.stdout.trim());
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        if (item?.pid) map.set(Number(item.pid), { pid: Number(item.pid), name: String(item.name || ''), cmd: String(item.cmd || '') });
      }
    }
  } catch { /* fallback to bare pid */ }
  return map;
}

export function inspectListeningPortsBatch(ports = []) {
  const byPort = findListeningPidsByPorts(ports);
  const allPids = [];
  for (const list of byPort.values()) allPids.push(...list);
  const details = allPids.length ? queryProcessDetailsBatch(allPids) : new Map();
  const out = new Map();
  for (const [port, pids] of byPort.entries()) {
    out.set(port, pids.map(pid => details.get(pid) || { pid, name: '', cmd: '' }));
  }
  return out;
}

export function inspectListeningPort(port) {
  const p = Number(port);
  if (!Number.isSafeInteger(p) || p <= 0) return [];
  return inspectListeningPortsBatch([p]).get(p) || [];
}

export function isOwnedProcess(procInfo, matchPatterns = []) {
  if (!procInfo) return false;
  const cmd = String(procInfo.cmd || '');
  if (!cmd) return false;
  return matchPatterns.some(pat => (pat instanceof RegExp ? pat.test(cmd) : cmd.toLowerCase().includes(String(pat).toLowerCase())));
}

export function killProcessTreeSync(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 3500 });
    } catch { /* already gone */ }
  } else {
    try { process.kill(n, 'SIGTERM'); } catch { /* already gone */ }
  }
}

export function killProcessTreeAsync(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise(resolve => {
      try {
        const killer = spawn('taskkill', ['/PID', String(n), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        const timer = setTimeout(() => { try { killer.kill(); } catch {} resolve(); }, 3000);
        killer.on('exit', () => { clearTimeout(timer); resolve(); });
        killer.on('error', () => { clearTimeout(timer); resolve(); });
      } catch {
        resolve();
      }
    });
  }
  try { process.kill(n, 'SIGTERM'); } catch { /* already gone */ }
  return Promise.resolve();
}

export function supervisorManifestPath(root) {
  return path.join(root, 'runs', '.workspace-supervisor.json');
}

export function readSupervisorManifest(root) {
  try {
    return JSON.parse(fs.readFileSync(supervisorManifestPath(root), 'utf8'));
  } catch {
    return null;
  }
}

export function writeSupervisorManifest(root, manifest) {
  try {
    writeJsonAtomic(supervisorManifestPath(root), manifest, 2);
  } catch { /* best effort */ }
}
