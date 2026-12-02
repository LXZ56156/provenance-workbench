#!/usr/bin/env node
/**
 * Provenance Studio Unified Keep-Alive Shell (Port 8789)
 * - Static frontend in apps/studio-shell/public/ (zero inline HTML/JS templates)
 * - Mounts 8790 / 8791 / 8792 / 8793 inside same-origin keep-alive iframes via reverse proxy
 * - Protocol v2: strict origin check, cold-start deep-link queueing, single-point health broadcast
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkServicesStatus,
  ensureWorkspaceServices,
  restartWorkspaceService,
  serveSharedAsset,
} from '../../scripts/lib/workspace-services.mjs';
import { startParentWatchdog } from '../../scripts/lib/process-watchdog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(ROOT, 'apps', 'studio-shell', 'public');
const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : (process.env.STUDIO_SHELL_PORT || 8789));
const HOST = '127.0.0.1';
const ALLOWED_PORTS = new Set([8790, 8791, 8792, 8793]);

function resolveUpstreamPort(logicalPort) {
  const raw = process.env.STUDIO_PORT_MAP;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      const mapped = Number(parsed?.[String(logicalPort)]);
      if (Number.isInteger(mapped) && mapped > 0 && mapped <= 65535) return mapped;
    } catch { /* ignore invalid STUDIO_PORT_MAP */ }
  }
  return logicalPort;
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function localWriteAllowed(req, port) {
  const host = req.headers.host || '';
  if (host && !/^((127\.0\.0\.1|localhost)(:\d+)?)$/i.test(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false;
      if (port && u.port && Number(u.port) !== Number(port)) return false;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none';
}

function readJsonBody(req, limit = 32 * 1024) {
  return new Promise((resolve) => {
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

function serveShellStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!rel || rel.includes('..') || rel.includes('\\')) return false;
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'content-type': STATIC_TYPES[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

export function proxyRequest(req, res, targetPort, restPath) {
  const upstreamPort = resolveUpstreamPort(targetPort);
  const headers = { ...req.headers, host: `127.0.0.1:${upstreamPort}` };
  // Only strip accept-encoding for non-API requests (HTML needs in-flight script injection)
  if (!String(restPath || '').startsWith('/api/')) {
    delete headers['accept-encoding'];
  }
  if (headers.origin) {
    headers.origin = `http://127.0.0.1:${upstreamPort}`;
  }
  if (headers.referer) {
    headers.referer = String(headers.referer).replace(
      /^https?:\/\/[^/]+(?:\/proxy\/\d+)?/,
      `http://127.0.0.1:${upstreamPort}`,
    );
  }
  const isSse = String(req.headers.accept || '').includes('text/event-stream');
  const isApi = String(restPath || '').startsWith('/api/');
  const canRetryGet = req.method === 'GET' && isApi && !isSse;
  let activeProxyReq = null;
  let retryTimer = null;

  res.on('close', () => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (!res.writableEnded && activeProxyReq) activeProxyReq.destroy();
  });

  const attempt = triesLeft => {
    if (res.writableEnded || res.destroyed) return;
    const proxyReq = http.request({
      hostname: '127.0.0.1',
      port: upstreamPort,
      path: restPath || '/',
      method: req.method,
      headers,
    }, proxyRes => {
      const ctype = String(proxyRes.headers['content-type'] || '');
      const isHtml = ctype.includes('text/html');
      const outHeaders = { ...proxyRes.headers };
      delete outHeaders['x-frame-options'];
      delete outHeaders['content-security-policy'];

      if (!isHtml) {
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        proxyRes.pipe(res);
        return;
      }

      const chunks = [];
      proxyRes.on('data', c => chunks.push(c));
      proxyRes.on('end', () => {
        let body = Buffer.concat(chunks).toString('utf8');
        const headInject = `<base href="/proxy/${targetPort}/">\n<script src="/proxy-bridge.js" data-port="${targetPort}"></script>`;
        body = body.replace(/<head[^>]*>/i, m => `${m}\n${headInject}`);
        body = body.replace(/(href|src)=(["'])\/(shared|style\.css|app\.js|favicon\.ico)/g, `$1=$2/proxy/${targetPort}/$3`);
        const buf = Buffer.from(body, 'utf8');
        delete outHeaders['transfer-encoding'];
        outHeaders['content-length'] = String(buf.length);
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        res.end(buf);
      });
    });
    activeProxyReq = proxyReq;

    proxyReq.on('error', () => {
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      if (triesLeft > 0) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          attempt(triesLeft - 1);
        }, 150);
        retryTimer.unref?.();
        return;
      }
      if (isApi) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'UPSTREAM_UNAVAILABLE', port: targetPort }));
        return;
      }
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><body style="background:#09090c;color:#f4f4f6;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:440px;padding:24px"><h2 style="margin:0 0 8px">本地服务 ${targetPort} 尚未启动</h2><p style="color:#9898a6;font-size:13px;line-height:1.6;margin:0 0 18px">可点击下方按钮由 8789 壳层后台拉起 ${targetPort}，或运行「双击启动统一工作台.cmd」后刷新。</p><button id="wakeBtn" style="height:36px;padding:0 16px;border-radius:9px;border:0;background:#f4f4f6;color:#0a0a0c;font-weight:600;cursor:pointer">唤醒 ${targetPort} 并重试</button><p id="wakeMsg" style="color:#9898a6;font-size:12px;margin-top:12px"></p></div><script>try{if(window.parent&&window.parent!==window){window.parent.postMessage({proto:'studio-v2',type:'frame:error',payload:{port:${targetPort}}},location.origin);}}catch{}document.getElementById('wakeBtn').onclick=async function(){this.disabled=true;const m=document.getElementById('wakeMsg');m.textContent='正在后台拉起服务 ${targetPort}…';try{const r=await fetch('/api/ensure-services',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({targets:[${targetPort}]})}).then(x=>x.json());if(r&&r.services&&r.services[${targetPort}]){location.reload();return;}}catch{}m.textContent='自动唤醒超时，请运行「双击启动统一工作台.cmd」后刷新。';this.disabled=false;};</script></body>`);
    });

    if (!isSse) {
      const reqTimeoutMs = isApi ? 180000 : 30000;
      proxyReq.setTimeout(reqTimeoutMs, () => {
        proxyReq.destroy(new Error('Upstream timeout'));
      });
    }
    if (canRetryGet) {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  };

  attempt(canRetryGet ? 1 : 0);
}

export function createStudioShellServer({ port = PORT, host = HOST, root = ROOT } = {}) {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', `http://${host}:${port}`);
    if (req.method === 'GET' && (u.pathname === '/favicon.ico' || u.pathname.startsWith('/shared/'))) {
      if (serveSharedAsset(root, u.pathname, res)) return;
    }
    if (req.method === 'GET' && u.pathname === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, service: 'studio-shell', port: server.address()?.port || port }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/services-status') {
      const services = await checkServicesStatus([8790, 8791, 8792, 8793]);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, services }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/ensure-services') {
      if (!localWriteAllowed(req, server.address()?.port || port)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'local same-origin request required' }));
        return;
      }
      const body = await readJsonBody(req);
      const targets = Array.isArray(body?.targets) && body.targets.length ? body.targets : [8790, 8791, 8792, 8793];
      const services = await ensureWorkspaceServices({ root, targets });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, services }));
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/restart-service') {
      if (!localWriteAllowed(req, server.address()?.port || port)) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'local same-origin request required' }));
        return;
      }
      const body = await readJsonBody(req);
      const result = await restartWorkspaceService({ root, port: Number(body?.port) });
      res.writeHead(result.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === 'GET' && serveShellStatic(u.pathname, res)) {
      return;
    }
    const m = /^\/proxy\/(\d+)(\/.*)?$/.exec(u.pathname);
    if (m) {
      const targetPort = Number(m[1]);
      if (!ALLOWED_PORTS.has(targetPort)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden port');
        return;
      }
      const rest = (m[2] || '/') + u.search;
      proxyRequest(req, res, targetPort, rest);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const server = createStudioShellServer({ port: PORT, host: HOST });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
  startParentWatchdog({ onParentGone: shutdown });
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}/`;
    console.log(`Provenance Studio Keep-Alive Shell running at ${url}`);
    if (process.argv.includes('--open')) {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
  });
}
