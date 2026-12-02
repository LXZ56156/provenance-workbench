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
    execFile(executable, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' },
    }, (error, stdout, stderr) => {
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

let activeLoginState = {
  child: null,
  method: null,
  startedAt: 0,
  finishedAt: 0,
  lastError: null,
  verificationUrl: null,
  deviceCode: null,
};

function isLoginRunning() {
  return Boolean(activeLoginState.child && activeLoginState.child.exitCode === null && !activeLoginState.child.killed);
}

export function parseDeviceLoginOutput(text) {
  const s = String(text || '');
  const urlMatch = s.match(/https?:\/\/[^\s"'<>]+/i);
  const codeMatch = s.match(/(?:code|设备码|验证码)[:：\s]+([A-Z0-9]{4,12}(?:-[A-Z0-9]{3,8})?)/i)
    || s.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  return {
    verification_url: urlMatch ? urlMatch[0].replace(/[.,;)]+$/, '') : null,
    device_code: codeMatch ? codeMatch[1] : null,
  };
}

function stopActiveLoginChild() {
  if (isLoginRunning()) {
    try { activeLoginState.child.kill(); } catch { /* ignore */ }
  }
  activeLoginState = {
    child: null,
    method: null,
    startedAt: 0,
    finishedAt: Date.now(),
    lastError: null,
    verificationUrl: null,
    deviceCode: null,
  };
}

let authStatusCache = { at: 0, executable: null, value: null };
const AUTH_CACHE_TTL_MS = 30000;

export function clearPikPakAuthCache() {
  authStatusCache = { at: 0, executable: null, value: null };
}

export function checkPikPakAuth({ executable = cliPath, timeout = 15000, fresh = false } = {}) {
  const runningNow = isLoginRunning();
  if (!fresh && !runningNow && authStatusCache.value && authStatusCache.executable === executable
      && (Date.now() - authStatusCache.at) < AUTH_CACHE_TTL_MS) {
    return Promise.resolve({ ...authStatusCache.value, cached: true });
  }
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
      const running = isLoginRunning();
      if (loggedIn && running) stopActiveLoginChild();
      const result = {
        logged_in: loggedIn,
        account: parsed?.email || parsed?.username || parsed?.name || null,
        name: parsed?.name || null,
        vip: parsed?.vip ? { type: parsed.vip.type || null, status: parsed.vip.status || null, expire_time: parsed.vip.expire_time || null } : null,
        storage: parsed?.storage ? { total: parsed.storage.total || null, used: parsed.storage.used || null, in_trash: parsed.storage.in_trash || null } : null,
        login_in_progress: loggedIn ? false : running,
        login_method: (!loggedIn && running) ? activeLoginState.method : null,
        verification_url: (!loggedIn && running) ? activeLoginState.verificationUrl : null,
        device_code: (!loggedIn && running) ? activeLoginState.deviceCode : null,
        error: error && !parsed ? (error.killed ? 'TIMEOUT' : 'CLI_FAILED') : null,
      };
      if (!result.login_in_progress && !result.error) {
        authStatusCache = { at: Date.now(), executable, value: result };
      }
      resolve(result);
    });
  });
}

export async function startPikPakAuthLogin({ executable = cliPath, method = 'browser', force = false } = {}) {
  clearPikPakAuthCache();
  const status = await checkPikPakAuth({ executable, fresh: true });
  if (status.logged_in) {
    return {
      ok: true,
      logged_in: true,
      already_logged_in: true,
      login_in_progress: false,
      account: status.account,
      name: status.name,
      storage: status.storage,
    };
  }
  const safeMethod = method === 'device' ? 'device' : 'browser';
  if (isLoginRunning()) {
    if (!force && activeLoginState.method === safeMethod) {
      return {
        ok: true,
        logged_in: false,
        started: false,
        in_progress: true,
        login_in_progress: true,
        method: safeMethod,
        verification_url: activeLoginState.verificationUrl,
        device_code: activeLoginState.deviceCode,
        message: safeMethod === 'device'
          ? 'PikPak 设备码授权已在进行中，请在浏览器打开下方链接并输入设备码完成登录。'
          : 'PikPak 浏览器授权已在进行中，请在浏览器完成登录后返回。',
      };
    }
    stopActiveLoginChild();
  }

  const isDevice = safeMethod === 'device';
  const child = spawn(executable, ['auth', 'login', '-m', safeMethod], {
    detached: !isDevice,
    stdio: isDevice ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    windowsHide: true,
    env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' },
  });
  activeLoginState = {
    child,
    method: safeMethod,
    startedAt: Date.now(),
    finishedAt: 0,
    lastError: null,
    verificationUrl: null,
    deviceCode: null,
  };
  let outputBuf = '';
  const captureChunk = chunk => {
    outputBuf += String(chunk || '');
    if (outputBuf.length > 8192) outputBuf = outputBuf.slice(-8192);
    const parsed = parseDeviceLoginOutput(outputBuf);
    if (parsed.verification_url) activeLoginState.verificationUrl = parsed.verification_url;
    if (parsed.device_code) activeLoginState.deviceCode = parsed.device_code;
  };
  if (isDevice) {
    child.stdout?.on('data', captureChunk);
    child.stderr?.on('data', captureChunk);
  }
  child.on('error', err => {
    activeLoginState.lastError = String(err?.message || err);
    activeLoginState.finishedAt = Date.now();
  });
  child.on('exit', () => {
    activeLoginState.finishedAt = Date.now();
  });
  if (!isDevice) child.unref();

  if (isDevice) {
    // Wait briefly (up to 1.8s) for CLI to emit verification_url and device_code
    for (let i = 0; i < 18; i += 1) {
      if (activeLoginState.verificationUrl && activeLoginState.deviceCode) break;
      if (child.exitCode !== null) break;
      await new Promise(r => setTimeout(r, 100));
    }
  }

  return {
    ok: true,
    logged_in: false,
    started: true,
    in_progress: true,
    login_in_progress: isLoginRunning(),
    method: safeMethod,
    verification_url: activeLoginState.verificationUrl,
    device_code: activeLoginState.deviceCode,
    message: isDevice
      ? '已启动 PikPak 设备码授权：请打开授权链接并输入设备码完成登录，完成后将自动检测并重试。'
      : '已自动拉起浏览器发起 PikPak OAuth 登录，请在浏览器完成授权，完成后将自动重试。',
  };
}

function readSmallJsonBody(req, limit = 8192) {
  return new Promise(resolve => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) { req.destroy(); resolve({}); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

export async function handlePikPakAuthRoutes(req, res, pathname, {
  localWriteAllowed,
  executable = cliPath,
  checkAuth = checkPikPakAuth,
  startLogin = startPikPakAuthLogin,
} = {}) {
  if (req.method === 'GET' && pathname === '/api/pikpak-auth/status') {
    let fresh = false;
    try { fresh = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('fresh') === '1'; } catch {}
    const status = await checkAuth({ executable, fresh });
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
      const body = await readSmallJsonBody(req);
      const method = body?.method === 'device' ? 'device' : 'browser';
      const force = Boolean(body?.force);
      const result = await startLogin({ executable, method, force });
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
