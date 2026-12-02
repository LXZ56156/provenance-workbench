(() => {
  'use strict';
  const PROTO = 'studio-v2';
  const ORIGIN = window.location.origin;
  const VALID_PORTS = [8790, 8791, 8792, 8793];
  const stage = document.getElementById('stage');
  const bootMsg = document.getElementById('bootMsg');

  const frames = {};
  const frameReady = {};
  const frameErrored = {};
  const pendingDeepLinks = {};
  const bgTasks = {};
  const returnContexts = {};
  let latestServices = { 8790: null, 8791: null, 8792: null, 8793: null };
  let currentTheme = (() => {
    try { return localStorage.getItem('pikpak-v7-theme') === 'light' ? 'light' : 'dark'; } catch { return 'dark'; }
  })();
  document.documentElement.dataset.theme = currentTheme;

  let activePort = Number(new URLSearchParams(location.search).get('app')) || 8790;
  if (!VALID_PORTS.includes(activePort)) activePort = 8790;

  function postToFrame(port, msg) {
    const f = frames[port];
    if (!f || !f.contentWindow) return;
    try { f.contentWindow.postMessage(msg, ORIGIN); } catch { /* ignore */ }
  }

  function broadcastAll(msg) {
    for (const p of Object.keys(frames)) postToFrame(Number(p), msg);
  }

  function pushReturnCrumb(port) {
    const ctx = returnContexts[port] || null;
    postToFrame(port, { proto: PROTO, type: 'nav:return-crumb', payload: { ctx } });
    // Legacy alias for any older listener
    postToFrame(port, { type: 'v12-return-crumb', ctx });
  }

  function getActiveBgTasks() {
    const now = Date.now();
    return Object.values(bgTasks).filter(t => {
      if (!t || t.status === 'idle') return false;
      const age = now - (t.updatedAt || 0);
      return t.status === 'running' ? age < 90000 : age < 18000;
    });
  }

  function broadcastBgTasks() {
    const tasks = getActiveBgTasks();
    broadcastAll({ proto: PROTO, type: 'bgtask:sync', payload: { tasks } });
    broadcastAll({ type: 'v11-bg-tasks-sync', tasks });
  }

  function broadcastServices() {
    broadcastAll({ proto: PROTO, type: 'services:status', payload: { services: latestServices } });
  }

  function focusActiveFrame(port) {
    requestAnimationFrame(() => {
      try { frames[port]?.contentWindow?.focus(); } catch { /* ignore */ }
    });
  }

  function flushPendingDeepLink(port) {
    const url = pendingDeepLinks[port];
    if (!url) return;
    delete pendingDeepLinks[port];
    postToFrame(port, { proto: PROTO, type: 'nav:deep-link', payload: { url } });
    postToFrame(port, { type: 'v9-deep-link', url });
  }

  function normalizeRelativePath(targetUrl) {
    if (!targetUrl) return '/';
    const stripped = String(targetUrl)
      .replace(/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i, '')
      .replace(/^\/proxy\/\d+/, '');
    return stripped.startsWith('/') ? stripped : '/' + stripped;
  }

  function ensureFrame(port, targetUrl = '') {
    let f = frames[port];
    const cleanRel = normalizeRelativePath(targetUrl);
    const desiredPath = '/proxy/' + port + cleanRel;
    if (!f) {
      f = document.createElement('iframe');
      f.id = 'studio-frame-' + port;
      f.title = 'Studio App ' + port;
      frameReady[port] = false;
      f.src = desiredPath;
      f.addEventListener('load', () => {
        bootMsg.hidden = true;
        if (activePort === port) focusActiveFrame(port);
        setTimeout(() => {
          broadcastBgTasks();
          pushReturnCrumb(port);
          postToFrame(port, { proto: PROTO, type: 'services:status', payload: { services: latestServices } });
          if (frameReady[port]) flushPendingDeepLink(port);
        }, 120);
      });
      stage.appendChild(f);
      frames[port] = f;
    } else if (frameErrored[port]) {
      delete frameErrored[port];
      frameReady[port] = false;
      f.src = desiredPath;
    } else if (targetUrl && targetUrl.includes('?')) {
      if (frameReady[port]) {
        postToFrame(port, { proto: PROTO, type: 'nav:deep-link', payload: { url: targetUrl } });
        postToFrame(port, { type: 'v9-deep-link', url: targetUrl });
      } else {
        // Queue until frame:ready arrives (prevents cold-start deep-link loss)
        pendingDeepLinks[port] = targetUrl;
      }
    }
    return f;
  }

  function switchPort(port, targetUrl = '', fromContext = null) {
    const p = Number(port);
    if (!VALID_PORTS.includes(p)) return;
    if (fromContext && fromContext.port && Number(fromContext.port) !== p) {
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
    } catch { /* ignore */ }
    focusActiveFrame(p);
  }

  function handleBgTaskUpdate(task) {
    if (!task || !task.id) return;
    const t = { ...task, updatedAt: Date.now() };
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

  window.addEventListener('message', ev => {
    if (ev.origin && ev.origin !== ORIGIN) return;
    const d = ev.data || {};
    // Protocol v2
    if (d.proto === PROTO) {
      const p = d.payload || {};
      if (d.type === 'frame:ready' && p.port) {
        const port = Number(p.port);
        frameReady[port] = true;
        delete frameErrored[port];
        postToFrame(port, { proto: PROTO, type: 'theme:sync', payload: { theme: currentTheme } });
        postToFrame(port, { proto: PROTO, type: 'services:status', payload: { services: latestServices } });
        postToFrame(port, { proto: PROTO, type: 'bgtask:sync', payload: { tasks: getActiveBgTasks() } });
        pushReturnCrumb(port);
        flushPendingDeepLink(port);
        return;
      }
      if (d.type === 'frame:error' && p.port) {
        frameErrored[Number(p.port)] = true;
        frameReady[Number(p.port)] = false;
        return;
      }
      if (d.type === 'nav:switch' && p.port) {
        switchPort(p.port, p.url || '', p.fromContext || null);
        if (d.reqId && ev.source) {
          try { ev.source.postMessage({ proto: PROTO, type: 'nav:ack', reqId: d.reqId, payload: { port: Number(p.port) } }, ORIGIN); } catch {}
        }
        return;
      }
      if (d.type === 'nav:return' && p.port) {
        delete returnContexts[activePort];
        pushReturnCrumb(activePort);
        switchPort(p.port, '');
        return;
      }
      if (d.type === 'theme:change' && (p.theme === 'dark' || p.theme === 'light')) {
        currentTheme = p.theme;
        document.documentElement.dataset.theme = currentTheme;
        broadcastAll({ proto: PROTO, type: 'theme:sync', payload: { theme: currentTheme } });
        broadcastAll({ type: 'v9-set-theme', theme: currentTheme });
        return;
      }
      if (d.type === 'bgtask:report' && p.task) {
        handleBgTaskUpdate(p.task);
        return;
      }
      if (d.type === 'services:refresh') {
        void pollServicesStatus();
        return;
      }
      return;
    }

    // Legacy v9/v11/v12 compatibility
    if (d.type === 'v12-frame-error' && d.port) {
      frameErrored[Number(d.port)] = true;
      frameReady[Number(d.port)] = false;
    } else if (d.type === 'v9-switch-port' && d.port) {
      switchPort(d.port, d.url || '', d.fromContext || null);
    } else if (d.type === 'v12-return-back' && d.port) {
      delete returnContexts[activePort];
      pushReturnCrumb(activePort);
      switchPort(d.port, '');
    } else if (d.type === 'v9-theme-changed' && d.theme) {
      currentTheme = d.theme === 'light' ? 'light' : 'dark';
      document.documentElement.dataset.theme = currentTheme;
      broadcastAll({ proto: PROTO, type: 'theme:sync', payload: { theme: currentTheme } });
      broadcastAll({ type: 'v9-set-theme', theme: currentTheme });
    } else if (d.type === 'v11-bg-task' && d.task) {
      handleBgTaskUpdate(d.task);
    }
  });

  async function pollServicesStatus() {
    if (document.hidden) return;
    try {
      const res = await fetch('/api/services-status', { cache: 'no-store' }).then(r => r.json());
      if (res?.ok && res.services) {
        const prev = latestServices;
        latestServices = { ...latestServices, ...res.services };
        broadcastServices();
        // Auto-reload any previously errored iframe once its upstream service recovers
        for (const p of VALID_PORTS) {
          if (frameErrored[p] && prev[p] !== true && latestServices[p] === true && frames[p]) {
            delete frameErrored[p];
            frameReady[p] = false;
            frames[p].src = '/proxy/' + p + '/';
          }
        }
      }
    } catch { /* ignore */ }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void pollServicesStatus();
  });

  switchPort(activePort);
  void pollServicesStatus();
  setInterval(pollServicesStatus, 8000);
})();
