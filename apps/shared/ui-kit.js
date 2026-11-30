(() => {
  'use strict';

  const THEME_KEY = 'pikpak-v7-theme';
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
  };

  function icon(name, size = 15, cls = '') {
    const body = ICON_PATHS[name] || ICON_PATHS.sparkles;
    return `<span class="v8-ico${cls ? ' ' + esc(cls) : ''}" aria-hidden="true"><svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${body}</svg></span>`;
  }

  let themeButtons = [];
  function updateThemeIcons(theme) {
    for (const btn of themeButtons) {
      if (!btn || !btn.isConnected) continue;
      btn.innerHTML = icon(theme === 'light' ? 'moon' : 'sun', 15);
      btn.title = theme === 'light' ? '切换到深色影院主题' : '切换到暖调亮色主题';
    }
  }

  function applyTheme(theme, { persistRemote = false, legacyKeys = [] } = {}) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
    for (const k of legacyKeys) {
      try { localStorage.setItem(k, next); } catch { /* ignore */ }
    }
    updateThemeIcons(next);
    if (persistRemote) {
      fetch('/api/ui-prefs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ theme: next }),
      }).catch(() => { /* optional */ });
    }
    return next;
  }

  function syncRemoteTheme(legacyKeys = []) {
    fetch('/api/ui-prefs', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(res => {
        if (res?.ok && (res.theme === 'dark' || res.theme === 'light')) {
          if (document.documentElement.dataset.theme !== res.theme) {
            applyTheme(res.theme, { persistRemote: false, legacyKeys });
          }
        }
      })
      .catch(() => { /* ignore */ });
  }

  function initTheme(buttonSelectors = ['#v7ThemeBtn', '#themeBtn', '#theme'], legacyKeys = []) {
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
      if (!btn) continue;
      themeButtons.push(btn);
      if (btn.dataset.v7ThemeBound) continue;
      btn.dataset.v7ThemeBound = '1';
      btn.addEventListener('click', () => {
        const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        applyTheme(cur === 'light' ? 'dark' : 'light', { persistRemote: true, legacyKeys });
      });
    }
    applyTheme(saved || 'dark', { persistRemote: false, legacyKeys });
    syncRemoteTheme(legacyKeys);
    if (!document.documentElement.dataset.v8VisThemeBound) {
      document.documentElement.dataset.v8VisThemeBound = '1';
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') syncRemoteTheme(legacyKeys);
      });
    }
  }

  let toastTimer = null;
  function toast(message, kind = 'info', durationMs = null, action = null) {
    let el = document.getElementById('v7Toast') || document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'v7Toast';
      document.body.appendChild(el);
    }
    el.className = `v7-toast ${kind || 'info'}`;
    if (action && typeof action.onClick === 'function') {
      el.innerHTML = `<span>${esc(message)}</span><button type="button" class="v7-toast-act">${esc(action.label || '撤销')}</button>`;
      el.querySelector('.v7-toast-act')?.addEventListener('click', () => {
        el.hidden = true;
        clearTimeout(toastTimer);
        action.onClick();
      });
    } else {
      el.textContent = String(message ?? '');
    }
    el.hidden = false;
    clearTimeout(toastTimer);
    const ms = durationMs ?? (action ? 5200 : kind === 'bad' ? 3800 : kind === 'warn' ? 3000 : 2300);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms);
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

  function openModal({ title = '确认', html = '', footerHtml = '', width = 620, onMount = null } = {}) {
    const host = ensureModalHost();
    host.innerHTML = `
      <div class="v7-modal-backdrop" data-v7-close></div>
      <div class="v7-modal-card" style="width:min(${Number(width) || 620}px,100%)" role="dialog" aria-modal="true">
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

    const close = () => {
      host.hidden = true;
      host.innerHTML = '';
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey, true);
    };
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
        ? `<div style="margin-top:10px;padding:9px 12px;border-radius:9px;border:1px solid color-mix(in srgb,var(--warn) 42%,var(--line));background:var(--warn-soft);font-size:12.5px;display:flex;align-items:flex-start;gap:8px">${icon('alert', 15)}<span>${esc(warnNote)}</span></div>`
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

  let sharedSvcStatus = { 8790: null, 8791: null, 8792: null };
  let activeCurrentPort = null;

  async function openServiceUrl(port, targetUrl, { sameTab = false } = {}) {
    const p = Number(port);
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
    for (const p of [8790, 8791, 8792]) {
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
        : '三端服务已全部在线（点击刷新探活）';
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

    const staticCommands = () => [
      { group: '工作区跳转', icon: 'crosshair', title: 'My Twitter 视觉匹配工作台', sub: '8790', kw: '8790 twitter match 工作台 匹配', run: () => openServiceUrl(8790, 'http://127.0.0.1:8790/', { sameTab: currentPort === 8790 }) },
      { group: '工作区跳转', icon: 'film', title: 'Mike 片库检索', sub: '8791', kw: '8791 catalog 片库 检索 剧照', run: () => openServiceUrl(8791, 'http://127.0.0.1:8791/', { sameTab: currentPort === 8791 }) },
      { group: '工作区跳转', icon: 'bell', title: 'Mike 片库 · 追新订阅', sub: '8791', kw: '8791 watch 追新 订阅 洗版', run: () => openServiceUrl(8791, 'http://127.0.0.1:8791/?view=watch', { sameTab: currentPort === 8791 }) },
      { group: '工作区跳转', icon: 'hardDrive', title: 'PikPak 网盘管家 · 目录浏览', sub: '8792', kw: '8792 drive 网盘 目录', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=browse', { sameTab: currentPort === 8792 }) },
      { group: '工作区跳转', icon: 'layers', title: 'PikPak 网盘管家 · L1–L4 去重中心', sub: '8792', kw: '8792 dedup 去重 重复', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=dedup', { sameTab: currentPort === 8792 }) },
      { group: '工作区跳转', icon: 'tag', title: 'PikPak 网盘管家 · 批量命名归档', sub: '8792', kw: '8792 organize 归档 命名', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=organize', { sameTab: currentPort === 8792 }) },
      { group: '工作区跳转', icon: 'trash', title: 'PikPak 网盘管家 · 回收站与审计', sub: '8792', kw: '8792 trash 回收站 审计', run: () => openServiceUrl(8792, 'http://127.0.0.1:8792/?tab=trash', { sameTab: currentPort === 8792 }) },
      { group: '系统控制', icon: 'sun', title: '切换明暗主题（三端同步）', sub: 'Theme', kw: 'theme dark light 主题 明暗 深色 亮色', run: () => {
        const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
        applyTheme(cur === 'light' ? 'dark' : 'light', { persistRemote: true });
        toast(cur === 'light' ? '已切换至深色影院主题' : '已切换至暖调亮色主题', 'ok');
      } },
      { group: '系统控制', icon: 'zap', title: '一键拉起全部三端服务', sub: '8790/8791/8792', kw: 'launch start 启动 全套 服务', run: () => document.getElementById('launchAllServicesBtn')?.click() },
    ];

    const buildItems = q => {
      const term = q.trim();
      const lower = term.toLowerCase();
      const items = [];
      if (term) {
        items.push(
          { group: '跨端直搜', icon: 'film', title: `在片库检索 “${term}”`, sub: '8791', run: () => openServiceUrl(8791, `http://127.0.0.1:8791/?scope=all&q=${encodeURIComponent(term)}`, { sameTab: currentPort === 8791 }) },
          { group: '跨端直搜', icon: 'hardDrive', title: `在网盘管家搜索 “${term}”`, sub: '8792', run: () => openServiceUrl(8792, `http://127.0.0.1:8792/?tab=browse&q=${encodeURIComponent(term)}`, { sameTab: currentPort === 8792 }) },
        );
        if (/^tw-\d+/i.test(term)) {
          items.unshift({ group: '跨端直搜', icon: 'crosshair', title: `在工作台定位任务 ${term.toUpperCase()}`, sub: '8790', run: () => openServiceUrl(8790, `http://127.0.0.1:8790/?task=${encodeURIComponent(term.toUpperCase())}`, { sameTab: currentPort === 8790 }) });
        }
      }
      for (const cmd of staticCommands()) {
        if (!lower || cmd.title.toLowerCase().includes(lower) || cmd.kw.toLowerCase().includes(lower)) {
          items.push(cmd);
        }
      }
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
        return `${g}<button type="button" class="v8-cmdk-item${idx === selectedIdx ? ' active' : ''}" data-cmdk-idx="${idx}">${icon(it.icon, 15)}<span class="v8-cmdk-item-title">${esc(it.title)}</span><span class="v8-cmdk-item-sub">${esc(it.sub)}</span></button>`;
      }).join('');
      listEl.innerHTML = html || '<div style="padding:20px;text-align:center;color:var(--dim);font-size:12.5px">无匹配命令</div>';
      listEl.querySelectorAll('[data-cmdk-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = currentItems[Number(btn.dataset.cmdkIdx)];
          close();
          item?.run();
        });
      });
    };

    const close = () => {
      host.hidden = true;
      host.innerHTML = '';
    };

    const open = () => {
      host.innerHTML = `
        <div class="v8-cmdk-backdrop" data-cmdk-close></div>
        <div class="v8-cmdk-dialog" role="dialog" aria-modal="true" aria-label="跨端快速切换">
          <div class="v8-cmdk-head">
            ${icon('search', 16)}
            <input id="v8CmdkInput" class="v8-cmdk-input" type="text" autocomplete="off" spellcheck="false" placeholder="跳转工作区、输入片名/演员/任务 ID 跨端直搜…">
            <kbd>Esc</kbd>
          </div>
          <div id="v8CmdkList" class="v8-cmdk-list"></div>
          <div class="v8-cmdk-foot">
            <span>↑↓ 选择 · Enter 执行</span>
            <span>PikPak Studio Suite</span>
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
      input?.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          selectedIdx = (selectedIdx + 1) % Math.max(1, currentItems.length);
          renderList(input.value);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          selectedIdx = (selectedIdx - 1 + Math.max(1, currentItems.length)) % Math.max(1, currentItems.length);
          renderList(input.value);
          return;
        }
        if (e.key === 'Enter' && currentItems[selectedIdx]) {
          e.preventDefault();
          const item = currentItems[selectedIdx];
          close();
          item.run();
        }
      });
      setTimeout(() => input?.focus(), 20);
    };

    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (host.hidden) open();
        else close();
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

    if (!document.documentElement.dataset.v8SvcLinkBound) {
      document.documentElement.dataset.v8SvcLinkBound = '1';
      document.addEventListener('click', async e => {
        const link = e.target.closest('a[data-svc-port]');
        if (!link) return;
        const port = Number(link.dataset.svcPort);
        if (!port || sharedSvcStatus[port] !== false) return;
        e.preventDefault();
        await openServiceUrl(port, link.href, { sameTab: false });
      });
    }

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
            body: JSON.stringify({ targets: [8790, 8791, 8792] }),
          }).then(r => r.json());
          if (res?.services) Object.assign(sharedSvcStatus, res.services);
          if (activeCurrentPort) sharedSvcStatus[activeCurrentPort] = true;
          renderServiceDots();
          const allOk = [8790, 8791, 8792].every(p => sharedSvcStatus[p]);
          toast(allOk ? '三端服务已全部就绪' : '部分服务启动较慢，请稍后再试', allOk ? 'ok' : 'warn');
        } catch (err) {
          toast('启动失败：' + (err?.message || err), 'bad');
        } finally {
          launchBtn.disabled = false;
          launchBtn.innerHTML = prevHtml;
        }
      });
    }

    renderServiceDots();
    refresh();
    mountCommandPalette({ currentPort: activeCurrentPort });
    return { refresh, svcStatus: sharedSvcStatus };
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
  };
})();
