#!/usr/bin/env node
/**
 * Provenance Studio Unified Keep-Alive Shell (Port 8789)
 * - Mounts 8790 / 8791 / 8792 inside same-origin keep-alive iframes via reverse proxy
 * - 0ms instant switching, 100% memory-level state preservation (scroll, drafts, modals, cache)
 * - Full URL/Request fetch rewriting, Origin/Referer normalization, zero-404 Image.src interception
 * - Zero external dependencies; works on Node 18/20/22+
 */
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { checkServicesStatus, ensureWorkspaceServices, serveSharedAsset } from '../../scripts/lib/workspace-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : (process.env.STUDIO_SHELL_PORT || 8789));
const HOST = '127.0.0.1';
const ALLOWED_PORTS = new Set([8790, 8791, 8792, 8793]);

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

const SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Provenance Studio — 统一保活工作台</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; overflow: hidden; background: #0a0a0c; color: #f4f4f6; font-family: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
  .stage { position: relative; width: 100%; height: 100%; }
  iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; display: none; background: #0a0a0c; }
  iframe.active { display: block; }
  .boot-msg {
    position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
    color: #9898a6; font-size: 13px; pointer-events: none;
  }
  .boot-msg[hidden] { display: none; }
</style>
</head>
<body>
<div class="stage" id="stage">
  <div class="boot-msg" id="bootMsg">正在连接本地四端工作台服务 (8790 / 8791 / 8792 / 8793)…</div>
</div>
<script>
(() => {
  const stage = document.getElementById('stage');
  const bootMsg = document.getElementById('bootMsg');
  const frames = {};
  const frameErrored = {};
  const bgTasks = {};
  const returnContexts = {};
  let activePort = Number(new URLSearchParams(location.search).get('app')) || 8790;

  function pushReturnCrumb(port) {
    const f = frames[port];
    if (!f) return;
    try { f.contentWindow?.postMessage({ type: 'v12-return-crumb', ctx: returnContexts[port] || null }, '*'); } catch {}
  }

  function broadcastBgTasks() {
    const now = Date.now();
    const list = Object.values(bgTasks).filter(t => {
      if (!t || t.status === 'idle') return false;
      const age = now - (t.updatedAt || 0);
      return t.status === 'running' ? age < 90000 : age < 18000;
    });
    for (const el of Object.values(frames)) {
      try { el.contentWindow?.postMessage({ type: 'v11-bg-tasks-sync', tasks: list }, '*'); } catch {}
    }
  }
  if (![8790, 8791, 8792, 8793].includes(activePort)) activePort = 8790;

  function focusActiveFrame(port) {
    requestAnimationFrame(() => {
      try { frames[port]?.contentWindow?.focus(); } catch {}
    });
  }

  function ensureFrame(port, targetUrl = '') {
    let f = frames[port];
    const cleanRel = targetUrl
      ? targetUrl.replace(/^https?:\\/\\/127\\.0\\.0\\.1:\\d+/, '').replace(/^\\/proxy\\/\\d+/, '')
      : '/';
    const desiredPath = '/proxy/' + port + (cleanRel.startsWith('/') ? cleanRel : '/' + cleanRel);
    if (!f) {
      f = document.createElement('iframe');
      f.id = 'studio-frame-' + port;
      f.title = 'Studio App ' + port;
      f.src = desiredPath;
      f.addEventListener('load', () => {
        bootMsg.hidden = true;
        if (activePort === port) focusActiveFrame(port);
        setTimeout(() => { broadcastBgTasks(); pushReturnCrumb(port); }, 120);
      });
      stage.appendChild(f);
      frames[port] = f;
    } else if (frameErrored[port]) {
      delete frameErrored[port];
      f.src = desiredPath;
    } else if (targetUrl && targetUrl.includes('?')) {
      try {
        f.contentWindow?.postMessage({ type: 'v9-deep-link', url: targetUrl }, '*');
      } catch {
        f.src = desiredPath;
      }
    }
    return f;
  }

  function switchPort(port, targetUrl = '', fromContext = null) {
    const p = Number(port);
    if (![8790, 8791, 8792, 8793].includes(p)) return;
    if (fromContext && fromContext.port && fromContext.port !== p) {
      returnContexts[p] = fromContext;
    } else if (returnContexts[p] && !targetUrl) {
      delete returnContexts[p];
    }
    activePort = p;
    ensureFrame(p, targetUrl);
    for (const [k, el] of Object.entries(frames)) {
      el.classList.toggle('active', Number(k) === p);
    }
    pushReturnCrumb(p);
    try {
      const u = new URL(location.href);
      u.searchParams.set('app', String(p));
      history.replaceState(null, '', u);
    } catch {}
    focusActiveFrame(p);
  }

  window.addEventListener('message', ev => {
    const d = ev.data || {};
    if (d.type === 'v12-frame-error' && d.port) {
      frameErrored[Number(d.port)] = true;
    } else if (d.type === 'v9-switch-port' && d.port) {
      switchPort(d.port, d.url || '', d.fromContext || null);
    } else if (d.type === 'v12-return-back' && d.port) {
      delete returnContexts[activePort];
      pushReturnCrumb(activePort);
      switchPort(d.port, '');
    } else if (d.type === 'v9-theme-changed' && d.theme) {
      for (const el of Object.values(frames)) {
        try { el.contentWindow?.postMessage({ type: 'v9-set-theme', theme: d.theme }, '*'); } catch {}
      }
    } else if (d.type === 'v11-bg-task' && d.task && d.task.id) {
      const t = { ...d.task, updatedAt: Date.now() };
      if (t.status === 'idle' || t.clear) delete bgTasks[t.id];
      else bgTasks[t.id] = t;
      broadcastBgTasks();
      if (t.status && t.status !== 'running' && t.status !== 'idle') {
        const stamp = t.updatedAt;
        setTimeout(() => {
          if (bgTasks[t.id] && bgTasks[t.id].updatedAt === stamp && bgTasks[t.id].status !== 'running') {
            delete bgTasks[t.id];
            broadcastBgTasks();
          }
        }, 16500);
      }
    }
  });

  switchPort(activePort);
})();
</script>
</body>
</html>`;

function buildProxyPatchScript(targetPort) {
  return `<script>
(() => {
  const PREFIX = '/proxy/${targetPort}';
  window.__STUDIO_PROXY_PREFIX__ = PREFIX;
  const rewritePath = raw => {
    if (typeof raw !== 'string') return raw;
    if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/proxy/')) {
      return PREFIX + raw;
    }
    return raw;
  };
  const rewriteUrlInput = input => {
    if (typeof input === 'string') return rewritePath(input);
    if (input instanceof URL) {
      if (input.origin === location.origin && !input.pathname.startsWith('/proxy/')) {
        return new URL(PREFIX + input.pathname + input.search + input.hash, location.origin);
      }
      return input;
    }
    if (typeof Request !== 'undefined' && input instanceof Request) {
      try {
        const u = new URL(input.url);
        if (u.origin === location.origin && !u.pathname.startsWith('/proxy/')) {
          return new Request(PREFIX + u.pathname + u.search + u.hash, input);
        }
      } catch {}
    }
    return input;
  };

  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => origFetch(rewriteUrlInput(input), init);

  // Early capture-phase interceptor: guarantees cross-app links NEVER escape 8789 shell even before ui-kit/app.js loads
  document.addEventListener('click', e => {
    const link = e.target && e.target.closest ? e.target.closest('a[data-svc-port]') : null;
    if (!link) return;
    const port = Number(link.dataset.svcPort);
    if (!port || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
    if (window.parent && window.parent !== window) {
      e.preventDefault();
      e.stopPropagation();
      const hrefVal = link.getAttribute('href') || link.href || '';
      let fromContext = null;
      if (hrefVal.includes('?') && ${targetPort} !== port) {
        const names = { 8790: '8790 工作台', 8791: '8791 片库', 8792: '8792 网盘', 8793: '8793 任务监视' };
        let detail = '';
        try {
          if (${targetPort} === 8790 && typeof window.getWorkbench === 'function') {
            const tid = window.getWorkbench()?.current?.task_id;
            if (tid) detail = ' · ' + tid;
          } else if (${targetPort} === 8791) {
            const mt = document.getElementById('modalTitle')?.textContent?.trim();
            if (mt) detail = ' · ' + mt.slice(0, 18);
          }
        } catch {}
        fromContext = { port: ${targetPort}, label: '返回 ' + (names[${targetPort}] || ${targetPort}) + detail };
      }
      window.parent.postMessage({ type: 'v9-switch-port', port, url: hrefVal, fromContext }, '*');
    }
  }, true);

  // Intercept HTMLImageElement.prototype.src & setAttribute before network dispatch (zero 404s)
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (srcDesc && srcDesc.set && srcDesc.get) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      enumerable: true,
      get() { return srcDesc.get.call(this); },
      set(val) { srcDesc.set.call(this, rewritePath(String(val ?? ''))); },
    });
  }
  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    if (typeof name === 'string' && name.toLowerCase() === 'src' && this.tagName === 'IMG') {
      return origSetAttr.call(this, name, rewritePath(String(value ?? '')));
    }
    return origSetAttr.call(this, name, value);
  };
  // Rewrite any server-rendered or innerHTML-inserted img tags on microtask without full-tree thrashing
  const fixImgs = root => {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    root.querySelectorAll('img[src^="/api/"],img[src^="/media/"]').forEach(im => {
      const s = im.getAttribute('src');
      if (s && !s.startsWith('/proxy/')) origSetAttr.call(im, 'src', PREFIX + s);
    });
  };
  new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IMG') {
          const s = n.getAttribute('src');
          if (s && (s.startsWith('/api/') || s.startsWith('/media/')) && !s.startsWith('/proxy/')) {
            origSetAttr.call(n, 'src', PREFIX + s);
          }
        } else {
          fixImgs(n);
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
</script>`;
}

export function proxyRequest(req, res, targetPort, restPath) {
  const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
  delete headers['accept-encoding'];
  if (headers.origin) {
    headers.origin = `http://127.0.0.1:${targetPort}`;
  }
  if (headers.referer) {
    headers.referer = String(headers.referer).replace(
      /^https?:\/\/[^/]+(?:\/proxy\/\d+)?/,
      `http://127.0.0.1:${targetPort}`,
    );
  }
  const proxyReq = http.request({
    hostname: '127.0.0.1',
    port: targetPort,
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
      const baseTag = `<base href="/proxy/${targetPort}/">`;
      const patchScript = buildProxyPatchScript(targetPort);
      body = body.replace(/<head[^>]*>/i, m => `${m}\n${baseTag}\n${patchScript}`);
      body = body.replace(/(href|src)="\/(shared|style\.css|app\.js)/g, `$1="/proxy/${targetPort}/$2`);
      const buf = Buffer.from(body, 'utf8');
      delete outHeaders['transfer-encoding'];
      outHeaders['content-length'] = String(buf.length);
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      res.end(buf);
    });
  });

  proxyReq.on('error', () => {
    if (res.headersSent) return;
    const isApi = String(restPath || '').startsWith('/api/');
    if (isApi) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'UPSTREAM_UNAVAILABLE', port: targetPort }));
      return;
    }
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><body style="background:#0a0a0c;color:#f4f4f6;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:440px;padding:24px"><h2 style="margin:0 0 8px">本地服务 ${targetPort} 尚未启动</h2><p style="color:#9898a6;font-size:13px;line-height:1.6;margin:0 0 18px">可点击下方按钮由 8789 壳层后台拉起 ${targetPort}，或运行「一键启动全部功能.cmd」后刷新。</p><button id="wakeBtn" style="height:36px;padding:0 16px;border-radius:9px;border:0;background:#f4f4f6;color:#0a0a0c;font-weight:600;cursor:pointer">唤醒 ${targetPort} 并重试</button><p id="wakeMsg" style="color:#9898a6;font-size:12px;margin-top:12px"></p></div><script>try{window.parent&&window.parent!==window&&window.parent.postMessage({type:'v12-frame-error',port:${targetPort}},'*');}catch{}document.getElementById('wakeBtn').onclick=async function(){this.disabled=true;const m=document.getElementById('wakeMsg');m.textContent='正在后台拉起服务 ${targetPort}…';try{const r=await fetch('/api/ensure-services',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({targets:[${targetPort}]})}).then(x=>x.json());if(r&&r.services&&r.services[${targetPort}]){location.reload();return;}}catch{}m.textContent='自动唤醒超时，请运行「一键启动全部功能.cmd」后刷新。';this.disabled=false;};</script></body>`);
  });

  const reqTimeoutMs = String(restPath || '').startsWith('/api/') ? 180000 : 30000;
  proxyReq.setTimeout(reqTimeoutMs, () => {
    proxyReq.destroy(new Error('Upstream timeout'));
  });
  res.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy();
  });
  req.pipe(proxyReq);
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
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(SHELL_HTML);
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
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}/`;
    console.log(`Provenance Studio Keep-Alive Shell running at ${url}`);
    if (process.argv.includes('--open')) {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    }
  });
}
