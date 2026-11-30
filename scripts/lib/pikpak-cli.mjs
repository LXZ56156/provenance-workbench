import { execFile } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

export const cliPath = process.env.PIKPAK_EXE || (process.platform === 'win32' ? path.join(os.homedir(), '.pikpak', 'pikpak.exe') : 'pikpak');

// Only metadata reads are exposed. Raw output (including signed media URLs) stays in memory.
export function readCli(args, { executable = cliPath, timeout = 30000 } = {}) {
  if (!['ls', 'get', 'version'].includes(args[0])) throw new Error('Unsupported read command');
  return new Promise((resolve, reject) => {
    execFile(executable, args, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' } }, (error, stdout, stderr) => {
      if (error) {
        let code = error.killed ? 'TIMEOUT' : 'CLI_FAILED';
        try { const candidate = JSON.parse(stderr).error?.code; if (/^[A-Z0-9_]+$/.test(candidate)) code = candidate; } catch {}
        const failure = new Error(code); failure.code = code; reject(failure); return;
      }
      if (args[0] === 'version') { resolve(stdout.trim()); return; }
      try { resolve(JSON.parse(stdout)); } catch { const failure = new Error('INVALID_JSON'); failure.code = 'INVALID_JSON'; reject(failure); }
    });
  });
}

export const listPage = (parentId, token, limit) => readCli(['ls', '--raw', '-F', 'json', '-l', String(limit), ...(parentId ? ['-p', parentId] : []), ...(token ? ['-t', token] : [])]);
