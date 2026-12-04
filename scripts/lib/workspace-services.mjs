/**
 * Shared local service health probing and on-demand launcher for the 4 PikPak apps:
 * - 8790: My Twitter 视觉匹配工作台
 * - 8791: Mike 片库检索
 * - 8792: PikPak 网盘管家
 * - 8793: 任务与资源监视器
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { rotateLogIfNeeded, writeJsonAtomic } from './fs-atomic.mjs';
import { inspectListeningPort, isOwnedProcess, killProcessTreeAsync } from './process-watchdog.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_SHARED_DIR = path.join(PROJECT_ROOT, 'apps', 'shared');

export const WORKSPACE_SERVICES = {
  8790: {
    port: 8790,
    name: '8790 工作台',
    scriptRel: path.join('scripts', 'twitter-match-launch.mjs'),
    args: ['--port', '8790', '--no-open', '--no-batch'],
    healthPath: '/api/health',
    matchPatterns: ['twitter-match-launch.mjs'],
  },
  8791: {
    port: 8791,
    name: '8791 片库检索',
    scriptRel: path.join('apps', 'catalog-explorer', 'server.mjs'),
    args: ['--port', '8791', '--auto-sync'],
    healthPath: '/api/health',
    matchPatterns: ['catalog-explorer'],
  },
  8792: {
    port: 8792,
    name: '8792 网盘管家',
    scriptRel: path.join('apps', 'drive-manager', 'server.mjs'),
    args: ['--port', '8792'],
    healthPath: '/api/health',
    matchPatterns: ['drive-manager'],
  },
  8793: {
    port: 8793,
    name: '8793 任务监视器',
    scriptRel: path.join('scripts', 'task-monitor-server.mjs'),
    args: ['--port', '8793', '--no-open'],
    healthPath: '/api/health',
    matchPatterns: ['task-monitor-server.mjs', 'task-monitor'],
  },
};

export function pingLocalPort(port, healthPath = '/api/health', timeoutMs = 1500) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: healthPath, timeout: timeoutMs, agent: false }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(false);
        return;
      }
      if (healthPath !== '/api/health') {
        res.resume();
        resolve(true);
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (buf.length < 4096) buf += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(buf);
          resolve(Boolean(parsed && parsed.ok === true));
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

export async function checkServicesStatus(targets = [8790, 8791, 8792, 8793]) {
  const valid = [...new Set(targets.map(Number))].filter(p => WORKSPACE_SERVICES[p]);
  const results = await Promise.all(valid.map(async port => {
    const cfg = WORKSPACE_SERVICES[port];
    const up = await pingLocalPort(port, cfg.healthPath);
    return [port, up];
  }));
  return Object.fromEntries(results);
}

export async function ensureWorkspaceServices({ root, targets = [8790, 8791, 8792, 8793] } = {}) {
  const valid = [...new Set(targets.map(Number))].filter(p => WORKSPACE_SERVICES[p]);
  const services = {};
  const supervisorPid = process.env.STUDIO_SUPERVISOR_PID || String(process.pid);
  for (const port of valid) {
    const cfg = WORKSPACE_SERVICES[port];
    let up = await pingLocalPort(port, cfg.healthPath);
    const scriptPath = path.join(root, cfg.scriptRel);
    if (!up && fs.existsSync(scriptPath)) {
      const logDir = path.join(root, 'runs', 'workspace-logs');
      fs.mkdirSync(logDir, { recursive: true });
      const logPath = path.join(logDir, `${port}.log`);
      rotateLogIfNeeded(logPath);
      const logFd = fs.openSync(logPath, 'a');
      try {
        const child = spawn(process.execPath, [scriptPath, ...cfg.args], {
          cwd: root,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
          env: { ...process.env, STUDIO_SUPERVISOR_PID: supervisorPid },
        });
        child.unref();
      } finally {
        fs.closeSync(logFd);
      }
      for (let i = 0; i < 24; i += 1) {
        await new Promise(r => setTimeout(r, 250));
        if (await pingLocalPort(port, cfg.healthPath)) {
          up = true;
          break;
        }
      }
    }
    services[port] = up;
  }
  return services;
}

export async function restartWorkspaceService({ root, port } = {}) {
  const p = Number(port);
  const cfg = WORKSPACE_SERVICES[p];
  if (!cfg) return { ok: false, error: 'UNSUPPORTED_PORT', port: p };
  const owners = inspectListeningPort(p);
  const foreign = owners.filter(o => o.cmd && !isOwnedProcess(o, cfg.matchPatterns));
  if (foreign.length) {
    return { ok: false, error: 'PORT_OWNED_BY_FOREIGN_PROCESS', port: p, pids: foreign.map(f => f.pid) };
  }
  if (owners.length) {
    await Promise.all(owners.map(o => killProcessTreeAsync(o.pid)));
    for (let i = 0; i < 16; i += 1) {
      await new Promise(r => setTimeout(r, 150));
      if (!(await pingLocalPort(p, cfg.healthPath, 600))) break;
    }
  }
  const services = await ensureWorkspaceServices({ root, targets: [p] });
  return { ok: Boolean(services[p]), port: p, up: Boolean(services[p]), services };
}

const FAVICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f0a04b"/><stop offset="100%" stop-color="#e35d6a"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#g)"/><text x="16" y="22" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="900" font-size="18" fill="#161006">P</text></svg>';

export function serveSharedAsset(root, pathname, res) {
  if (pathname === '/favicon.ico') {
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400' });
    res.end(FAVICON_SVG);
    return true;
  }
  if (!pathname.startsWith('/shared/')) return false;
  const rel = pathname.replace(/^\/shared\//, '');
  if (!rel || rel.includes('..') || rel.includes('/') || rel.includes('\\')) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('forbidden');
    return true;
  }
  const candidates = [path.join(root, 'apps', 'shared'), DEFAULT_SHARED_DIR];
  let filePath = null;
  for (const dir of candidates) {
    const resolved = path.resolve(dir, rel);
    if (resolved.startsWith(path.resolve(dir) + path.sep) && fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      filePath = resolved;
      break;
    }
  }
  if (!filePath) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return true;
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = ext === '.css' ? 'text/css; charset=utf-8'
    : ext === '.js' ? 'application/javascript; charset=utf-8'
    : 'application/octet-stream';
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

function uiPrefsFile(root) {
  return path.join(root || PROJECT_ROOT, 'data', 'ui-prefs.json');
}

const DEFAULT_PLAYBACK_PREFS = Object.freeze({
  enabled: true,
  player: 'potplayer',
  threads: 6,
  chunk_mb: 4,
  buffer_mb: 256,
});

function normalizePlaybackPrefs(raw, fallback = DEFAULT_PLAYBACK_PREFS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : DEFAULT_PLAYBACK_PREFS;
  const clampInt = (val, min, max, def) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const clampBufferMb = (val, def) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    const rounded = Math.round(n);
    if (rounded === 0) return 0; // 0 = unlimited full-file prefetch
    return Math.max(32, Math.min(1024, rounded));
  };
  const normPlayer = (val, def) => {
    const s = String(val || '').trim().toLowerCase();
    if (s === 'mpv') return 'mpv';
    if (s === 'potplayer') return 'potplayer';
    return def === 'mpv' ? 'mpv' : 'potplayer';
  };
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : (typeof fb.enabled === 'boolean' ? fb.enabled : true),
    player: normPlayer(src.player, fb.player ?? 'potplayer'),
    threads: clampInt(src.threads, 1, 16, fb.threads ?? 6),
    chunk_mb: clampInt(src.chunk_mb, 1, 16, fb.chunk_mb ?? 4),
    buffer_mb: clampBufferMb(src.buffer_mb, fb.buffer_mb ?? 256),
  };
}

export function readUiPrefs(root) {
  try {
    const raw = fs.readFileSync(uiPrefsFile(root), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      theme: parsed?.theme === 'light' ? 'light' : 'dark',
      playback: normalizePlaybackPrefs(parsed?.playback, DEFAULT_PLAYBACK_PREFS),
      updated_at: parsed?.updated_at || null,
    };
  } catch {
    return { theme: 'dark', playback: { ...DEFAULT_PLAYBACK_PREFS }, updated_at: null };
  }
}

export function writeUiPrefs(root, patch = {}) {
  const cur = readUiPrefs(root);
  const next = {
    theme: patch?.theme === 'light' ? 'light' : (patch?.theme === 'dark' ? 'dark' : cur.theme),
    playback: patch?.playback && typeof patch.playback === 'object'
      ? normalizePlaybackPrefs(patch.playback, cur.playback)
      : cur.playback,
    updated_at: new Date().toISOString(),
  };
  try {
    writeJsonAtomic(uiPrefsFile(root), next, 2);
  } catch { /* ignore in read-only or temp test dirs */ }
  return next;
}

export function sendJsonCompressed(req, res, status, payload, { minGzipBytes = 16384, cacheControl = 'no-store' } = {}) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const acceptsGzip = /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
  if (acceptsGzip && raw.length >= minGzipBytes) {
    const gz = zlib.gzipSync(raw, { level: 6 });
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'content-length': String(gz.length),
      vary: 'Accept-Encoding',
      'cache-control': cacheControl,
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(raw.length),
    vary: 'Accept-Encoding',
    'cache-control': cacheControl,
  });
  res.end(raw);
}

export function isLoopbackSameOriginWrite(req, { port = null } = {}) {
  const host = String(req?.headers?.host || '').trim();
  if (host && !/^((127\.0\.0\.1|localhost|\[::1\])(:\d+)?)$/i.test(host)) return false;
  const hostPortMatch = /:(\d+)$/.exec(host);
  const expectedPort = port || (hostPortMatch ? Number(hostPortMatch[1]) : null);
  const origin = req?.headers?.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]') return false;
      if (expectedPort && u.port && Number(u.port) !== Number(expectedPort)) return false;
    } catch {
      return false;
    }
  }
  const site = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

export function handleUiPrefsRequest(root, req, res, pathname, options = {}) {
  if (pathname !== '/api/ui-prefs') return false;
  if (req.method === 'GET') {
    const prefs = readUiPrefs(root);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...prefs }));
    return true;
  }
  if (req.method === 'POST') {
    const allowedByHook = typeof options?.localWriteAllowed === 'function'
      ? Boolean(options.localWriteAllowed(req))
      : true;
    if (!allowedByHook || !isLoopbackSameOriginWrite(req, { port: options?.port ?? null })) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'local same-origin request required' }));
      return true;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16384) req.destroy();
    });
    req.on('end', () => {
      let parsed = {};
      try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = {}; }
      const next = writeUiPrefs(root, parsed);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, ...next }));
    });
    return true;
  }
  return false;
}

const cachedPythonByKey = new Map();

export function resolvePythonExecutable({ requiredModules = [] } = {}) {
  const cacheKey = requiredModules.join(',');
  if (cachedPythonByKey.has(cacheKey)) return cachedPythonByKey.get(cacheKey);
  const candidates = [];
  if (process.env.PYTHON) candidates.push(process.env.PYTHON);
  if (process.env.VISION_PYTHON) candidates.push(process.env.VISION_PYTHON);
  const venvPython = path.join(
    PROJECT_ROOT,
    '.venv-vision',
    process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'),
  );
  candidates.push(venvPython);
  if (process.platform === 'win32') {
    const dirsToScan = [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Python') : '',
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Python') : '',
      'C:\\',
    ].filter(Boolean);
    for (const base of dirsToScan) {
      try {
        const entries = fs.readdirSync(base, { withFileTypes: true })
          .filter(d => d.isDirectory() && /^Python\d+/i.test(d.name))
          .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
        for (const d of entries) {
          candidates.push(path.join(base, d.name, 'python.exe'));
        }
      } catch { /* ignore */ }
    }
    try {
      const whereRes = spawnSync('where.exe', ['python'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      if (whereRes.status === 0 && whereRes.stdout) {
        for (const line of whereRes.stdout.split(/\r?\n/)) {
          const p = line.trim();
          if (p && p.toLowerCase().endsWith('.exe') && !p.toLowerCase().includes('\\windowsapps\\')) {
            candidates.push(p);
          }
        }
      }
    } catch { /* ignore */ }
    candidates.push('python', 'py');
  } else {
    candidates.push('python3', 'python');
  }

  const seen = new Set();
  const validExes = [];
  const checkStmt = requiredModules.length ? `import ${requiredModules.join(', ')}` : 'import sys';
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    const isPath = path.isAbsolute(cand) || cand.includes('\\') || cand.includes('/');
    if (isPath) {
      try {
        const st = fs.statSync(cand);
        if (!st.isFile() || st.size < 20000) continue; // skip 0-byte WindowsApps stub
      } catch { continue; }
    }
    try {
      if (requiredModules.length) {
        const depCheck = spawnSync(cand, ['-c', checkStmt], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
        if (depCheck.status === 0) {
          cachedPythonByKey.set(cacheKey, cand);
          return cand;
        }
      }
      const verCheck = spawnSync(cand, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      if (verCheck.status === 0) {
        if (!requiredModules.length) {
          cachedPythonByKey.set(cacheKey, cand);
          return cand;
        }
        validExes.push(cand);
      }
    } catch { /* try next */ }
  }
  const fallback = validExes[0] || (process.platform === 'win32' ? 'python' : 'python3');
  cachedPythonByKey.set(cacheKey, fallback);
  return fallback;
}
