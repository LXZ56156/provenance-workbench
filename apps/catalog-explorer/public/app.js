(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const resultsEl = $('#results');
  const statusEl = $('#status');
  const pagerEl = $('#pager');
  const modalEl = $('#modal');
  const modalBody = $('#modalBody');
  const searchWrapEl = $('#searchWrap');
  const qEl = $('#q');
  const clearEl = $('#clear');
  const searchHistoryEl = $('#searchHistory');
  const searchHistoryListEl = $('#searchHistoryList');
  const historyClearAllEl = $('#historyClearAll');
  const actorSearchEl = $('#actorSearch');
  const actorListEl = $('#actorList');
  const studioListEl = $('#studioList');
  const evidenceEl = $('#evidence');
  const cloudStateEl = $('#cloudState');
  const hasDescEl = $('#hasDesc');
  const minPreviewsEl = $('#minPreviews');
  const sortEl = $('#sort');
  const activeFiltersEl = $('#activeFilters');
  const pageTitleEl = $('#pageTitle');
  const pageSubtitleEl = $('#pageSubtitle');
  const resultCountEl = $('#resultCount');
  const backToSearchEl = $('#backToSearch');
  const toastEl = $('#toast');

  const state = {
    q: '', scope: 'mike', actor: '', studio: '', evidence: '', cloudState: '', hasDesc: false,
    minPreviews: false, sort: '', page: 1, view: 'search',
  };
  let facets = { actors: [], studios: [] };
  let studioMap = new Map();
  let toastTimer = null;
  let loadRequest = 0;
  let facetRequest = 0;
  let sceneRequest = 0;
  const ACTOR_RENDER_LIMIT = 240;
  let actorRenderLimit = ACTOR_RENDER_LIMIT;

  const esc = value => String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const ico = (name, size = 14) => (window.PikPakUI?.icon ? window.PikPakUI.icon(name, size) : '');

  const SEARCH_HISTORY_KEY = 'catalog-explorer-search-history';
  const MAX_SEARCH_HISTORY = 15;

  function getSearchHistory() {
    try {
      const items = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]');
      return Array.isArray(items) ? items : [];
    } catch {
      return [];
    }
  }

  function saveSearchQuery(rawQuery) {
    const query = String(rawQuery || '').trim();
    if (!query || query.length < 2) return;
    let list = getSearchHistory().filter(item => item.toLowerCase() !== query.toLowerCase());
    list.unshift(query);
    if (list.length > MAX_SEARCH_HISTORY) list = list.slice(0, MAX_SEARCH_HISTORY);
    try {
      localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list));
    } catch { /* ignore */ }
  }

  function removeSearchHistoryItem(query) {
    let list = getSearchHistory().filter(item => item !== query);
    try {
      localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list));
    } catch { /* ignore */ }
    renderSearchHistory();
  }

  function clearAllSearchHistory() {
    try {
      localStorage.removeItem(SEARCH_HISTORY_KEY);
    } catch { /* ignore */ }
    renderSearchHistory();
  }

  function renderSearchHistory() {
    if (!searchHistoryListEl) return;
    const list = getSearchHistory();
    if (!list.length) {
      searchHistoryListEl.innerHTML = '<div class="history-empty">暂无搜索历史</div>';
      return;
    }
    searchHistoryListEl.innerHTML = list.map(item => `
      <div class="history-item" data-history-query="${esc(item)}">
        <span class="history-item-icon">◷</span>
        <span class="history-item-text">${esc(item)}</span>
        <button type="button" class="history-item-del" data-del-history="${esc(item)}" title="删除">×</button>
      </div>
    `).join('');

    searchHistoryListEl.querySelectorAll('[data-history-query]').forEach(itemEl => {
      itemEl.addEventListener('click', event => {
        if (event.target.closest('[data-del-history]')) return;
        const q = itemEl.dataset.historyQuery;
        hideSearchHistory();
        applyHistoryQuery(q);
      });
    });

    searchHistoryListEl.querySelectorAll('[data-del-history]').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation();
        removeSearchHistoryItem(btn.dataset.delHistory);
      });
    });
  }

  function showSearchHistory() {
    if (!searchHistoryEl) return;
    renderSearchHistory();
    searchHistoryEl.hidden = false;
  }

  function hideSearchHistory() {
    if (searchHistoryEl) searchHistoryEl.hidden = true;
  }

  function applyHistoryQuery(q) {
    state.q = q;
    state.page = 1;
    if (state.view !== 'search') {
      state.view = 'search';
      state.actor = '';
      state.studio = '';
      clearActorSearchFilter();
    }
    qEl.value = q;
    clearEl.hidden = !q;
    syncUrl(true);
    updateInputs();
    saveSearchQuery(q);
    load();
  }

  function queryTerms() {
    return [...new Set(String(state.q || '')
      .replace(/\b(?:actor|studio|title|desc|series|movie):("[^"]+"|\S+)/gi, ' ')
      .replace(/[“”"]/g, ' ')
      .split(/\s+/)
      .map(value => value.replace(/^-/, '').trim())
      .filter(value => value.length > 1 && !/^[+\-]/.test(value)))];
  }

  function decodeEntities(text) {
    return String(text ?? '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
  }

  function highlight(text, terms = queryTerms()) {
    let html = esc(decodeEntities(text));
    for (const term of terms.slice(0, 8)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      html = html.replace(new RegExp(`(${escaped})`, 'gi'), '<mark>$1</mark>');
    }
    return html;
  }

  function renderSnippet(snippet) {
    if (!snippet) return '';
    return esc(snippet)
      .replace(/&lt;mark&gt;/g, '<mark>')
      .replace(/&lt;\/mark&gt;/g, '</mark>');
  }

  function mediaUrl(path) {
    return path ? `/media/preview?path=${encodeURIComponent(path)}` : '';
  }

  function showToast(message, kind = 'info') {
    if (window.PikPakUI?.toast) {
      window.PikPakUI.toast(message, kind);
      return;
    }
    toastEl.textContent = message;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2200);
  }

  function setStatus(message, isError = false) {
    if (!message) { statusEl.hidden = true; statusEl.textContent = ''; return; }
    statusEl.hidden = false;
    statusEl.textContent = message;
    statusEl.classList.toggle('error', isError);
  }

  async function api(path, params = {}) {
    const url = new URL(path, location.origin);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '' || value === false) continue;
      url.searchParams.set(key, String(value));
    }
    const response = await fetch(url, { headers: { accept: 'application/json' }, cache: 'no-store' });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try { message = (await response.json()).error || message; } catch { /* ignore */ }
      throw new Error(message);
    }
    return response.json();
  }

  async function apiPost(path, payload) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      credentials: 'same-origin',
    });
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
    return body;
  }

  function filterParams() {
    return {
      evidence: state.evidence, cloud_state: state.cloudState, has_desc: state.hasDesc ? '1' : '',
      min_previews: state.minPreviews ? '4' : '', sort: state.sort,
    };
  }

  function stateToParams() {
    return {
      q: state.q, scope: state.scope, actor: state.actor, studio: state.studio,
      ...filterParams(), page: state.page, view: state.view,
    };
  }

  function syncUrl(push = false) {
    const url = new URL(location.href);
    url.search = '';
    for (const [key, value] of Object.entries(stateToParams())) {
      if (value === undefined || value === null || value === '' || value === false || value === 1 && key === 'page') continue;
      url.searchParams.set(key, String(value));
    }
    const method = push ? 'pushState' : 'replaceState';
    history[method]({ state: { ...state } }, '', url);
  }

  let pendingSceneId = '';

  function readUrl() {
    const params = new URLSearchParams(location.search);
    state.q = params.get('q') || '';
    state.scope = params.get('scope') === 'all' ? 'all' : 'mike';
    state.actor = params.get('actor') || '';
    state.studio = params.get('studio') || '';
    const evidence = params.get('evidence') || '';
    state.evidence = ['explicit', 'dedicated', 'series', 'text'].includes(evidence) ? evidence : '';
    const cloudState = params.get('cloud_state') || '';
    state.cloudState = ['missing', 'complete', 'clip_only', 'upgrade_needed'].includes(cloudState) ? cloudState : '';
    state.hasDesc = params.get('has_desc') === '1';
    state.minPreviews = params.get('min_previews') === '4';
    const sort = params.get('sort') || '';
    state.sort = ['date', 'title', 'previews'].includes(sort) ? sort : '';
    const page = Number(params.get('page') || 1);
    state.page = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    const view = params.get('view') || 'search';
    state.view = ['search', 'actor', 'studio', 'quality', 'watch'].includes(view) ? view : 'search';
    pendingSceneId = params.get('scene') || '';
    if (state.view === 'actor' && !state.actor) state.view = 'search';
    if (state.view === 'studio' && !state.studio) state.view = 'search';
    if (state.view === 'actor' || state.view === 'studio') state.q = '';
    qEl.value = state.q;
    evidenceEl.value = state.evidence;
    if (cloudStateEl) cloudStateEl.value = state.cloudState;
    hasDescEl.checked = state.hasDesc;
    minPreviewsEl.checked = state.minPreviews;
    sortEl.value = state.sort;
    clearEl.hidden = !state.q;
    document.querySelectorAll('.scope-switch button').forEach(button => {
      button.classList.toggle('active', button.dataset.scope === state.scope);
    });
  }

  const EVIDENCE_LABELS = { explicit: '仅明确出演', dedicated: '仅专属厂牌', series: '仅专属系列', text: '仅文本命中' };
  const CLOUD_STATE_LABELS = { missing: '云盘缺失', complete: '已有完整正片', clip_only: '仅有片段', upgrade_needed: '需洗版(≤720p/片段/疑似)' };
  const SORT_LABELS = { date: '日期新→旧', title: '标题 A→Z', previews: '高清剧照最多' };

  function syncChips() {
    document.querySelectorAll('.chip[data-studio-filter]').forEach(element => {
      const active = !!state.studio && element.dataset.studioFilter === state.studio;
      element.classList.toggle('active', active);
      element.setAttribute('aria-pressed', String(active));
    });
    document.querySelectorAll('.chip[data-actor-filter]').forEach(element => {
      const active = !!state.actor && (element.dataset.actorFilter || '').toLowerCase() === state.actor.toLowerCase();
      element.classList.toggle('active', active);
      element.setAttribute('aria-pressed', String(active));
    });
  }

  function clearActorSearchFilter() {
    if (!actorSearchEl.value) return;
    actorSearchEl.value = '';
    actorRenderLimit = ACTOR_RENDER_LIMIT;
    renderFacets();
  }

  function renderActiveFilters() {
    if (!activeFiltersEl) return;
    if (state.view === 'quality' || state.view === 'watch') {
      activeFiltersEl.hidden = true;
      activeFiltersEl.innerHTML = '';
      return;
    }
    const entries = [];
    if (state.q) entries.push({ key: 'q', label: `搜索 “${state.q}”` });
    if (state.actor) entries.push({ key: 'actor', label: `演员：${state.actor}` });
    if (state.studio) entries.push({ key: 'studio', label: `厂牌：${studioMap.get(state.studio) || state.studio}` });
    if (state.evidence) entries.push({ key: 'evidence', label: EVIDENCE_LABELS[state.evidence] || state.evidence });
    if (state.cloudState) entries.push({ key: 'cloudState', label: CLOUD_STATE_LABELS[state.cloudState] || state.cloudState });
    if (state.hasDesc) entries.push({ key: 'hasDesc', label: '有简介' });
    if (state.minPreviews) entries.push({ key: 'minPreviews', label: '≥4 张高清剧照' });
    if (state.sort) entries.push({ key: 'sort', label: `排序：${SORT_LABELS[state.sort] || state.sort}` });
    activeFiltersEl.hidden = !entries.length;
    if (!entries.length) { activeFiltersEl.innerHTML = ''; return; }
    activeFiltersEl.innerHTML = '<span class="filter-label">当前筛选</span>' +
      entries.map(entry => `<span class="active-filter">${esc(entry.label)}<button type="button" data-clear-filter="${entry.key}" aria-label="移除筛选">×</button></span>`).join('') +
      '<button type="button" class="clear-all" data-clear-filter="all">清除全部</button>';
    activeFiltersEl.querySelectorAll('[data-clear-filter]').forEach(button => {
      button.addEventListener('click', () => clearFilter(button.dataset.clearFilter));
    });
  }

  function clearFilter(key) {
    if (key === 'all') {
      state.q = '';
      state.actor = '';
      state.studio = '';
      state.evidence = '';
      state.cloudState = '';
      state.hasDesc = false;
      state.minPreviews = false;
      state.sort = '';
      state.view = 'search';
      clearActorSearchFilter();
    } else if (key === 'q') {
      state.q = '';
    } else if (key === 'actor') {
      state.actor = '';
      if (state.view === 'actor') state.view = 'search';
    } else if (key === 'studio') {
      state.studio = '';
      if (state.view === 'studio') state.view = 'search';
    } else if (key === 'evidence') {
      state.evidence = '';
    } else if (key === 'cloudState') {
      state.cloudState = '';
    } else if (key === 'hasDesc') {
      state.hasDesc = false;
    } else if (key === 'minPreviews') {
      state.minPreviews = false;
    } else if (key === 'sort') {
      state.sort = '';
    } else {
      return;
    }
    state.page = 1;
    syncUrl();
    updateInputs();
    load();
  }

  function clearSearch() {
    state.q = '';
    state.page = 1;
    if (state.view !== 'search') {
      state.view = 'search';
      state.actor = '';
      state.studio = '';
      clearActorSearchFilter();
    }
    qEl.value = '';
    clearEl.hidden = true;
    syncUrl();
    updateInputs();
    load();
  }

  function setScope(scope) {
    state.scope = scope === 'all' ? 'all' : 'mike';
    state.page = 1;
    actorRenderLimit = ACTOR_RENDER_LIMIT;
    syncUrl();
    updateInputs();
    loadFacets();
    load();
  }

  function evidenceBadge(item) {
    if (item.mike_confidence === 'confirmed' || item.mike_cast) {
      return '<span class="badge explicit">明确出演</span>';
    }
    if (item.mike_level === 'dedicated_site') return '<span class="badge dedicated">专属厂牌</span>';
    if (item.mike_level === 'series') return '<span class="badge series">专属系列</span>';
    if (item.mike_level === 'text') return '<span class="badge">文本命中</span>';
    return '<span class="badge">Mike 相关</span>';
  }

  function cloudBadge(item) {
    const cloud = item.cloud;
    if (!cloud) return '';
    if (cloud.tier === 'complete') return '<span class="badge cloud">云盘</span>';
    if (cloud.tier === 'clip') return '<span class="badge cloud clip">仅片段</span>';
    if (cloud.tier === 'likely') return '<span class="badge cloud likely">疑似</span>';
    return '';
  }

  function fmtDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (!total) return '';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
      : `${minutes}:${String(secs).padStart(2, '0')}`;
  }

  function fmtSize(bytes) {
    const size = Number(bytes) || 0;
    if (!size) return '';
    if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(2)} GB`;
    return `${Math.round(size / 1024 ** 2)} MB`;
  }

  function cloudEvidence(cloud) {
    const evidence = cloud.evidence || {};
    if (evidence.source === 'download') {
      return ['云添加下载完成', evidence.info_hash ? `infohash ${evidence.info_hash.slice(0, 10)}…` : '']
        .filter(Boolean).join(' · ');
    }
    const parts = [];
    if (evidence.coverage != null) parts.push(`标题覆盖 ${Math.round(evidence.coverage * 100)}%`);
    if (evidence.actor_hits?.length) parts.push(`演员 ${evidence.actor_hits.join('、')}`);
    if (evidence.studio_hit) parts.push('片商命中');
    if (evidence.date_delta_days != null) {
      parts.push(evidence.date_delta_days === 0 ? '日期一致' : `日期差 ${evidence.date_delta_days} 天`);
    }
    if (evidence.scene_duration && evidence.cloud_duration) {
      parts.push(`时长 ${fmtDuration(evidence.cloud_duration)} / 片库 ${fmtDuration(evidence.scene_duration)}`);
    }
    return parts.join(' · ') || '索引匹配';
  }

  function cloudSection(scene) {
    const cloud = scene.cloud;
    const task = scene.cloud_task;
    if (!cloud) {
      if (task) {
        const isReady = task.status === 'ready';
        const labels = {
          queued: '排队中', downloading: '下载中', rename_pending: '规范命名重试中',
          ready: '已就绪', failed: '失败',
        };
        const statusLabel = labels[task.status] || task.status;
        return `<div class="scene-section cloud-section"><h3>云盘 <span class="cloud-tier ${isReady ? 'complete' : 'likely'}">${isReady ? '云盘完整片' : '已保存到网盘'}</span></h3>
          <div class="cloud-file">
            <div class="cloud-file-name">${esc(task.file_name || task.expected_name || '(已提交云盘任务)')}</div>
            <div class="detail-note">任务状态：<b>${esc(statusLabel)}</b>${task.progress?.progress ? ` · ${esc(task.progress.progress)}` : ''} · 目标：${esc(task.expected_name || task.file_name || '')}</div>
            <div class="cloud-actions">
              ${isReady ? `<button class="btn primary" id="cloudPlay">${ico('play', 13)}PotPlayer 播放</button>` : `<button class="btn mini-btn" id="cloudTaskRefresh">${ico('refresh', 13)}刷新状态</button>`}
              <button class="btn" id="cloudFind">找其他片源</button>
              <button class="btn" id="cloudVerify">实时核验</button>
              <button class="btn" id="cloudWatch" data-watch-mode="missing">${ico('bell', 13)}追新订阅</button>
            </div>
            <div id="cloudSearchPanel" class="cloud-search-panel" hidden></div>
          </div></div>`;
      }
      return `<div class="scene-section cloud-section"><h3>云盘 <span class="cloud-tier">未入库</span></h3>
        <div class="cloud-file">
          <div class="cloud-actions" style="margin-top:0">
            <button class="btn primary" id="cloudFind">${ico('zap', 13)}搜源补全</button>
            <button class="btn" id="cloudWatch" data-watch-mode="missing">${ico('bell', 13)}追新订阅</button>
            <button class="btn subtle" id="cloudVerify">核验网盘</button>
          </div>
          <div id="cloudSearchPanel" class="cloud-search-panel" hidden></div>
        </div></div>`;
    }
    const file = cloud.file || {};
    const label = cloud.tier === 'complete' ? '云盘完整片' : cloud.tier === 'clip' ? '仅片段' : '疑似匹配';
    const technical = [
      file.duration ? fmtDuration(file.duration) : '',
      file.width && file.height ? `${file.width}×${file.height}` : '',
      file.size ? fmtSize(file.size) : '',
    ].filter(Boolean).join(' · ');
    const findButton = cloud.tier === 'complete'
      ? '<button class="btn" id="cloudFind" data-cloud-upgrade="1">搜更高清</button>'
      : '<button class="btn" id="cloudFind">找完整片源</button>';
    const canWatchUpgrade = cloud.tier !== 'complete' || (Number(file.height) > 0 && Number(file.height) <= 720);
    const locateLink = file.name
      ? `<a class="btn" data-svc-port="8792" href="http://127.0.0.1:8792/?tab=browse&q=${encodeURIComponent(file.name)}" target="_blank" rel="noopener" title="在 8792 网盘管家定位：${esc(file.path || file.name)}">${ico('folder', 13)}网盘定位</a>`
      : '';
    return `<div class="scene-section cloud-section"><h3>云盘 <span class="cloud-tier ${esc(cloud.tier)}">${esc(label)}</span></h3>
      <div class="cloud-file">
        <div class="cloud-file-name">${esc(file.name || '(文件信息缺失)')}</div>
        <div class="detail-note">${esc(technical)}${technical && file.path ? ' · ' : ''}${esc(file.path || '')}</div>
        <div class="cloud-actions">
          ${cloud.tier === 'likely' ? '' : `<button class="btn primary" id="cloudPlay">${ico('play', 13)}PotPlayer 播放</button>`}
          ${findButton}
          ${locateLink}
          <button class="btn subtle" id="cloudVerify">核验</button>
          ${canWatchUpgrade ? `<button class="btn subtle" id="cloudWatch" data-watch-mode="upgrade">${ico('bell', 13)}${cloud.tier === 'complete' ? '洗版订阅' : '追完整版'}</button>` : ''}
        </div>
        <div id="cloudSearchPanel" class="cloud-search-panel" hidden></div>
      </div></div>`;
  }

  function candidateSource(source) {
    if (source === 'cilidog') return '磁力狗';
    if (source === 'bitsearch') return 'BitSearch';
    if (source === 'bt4g') return 'BT4G';
    if (source === 'knaben') return 'Knaben';
    if (source === 'apibay') return 'ApiBay';
    if (source === 'torrents-csv') return 'Torrents-CSV';
    return source;
  }

  function renderCloudCandidates(scene, result, panel) {
    const candidates = result.candidates || [];
    if (result.already_matched) {
      panel.innerHTML = '<div class="detail-note">云盘已有完整片，无需再找片源。</div>';
      return;
    }
    if (!candidates.length) {
      const raw = Number(result.raw_count) || 0;
      const current = result.current_file?.height ? `当前 ${result.current_file.height}p，` : '';
      const message = result.upgrade
        ? `${esc(current)}没有搜到更高清版本（${raw > 0 ? `原始结果 ${raw} 条，均未通过质量闸门` : '公开索引 0 条原始结果'}）。`
        : (raw > 0
          ? `找到 ${raw} 条原始结果，但没有一条通过质量闸门。`
          : '公开磁力索引（磁力狗 / BitSearch / Knaben / ApiBay / Torrents-CSV / BT4G）没有该场次的原始结果。');
      panel.innerHTML = `<div class="detail-note">${message}已尝试：${esc((result.queries || []).join(' / ') || '无')}</div>`;
      return;
    }
    const current = result.current_file?.height ? ` · 当前 ${result.current_file.height}p` : '';
    const optimalCand = candidates.find(c => c.optimal || c.best) || candidates[0];
    const canQuickAdd = optimalCand && !optimalCand.lower_resolution && !(optimalCand.collection && !optimalCand.collection.target_file);
    const bySrc = new Map();
    for (const c of candidates) {
      const k = c.source || 'unknown';
      bySrc.set(k, (bySrc.get(k) || 0) + 1);
    }
    const errList = Array.isArray(result.errors) ? result.errors : [];
    const srcChips = [...bySrc.entries()].map(([src, cnt]) => `<span class="source-chip ok">${esc(candidateSource(src))} · ${cnt} 条</span>`).join('')
      + errList.slice(0, 4).map(err => `<span class="source-chip err" title="${esc(err)}">${esc(String(err).split(':')[0])} 异常</span>`).join('');
    panel.innerHTML = `<div class="detail-note" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span>${result.upgrade ? '升级搜索' : '查询'}：${esc((result.queries || []).join(' / '))}${esc(current)} · 原始结果 ${Number(result.raw_count || 0)} 条 · 通过闸门 ${candidates.length} 条</span>
        ${canQuickAdd ? `<button type="button" class="btn primary mini-btn" id="cloudQuickAddOptimal">⚡ 自动选优加入云盘</button>` : ''}
      </div>
      ${srcChips ? `<div class="source-chips">${srcChips}</div>` : ''}
      ${result.upgrade ? '<div class="detail-note">升级会新增一份并自动规范归档，完成后云盘匹配指向新文件；旧文件不会自动删除。</div>' : ''}
      <div class="cloud-candidate-list">${candidates.map((candidate, index) => {
        const isOptimal = Boolean(candidate.optimal || index === 0);
        const quality = candidate.higher_resolution ? '更高清' : candidate.same_resolution ? '同分辨率' : candidate.lower_resolution ? '较低分辨率' : '';
        const collection = candidate.collection || null;
        const collectionLabel = collection
          ? `合集${collection.video_count ? ` · ${collection.video_count} 个分场` : ''}`
          : '';
        const targetLabel = collection?.target_file
          ? `目标：${collection.scene_number ? `Scene ${collection.scene_number} → ` : ''}${collection.target_file}${collection.confidence ? ` · ${collection.confidence}` : ''}`
          : '';
        const meta = [
          candidate.resolution ? `${candidate.resolution}p` : '分辨率未知',
          candidate.size_bytes ? fmtSize(candidate.size_bytes) : '大小未知',
          quality,
          collectionLabel,
          candidate.date_delta_days === 0 ? '日期一致' : (candidate.date_delta_days != null ? `日期差 ${candidate.date_delta_days} 天` : ''),
          candidateSource(candidate.source),
          candidate.seeders_unknown ? '无做种数据' : (candidate.seeders != null ? `做种 ${candidate.seeders}` : ''),
        ].filter(Boolean).join(' · ');
        return `<div class="cloud-candidate${isOptimal ? ' best' : ''}">
          <div class="cloud-candidate-title">${isOptimal ? '<span class="badge optimal">★ 推荐最优片源</span> ' : ''}${candidate.higher_resolution ? '<span class="badge cloud">更高清</span> ' : ''}${collection ? '<span class="badge cloud">合集</span> ' : ''}${candidate.suspicious_bitrate ? '<span class="badge warn">码率偏低</span> ' : ''}${esc(candidate.title)}</div>
          <div class="detail-note">${esc(meta)}</div>
          ${candidate.optimal_reason ? `<div class="detail-note">综合优选：${esc(candidate.optimal_reason)} (分值 ${esc(candidate.optimal_score)})</div>` : ''}
          ${targetLabel ? `<div class="detail-note">${esc(targetLabel)}</div>` : ''}
          <div class="detail-note">匹配：标题覆盖 ${Math.round((candidate.coverage || 0) * 100)}%${candidate.actor_hits?.length ? ` · 演员 ${esc(candidate.actor_hits.join('、'))}` : ''}${candidate.studio_hit ? ' · 片商命中' : ''}${candidate.series_hit ? ' · 系列命中' : ''}${candidate.scene_match ? ' · Scene 命中' : ''}${candidate.volume_match ? ' · 卷号命中' : ''}</div>
          <div class="cloud-actions"><button class="btn${isOptimal ? ' primary' : ''}" data-cloud-add="${esc(candidate.info_hash)}"${candidate.lower_resolution || (collection && !collection.target_file) ? ' disabled' : ''}>${result.upgrade ? '加入云盘替换' : collection ? '加入合集并定位' : '加入云盘'}</button></div>
        </div>`;
      }).join('')}</div>
      <div id="cloudTaskPanel" class="cloud-task-panel" hidden></div>`;
    panel.hidden = false;
    panel.querySelector('#cloudQuickAddOptimal')?.addEventListener('click', event => {
      addCloudCandidate(scene, optimalCand.info_hash, event.currentTarget, panel, Boolean(result.upgrade));
    });
    panel.querySelectorAll('[data-cloud-add]').forEach(button => {
      button.addEventListener('click', () => addCloudCandidate(scene, button.dataset.cloudAdd, button, panel, Boolean(result.upgrade)));
    });
  }

  async function playScene(sceneId, triggerBtn = null) {
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await apiPost('/api/cloud/play', { scene_id: sceneId });
      if (res?.ok) {
        showToast('已发送到 PotPlayer 播放');
      } else {
        showToast(`播放失败：${res?.error || '未能启动播放'}`);
      }
    } catch (error) {
      showToast(`播放失败：${error.message}`);
    } finally {
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false;
    }
  }

  function handleTaskReady(scene, data) {
    const card = resultsEl?.querySelector(`.card[data-id="${esc(scene.id)}"]`);
    if (card) {
      const badges = card.querySelector('.badges');
      if (badges && !badges.querySelector('.badge.cloud')) {
        const span = document.createElement('span');
        span.className = 'badge cloud';
        span.textContent = '云盘';
        badges.appendChild(span);
      }
    }
    if (!modalEl.hidden) {
      setTimeout(() => openScene(scene.id), 300);
    }
  }

  function renderCloudTask(scene, task, panel) {
    if (!task) return;
    let taskPanel = panel.querySelector('#cloudTaskPanel');
    if (!taskPanel) {
      taskPanel = document.createElement('div');
      taskPanel.id = 'cloudTaskPanel';
      taskPanel.className = 'cloud-task-panel';
      panel.appendChild(taskPanel);
    }
    const labels = {
      queued: '排队中', downloading: '下载中', rename_pending: '规范命名重试中',
      ready: '已就绪', failed: '失败',
    };
    const progress = task.progress?.progress || '';
    const isReady = task.status === 'ready';
    taskPanel.hidden = false;
    taskPanel.innerHTML = `<div class="cloud-task ${isReady ? 'ready' : ''}">
      <div class="cloud-task-header">
        <div><b>${esc(labels[task.status] || task.status)}</b>${progress ? ` · ${esc(progress)}` : ''}${task.error_code ? ` · ${esc(task.error_code)}` : ''}</div>
        <div class="cloud-task-actions">
          ${!isReady && task.status !== 'failed' ? '<button type="button" class="btn mini-btn" id="cloudTaskRefresh">🔄 立即刷新</button>' : ''}
          ${isReady ? '<button type="button" class="btn primary" id="cloudTaskPlay">▶ 立即播放 (PotPlayer)</button>' : ''}
        </div>
      </div>
      ${task.expected_name ? `<div class="detail-note">目标名：${esc(task.expected_name)}</div>` : ''}
      ${task.collection?.target_file ? `<div class="detail-note">合集目标：${task.collection.scene_number ? `Scene ${esc(task.collection.scene_number)} → ` : ''}${esc(task.collection.target_file)}${task.collection.confidence ? ` · ${esc(task.collection.confidence)}` : ''}</div>` : ''}
      ${task.file_name ? `<div class="detail-note">当前文件：${esc(task.file_name)}</div>` : ''}
      ${task.progress?.message ? `<div class="detail-note">${esc(task.progress.message)}</div>` : ''}
    </div>`;

    taskPanel.querySelector('#cloudTaskRefresh')?.addEventListener('click', async event => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.textContent = '刷新中…';
      try {
        const data = await api('/api/cloud/task', { scene_id: scene.id, force: '1' });
        renderCloudTask(scene, data.task, panel);
        if (data.task?.status === 'ready') {
          showToast('云盘文件已就绪，可直接播放');
          handleTaskReady(scene, data);
        } else {
          showToast(`已刷新：${labels[data.task?.status] || data.task?.status || '进行中'}`);
        }
      } catch (err) {
        showToast(`刷新失败：${err.message}`);
      } finally {
        if (btn.isConnected) { btn.disabled = false; btn.textContent = '🔄 立即刷新'; }
      }
    });

    taskPanel.querySelector('#cloudTaskPlay')?.addEventListener('click', event => {
      playScene(scene.id, event.currentTarget);
    });
  }

  let activePollTimer = null;
  async function pollCloudTask(scene, panel) {
    if (activePollTimer) clearTimeout(activePollTimer);
    const started = Date.now();
    const tick = async (force = false) => {
      let data;
      try {
        data = await api('/api/cloud/task', { scene_id: scene.id, ...(force ? { force: '1' } : {}) });
      } catch (error) {
        const taskPanel = panel.querySelector('#cloudTaskPanel');
        if (taskPanel) taskPanel.innerHTML = `<div class="detail-note">任务状态查询失败：${esc(error.message)}</div>`;
        return;
      }
      renderCloudTask(scene, data.task, panel);
      if (data.task?.status === 'ready') {
        showToast('云盘文件已就绪');
        handleTaskReady(scene, data);
        return;
      }
      if (data.task?.status === 'failed') {
        showToast(`云盘任务失败：${data.task.error_code || '未知错误'}`);
        return;
      }
      if (Date.now() - started < 30 * 60_000) {
        activePollTimer = setTimeout(() => tick(false), 3000);
      }
    };
    activePollTimer = setTimeout(() => tick(true), 400);
  }

  async function addCloudCandidate(scene, infoHash, button, panel, upgrade = false) {
    button.disabled = true;
    try {
      const result = await apiPost('/api/cloud/add', { scene_id: scene.id, info_hash: infoHash, upgrade });
      showToast(result.existing ? '该片源已在下载或已有云盘文件' : upgrade ? '已加入云盘，完成后替换当前云盘映射' : '已加入云盘');
      renderCloudTask(scene, result.task, panel);
      if (result.task?.status === 'ready') {
        showToast('云盘文件已就绪，可直接播放');
        handleTaskReady(scene, result);
      } else {
        pollCloudTask(scene, panel);
      }
    } catch (error) {
      button.disabled = false;
      showToast(`加入云盘失败：${error.message}`);
    }
  }

  async function runCloudSearch(scene, panel, { upgrade = false } = {}) {
    panel.hidden = false;
    panel.innerHTML = `<div class="detail-note">正在搜索公开磁力索引${upgrade ? '（更高清版本）' : ''}…</div>`;
    try {
      const result = await apiPost('/api/cloud/search', { scene_id: scene.id, upgrade });
      renderCloudCandidates(scene, result, panel);
    } catch (error) {
      panel.innerHTML = `<div class="detail-note">搜索失败：${esc(error.message)}</div>`;
    }
  }

  function descriptionBadge(item) {
    if (item.description_status === 'auto_summary') return '<span class="badge auto">自动摘要</span>';
    if (item.description_status === 'official') return '<span class="badge">官方简介</span>';
    if (item.description_status === 'invalid') return '<span class="badge warn">无效条目</span>';
    return '<span class="badge warn">缺简介</span>';
  }

  function previewBadge(item) {
    const remote = (item.remote_previews || []).length;
    const total = Number(item.preview_count || 0) + remote;
    const gallery = Number(item.gallery_count || 0);
    const label = gallery > 0 ? `${gallery} 高清` : (total > 0 ? '无高清剧照' : '无预览');
    return `<span class="card-preview-count">${esc(label)}${gallery > 0 && total > gallery ? ` · 共 ${total}` : ''}${remote ? ` · 远程 ${remote}` : ''}</span>`;
  }

  function actorLinks(item) {
    const actors = Array.isArray(item.actors) ? item.actors : [];
    return actors.slice(0, 5).map(name =>
      `<a class="actor-link" href="#" data-actor="${esc(name)}">${highlight(name)}</a>`).join('、');
  }

  function cardHtml(item) {
    const previews = [...new Set([
      ...(item.preview_paths || []).map(mediaUrl),
      ...(item.remote_previews || []),
    ])];
    const cover = item.cover_path ? mediaUrl(item.cover_path) : (previews[0] || item.poster_url || '');
    const snippet = item.snippet ? `<div class="card-snippet">${renderSnippet(item.snippet)}</div>` : '';
    const playable = item.cloud && item.cloud.tier !== 'likely';
    const playTitle = item.cloud?.file?.height ? `PotPlayer 播放 (${item.cloud.file.height}p)` : 'PotPlayer 播放';
    return `<article class="card" data-id="${esc(item.id)}">
      <div class="card-media" data-cover="${esc(cover)}">
        ${cover ? `<img loading="lazy" decoding="async" src="${esc(cover)}" alt="${esc(item.title)}">` : '<div class="noimg">暂无预览图</div>'}
        ${playable ? `<button type="button" class="card-play-btn" data-card-play="${esc(item.id)}" title="${esc(playTitle)}" aria-label="${esc(playTitle)}" data-stop>${ico('play', 18)}</button>` : ''}
        <div class="badges">${cloudBadge(item)}${item.equivalents_count > 1 ? `<span class="badge">多站×${item.equivalents_count}</span>` : ''}</div>
        ${previewBadge(item)}
      </div>
      <div class="card-body">
        <div class="card-head-row">
          <h2 class="card-title">${highlight(item.title || '未命名场次')}</h2>
          ${item.url ? `<a class="card-ext-link" href="${esc(item.url)}" target="_blank" rel="noreferrer" title="打开官方页" data-stop>${ico('external', 13)}</a>` : ''}
        </div>
        <div class="card-meta"><button type="button" class="meta-link" data-studio-link="${esc(item.studio)}">${esc(item.studio_name || item.studio)}</button><span>${esc(item.date_iso || item.date || '日期未标注')}</span>${item.runtime ? `<span>${esc(item.runtime)}</span>` : ''}</div>
        <div class="card-actors">${actorLinks(item) || '<span class="muted">演员未标注</span>'}</div>
        ${snippet}
      </div>
      <script type="application/json" class="card-previews">${esc(JSON.stringify(previews))}</script>
    </article>`;
  }

  function attachCardEvents() {
    document.querySelectorAll('.card').forEach(card => {
      const media = card.querySelector('.card-media');
      const img = media?.querySelector('img');
      if (!media || !img) return;
      let paths = [];
      try { paths = JSON.parse(card.querySelector('.card-previews')?.textContent || '[]'); } catch { paths = []; }
      const cover = media.dataset.cover || img.src;
      if (!paths.length) paths = [cover];
      let index = 0;
      let timer = null;
      media.addEventListener('mouseenter', () => {
        if (paths.length < 2) return;
        timer = setInterval(() => {
          index = (index + 1) % paths.length;
          img.src = paths[index];
        }, 900);
      });
      media.addEventListener('mouseleave', () => {
        clearInterval(timer);
        timer = null;
        img.src = cover;
        index = 0;
      });
      img.addEventListener('error', () => {
        img.style.display = 'none';
        if (!media.querySelector('.noimg')) {
          const empty = document.createElement('div');
          empty.className = 'noimg';
          empty.textContent = '预览图加载失败';
          media.appendChild(empty);
        }
      });
    });
    resultsEl.querySelectorAll('[data-card-play]').forEach(button => {
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        playScene(button.dataset.cardPlay, button);
      });
    });
    resultsEl.querySelectorAll('[data-detail]').forEach(button => {
      button.addEventListener('click', event => {
        event.stopPropagation();
        openScene(button.dataset.detail);
      });
    });
    resultsEl.querySelectorAll('[data-actor]').forEach(link => {
      link.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        openActor(link.dataset.actor);
      });
    });
    resultsEl.querySelectorAll('[data-studio-link]').forEach(button => {
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        openStudio(button.dataset.studioLink);
      });
    });
    resultsEl.querySelectorAll('.card').forEach(card => {
      card.addEventListener('click', event => {
        if (event.target.closest('[data-stop], [data-actor], [data-studio-link], [data-detail], a, button')) return;
        openScene(card.dataset.id);
      });
    });
  }

  function renderCards(items) {
    if (!items.length) {
      resultsEl.innerHTML = `<div class="empty"><b>没有匹配的场次</b><br>试试清除筛选、切换“全部目录”，或只搜索简介中的关键词。<div class="empty-actions"><button type="button" class="btn" id="emptyClear">清除全部筛选</button><button type="button" class="btn" id="emptyAll">切换到全部目录</button></div></div>`;
      resultsEl.querySelector('#emptyClear')?.addEventListener('click', () => clearFilter('all'));
      resultsEl.querySelector('#emptyAll')?.addEventListener('click', () => setScope('all'));
      return;
    }
    resultsEl.innerHTML = items.map(cardHtml).join('');
    attachCardEvents();
  }

  function renderPager(total, pageSize) {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (pages <= 1) { pagerEl.innerHTML = ''; return; }
    const page = state.page;
    const nums = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2]);
    const buttons = [...nums].filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
    let html = `<button data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>←</button>`;
    let previous = 0;
    for (const n of buttons) {
      if (previous && n - previous > 1) html += '<span class="page-info">…</span>';
      html += `<button data-page="${n}" class="${n === page ? 'active' : ''}">${n}</button>`;
      previous = n;
    }
    html += `<button data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>→</button>`;
    html += `<span class="page-info">共 ${total} 场</span>`;
    pagerEl.innerHTML = html;
    pagerEl.querySelectorAll('button[data-page]').forEach(button => {
      button.addEventListener('click', () => {
        const next = Number(button.dataset.page);
        if (!Number.isFinite(next) || next < 1 || next > pages) return;
        state.page = next;
        syncUrl();
        load();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    });
  }

  async function loadFacets() {
    const request = ++facetRequest;
    try {
      const data = await api('/api/facets', { scope: state.scope });
      if (request !== facetRequest) return;
      facets = data;
      renderFacets();
    } catch (error) {
      if (request === facetRequest) console.error(error);
    }
    try {
      const studios = await api('/api/studios');
      if (request !== facetRequest) return;
      studioMap = new Map(studios.map(item => [item.id, item.name]));
      renderStudios(studios);
      renderActiveFilters();
    } catch (error) {
      if (request === facetRequest) console.error(error);
    }
  }

  function renderFacets() {
    const needle = actorSearchEl.value.trim().toLowerCase();
    const total = (facets.actors || []).length;
    const actors = (facets.actors || []).filter(item => !needle || item.name.toLowerCase().includes(needle));
    const selected = state.actor
      ? actors.find(item => item.name.toLowerCase() === state.actor.toLowerCase())
      : null;
    let visible = actors.slice(0, actorRenderLimit);
    if (selected && !visible.includes(selected)) {
      visible = [selected, ...visible.slice(0, Math.max(0, actorRenderLimit - 1))];
    }
    const remaining = Math.max(0, actors.length - visible.length);
    actorListEl.innerHTML = actors.length
      ? visible.map(item => `<button type="button" class="chip ${state.actor && state.actor.toLowerCase() === item.name.toLowerCase() ? 'active' : ''}" data-actor-filter="${esc(item.name)}" aria-pressed="${state.actor && state.actor.toLowerCase() === item.name.toLowerCase()}">${esc(item.name)}<small>${item.n}</small></button>`).join('') +
        (remaining ? `<button type="button" class="chip more" data-actor-more>显示更多（${remaining}）</button>` : '')
      : '<span class="muted">没有匹配的演员</span>';
    $('#actorCount').textContent = needle ? `${actors.length}/${total}` : `${total}`;
    actorListEl.querySelectorAll('[data-actor-filter]').forEach(button => {
      button.addEventListener('click', () => openActor(button.dataset.actorFilter));
    });
    actorListEl.querySelector('[data-actor-more]')?.addEventListener('click', () => {
      actorRenderLimit += ACTOR_RENDER_LIMIT;
      renderFacets();
    });
  }

  function renderStudios(studios) {
    const items = studios.filter(item => Number(item.mike_scene_count || 0) > 0 || state.scope === 'all');
    studioListEl.innerHTML = items.map(item => `<button type="button" class="chip ${state.studio === item.id ? 'active' : ''}" data-studio-filter="${esc(item.id)}" aria-pressed="${state.studio === item.id}">${esc(item.name)}<small>${state.scope === 'all' ? item.scene_count : item.mike_scene_count}</small></button>`).join('');
    $('#studioCount').textContent = `${items.length}`;
    studioListEl.querySelectorAll('[data-studio-filter]').forEach(button => {
      button.addEventListener('click', () => openStudio(button.dataset.studioFilter));
    });
    syncChips();
  }

  function renderSkeletonCards(count = 6) {
    resultsEl.innerHTML = Array.from({ length: count }, () => `
      <div class="v7-skeleton-card">
        <div class="v7-skeleton v7-skeleton-media"></div>
        <div class="v7-skeleton-lines">
          <div class="v7-skeleton v7-skeleton-line" style="width:78%"></div>
          <div class="v7-skeleton v7-skeleton-line" style="width:46%"></div>
          <div class="v7-skeleton v7-skeleton-line" style="width:62%"></div>
        </div>
      </div>
    `).join('');
  }

  async function load() {
    const request = ++loadRequest;
    setStatus('');
    pagerEl.innerHTML = '';
    const isGridView = !['quality', 'watch'].includes(state.view);
    resultsEl.classList.toggle('grid', isGridView);
    if (isGridView) renderSkeletonCards(8);
    else { resultsEl.innerHTML = ''; setStatus('加载中…'); }
    document.querySelectorAll('.coactors').forEach(element => element.remove());
    backToSearchEl.hidden = state.view === 'search';
    document.querySelectorAll('.nav-link').forEach(item => item.classList.toggle('active', item.dataset.view === state.view));
    if (state.view === 'quality') {
      await renderQuality(request);
      return;
    }
    if (state.view === 'watch') {
      await renderWatch(request);
      return;
    }
    try {
      let data;
      if (state.view === 'actor' && state.actor) {
        data = await api('/api/actor', { name: state.actor, scope: state.scope, ...filterParams(), page: state.page });
        if (request !== loadRequest) return;
        pageTitleEl.textContent = state.actor;
        pageSubtitleEl.textContent = `${data.total} 场 ${state.scope === 'all' ? '目录作品' : 'Mike 场次'} · 合作演员 ${data.co_actors.length} 位`;
        renderCoActors(data.co_actors);
        renderCards(data.items);
        renderPager(data.total, data.page_size);
        resultCountEl.textContent = `共 ${data.total} 场`;
        setStatus('');
      } else if (state.view === 'studio' && state.studio) {
        data = await api('/api/studio', { id: state.studio, scope: state.scope, ...filterParams(), page: state.page });
        if (request !== loadRequest) return;
        const name = data.studio_name || studioMap.get(state.studio) || state.studio;
        pageTitleEl.textContent = name;
        pageSubtitleEl.textContent = `${data.total} 场`;
        renderCards(data.items);
        renderPager(data.total, data.page_size);
        resultCountEl.textContent = `共 ${data.total} 场`;
        setStatus('');
      } else {
        data = await api('/api/search', { ...stateToParams(), page: state.page });
        if (request !== loadRequest) return;
        pageTitleEl.textContent = state.scope === 'all' ? '全部官方目录' : 'Mike 生态圈';
        pageSubtitleEl.textContent = `${state.scope === 'all' ? '全部场次' : 'Mike 相关场次'}${state.q ? ` · 搜索 “${state.q}”` : ''}`;
        renderCards(data.items);
        renderPager(data.total, data.page_size);
        resultCountEl.textContent = `共 ${data.total} 场`;
        setStatus('');
      }
    } catch (error) {
      if (request !== loadRequest) return;
      setStatus(`加载失败：${error.message}`, true);
      resultsEl.innerHTML = `<div class="empty"><b>加载失败</b><br>${esc(error.message)}</div>`;
    }
  }

  function renderCoActors(coActors) {
    const existing = document.querySelector('.coactors');
    if (existing) existing.remove();
    if (!coActors?.length) return;
    const box = document.createElement('div');
    box.className = 'coactors filter-block';
    box.innerHTML = `<div class="filter-title"><span>合作演员</span></div><div class="chip-list">${coActors.map(item => `<button class="chip" data-actor-filter="${esc(item.name)}">${esc(item.name)}<small>${item.n}</small></button>`).join('')}</div>`;
    resultsEl.parentElement.insertBefore(box, resultsEl);
    box.querySelectorAll('[data-actor-filter]').forEach(button => {
      button.addEventListener('click', () => openActor(button.dataset.actorFilter));
    });
  }

  async function renderQuality(request = null) {
    pageTitleEl.textContent = '数据质量';
    pageSubtitleEl.textContent = 'Mike 场次的简介、预览图、官方链接与无效条目';
    resultCountEl.textContent = '';
    backToSearchEl.hidden = false;
    try {
      const data = await api('/api/quality');
      if (request !== null && request !== loadRequest) return;
      const meta = data.meta || {};
      const studios = data.studios || [];
      const totals = studios.reduce((acc, row) => {
        for (const key of ['mike_scenes', 'official_descriptions', 'auto_summaries', 'missing_descriptions', 'invalid_scenes', 'previews_4plus', 'no_preview', 'trailers']) {
          acc[key] = (acc[key] || 0) + Number(row[key] || 0);
        }
        return acc;
      }, {});
      const cards = [
        ['Mike 场次', totals.mike_scenes || 0],
        ['官方简介', totals.official_descriptions || 0],
        ['自动摘要', totals.auto_summaries || 0],
        ['高清剧照 ≥4', totals.previews_4plus || 0],
        ['0 张高清', totals.no_preview || 0],
        ['无效条目', totals.invalid_scenes || 0],
        ['黑图排除', Number(meta.blacklisted_previews || 0)],
        ['官方预告', totals.trailers || 0],
      ];
      const table = studios.map(row => `<tr>
        <td><button class="link-btn" data-studio-filter="${esc(row.studio_id)}">${esc(row.studio_name || row.studio_id)}</button></td>
        <td>${row.mike_scenes}</td>
        <td>${row.official_descriptions}</td>
        <td>${row.auto_summaries}</td>
        <td class="${row.missing_descriptions ? 'bad' : 'good'}">${row.missing_descriptions}</td>
        <td class="${row.previews_4plus ? 'good' : 'bad'}">${row.previews_4plus}</td>
        <td class="${row.no_preview ? 'bad' : 'good'}">${row.no_preview}</td>
        <td class="${row.invalid_scenes ? 'bad' : 'good'}">${row.invalid_scenes}</td>
        <td>${row.trailers}</td>
      </tr>`).join('');
      resultsEl.innerHTML = `<div class="quality-cards">${cards.map(([label, value]) => `<div class="stat"><b>${Number(value).toLocaleString()}</b><span>${label}</span></div>`).join('')}</div>
        <div style="overflow:auto"><table class="quality-table"><thead><tr>
          <th>厂牌</th><th>Mike 场次</th><th>官方简介</th><th>自动摘要</th><th>缺简介</th>
          <th>高清 ≥4</th><th>0 高清</th><th>无效</th><th>预告</th>
        </tr></thead><tbody>${table}</tbody></table></div>
        <div class="detail-note">索引生成：${esc(meta.generated_at_utc || '未知')} · 数据源：${esc(meta.source || '')} · Mike 基线：${esc(meta.mike_scenes || '')} 场 · 全部场次：${esc(meta.total_scenes || '')} · 黑图排除：${esc(meta.blacklisted_previews || '0')} 张</div>`;
      resultsEl.querySelectorAll('[data-studio-filter]').forEach(button => {
        button.addEventListener('click', () => openStudio(button.dataset.studioFilter));
      });
      setStatus('');
    } catch (error) {
      if (request !== null && request !== loadRequest) return;
      setStatus(`加载失败：${error.message}`, true);
    }
  }

  let watchFilter = 'all';
  async function renderWatch(request = null) {
    pageTitleEl.textContent = '追新订阅';
    pageSubtitleEl.textContent = '管理缺失与洗版订阅，自动巡检新源并触发云端下载';
    backToSearchEl.hidden = false;
    try {
      const data = await api('/api/cloud/watch');
      if (request !== null && request !== loadRequest) return;
      const items = data.items || [];
      const activeCount = items.filter(x => x.status === 'active').length;
      const fulfilledCount = items.filter(x => ['satisfied', 'fulfilled', 'queued'].includes(x.status)).length;
      const cancelledCount = items.filter(x => x.status === 'cancelled').length;
      const filtered = items.filter(x => {
        if (watchFilter === 'active') return x.status === 'active';
        if (watchFilter === 'done') return ['satisfied', 'fulfilled', 'queued'].includes(x.status);
        if (watchFilter === 'cancelled') return x.status === 'cancelled';
        return true;
      });
      resultCountEl.textContent = `共 ${items.length} 条订阅`;
      const summary = `<div class="quality-cards">
        <div class="stat"><b>${activeCount}</b><span>巡检中</span></div>
        <div class="stat"><b>${fulfilledCount}</b><span>已入库 / 下载中</span></div>
        <div class="stat"><b>${cancelledCount}</b><span>已取消</span></div>
      </div>
      <div class="watch-filters">
        <button type="button" class="chip ${watchFilter === 'all' ? 'active' : ''}" data-wf="all">全部 (${items.length})</button>
        <button type="button" class="chip ${watchFilter === 'active' ? 'active' : ''}" data-wf="active">巡检中 (${activeCount})</button>
        <button type="button" class="chip ${watchFilter === 'done' ? 'active' : ''}" data-wf="done">已满足/队列 (${fulfilledCount})</button>
        <button type="button" class="chip ${watchFilter === 'cancelled' ? 'active' : ''}" data-wf="cancelled">已取消 (${cancelledCount})</button>
      </div>`;
      if (!filtered.length) {
        resultsEl.innerHTML = summary + '<div class="empty"><b>当前筛选下暂无追新订阅</b><br>在任意影片详情弹窗点击「🔔 加入追新订阅」或「🔔 洗版订阅」，即可在此统一管理。</div>';
        resultsEl.querySelectorAll('[data-wf]').forEach(btn => btn.addEventListener('click', () => { watchFilter = btn.dataset.wf; renderWatch(request); }));
        setStatus('');
        return;
      }
      const statusLabels = { active: '巡检中', queued: '已入列', satisfied: '已满足', fulfilled: '已满足', cancelled: '已取消' };
      const modeLabels = { missing: '缺片追新', upgrade: '高清洗版' };
      resultsEl.innerHTML = summary + `<div class="watch-list">${filtered.map(item => {
        const thumb = item.cover_path ? mediaUrl(item.cover_path) : (item.poster_url || '');
        const stLabel = statusLabels[item.status] || item.status;
        const mLabel = modeLabels[item.mode] || item.mode;
        const isCancelled = item.status === 'cancelled';
        return `<div class="watch-item" data-watch-scene="${esc(item.scene_id)}">
          ${thumb ? `<img class="watch-thumb" loading="lazy" src="${esc(thumb)}" alt="">` : '<div class="watch-thumb"></div>'}
          <div class="watch-meta">
            <div class="watch-title" title="${esc(item.scene_title)}">${esc(item.scene_title)}</div>
            <div class="watch-sub">
              <span>${esc(item.studio_name || item.studio_id || '未知厂牌')}</span>
              ${item.date_iso ? `<span>${esc(item.date_iso)}</span>` : ''}
              <span class="badge">${esc(mLabel)} ≥${esc(item.min_height || 1080)}p</span>
              <span class="badge ${item.status === 'active' ? 'explicit' : ''}">${esc(stLabel)}</span>
              ${item.cloud ? '<span class="badge cloud">云盘已有匹配</span>' : ''}
              ${item.last_checked_at ? `<span>上次巡检：${esc(String(item.last_checked_at).slice(0, 16).replace('T', ' '))}</span>` : ''}
            </div>
          </div>
          <div class="watch-actions">
            <button type="button" class="btn primary" data-watch-open="${esc(item.scene_id)}">详情 / 找片源</button>
            ${isCancelled
              ? `<button type="button" class="btn" data-watch-toggle="add" data-scene-id="${esc(item.scene_id)}" data-mode="${esc(item.mode || 'missing')}" data-height="${esc(item.min_height || 1080)}">恢复订阅</button>`
              : `<button type="button" class="btn" data-watch-toggle="remove" data-scene-id="${esc(item.scene_id)}" data-mode="${esc(item.mode || 'missing')}" data-height="${esc(item.min_height || 1080)}">取消订阅</button>`}
          </div>
        </div>`;
      }).join('')}</div>`;
      resultsEl.querySelectorAll('[data-wf]').forEach(btn => {
        btn.addEventListener('click', () => { watchFilter = btn.dataset.wf; renderWatch(request); });
      });
      resultsEl.querySelectorAll('[data-watch-open]').forEach(btn => {
        btn.addEventListener('click', () => openScene(btn.dataset.watchOpen));
      });
      resultsEl.querySelectorAll('[data-watch-toggle]').forEach(btn => {
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await apiPost('/api/cloud/watch', {
              scene_id: btn.dataset.sceneId,
              min_height: Number(btn.dataset.height) || 1080,
              mode: btn.dataset.mode || 'missing',
              action: btn.dataset.watchToggle,
            });
            showToast(btn.dataset.watchToggle === 'remove' ? '已取消订阅' : '已恢复追新订阅');
            renderWatch(request);
          } catch (error) {
            btn.disabled = false;
            showToast(`操作失败：${error.message}`);
          }
        });
      });
      setStatus('');
    } catch (error) {
      if (request !== null && request !== loadRequest) return;
      setStatus(`加载失败：${error.message}`, true);
    }
  }

  async function openScene(id) {
    const request = ++sceneRequest;
    try {
      const scene = await api('/api/scene', { id });
      if (request !== sceneRequest) return;
      const previews = scene.previews || [];
      const gallery = previews.filter(item => item.kind === 'gallery');
      const storyboard = previews.filter(item => item.kind === 'storyboard');
      const remote = (scene.remote_previews || []).map(url => ({ kind: 'remote_gallery', url }));
      const views = [
        ...gallery.map(item => ({ kind: 'gallery', src: mediaUrl(item.path), width: item.width, height: item.height })),
        ...remote.map(item => ({ kind: item.kind, src: item.url })),
      ].filter(item => item.src);
      const uniqueViews = [...new Map(views.map(item => [item.src, item])).values()];
      const first = uniqueViews[0];
      const thumbHtml = uniqueViews.slice(0, 24).map((item, index) => `
        <button class="${index === 0 ? 'active' : ''}" data-preview-src="${esc(item.src)}" title="${esc(item.kind)}${item.width ? ` · ${item.width}×${item.height || '?'}` : ''}">
          <img loading="lazy" src="${esc(item.src)}" alt="">
        </button>`).join('');
      const actorHtml = (scene.actors || []).map(actor => `<button class="actor-chip" data-actor="${esc(actor.name)}">${esc(actor.name)}</button>`).join('');
      const links = [];
      if (scene.url) links.push(`<a class="btn" href="${esc(scene.url)}" target="_blank" rel="noreferrer">${ico('external', 13)}官方页</a>`);
      if (scene.trailer_url) links.push(`<a class="btn" href="${esc(scene.trailer_url)}" target="_blank" rel="noreferrer">${ico('play', 12)}预告</a>`);
      links.push(`<button class="btn" id="copyCanonicalTitle">${ico('copy', 13)}复制规范片名</button>`);
      if (scene.url) links.push(`<button class="btn subtle" id="copyOfficialLink">复制链接</button>`);
      const wbTasksHtml = Array.isArray(scene.workbench_tasks) && scene.workbench_tasks.length
        ? `<div class="scene-section"><h3>关联工作台任务</h3><div class="wb-ref-chips">${scene.workbench_tasks.map(t =>
            `<a class="wb-ref-chip" data-svc-port="8790" href="http://127.0.0.1:8790/?task=${encodeURIComponent(t.task_id)}" target="_blank" rel="noopener">${ico('crosshair', 13)}${esc(t.task_id)}${t.compilation ? ' · 合集' : ''}</a>`
          ).join('')}</div></div>`
        : '';
      modalBody.innerHTML = `<div class="scene-detail">
        <div class="scene-gallery">
          <img class="gallery-main" id="galleryMain" src="${esc(first?.src || scene.poster_url || '')}" alt="">
          <div class="gallery-strip">${thumbHtml}</div>
          <div class="detail-note" style="margin-top:8px">高清剧照 ${uniqueViews.length} 张（点击主图全屏缩放）${storyboard.length ? ` · 另有 ${storyboard.length} 张低清分镜` : ''}</div>
        </div>
        <div class="scene-info">
          <div>
            <h2 id="modalTitle">${highlight(scene.title || '未命名场次')}</h2>
            <div class="scene-meta" style="margin-top:6px">
              <button type="button" class="meta-link" data-studio-detail="${esc(scene.studio)}">${esc(scene.studio_name || scene.studio)}</button>
              <span>${esc(scene.date_iso || scene.date || '日期未标注')}</span>
              ${scene.runtime ? `<span>${esc(scene.runtime)}</span>` : ''}
              ${scene.series ? `<span>系列：${esc(scene.series)}</span>` : ''}
              ${scene.movie_title ? `<span>影片：${esc(scene.movie_title)}</span>` : ''}
            </div>
          </div>
          <div class="detail-badges">${evidenceBadge(scene)}${cloudBadge(scene)}${descriptionBadge(scene)}</div>
          ${cloudSection(scene)}
          ${wbTasksHtml}
          <div class="scene-section"><h3>演员</h3><div class="actor-chips">${actorHtml || '<span class="muted">演员未标注</span>'}</div></div>
          <div class="scene-section"><h3>简介</h3><div class="scene-desc">${highlight(scene.description || '暂无简介')}</div></div>
          ${Array.isArray(scene.equivalents) && scene.equivalents.length ? `<div class="scene-section"><h3>等价场次 / 合集 (${scene.equivalents.length})</h3><div class="detail-note">${scene.equivalents.map(eq => `<div style="margin:4px 0;"><button type="button" class="btn mini-btn" data-detail="${esc(eq.scene_id)}">${esc(eq.studio_name || eq.studio_id)}</button> <strong>${esc(eq.title)}</strong> ${eq.date_iso ? `(${esc(eq.date_iso)})` : ''}</div>`).join('')}</div></div>` : ''}
          <div class="scene-links">${links.join('')}</div>
        </div>
      </div>`;
      modalEl.hidden = false;
      document.body.style.overflow = 'hidden';
      const mainImg = $('#galleryMain');
      mainImg?.addEventListener('click', () => {
        const list = uniqueViews.length ? uniqueViews : (scene.poster_url ? [{ src: scene.poster_url, kind: 'poster' }] : []);
        const activeBtn = modalBody.querySelector('[data-preview-src].active');
        const idx = activeBtn ? Math.max(0, list.findIndex(v => v.src === activeBtn.dataset.previewSrc)) : 0;
        openGalleryLightbox(list, idx, scene.title || '高清剧照');
      });
      modalBody.querySelectorAll('[data-preview-src]').forEach(button => {
        button.addEventListener('click', () => {
          modalBody.querySelectorAll('[data-preview-src]').forEach(item => item.classList.remove('active'));
          button.classList.add('active');
          mainImg.src = button.dataset.previewSrc;
        });
      });
      modalBody.querySelectorAll('[data-actor]').forEach(button => {
        button.addEventListener('click', () => { closeModal(); openActor(button.dataset.actor); });
      });
      modalBody.querySelectorAll('[data-detail]').forEach(button => {
        button.addEventListener('click', () => openScene(button.dataset.detail));
      });
      modalBody.querySelector('[data-studio-detail]')?.addEventListener('click', () => {
        const studio = modalBody.querySelector('[data-studio-detail]').dataset.studioDetail;
        closeModal();
        openStudio(studio);
      });
      modalBody.querySelector('#copyCanonicalTitle')?.addEventListener('click', async () => {
        const studio = scene.studio_name || scene.studio || '';
        const actors = (scene.actors || []).map(a => a.name).filter(n => n && n.toLowerCase() !== 'mike adriano').join('&');
        const parts = [studio, scene.title, actors, scene.date_iso].filter(Boolean);
        const text = parts.join('-');
        try {
          await navigator.clipboard.writeText(text);
          showToast('已复制规范片名：' + text, 'ok');
        } catch {
          showToast('复制失败，请手动复制：' + text, 'warn');
        }
      });
      modalBody.querySelector('#copyOfficialLink')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(scene.url);
          showToast('官方链接已复制');
        } catch {
          showToast('复制失败，请手动选择链接');
        }
      });
      modalBody.querySelector('#cloudFind')?.addEventListener('click', () => {
        const panel = modalBody.querySelector('#cloudSearchPanel');
        const button = modalBody.querySelector('#cloudFind');
        if (panel) runCloudSearch(scene, panel, { upgrade: button?.dataset.cloudUpgrade === '1' });
      });
      modalBody.querySelector('#cloudVerify')?.addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const result = await apiPost('/api/cloud/verify', { scene_id: scene.id });
          if (result?.ok) {
            showToast(result.in_progress ? '云任务仍在下载/排队中' : '云盘文件核验通过');
            openScene(scene.id);
          } else if (result?.stale) {
            showToast(`云盘匹配已失效：${result.reason === 'file_missing' ? '文件不存在' : '元数据已变化'}`);
            openScene(scene.id);
          } else {
            showToast(`核验提示：${result?.error || 'PikPak 未匹配到该场次文件'}`);
          }
        } catch (error) {
          showToast(`核验失败：${error.message}`);
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      });
      modalBody.querySelector('#cloudTaskRefresh')?.addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        button.textContent = '刷新中…';
        try {
          const data = await api('/api/cloud/task', { scene_id: scene.id, force: '1' });
          if (data.task?.status === 'ready') {
            showToast('云盘文件已就绪，可直接播放');
            handleTaskReady(scene, data);
          } else {
            showToast(`当前状态：${data.task?.status || '进行中'}`);
            openScene(scene.id);
          }
        } catch (error) {
          showToast(`刷新失败：${error.message}`);
        } finally {
          if (button.isConnected) { button.disabled = false; button.textContent = '🔄 立即刷新'; }
        }
      });
      modalBody.querySelector('#cloudPlay')?.addEventListener('click', event => {
        playScene(scene.id, event.currentTarget);
      });
      modalBody.querySelector('#cloudWatch')?.addEventListener('click', async event => {
        const btn = event.currentTarget;
        btn.disabled = true;
        const mode = btn.dataset.watchMode || 'missing';
        try {
          const res = await apiPost('/api/cloud/watch', { scene_id: scene.id, min_height: 1080, mode, action: 'add' });
          if (res?.ok) {
            showToast(mode === 'upgrade' ? '已加入洗版订阅（后台将自动巡检≥1080p）' : '已加入追新订阅（发现高清源后自动入库）');
            btn.textContent = '✓ 已订阅自动巡检';
          }
        } catch (error) {
          btn.disabled = false;
          showToast(`订阅失败：${error.message}`);
        }
      });
      // 若存在未完成任务，自动启动追踪
      const searchPanel = modalBody.querySelector('#cloudSearchPanel');
      if (searchPanel && scene.cloud_task && !scene.cloud && scene.cloud_task.status !== 'ready' && scene.cloud_task.status !== 'failed') {
        pollCloudTask(scene, searchPanel);
      }
    } catch (error) {
      if (request !== sceneRequest) return;
      showToast(`详情加载失败：${error.message}`);
    }
  }

  function closeModal() {
    sceneRequest++;
    modalEl.hidden = true;
    modalBody.innerHTML = '';
    document.body.style.overflow = '';
    const params = new URLSearchParams(location.search);
    if (params.has('scene')) syncUrl(false);
  }

  async function openActor(name) {
    state.view = 'actor';
    state.actor = name;
    state.studio = '';
    state.q = '';
    state.page = 1;
    qEl.value = '';
    clearEl.hidden = true;
    clearActorSearchFilter();
    const actorVisible = [...actorListEl.querySelectorAll('[data-actor-filter]')].some(
      element => (element.dataset.actorFilter || '').toLowerCase() === name.toLowerCase());
    if (!actorVisible) renderFacets();
    syncUrl(true);
    updateInputs();
    await load();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function openStudio(id) {
    state.view = 'studio';
    state.studio = id;
    state.actor = '';
    state.q = '';
    state.page = 1;
    qEl.value = '';
    clearEl.hidden = true;
    clearActorSearchFilter();
    syncUrl(true);
    updateInputs();
    await load();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function updateInputs() {
    if (qEl.value !== state.q) qEl.value = state.q;
    evidenceEl.value = state.evidence;
    if (cloudStateEl) cloudStateEl.value = state.cloudState;
    hasDescEl.checked = state.hasDesc;
    minPreviewsEl.checked = state.minPreviews;
    sortEl.value = state.sort;
    clearEl.hidden = !state.q;
    document.querySelectorAll('.scope-switch button').forEach(button => {
      const active = button.dataset.scope === state.scope;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    document.querySelectorAll('.nav-link').forEach(item => {
      const active = item.dataset.view === state.view;
      item.classList.toggle('active', active);
      if (item.dataset.view) item.setAttribute('aria-current', active ? 'page' : 'false');
    });
    syncChips();
    renderActiveFilters();
  }

  function resetToSearch() {
    state.view = 'search';
    state.actor = '';
    state.studio = '';
    state.page = 1;
    clearActorSearchFilter();
    syncUrl(true);
    updateInputs();
    load();
  }

  let searchTimer = null;
  qEl.addEventListener('input', () => {
    state.q = qEl.value;
    state.page = 1;
    if (state.view !== 'search') {
      state.view = 'search';
      state.actor = '';
      state.studio = '';
      clearActorSearchFilter();
    }
    clearEl.hidden = !state.q;
    syncUrl();
    updateInputs();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (state.q.trim()) saveSearchQuery(state.q);
      load();
    }, 170);
  });
  qEl.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      clearTimeout(searchTimer);
      if (state.q.trim()) saveSearchQuery(state.q);
      hideSearchHistory();
      load();
    }
  });
  qEl.addEventListener('focus', showSearchHistory);
  qEl.addEventListener('click', () => {
    if (searchHistoryEl && searchHistoryEl.hidden) showSearchHistory();
  });
  historyClearAllEl?.addEventListener('click', clearAllSearchHistory);
  clearEl.addEventListener('click', () => {
    clearSearch();
    qEl.focus();
    showSearchHistory();
  });
  // Full-screen zoomable gallery lightbox
  const lbEl = $('#galleryLightbox');
  const lbImg = $('#v7LbImg');
  const lbStrip = $('#v7LbStrip');
  const lbPanel = $('#v7LbPanel');
  let lbItems = [];
  let lbIdx = 0;
  let lbZoom = 1;
  let lbTitleText = '';
  let lbDrag = null;

  function applyLbZoom() {
    if (lbImg) lbImg.style.width = `${Math.round(lbZoom * 100)}%`;
    const zEl = $('#v7LbZoomLabel');
    if (zEl) zEl.textContent = `${Math.round(lbZoom * 100)}%`;
  }
  function renderGalleryLightbox() {
    if (!lbEl || !lbItems.length) return;
    const item = lbItems[lbIdx] || lbItems[0];
    if (lbImg) lbImg.src = item.src;
    const cap = $('#v7LbCaption');
    if (cap) cap.textContent = `${lbTitleText} · ${lbIdx + 1}/${lbItems.length}${item.width ? ` (${item.width}×${item.height || '?'})` : ''}`;
    if (lbStrip) {
      lbStrip.innerHTML = lbItems.map((it, idx) => `<img src="${esc(it.src)}" class="${idx === lbIdx ? 'active' : ''}" data-lb-idx="${idx}" loading="lazy" alt="">`).join('');
      lbStrip.querySelectorAll('[data-lb-idx]').forEach(img => {
        img.addEventListener('click', () => { lbIdx = Number(img.dataset.lbIdx); renderGalleryLightbox(); });
      });
      lbStrip.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    }
    applyLbZoom();
  }
  function openGalleryLightbox(items, startIdx = 0, title = '高清剧照') {
    if (!lbEl || !items.length) return;
    lbItems = items;
    lbIdx = Math.max(0, Math.min(startIdx, items.length - 1));
    lbZoom = 1;
    lbTitleText = title;
    lbEl.hidden = false;
    renderGalleryLightbox();
  }
  function closeGalleryLightbox() {
    if (!lbEl) return;
    lbEl.hidden = true;
    lbItems = [];
    lbZoom = 1;
  }
  $('#v7LbClose')?.addEventListener('click', closeGalleryLightbox);
  $('#v7LbPrev')?.addEventListener('click', () => { if (lbItems.length) { lbIdx = (lbIdx - 1 + lbItems.length) % lbItems.length; renderGalleryLightbox(); } });
  $('#v7LbNext')?.addEventListener('click', () => { if (lbItems.length) { lbIdx = (lbIdx + 1) % lbItems.length; renderGalleryLightbox(); } });
  $('#v7LbZoomIn')?.addEventListener('click', () => { lbZoom = Math.min(4, lbZoom * 1.25); applyLbZoom(); });
  $('#v7LbZoomOut')?.addEventListener('click', () => { lbZoom = Math.max(1, lbZoom * 0.8); applyLbZoom(); });
  $('#v7LbFit')?.addEventListener('click', () => { lbZoom = 1; applyLbZoom(); });
  lbPanel?.addEventListener('wheel', e => { e.preventDefault(); lbZoom = Math.min(4, Math.max(1, lbZoom * (e.deltaY < 0 ? 1.2 : 0.83))); applyLbZoom(); }, { passive: false });
  lbPanel?.addEventListener('pointerdown', e => {
    lbDrag = { x: e.clientX, y: e.clientY, left: lbPanel.scrollLeft, top: lbPanel.scrollTop };
    try { lbPanel.setPointerCapture(e.pointerId); } catch {}
  });
  lbPanel?.addEventListener('pointermove', e => {
    if (!lbDrag) return;
    lbPanel.scrollLeft = lbDrag.left - (e.clientX - lbDrag.x);
    lbPanel.scrollTop = lbDrag.top - (e.clientY - lbDrag.y);
  });
  lbPanel?.addEventListener('pointerup', () => { lbDrag = null; });
  lbPanel?.addEventListener('pointercancel', () => { lbDrag = null; });

  // Syntax helper popover
  const syntaxBtnEl = $('#syntaxHelpBtn');
  const syntaxPopEl = $('#syntaxPopover');
  syntaxBtnEl?.addEventListener('click', e => {
    e.stopPropagation();
    if (!syntaxPopEl) return;
    hideSearchHistory();
    syntaxPopEl.hidden = !syntaxPopEl.hidden;
  });
  $('#syntaxClose')?.addEventListener('click', () => { if (syntaxPopEl) syntaxPopEl.hidden = true; });
  syntaxPopEl?.querySelectorAll('[data-syntax]').forEach(btn => {
    btn.addEventListener('click', () => {
      const token = btn.dataset.syntax || '';
      const cur = qEl.value.trim();
      qEl.value = cur ? `${cur} ${token}` : token;
      syntaxPopEl.hidden = true;
      qEl.focus();
      if (token.endsWith('""')) {
        const pos = qEl.value.length - 1;
        try { qEl.setSelectionRange(pos, pos); } catch {}
      }
    });
  });

  document.addEventListener('click', event => {
    if (searchWrapEl && !searchWrapEl.contains(event.target)) {
      hideSearchHistory();
      if (syntaxPopEl) syntaxPopEl.hidden = true;
    }
    if (syncPopoverEl && !syncPopoverEl.hidden && !event.target.closest('.sync-wrap')) {
      syncPopoverEl.hidden = true;
    }
  });
  actorSearchEl.addEventListener('input', () => {
    actorRenderLimit = ACTOR_RENDER_LIMIT;
    renderFacets();
  });
  evidenceEl.addEventListener('change', () => { state.evidence = evidenceEl.value; state.page = 1; syncUrl(); updateInputs(); load(); });
  cloudStateEl?.addEventListener('change', () => { state.cloudState = cloudStateEl.value; state.page = 1; syncUrl(); updateInputs(); load(); });
  hasDescEl.addEventListener('change', () => { state.hasDesc = hasDescEl.checked; state.page = 1; syncUrl(); updateInputs(); load(); });
  minPreviewsEl.addEventListener('change', () => { state.minPreviews = minPreviewsEl.checked; state.page = 1; syncUrl(); updateInputs(); load(); });
  sortEl.addEventListener('change', () => { state.sort = sortEl.value; state.page = 1; syncUrl(); updateInputs(); load(); });
  document.querySelectorAll('.scope-switch button').forEach(button => {
    button.addEventListener('click', () => setScope(button.dataset.scope));
  });
  document.querySelectorAll('.nav-link[data-view]').forEach(button => {
    button.addEventListener('click', () => {
      if (button.dataset.view === 'search') {
        resetToSearch();
        return;
      }
      state.view = button.dataset.view;
      state.page = 1;
      syncUrl(true);
      updateInputs();
      load();
    });
  });
  backToSearchEl.addEventListener('click', resetToSearch);
  $('#brand').addEventListener('click', event => { event.preventDefault(); resetToSearch(); });
  modalEl.addEventListener('click', event => { if (event.target.closest('[data-close]')) closeModal(); });
  document.addEventListener('keydown', event => {
    if (lbEl && !lbEl.hidden) {
      if (event.key === 'Escape') { closeGalleryLightbox(); return; }
      if (event.key === 'ArrowLeft') { event.preventDefault(); $('#v7LbPrev')?.click(); return; }
      if (event.key === 'ArrowRight') { event.preventDefault(); $('#v7LbNext')?.click(); return; }
      if (event.key === '+' || event.key === '=') { event.preventDefault(); $('#v7LbZoomIn')?.click(); return; }
      if (event.key === '-') { event.preventDefault(); $('#v7LbZoomOut')?.click(); return; }
      if (event.key === '0') { event.preventDefault(); $('#v7LbFit')?.click(); return; }
    }
    if (event.key === 'Escape') {
      if (syntaxPopEl && !syntaxPopEl.hidden) { syntaxPopEl.hidden = true; return; }
      if (syncPopoverEl && !syncPopoverEl.hidden) { syncPopoverEl.hidden = true; return; }
      if (searchHistoryEl && !searchHistoryEl.hidden) { hideSearchHistory(); return; }
      if (!modalEl.hidden) { closeModal(); return; }
      if (document.activeElement === qEl && qEl.value) clearSearch();
      return;
    }
    if (!modalEl.hidden && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const thumbs = [...modalBody.querySelectorAll('[data-preview-src]')];
      if (thumbs.length > 1) {
        event.preventDefault();
        const curIdx = Math.max(0, thumbs.findIndex(btn => btn.classList.contains('active')));
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        const nextBtn = thumbs[(curIdx + delta + thumbs.length) % thumbs.length];
        nextBtn?.click();
        nextBtn?.scrollIntoView({ block: 'nearest', inline: 'center' });
      }
      return;
    }
    if (event.key === '/' && modalEl.hidden && document.activeElement !== qEl && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      event.preventDefault();
      qEl.focus();
    }
  });
  window.addEventListener('popstate', () => {
    readUrl();
    updateInputs();
    loadFacets();
    load();
    if (pendingSceneId) {
      const sid = pendingSceneId;
      pendingSceneId = '';
      openScene(sid);
    }
  });

  if (window.PikPakUI) {
    window.PikPakUI.initTheme(['#theme'], ['catalog-explorer-theme']);
    window.PikPakUI.mountServiceLinks({ currentPort: 8791 });
  } else {
    const themeBtn = $('#theme');
    const storedTheme = localStorage.getItem('catalog-explorer-theme');
    document.documentElement.dataset.theme = storedTheme || 'dark';
    themeBtn.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('catalog-explorer-theme', next);
    });
  }

  const syncPillEl = $('#syncStatusPill');
  const syncPopoverEl = $('#syncPopover');
  const syncBtnEl = $('#syncBtn');
  let lastSyncFinishedAt = null;
  let lastSyncData = null;
  let syncPollTimer = null;

  function renderSyncPopover(sync) {
    if (!syncPopoverEl) return;
    const s = sync || lastSyncData || { status: 'idle', stage: 'idle' };
    const r = s.last_result || null;
    const studios = r?.by_studio ? Object.entries(r.by_studio).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k}: +${n}`).join(' · ') : '';
    syncPopoverEl.innerHTML = `<div class="sync-popover-head">
        <span>片库同步状态明细</span>
        <button type="button" class="history-clear-btn" id="closeSyncPopover">×</button>
      </div>
      <div class="sync-popover-row"><span>当前状态</span><b>${esc(s.status || 'idle')} (${esc(s.stage || '-')})</b></div>
      <div class="sync-popover-row"><span>最近完成</span><b>${esc(s.finished_at ? String(s.finished_at).slice(0, 19).replace('T', ' ') : '暂无')}</b></div>
      ${r ? `<div class="sync-popover-row"><span>新增场次 / 封面</span><b>+${r.new_scenes || 0} 部 · +${r.downloaded_previews || 0} 图</b></div>
             <div class="sync-popover-row"><span>日期补全 / 等价组</span><b>${r.updated_dates || 0} · ${r.reload?.equivalents ?? '-'}</b></div>` : ''}
      ${studios ? `<div class="detail-note" style="margin-top:6px;">各厂牌新增：${esc(studios)}</div>` : ''}
      ${s.error ? `<div class="detail-note" style="color:var(--bad);margin-top:6px;">错误：${esc(s.error)}</div>` : ''}`;
    syncPopoverEl.querySelector('#closeSyncPopover')?.addEventListener('click', () => { syncPopoverEl.hidden = true; });
  }

  syncPillEl?.addEventListener('click', event => {
    event.stopPropagation();
    if (!syncPopoverEl) return;
    const willShow = syncPopoverEl.hidden;
    if (willShow) renderSyncPopover(lastSyncData);
    syncPopoverEl.hidden = !willShow;
  });

  function renderSyncStatus(sync) {
    if (!syncPillEl || !sync) return;
    lastSyncData = sync;
    if (syncPopoverEl && !syncPopoverEl.hidden) renderSyncPopover(sync);
    syncPillEl.classList.remove('running', 'done', 'error');
    if (sync.status === 'running') {
      syncPillEl.classList.add('running');
      const stageMap = {
        fetching_latest: '拉取全厂牌新片…',
        refreshing_explorer_index: '重建检索索引…',
        hot_reloading_db: '热更新数据库…',
        updating_visual_index: '追加视觉向量…',
      };
      syncPillEl.textContent = stageMap[sync.stage] || '后台同步中…';
      if (syncBtnEl) syncBtnEl.disabled = true;
    } else if (sync.status === 'done') {
      syncPillEl.classList.add('done');
      const count = Number(sync.last_result?.new_scenes || 0);
      syncPillEl.textContent = count > 0 ? `已同步 · 本次新增 ${count} 部` : '已同步 · 暂无新片';
      if (syncBtnEl) syncBtnEl.disabled = false;
      if (sync.finished_at && sync.finished_at !== lastSyncFinishedAt) {
        const firstCheck = lastSyncFinishedAt === null;
        lastSyncFinishedAt = sync.finished_at;
        if (!firstCheck && count > 0) {
          showToast(`片库已热更新：新增 ${count} 部新片`);
          loadFacets();
          load();
        }
      }
    } else if (sync.status === 'error') {
      syncPillEl.classList.add('error');
      syncPillEl.textContent = '同步失败';
      if (syncBtnEl) syncBtnEl.disabled = false;
    } else {
      syncPillEl.textContent = '同步就绪';
      if (syncBtnEl) syncBtnEl.disabled = false;
    }
  }

  async function pollSyncStatus() {
    try {
      const [sync, health] = await Promise.all([
        api('/api/catalog/sync-status'),
        api('/api/health').catch(() => null),
      ]);
      renderSyncStatus(sync);
      const footEl = $('#sidebarScopeNote');
      if (footEl && health?.counts?.mike_scenes) {
        footEl.textContent = `默认范围：Mike 生态圈 ${Number(health.counts.mike_scenes).toLocaleString()} 场（全部目录 ${Number(health.counts.total_scenes || 0).toLocaleString()} 场）`;
      }
      clearTimeout(syncPollTimer);
      syncPollTimer = setTimeout(pollSyncStatus, sync.status === 'running' ? 2500 : 20000);
    } catch {
      clearTimeout(syncPollTimer);
      syncPollTimer = setTimeout(pollSyncStatus, 30000);
    }
  }

  syncBtnEl?.addEventListener('click', async () => {
    syncBtnEl.disabled = true;
    try {
      const res = await apiPost('/api/catalog/sync-latest', { pages: 1, async: true });
      if (res?.sync) renderSyncStatus(res.sync);
      showToast('已启动全厂牌增量拉新与热更新');
      clearTimeout(syncPollTimer);
      syncPollTimer = setTimeout(pollSyncStatus, 1500);
    } catch (error) {
      syncBtnEl.disabled = false;
      showToast(`启动同步失败：${error.message}`);
    }
  });

  readUrl();
  updateInputs();
  loadFacets();
  load();
  if (pendingSceneId) {
    const sid = pendingSceneId;
    pendingSceneId = '';
    openScene(sid);
  }
  pollSyncStatus();
})();
