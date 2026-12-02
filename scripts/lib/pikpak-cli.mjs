import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

export const cliPath = process.env.PIKPAK_EXE || (process.platform === 'win32' ? path.join(os.homedir(), '.pikpak', 'pikpak.exe') : 'pikpak');

export const AUTH_ERROR_CODES = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED', 'TOKEN_EXPIRED']);

export function isAuthError(err) {
  if (!err) return false;
  if (AUTH_ERROR_CODES.has(err.code)) return true;
  return /\b(UNAUTHENTICATED|UNAUTHORIZED|TOKEN_EXPIRED)\b/i.test(String(err.message || err));
}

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

let activeLoginState = { child: null, startedAt: 0, finishedAt: 0, lastError: null };

function isLoginRunning() {
  return Boolean(activeLoginState.child && activeLoginState.child.exitCode === null && !activeLoginState.child.killed);
}

export function checkPikPakAuth({ executable = cliPath, timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(executable, ['auth', 'status', '-F', 'json'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' },
    }, (error, stdout, stderr) => {
      const rawText = String(stdout || '').trim() || String(stderr || '').trim();
      let parsed = null;
      try { parsed = rawText ? JSON.parse(rawText) : null; } catch { parsed = null; }
      const loggedIn = Boolean(parsed?.logged_in === true && !error);
      resolve({
        logged_in: loggedIn,
        account: parsed?.email || parsed?.username || parsed?.name || null,
        login_in_progress: isLoginRunning(),
        error: error && !parsed ? (error.killed ? 'TIMEOUT' : 'CLI_FAILED') : null,
      });
    });
  });
}

export async function startPikPakAuthLogin({ executable = cliPath, method = 'browser' } = {}) {
  const status = await checkPikPakAuth({ executable });
  if (status.logged_in) {
    return { ok: true, logged_in: true, already_logged_in: true, login_in_progress: false, account: status.account };
  }
  if (isLoginRunning()) {
    return {
      ok: true,
      logged_in: false,
      started: false,
      in_progress: true,
      login_in_progress: true,
      method: 'browser',
      message: 'PikPak 浏览器授权已在进行中，请在浏览器完成登录后返回。',
    };
  }
  const safeMethod = method === 'device' ? 'device' : 'browser';
  const child = spawn(executable, ['auth', 'login', '-m', safeMethod], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' },
  });
  activeLoginState = { child, startedAt: Date.now(), finishedAt: 0, lastError: null };
  child.on('error', err => {
    activeLoginState.lastError = String(err?.message || err);
    activeLoginState.finishedAt = Date.now();
  });
  child.on('exit', () => {
    activeLoginState.finishedAt = Date.now();
  });
  child.unref();
  return {
    ok: true,
    logged_in: false,
    started: true,
    in_progress: true,
    login_in_progress: true,
    method: safeMethod,
    message: '已自动拉起浏览器发起 PikPak OAuth 登录，请在浏览器完成授权，完成后将自动重试。',
  };
}

export async function handlePikPakAuthRoutes(req, res, pathname, {
  localWriteAllowed,
  executable = cliPath,
  checkAuth = checkPikPakAuth,
  startLogin = startPikPakAuthLogin,
} = {}) {
  if (req.method === 'GET' && pathname === '/api/pikpak-auth/status') {
    const status = await checkAuth({ executable });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...status }));
    return true;
  }
  if (req.method === 'POST' && pathname === '/api/pikpak-auth/login') {
    if (typeof localWriteAllowed === 'function' && !localWriteAllowed(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'local same-origin request required' }));
      return true;
    }
    try {
      const result = await startLogin({ executable, method: 'browser' });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
    }
    return true;
  }
  return false;
}
