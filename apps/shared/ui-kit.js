(() => {
  'use strict';

  const THEME_KEY = 'pikpak-v7-theme';
  const CMDK_RECENT_KEY = 'pikpak-v9-cmdk-recent';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  const ICON_PATHS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    play: '<polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.1-2.3 3.4"/><circle cx="12" cy="17" r=".6" fill="currentColor"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
    folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14"/>',
    tag: '<path d="M12 2H5a2 2 0 0 0-2 2v7l9 9 9-9-9-9Z"/><circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none"/>',
    external: '<path d="M14 5h5v5"/><path d="M10 14 19 5"/><path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4"/>',
    more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
    command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
    pin: '<path d="M12 17v5"/><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3Z"/>',
    sliders: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2" fill="var(--bg)"/><circle cx="15" cy="12" r="2" fill="var(--bg)"/><circle cx="10" cy="18" r="2" fill="var(--bg)"/>',
    bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    zap: '<polygon points="13 2 4 14 11 14 10 22 20 10 13 10 13 2"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    expand: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
    film: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5"/>',
    hardDrive: '<path d="M22 12H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><circle cx="6" cy="16" r="1" fill="currentColor" stroke="none"/><circle cx="10" cy="16" r="1" fill="currentColor" stroke="none"/>',
    crosshair: '<circle cx="12" cy="12" r="8"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
    sparkles: '<path d="m12 3-1.8 4.8L5.5 9.5l4.7 1.7L12 16l1.8-4.8 4.7-1.7-4.7-1.7Z"/><path d="m5 17 .7 1.8L7.5 19.5l-1.8.7L5 22l-.7-1.8-1.8-.7 1.8-.7Z"/>',
    alert: '<path d="m12 3 9.5 16.5a1 1 0 0 1-.87 1.5H3.37a1 1 0 0 1-.87-1.5Z"/><path d="M12 9v4"/><circle cx="12" cy="17" r=".7" fill="currentColor" stroke="none"/>',
    shield: '<path d="M12 2 4 5v6c0 5.5 3.4 9.8 8 11 4.6-1.2 8-5.5 8-11V5z"/>',
    sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    columns: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
    split: '<path d="M12 3v18"/><path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    gridDense: '<rect x="3" y="3" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="3" width="4.5" height="4.5" rx="1"/><rect x="16.5" y="3" width="4.5" height="4.5" rx="1"/><rect x="3" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="16.5" y="9.75" width="4.5" height="4.5" rx="1"/><rect x="3" y="16.5" width="4.5" height="4.5" rx="1"/><rect x="9.75" y="16.5" width="4.5" height="4.5" rx="1"/><rect x="16.5" y="16.5" width="4.5" height="4.5" rx="1"/>',
    arrowUp: '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>',
    fileVideo: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><polygon points="10 11 16 14.5 10 18 10 11" fill="currentColor" stroke="none"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    contrast: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" stroke="none"/>',
    bookmark: '<path d="M19 21 12 16 5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
    folderTree: '<path d="M3 6h5l2 2h4v6H3z"/><path d="M13 10h8v10h-8z"/><path d="M8 14v3h5"/>',
    replace: '<path d="M4 7h12"/><path d="m13 4 3 3-3 3"/><path d="M20 17H8"/><path d="m11 14-3 3 3 3"/>',
    filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M11 8v6M8 11h6"/>',
    zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/>',
  };

  function icon(name, size = 15, cls = '') {
    const body = ICON_PATHS[name] || ICON_PATHS.sparkles;
    return `<span class="v8-ico${cls ? ' ' + esc(cls) : ''}" aria-hidden="true"><svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg></span>`;
  }

  let themeButtons = [];
  let lastLocalThemeChangeAt = 0;
  let activeLegacyKeys = [];

  function updateThemeIcons(theme) {
    const allBtns = new Set([
      ...themeButtons,
      ...document.querySelectorAll('#v7ThemeBtn, #themeBtn, #theme'),
    ]);
    for (const btn of allBtns) {
      if (!btn || !btn.isConnected) continue;
      btn.innerHTML = icon(theme === 'light' ? 'moon' : 'sun', 15);
      btn.title = theme === 'light' ? '切换到深色暗房主题' : '切换到浅色陶瓷主题';
    }
  }

  function applyTheme(theme, { persistRemote = false, legacyKeys = activeLegacyKeys } = {}) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    if (persistRemote) lastLocalThemeChangeAt = Date.now();
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
    for (const k of (legacyKeys || [])) {
      try { localStorage.setItem(k, next); } catch { /* ignore */ }
    }
    updateThemeIcons(next);
    try {
      if (persistRemote && window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'v9-theme-changed', theme: next }, '*');
      }
    } catch { /* ignore */ }
    if (persistRemote) {
      fetch('/api/ui-prefs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ theme: next }),
      }).catch(() => { /* optional */ });
    }
    return next;
  }

  function toggleTheme(legacyKeys = activeLegacyKeys) {
    const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    return applyTheme(cur === 'light' ? 'dark' : 'light', { persistRemote: true, legacyKeys });
  }

  function syncRemoteTheme(legacyKeys = activeLegacyKeys) {
    const reqStartedAt = Date.now();
    fetch('/api/ui-prefs', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(res => {
        // Never overwrite a theme change the user just made locally
        if (lastLocalThemeChangeAt > reqStartedAt - 200 || Date.now() - lastLocalThemeChangeAt < 3000) return;
        if (res?.ok && (res.theme === 'dark' || res.theme === 'light')) {
          if (document.documentElement.dataset.theme !== res.theme) {
            applyTheme(res.theme, { persistRemote: false, legacyKeys });
          }
        }
      })
      .catch(() => { /* ignore */ });
  }

  function ensureThemeListeners() {
    if (document.documentElement.dataset.v9ThemeDelegated) return;
    document.documentElement.dataset.v9ThemeDelegated = '1';
    document.addEventListener('click', e => {
      const btn = e.target.closest('#v7ThemeBtn, #themeBtn, #theme');
      if (!btn) return;
      e.preventDefault();
      toggleTheme(activeLegacyKeys);
    });
    window.addEventListener('message', ev => {
      if (ev.origin && ev.origin !== window.location.origin) return;
      const d = ev.data || {};
      const isV2 = d.proto === 'studio-v2';
      const v2Type = isV2 ? d.type : null;
      const v2Payload = isV2 ? (d.payload || {}) : {};

      if ((v2Type === 'theme:sync' && (v2Payload.theme === 'dark' || v2Payload.theme === 'light'))
        || (d.type === 'v9-set-theme' && (d.theme === 'dark' || d.theme === 'light'))) {
        const nextTheme = isV2 ? v2Payload.theme : d.theme;
        lastLocalThemeChangeAt = Date.now();
        applyTheme(nextTheme, { persistRemote: false, legacyKeys: activeLegacyKeys });
      } else if (v2Type === 'services:status' && v2Payload.services) {
        Object.assign(sharedSvcStatus, v2Payload.services);
        if (activeCurrentPort) sharedSvcStatus[activeCurrentPort] = true;
        renderServiceDots();
      } else if ((v2Type === 'nav:deep-link' && v2Payload.url) || (d.type === 'v9-deep-link' && d.url)) {
        const deepUrl = isV2 ? v2Payload.url : d.url;
        try {
          const u = new URL(deepUrl, location.origin);
          const scene = u.searchParams.get('scene');
          const view = u.searchParams.get('view');
          const q = u.searchParams.get('q');
          const task = u.searchParams.get('task');
          const tab = u.searchParams.get('tab');
          const action = u.searchParams.get('action');
          if (scene) {
            if (typeof window.openCatalogScene === 'function') window.openCatalogScene(scene);
            else document.querySelector(`.card[data-id="${scene}"]`)?.click();
          } else if (view && typeof window.openCatalogView === 'function') {
            window.openCatalogView(view);
          } else if (typeof window.openDriveDeepLink === 'function' && (tab || q)) {
            window.openDriveDeepLink({ tab, q });
          } else if (task) {
            if (typeof window.openWorkbenchTask === 'function') window.openWorkbenchTask(task);
            else {
              const li = [...document.querySelectorAll('#list li')].find(el => el.textContent.includes(task));
              if (li) li.click();
            }
          } else if (q && document.getElementById('browseSearch')) {
            document.querySelector('.tab[data-tab="browse"]')?.click();
            const inp = document.getElementById('browseSearch');
            inp.value = q;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (q && document.getElementById('q')) {
            const inp = document.getElementById('q');
            inp.value = q;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (q && document.getElementById('search')) {
            const inp = document.getElementById('search');
            inp.value = q;
            inp.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (tab && document.querySelector(`.tab[data-tab="${tab}"]`)) {
            document.querySelector(`.tab[data-tab="${tab}"]`).click();
          }
          if (action) {
            setTimeout(() => {
              if (typeof window.openWorkbenchAction === 'function') window.openWorkbenchAction(action);
              else if (typeof window.openCatalogAction === 'function') window.openCatalogAction(action);
              else if (typeof window.openDriveAction === 'function') window.openDriveAction(action);
            }, 60);
          }
        } catch { /* ignore */ }
      } else if ((v2Type === 'bgtask:sync' && Array.isArray(v2Payload.tasks))
        || (d.type === 'v11-bg-tasks-sync' && Array.isArray(d.tasks))) {
        syncBgTasksFromExternal(isV2 ? v2Payload.tasks : d.tasks);
      } else if (v2Type === 'nav:return-crumb' || d.type === 'v12-return-crumb') {
        renderReturnCrumb((isV2 ? v2Payload.ctx : d.ctx) || null);
      }
    });
  }
  ensureThemeListeners();

  function initTheme(buttonSelectors = ['#v7ThemeBtn', '#themeBtn', '#theme'], legacyKeys = []) {
    activeLegacyKeys = legacyKeys;
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
      if (!saved) {
        for (const k of legacyKeys) {
          saved = localStorage.getItem(k);
          if (saved) break;
        }
      }
    } catch { /* ignore */ }
    themeButtons = [];
    for (const sel of buttonSelectors) {
      const btn = document.querySelector(sel);
      if (btn) themeButtons.push(btn);
    }
    ensureThemeListeners();
    applyTheme(saved || 'dark', { persistRemote: false, legacyKeys });
    // Skip remote sync override when running inside unified keep-alive shell (parent coordinates theme)
    const inShell = (() => { try { return window.parent && window.parent !== window; } catch { return false; } })();
    if (!inShell) syncRemoteTheme(legacyKeys);
    if (!document.documentElement.dataset.v8VisThemeBound) {
      document.documentElement.dataset.v8VisThemeBound = '1';
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !inShell) syncRemoteTheme(legacyKeys);
      });
    }
    mountPlaybackControl();
  }

  const PLAYBACK_PREFS_KEY = 'pikpak-v14-playback-prefs';
  let playbackPrefsCache = { enabled: true, threads: 6, chunk_mb: 4, buffer_mb: 256 };

  function normalizeLocalBufferMb(v, def = 256) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    const r = Math.round(n);
    return r === 0 ? 0 : Math.max(32, Math.min(1024, r));
  }

  function formatBufferLabel(mb) {
    return Number(mb) === 0 ? '不限(整片缓存)' : `${mb} MB`;
  }

  function loadCachedPlaybackPrefs() {
    try {
      const raw = localStorage.getItem(PLAYBACK_PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          playbackPrefsCache = {
            enabled: parsed.enabled !== false,
            player: parsed.player === 'mpv' ? 'mpv' : 'potplayer',
            threads: Math.max(1, Math.min(16, Number(parsed.threads) || 6)),
            chunk_mb: Math.max(1, Math.min(16, Number(parsed.chunk_mb) || 4)),
            buffer_mb: normalizeLocalBufferMb(parsed.buffer_mb, 256),
          };
        }
      }
    } catch { /* ignore */ }
  }
  loadCachedPlaybackPrefs();

  function updatePlaybackButtons() {
    const engineName = playbackPrefsCache.player === 'mpv' ? 'mpv' : 'PotPlayer';
    const enginePrefix = playbackPrefsCache.player === 'mpv' ? 'mpv · ' : '';
    const label = (playbackPrefsCache.enabled && playbackPrefsCache.threads > 1)
      ? `${enginePrefix}${playbackPrefsCache.threads}线程`
      : `${enginePrefix}直连`;
    for (const btn of document.querySelectorAll('#v14PlaybackBtn')) {
      btn.innerHTML = `${icon('zap', 13)}<span style="margin-left:4px;font-size:12px;font-weight:600">${esc(label)}</span>`;
      btn.title = playbackPrefsCache.enabled && playbackPrefsCache.threads > 1
        ? `${engineName} 多线程预读已开启（${playbackPrefsCache.threads} 线程 · ${playbackPrefsCache.chunk_mb} MB 分片 · ${formatBufferLabel(playbackPrefsCache.buffer_mb)}）— 点击调整`
        : `${engineName} 直连模式 — 点击调整`;
    }
  }

  function syncPlaybackPrefs() {
    return fetch('/api/ui-prefs', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(res => {
        if (res?.ok && res.playback) {
          playbackPrefsCache = {
            enabled: res.playback.enabled !== false,
            player: res.playback.player === 'mpv' ? 'mpv' : 'potplayer',
            threads: Math.max(1, Math.min(16, Number(res.playback.threads) || 6)),
            chunk_mb: Math.max(1, Math.min(16, Number(res.playback.chunk_mb) || 4)),
            buffer_mb: normalizeLocalBufferMb(res.playback.buffer_mb, 256),
          };
          try { localStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify(playbackPrefsCache)); } catch { /* ignore */ }
          updatePlaybackButtons();
        }
        return playbackPrefsCache;
      })
      .catch(() => playbackPrefsCache);
  }

  function openPlaybackSettingsModal() {
    const cur = { player: 'potplayer', ...playbackPrefsCache };
    const html = `
      <div style="display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.5;color:var(--ink)">
        <label style="display:flex;flex-direction:column;gap:4px">
          <span style="font-weight:600">播放引擎</span>
          <select id="pbPlayer" style="height:36px;border-radius:8px;padding:0 10px;border:1px solid var(--line,rgba(255,255,255,.16));background:var(--panel,#16161c);color:var(--ink,#f4f4f6)">
            <option value="potplayer" ${cur.player !== 'mpv' ? 'selected' : ''}>PotPlayer（默认）</option>
            <option value="mpv" ${cur.player === 'mpv' ? 'selected' : ''}>mpv（极速跟手跳转 · 低缓冲延迟）</option>
          </select>
        </label>
        <label style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px;border-radius:10px;border:1px solid var(--line,rgba(255,255,255,.12));cursor:pointer">
          <div>
            <div style="font-weight:600">启用本地多线程预读代理</div>
            <div style="font-size:12px;color:var(--muted,#9898a6)">点击播放时自动并发拉取 HTTP Range 分片至内存，关闭则回退原直连</div>
          </div>
          <input type="checkbox" id="pbEnabled" ${cur.enabled ? 'checked' : ''} style="width:18px;height:18px;cursor:pointer;flex-shrink:0">
        </label>
        <div style="display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span style="font-weight:600">并发线程数（1–16）</span>
            <span id="pbThreadsVal" style="font-weight:700;font-variant-numeric:tabular-nums">${cur.threads <= 1 ? '1 线程 (直连)' : cur.threads + ' 线程'}</span>
          </div>
          <input type="range" id="pbThreads" min="1" max="16" step="1" value="${cur.threads}" style="width:100%;cursor:pointer">
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${[1, 4, 6, 8, 12, 16].map(n => `<button type="button" class="v7-btn pb-preset" data-threads="${n}" style="height:28px;padding:0 10px;font-size:12px">${n === 1 ? '1 (直连)' : n + ' 线程'}</button>`).join('')}
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <label style="display:flex;flex-direction:column;gap:4px">
            <span style="font-size:12px;color:var(--muted,#9898a6)">单分片大小</span>
            <select id="pbChunkMb" style="height:34px;border-radius:8px;padding:0 8px;border:1px solid var(--line,rgba(255,255,255,.16));background:var(--panel,#16161c);color:var(--ink,#f4f4f6)">
              ${[2, 4, 8, 16].map(v => `<option value="${v}" ${cur.chunk_mb === v ? 'selected' : ''}>${v} MB / 片</option>`).join('')}
            </select>
          </label>
          <label style="display:flex;flex-direction:column;gap:4px">
            <span style="font-size:12px;color:var(--muted,#9898a6)">内存滑动窗口上限</span>
            <select id="pbBufferMb" style="height:34px;border-radius:8px;padding:0 8px;border:1px solid var(--line,rgba(255,255,255,.16));background:var(--panel,#16161c);color:var(--ink,#f4f4f6)">
              ${[128, 256, 512, 1024, 0].map(v => `<option value="${v}" ${cur.buffer_mb === v ? 'selected' : ''}>${v === 0 ? '不限（整片持续预读）' : v + ' MB'}</option>`).join('')}
            </select>
          </label>
        </div>
        <div style="font-size:12px;color:var(--muted,#9898a6)">推荐日常 4–6 线程 × 4 MB；晚高峰可调 8–12 线程。保存后下次点击播放立即生效，无需重启服务。</div>
      </div>
    `;
    const footerHtml = `
      <button type="button" class="v7-btn" id="pbCancel">取消</button>
      <button type="button" class="v7-btn primary" id="pbSave">保存设置</button>
    `;
    return openModal({
      title: '播放引擎与多线程加速',
      html,
      footerHtml,
      width: 480,
      onMount: ({ el, close }) => {
        const playerEl = el.querySelector('#pbPlayer');
        const enabledEl = el.querySelector('#pbEnabled');
        const threadsEl = el.querySelector('#pbThreads');
        const threadsVal = el.querySelector('#pbThreadsVal');
        const chunkEl = el.querySelector('#pbChunkMb');
        const bufEl = el.querySelector('#pbBufferMb');
        const presetBtns = [...el.querySelectorAll('.pb-preset')];
        const updateVal = () => {
          const n = Math.max(1, Math.min(16, Number(threadsEl?.value) || 6));
          if (threadsVal) threadsVal.textContent = n <= 1 ? '1 线程 (直连)' : `${n} 线程`;
          for (const b of presetBtns) {
            b.classList.toggle('primary', Number(b.dataset.threads) === n);
          }
        };
        updateVal();
        threadsEl?.addEventListener('input', updateVal);
        for (const pbtn of presetBtns) {
          pbtn.addEventListener('click', () => {
            if (threadsEl) threadsEl.value = pbtn.dataset.threads;
            if (Number(pbtn.dataset.threads) > 1 && enabledEl) enabledEl.checked = true;
            updateVal();
          });
        }
        el.querySelector('#pbCancel')?.addEventListener('click', close);
        const saveBtn = el.querySelector('#pbSave');
        saveBtn?.addEventListener('click', async () => {
          const next = {
            player: playerEl?.value === 'mpv' ? 'mpv' : 'potplayer',
            enabled: Boolean(enabledEl?.checked),
            threads: Math.max(1, Math.min(16, Number(threadsEl?.value) || 6)),
            chunk_mb: Math.max(1, Math.min(16, Number(chunkEl?.value) || 4)),
            buffer_mb: normalizeLocalBufferMb(bufEl?.value, 256),
          };
          saveBtn.disabled = true;
          try {
            const res = await fetch('/api/ui-prefs', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ playback: next }),
            }).then(r => r.json());
            if (res?.ok && res.playback) {
              playbackPrefsCache = { ...res.playback };
              try { localStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify(playbackPrefsCache)); } catch { /* ignore */ }
              updatePlaybackButtons();
              const eng = playbackPrefsCache.player === 'mpv' ? 'mpv' : 'PotPlayer';
              toast(
                playbackPrefsCache.enabled && playbackPrefsCache.threads > 1
                  ? `已保存：${eng} · ${playbackPrefsCache.threads} 线程 · ${playbackPrefsCache.chunk_mb} MB 分片 · ${formatBufferLabel(playbackPrefsCache.buffer_mb)}`
                  : `已切换为 ${eng} 直连播放模式`,
                'ok',
              );
              close();
            } else {
              toast('保存失败：' + (res?.error || '未知错误'), 'bad');
              saveBtn.disabled = false;
            }
          } catch (err) {
            toast('保存异常：' + (err?.message || err), 'bad');
            saveBtn.disabled = false;
          }
        });
      },
    });
  }

  function mountPlaybackControl() {
    if (!document.documentElement.dataset.v14PlaybackStorageBound) {
      document.documentElement.dataset.v14PlaybackStorageBound = '1';
      window.addEventListener('storage', ev => {
        if (ev.key === PLAYBACK_PREFS_KEY && ev.newValue) {
          loadCachedPlaybackPrefs();
          updatePlaybackButtons();
        }
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') syncPlaybackPrefs();
      });
    }
    if (document.getElementById('v14PlaybackBtn')) {
      updatePlaybackButtons();
      return;
    }
    const anchor = document.querySelector('#v7ThemeBtn, #themeBtn, #theme');
    if (!anchor || !anchor.parentElement) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'v14PlaybackBtn';
    btn.className = 'v7-theme-btn';
    btn.style.cssText = 'width:auto;padding:0 10px;display:inline-flex;align-items:center;justify-content:center;gap:2px;white-space:nowrap;';
    btn.addEventListener('click', () => {
      syncPlaybackPrefs().finally(() => openPlaybackSettingsModal());
    });
    anchor.parentElement.insertBefore(btn, anchor);
    updatePlaybackButtons();
    syncPlaybackPrefs();
  }

  function ensureToastStack() {
    let stack = document.getElementById('v9ToastStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'v9ToastStack';
      stack.className = 'v9-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      document.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, kind = 'info', durationMs = null, action = null) {
    const stack = ensureToastStack();
    const el = document.createElement('div');
    el.className = `v7-toast ${kind || 'info'}`;
    const actHtml = action && typeof action.onClick === 'function'
      ? `<button type="button" class="v7-toast-act">${esc(action.label || '撤销')}</button>`
      : '';
    el.innerHTML = `<span class="v7-toast-msg">${esc(message)}</span>${actHtml}<button type="button" class="v7-toast-x" aria-label="关闭">×</button>`;
    stack.appendChild(el);

    while (stack.children.length > 4) {
      stack.firstElementChild?.remove();
    }

    let closed = false;
    const dismiss = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      el.classList.add('v9-toast-leaving');
      setTimeout(() => el.remove(), 170);
    };

    el.querySelector('.v7-toast-x')?.addEventListener('click', dismiss);
    if (action && typeof action.onClick === 'function') {
      el.querySelector('.v7-toast-act')?.addEventListener('click', () => {
        dismiss();
        action.onClick();
      });
    }
    const ms = durationMs ?? (action ? 5400 : kind === 'bad' ? 4000 : kind === 'warn' ? 3200 : 2500);
    const timer = setTimeout(dismiss, ms);
    return { dismiss };
  }

  function ensureModalHost() {
    let host = document.getElementById('v7ModalHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'v7ModalHost';
      host.className = 'v7-modal';
      host.hidden = true;
      document.body.appendChild(host);
    }
    return host;
  }

  let activeModalClose = null;
  function openModal({ title = '确认', html = '', footerHtml = '', width = 600, onMount = null, onClose = null } = {}) {
    if (typeof activeModalClose === 'function') activeModalClose();
    const host = ensureModalHost();
    host.innerHTML = `
      <div class="v7-modal-backdrop" data-v7-close></div>
      <div class="v7-modal-card" style="width:min(${Number(width) || 600}px,100%)" role="dialog" aria-modal="true">
        <div class="v7-modal-head">
          <h3>${esc(title)}</h3>
          <button type="button" class="v7-modal-close" data-v7-close title="关闭 (Esc)">×</button>
        </div>
        <div class="v7-modal-body">${html}</div>
        ${footerHtml ? `<div class="v7-modal-foot">${footerHtml}</div>` : ''}
      </div>
    `;
    host.hidden = false;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (activeModalClose === close) activeModalClose = null;
      host.hidden = true;
      host.innerHTML = '';
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey, true);
      if (typeof onClose === 'function') {
        try { onClose(); } catch { /* ignore */ }
      }
    };
    activeModalClose = close;
    const onKey = e => {
      if (e.key === 'Escape' && !host.hidden) {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKey, true);
    host.querySelectorAll('[data-v7-close]').forEach(el => el.addEventListener('click', close));
    if (typeof onMount === 'function') onMount({ el: host, close });
    return { el: host, close };
  }

  function confirmModal({
    title = '确认操作',
    message = '',
    items = [],
    warnNote = '',
    confirmText = '确认执行',
    cancelText = '取消',
    tone = 'primary',
    requireText = '',
  } = {}) {
    return new Promise(resolve => {
      let settled = false;
      const done = val => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const itemsHtml = Array.isArray(items) && items.length
        ? `<div class="v7-modal-list">${items.slice(0, 40).map(item => {
            if (typeof item === 'string') return `<div class="v7-modal-item"><span>${esc(item)}</span></div>`;
            return `<div class="v7-modal-item"><span>${esc(item.label || '')}</span><span style="color:var(--muted)">${esc(item.meta || '')}</span></div>`;
          }).join('')}${items.length > 40 ? `<div class="v7-modal-item"><span style="color:var(--muted)">…另有 ${items.length - 40} 项</span></div>` : ''}</div>`
        : '';
      const warnHtml = warnNote
        ? `<div style="margin-top:10px;padding:10px 12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--warn) 38%,var(--line));background:var(--warn-soft);font-size:12.5px;display:flex;align-items:flex-start;gap:8px;color:var(--ink)">${icon('alert', 15)}<span>${esc(warnNote)}</span></div>`
        : '';
      const reqHtml = requireText
        ? `<div class="v7-modal-require"><div>高危操作二次确认：请输入 <code>${esc(requireText)}</code> 后继续</div><input id="v7RequireInput" type="text" autocomplete="off" placeholder="${esc(requireText)}"></div>`
        : '';
      const btnCls = tone === 'danger' ? 'v7-btn danger' : 'v7-btn primary';
      const bodyHtml = `<p style="margin:0">${esc(message)}</p>${warnHtml}${itemsHtml}${reqHtml}`;
      const footerHtml = `<button type="button" class="v7-btn" id="v7ModalCancel">${esc(cancelText)}</button><button type="button" class="${btnCls}" id="v7ModalOk" ${requireText ? 'disabled' : ''}>${esc(confirmText)}</button>`;

      const host = ensureModalHost();
      host.innerHTML = `
        <div class="v7-modal-backdrop" id="v7ModalBg"></div>
        <div class="v7-modal-card" role="dialog" aria-modal="true">
          <div class="v7-modal-head">
            <h3>${esc(title)}</h3>
            <button type="button" class="v7-modal-close" id="v7ModalX" title="关闭 (Esc)">×</button>
          </div>
          <div class="v7-modal-body">${bodyHtml}</div>
          <div class="v7-modal-foot">${footerHtml}</div>
        </div>
      `;
      host.hidden = false;
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';

      const closeWith = val => {
        host.hidden = true;
        host.innerHTML = '';
        document.body.style.overflow = prevOverflow;
        document.removeEventListener('keydown', onKey, true);
        done(val);
      };
      const onKey = e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          closeWith(false);
        }
      };
      document.addEventListener('keydown', onKey, true);
      host.querySelector('#v7ModalBg')?.addEventListener('click', () => closeWith(false));
      host.querySelector('#v7ModalX')?.addEventListener('click', () => closeWith(false));
      host.querySelector('#v7ModalCancel')?.addEventListener('click', () => closeWith(false));

      const okBtn = host.querySelector('#v7ModalOk');
      const reqInput = host.querySelector('#v7RequireInput');
      if (reqInput && okBtn) {
        reqInput.addEventListener('input', () => {
          okBtn.disabled = reqInput.value.trim() !== requireText;
        });
        setTimeout(() => reqInput.focus(), 30);
      }
      okBtn?.addEventListener('click', () => closeWith(true));
    });
  }

  let sharedSvcStatus = { 8790: null, 8791: null, 8792: null, 8793: null };
  let activeCurrentPort = null;

  function saveCurrentAppRoute() {
    if (!activeCurrentPort) return;
    try {
      const rel = location.pathname + location.search + location.hash;
      sessionStorage.setItem(`v9-last-route-${activeCurrentPort}`, rel);
      sessionStorage.setItem(`v9-last-scroll-${activeCurrentPort}`, String(Math.round(window.scrollY || 0)));
    } catch { /* ignore */ }
  }

  function restoreAppRouteEarly(port) {
    const p = Number(port);
    if (!p) return false;
    try {
      // Only auto-restore when landing on bare root without explicit query params
      if (location.pathname === '/' && !location.search && !location.hash) {
        const saved = sessionStorage.getItem(`v9-last-route-${p}`);
        if (saved && saved !== '/' && saved.startsWith('/')) {
          history.replaceState(null, '', saved);
          const y = Number(sessionStorage.getItem(`v9-last-scroll-${p}`) || 0);
          if (y > 0) {
            setTimeout(() => window.scrollTo({ top: y, behavior: 'auto' }), 180);
          }
          return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  async function openServiceUrl(port, targetUrl, { sameTab = true } = {}) {
    const p = Number(port);
    if (sameTab) saveCurrentAppRoute();
    const inShell = (() => { try { return window.parent && window.parent !== window; } catch { return false; } })();
    if (sameTab && inShell && p) {
      let fromContext = null;
      if (activeCurrentPort && activeCurrentPort !== p && String(targetUrl || '').includes('?')) {
        const portNames = { 8790: '8790 工作台', 8791: '8791 片库', 8792: '8792 网盘', 8793: '8793 任务监视' };
        let detail = '';
        try {
          if (activeCurrentPort === 8790 && typeof window.getWorkbench === 'function') {
            const tid = window.getWorkbench()?.current?.task_id;
            if (tid) detail = ' · ' + tid;
          } else if (activeCurrentPort === 8791) {
            const mt = document.getElementById('modalTitle')?.textContent?.trim();
            if (mt) detail = ' · ' + mt.slice(0, 18);
          }
        } catch { /* ignore */ }
        fromContext = { port: activeCurrentPort, label: `返回 ${portNames[activeCurrentPort] || activeCurrentPort}${detail}` };
      }
      window.parent.postMessage({ proto: 'studio-v2', type: 'nav:switch', payload: { port: p, url: targetUrl, fromContext } }, window.location.origin);
      return;
    }
    if (!p || sharedSvcStatus[p] !== false) {
      if (sameTab) location.href = targetUrl;
      else window.open(targetUrl, '_blank', 'noopener');
      return;
    }
    const win = !sameTab && typeof window.open === 'function' ? window.open('about:blank', '_blank') : null;
    toast(`正在后台拉起 ${p} 服务…`, 'info');
    try {
      const res = await fetch('/api/ensure-services', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ targets: [p] }),
      }).then(r => r.json()).catch(() => ({}));
      if (res?.services) Object.assign(sharedSvcStatus, res.services);
      renderServiceDots();
      if (res?.services?.[p]) {
        if (win) win.location.href = targetUrl;
        else if (sameTab) location.href = targetUrl;
        else window.open(targetUrl, '_blank', 'noopener');
      } else {
        if (win) try { win.close(); } catch { /* ignore */ }
        toast(`${p} 服务启动超时，可运行「一键启动全部功能.cmd」`, 'bad');
      }
    } catch (err) {
      if (win) try { win.close(); } catch { /* ignore */ }
      toast(`启动失败：${err?.message || err}`, 'bad');
    }
  }

  function renderServiceDots() {
    let offlineCount = 0;
    for (const p of [8790, 8791, 8792, 8793]) {
      const dot = document.getElementById('dot' + p);
      const up = sharedSvcStatus[p];
      if (up === false) offlineCount += 1;
      if (!dot) continue;
      dot.classList.remove('up', 'down');
      if (up === true) dot.classList.add('up');
      else if (up === false) dot.classList.add('down');
      dot.title = up === true ? `${p} 在线` : up === false ? `${p} 未启动（点击自动拉起）` : '探测中…';
    }
    const launchBtn = document.getElementById('launchAllServicesBtn');
    if (launchBtn) {
      launchBtn.classList.toggle('has-offline', offlineCount > 0);
      launchBtn.classList.toggle('all-online', offlineCount === 0);
      launchBtn.title = offlineCount > 0
        ? `有 ${offlineCount} 个服务未启动，点击一键后台拉起`
        : '四端服务已全部在线（点击刷新探活）';
    }
  }

  function loadCmdkRecent() {
    try {
      const arr = JSON.parse(localStorage.getItem(CMDK_RECENT_KEY) || '[]');
      return Array.isArray(arr) ? arr.slice(0, 5) : [];
    } catch { return []; }
  }
  function saveCmdkRecent(term) {
    const t = String(term || '').trim();
    if (!t) return;
    try {
      const prev = loadCmdkRecent().filter(x => x !== t);
      localStorage.setItem(CMDK_RECENT_KEY, JSON.stringify([t, ...prev].slice(0, 5)));
    } catch { /* ignore */ }
  }


  const bgTaskMap = new Map();
  const bgTaskFocusMap = new Map();
  const bgTaskCancelMap = new Map();
  let bgTaskModalOpen = false;
  let bgChannel = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bgChannel = new BroadcastChannel('provenance-studio-v11-bg');
      bgChannel.onmessage = ev => {
        const d = ev.data || {};
        if (d.type === 'v11-bg-task' && d.task && d.task.id) {
          if (d.task.status === 'idle' || d.task.clear) bgTaskMap.delete(d.task.id);
          else bgTaskMap.set(d.task.id, { ...d.task, updatedAt: Date.now() });
          renderBgTaskCapsule();
        }
      };
    }
  } catch { /* ignore */ }

  function syncBgTasksFromExternal(list) {
    const activeIds = new Set();
    for (const t of list) {
      if (!t || !t.id) continue;
      activeIds.add(t.id);
      bgTaskMap.set(t.id, t);
    }
    for (const k of [...bgTaskMap.keys()]) {
      if (!activeIds.has(k) && bgTaskMap.get(k)?.port !== activeCurrentPort) {
        bgTaskMap.delete(k);
      }
    }
    renderBgTaskCapsule();
  }

  function ensureBgTaskCapsule() {
    let el = document.getElementById('v11BgTaskCapsule');
    if (el) return el;
    const topbar = document.querySelector('.v7-topbar');
    const svcLinks = topbar?.querySelector('.v7-svc-links');
    if (!topbar || !svcLinks) return null;
    el = document.createElement('button');
    el.id = 'v11BgTaskCapsule';
    el.type = 'button';
    el.className = 'v11-bg-capsule';
    el.hidden = true;
    topbar.insertBefore(el, svcLinks);
    return el;
  }

  let activeReturnCrumb = null;
  function renderReturnCrumb(ctx) {
    activeReturnCrumb = ctx && ctx.port && ctx.port !== activeCurrentPort ? ctx : null;
    const topbar = document.querySelector('.v7-topbar');
    if (!topbar) return;
    let btn = document.getElementById('v12ReturnCrumb');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'v12ReturnCrumb';
      btn.className = 'v12-return-crumb';
      btn.hidden = true;
      btn.addEventListener('click', () => {
        if (!activeReturnCrumb?.port) return;
        const targetPort = activeReturnCrumb.port;
        renderReturnCrumb(null);
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ proto: 'studio-v2', type: 'nav:return', payload: { port: targetPort } }, window.location.origin);
            return;
          }
        } catch { /* ignore */ }
        openServiceUrl(targetPort, `http://127.0.0.1:${targetPort}/`, { sameTab: true });
      });
      const brand = topbar.querySelector('.v7-brand');
      if (brand && brand.nextSibling) topbar.insertBefore(btn, brand.nextSibling);
      else topbar.appendChild(btn);
    }
    if (!activeReturnCrumb) {
      btn.hidden = true;
      return;
    }
    btn.title = `一键返回来源工作区 (${activeReturnCrumb.label || activeReturnCrumb.port})`;
    btn.innerHTML = `<span aria-hidden="true">←</span><span class="v12-return-crumb-lbl">${esc(activeReturnCrumb.label || ('返回 ' + activeReturnCrumb.port))}</span>`;
    btn.hidden = false;
  }

  function renderBgTaskCapsule() {
    const el = ensureBgTaskCapsule();
    if (!el) return;
    const now = Date.now();
    const list = [...bgTaskMap.values()].filter(t => {
      if (!t || t.status === 'idle') return false;
      const age = now - (t.updatedAt || now);
      if (t.status === 'running') return age < 90000;
      return age < 16000;
    });
    // Prefer tasks from OTHER ports when running, else any running task, else most recent completed
    const prioritized = list.sort((a, b) => {
      const aRun = a.status === 'running' ? 1 : 0;
      const bRun = b.status === 'running' ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      const aOther = a.port && a.port !== activeCurrentPort ? 1 : 0;
      const bOther = b.port && b.port !== activeCurrentPort ? 1 : 0;
      if (aOther !== bOther) return bOther - aOther;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    const top = prioritized[0];
    if (!top) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.classList.toggle('is-done', top.status === 'done');
    el.classList.toggle('is-error', top.status === 'error');
    const pctText = Number.isFinite(top.pct) ? Math.max(0, Math.min(100, Math.round(top.pct))) + '%' : (top.status === 'done' ? '完成' : top.status === 'error' ? '异常' : '运行中');
    const extra = prioritized.length > 1 ? ' +' + (prioritized.length - 1) : '';
    el.title = (top.app ? '[' + top.app + '] ' : '') + (top.label || '') + (top.detail ? ' · ' + top.detail : '') + '（点击打开任务详情）';
    el.innerHTML = '<span class="v11-bg-dot"></span><span class="v11-bg-label">' + esc((top.app ? top.app + ' · ' : '') + (top.label || '后台任务')) + '</span><span class="v11-bg-pct">' + esc(pctText + extra) + '</span>';
    el.onclick = () => openBgTaskDrawer();
    if (bgTaskModalOpen) updateBgTaskDrawerDom();
  }

  function buildBgTaskDrawerHtml() {
    const now = Date.now();
    const list = [...bgTaskMap.values()].filter(t => t && t.status !== 'idle').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (!list.length) {
      return '<div class="muted" style="padding:18px 4px;text-align:center">当前没有运行中或最近完成的后台任务。</div>';
    }
    return '<div class="v13-task-list">' + list.map(t => {
      const pct = Number.isFinite(t.pct) ? Math.max(0, Math.min(100, Math.round(t.pct))) : (t.status === 'done' ? 100 : null);
      const cls = t.status === 'done' ? ' is-done' : (t.status === 'error' ? ' is-error' : '');
      const statusLbl = t.status === 'done' ? '已完成' : (t.status === 'error' ? '异常' : '运行中');
      const secAgo = t.updatedAt ? Math.max(0, Math.round((now - t.updatedAt) / 1000)) : 0;
      const logs = Array.isArray(t.logs) && t.logs.length ? `<pre class="v13-task-log">${esc(t.logs.slice(-25).join('\n'))}</pre>` : '';
      const hasCancel = t.status === 'running' && typeof bgTaskCancelMap.get(t.id) === 'function';
      const hasFocus = typeof bgTaskFocusMap.get(t.id) === 'function';
      const canJump = Boolean(t.port && t.port !== activeCurrentPort);
      return `<div class="v13-task-card${cls}" data-bgtask-id="${esc(t.id)}">
        <div class="v13-task-head">
          <span class="v13-task-title"><span class="v11-bg-dot"></span>${esc((t.app ? '[' + t.app + '] ' : '') + (t.label || '后台任务'))}</span>
          <span class="muted tabular-nums" style="font-size:11.5px">${pct != null ? pct + '% · ' : ''}${esc(statusLbl)} · ${secAgo}s 前更新</span>
        </div>
        ${t.detail ? `<div class="muted" style="font-size:12px">${esc(t.detail)}</div>` : ''}
        <div class="v13-task-bar"><i style="width:${pct != null ? pct : 35}%"></i></div>
        ${logs}
        <div class="v13-task-actions">
          ${hasCancel ? `<button type="button" class="v7-btn danger sm" data-bgtask-cancel="${esc(t.id)}">中止任务</button>` : ''}
          ${hasFocus ? `<button type="button" class="v7-btn sm" data-bgtask-focus="${esc(t.id)}">查看详情</button>` : ''}
          ${canJump ? `<button type="button" class="v7-btn primary sm" data-bgtask-jump="${esc(t.id)}">跳转到 ${esc(t.app || t.port)}</button>` : ''}
          ${t.status !== 'running' ? `<button type="button" class="v7-btn ghost sm" data-bgtask-clear="${esc(t.id)}">清除</button>` : ''}
        </div>
      </div>`;
    }).join('') + '</div>';
  }

  function bindBgTaskDrawerEvents(host, close) {
    host.querySelectorAll('[data-bgtask-cancel]').forEach(btn => {
      btn.addEventListener('click', () => {
        const fn = bgTaskCancelMap.get(btn.dataset.bgtaskCancel);
        if (typeof fn === 'function') fn();
      });
    });
    host.querySelectorAll('[data-bgtask-focus]').forEach(btn => {
      btn.addEventListener('click', () => {
        const fn = bgTaskFocusMap.get(btn.dataset.bgtaskFocus);
        close();
        if (typeof fn === 'function') fn();
      });
    });
    host.querySelectorAll('[data-bgtask-jump]').forEach(btn => {
      btn.addEventListener('click', () => {
        const t = bgTaskMap.get(btn.dataset.bgtaskJump);
        close();
        if (t?.port) openServiceUrl(t.port, t.url || ('http://127.0.0.1:' + t.port + '/'), { sameTab: true });
      });
    });
    host.querySelectorAll('[data-bgtask-clear]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.bgtaskClear;
        bgTaskMap.delete(id);
        bgTaskFocusMap.delete(id);
        bgTaskCancelMap.delete(id);
        renderBgTaskCapsule();
        updateBgTaskDrawerDom();
      });
    });
  }

  let activeBgTaskClose = null;
  function updateBgTaskDrawerDom() {
    const body = document.querySelector('#v7ModalHost .v7-modal-body');
    if (!body || !bgTaskModalOpen) return;
    body.innerHTML = buildBgTaskDrawerHtml();
    bindBgTaskDrawerEvents(body, activeBgTaskClose || (() => {}));
  }

  function openBgTaskDrawer() {
    bgTaskModalOpen = true;
    const modal = openModal({
      title: '后台任务实时进度',
      width: 620,
      html: buildBgTaskDrawerHtml(),
      footerHtml: '<button type="button" class="v7-btn primary" data-v7-close>关闭</button>',
      onClose: () => { bgTaskModalOpen = false; activeBgTaskClose = null; },
      onMount: ({ el, close }) => {
        activeBgTaskClose = close;
        const body = el.querySelector('.v7-modal-body');
        if (body) bindBgTaskDrawerEvents(body, close);
      },
    });
    return modal;
  }

  function reportBgTask(task) {
    if (!task || !task.id) return;
    const normalized = {
      id: String(task.id),
      port: Number(task.port || activeCurrentPort || 0),
      app: String(task.app || ''),
      label: String(task.label || ''),
      detail: String(task.detail || ''),
      pct: Number.isFinite(task.pct) ? Number(task.pct) : NaN,
      status: String(task.status || 'running'),
      url: String(task.url || ''),
      logs: Array.isArray(task.logs) ? task.logs.slice(-30) : undefined,
      updatedAt: Date.now(),
    };
    if (normalized.status === 'idle' || task.clear) {
      bgTaskMap.delete(normalized.id);
      bgTaskFocusMap.delete(normalized.id);
      bgTaskCancelMap.delete(normalized.id);
    } else {
      bgTaskMap.set(normalized.id, normalized);
      if (typeof task.onFocus === 'function') bgTaskFocusMap.set(normalized.id, task.onFocus);
      if (typeof task.onCancel === 'function') bgTaskCancelMap.set(normalized.id, task.onCancel);
      else if (normalized.status !== 'running') bgTaskCancelMap.delete(normalized.id);
    }
    renderBgTaskCapsule();
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ proto: 'studio-v2', type: 'bgtask:report', payload: { task: normalized } }, window.location.origin);
      }
    } catch { /* ignore */ }
    try {
      bgChannel?.postMessage({ type: 'v11-bg-task', task: normalized });
    } catch { /* ignore */ }
    if (normalized.status === 'done' || normalized.status === 'error') {
      setTimeout(() => {
        const cur = bgTaskMap.get(normalized.id);
        if (cur && cur.updatedAt === normalized.updatedAt && cur.status !== 'running') {
          bgTaskMap.delete(normalized.id);
          renderBgTaskCapsule();
        }
      }, 16000);
    }
  }

  function mountCommandPalette({ currentPort = null } = {}) {
    if (document.documentElement.dataset.v8CmdkBound) return;
    document.documentElement.dataset.v8CmdkBound = '1';

    let host = document.getElementById('v8CmdkHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'v8CmdkHost';
      host.className = 'v8-cmdk';
      host.hidden = true;
      document.body.appendChild(host);
    }

    let selectedIdx = 0;
    let currentItems = [];

    const fuzzyScore = (q, text) => {
      if (!q) return 1;
      const needle = q.toLowerCase();
      const hay = String(text || '').toLowerCase();
      if (hay.includes(needle)) return 100 - hay.indexOf(needle) * 0.2;
      let qi = 0, score = 0, streak = 0;
      for (let i = 0; i < hay.length && qi < needle.length; i++) {
        if (hay[i] === needle[qi]) {
          qi++;
          streak++;
          score += 10 + streak * 4;
        } else {
          streak = 0;
        }
      }
      return qi === needle.length ? score : 0;
    };

    const runLocalOrJump = (port, url, localFn) => {
      if (activeCurrentPort === port && typeof localFn === 'function') {
        localFn();
      } else {
        openServiceUrl(port, url, { sameTab: true });
      }
    };

    const staticCommands = () => [
      { group: '快捷动作指令', icon: 'grid', title: '打开 8790 高置信批审墙', sub: '8790', kbd: 'Batch', kw: '8790 batch wall psq 批审墙 批量 复核', run: () => runLocalOrJump(8790, 'http://127.0.0.1:8790/?action=batch_wall', () => window.openWorkbenchAction?.('batch_wall')) },
      { group: '快捷动作指令', icon: 'refresh', title: '8791 立即同步最新片库', sub: '8791', kbd: 'Sync', kw: '8791 sync tb 同步 最新 拉新 热更新', run: () => runLocalOrJump(8791, 'http://127.0.0.1:8791/?action=sync_latest', () => window.openCatalogAction?.('sync_latest')) },
      { group: '快捷动作指令', icon: 'layers', title: '8792 运行 L1–L4 去重分析', sub: '8792', kbd: 'Audit', kw: '8792 dedup audit qc 去重 分析 扫描', run: () => runLocalOrJump(8792, 'http://127.0.0.1:8792/?tab=dedup&action=run_audit', () => window.openDriveAction?.('run_audit')) },
      { group: '快捷动作指令', icon: 'crosshair', title: '8790 切换 Zen 专注暗房模式', sub: '8790', kbd: 'F', kw: '8790 zen focus zz 专注 暗房 全屏', run: () => runLocalOrJump(8790, 'http://127.0.0.1:8790/?action=zen_focus', () => window.openWorkbenchAction?.('zen_focus')) },
      { group: '快捷动作指令', icon: 'grid', title: '8790 切换候选联络表横评', sub: '8790', kbd: 'G', kw: '8790 contact sheet llb 联络表 候选 横评', run: () => runLocalOrJump(8790, 'http://127.0.0.1:8790/?action=contact_sheet', () => window.openWorkbenchAction?.('contact_sheet')) },
      { group: '快捷动作指令', icon: 'hardDrive', title: '8792 展开目录占用热力树图', sub: '8792', kbd: 'Map', kw: '8792 treemap rlt 热力 树图 空间 占用', run: () => runLocalOrJump(8792, 'http://127.0.0.1:8792/?tab=browse&action=toggle_treemap', () => window.openDriveAction?.('toggle_treemap')) },
      { group: '快捷动作指令', icon: 'sun', title: '切换深浅主题（四端同步）', sub: 'Theme', kbd: 'Dark/Light', kw: 'theme dark light zt 主题 明暗 深色 浅色 亮色', run: () => {
        const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        applyTheme(cur === 'light' ? 'dark' : 'light', { persistRemote: true });
        toast(cur === 'light' ? '已切换至深色暗房主题' : '已切换至浅色陶瓷主题', 'ok');
      } },
      { group: '工作区跳转', icon: 'crosshair', title: 'My Twitter 视觉匹配工作台', sub: '8790', kw: '8790 twitter match gzt 工作台 匹配', run: () => openServiceUrl(8790, 'http://127.0.0.1:8790/', { sameTab: true }) },
      { group: '工作区跳转', icon: 'film', title: 'Mike 片库检索 · 目录画廊', sub: '8791', kw: '8791 catalog pk 片库 检索 剧照 画廊', run: () => openServiceUrl(8791, 'http://127.0.0.1:8791/', { sameTab: true }) },
      { group: '工作区跳转', icon: 'bell', title: 'Mike 片库 · 追新订阅', sub: '8791', kw: '8791 watch zx 追新 订阅 洗版', run: () => openServiceUrl(8791, 'http://127.0.0.1:8791/?view=watch', { sameTab: true }) },
      { group: '工作区跳转', icon: 'hardDrive', title: 'PikPak 网盘管家 · 目录浏览', sub: '8792', kw: '8792 drive wp 网盘 目录 浏览', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=browse', { sameTab: true }) },
      { group: '工作区跳转', icon: 'layers', title: 'PikPak 网盘管家 · L1–L4 去重中心', sub: '8792', kw: '8792 dedup qc 去重 重复', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=dedup', { sameTab: true }) },
      { group: '工作区跳转', icon: 'tag', title: 'PikPak 网盘管家 · 批量命名归档', sub: '8792', kw: '8792 organize gd 归档 命名 工具箱', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=organize', { sameTab: true }) },
      { group: '工作区跳转', icon: 'trash', title: 'PikPak 网盘管家 · 回收站与审计日志', sub: '8792', kw: '8792 trash sj 回收站 审计 日志', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=trash', { sameTab: true }) },
      { group: '工作区跳转', icon: 'zap', title: '本地任务监视器 · 实时队列', sub: '8793', kw: '8793 monitor task rwjs 任务 监视 队列', run: () => openServiceUrl(8793, 'http://127.0.0.1:8793/', { sameTab: true }) },
      { group: '系统控制', icon: 'zap', title: '一键拉起全部四端服务', sub: '8790/8791/8792/8793', kw: 'launch start qd 启动 全套 服务 唤醒', run: () => document.getElementById('launchAllServicesBtn')?.click() },
    ];

    const buildItems = q => {
      const term = q.trim();
      const lower = term.toLowerCase();
      const items = [];
      if (term) {
        items.push(
          { group: '跨端直搜', icon: 'film', title: `在片库检索 “${term}”`, sub: '8791', run: () => { saveCmdkRecent(term); openServiceUrl(8791, `http://127.0.0.1:8791/?scope=all&q=${encodeURIComponent(term)}`, { sameTab: true }); } },
          { group: '跨端直搜', icon: 'hardDrive', title: `在网盘管家搜索 “${term}”`, sub: '8792', run: () => { saveCmdkRecent(term); openServiceUrl(8792, `http://127.0.0.1:8792/?tab=browse&q=${encodeURIComponent(term)}`, { sameTab: true }); } },
        );
        if (/^tw-\d+/i.test(term)) {
          items.unshift({ group: '跨端直搜', icon: 'crosshair', title: `在工作台定位任务 ${term.toUpperCase()}`, sub: '8790', run: () => { saveCmdkRecent(term); openServiceUrl(8790, `http://127.0.0.1:8790/?task=${encodeURIComponent(term.toUpperCase())}`, { sameTab: true }); } });
        }
      } else {
        const recent = loadCmdkRecent();
        for (const r of recent.slice(0, 3)) {
          items.push({
            group: '最近跨端直搜',
            icon: 'clock',
            title: `搜索 “${r}”`,
            sub: '8791',
            run: () => openServiceUrl(8791, `http://127.0.0.1:8791/?scope=all&q=${encodeURIComponent(r)}`, { sameTab: true }),
          });
        }
      }
      const scored = [];
      for (const cmd of staticCommands()) {
        const sc = lower ? Math.max(fuzzyScore(lower, cmd.title), fuzzyScore(lower, cmd.kw)) : 1;
        if (sc > 0) scored.push({ cmd, sc });
      }
      if (lower) scored.sort((a, b) => b.sc - a.sc);
      for (const { cmd } of scored) items.push(cmd);
      return items;
    };

    const renderList = q => {
      currentItems = buildItems(q);
      selectedIdx = Math.max(0, Math.min(selectedIdx, currentItems.length - 1));
      const listEl = host.querySelector('#v8CmdkList');
      if (!listEl) return;
      let lastGroup = '';
      const html = currentItems.map((it, idx) => {
        const g = it.group !== lastGroup ? `<div class="v8-cmdk-group">${esc(it.group)}</div>` : '';
        lastGroup = it.group;
        const kbdHtml = it.kbd ? `<span class="v8-cmdk-kbd">${esc(it.kbd)}</span>` : '';
        return `${g}<button type="button" class="v8-cmdk-item${idx === selectedIdx ? ' active' : ''}" data-cmdk-idx="${idx}">${icon(it.icon, 15)}<span class="v8-cmdk-item-title">${esc(it.title)}</span><span class="v8-cmdk-kbd-wrap">${kbdHtml}<span class="v8-cmdk-item-sub">${esc(it.sub)}</span></span></button>`;
      }).join('');
      listEl.innerHTML = html || '<div style="padding:24px;text-align:center;color:var(--dim);font-size:12.5px">无匹配命令</div>';
      listEl.querySelectorAll('[data-cmdk-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = currentItems[Number(btn.dataset.cmdkIdx)];
          close();
          item?.run();
        });
      });
      listEl.querySelector('.v8-cmdk-item.active')?.scrollIntoView({ block: 'nearest' });
    };

    let onCmdkDocKey = null;
    const close = () => {
      if (onCmdkDocKey) {
        document.removeEventListener('keydown', onCmdkDocKey, true);
        onCmdkDocKey = null;
      }
      host.hidden = true;
      host.innerHTML = '';
    };

    const open = () => {
      host.innerHTML = `
        <div class="v8-cmdk-backdrop" data-cmdk-close></div>
        <div class="v8-cmdk-dialog" role="dialog" aria-modal="true" aria-label="跨端快速切换">
          <div class="v8-cmdk-head">
            ${icon('search', 16)}
            <input id="v8CmdkInput" class="v8-cmdk-input" type="text" autocomplete="off" spellcheck="false" placeholder="跳转工作区、输入片名 / 演员 / 任务 ID 跨端直搜…">
            <kbd>Esc</kbd>
          </div>
          <div id="v8CmdkList" class="v8-cmdk-list"></div>
          <div class="v8-cmdk-foot">
            <span>↑↓ 选择 · Enter 执行</span>
            <span>Provenance Studio</span>
          </div>
        </div>
      `;
      host.hidden = false;
      selectedIdx = 0;
      renderList('');
      const input = host.querySelector('#v8CmdkInput');
      host.querySelector('[data-cmdk-close]')?.addEventListener('click', close);
      input?.addEventListener('input', () => {
        selectedIdx = 0;
        renderList(input.value);
      });
      onCmdkDocKey = e => {
        if (host.hidden) return;
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
        if (e.key === 'ArrowDown') {
          e.preventDefault(); e.stopPropagation();
          selectedIdx = (selectedIdx + 1) % Math.max(1, currentItems.length);
          renderList(input?.value || '');
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault(); e.stopPropagation();
          selectedIdx = (selectedIdx - 1 + Math.max(1, currentItems.length)) % Math.max(1, currentItems.length);
          renderList(input?.value || '');
          return;
        }
        if (e.key === 'Enter' && currentItems[selectedIdx]) {
          e.preventDefault(); e.stopPropagation();
          const item = currentItems[selectedIdx];
          close();
          item.run();
        }
      };
      document.addEventListener('keydown', onCmdkDocKey, true);
      setTimeout(() => input?.focus(), 20);
    };

    document.addEventListener('keydown', e => {
      const modalHost = document.getElementById('v7ModalHost');
      const modalOpen = Boolean(modalHost && !modalHost.hidden);
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (modalOpen) return;
        e.preventDefault();
        if (host.hidden) open();
        else close();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && ['1', '2', '3', '4'].includes(e.key)) {
        if (modalOpen || !host.hidden) return;
        const portMap = { '1': 8790, '2': 8791, '3': 8792, '4': 8793 };
        const targetPort = portMap[e.key];
        if (targetPort && targetPort !== activeCurrentPort) {
          e.preventDefault();
          openServiceUrl(targetPort, `http://127.0.0.1:${targetPort}/`, { sameTab: true });
        }
      }
    });

    document.addEventListener('click', e => {
      if (e.target.closest('[data-v8-cmdk-open]')) {
        e.preventDefault();
        open();
      }
    });

    return { open, close };
  }

  function mountScrollTop() {
    if (document.getElementById('v9ScrollTop')) return;
    const btn = document.createElement('button');
    btn.id = 'v9ScrollTop';
    btn.type = 'button';
    btn.className = 'v9-scroll-top';
    btn.title = '返回顶部';
    btn.setAttribute('aria-label', '返回顶部');
    btn.hidden = true;
    btn.innerHTML = icon('arrowUp', 16);
    btn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
    document.body.appendChild(btn);
    let ticking = false;
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        btn.hidden = window.scrollY < 560;
        ticking = false;
      });
    }, { passive: true });
  }

  function ensureServiceLinkDelegation() {
    if (document.documentElement.dataset.v8SvcLinkBound) return;
    document.documentElement.dataset.v8SvcLinkBound = '1';
    window.addEventListener('pagehide', saveCurrentAppRoute);
    document.addEventListener('click', async e => {
      const link = e.target.closest('a[data-svc-port]');
      if (!link) return;
      const port = Number(link.dataset.svcPort);
      if (!port) return;
      const userWantsNewTab = e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1;
      const inShell = (() => { try { return window.parent && window.parent !== window; } catch { return false; } })();
      const sameTab = !userWantsNewTab;
      if (sameTab) saveCurrentAppRoute();
      if (inShell && !userWantsNewTab) {
        e.preventDefault();
        e.stopPropagation();
        await openServiceUrl(port, link.getAttribute('href') || link.href, { sameTab: true });
        return;
      }
      if (sharedSvcStatus[port] === false) {
        e.preventDefault();
        await openServiceUrl(port, link.href, { sameTab });
      } else if (sameTab && link.target === '_blank') {
        e.preventDefault();
        location.href = link.href;
      }
    }, true);
  }
  ensureServiceLinkDelegation();

  function mountServiceLinks({ currentPort = null } = {}) {
    activeCurrentPort = currentPort ? Number(currentPort) : null;
    if (activeCurrentPort) sharedSvcStatus[activeCurrentPort] = true;

    const refresh = async () => {
      try {
        const res = await fetch('/api/services-status').then(r => r.json());
        if (res?.services) {
          Object.assign(sharedSvcStatus, res.services);
          if (activeCurrentPort) sharedSvcStatus[activeCurrentPort] = true;
          renderServiceDots();
        }
      } catch { /* ignore */ }
    };

    ensureServiceLinkDelegation();

    const launchBtn = document.getElementById('launchAllServicesBtn');
    if (launchBtn && !launchBtn.dataset.v7Bound) {
      launchBtn.dataset.v7Bound = '1';
      launchBtn.addEventListener('click', async () => {
        const prevHtml = launchBtn.innerHTML;
        launchBtn.disabled = true;
        try {
          const res = await fetch('/api/ensure-services', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ targets: [8790, 8791, 8792, 8793] }),
          }).then(r => r.json());
          if (res?.services) Object.assign(sharedSvcStatus, res.services);
          if (activeCurrentPort) sharedSvcStatus[activeCurrentPort] = true;
          renderServiceDots();
          const allOk = [8790, 8791, 8792, 8793].every(p => sharedSvcStatus[p]);
          toast(allOk ? '四端服务已全部就绪' : '部分服务启动较慢，请稍后再试', allOk ? 'ok' : 'warn');
        } catch (err) {
          toast('启动失败：' + (err?.message || err), 'bad');
        } finally {
          launchBtn.disabled = false;
          launchBtn.innerHTML = prevHtml;
        }
      });
    }

    renderServiceDots();
    const inShell = (() => { try { return window.parent && window.parent !== window; } catch { return false; } })();
    if (inShell && activeCurrentPort) {
      try {
        window.parent.postMessage({ proto: 'studio-v2', type: 'frame:ready', payload: { port: activeCurrentPort } }, window.location.origin);
      } catch { /* ignore */ }
    } else {
      refresh();
    }
    mountCommandPalette({ currentPort: activeCurrentPort });
    mountScrollTop();
    return { refresh, svcStatus: sharedSvcStatus };
  }

  function promptPikPakAuth({ actionLabel = '云盘操作', onAuthed = null, autoTrigger = true } = {}) {
    let pollTimer = null;
    let settled = false;
    const pollDeadline = Date.now() + 5 * 60 * 1000;
    const stopPoll = () => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    };
    const bodyHtml = `
      <p style="margin:0 0 10px">执行「<b>${esc(actionLabel)}</b>」需要 PikPak CLI 有效登录会话（当前未登录或会话已过期）。</p>
      <div id="v12AuthStatusBox" style="padding:10px 12px;border-radius:10px;border:1px solid var(--hairline,var(--line));background:var(--l0-well,rgba(0,0,0,.18));font-size:12.5px;color:var(--muted);line-height:1.6">
        ${autoTrigger ? '正在自动拉起浏览器进行 PikPak OAuth 授权…' : '请选择下方「浏览器授权」或备选「设备码登录」完成认证。'}
      </div>
      <div id="v13DeviceBox" class="v13-auth-device-box" hidden></div>
      <p style="margin:10px 0 0;font-size:12px;color:var(--muted)">授权完成后窗口会自动检测登录态并立即重试「${esc(actionLabel)}」；若浏览器回调受代理阻断，可切换「备选：设备码登录」。</p>
    `;
    const footerHtml = `
      <button type="button" class="v7-btn" id="v12AuthCancelBtn">取消</button>
      <button type="button" class="v7-btn" id="v12AuthCheckBtn">检测状态</button>
      <button type="button" class="v7-btn" id="v13AuthDeviceBtn">备选：设备码登录</button>
      <button type="button" class="v7-btn primary" id="v12AuthLoginBtn">浏览器登录 PikPak</button>
    `;
    const modal = openModal({
      title: 'PikPak CLI 登录认证',
      html: bodyHtml,
      footerHtml,
      width: 560,
      onClose: stopPoll,
      onMount: ({ el, close }) => {
        const statusBox = el.querySelector('#v12AuthStatusBox');
        const deviceBox = el.querySelector('#v13DeviceBox');
        const loginBtn = el.querySelector('#v12AuthLoginBtn');
        const deviceBtn = el.querySelector('#v13AuthDeviceBtn');
        const checkBtn = el.querySelector('#v12AuthCheckBtn');
        const cancelBtn = el.querySelector('#v12AuthCancelBtn');
        const setMsg = msg => { if (statusBox) statusBox.textContent = msg; };

        const renderDeviceInfo = (url, code) => {
          if (!deviceBox) return;
          if (!url && !code) {
            deviceBox.hidden = true;
            return;
          }
          deviceBox.innerHTML = `
            <div><b>设备码授权信息</b></div>
            ${url ? `<div>授权链接：<a href="${esc(url)}" target="_blank" rel="noopener" style="color:var(--accent);word-break:break-all">${esc(url)}</a></div>` : ''}
            ${code ? `<div class="v13-auth-code-row"><span>设备码：</span><span class="v13-auth-code">${esc(code)}</span><button type="button" class="v7-btn sm" id="v13CopyDeviceCode">复制设备码</button></div>` : ''}
          `;
          deviceBox.hidden = false;
          deviceBox.querySelector('#v13CopyDeviceCode')?.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(code);
              toast('已复制设备码：' + code, 'ok');
            } catch {
              toast('复制失败，请手动选中设备码', 'warn');
            }
          });
        };

        const handleLoggedIn = account => {
          if (settled) return;
          settled = true;
          stopPoll();
          close();
          toast(`PikPak 登录成功${account ? '（' + account + '）' : ''}，正在自动重试「${actionLabel}」…`, 'ok');
          if (typeof onAuthed === 'function') {
            setTimeout(() => { try { onAuthed(); } catch { /* ignore */ } }, 120);
          }
        };

        const checkOnce = async () => {
          if (Date.now() > pollDeadline) {
            stopPoll();
            setMsg('自动检测已超时（5 分钟），完成登录后可点击「检测状态」手动确认。');
            return false;
          }
          try {
            const st = await fetch('/api/pikpak-auth/status', { cache: 'no-store' }).then(r => r.json());
            if (st?.logged_in) {
              handleLoggedIn(st.account);
              return true;
            }
            if (st?.verification_url || st?.device_code) {
              renderDeviceInfo(st.verification_url, st.device_code);
            }
          } catch { /* ignore */ }
          return false;
        };

        const triggerLogin = async (method = 'browser', force = false) => {
          if (loginBtn) loginBtn.disabled = true;
          if (deviceBtn) deviceBtn.disabled = true;
          setMsg(method === 'device'
            ? '正在启动 pikpak auth login -m device 获取设备码…'
            : '正在通过 pikpak auth login -m browser 拉起浏览器授权…');
          try {
            const res = await fetch('/api/pikpak-auth/login', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ method, force }),
            }).then(r => r.json());
            if (res?.logged_in) {
              handleLoggedIn(res.account);
              return;
            }
            if (res?.ok) {
              setMsg(res.message || '授权流程已启动，每 2 秒自动检测登录状态…');
              renderDeviceInfo(res.verification_url, res.device_code);
            } else {
              setMsg('拉起登录失败：' + (res?.error || '未知错误') + '，可在终端手动运行 pikpak auth login。');
            }
          } catch (err) {
            setMsg('请求失败：' + (err?.message || err));
          } finally {
            if (loginBtn) loginBtn.disabled = false;
            if (deviceBtn) deviceBtn.disabled = false;
          }
        };

        cancelBtn?.addEventListener('click', close);
        loginBtn?.addEventListener('click', () => triggerLogin('browser', true));
        deviceBtn?.addEventListener('click', () => triggerLogin('device', true));
        checkBtn?.addEventListener('click', async () => {
          setMsg('正在检测 PikPak CLI 登录状态…');
          const ok = await checkOnce();
          if (!ok) setMsg('尚未检测到已登录状态，请确认已在浏览器完成 PikPak 授权。');
        });

        pollTimer = setInterval(checkOnce, 2000);
        if (autoTrigger) triggerLogin('browser', false);
      },
    });
    return modal;
  }

  window.PikPakUI = {
    esc,
    icon,
    initTheme,
    applyTheme,
    toast,
    openModal,
    confirmModal,
    mountServiceLinks,
    openServiceUrl,
    mountScrollTop,
    saveCurrentAppRoute,
    restoreAppRouteEarly,
    reportBgTask,
    openBgTaskDrawer,
    promptPikPakAuth,
  };
})();
