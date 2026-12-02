(function () {
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const ico = (name, size = 13) => (window.PikPakUI?.icon ? window.PikPakUI.icon(name, size) : '');
  const fmtBytes = b => {
    const n = Number(b) || 0;
    if (n >= 1024 ** 4) return (n / 1024 ** 4).toFixed(2) + ' TB';
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    return Math.round(n / 1024) + ' KB';
  };
  const VIDEO_RE = /\.(?:mp4|m4v|mkv|avi|mov|wmv|mpg|mpeg|ts|webm|flv)$/i;

  function toast(msg, kind = 'info', action = null) {
    if (window.PikPakUI?.toast) {
      window.PikPakUI.toast(msg, kind, null, action);
      return;
    }
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  async function confirmAction(opts) {
    if (window.PikPakUI?.confirmModal) return window.PikPakUI.confirmModal(opts);
    return window.confirm(opts.message || opts.title || '确认操作？');
  }

  const activeOps = new Map();
  let opSeq = 0;
  let opRenderTimer = null;

  function renderLiveOps() {
    const host = $('#dmLiveProgress');
    if (!host) return;
    if (!activeOps.size) {
      host.hidden = true;
      if (opRenderTimer) { clearInterval(opRenderTimer); opRenderTimer = null; }
      window.PikPakUI?.reportBgTask?.({ id: 'dm-ops', port: 8792, status: 'idle', clear: true });
      return;
    }
    const entries = [...activeOps.values()];
    const cur = entries[entries.length - 1];
    const sec = Math.max(0, Math.floor((Date.now() - cur.started) / 1000));
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    const isDet = Number.isFinite(cur.pct);
    const extraCount = entries.length > 1 ? ` (+${entries.length - 1} 并发)` : '';
    host.innerHTML = `<div class="dm-lp-head">
        <span>${ico('refresh', 13)} ${esc(cur.label)}${esc(extraCount)}${cur.detail ? ` · <span class="muted">${esc(cur.detail)}</span>` : ''}</span>
        <div class="dm-lp-meta">
          <span class="muted tabular-nums">${isDet ? `${Math.round(cur.pct)}% · ` : ''}已耗时 ${mm}:${ss}</span>
          ${typeof cur.onCancel === 'function' ? '<button type="button" class="btn small danger-soft" id="dmCancelOpBtn">中止</button>' : ''}
        </div>
      </div>
      <div class="dm-lp-bar${isDet ? ' determinate' : ''}"><i style="${isDet ? `width:${Math.max(2, Math.min(100, Math.round(cur.pct)))}%` : ''}"></i></div>`;
    host.hidden = false;
    if (typeof cur.onCancel === 'function') {
      $('#dmCancelOpBtn')?.addEventListener('click', () => cur.onCancel());
    }
    if (!opRenderTimer) opRenderTimer = setInterval(renderLiveOps, 1000);
    window.PikPakUI?.reportBgTask?.({
      id: 'dm-ops', port: 8792, app: '网盘',
      label: cur.label, detail: cur.detail || ('已耗时 ' + mm + ':' + ss),
      pct: isDet ? cur.pct : NaN, status: 'running',
      url: 'http://127.0.0.1:8792/?tab=' + encodeURIComponent(state.tab || 'browse'),
    });
  }

  function startLiveOp(label, detail = '', opts = {}) {
    const id = ++opSeq;
    const rec = { id, label, detail, pct: opts.pct ?? NaN, onCancel: opts.onCancel || null, started: Date.now() };
    activeOps.set(id, rec);
    renderLiveOps();
    const stop = () => {
      activeOps.delete(id);
      renderLiveOps();
    };
    stop.update = patch => {
      Object.assign(rec, patch || {});
      renderLiveOps();
    };
    return stop;
  }

  async function withBtnBusy(btn, busyText, fn) {
    const stopOp = startLiveOp(busyText || '正在执行云盘任务…');
    if (!btn) {
      try { return await fn(stopOp); } finally { stopOp(); }
    }
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    try {
      return await fn(stopOp);
    } finally {
      stopOp();
      if (btn.isConnected) {
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    }
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || ('HTTP_' + res.status));
      err.code = data.error || ('HTTP_' + res.status);
      if (data.auth_required || /UNAUTHENTICATED|UNAUTHORIZED|TOKEN_EXPIRED/i.test(String(err.code))) {
        err.auth_required = true;
      }
      if (data.results) err.results = data.results;
      throw err;
    }
    return data;
  }

  async function trackAsyncJob(jobId, label, stopOp) {
    let cancelled = false;
    stopOp?.update({
      pct: 0,
      onCancel: async () => {
        if (cancelled) return;
        cancelled = true;
        try { await api(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }); toast('已发送中止指令，将在当前文件完成后停止', 'warn'); } catch {}
      },
    });
    while (true) {
      await new Promise(r => setTimeout(r, 600));
      const { job } = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      const pct = job.total > 0 ? (job.completed / job.total) * 100 : 100;
      const detail = `${job.completed}/${job.total} · 成功 ${job.succeeded}${job.failed ? ` · 失败 ${job.failed}` : ''}${job.current_item ? ` · ${job.current_item}` : ''}`;
      stopOp?.update({ label, detail, pct });
      if (job.status !== 'running') return job;
    }
  }

  const state = {
    tab: 'browse',
    prefix: '',
    page: 1,
    sort: 'size_desc',
    dedupPage: 1,
    dedupTotalPages: 1,
    dedupSafeAutoCount: 0,
    roots: [],
    selectedBrowse: new Set(),
    selectedDedup: new Set(),
    orgSuggestions: [],
    lastCheckedIdx: {},
    keeperOverrides: {},
    browseReqId: 0,
    dedupReqId: 0,
    orgReqId: 0,
    trashReqId: 0,
    folderTree: [],
    expandedTreePaths: new Set(),
    dedupCollapsedAll: false,
    opsLogs: [],
  };

  if (window.PikPakUI) {
    window.PikPakUI.initTheme(['#themeBtn'], ['drive-manager-theme']);
    window.PikPakUI.restoreAppRouteEarly?.(8792);
    window.PikPakUI.mountServiceLinks({ currentPort: 8792 });
  } else {
    const storedTheme = localStorage.getItem('drive-manager-theme') || 'dark';
    document.documentElement.dataset.theme = storedTheme;
    $('#themeBtn')?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('drive-manager-theme', next);
    });
  }

  function syncUrl(push = false) {
    try {
      const u = new URL(location.href);
      u.search = '';
      if (state.tab !== 'browse') u.searchParams.set('tab', state.tab);
      if (state.prefix) u.searchParams.set('prefix', state.prefix);
      const qVal = $('#browseSearch')?.value.trim();
      if (qVal) u.searchParams.set('q', qVal);
      if (state.sort !== 'size_desc') u.searchParams.set('sort', state.sort);
      if (state.page > 1) u.searchParams.set('page', String(state.page));
      const lv = $('#dedupLevel')?.value;
      if (lv && lv !== 'L1') u.searchParams.set('level', lv);
      const sf = $('#dedupSafety')?.value;
      if (sf) u.searchParams.set('safety', sf);
      history[push ? 'pushState' : 'replaceState'](null, '', u);
    } catch { /* ignore */ }
  }

  function bindShiftRange(selector, onToggle) {
    const boxes = [...document.querySelectorAll(selector)];
    boxes.forEach((chk, idx) => {
      chk.addEventListener('click', ev => {
        const last = state.lastCheckedIdx[selector];
        if (ev.shiftKey && Number.isInteger(last) && last >= 0 && last < boxes.length && last !== idx) {
          const [from, to] = last < idx ? [last, idx] : [idx, last];
          const targetState = chk.checked;
          for (let i = from; i <= to; i += 1) {
            boxes[i].checked = targetState;
            onToggle(boxes[i], targetState);
          }
        } else {
          onToggle(chk, chk.checked);
        }
        state.lastCheckedIdx[selector] = idx;
      });
    });
  }


  async function loadFolderTree() {
    try {
      const res = await fetch('/api/folders').then(r => r.ok ? r.json() : null);
      if (res?.ok && Array.isArray(res.folders)) {
        state.folderTree = res.folders;
        renderFolderTree();
        renderStorageTreemap();
        return;
      }
    } catch { /* fallback to roots */ }
    state.folderTree = (state.roots || [])
      .filter(r => r.root_dir && !r.root_dir.startsWith('('))
      .map(r => ({ path: r.root_dir, name: r.root_dir, depth: 1, parent: '', count: r.items || 0, bytes: r.bytes || 0 }));
    renderFolderTree();
    renderStorageTreemap();
  }

  function renderStorageTreemap() {
    const viz = $('#dmStorageViz');
    const bar = $('#dmCompBar');
    const svg = $('#dmTreemapSvg');
    const hint = $('#dmVizHint');
    if (!viz || !bar || !svg) return;
    const tops = (state.folderTree || []).filter(n => n.depth === 1 && Number(n.bytes) > 0).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    if (!tops.length) { viz.hidden = true; return; }
    viz.hidden = false;
    const total = tops.reduce((s, n) => s + (Number(n.bytes) || 0), 0) || 1;
    const palette = [
      { fill: 'rgba(124,151,255,.32)', solid: '#7c97ff', stroke: 'rgba(124,151,255,.65)' },
      { fill: 'rgba(52,211,153,.28)',  solid: '#34d399', stroke: 'rgba(52,211,153,.60)' },
      { fill: 'rgba(232,176,72,.28)',  solid: '#e8b048', stroke: 'rgba(232,176,72,.60)' },
      { fill: 'rgba(56,189,248,.28)',  solid: '#38bdf8', stroke: 'rgba(56,189,248,.60)' },
      { fill: 'rgba(242,99,120,.26)',  solid: '#f26378', stroke: 'rgba(242,99,120,.58)' },
      { fill: 'rgba(167,139,250,.28)', solid: '#a78bfa', stroke: 'rgba(167,139,250,.58)' },
    ];
    const items = tops.slice(0, 8);
    bar.innerHTML = items.map((n, i) => {
      const pct = Math.max(1.5, ((n.bytes || 0) / total) * 100);
      const col = palette[i % palette.length];
      return `<div class="dm-comp-seg" data-tm-path="${esc(n.path)}" style="width:${pct.toFixed(2)}%;background:${col.solid}" title="${esc(n.name)} · ${fmtBytes(n.bytes)} (${pct.toFixed(1)}%)"></div>`;
    }).join('');

    // Binary split treemap layout inside 800x180 SVG
    const rects = [];
    function layoutNodes(list, x, y, w, h) {
      if (!list.length || w <= 2 || h <= 2) return;
      if (list.length === 1) { rects.push({ node: list[0], x, y, w, h }); return; }
      const sum = list.reduce((s, n) => s + (Number(n.bytes) || 1), 0);
      let acc = 0, split = 1;
      for (let i = 0; i < list.length - 1; i++) {
        acc += (Number(list[i].bytes) || 1);
        split = i + 1;
        if (acc >= sum / 2) break;
      }
      const left = list.slice(0, split);
      const right = list.slice(split);
      const ratio = left.reduce((s, n) => s + (Number(n.bytes) || 1), 0) / sum;
      if (w >= h) {
        const lw = w * ratio;
        layoutNodes(left, x, y, lw, h);
        layoutNodes(right, x + lw, y, w - lw, h);
      } else {
        const lh = h * ratio;
        layoutNodes(left, x, y, w, lh);
        layoutNodes(right, x, y + lh, w, h - lh);
      }
    }
    layoutNodes(items, 2, 2, 796, 176);
    svg.innerHTML = rects.map((r, i) => {
      const col = palette[i % palette.length];
      const pad = 2;
      const rx = r.x + pad, ry = r.y + pad, rw = Math.max(4, r.w - pad * 2), rh = Math.max(4, r.h - pad * 2);
      const pct = (((r.node.bytes || 0) / total) * 100).toFixed(1);
      const showLbl = rw > 76 && rh > 34;
      const showSub = rw > 84 && rh > 52;
      return `<g class="dm-tm-node" data-tm-path="${esc(r.node.path)}" data-tm-info="${esc(r.node.name)} · ${esc(fmtBytes(r.node.bytes))} (${pct}%) · ${Number(r.node.count || 0)} 项">
        <rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" rx="6" fill="${col.fill}" stroke="${col.stroke}" stroke-width="1"></rect>
        ${showLbl ? `<text x="${(rx + 9).toFixed(1)}" y="${(ry + 21).toFixed(1)}" fill="var(--ink)" font-size="12" font-weight="650">${esc(r.node.name.slice(0, Math.max(6, Math.floor(rw / 9))))}</text>` : ''}
        ${showSub ? `<text x="${(rx + 9).toFixed(1)}" y="${(ry + 39).toFixed(1)}" fill="var(--muted)" font-family="ui-monospace,Consolas,monospace" font-size="11">${esc(fmtBytes(r.node.bytes))} · ${pct}%</text>` : ''}
      </g>`;
    }).join('');

    const drill = path => {
      state.prefix = path || '';
      state.page = 1;
      renderFolderTree();
      loadBrowse();
      toast('已下钻目录：' + (path || '全部根目录'), 'info');
    };
    bar.querySelectorAll('[data-tm-path]').forEach(el => {
      el.addEventListener('click', () => drill(el.dataset.tmPath));
    });
    svg.querySelectorAll('.dm-tm-node').forEach(g => {
      g.addEventListener('mouseenter', () => { if (hint) hint.textContent = g.dataset.tmInfo || ''; });
      g.addEventListener('click', () => drill(g.dataset.tmPath));
    });
  }

  function renderFolderTree() {
    const listEl = $('#dmFolderTreeList');
    if (!listEl) return;
    const nodes = state.folderTree || [];
    if (!nodes.length) {
      listEl.innerHTML = '<div class="muted" style="padding:10px;font-size:12px">暂无目录数据</div>';
      return;
    }
    const topNodes = nodes.filter(n => n.depth === 1);
    const byParent = new Map();
    for (const n of nodes) {
      if (n.depth > 1) {
        if (!byParent.has(n.parent)) byParent.set(n.parent, []);
        byParent.get(n.parent).push(n);
      }
    }
    const renderNode = (node) => {
      const active = state.prefix === node.path;
      const children = byParent.get(node.path) || [];
      const hasKids = children.length > 0;
      const expanded = hasKids && (state.expandedTreePaths.has(node.path) || state.prefix.startsWith(node.path + '/') || (node.depth === 1 && active));
      const depthCls = node.depth > 1 ? ' depth-' + Math.min(3, node.depth) : '';
      let out = `<div class="dm-tree-row">${hasKids ? `<button type="button" class="dm-tree-exp" data-tree-exp="${esc(node.path)}" title="展开 / 折叠子目录">${expanded ? '▾' : '▸'}</button>` : '<span style="width:18px;flex-shrink:0"></span>'}<button type="button" class="dm-tree-item${depthCls}${active ? ' active' : ''}" data-tree-path="${esc(node.path)}" title="${esc(node.path)}"><span class="dm-tree-name">${node.depth === 1 ? ico('folder', 12) : ''}${esc(node.name)}</span><span class="dm-tree-meta">${node.count ? node.count : ''}</span></button></div>`;
      if (expanded) {
        for (const ch of children.slice(0, 24)) out += renderNode(ch);
      }
      return out;
    };
    let html = `<button type="button" class="dm-tree-item${!state.prefix ? ' active' : ''}" data-tree-path=""><span class="dm-tree-name">${ico('hardDrive', 12)}全部根目录</span></button>`;
    for (const tn of topNodes) html += renderNode(tn);
    listEl.innerHTML = html;
    listEl.querySelectorAll('[data-tree-exp]').forEach(btn => {
      btn.onclick = ev => {
        ev.stopPropagation();
        const p = btn.dataset.treeExp;
        if (state.expandedTreePaths.has(p)) state.expandedTreePaths.delete(p);
        else state.expandedTreePaths.add(p);
        renderFolderTree();
      };
    });
    listEl.querySelectorAll('[data-tree-path]').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.treePath || '';
        state.page = 1;
        syncUrl(true);
        renderFolderTree();
        loadBrowse();
      };
    });
  }

  function renderBreadcrumbs() {
    const el = $('#browseBreadcrumbs');
    if (!el) return;
    if (!state.prefix) {
      el.innerHTML = '';
      return;
    }
    const parts = state.prefix.split('/').filter(Boolean);
    let acc = '';
    const crumbs = [`<button type="button" class="crumb-btn" data-crumb="">全部根目录</button>`];
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      crumbs.push(`<span class="crumb-sep">/</span><button type="button" class="crumb-btn" data-crumb="${esc(acc)}">${esc(seg)}</button>`);
    }
    el.innerHTML = crumbs.join('');
    renderFolderTree();
    el.querySelectorAll('[data-crumb]').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.crumb || '';
        state.page = 1;
        syncUrl(true);
        loadBrowse();
        loadOverview();
      };
    });
  }

  async function loadOverview() {
    const ov = await api('/api/overview');
    const c = ov.counts || {};
    $('#overviewPill').textContent = `${Number(c.active_files || 0).toLocaleString()} 文件 · ${fmtBytes(c.active_bytes)} · 隔离 ${Number(c.trashed_count || 0)}`;
    if ($('#kpiFiles')) $('#kpiFiles').textContent = Number(c.active_files || 0).toLocaleString();
    if ($('#kpiBytes')) $('#kpiBytes').textContent = fmtBytes(c.active_bytes);
    if ($('#kpiTrashed')) $('#kpiTrashed').textContent = Number(c.trashed_count || 0).toLocaleString();
    const ageH = ov.snapshot_age_hours;
    const snapEl = $('#snapshotPill');
    if (snapEl) {
      snapEl.classList.remove('warn');
      const m = ov.meta || {};
      const fmtLocal = iso => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '未知');
      snapEl.title = `最新同步：${fmtLocal(ov.latest_sync_at)}\n增量扫描：${fmtLocal(m.last_delta_scan_at)}\n全盘扫描：${fmtLocal(m.last_full_scan_at)}`;
      if (ageH == null) {
        snapEl.textContent = '快照：未知';
      } else if (ageH >= 24) {
        snapEl.classList.add('warn');
        const days = Math.floor(ageH / 24);
        snapEl.textContent = `快照：${days}天前（建议同步）`;
      } else {
        snapEl.textContent = ageH === 0 ? '快照：刚刚同步' : `快照：${ageH}h 前`;
      }
    }
    state.roots = ov.roots || [];
    loadFolderTree();
    const chips = [''].concat((ov.roots || []).slice(0, 12).map(r => r.root_dir).filter(r => r && !r.startsWith('(')));
    $('#rootChips').innerHTML = chips.map(p =>
      `<button class="chip ${state.prefix === p ? 'active' : ''}" data-prefix="${esc(p)}">${esc(p || '全部目录')}</button>`
    ).join('');
    $('#rootChips').querySelectorAll('.chip').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.prefix || '';
        state.page = 1;
        syncUrl(true);
        loadBrowse();
        loadOverview();
      };
    });
  }

  function updateBrowseSelectionBar() {
    const selCount = state.selectedBrowse.size;
    const bar = $('#browseSelBar');
    const lbl = $('#browseSelCount');
    if (bar) bar.hidden = selCount === 0;
    if (lbl) lbl.textContent = `已选 ${selCount} 项`;
  }

  function updateBrowseStatsBar(res) {
    updateBrowseSelectionBar();
    const bar = $('#browseStatsBar');
    if (!bar) return;
    const qVal = $('#browseSearch')?.value.trim() || '';
    const qChip = qVal
      ? `<span>关键词：<b>“${esc(qVal)}”</b> <button type="button" id="clearBrowseSearchBtn" class="clear-inline-btn" title="清除关键词">× 清除</button></span>`
      : '';
    bar.innerHTML = `
      <span>目录：<b>${esc(state.prefix || '全部目录')}</b></span>
      ${qChip}
      <span>共 <b>${Number(res.total || 0).toLocaleString()}</b> 项</span>
    `;
    const clrBtn = $('#clearBrowseSearchBtn');
    if (clrBtn) {
      clrBtn.onclick = () => {
        if ($('#browseSearch')) $('#browseSearch').value = '';
        state.page = 1;
        syncUrl();
        loadBrowse();
      };
    }
  }

  function renderCatalogLink(item) {
    if (item.scene_id) {
      const isLikely = item.scene_tier === 'likely';
      const tierText = item.scene_tier === 'complete' ? '云盘完整匹配' : item.scene_tier === 'clip' ? '片段匹配' : '疑似模糊匹配';
      const titleText = item.scene_title || item.scene_id;
      const shortTitle = titleText.length > 22 ? `${titleText.slice(0, 21)}…` : titleText;
      const actorsText = Array.isArray(item.scene_actors) && item.scene_actors.length ? item.scene_actors.join(', ') : '未标注';
      const tipLines = [
        `在 8791 片库检索打开关联场次：`,
        `厂牌：${item.scene_studio || '未知'}`,
        `场次：${titleText}`,
        `演员：${actorsText}`,
        ...(item.scene_date ? [`日期：${item.scene_date}`] : []),
        `状态：${tierText}`,
      ].join('\n');
      return `<a class="badge ${isLikely ? 'warn' : 'ok'} v7-link-pill" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/?scene=${encodeURIComponent(item.scene_id)}" title="${esc(tipLines)}">${ico('film', 11)}${isLikely ? '疑似 · ' : ''}${esc(shortTitle)}</a>`;
    }
    if (item.kind !== 'folder' && item.catalog_search_q) {
      return `<a class="badge muted v7-link-pill" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/?scope=all&q=${encodeURIComponent(item.catalog_search_q)}" title="前往 8791 片库检索搜索：${esc(item.catalog_search_q)}">${ico('search', 11)}搜片库</a>` +
        (item.standardized === false ? `<a class="badge muted v7-link-pill" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?q=${encodeURIComponent(item.name || '')}" title="送入 8790 视觉工作台溯源">${ico('crosshair', 11)}溯源</a>` : '');
    }
    return '';
  }

  const PLAYABLE_VIDEO_RE = /\.(?:mp4|m4v|mkv|avi|mov|wmv|ts|webm|flv|mpg|mpeg)$/i;
  function isPlayableItem(item) {
    if (!item || item.kind === 'folder') return false;
    if (typeof item.playable === 'boolean') return item.playable;
    return PLAYABLE_VIDEO_RE.test(item.name || '');
  }
  function renderTypeAndStdBadges(item) {
    const fk = item.file_kind || (item.kind === 'folder' ? 'folder' : (PLAYABLE_VIDEO_RE.test(item.name || '') ? 'video' : /\.(?:jpg|jpeg|png|webp|gif|bmp)$/i.test(item.name || '') ? 'image' : 'other'));
    const badges = [];
    if (item.protected) badges.push('<span class="badge muted">保留区</span>');
    if (item.is_duplicate) badges.push('<span class="badge bad">重复</span>');
    if (fk === 'folder') {
      const fakeVideoName = PLAYABLE_VIDEO_RE.test(item.name || '');
      badges.push(`<span class="badge muted" title="${fakeVideoName ? '该条目在云盘里实际为文件夹（仅名称带有视频后缀），可点击进入内部' : '云盘目录'}">${ico('folder', 11)}${fakeVideoName ? '云盘目录(后缀.mp4)' : '文件夹'}</span>`);
    } else if (fk === 'image') {
      badges.push('<span class="badge muted">图片</span>');
    } else if (fk === 'other') {
      badges.push('<span class="badge muted">非视频</span>');
    } else {
      if (item.standardized === false) badges.push('<span class="badge warn">待规范命名</span>');
      else if (item.standardized === true) badges.push('<span class="badge ok">规范</span>');
    }
    const cat = renderCatalogLink(item);
    if (cat) badges.push(cat);
    return badges.join('');
  }


  function openFileInspector(item) {
    const el = $('#dmInspector');
    if (!el || !item) return;
    const playable = isPlayableItem(item);
    el.innerHTML = `<div class="dm-insp-head">
        <h3 title="${esc(item.name)}">${ico(item.kind === 'folder' ? 'folder' : playable ? 'fileVideo' : 'file', 15)} ${esc(item.name)}</h3>
        <button type="button" class="v7-modal-close" id="dmInspClose" title="关闭 (Esc)">×</button>
      </div>
      <div class="dm-insp-body">
        <div style="display:flex;flex-wrap:wrap;gap:6px">${renderTypeAndStdBadges(item)}</div>
        <div class="dm-insp-kv">
          <div class="dm-insp-k">完整路径</div><div class="dm-insp-v"><code>${esc(item.path || '-')}</code></div>
          <div class="dm-insp-k">文件大小</div><div class="dm-insp-v tabular-nums">${item.kind === 'folder' ? '目录' : fmtBytes(item.size)}</div>
          <div class="dm-insp-k">视频画质</div><div class="dm-insp-v tabular-nums">${item.height ? `${item.height}p` : '—'}</div>
          <div class="dm-insp-k">SHA-1</div><div class="dm-insp-v"><code>${esc(item.sha1 || '未记录')}</code></div>
          ${item.scene_title ? `<div class="dm-insp-k">关联场次</div><div class="dm-insp-v"><b>${esc(item.scene_title)}</b>${item.scene_studio ? ` · ${esc(item.scene_studio)}` : ''}</div>` : ''}
        </div>
      </div>
      <div class="dm-insp-foot">
        ${playable ? `<button type="button" class="btn small" id="dmInspPlay">${ico('play', 12)}播放正片</button>` : ''}
        ${item.kind !== 'folder' ? `<button type="button" class="btn small secondary" id="dmInspOrg">${ico('tag', 12)}送入命名归档</button>` : ''}
        ${item.scene_id ? `<a class="btn small secondary" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/?scene=${encodeURIComponent(item.scene_id)}">${ico('film', 12)}片库详情</a>` : ''}
        ${item.standardized === false && item.kind !== 'folder' ? `<a class="btn small secondary" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?q=${encodeURIComponent(item.name)}">${ico('crosshair', 12)}视觉溯源</a>` : ''}
      </div>`;
    el.hidden = false;
    $('#dmInspClose')?.addEventListener('click', () => {
      el.hidden = true;
      $('#browseBody')?.querySelectorAll('tr.insp-active').forEach(r => r.classList.remove('insp-active'));
    });
    $('#dmInspPlay')?.addEventListener('click', () => playFile(item.file_id));
    $('#dmInspOrg')?.addEventListener('click', async () => {
      el.hidden = true;
      document.querySelector('.tab[data-tab="organize"]')?.click();
      await loadOrganizePreview([item.file_id]);
    });
  }
  const isGlobalModalOpen = () => {
    const cmdk = document.getElementById('v8CmdkHost');
    const v7m = document.getElementById('v7ModalHost');
    return Boolean((cmdk && !cmdk.hidden) || (v7m && !v7m.hidden));
  };
  document.addEventListener('keydown', e => {
    if (isGlobalModalOpen()) return;
    if (e.key === 'Escape' && $('#dmInspector') && !$('#dmInspector').hidden) {
      $('#dmInspector').hidden = true;
      $('#browseBody')?.querySelectorAll('tr.insp-active').forEach(r => r.classList.remove('insp-active'));
    }
  });

  async function loadBrowse() {
    const reqId = ++state.browseReqId;
    renderBreadcrumbs();
    $('#browseBody').innerHTML = Array.from({ length: 6 }, () =>
      `<tr><td colspan="6"><div class="v7-skeleton" style="height:22px;width:100%"></div></td></tr>`
    ).join('');
    const qs = new URLSearchParams({
      prefix: state.prefix,
      q: $('#browseSearch').value.trim(),
      ext: $('#browseExt').value.trim(),
      min_size_mb: $('#browseMinMb').value.trim(),
      only_dup: $('#browseOnlyDup').checked ? '1' : '',
      only_unstd: $('#browseOnlyUnstd').checked ? '1' : '',
      sort: state.sort,
      page: String(state.page),
      page_size: '80',
    });
    const res = await api('/api/browse?' + qs.toString());
    if (reqId !== state.browseReqId) return;
    const fmtResPill = h => {
      const n = Number(h) || 0;
      if (!n) return '<span class="muted">—</span>';
      if (n >= 2160) return '<span class="res-pill uhd">4K</span>';
      if (n >= 1080) return `<span class="res-pill fhd">${n}p</span>`;
      if (n >= 720) return `<span class="res-pill hd">${n}p</span>`;
      return `<span class="res-pill">${n}p</span>`;
    };
    $('#browseBody').innerHTML = (res.items || []).map(item => `
      <tr class="${state.selectedBrowse.has(item.file_id) ? 'row-selected' : ''}">
        <td><input type="checkbox" class="browse-chk" data-id="${esc(item.file_id)}" ${state.selectedBrowse.has(item.file_id) ? 'checked' : ''}></td>
        <td>
          <div class="file-name-cell">${item.kind === 'folder'
            ? `<button type="button" class="folder-link" data-folder-path="${esc(item.path)}" title="进入目录：${esc(item.path)}">${ico('folder', 14)}${esc(item.name)}</button>`
            : `${ico(isPlayableItem(item) ? 'fileVideo' : 'file', 14)}<b>${esc(item.name)}</b>`}</div>
          <div class="muted">${esc(item.path)}</div>
        </td>
        <td class="tabular-nums">${item.kind === 'folder' ? '—' : fmtBytes(item.size)}</td>
        <td class="tabular-nums">${fmtResPill(item.height)}</td>
        <td>
          <div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center">
            ${renderTypeAndStdBadges(item)}
          </div>
        </td>
        <td>
          ${isPlayableItem(item) ? `<button class="btn small secondary play-btn" data-id="${esc(item.file_id)}">${ico('play', 11)}播放</button>`
            : item.kind === 'folder' ? `<button class="btn small secondary open-folder-btn" data-folder-path="${esc(item.path)}">打开</button>`
            : '<span class="muted">-</span>'}
        </td>
      </tr>
    `).join('') || '<tr><td colspan="6" class="muted">无匹配记录</td></tr>';

    state.lastCheckedIdx['.browse-chk'] = null;
    bindShiftRange('.browse-chk', (chk, checked) => {
      if (checked) state.selectedBrowse.add(chk.dataset.id);
      else state.selectedBrowse.delete(chk.dataset.id);
      chk.closest('tr')?.classList.toggle('row-selected', checked);
      updateBrowseStatsBar(res);
    });
    $('#browseBody').querySelectorAll('.folder-link, .open-folder-btn').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.folderPath || '';
        state.page = 1;
        syncUrl(true);
        loadBrowse();
        loadOverview();
      };
    });
    $('#browseBody').querySelectorAll('.play-btn').forEach(btn => {
      btn.onclick = () => playFile(btn.dataset.id);
    });
    const itemById = new Map((res.items || []).map(it => [it.file_id, it]));
    $('#browseBody').querySelectorAll('tr').forEach(tr => {
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', ev => {
        if (ev.target.closest('input, button, a')) return;
        const fid = tr.querySelector('.browse-chk')?.dataset.id;
        const item = itemById.get(fid);
        if (!item) return;
        $('#browseBody').querySelectorAll('tr.insp-active').forEach(r => r.classList.remove('insp-active'));
        tr.classList.add('insp-active');
        openFileInspector(item);
      });
    });
    updateBrowseStatsBar(res);
    const maxPage = Math.max(1, Math.ceil((res.total || 0) / (res.page_size || 80)));
    $('#browsePager').innerHTML = `<span class="muted tabular-nums">共 ${res.total} 项 · 第 ${res.page}/${maxPage} 页</span>
      <button class="btn small secondary" id="prevPage" ${state.page <= 1 ? 'disabled' : ''}>上一页</button>
      <button class="btn small secondary" id="nextPage" ${state.page >= maxPage ? 'disabled' : ''}>下一页</button>`;
    if ($('#prevPage')) $('#prevPage').onclick = () => { if (state.page > 1) { state.page--; syncUrl(); loadBrowse(); } };
    if ($('#nextPage')) $('#nextPage').onclick = () => { if (state.page < maxPage) { state.page++; syncUrl(); loadBrowse(); } };
  }

  async function playFile(fileId) {
    try {
      await api('/api/play', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file_id: fileId }),
      });
      toast('已调用 PotPlayer 播放', 'ok');
    } catch (e) {
      if (e?.auth_required && window.PikPakUI?.promptPikPakAuth) {
        window.PikPakUI.promptPikPakAuth({ actionLabel: 'PotPlayer 播放', onAuthed: () => playFile(fileId) });
        return;
      }
      toast('播放失败：' + e.message, 'bad');
    }
  }

  function extractL3TaskId(g, ev) {
    if (ev?.task_id) return String(ev.task_id);
    const m = /^(TW-\d+):/.exec(String(g.key_hash || ''));
    return m ? m[1] : '';
  }

  let lastDedupReclaimTotal = 0;
  let lastDedupGroupsMap = new Map();
  function updateReclaimHud() {
    const hud = $('#dmReclaimHud');
    const lbl = $('#dmReclaimLabel');
    const afterEl = $('#dmReclaimAfter');
    const fill = $('#dmReclaimFill');
    if (!hud || !lbl || !fill) return;
    let selectedBytes = 0;
    for (const gid of state.selectedDedup) {
      const g = lastDedupGroupsMap.get(gid);
      if (g) selectedBytes += Number(g.reclaimable_bytes || 0);
    }
    const targetBytes = state.selectedDedup.size > 0 ? selectedBytes : lastDedupReclaimTotal;
    if (!lastDedupReclaimTotal && !selectedBytes) { hud.hidden = true; return; }
    hud.hidden = false;
    const pct = lastDedupReclaimTotal > 0 ? Math.min(100, Math.round((targetBytes / lastDedupReclaimTotal) * 100)) : 0;
    lbl.textContent = state.selectedDedup.size > 0
      ? `已选 ${state.selectedDedup.size} 组 · 预计释放 ${fmtBytes(selectedBytes)}`
      : `当前筛选可释放总计 ${fmtBytes(lastDedupReclaimTotal)}`;
    const totalDrive = Number(state.overviewBytes || 0);
    if (afterEl) {
      afterEl.textContent = totalDrive > 0
        ? `清理后预计剩余 ${fmtBytes(Math.max(0, totalDrive - targetBytes))}（减重 ${((targetBytes / totalDrive) * 100).toFixed(1)}%）`
        : `占当前筛选冗余 ${pct}%`;
    }
    fill.style.width = (state.selectedDedup.size > 0 ? Math.max(4, pct) : 100) + '%';
  }

  function updateIsolateBtnText() {
    const btn = $('#isolateSelectedBtn');
    if (!btn) return;
    const cnt = state.selectedDedup.size;
    btn.disabled = cnt === 0;
    btn.textContent = cnt ? `隔离所选 (${cnt})` : '隔离所选组';
    updateReclaimHud();
  }


  function renderDedupTargetRow(g, k, t) {
    const hDiff = k?.height && t.height && k.height !== t.height
      ? `<span class="dedup-diff-chip ${t.height < k.height ? 'worse' : 'better'}">${t.height}p vs ${k.height}p</span>`
      : (t.height ? `<span class="dedup-diff-chip same">${t.height}p</span>` : '');
    const sDiffBytes = k && Number.isFinite(Number(k.size)) && Number.isFinite(Number(t.size)) ? (Number(t.size) - Number(k.size)) : 0;
    const sDiff = Math.abs(sDiffBytes) > 1024 * 1024
      ? `<span class="dedup-diff-chip ${sDiffBytes < 0 ? 'worse' : 'better'}">${sDiffBytes < 0 ? '-' : '+'}${fmtBytes(Math.abs(sDiffBytes))}</span>`
      : '';
    return `<div class="target-row"><span class="tabular-nums" style="overflow-wrap:anywhere">${esc(t.path)} <span class="muted">(${fmtBytes(t.size)})</span> ${hDiff}${sDiff}</span><div style="display:inline-flex;gap:5px;flex-shrink:0">${g.status === 'open' && k && g.level !== 'L4' ? `<button type="button" class="swap-keeper-btn" data-swap-group="${esc(g.group_id)}" data-swap-id="${esc(t.file_id)}" title="将此文件反转设为保留基准">设为保留</button>` : ''}${PLAYABLE_VIDEO_RE.test(t.name || '') && g.level !== 'L4' ? `<button class="btn small secondary play-btn" data-id="${esc(t.file_id)}">${ico('play', 11)}播放</button>` : ''}</div></div>`;
  }

  async function loadDedup() {
    const reqId = ++state.dedupReqId;
    $('#dedupList').innerHTML = Array.from({ length: 3 }, () =>
      `<div class="v7-skeleton" style="height:110px;width:100%"></div>`
    ).join('');
    const level = $('#dedupLevel').value;
    const status = $('#dedupStatus').value;
    const safety = $('#dedupSafety')?.value || '';
    const subtype = $('#dedupSubtype')?.value || '';
    const q = $('#dedupSearch')?.value.trim() || '';
    const sort = $('#dedupSort')?.value || 'reclaim_desc';
    const qs = new URLSearchParams({
      level, status, safety, subtype, q, sort,
      page: String(state.dedupPage), page_size: '50',
    });
    const res = await api('/api/dedup?' + qs.toString());
    if (reqId !== state.dedupReqId) return;
    state.dedupTotalPages = Math.max(1, Number(res.total_pages || 1));
    state.dedupSafeAutoCount = Number(res.safe_auto_groups || 0);
    if ($('#dedupSubtype') && res.subtypes) {
      const prev = subtype;
      const entries = Object.entries(res.subtypes).sort((a, b) => b[1] - a[1]);
      $('#dedupSubtype').innerHTML = '<option value="">全部子类型</option>' + entries.map(([k, n]) =>
        `<option value="${esc(k)}" ${k === prev ? 'selected' : ''}>${esc(k)} (${n})</option>`
      ).join('');
    }
    lastDedupReclaimTotal = Number(res.total_reclaimable_bytes || 0);
    lastDedupGroupsMap = new Map((res.groups || []).map(g => [String(g.group_id), g]));
    $('#dedupSummaryText').textContent = `共 ${res.total} 组 · 第 ${res.page}/${state.dedupTotalPages} 页 · 可释放 ${fmtBytes(res.total_reclaimable_bytes || 0)} · safe_auto ${state.dedupSafeAutoCount} 组`;
    if ($('#selectAllDedup')) $('#selectAllDedup').checked = false;
    updateIsolateBtnText();

    // Update ALL 4 dedup level tabs simultaneously from res.level_totals
    const lt = res.level_totals || null;
    document.querySelectorAll('#dedupLevelTabs .lvl-tab').forEach(tabBtn => {
      const lvKey = tabBtn.dataset.level ?? '';
      const info = lt ? (lvKey ? lt[lvKey] : lt.all) : (lvKey === (level ?? '') ? { count: res.total, bytes: res.total_reclaimable_bytes } : null);
      if (!info) return;
      let badge = tabBtn.querySelector('.lvl-saving');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'lvl-saving tabular-nums';
        tabBtn.appendChild(badge);
      }
      badge.textContent = info.count > 0 ? fmtBytes(info.bytes || 0) : '0';
    });

    $('#dedupList').innerHTML = (res.groups || []).map(g => {
      const ev = g.evidence || {};
      let k = ev.keeper;
      let targets = [...(ev.targets || [])];
      const overrideId = state.keeperOverrides[g.group_id];
      if (overrideId && k && targets.some(t => t.file_id === overrideId)) {
        const picked = targets.find(t => t.file_id === overrideId);
        targets = [k, ...targets.filter(t => t.file_id !== overrideId)];
        k = picked;
      }
      const l3Task = g.level === 'L3' ? extractL3TaskId(g, ev) : '';
      const diffHeights = k && targets.length
        ? targets.map(t => (k.height && t.height && k.height !== t.height) ? `${k.height}p vs ${t.height}p` : '').filter(Boolean)[0]
        : '';
      return `<div class="dedup-card${state.dedupCollapsedAll ? ' is-collapsed' : ''}" data-group-card="${esc(g.group_id)}">
        <div class="dedup-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <button type="button" class="dedup-collapse-btn" title="折叠 / 展开详情">${state.dedupCollapsedAll ? '▸' : '▾'}</button>
            ${g.status === 'open' && targets.length ? `<input type="checkbox" class="dedup-chk" data-group="${esc(g.group_id)}" ${state.selectedDedup.has(g.group_id) ? 'checked' : ''}>` : ''}
            <span class="badge ${g.level === 'L1' ? 'bad' : 'warn'}">${esc(g.level)} · ${esc(ev.subtype || '')}</span>
            <span class="badge ${ev.safety === 'safe_auto' ? 'ok' : 'muted'}">${esc(ev.safety || g.status)}</span>
            <span class="size-diff-pill tabular-nums">可省 ${fmtBytes(g.reclaimable_bytes)}${diffHeights ? ` · ${esc(diffHeights)}` : ''}</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${l3Task ? `<a class="btn small secondary" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?task=${encodeURIComponent(l3Task)}" title="在 8790 工作台核对任务 ${esc(l3Task)}">${ico('crosshair', 12)}核对 ${esc(l3Task)}</a>` : ''}
            ${g.status === 'open' && targets.length ? `<button class="btn small danger-soft isolate-btn" data-group="${esc(g.group_id)}" data-level="${esc(g.level)}">${ico('trash', 12)}移入隔离</button>` : ''}
            ${g.status === 'open' ? `<button class="btn small ghost dismiss-btn" data-group="${esc(g.group_id)}">忽略</button>` : ''}
          </div>
        </div>
        <div class="dedup-grid">
          <div class="side-box keep">
            <div class="side-box-label">建议保留基准</div>
            <div class="side-box-name">${k ? esc(k.name) : '（无保留基准）'}</div>
            ${k ? `<div class="target-row"><span class="muted tabular-nums" style="overflow-wrap:anywhere">${esc(k.path)} · ${fmtBytes(k.size)}${k.height ? ` · ${k.height}p` : ''}</span>${PLAYABLE_VIDEO_RE.test(k.name || '') ? `<button class="btn small secondary play-btn" data-id="${esc(k.file_id)}">${ico('play', 11)}播放</button>` : ''}</div>` : ''}
          </div>
          <div class="side-box">
            <div class="side-box-label">待处理冗余 (${targets.length})</div>
            ${targets.map(t => renderDedupTargetRow(g, k, t)).join('') || '<div class="muted">白名单豁免，无隔离项</div>'}
          </div>
        </div>
      </div>`;
    }).join('') || '<div class="muted">暂无匹配的重复组，可调整筛选或点击上方“重新分析”。</div>';

    state.lastCheckedIdx['.dedup-chk'] = null;
    bindShiftRange('.dedup-chk', (chk, checked) => {
      if (checked) state.selectedDedup.add(chk.dataset.group);
      else state.selectedDedup.delete(chk.dataset.group);
      updateIsolateBtnText();
    });
    $('#dedupList').querySelectorAll('.dedup-collapse-btn').forEach(b => {
      b.onclick = () => {
        const card = b.closest('.dedup-card');
        if (!card) return;
        const collapsed = card.classList.toggle('is-collapsed');
        b.textContent = collapsed ? '▸' : '▾';
      };
    });
    $('#dedupList').querySelectorAll('.play-btn').forEach(b => { b.onclick = () => playFile(b.dataset.id); });
    const bindSwapButtons = scope => {
      scope.querySelectorAll('.swap-keeper-btn').forEach(b => {
        b.onclick = async () => {
          const gid = b.dataset.swapGroup;
          const fid = b.dataset.swapId;
          if (!gid || !fid) return;
          b.disabled = true;
          try {
            const resp = await api('/api/dedup/swap-keeper', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ group_id: gid, keeper_file_id: fid }),
            });
            delete state.keeperOverrides[gid];
            toast('已将所选文件反转设为保留基准并落库', 'ok');
            const cardEl = b.closest('.dedup-card');
            const updatedG = resp?.group;
            if (cardEl && updatedG?.evidence) {
              const ev2 = updatedG.evidence;
              const k2 = ev2.keeper;
              const targets2 = ev2.targets || [];
              const keepBox = cardEl.querySelector('.side-box.keep');
              const remBox = cardEl.querySelector('.side-box:not(.keep)');
              if (keepBox && k2) {
                keepBox.innerHTML = `<div class="side-box-label">建议保留基准</div>
                  <div class="side-box-name">${esc(k2.name)}</div>
                  <div class="target-row"><span class="muted tabular-nums" style="overflow-wrap:anywhere">${esc(k2.path)} · ${fmtBytes(k2.size)}${k2.height ? ` · ${k2.height}p` : ''}</span>${PLAYABLE_VIDEO_RE.test(k2.name || '') ? `<button class="btn small secondary play-btn" data-id="${esc(k2.file_id)}">${ico('play', 11)}播放</button>` : ''}</div>`;
              }
              if (remBox) {
                remBox.innerHTML = `<div class="side-box-label">待处理冗余 (${targets2.length})</div>` +
                  (targets2.map(t => renderDedupTargetRow(updatedG, k2, t)).join('') || '<div class="muted">白名单豁免，无隔离项</div>');
              }
              cardEl.querySelectorAll('.play-btn').forEach(pb => { pb.onclick = () => playFile(pb.dataset.id); });
              bindSwapButtons(cardEl);
            } else {
              loadDedup();
            }
          } catch (err) {
            b.disabled = false;
            toast('反转基准失败：' + err.message, 'bad');
          }
        };
      });
    };
    bindSwapButtons($('#dedupList'));
    $('#dedupList').querySelectorAll('.isolate-btn').forEach(b => {
      b.onclick = () => withBtnBusy(b, '隔离中…', async () => {
        try {
          await api('/api/dedup/isolate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ group_id: b.dataset.group, level: b.dataset.level, ...(state.keeperOverrides[b.dataset.group] ? { keeper_file_id: state.keeperOverrides[b.dataset.group] } : {}) }),
          });
          state.selectedDedup.delete(b.dataset.group);
          toast('已移入 _trash 隔离并回读验证', 'ok');
          loadDedup(); loadOverview();
        } catch (e) { toast('隔离失败：' + e.message, 'bad'); }
      });
    });
    $('#dedupList').querySelectorAll('.dismiss-btn').forEach(b => {
      b.onclick = () => withBtnBusy(b, '忽略中…', async () => {
        const gid = b.dataset.group;
        try {
          await api('/api/dedup/dismiss', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ group_id: gid }),
          });
          state.selectedDedup.delete(gid);
          toast('已忽略该重复组', 'info', {
            label: '撤销',
            onClick: async () => {
              try {
                await api('/api/dedup/dismiss', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ group_id: gid, status: 'open' }),
                });
                toast('已恢复该重复组', 'ok');
                loadDedup();
              } catch (err) { toast('撤销失败：' + err.message, 'bad'); }
            },
          });
          loadDedup();
        } catch (e) { toast('忽略失败：' + e.message, 'bad'); }
      });
    });
    if ($('#dedupPager')) {
      $('#dedupPager').innerHTML = `<span class="muted tabular-nums">共 ${res.total} 组 · 第 ${res.page}/${state.dedupTotalPages} 页</span>
        <button class="btn small secondary" id="dedupPrev" ${res.page <= 1 ? 'disabled' : ''}>上一页</button>
        <button class="btn small secondary" id="dedupNext" ${res.page >= state.dedupTotalPages ? 'disabled' : ''}>下一页</button>`;
      if ($('#dedupPrev')) $('#dedupPrev').onclick = () => { if (state.dedupPage > 1) { state.dedupPage--; loadDedup(); } };
      if ($('#dedupNext')) $('#dedupNext').onclick = () => { if (state.dedupPage < state.dedupTotalPages) { state.dedupPage++; loadDedup(); } };
    }
  }

  function renderNameDiff(origName, nextName) {
    const origSet = new Set(String(origName || '').toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter(Boolean));
    const parts = String(nextName || '').split(/(\s+-\s+|\s+|\.)/);
    return parts.map(tok => {
      if (!tok) return '';
      const clean = tok.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
      if (!clean || origSet.has(clean)) return esc(tok);
      return `<span class="org-diff-add">${esc(tok)}</span>`;
    }).join('');
  }

  function populateActorDatalist() {
    const dl = $('#orgActorDatalist');
    if (!dl || dl.dataset.loaded) return;
    dl.dataset.loaded = '1';
    const addOptions = names => {
      const uniq = [...new Set(names.filter(Boolean))];
      dl.innerHTML = uniq.map(n => `<option value="Actress/${esc(n)}"></option>`).join('');
    };
    fetch('/api/actors').then(r => r.ok ? r.json() : null).then(d => {
      if (d?.actors?.length) { addOptions(d.actors); return; }
      return fetch('/api/facets?scope=mike').then(r => r.ok ? r.json() : null).then(f => {
        if (f?.actors?.length) addOptions(f.actors.map(a => a.name));
      });
    }).catch(() => {});
  }



  const orgUndoStack = [];
  function syncOrgUndoBtn() {
    const btn = $('#orgUndoBtn');
    if (btn) {
      btn.disabled = orgUndoStack.length === 0;
      btn.textContent = orgUndoStack.length ? `撤销批量编辑 (${orgUndoStack.length})` : '撤销批量编辑';
    }
  }
  function pushOrgUndoSnapshot() {
    const snap = [...document.querySelectorAll('#orgBody tr[data-id]')].map(r => ({
      id: r.dataset.id,
      name: r.querySelector('.org-name')?.value || '',
      dir: r.querySelector('.org-dir')?.value || '',
    }));
    if (!snap.length) return;
    orgUndoStack.push(snap);
    if (orgUndoStack.length > 10) orgUndoStack.shift();
    syncOrgUndoBtn();
  }
  function undoLastOrgBatch() {
    const snap = orgUndoStack.pop();
    if (!snap) return;
    const byId = new Map(snap.map(s => [s.id, s]));
    document.querySelectorAll('#orgBody tr[data-id]').forEach(r => {
      const rec = byId.get(r.dataset.id);
      if (!rec) return;
      const nInp = r.querySelector('.org-name');
      const dInp = r.querySelector('.org-dir');
      if (nInp) {
        nInp.value = rec.name;
        const diffEl = nInp.parentElement?.querySelector('.org-diff-preview');
        if (diffEl) diffEl.innerHTML = renderNameDiff(nInp.dataset.orig || '', rec.name);
      }
      if (dInp) {
        dInp.value = rec.dir;
        const isUnk = rec.dir.trim() === 'Actress/Unknown';
        dInp.classList.toggle('is-unknown', isUnk);
        const badge = dInp.parentElement?.querySelector('.org-unknown-badge');
        if (badge) badge.hidden = !isUnk;
      }
    });
    syncOrgUndoBtn();
    checkOrganizeConflicts();
    toast('已撤销上一次批量编辑', 'info');
  }

  function checkOrganizeConflicts() {
    const rows = [...document.querySelectorAll('#orgBody tr[data-id]')];
    const checkedCounts = new Map();
    const allCounts = new Map();
    const meta = rows.map(r => {
      const checked = Boolean(r.querySelector('.org-chk')?.checked);
      const dir = (r.querySelector('.org-dir')?.value || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
      const name = (r.querySelector('.org-name')?.value || '').trim().toLowerCase();
      const key = name ? (dir + '/' + name) : '';
      if (key) {
        allCounts.set(key, (allCounts.get(key) || 0) + 1);
        if (checked) checkedCounts.set(key, (checkedCounts.get(key) || 0) + 1);
      }
      return { checked, key };
    });
    let checkedConflicts = 0;
    rows.forEach((r, i) => {
      const { checked, key } = meta[i];
      const isHard = Boolean(key) && checked && (checkedCounts.get(key) || 0) > 1;
      const isSoft = !isHard && Boolean(key) && (allCounts.get(key) || 0) > 1;
      if (isHard) checkedConflicts++;
      r.classList.toggle('org-row-conflict', isHard);
      r.classList.toggle('org-row-conflict-soft', isSoft);
      let tag = r.querySelector('.org-conflict-tag');
      if (isHard) {
        if (!tag) {
          tag = document.createElement('div');
          tag.className = 'org-conflict-tag';
          r.querySelector('.org-dir')?.parentElement?.appendChild(tag);
        }
        tag.textContent = '已勾选项重名冲突';
      } else if (tag) {
        tag.remove();
      }
    });
    const badge = $('#orgConflictBadge');
    if (badge) {
      badge.hidden = checkedConflicts === 0;
      badge.textContent = checkedConflicts ? `已勾选项存在 ${checkedConflicts} 处重名冲突` : '';
    }
    return checkedConflicts;
  }

  function renderOrganizeRows(meta = {}) {
    populateActorDatalist();
    const onlyVideo = Boolean($('#orgOnlyVideo')?.checked);
    const onlyParseOk = Boolean($('#orgOnlyParseOk')?.checked);
    const visible = (state.orgSuggestions || []).filter(s => {
      if (onlyVideo && !VIDEO_RE.test(s.current_name || '')) return false;
      if (onlyParseOk && !s.parse_ok) return false;
      return true;
    });
    const okCount = visible.filter(s => s.parse_ok).length;
    if ($('#orgSummaryText')) {
      const trunc = meta.truncated ? ` · 共 ${meta.total} 项（已载入前 ${state.orgSuggestions.length} 项）` : '';
      $('#orgSummaryText').textContent = `显示 ${visible.length}/${state.orgSuggestions.length} 项（可规范 ${okCount} 项）${trunc}`;
    }
    $('#orgBody').innerHTML = visible.map(s => `
      <tr data-id="${esc(s.file_id)}" class="${s.parse_ok ? '' : 'dimmed'}">
        <td><input type="checkbox" class="org-chk" ${s.parse_ok ? 'checked' : ''}></td>
        <td>
          <div><b>${esc(s.current_name)}</b> ${s.parse_ok ? '<span class="badge ok">已解析</span>' : '<span class="badge warn">未识别厂牌/标题</span>'}</div>
          <div class="muted">${esc(s.current_path)}</div>
        </td>
        <td>
          <input type="text" class="org-name" data-orig="${esc(s.current_name)}" value="${esc(s.proposed_name)}" style="width:100%">
          <div class="org-diff-preview">${renderNameDiff(s.current_name, s.proposed_name)}</div>
        </td>
        <td>
          <input type="text" class="org-dir${s.proposed_dir === 'Actress/Unknown' ? ' is-unknown' : ''}" list="orgActorDatalist" value="${esc(s.proposed_dir)}" placeholder="Actress/演员名" style="width:100%">
          <div class="badge warn org-unknown-badge" style="margin-top:4px" ${s.proposed_dir === 'Actress/Unknown' ? '' : 'hidden'}>目标演员 Unknown，可输入首字母补全</div>
        </td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">当前过滤下无待整理文件</td></tr>';
    state.lastCheckedIdx['.org-chk'] = null;
    bindShiftRange('.org-chk', () => {});
    $('#orgBody').querySelectorAll('.org-name').forEach(inp => {
      inp.addEventListener('input', () => {
        const diffEl = inp.parentElement?.querySelector('.org-diff-preview');
        if (diffEl) diffEl.innerHTML = renderNameDiff(inp.dataset.orig || '', inp.value);
        checkOrganizeConflicts();
      });
    });
    $('#orgBody').querySelectorAll('.org-dir').forEach(inp => {
      inp.addEventListener('input', () => {
        const isUnk = inp.value.trim() === 'Actress/Unknown';
        inp.classList.toggle('is-unknown', isUnk);
        const badge = inp.parentElement?.querySelector('.org-unknown-badge');
        if (badge) badge.hidden = !isUnk;
        checkOrganizeConflicts();
      });
    });
    checkOrganizeConflicts();
  }

  async function loadOrganizePreview(fileIds = []) {
    const reqId = ++state.orgReqId;
    const res = await api('/api/organize/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_ids: fileIds, prefix: $('#orgPrefix').value.trim(), limit: 250 }),
    });
    if (reqId !== state.orgReqId) return;
    orgUndoStack.length = 0;
    syncOrgUndoBtn();
    state.orgSuggestions = res.suggestions || [];
    renderOrganizeRows({ total: res.total, truncated: res.truncated });
  }

  function updateTrashActionButtons() {
    const cnt = document.querySelectorAll('.trash-chk:checked').length;
    if ($('#restoreTrashBtn')) $('#restoreTrashBtn').disabled = cnt === 0;
    if ($('#purgeTrashBtn')) $('#purgeTrashBtn').disabled = cnt === 0;
  }

  async function loadTrashAndLogs() {
    const reqId = ++state.trashReqId;
    const [tr, lg] = await Promise.all([api('/api/trash'), api('/api/ops-log?limit=80')]);
    if (reqId !== state.trashReqId) return;
    $('#trashSummaryText').textContent = `${tr.total} 项 · 占用 ${fmtBytes(tr.total_bytes)}`;
    $('#trashBody').innerHTML = (tr.items || []).map(i => `
      <tr>
        <td><input type="checkbox" class="trash-chk" data-id="${esc(i.file_id)}" data-name="${esc(i.name)}" data-path="${esc(i.path)}" data-size="${Number(i.size || 0)}"></td>
        <td><div><b style="overflow-wrap:anywhere">${esc(i.name)}</b></div><div class="muted" style="overflow-wrap:anywhere">${esc(i.path)}</div></td>
        <td class="tabular-nums">${fmtBytes(i.size)}</td>
        <td class="muted tabular-nums">${esc((i.sha1 || '').slice(0, 10) || '-')}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">回收站为空</td></tr>';
    state.lastCheckedIdx['.trash-chk'] = null;
    bindShiftRange('.trash-chk', () => updateTrashActionButtons());
    updateTrashActionButtons();
    state.opsLogs = lg.items || [];
    renderOpsLogTable();
  }

  function renderOpsLogTable() {
    const body = $('#opsLogBody');
    if (!body) return;
    const actionFilter = ($('#opsLogActionFilter')?.value || '').toLowerCase();
    const kw = ($('#opsLogSearch')?.value || '').trim().toLowerCase();
    const all = state.opsLogs || [];
    const anomalies = all.filter(l => !l.readback_ok).length;
    const badge = $('#opsAnomalyBadge');
    if (badge) {
      badge.hidden = anomalies === 0;
      badge.textContent = anomalies ? `${anomalies} 条回读异常` : '';
    }
    const filtered = all.filter(l => {
      const act = String(l.action || '').toLowerCase();
      if (actionFilter === '__anomaly' && l.readback_ok) return false;
      if (actionFilter && actionFilter !== '__anomaly' && !act.includes(actionFilter)) return false;
      if (kw) {
        const hay = `${act} ${l.file_id || ''} ${l.created_at || ''}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    body.innerHTML = filtered.map(l => `
      <tr class="${l.readback_ok ? '' : 'ops-row-anomaly'}">
        <td class="muted tabular-nums">${esc((l.created_at || '').replace('T', ' ').slice(0, 19))}</td>
        <td><b>${esc(l.action)}</b></td>
        <td class="muted tabular-nums">${esc((l.file_id || '').slice(0, 14) || '-')}</td>
        <td>${l.readback_ok ? '<span class="badge ok">OK</span>' : '<span class="badge bad">NO</span>'}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">无匹配的审计记录</td></tr>';
  }

  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => { p.hidden = true; });
      btn.classList.add('active');
      state.tab = btn.dataset.tab || 'browse';
      syncUrl(true);
      const panel = $('#panel-' + state.tab);
      if (panel) panel.hidden = false;
      if (state.tab === 'browse') loadBrowse();
      if (state.tab === 'dedup') loadDedup();
      if (state.tab === 'organize' && !state.orgSuggestions.length) loadOrganizePreview([]);
      if (state.tab === 'trash') loadTrashAndLogs();
    };
  });

  function updateSortHeaders() {
    document.querySelectorAll('th.sortable').forEach(th => {
      const field = th.dataset.sortField;
      const base = th.dataset.baseLabel || (th.dataset.baseLabel = th.textContent.replace(/\s*[⇅↓↑]$/, '').trim());
      const ascKey = `${field}_asc`;
      const descKey = `${field}_desc`;
      const isAsc = state.sort === ascKey;
      const isDesc = state.sort === descKey;
      th.classList.toggle('sorted', isAsc || isDesc);
      th.textContent = isAsc ? `${base} ↑` : isDesc ? `${base} ↓` : `${base} ⇅`;
    });
  }

  document.querySelectorAll('th.sortable').forEach(th => {
    th.onclick = () => {
      const field = th.dataset.sortField;
      const defaultDesc = field !== 'name';
      const ascKey = `${field}_asc`;
      const descKey = `${field}_desc`;
      if (state.sort === descKey) state.sort = ascKey;
      else if (state.sort === ascKey) state.sort = descKey;
      else state.sort = defaultDesc ? descKey : ascKey;
      state.page = 1;
      updateSortHeaders();
      syncUrl();
      loadBrowse();
    };
  });
  updateSortHeaders();

  if ($('#selectAllBrowse')) {
    $('#selectAllBrowse').onchange = () => {
      const checked = $('#selectAllBrowse').checked;
      document.querySelectorAll('.browse-chk').forEach(chk => {
        chk.checked = checked;
        if (checked) state.selectedBrowse.add(chk.dataset.id);
        else state.selectedBrowse.delete(chk.dataset.id);
      });
      updateBrowseSelectionBar();
    };
  }
  if ($('#clearBrowseSelBtn')) {
    $('#clearBrowseSelBtn').onclick = () => {
      state.selectedBrowse.clear();
      if ($('#selectAllBrowse')) $('#selectAllBrowse').checked = false;
      document.querySelectorAll('.browse-chk').forEach(chk => { chk.checked = false; });
      updateBrowseSelectionBar();
    };
  }
  $('#browseRefreshBtn').onclick = () => { state.page = 1; syncUrl(); loadBrowse(); };
  $('#browseSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { state.page = 1; syncUrl(); loadBrowse(); } });
  document.addEventListener('keydown', e => {
    if (isGlobalModalOpen()) return;
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && state.tab === 'browse') {
      e.preventDefault();
      $('#browseSearch')?.focus();
    }
  });
  const refreshAuthPill = async () => {
    const pill = $('#dmAuthPill');
    if (!pill) return;
    try {
      const st = await fetch('/api/pikpak-auth/status', { cache: 'no-store' }).then(r => r.json());
      pill.classList.remove('ok', 'warn', 'bad');
      if (st?.logged_in) {
        pill.classList.add('ok');
        const label = st.name || (st.account ? String(st.account).split('@')[0] : '已登录');
        pill.textContent = `CLI · ${label}`;
        pill.title = `PikPak CLI 已登录：${st.account || label}${st.storage?.used ? `（已用 ${st.storage.used} / ${st.storage.total}）` : ''}`;
      } else if (st?.login_in_progress) {
        pill.classList.add('warn');
        pill.textContent = 'CLI 授权中…';
      } else {
        pill.classList.add('bad');
        pill.textContent = 'CLI 未登录';
        pill.title = '点击打开 PikPak CLI 登录授权弹窗';
      }
    } catch {
      pill.textContent = 'CLI 未知';
    }
  };
  $('#dmAuthPill')?.addEventListener('click', e => {
    e.stopPropagation();
    window.PikPakUI?.promptPikPakAuth?.({
      actionLabel: 'PikPak CLI 会话授权',
      autoTrigger: false,
      onAuthed: () => refreshAuthPill(),
    });
  });
  refreshAuthPill();

  const runSyncFolder = () => withBtnBusy($('#syncFolderBtn'), '同步中…', async stopOp => {
    try {
      toast('正在调用 pikpak CLI 异步实时同步…', 'info');
      const r = await api('/api/sync-folder', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefix: state.prefix, async: true }),
      });
      if (r.job_id) {
        let cancelled = false;
        stopOp?.update({
          detail: state.prefix ? `正在扫描 ${state.prefix}…` : '正在扫描高变动目录…',
          onCancel: async () => {
            if (cancelled) return;
            cancelled = true;
            try { await api(`/api/jobs/${encodeURIComponent(r.job_id)}/cancel`, { method: 'POST' }); toast('已发送中止指令…', 'warn'); } catch {}
          },
        });
        while (true) {
          await new Promise(res => setTimeout(res, 650));
          const { job } = await api(`/api/jobs/${encodeURIComponent(r.job_id)}`);
          stopOp?.update({
            detail: `已扫描 ${job.scanned_folders || 0} 目录 / ${job.upserted_items || 0} 项${job.current_item ? ' · ' + job.current_item : ''}`,
          });
          if (job.status !== 'running') {
            if (job.status === 'error') {
              const err = new Error(job.errors?.[0]?.error || 'SYNC_FAILED');
              err.auth_required = Boolean(job.auth_required || /UNAUTHENTICATED|TOKEN_EXPIRED/i.test(err.message));
              throw err;
            }
            const recMsg = job.reconciled_missing ? `，回收幽灵 ${job.reconciled_missing}` : '';
            toast(job.status === 'cancelled'
              ? `已中止同步（已处理 ${job.upserted_items || 0} 个对象）`
              : `同步完成：${job.upserted_items || 0} 个对象${recMsg}`, job.status === 'cancelled' ? 'warn' : 'ok');
            break;
          }
        }
      } else {
        const recMsg = r.reconciledMissing ? `，回收幽灵 ${r.reconciledMissing}` : '';
        toast(`同步完成：${r.upsertedItems} 个对象${recMsg}`, 'ok');
      }
      loadOverview(); loadBrowse(); if (typeof loadFolders === 'function') loadFolders();
    } catch (e) {
      if (e?.auth_required && window.PikPakUI?.promptPikPakAuth) {
        window.PikPakUI.promptPikPakAuth({
          actionLabel: state.prefix ? `实时同步目录「${state.prefix}」` : '实时同步当前目录',
          onAuthed: () => { refreshAuthPill(); runSyncFolder(); },
        });
        return;
      }
      toast('同步失败：' + e.message, 'bad');
    }
  });
  $('#syncFolderBtn').onclick = runSyncFolder;
  $('#sendToOrganizeBtn').onclick = async () => {
    const ids = [...state.selectedBrowse];
    document.querySelector('.tab[data-tab="organize"]').click();
    await loadOrganizePreview(ids);
  };
  $('#runAuditBtn').onclick = () => withBtnBusy($('#runAuditBtn'), '分析中…', async () => {
    try {
      toast('正在全盘计算 L1–L4 去重…', 'info');
      const r = await api('/api/dedup/audit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      toast(`分析完成：共 ${r.summary.total_actionable_groups} 组待处理`, 'ok');
      state.dedupPage = 1;
      loadDedup(); loadOverview();
    } catch (e) { toast('去重分析失败：' + e.message, 'bad'); }
  });
  $('#dedupLevel').onchange = () => { state.dedupPage = 1; syncUrl(); loadDedup(); };
  $('#dedupStatus').onchange = () => { state.dedupPage = 1; loadDedup(); };
  if ($('#dedupSafety')) $('#dedupSafety').onchange = () => { state.dedupPage = 1; syncUrl(); loadDedup(); };
  if ($('#dedupSubtype')) $('#dedupSubtype').onchange = () => { state.dedupPage = 1; loadDedup(); };
  if ($('#dedupSearch')) $('#dedupSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { state.dedupPage = 1; loadDedup(); } });
  if ($('#selectAllDedup')) {
    $('#selectAllDedup').onchange = () => {
      const checked = $('#selectAllDedup').checked;
      document.querySelectorAll('.dedup-chk').forEach(chk => {
        chk.checked = checked;
        if (checked) state.selectedDedup.add(chk.dataset.group);
        else state.selectedDedup.delete(chk.dataset.group);
      });
      updateIsolateBtnText();
    };
  }
  if ($('#isolateSelectedBtn')) {
    $('#isolateSelectedBtn').onclick = () => withBtnBusy($('#isolateSelectedBtn'), '隔离中…', async stopOp => {
      const group_ids = [...state.selectedDedup];
      if (!group_ids.length) return toast('请先勾选至少 1 个重复组', 'warn');
      const ok = await confirmAction({
        title: '批量隔离所选重复组',
        message: `将把已勾选的 ${group_ids.length} 组冗余文件串行移入 _trash/ 隔离区并逐项回读验证（绝不直接永久删除）。`,
        items: group_ids.slice(0, 20).map(id => ({ label: id })),
        confirmText: '确认移入隔离区',
        tone: 'danger',
      });
      if (!ok) return;
      try {
        const res = await api('/api/dedup/isolate-batch', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ group_ids, keeper_overrides: state.keeperOverrides, async: true, confirm: true }),
        });
        const job = res.job_id ? await trackAsyncJob(res.job_id, '批量隔离所选组', stopOp) : res;
        group_ids.forEach(id => state.selectedDedup.delete(id));
        const msg = job.failed
          ? `批量隔离完成：成功 ${job.succeeded} 组，失败 ${job.failed} 组`
          : `批量隔离完成：${job.isolated_groups ?? job.succeeded} 组 / ${job.isolated_files ?? '-'} 个文件`;
        toast(msg, job.failed ? 'warn' : 'ok');
        loadDedup(); loadOverview();
      } catch (e) { toast('批量隔离失败：' + e.message, 'bad'); }
    });
  }
  if ($('#isolateSafeAutoBtn')) {
    $('#isolateSafeAutoBtn').onclick = () => withBtnBusy($('#isolateSafeAutoBtn'), '批量隔离中…', async stopOp => {
      const level = $('#dedupLevel').value;
      const subtype = $('#dedupSubtype')?.value || '';
      const q = $('#dedupSearch')?.value.trim() || '';
      const count = state.dedupSafeAutoCount;
      if (!count) return toast('当前筛选范围内暂无待处理的 safe_auto 组', 'warn');
      const batch = Math.min(50, count);
      const ok = await confirmAction({
        title: '批量安全隔离 safe_auto 组',
        message: `确认批量安全隔离前 ${batch} 组 safe_auto 冗余文件（当前共 ${count} 组可用）？仅移动非基准冗余件至 _trash/ 并回读核验。`,
        warnNote: q ? `当前已附带关键词过滤：${q}` : '',
        confirmText: `确认隔离前 ${batch} 组`,
        tone: 'primary',
      });
      if (!ok) return;
      try {
        const res = await api('/api/dedup/isolate-batch', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ level, safety: 'safe_auto', subtype, q, limit: 50, keeper_overrides: state.keeperOverrides, async: true, confirm: true }),
        });
        const job = res.job_id ? await trackAsyncJob(res.job_id, '安全批量隔离', stopOp) : res;
        const msg = job.failed
          ? `安全批量隔离完成：成功 ${job.succeeded} 组，失败 ${job.failed} 组`
          : `安全批量隔离完成：${job.isolated_groups ?? job.succeeded} 组 / ${job.isolated_files ?? '-'} 个文件`;
        toast(msg, job.failed ? 'warn' : 'ok');
        loadDedup(); loadOverview();
      } catch (e) { toast('批量隔离失败：' + e.message, 'bad'); }
    });
  }
  document.querySelectorAll('.org-preset').forEach(b => {
    b.onclick = () => { $('#orgPrefix').value = b.dataset.prefix || 'My Pack'; loadOrganizePreview([]); };
  });
  if ($('#orgOnlyVideo')) $('#orgOnlyVideo').onchange = () => renderOrganizeRows();
  if ($('#orgOnlyParseOk')) $('#orgOnlyParseOk').onchange = () => renderOrganizeRows();
  if ($('#selectAllOrg')) {
    $('#selectAllOrg').onchange = () => {
      const checked = $('#selectAllOrg').checked;
      document.querySelectorAll('.org-chk').forEach(c => { c.checked = checked; });
    };
  }
  if ($('#orgApplyBulkDirBtn')) {
    $('#orgApplyBulkDirBtn').onclick = () => {
      const dir = $('#orgBulkDir')?.value.trim();
      if (!dir) return toast('请先输入目标目录（如 Actress/Abella Danger）', 'warn');
    checkOrganizeConflicts();
      let updated = 0;
      document.querySelectorAll('#orgBody tr[data-id]').forEach(tr => {
        if (tr.querySelector('.org-chk')?.checked) {
          const inp = tr.querySelector('.org-dir');
          if (inp) { inp.value = dir; inp.dispatchEvent(new Event('input', { bubbles: true })); updated += 1; }
        }
      });
      toast(updated ? `已更新 ${updated} 项的目标目录` : '请先勾选至少 1 项', updated ? 'ok' : 'warn');
    };
  }
  $('#orgPreviewBtn').onclick = () => withBtnBusy($('#orgPreviewBtn'), '生成中…', () => loadOrganizePreview([]));
  async function runOrganizeBatch(items, stopOp) {
    const r = await api('/api/organize/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items, async: true, continue_on_error: true }),
    });
    const job = r.job_id ? await trackAsyncJob(r.job_id, '串行重命名归档', stopOp) : { succeeded: (r.results || []).length, failed: 0, errors: [], failed_items: [] };
    if (job.failed > 0 && window.PikPakUI?.openModal) {
      const errHtml = (job.errors || []).map(e => `<div class="v7-modal-item"><span><b>${esc(e.label || e.id)}</b></span><span style="color:var(--bad)">${esc(e.error)}</span></div>`).join('');
      window.PikPakUI.openModal({
        title: `归档部分完成（成功 ${job.succeeded} · 失败 ${job.failed}）`,
        width: 640,
        html: `<p style="margin:0 0 8px">其余 ${job.succeeded} 项已成功归档并回读验证，以下 ${job.failed} 项出现异常：</p><div class="v7-modal-list">${errHtml}</div>`,
        footerHtml: `<button type="button" class="v7-btn" data-v7-close>关闭</button>${job.failed_items?.length ? '<button type="button" class="v7-btn primary" id="retryFailedOrgBtn">仅重试失败项</button>' : ''}`,
        onMount: ({ el, close }) => {
          el.querySelector('#retryFailedOrgBtn')?.addEventListener('click', () => {
            close();
            withBtnBusy($('#orgExecBtn'), '重试失败项…', nextStop => runOrganizeBatch(job.failed_items, nextStop));
          });
        },
      });
    } else {
      toast(job.cancelled ? `已中止：已完成 ${job.succeeded}/${items.length} 项` : `已串行归档 ${job.succeeded} 项`, job.cancelled ? 'warn' : 'ok');
    }
    await loadOrganizePreview([]);
    loadOverview();
  }
  $('#orgExecBtn').onclick = () => withBtnBusy($('#orgExecBtn'), '串行归档中…', async stopOp => {
    const rows = [...document.querySelectorAll('#orgBody tr[data-id]')];
    const items = rows.filter(r => r.querySelector('.org-chk')?.checked).map(r => ({
      file_id: r.dataset.id,
      target_name: r.querySelector('.org-name').value.trim(),
      target_dir: r.querySelector('.org-dir').value.trim(),
    }));
    if (!items.length) return toast('请先勾选至少 1 个归档条目', 'warn');
    const unknownCnt = items.filter(i => i.target_dir === 'Actress/Unknown').length;
    const conflictCnt = checkOrganizeConflicts();
    const warnParts = [];
    if (conflictCnt) warnParts.push(`检测到 ${conflictCnt} 行存在目标路径重名冲突，建议先修正文件名或目标目录！`);
    if (unknownCnt) warnParts.push(`其中 ${unknownCnt} 项目的目标目录仍为 Actress/Unknown。`);
    const ok = await confirmAction({
      title: '确认串行重命名并归档',
      message: `将按官方命名规范串行重命名并移动 ${items.length} 个云盘文件，每项均执行回读核验（单项失败将记录并继续）。`,
      warnNote: warnParts.join(' '),
      items: items.map(i => ({ label: i.target_name, meta: i.target_dir })),
      confirmText: `确认归档 ${items.length} 项`,
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await runOrganizeBatch(items, stopOp);
    } catch (e) {
      const done = Array.isArray(e.results) ? e.results.filter(x => x.status === 'organized').length : 0;
      toast(done ? `归档中断（已成功 ${done} 项）：${e.message}` : ('归档失败：' + e.message), 'bad');
      await loadOrganizePreview([]);
      loadOverview();
    }
  });
  $('#refreshTrashBtn').onclick = () => withBtnBusy($('#refreshTrashBtn'), '刷新中…', loadTrashAndLogs);
  if ($('#selectAllTrash')) {
    $('#selectAllTrash').onchange = () => {
      const checked = $('#selectAllTrash').checked;
      document.querySelectorAll('.trash-chk').forEach(c => { c.checked = checked; });
      updateTrashActionButtons();
    };
  }
  $('#restoreTrashBtn').onclick = () => withBtnBusy($('#restoreTrashBtn'), '还原中…', async () => {
    const chks = [...document.querySelectorAll('.trash-chk:checked')];
    const file_ids = chks.map(c => c.dataset.id);
    if (!file_ids.length) return toast('请先勾选还原文件', 'warn');
    try {
      await api('/api/trash/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_ids }) });
      toast(`已还原 ${file_ids.length} 个文件`, 'ok'); loadTrashAndLogs(); loadOverview();
    } catch (e) { toast('还原失败：' + e.message, 'bad'); }
  });
  $('#purgeTrashBtn').onclick = () => withBtnBusy($('#purgeTrashBtn'), '删除中…', async () => {
    const chks = [...document.querySelectorAll('.trash-chk:checked')];
    const file_ids = chks.map(c => c.dataset.id);
    if (!file_ids.length) return toast('请先勾选永久删除项', 'warn');
    const ok = await confirmAction({
      title: '永久清除回收站文件 (不可恢复)',
      message: `即将通过 pikpak rm 永久删除选中的 ${file_ids.length} 个隔离区文件并清理本地记录。`,
      warnNote: '永久删除后无法从 _trash/ 恢复，请仔细核对以下待删清单！',
      items: chks.map(c => ({ label: c.dataset.path || c.dataset.name, meta: fmtBytes(c.dataset.size) })),
      confirmText: '确认永久删除',
      tone: 'danger',
      requireText: 'DELETE',
    });
    if (!ok) return;
    try {
      await api('/api/trash/purge', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file_ids, confirm: true, confirmation_token: 'PERMANENT_DELETE' }),
      });
      toast('永久删除并回读确认完成', 'ok'); loadTrashAndLogs(); loadOverview();
    } catch (e) { toast('永久删除失败：' + e.message, 'bad'); }
  });
  $('#runAutopilotBtn').onclick = () => withBtnBusy($('#runAutopilotBtn'), '体检中…', async () => {
    try {
      const r = await api('/api/autopilot/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offline: true, apply: false }) });
      toast(`体检完成：可处理 ${r.summary.total_actionable_groups} 组`, 'ok');
      loadOverview(); loadTrashAndLogs();
    } catch (e) { toast('体检失败：' + e.message, 'bad'); }
  });

  // URL parameter deep-linking (?q=, ?tab=, ?prefix=, ?sort=, ?page=, ?level=, ?safety=)
  const sp = new URLSearchParams(location.search);
  const initQ = sp.get('q');
  const initTab = sp.get('tab');
  const initPrefix = sp.get('prefix');
  const initSort = sp.get('sort');
  const initPage = Number(sp.get('page') || 1);
  const initLevel = sp.get('level');
  const initSafety = sp.get('safety');
  if (initQ) $('#browseSearch').value = initQ;
  if (initPrefix) state.prefix = initPrefix;
  if (initSort && ['size_desc', 'size_asc', 'name_asc', 'name_desc', 'height_desc', 'height_asc'].includes(initSort)) {
    state.sort = initSort;
    updateSortHeaders();
  }
  if (Number.isFinite(initPage) && initPage >= 1) state.page = Math.floor(initPage);
  if (initLevel && $('#dedupLevel')) $('#dedupLevel').value = initLevel;
  if (initSafety && $('#dedupSafety')) $('#dedupSafety').value = initSafety;
  if (initTab && document.querySelector(`.tab[data-tab="${initTab}"]`)) {
    loadOverview().then(() => document.querySelector(`.tab[data-tab="${initTab}"]`).click());
  } else {
    loadOverview().then(loadBrowse);
  }

  // V9 UX Enhancements: Live Debounced Search, Instant Filters & Segmented Dedup Level Tabs
  (function initV9DriveControls() {
    const searchEl = $('#browseSearch');
    const clearBtn = $('#browseSearchClear');
    let searchTimer = null;
    const syncClearBtn = () => {
      if (clearBtn && searchEl) clearBtn.hidden = !searchEl.value.trim();
    };
    searchEl?.addEventListener('input', () => {
      syncClearBtn();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.page = 1;
        syncUrl();
        loadBrowse();
      }, 280);
    });
    clearBtn?.addEventListener('click', () => {
      if (!searchEl) return;
      searchEl.value = '';
      syncClearBtn();
      state.page = 1;
      syncUrl();
      loadBrowse();
      searchEl.focus();
    });
    syncClearBtn();

    ['#browseOnlyDup', '#browseOnlyUnstd'].forEach(sel => {
      $(sel)?.addEventListener('change', () => {
        state.page = 1;
        syncUrl();
        loadBrowse();
      });
    });

    const lvlSelect = $('#dedupLevel');
    const lvlTabs = [...document.querySelectorAll('#dedupLevelTabs .lvl-tab')];
    const syncLvlTabs = () => {
      const val = lvlSelect?.value ?? '';
      lvlTabs.forEach(t => {
        const active = (t.dataset.level ?? '') === val;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
    };
    lvlTabs.forEach(t => {
      t.addEventListener('click', () => {
        if (!lvlSelect) return;
        const next = t.dataset.level ?? '';
        if (lvlSelect.value === next) return;
        lvlSelect.value = next;
        syncLvlTabs();
        state.dedupPage = 1;
        syncUrl();
        loadDedup();
      });
    });
    lvlSelect?.addEventListener('change', syncLvlTabs);
    syncLvlTabs();

    // Update row-selected when selectAllBrowse or clearBrowseSelBtn clicked
    $('#selectAllBrowse')?.addEventListener('change', () => {
      const checked = $('#selectAllBrowse').checked;
      document.querySelectorAll('#browseBody tr').forEach(tr => tr.classList.toggle('row-selected', checked));
    });
    $('#clearBrowseSelBtn')?.addEventListener('click', () => {
      document.querySelectorAll('#browseBody tr.row-selected').forEach(tr => tr.classList.remove('row-selected'));
    });

    // Clickable KPI Cards
    $('#kpiCardBrowse')?.addEventListener('click', () => {
      state.prefix = ''; state.page = 1;
      document.querySelector('.tab[data-tab="browse"]')?.click();
    });
    $('#kpiCardTrash')?.addEventListener('click', () => {
      document.querySelector('.tab[data-tab="trash"]')?.click();
    });
    $('#kpiCardSync')?.addEventListener('click', () => {
      $('#syncFolderBtn')?.click();
    });

    // Live selected counter on Organize execute button
    const syncOrgExecCount = () => {
      const btn = $('#orgExecBtn');
      if (!btn || btn.disabled) return;
      const n = document.querySelectorAll('#orgBody .org-chk:checked').length;
      btn.textContent = n > 0 ? `串行重命名并归档 (${n})` : '串行重命名并归档';
    };
    document.addEventListener('change', e => {
      if (e.target.matches('.org-chk, #selectAllOrg, #orgOnlyVideo, #orgOnlyParseOk')) setTimeout(() => { syncOrgExecCount(); checkOrganizeConflicts(); }, 0);
    });
    // Live debounced search & clear for dedupSearch
    const dedupSearchEl = $('#dedupSearch');
    const dedupClearBtn = $('#dedupSearchClear');
    let dedupSearchTimer = null;
    const syncDedupClear = () => {
      if (dedupClearBtn && dedupSearchEl) dedupClearBtn.hidden = !dedupSearchEl.value.trim();
    };
    dedupSearchEl?.addEventListener('input', () => {
      syncDedupClear();
      clearTimeout(dedupSearchTimer);
      dedupSearchTimer = setTimeout(() => {
        state.dedupPage = 1;
        loadDedup();
      }, 280);
    });
    dedupClearBtn?.addEventListener('click', () => {
      if (!dedupSearchEl) return;
      dedupSearchEl.value = '';
      syncDedupClear();
      state.dedupPage = 1;
      loadDedup();
      dedupSearchEl.focus();
    });
    syncDedupClear();

    window.addEventListener('popstate', () => {
      const p = new URLSearchParams(location.search);
      state.prefix = p.get('prefix') || '';
      state.page = Math.max(1, Number(p.get('page') || 1));
      if (searchEl) { searchEl.value = p.get('q') || ''; syncClearBtn(); }
      const nextTab = p.get('tab') || 'browse';
      if (nextTab !== state.tab && document.querySelector(`.tab[data-tab="${nextTab}"]`)) {
        document.querySelector(`.tab[data-tab="${nextTab}"]`).click();
      } else if (state.tab === 'browse') {
        loadBrowse();
      } else if (state.tab === 'dedup') {
        loadDedup();
      }
    });

    window.openDriveDeepLink = ({ tab, q } = {}) => {
      if (tab && document.querySelector(`.tab[data-tab="${tab}"]`)) {
        document.querySelector(`.tab[data-tab="${tab}"]`).click();
      }
      if (q) {
        if (state.tab === 'dedup' && dedupSearchEl) {
          dedupSearchEl.value = q;
          syncDedupClear();
          state.dedupPage = 1;
          loadDedup();
        } else if (searchEl) {
          if (state.tab !== 'browse') document.querySelector('.tab[data-tab="browse"]')?.click();
          searchEl.value = q;
          syncClearBtn();
          state.page = 1;
          syncUrl();
          loadBrowse();
        }
      }
    };

    const orgObs = new MutationObserver(syncOrgExecCount);
    if ($('#orgBody')) orgObs.observe($('#orgBody'), { childList: true });

    // V11.0 Collapsible Folder Tree Toggle
    const treeLayout = $('#dmBrowseLayout');
    const treeToggleBtn = $('#dmTreeToggleBtn');
    const applyTreeCollapsed = collapsed => {
      treeLayout?.classList.toggle('tree-collapsed', Boolean(collapsed));
      treeToggleBtn?.classList.toggle('active', !collapsed);
      try { localStorage.setItem('dm-v11-tree-collapsed', collapsed ? '1' : '0'); } catch {}
    };
    try {
      applyTreeCollapsed(localStorage.getItem('dm-v11-tree-collapsed') === '1');
    } catch { applyTreeCollapsed(false); }
    treeToggleBtn?.addEventListener('click', () => applyTreeCollapsed(!treeLayout?.classList.contains('tree-collapsed')));
    $('#dmTreeRootBtn')?.addEventListener('click', () => {
      state.prefix = ''; state.page = 1; syncUrl(true); renderFolderTree(); loadBrowse();
    });

    // V11.0 Dedup Sort & Expand/Collapse All
    $('#dedupSort')?.addEventListener('change', () => { state.dedupPage = 1; loadDedup(); });
    $('#dedupExpandAllBtn')?.addEventListener('click', () => {
      state.dedupCollapsedAll = !state.dedupCollapsedAll;
      const btn = $('#dedupExpandAllBtn');
      if (btn) btn.textContent = state.dedupCollapsedAll ? '全部展开' : '全部折叠';
      document.querySelectorAll('#dedupList .dedup-card').forEach(card => {
        card.classList.toggle('is-collapsed', state.dedupCollapsedAll);
        const cb = card.querySelector('.dedup-collapse-btn');
        if (cb) cb.textContent = state.dedupCollapsedAll ? '▸' : '▾';
      });
    });

    // V11.0 Organize Batch Find/Replace & Resolution Suffix Normalization
    $('#orgReplaceBtn')?.addEventListener('click', () => {
      const findVal = $('#orgFindInput')?.value || '';
      const repVal = $('#orgReplaceInput')?.value ?? '';
      const useRegex = Boolean($('#orgRegexChk')?.checked);
      if (!findVal) return toast('请先输入查找内容', 'warn');
      let re = null;
      if (useRegex) {
        try { re = new RegExp(findVal, 'g'); } catch (e) { return toast('正则表达式无效：' + e.message, 'bad'); }
      }
      const checkedRows = [...document.querySelectorAll('#orgBody tr[data-id]')].filter(r => r.querySelector('.org-chk')?.checked);
      if (!checkedRows.length) return toast('请先勾选需要批量替换的行', 'warn');
      pushOrgUndoSnapshot();
      let changed = 0;
      for (const r of checkedRows) {
        const inp = r.querySelector('.org-name');
        if (!inp) continue;
        const prev = inp.value;
        const next = useRegex ? prev.replace(re, repVal) : prev.split(findVal).join(repVal);
        if (next !== prev) {
          inp.value = next;
          const diffEl = inp.parentElement?.querySelector('.org-diff-preview');
          if (diffEl) diffEl.innerHTML = renderNameDiff(inp.dataset.orig || '', next);
          changed++;
        }
      }
      if (!changed) { orgUndoStack.pop(); syncOrgUndoBtn(); }
      checkOrganizeConflicts();
      toast(changed ? `已批量替换 ${changed} 个文件名` : '未匹配到可替换内容', changed ? 'ok' : 'info', changed ? { label: '撤销', onClick: undoLastOrgBatch } : null);
    });

    $('#orgNormResBtn')?.addEventListener('click', () => {
      const checkedRows = [...document.querySelectorAll('#orgBody tr[data-id]')].filter(r => r.querySelector('.org-chk')?.checked);
      if (!checkedRows.length) return toast('请先勾选需要统一分辨率后缀的行', 'warn');
      pushOrgUndoSnapshot();
      let changed = 0;
      for (const r of checkedRows) {
        const inp = r.querySelector('.org-name');
        if (!inp) continue;
        const prev = inp.value;
        const extMatch = prev.match(/(\.[a-z0-9]{2,5})$/i);
        const ext = extMatch ? extMatch[1] : '';
        const stem = ext ? prev.slice(0, -ext.length) : prev;
        const resMatch = stem.match(/(2160p|4k|1440p|1080p|720p|480p)/i);
        if (!resMatch) continue;
        const normRes = resMatch[1].toLowerCase() === '4k' ? '2160p' : resMatch[1].toLowerCase();
        const cleaned = stem.replace(/[\s._-]*[\[\(]?(2160p|4k|1440p|1080p|720p|480p)[\]\)]?/gi, '').replace(/[\s_-]+$/, '');
        const next = `${cleaned} [${normRes}]${ext}`;
        if (next !== prev) {
          inp.value = next;
          const diffEl = inp.parentElement?.querySelector('.org-diff-preview');
          if (diffEl) diffEl.innerHTML = renderNameDiff(inp.dataset.orig || '', next);
          changed++;
        }
      }
      if (!changed) { orgUndoStack.pop(); syncOrgUndoBtn(); }
      checkOrganizeConflicts();
      toast(changed ? `已统一 ${changed} 项分辨率后缀格式` : '所选项均已符合规范或无分辨率标记', changed ? 'ok' : 'info', changed ? { label: '撤销', onClick: undoLastOrgBatch } : null);
    });

    // V11.0 Audit Log Live Filter
    $('#orgUndoBtn')?.addEventListener('click', undoLastOrgBatch);
    $('#opsLogActionFilter')?.addEventListener('change', renderOpsLogTable);
    $('#opsLogSearch')?.addEventListener('input', renderOpsLogTable);

    $('#dmTreemapToggleBtn')?.addEventListener('click', () => {
      const wrap = $('#dmTreemapWrap');
      const btn = $('#dmTreemapToggleBtn');
      if (!wrap) return;
      wrap.hidden = !wrap.hidden;
      if (btn) btn.textContent = wrap.hidden ? '展开目录热力树图' : '收起目录热力树图';
    });

    // V12.0 Organize Rule Presets Library (persisted in localStorage, hooked into orgUndoStack)
    const BUILTIN_RULES = [
      { id: '_b1', name: '去站点前缀', find: '^\\[[^\\]]+\\]\\s*', replace: '', regex: true, builtin: true },
      { id: '_b2', name: '清尾部哈希', find: '[_-][0-9a-f]{8,16}(?=\\.[a-z0-9]{2,5}$)', replace: '', regex: true, builtin: true },
      { id: '_b3', name: '下划线转空格', find: '_', replace: ' ', regex: false, builtin: true },
    ];
    const RULE_KEY = 'dm-org-rule-presets-v12';
    const loadCustomRules = () => { try { const a = JSON.parse(localStorage.getItem(RULE_KEY) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
    const saveCustomRules = arr => { try { localStorage.setItem(RULE_KEY, JSON.stringify(arr.slice(0, 12))); } catch {} };
    function renderOrgRulePresets() {
      const host = $('#orgRulePresetsList');
      if (!host) return;
      const all = [...BUILTIN_RULES, ...loadCustomRules()];
      host.innerHTML = all.map(r => `<span class="org-preset-chip" data-rule-id="${esc(r.id)}" title="${esc(r.find)} → ${esc(r.replace || '(空)')}"><span>${esc(r.name)}</span>${r.builtin ? '' : `<button type="button" class="org-preset-del" data-rule-del="${esc(r.id)}" title="删除预设">×</button>`}</span>`).join('');
      host.querySelectorAll('[data-rule-id]').forEach(chip => {
        chip.addEventListener('click', ev => {
          if (ev.target.closest('[data-rule-del]')) return;
          const r = all.find(x => x.id === chip.dataset.ruleId);
          if (!r) return;
          if ($('#orgFindInput')) $('#orgFindInput').value = r.find;
          if ($('#orgReplaceInput')) $('#orgReplaceInput').value = r.replace;
          if ($('#orgRegexChk')) $('#orgRegexChk').checked = Boolean(r.regex);
          $('#orgReplaceBtn')?.click();
        });
      });
      host.querySelectorAll('[data-rule-del]').forEach(delBtn => {
        delBtn.addEventListener('click', ev => {
          ev.stopPropagation();
          saveCustomRules(loadCustomRules().filter(x => x.id !== delBtn.dataset.ruleDel));
          renderOrgRulePresets();
          toast('已删除自定义规则预设', 'info');
        });
      });
    }
    renderOrgRulePresets();
    $('#orgSaveRuleBtn')?.addEventListener('click', () => {
      const findVal = $('#orgFindInput')?.value || '';
      const repVal = $('#orgReplaceInput')?.value || '';
      const isRx = Boolean($('#orgRegexChk')?.checked);
      if (!findVal) return toast('请先在上方填写查找内容或正则表达式', 'warn');
      const name = findVal.length > 14 ? findVal.slice(0, 14) + '…' : findVal;
      const cur = loadCustomRules();
      cur.push({ id: 'u_' + Date.now(), name: (isRx ? '正则: ' : '') + name, find: findVal, replace: repVal, regex: isRx });
      saveCustomRules(cur);
      renderOrgRulePresets();
      toast('已保存规则至本地预设库', 'ok');
    });

    window.openDriveAction = action => {
      if (action === 'run_audit') {
        document.querySelector('.tab[data-tab="dedup"]')?.click();
        setTimeout(() => $('#runAuditBtn')?.click(), 120);
      } else if (action === 'toggle_treemap') {
        document.querySelector('.tab[data-tab="browse"]')?.click();
        setTimeout(() => {
          const wrap = $('#dmTreemapWrap');
          if (wrap && wrap.hidden) $('#dmTreemapToggleBtn')?.click();
        }, 120);
      }
    };
    const initDriveAct = new URLSearchParams(location.search).get('action');
    if (initDriveAct && typeof window.openDriveAction === 'function') {
      setTimeout(() => window.openDriveAction(initDriveAct), 220);
    }
  })();
})();
