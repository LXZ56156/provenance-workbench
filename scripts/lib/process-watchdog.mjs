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

export function inspectListeningPort(port) {
  const p = Number(port);
  if (!Number.isSafeInteger(p) || p <= 0) return [];
  if (process.platform === 'win32') {
    const ps = [
      `$conns = Get-NetTCPConnection -LocalPort ${p} -State Listen -ErrorAction SilentlyContinue;`,
      `$pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique);`,
      `$out = @();`,
      `foreach ($id in $pids) {`,
      `  if ($id -le 0) { continue }`,
      `  $pr = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue;`,
      `  $out += [pscustomobject]@{ pid = [int]$id; name = if ($pr) { [string]$pr.Name } else { '' }; cmd = if ($pr) { [string]$pr.CommandLine } else { '' } };`,
      `}`,
      `$out | ConvertTo-Json -Compress -Depth 2`,
    ].join(' ');
    try {
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4500,
      });
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        const parsed = JSON.parse(res.stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        return list.filter(x => Number.isSafeInteger(Number(x?.pid)) && Number(x.pid) > 0 && Number(x.pid) !== process.pid);
      }
    } catch { /* fall through to netstat */ }

    try {
      const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, timeout: 4000 }).stdout || '';
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        if (!line.includes('LISTENING')) continue;
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 5 && cols[1].endsWith(`:${p}`)) {
          const pid = Number(cols[cols.length - 1]);
          if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
        }
      }
      return [...pids].map(pid => ({ pid, name: '', cmd: '' }));
    } catch {
      return [];
    }
  }
  return [];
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
