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
    try {
      const method = push ? 'pushState' : 'replaceState';
      history[method]({ state: { ...state } }, '', url);
    } catch { /* ignore in sandboxed/srcdoc */ }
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

  let clearSavedViewActive = () => {};
  function clearFilter(key) {
    clearSavedViewActive();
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
      ? `<a class="btn" data-svc-port="8792" data-same-tab="1" href="http://127.0.0.1:8792/?tab=browse&q=${encodeURIComponent(file.name)}" title="在 8792 网盘管家定位：${esc(file.path || file.name)}">${ico('folder', 13)}网盘定位</a>`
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
        ${canQuickAdd ? `<button type="button" class="btn primary mini-btn" id="cloudQuickAddOptimal">${ico('zap', 13)}自动选优加入云盘</button>` : ''}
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
      } else if ((res?.auth_required || /UNAUTHENTICATED|TOKEN_EXPIRED/i.test(String(res?.error || ''))) && window.PikPakUI?.promptPikPakAuth) {
        window.PikPakUI.promptPikPakAuth({ actionLabel: 'PotPlayer 播放', onAuthed: () => playScene(sceneId, triggerBtn) });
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
    if (!modalEl.hidden && activeModalSceneId === scene.id) {
      setTimeout(() => {
        if (!modalEl.hidden && activeModalSceneId === scene.id) openScene(scene.id);
      }, 300);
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
          ${!isReady && task.status !== 'failed' ? `<button type="button" class="btn mini-btn" id="cloudTaskRefresh">${ico('refresh', 13)}立即刷新</button>` : ''}
          ${isReady ? `<button type="button" class="btn primary" id="cloudTaskPlay">${ico('play', 13)}立即播放 (PotPlayer)</button>` : ''}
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
        if (btn.isConnected) { btn.disabled = false; btn.innerHTML = `${ico('refresh', 13)}立即刷新`; }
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
    const needsWatch = !item.cloud || item.cloud.tier !== 'complete' || (Number(item.cloud?.file?.height) > 0 && Number(item.cloud.file.height) <= 720);
    const watchMode = !item.cloud ? 'missing' : 'upgrade';
    const isSel = selectedSceneIds.has(item.id);
    const safePreviewsJson = JSON.stringify(previews).replace(/</g, '\\u003c');
    return `<article class="card${isSel ? ' is-selected' : ''}" data-id="${esc(item.id)}">
      <div class="card-media" data-cover="${esc(cover)}">
        ${cover ? `<img loading="lazy" decoding="async" src="${esc(cover)}" alt="${esc(item.title)}">` : '<div class="noimg">暂无预览图</div>'}
        <label class="card-sel-chk" data-stop title="勾选此片"><input type="checkbox" data-card-select="${esc(item.id)}" data-watch-mode="${watchMode}" ${isSel ? 'checked' : ''}></label>
        ${playable ? `<button type="button" class="card-play-btn" data-card-play="${esc(item.id)}" title="${esc(playTitle)}" aria-label="${esc(playTitle)}" data-stop>${ico('play', 18)}</button>` : ''}
        <div class="badges">${cloudBadge(item)}${item.equivalents_count > 1 ? `<span class="badge">多站×${item.equivalents_count}</span>` : ''}</div>
        ${previewBadge(item)}
      </div>
      <div class="card-body">
        <div class="card-head-row">
          <h2 class="card-title">${highlight(item.title || '未命名场次')}</h2>
          <div class="card-quick-acts" data-stop>
            ${needsWatch ? `<button type="button" class="card-watch-btn" data-card-watch="${esc(item.id)}" data-watch-mode="${watchMode}" title="${watchMode === 'missing' ? '一键加入追新订阅' : '一键加入洗版订阅'}">${ico('bell', 12)}</button>` : ''}
            <button type="button" class="card-copy-btn" data-card-copy="${esc(item.title || '')}" title="复制片名">${ico('copy', 12)}</button>
            ${item.url ? `<a class="card-ext-link" href="${esc(item.url)}" target="_blank" rel="noreferrer" title="打开官方页" data-stop>${ico('external', 13)}</a>` : ''}
          </div>
        </div>
        <div class="card-meta"><button type="button" class="meta-link" data-studio-link="${esc(item.studio)}">${esc(item.studio_name || item.studio)}</button><span>${esc(item.date_iso || item.date || '日期未标注')}</span>${item.runtime ? `<span>${esc(item.runtime)}</span>` : ''}</div>
        <div class="card-actors">${actorLinks(item) || '<span class="muted">演员未标注</span>'}</div>
        ${snippet}
      </div>
      <script type="application/json" class="card-previews">${safePreviewsJson}<\/script>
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
      let preloaded = false;
      let dotsEl = null;
      let barFill = null;
      const dotCount = Math.min(paths.length, 6);
      if (dotCount >= 2) {
        if (!media.querySelector('.card-scrub-dots')) {
          dotsEl = document.createElement('div');
          dotsEl.className = 'card-scrub-dots';
          dotsEl.innerHTML = Array.from({ length: dotCount }, (_, i) => `<i${i === 0 ? ' class="active"' : ''}></i>`).join('');
          media.appendChild(dotsEl);
        }
        if (!media.querySelector('.card-scrub-bar')) {
          const bar = document.createElement('div');
          bar.className = 'card-scrub-bar';
          bar.innerHTML = '<i></i>';
          media.appendChild(bar);
          barFill = bar.firstElementChild;
        }
      }
      const syncScrubUi = (idx, ratio = 0) => {
        if (dotsEl) {
          const activeIdx = idx % dotCount;
          [...dotsEl.children].forEach((el, i) => el.classList.toggle('active', i === activeIdx));
        }
        if (barFill) barFill.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
      };
      media.addEventListener('mouseenter', () => {
        if (paths.length < 2 || preloaded) return;
        preloaded = true;
        paths.slice(1, 8).forEach(src => { const im = new Image(); im.src = src; });
      });
      media.addEventListener('mousemove', ev => {
        if (paths.length < 2) return;
        const rect = media.getBoundingClientRect();
        if (!rect.width) return;
        const ratio = Math.max(0, Math.min(0.9999, (ev.clientX - rect.left) / rect.width));
        const nextIdx = Math.floor(ratio * paths.length);
        if (nextIdx !== index) {
          index = nextIdx;
          img.src = paths[index];
        }
        syncScrubUi(index, (ev.clientX - rect.left) / rect.width);
      });
      media.addEventListener('mouseleave', () => {
        img.style.display = '';
        media.querySelector('.noimg')?.remove();
        img.src = cover;
        index = 0;
        syncScrubUi(0, 0);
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
    resultsEl.querySelectorAll('[data-card-copy]').forEach(button => {
      button.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        const text = button.dataset.cardCopy || '';
        try {
          await navigator.clipboard.writeText(text);
          showToast('已复制片名：' + text.slice(0, 42), 'ok');
        } catch {
          showToast('复制失败，请手动复制', 'warn');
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
    resultsEl.querySelectorAll('[data-card-watch]').forEach(button => {
      button.addEventListener('click', async event => {
        event.preventDefault();
        event.stopPropagation();
        const sid = button.dataset.cardWatch;
        const mode = button.dataset.watchMode || 'missing';
        button.disabled = true;
        try {
          const res = await apiPost('/api/cloud/watch', { scene_id: sid, min_height: 1080, mode, action: 'add' });
          if (res?.ok) {
            button.classList.add('done');
            button.innerHTML = ico('check', 12);
            button.title = '已加入自动巡检订阅';
            showToast(mode === 'upgrade' ? '已加入洗版订阅 (≥1080p)' : '已加入追新订阅', 'ok');
          }
        } catch (err) {
          button.disabled = false;
          showToast(`订阅失败：${err.message}`, 'bad');
        }
      });
    });
    const cardCheckboxes = [...resultsEl.querySelectorAll('[data-card-select]')];
    let lastCardChkIdx = null;
    cardCheckboxes.forEach((chk, idx) => {
      chk.addEventListener('click', ev => {
        const targetChecked = chk.checked;
        if (ev.shiftKey && Number.isInteger(lastCardChkIdx) && lastCardChkIdx >= 0 && lastCardChkIdx < cardCheckboxes.length && lastCardChkIdx !== idx) {
          try { window.getSelection()?.removeAllRanges(); } catch {}
          const [from, to] = lastCardChkIdx < idx ? [lastCardChkIdx, idx] : [idx, lastCardChkIdx];
          for (let i = from; i <= to; i++) {
            const box = cardCheckboxes[i];
            box.checked = targetChecked;
            const bSid = box.dataset.cardSelect;
            if (targetChecked) selectedSceneIds.set(bSid, box.dataset.watchMode || 'missing');
            else selectedSceneIds.delete(bSid);
            box.closest('.card')?.classList.toggle('is-selected', targetChecked);
          }
        } else {
          const sid = chk.dataset.cardSelect;
          if (targetChecked) selectedSceneIds.set(sid, chk.dataset.watchMode || 'missing');
          else selectedSceneIds.delete(sid);
          chk.closest('.card')?.classList.toggle('is-selected', targetChecked);
        }
        lastCardChkIdx = idx;
        syncBatchBar();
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

  let renderedSceneIds = [];
  const renderedSceneMap = new Map();
  let activeModalSceneId = '';
  let batchSelectMode = false;
  const selectedSceneIds = new Map();
  function formatCanonicalTitle(scene) {
    const studio = scene?.studio_name || scene?.studio || '';
    const actors = (scene?.actors || []).map(a => (typeof a === 'string' ? a : a?.name)).filter(n => n && n.toLowerCase() !== 'mike adriano').join('&');
    return [studio, scene?.title, actors, scene?.date_iso || scene?.date].filter(Boolean).join('-');
  }
  function syncBatchBar() {
    const bar = $('#catalogBatchBar');
    const cnt = $('#catalogBatchCount');
    const toggle = $('#batchSelectToggle');
    if (toggle) toggle.classList.toggle('active', batchSelectMode);
    document.body.classList.toggle('batch-select-mode', batchSelectMode);
    if (cnt) cnt.textContent = `已选 ${selectedSceneIds.size} 部`;
    if (bar) bar.hidden = !batchSelectMode || selectedSceneIds.size === 0;
  }
  function stepModalScene(delta) {
    if (!activeModalSceneId || renderedSceneIds.length < 2) return;
    const idx = renderedSceneIds.indexOf(activeModalSceneId);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= renderedSceneIds.length) return;
    openScene(renderedSceneIds[nextIdx]);
  }
  let hoveredSceneId = null;
  let qlSceneId = null;
  let qlImages = [];
  let qlIdx = 0;

  function renderCompletenessRing(items) {
    const host = $('#v12CompletenessCard');
    if (!host) return;
    const list = Array.isArray(items) ? items : [];
    if (!list.length || state.view !== 'search') { host.hidden = true; return; }
    let complete = 0, upgrade = 0, clip = 0, missing = 0;
    for (const it of list) {
      const c = it.cloud;
      if (!c || c.tier === 'likely') missing++;
      else if (c.tier === 'clip') clip++;
      else if (c.tier === 'complete' && Number(c.file?.height) > 0 && Number(c.file?.height) <= 720) upgrade++;
      else complete++;
    }
    const total = list.length;
    const pct = Math.round((complete / total) * 100);
    const circ = 2 * Math.PI * 38;
    const segs = [
      { key: 'complete', label: '已有正片', n: complete, color: 'var(--ok)' },
      { key: 'upgrade_needed', label: '待洗版', n: upgrade, color: 'var(--warn)' },
      { key: 'clip_only', label: '仅片段', n: clip, color: 'var(--accent)' },
      { key: 'missing', label: '待补源', n: missing, color: 'var(--bad)' },
    ];
    let offset = 0;
    const circles = segs.filter(s => s.n > 0).map(s => {
      const len = Math.max(2, (s.n / total) * circ - 1.5);
      const html = `<circle class="v12-ring-seg" data-ring-cloud="${s.key}" cx="50" cy="50" r="38" stroke="${s.color}" stroke-dasharray="${len.toFixed(1)} ${circ.toFixed(1)}" stroke-dashoffset="${(-offset).toFixed(1)}"></circle>`;
      offset += (s.n / total) * circ;
      return html;
    }).join('');
    host.hidden = false;
    host.innerHTML = `<div class="filter-title"><span>本页典藏完备度</span><span class="filter-count">${pct}%</span></div>
      <div class="v12-ring-wrap">
        <svg class="v12-ring-svg" viewBox="0 0 100 100" aria-label="典藏完备度环形图">
          <circle cx="50" cy="50" r="38" fill="none" stroke="var(--l0-well)" stroke-width="9"></circle>${circles}
        </svg>
        <div class="v12-ring-legend">
          ${segs.map(s => `<button type="button" class="v12-ring-row" data-ring-cloud="${s.key}"><span><i class="v12-sig-dot" style="display:inline-block;margin-right:5px;background:${s.color}"></i>${s.label}</span><span class="tabular-nums">${s.n}</span></button>`).join('')}
        </div>
      </div>`;
    host.querySelectorAll('[data-ring-cloud]').forEach(el => {
      el.addEventListener('click', () => {
        const val = el.dataset.ringCloud || '';
        const sel = $('#cloudState');
        if (sel) {
          sel.value = sel.value === val ? '' : val;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
    });
  }

  function setQuickLookFrame(idx) {
    if (!qlImages.length) return;
    qlIdx = (idx + qlImages.length) % qlImages.length;
    let im = $('#v12QlImg');
    if (!im) {
      const hero = $('#v12QlHero') || document.querySelector('.v12-ql-hero');
      if (hero) {
        im = document.createElement('img');
        im.id = 'v12QlImg';
        im.alt = '';
        hero.prepend(im);
      }
    }
    if (im) im.src = qlImages[qlIdx];
    $('#v12QlStrip')?.querySelectorAll('.v12-ql-thumb').forEach((b, i) => b.classList.toggle('active', i === qlIdx));
  }

  function closeQuickLook() {
    const el = $('#v12QuickLook');
    if (el) el.hidden = true;
    const im = $('#v12QlImg');
    if (im) { im.removeAttribute('src'); im.remove(); }
    qlSceneId = null;
  }

  function openQuickLook(sceneId) {
    const item = renderedSceneMap.get(sceneId);
    const el = $('#v12QuickLook');
    if (!item || !el) return;
    qlSceneId = sceneId;
    const previews = [...new Set([
      ...(item.cover_path ? [mediaUrl(item.cover_path)] : []),
      ...(item.preview_paths || []).map(mediaUrl),
      ...(item.remote_previews || []),
      ...(item.poster_url ? [item.poster_url] : []),
    ])].filter(Boolean);
    qlImages = previews;
    qlIdx = 0;
    $('#v12QlTitle').textContent = item.title || '未命名场次';
    $('#v12QlMeta').textContent = [item.studio_name || item.studio, item.date_iso || item.date, item.runtime].filter(Boolean).join(' · ');
    const badge = $('#v12QlBadge');
    if (badge) {
      const c = item.cloud;
      badge.textContent = !c ? '云盘待补源' : (c.tier === 'complete' ? (c.file?.height ? `${c.file.height}p 已有正片` : '已有正片') : (c.tier === 'clip' ? '仅有片段' : '疑似匹配'));
    }
    const playable = Boolean(item.cloud && item.cloud.tier !== 'likely');
    const playBtn = $('#v12QlPlay');
    if (playBtn) playBtn.hidden = !playable;
    const needsWatch = !item.cloud || item.cloud.tier !== 'complete' || (Number(item.cloud?.file?.height) > 0 && Number(item.cloud.file.height) <= 720);
    const watchBtn = $('#v12QlWatch');
    if (watchBtn) {
      watchBtn.hidden = !needsWatch;
      watchBtn.dataset.watchMode = !item.cloud ? 'missing' : 'upgrade';
    }
    const strip = $('#v12QlStrip');
    if (strip) {
      strip.innerHTML = previews.slice(0, 12).map((src, i) => `<button type="button" class="v12-ql-thumb${i === 0 ? ' active' : ''}" data-ql-i="${i}"><img src="${esc(src)}" loading="lazy" alt=""></button>`).join('');
      strip.querySelectorAll('[data-ql-i]').forEach(b => b.addEventListener('click', () => setQuickLookFrame(Number(b.dataset.qlI))));
    }
    setQuickLookFrame(0);
    el.hidden = false;
  }

  function renderCards(items) {
    renderedSceneIds = (items || []).map(it => it.id).filter(Boolean);
    if (renderedSceneMap.size > 300) {
      for (const k of [...renderedSceneMap.keys()]) {
        if (!selectedSceneIds.has(k)) renderedSceneMap.delete(k);
      }
    }
    (items || []).forEach(it => { if (it?.id) renderedSceneMap.set(it.id, it); });
    if (!items.length) {
      resultsEl.innerHTML = `<div class="empty"><div class="empty-illus">${ico('film', 24)}</div><b>没有匹配的场次</b><br>试试清除筛选、切换“全部目录”，或只搜索简介中的关键词。<div class="empty-actions"><button type="button" class="btn" id="emptyClear">清除全部筛选</button><button type="button" class="btn" id="emptyAll">切换到全部目录</button></div></div>`;
      resultsEl.querySelector('#emptyClear')?.addEventListener('click', () => clearFilter('all'));
      resultsEl.querySelector('#emptyAll')?.addEventListener('click', () => setScope('all'));
      return;
    }
    resultsEl.innerHTML = items.map(cardHtml).join('');
    attachCardEvents();
    renderCompletenessRing(items);
    resultsEl.querySelectorAll('.card[data-id]').forEach(c => {
      c.addEventListener('mouseenter', () => { hoveredSceneId = c.dataset.id; });
      c.addEventListener('focusin', () => { hoveredSceneId = c.dataset.id; });
    });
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
    const spEl = $('#smartPresets');
    if (spEl) spEl.hidden = !isGridView;
    const bsEl = $('#batchSelectToggle');
    if (bsEl) bsEl.hidden = !isGridView;
    if (!isGridView && batchSelectMode) {
      batchSelectMode = false;
      syncBatchBar();
    }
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
        renderUncatalogedCloud(data.uncataloged_cloud || []);
        renderPager(data.total, data.page_size);
        resultCountEl.textContent = `共 ${data.total} 场` + (data.uncataloged_cloud?.length ? ` + ${data.uncataloged_cloud.length} 部网盘未编目` : '');
        setStatus('');
      } else if (state.view === 'studio' && state.studio) {
        data = await api('/api/studio', { id: state.studio, scope: state.scope, ...filterParams(), page: state.page });
        if (request !== loadRequest) return;
        const name = data.studio_name || studioMap.get(state.studio) || state.studio;
        pageTitleEl.textContent = name;
        pageSubtitleEl.textContent = `${data.total} 场`;
        renderUncatalogedCloud([]);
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
        renderUncatalogedCloud(data.uncataloged_cloud || []);
        renderPager(data.total, data.page_size);
        resultCountEl.textContent = `共 ${data.total} 场` + (data.uncataloged_cloud?.length ? ` + ${data.uncataloged_cloud.length} 部网盘未编目` : '');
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

  function renderUncatalogedCloud(list) {
    const existing = document.getElementById('uncatalogedCloudBox');
    if (existing) existing.remove();
    if (!Array.isArray(list) || !list.length) return;
    const box = document.createElement('div');
    box.id = 'uncatalogedCloudBox';
    box.className = 'filter-block';
    box.style.marginTop = '16px';
    const rowsHtml = list.map((f) => {
      const gb = f.size ? (Number(f.size) / (1024 ** 3)).toFixed(2) + ' GB' : '';
      const res = f.height ? `${f.height}p` : '';
      const dur = f.duration ? `${Math.round(Number(f.duration) / 60)}m` : '';
      const meta = [res, gb, dur, f.path].filter(Boolean).join(' · ');
      return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,0.08)">
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;word-break:break-all">${esc(f.name)}</div>
          <div class="muted" style="font-size:12px;word-break:break-all">${esc(meta)}</div>
        </div>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button class="btn primary" data-uncat-play="${esc(f.file_id)}">▶ 播放</button>
          <a class="btn" href="http://127.0.0.1:8792/?tab=browse&q=${encodeURIComponent(f.name)}" target="_blank">8792 定位</a>
        </div>
      </div>`;
    }).join('');
    box.innerHTML = `<div class="filter-title"><span>网盘已持有 · 未编目影片（含 ManyVids / 独立发行，共 ${list.length} 部）</span></div><div>${rowsHtml}</div>`;
    resultsEl.parentElement.insertBefore(box, resultsEl.nextSibling);
    box.querySelectorAll('[data-uncat-play]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fid = btn.dataset.uncatPlay;
        btn.disabled = true;
        try {
          const r = await api('/api/cloud/play', {}, { file_id: fid });
          showToast(r.ok ? '已唤起 PotPlayer 播放' : `播放失败：${r.error || '未知错误'}`);
        } catch (err) {
          showToast(`播放失败：${err.message}`);
        } finally {
          btn.disabled = false;
        }
      });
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
        resultsEl.innerHTML = summary + '<div class="empty"><b>当前筛选下暂无追新订阅</b><br>在画廊卡片或影片详情弹窗点击「追新订阅」或「洗版订阅」，即可在此统一管理。</div>';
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
            `<a class="wb-ref-chip" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?task=${encodeURIComponent(t.task_id)}">${ico('crosshair', 13)}${esc(t.task_id)}${t.compilation ? ' · 合集' : ''}</a>`
          ).join('')}</div></div>`
        : '';
      activeModalSceneId = scene.id || id;
      const curPos = renderedSceneIds.indexOf(activeModalSceneId);
      const hasPrevScene = curPos > 0;
      const hasNextScene = curPos >= 0 && curPos < renderedSceneIds.length - 1;
      const posLabel = renderedSceneIds.length > 1 && curPos >= 0 ? `第 ${curPos + 1}/${renderedSceneIds.length} 部` : '场次详情';
      const navBarHtml = `<div class="modal-scene-nav">
            ${renderedSceneIds.length > 1 && curPos >= 0 ? `<button type="button" class="modal-nav-btn" id="modalPrevScene" ${hasPrevScene ? '' : 'disabled'} title="上一部影片 (K)">← <kbd>K</kbd></button>
            <button type="button" class="modal-nav-btn" id="modalNextScene" ${hasNextScene ? '' : 'disabled'} title="下一部影片 (J)"><kbd>J</kbd> →</button>` : ''}
            <span class="tabular-nums">${posLabel}</span>
            <span class="spacer"></span>
            <span class="modal-kbd-hints">
              <span><kbd>←</kbd><kbd>→</kbd>剧照</span>
              <span><kbd>P</kbd>播放</span>
              <span><kbd>F</kbd>搜源</span>
              <span><kbd>W</kbd>追新</span>
              <span><kbd>C</kbd>复制片名</span>
            </span>
          </div>`;
      modalBody.innerHTML = navBarHtml + `<div class="scene-detail">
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
      $('#modalPrevScene')?.addEventListener('click', () => stepModalScene(-1));
      $('#modalNextScene')?.addEventListener('click', () => stepModalScene(1));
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
          if (button.isConnected) { button.disabled = false; button.innerHTML = `${ico('refresh', 13)}立即刷新`; }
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
    activeModalSceneId = '';
    if (activePollTimer) { clearTimeout(activePollTimer); activePollTimer = null; }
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
    const matchPreset = (() => {
      if (state.view !== 'search' || state.q || state.actor || state.studio || state.evidence || state.hasDesc) return '';
      if (!state.cloudState && !state.sort && !state.minPreviews) return 'all';
      if (state.cloudState === 'missing' && state.sort === 'date' && !state.minPreviews) return 'missing_new';
      if (state.cloudState === 'upgrade_needed' && state.sort === 'date' && !state.minPreviews) return 'upgrade';
      if (state.cloudState === 'complete' && state.sort === 'date' && !state.minPreviews) return 'complete_hd';
      if (!state.cloudState && state.sort === 'previews' && state.minPreviews) return 'rich_gallery';
      return '';
    })();
    document.querySelectorAll('#smartPresets .preset-pill').forEach(b => {
      b.classList.toggle('active', b.dataset.preset === matchPreset);
    });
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
  const lbStrip = $('#v7LbStrip');
  const lbPanel = $('#v7LbPanel');
  let lbItems = [];
  let lbIdx = 0;
  let lbZoom = 1;
  let lbTitleText = '';
  let lbDrag = null;

  function ensureLbImg() {
    let im = $('#v7LbImg');
    if (!im && lbPanel) {
      im = document.createElement('img');
      im.id = 'v7LbImg';
      im.alt = '';
      lbPanel.appendChild(im);
    }
    return im;
  }
  function applyLbZoom() {
    const im = $('#v7LbImg');
    if (im) im.style.width = `${Math.round(lbZoom * 100)}%`;
    const zEl = $('#v7LbZoomLabel');
    if (zEl) zEl.textContent = `${Math.round(lbZoom * 100)}%`;
  }
  function renderGalleryLightbox() {
    if (!lbEl || !lbItems.length) return;
    const item = lbItems[lbIdx] || lbItems[0];
    const im = ensureLbImg();
    if (im) im.src = item.src;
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
    const im = $('#v7LbImg');
    if (im) { im.removeAttribute('src'); im.remove(); }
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
    const cmdkEl = document.getElementById('v8CmdkHost');
    const v7ModalEl = document.getElementById('v7ModalHost');
    if ((cmdkEl && !cmdkEl.hidden) || (v7ModalEl && !v7ModalEl.hidden)) return;
    const qlEl = $('#v12QuickLook');
    if (qlEl && !qlEl.hidden) {
      if (event.key === 'Escape' || event.code === 'Space') { event.preventDefault(); closeQuickLook(); return; }
      if (event.key === 'ArrowLeft') { event.preventDefault(); setQuickLookFrame(qlIdx - 1); return; }
      if (event.key === 'ArrowRight') { event.preventDefault(); setQuickLookFrame(qlIdx + 1); return; }
      if (event.key === 'Enter' && qlSceneId) { event.preventDefault(); const sid = qlSceneId; closeQuickLook(); openScene(sid); return; }
      const qk = event.key.toLowerCase();
      if (qk === 'p') { event.preventDefault(); const b = $('#v12QlPlay'); if (b && !b.hidden) b.click(); return; }
      if (qk === 'w') { event.preventDefault(); const b = $('#v12QlWatch'); if (b && !b.hidden) b.click(); return; }
      return;
    }
    if (lbEl && !lbEl.hidden) {
      if (event.key === 'Escape') { closeGalleryLightbox(); return; }
      if (event.key === 'ArrowLeft') { event.preventDefault(); $('#v7LbPrev')?.click(); return; }
      if (event.key === 'ArrowRight') { event.preventDefault(); $('#v7LbNext')?.click(); return; }
      if (event.key === '+' || event.key === '=') { event.preventDefault(); $('#v7LbZoomIn')?.click(); return; }
      if (event.key === '-') { event.preventDefault(); $('#v7LbZoomOut')?.click(); return; }
      if (event.key === '0') { event.preventDefault(); $('#v7LbFit')?.click(); return; }
      return;
    }
    if (event.key === 'Escape') {
      if (syntaxPopEl && !syntaxPopEl.hidden) { syntaxPopEl.hidden = true; return; }
      if (syncPopoverEl && !syncPopoverEl.hidden) { syncPopoverEl.hidden = true; return; }
      if (searchHistoryEl && !searchHistoryEl.hidden) { hideSearchHistory(); return; }
      if (!modalEl.hidden) { closeModal(); return; }
      if (document.activeElement === qEl && qEl.value) clearSearch();
      return;
    }
    if (!modalEl.hidden && !event.ctrlKey && !event.metaKey && !event.altKey && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      const mk = event.key.toLowerCase();
      if (mk === 'j') { event.preventDefault(); stepModalScene(1); return; }
      if (mk === 'k') { event.preventDefault(); stepModalScene(-1); return; }
      if (mk === 'p') {
        event.preventDefault();
        const playBtn = modalBody.querySelector('#cloudPlay') || modalBody.querySelector('#cloudTaskPlay');
        if (playBtn) playBtn.click();
        else showToast('当前场次暂无可播云盘正片，按 F 可搜源补全', 'info');
        return;
      }
      if (mk === 'f') {
        event.preventDefault();
        const findBtn = modalBody.querySelector('#cloudFind');
        if (findBtn) findBtn.click();
        return;
      }
      if (mk === 'w') {
        event.preventDefault();
        const watchBtn = modalBody.querySelector('#cloudWatch');
        if (watchBtn && !watchBtn.disabled) watchBtn.click();
        else showToast('当前场次无需订阅或已加入追新队列', 'info');
        return;
      }
      if (mk === 'c') {
        event.preventDefault();
        modalBody.querySelector('#copyCanonicalTitle')?.click();
        return;
      }
    }
    if (event.code === 'Space' && modalEl.hidden && state.view === 'search' && !event.ctrlKey && !event.metaKey && !event.altKey && !['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(document.activeElement?.tagName)) {
      const targetId = hoveredSceneId || renderedSceneIds[0];
      if (targetId && renderedSceneMap.has(targetId)) {
        event.preventDefault();
        openQuickLook(targetId);
        return;
      }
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

  let dismissedSyncErrAt = '';
  function renderLiveSyncBar(sync) {
    const bar = $('#liveSyncBar');
    if (!bar) return;
    if (sync && sync.status === 'error' && sync.finished_at !== dismissedSyncErrAt) {
      bar.className = 'live-sync-bar is-error';
      bar.innerHTML = `<div class="live-sync-head">
          <span>片库同步失败（${esc(sync.stage || 'unknown')}）</span>
          <div style="display:inline-flex;gap:6px">
            <button type="button" class="btn mini-btn" id="liveSyncRetryBtn">${ico('refresh', 12)}重试同步</button>
            <button type="button" class="btn subtle mini-btn" id="liveSyncDismissBtn">关闭</button>
          </div>
        </div>
        <div class="live-sync-err-msg">${esc(sync.error || '同步进程异常退出，请检查网络或厂牌数据源')}</div>`;
      bar.hidden = false;
      bar.querySelector('#liveSyncRetryBtn')?.addEventListener('click', () => syncBtnEl?.click());
      bar.querySelector('#liveSyncDismissBtn')?.addEventListener('click', () => {
        dismissedSyncErrAt = sync.finished_at || String(Date.now());
        bar.hidden = true;
      });
      return;
    }
    if (!sync || sync.status !== 'running') {
      bar.className = 'live-sync-bar';
      bar.hidden = true;
      return;
    }
    bar.className = 'live-sync-bar';
    const order = ['fetching_latest', 'refreshing_explorer_index', 'hot_reloading_db', 'updating_visual_index'];
    const labels = {
      fetching_latest: '1. 拉取全厂牌新片',
      refreshing_explorer_index: '2. 重建检索索引',
      hot_reloading_db: '3. 热更新数据库',
      updating_visual_index: '4. 追加视觉向量',
    };
    const curIdx = Math.max(0, order.indexOf(sync.stage));
    const startedAt = sync.started_at ? Date.parse(sync.started_at) : NaN;
    const elapsedSec = Number.isFinite(startedAt) ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : null;
    bar.innerHTML = `<div class="live-sync-head">
        <span>正在后台同步片库：${esc(labels[sync.stage] || sync.stage || '处理中…')}</span>
        <span class="muted tabular-nums">${elapsedSec != null ? `已耗时 ${elapsedSec}s` : '每 2.5s 自动刷新'}</span>
      </div>
      <div class="live-sync-steps">${order.map((k, i) => `<div class="live-sync-step ${i < curIdx ? 'done' : i === curIdx ? 'active' : ''}">${esc(labels[k])}</div>`).join('')}</div>`;
    bar.hidden = false;
  }

  function renderSyncStatus(sync) {
    renderLiveSyncBar(sync);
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
    if (window.PikPakUI?.reportBgTask) {
      const stageOrder = ['fetching_latest', 'refreshing_explorer_index', 'hot_reloading_db', 'updating_visual_index'];
      const sIdx = Math.max(0, stageOrder.indexOf(sync.stage));
      const focusSync = () => {
        if (syncPillEl) syncPillEl.click();
        document.getElementById('liveSyncBar')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
      if (sync.status === 'running') {
        const elapsedSec = sync.started_at ? Math.max(0, Math.round((Date.now() - Date.parse(sync.started_at)) / 1000)) : 0;
        const realPct = Number.isFinite(sync.pct) && sync.pct > 0
          ? Math.max(1, Math.min(99, Math.round(sync.pct)))
          : Math.round(((sIdx + 0.5) / stageOrder.length) * 100);
        const detailText = sync.detail
          ? `${sync.detail}${elapsedSec > 0 ? ` · 已耗时 ${elapsedSec}s` : ''}`
          : (elapsedSec > 0 ? `4 阶段增量同步 · 已耗时 ${elapsedSec}s` : '4 阶段增量同步');
        window.PikPakUI.reportBgTask({
          id: 'cat-sync', port: 8791, app: '片库',
          label: syncPillEl.textContent,
          detail: detailText,
          pct: realPct,
          logs: Array.isArray(sync.logs) ? sync.logs : [],
          status: 'running', url: 'http://127.0.0.1:8791/',
          onFocus: focusSync,
        });
      } else if (sync.status === 'done' && sync.finished_at && (Date.now() - Date.parse(sync.finished_at)) < 15000) {
        window.PikPakUI.reportBgTask({
          id: 'cat-sync', port: 8791, app: '片库',
          label: syncPillEl.textContent, detail: sync.detail || '', pct: 100,
          logs: Array.isArray(sync.logs) ? sync.logs : [],
          status: 'done', url: 'http://127.0.0.1:8791/',
          onFocus: focusSync,
        });
      } else if (sync.status === 'error') {
        window.PikPakUI.reportBgTask({
          id: 'cat-sync', port: 8791, app: '片库',
          label: '片库同步失败', detail: sync.error || '',
          logs: Array.isArray(sync.logs) ? sync.logs : [],
          status: 'error', url: 'http://127.0.0.1:8791/',
          onFocus: focusSync,
        });
      } else {
        window.PikPakUI.reportBgTask({ id: 'cat-sync', port: 8791, status: 'idle', clear: true });
      }
    }
  }

  if (!document.documentElement.dataset.v112CatVis) {
    document.documentElement.dataset.v112CatVis = '1';
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) pollSyncStatus();
    });
  }
  async function pollSyncStatus() {
    if (document.hidden) {
      clearTimeout(syncPollTimer);
      syncPollTimer = null;
      return;
    }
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

  window.PikPakUI?.restoreAppRouteEarly?.(8791);
  readUrl();
  updateInputs();
  loadFacets();
  load();
  if (pendingSceneId) {
    const sid = pendingSceneId;
    pendingSceneId = '';
    openScene(sid);
  }
  // V9 UX Enhancements: Collapsible Sidebar, Grid Density, and Cloud-State Quick Pills
  (function initV9Controls() {
    const sidebarBtn = $('#sidebarToggle');
    const applySidebar = collapsed => {
      document.body.classList.toggle('sidebar-collapsed', Boolean(collapsed));
      if (sidebarBtn) sidebarBtn.setAttribute('aria-pressed', String(Boolean(collapsed)));
      try { localStorage.setItem('catalog-v9-sidebar-collapsed', collapsed ? '1' : '0'); } catch {}
    };
    try {
      if (localStorage.getItem('catalog-v9-sidebar-collapsed') === '1') applySidebar(true);
    } catch {}
    sidebarBtn?.addEventListener('click', () => applySidebar(!document.body.classList.contains('sidebar-collapsed')));

    const densityBtns = [...document.querySelectorAll('.density-switch button[data-density]')];
    const applyDensity = mode => {
      const isDense = mode === 'dense';
      resultsEl.classList.toggle('dense', isDense);
      densityBtns.forEach(b => b.classList.toggle('active', b.dataset.density === (isDense ? 'dense' : 'comfort')));
      try { localStorage.setItem('catalog-v9-density', isDense ? 'dense' : 'comfort'); } catch {}
    };
    try {
      const savedDensity = localStorage.getItem('catalog-v9-density');
      if (savedDensity === 'dense') applyDensity('dense');
    } catch {}
    densityBtns.forEach(b => b.addEventListener('click', () => applyDensity(b.dataset.density)));

    const cloudPills = [...document.querySelectorAll('#cloudStatePills button[data-cloud-val]')];
    const syncCloudPills = () => {
      const val = cloudStateEl?.value || '';
      cloudPills.forEach(b => {
        const active = (b.dataset.cloudVal || '') === val;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
    };
    cloudPills.forEach(b => {
      b.addEventListener('click', () => {
        if (!cloudStateEl) return;
        const next = b.dataset.cloudVal || '';
        if (cloudStateEl.value === next) return;
        cloudStateEl.value = next;
        cloudStateEl.dispatchEvent(new Event('change', { bubbles: true }));
        syncCloudPills();
      });
    });
    cloudStateEl?.addEventListener('change', syncCloudPills);
    const origUpdateInputs = typeof updateInputs === 'function' ? updateInputs : null;
    if (origUpdateInputs) {
      window.addEventListener('popstate', syncCloudPills);
      document.addEventListener('click', e => {
        if (e.target.closest('[data-clear-filter], #emptyClear, #brand, #backToSearch')) {
          setTimeout(syncCloudPills, 0);
        }
      });
    }
    syncCloudPills();

    // P1-3: 1-Click Smart View Presets

    let activeSavedViewId = '';
    const presetBtns = [...document.querySelectorAll('#smartPresets .preset-pill')];
    clearSavedViewActive = () => {
      activeSavedViewId = '';
      savedHost?.querySelectorAll('.saved-view-pill.active').forEach(el => el.classList.remove('active'));
    };
    const applyPreset = key => {
      clearSavedViewActive();
      savedHost?.querySelectorAll('.saved-view-pill.active').forEach(el => el.classList.remove('active'));
      presetBtns.forEach(b => b.classList.toggle('active', b.dataset.preset === key));
      state.view = 'search';
      state.page = 1;
      if (key === 'all') {
        state.cloudState = ''; state.sort = ''; state.minPreviews = false; state.studio = ''; state.actor = '';
      } else if (key === 'missing_new') {
        state.cloudState = 'missing'; state.sort = 'date'; state.minPreviews = false;
      } else if (key === 'upgrade') {
        state.cloudState = 'upgrade_needed'; state.sort = 'date'; state.minPreviews = false;
      } else if (key === 'complete_hd') {
        state.cloudState = 'complete'; state.sort = 'date'; state.minPreviews = false;
      } else if (key === 'rich_gallery') {
        state.cloudState = ''; state.sort = 'previews'; state.minPreviews = true;
      }
      if (cloudStateEl) cloudStateEl.value = state.cloudState;
      if (sortEl) sortEl.value = state.sort;
      if (minPreviewsEl) minPreviewsEl.checked = state.minPreviews;
      syncCloudPills();
      updateInputs();
      syncUrl();
      load();
    };
    presetBtns.forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));

    // V11.0 Custom Saved Views (persisted in localStorage)
    const SAVED_VIEWS_KEY = 'catalog-v11-saved-views';
    const savedHost = $('#savedViewsHost');
    const loadSavedViews = () => {
      try {
        const arr = JSON.parse(localStorage.getItem(SAVED_VIEWS_KEY) || '[]');
        return Array.isArray(arr) ? arr : [];
      } catch { return []; }
    };
    const persistSavedViews = list => {
      try { localStorage.setItem(SAVED_VIEWS_KEY, JSON.stringify(list.slice(0, 12))); } catch {}
    };
    const applySavedView = view => {
      if (!view) return;
      activeSavedViewId = view.id;
      presetBtns.forEach(b => b.classList.remove('active'));
      state.view = 'search';
      state.page = 1;
      state.scope = view.scope || 'mike';
      state.studio = view.studio || '';
      state.actor = view.actor || '';
      state.cloudState = view.cloudState || '';
      state.sort = view.sort || '';
      state.evidence = view.evidence || '';
      state.hasDesc = Boolean(view.hasDesc);
      state.minPreviews = Boolean(view.minPreviews);
      state.q = view.q || '';
      if (qEl) qEl.value = state.q;
      if (cloudStateEl) cloudStateEl.value = state.cloudState;
      if (sortEl) sortEl.value = state.sort;
      if (evidenceEl) evidenceEl.value = state.evidence;
      if (hasDescEl) hasDescEl.checked = state.hasDesc;
      if (minPreviewsEl) minPreviewsEl.checked = state.minPreviews;
      syncCloudPills();
      updateInputs();
      syncUrl();
      renderSavedViews();
      loadFacets();
      load();
      showToast(`已切换至视图「${view.name}」`, 'info');
    };
    const renderSavedViews = () => {
      if (!savedHost) return;
      const views = loadSavedViews();
      savedHost.innerHTML = views.map(v =>
        `<span class="saved-view-pill${activeSavedViewId === v.id ? ' active' : ''}" data-saved-view="${esc(v.id)}" role="button" tabindex="0" title="点击应用自定义视图">${ico('bookmark', 11)}<span>${esc(v.name)}</span><button type="button" class="saved-view-del" data-del-view="${esc(v.id)}" title="删除此视图">×</button></span>`
      ).join('');
      savedHost.querySelectorAll('[data-saved-view]').forEach(el => {
        const trigger = ev => {
          if (ev.target.closest('[data-del-view]')) return;
          const v = loadSavedViews().find(x => x.id === el.dataset.savedView);
          if (v) applySavedView(v);
        };
        el.addEventListener('click', trigger);
        el.addEventListener('keydown', ev => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); trigger(ev); }
        });
      });
      savedHost.querySelectorAll('[data-del-view]').forEach(btn => {
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          const id = btn.dataset.delView;
          const next = loadSavedViews().filter(x => x.id !== id);
          if (activeSavedViewId === id) activeSavedViewId = '';
          persistSavedViews(next);
          renderSavedViews();
          showToast('已删除自定义视图', 'info');
        });
      });
    };
    $('#saveCurrentViewBtn')?.addEventListener('click', () => {
      const autoNameParts = [state.studio, state.actor, state.cloudState === 'missing' ? '待补源' : state.cloudState === 'upgrade_needed' ? '需洗版' : '', state.q].filter(Boolean);
      const defaultName = autoNameParts.join(' · ') || '我的常用视图';
      const saveWith = rawName => {
        const name = String(rawName || '').trim();
        if (!name) return;
        const list = loadSavedViews();
        const rec = {
          id: 'sv_' + Date.now().toString(36),
          name: name.slice(0, 28),
          scope: state.scope,
          studio: state.studio,
          actor: state.actor,
          cloudState: state.cloudState,
          sort: state.sort,
          evidence: state.evidence,
          hasDesc: state.hasDesc,
          minPreviews: state.minPreviews,
          q: state.q,
        };
        list.unshift(rec);
        activeSavedViewId = rec.id;
        persistSavedViews(list);
        renderSavedViews();
        showToast(`已保存自定义视图「${rec.name}」`, 'ok');
      };
      if (window.PikPakUI?.openModal) {
        window.PikPakUI.openModal({
          title: '保存当前组合筛选为自定义视图',
          width: 440,
          html: `<div style="display:flex;flex-direction:column;gap:10px">
            <div class="muted" style="font-size:12.5px">将记住当前的范围、厂牌、演员、云盘状态、排序与搜索词，持久化保存在本地。</div>
            <input id="v11SavedViewName" type="text" value="${esc(defaultName)}" placeholder="输入视图名称…" style="width:100%;height:36px;padding:0 11px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font-size:13px">
          </div>`,
          footerHtml: '<button type="button" class="v7-btn" data-v7-close>取消</button><button type="button" class="v7-btn primary" id="v11SaveViewConfirm">保存视图</button>',
          onMount: ({ el, close }) => {
            const inp = el.querySelector('#v11SavedViewName');
            setTimeout(() => { inp?.focus(); inp?.select(); }, 30);
            const commit = () => { saveWith(inp?.value); close(); };
            el.querySelector('#v11SaveViewConfirm')?.addEventListener('click', commit);
            inp?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } });
          },
        });
      } else {
        const res = window.prompt('输入自定义视图名称：', defaultName);
        if (res) saveWith(res);
      }
    });
    renderSavedViews();
  })();

  $('#batchSelectToggle')?.addEventListener('click', () => {
    batchSelectMode = !batchSelectMode;
    if (!batchSelectMode) {
      selectedSceneIds.clear();
      resultsEl.querySelectorAll('.card.is-selected').forEach(c => c.classList.remove('is-selected'));
      resultsEl.querySelectorAll('[data-card-select]').forEach(c => { c.checked = false; });
    }
    syncBatchBar();
  });
  $('#catalogBatchSelectAll')?.addEventListener('click', () => {
    const boxes = [...resultsEl.querySelectorAll('[data-card-select]')];
    const allChecked = boxes.length > 0 && boxes.every(b => b.checked);
    boxes.forEach(b => {
      b.checked = !allChecked;
      const sid = b.dataset.cardSelect;
      if (b.checked) selectedSceneIds.set(sid, b.dataset.watchMode || 'missing');
      else selectedSceneIds.delete(sid);
      b.closest('.card')?.classList.toggle('is-selected', b.checked);
    });
    syncBatchBar();
  });
  $('#catalogBatchClear')?.addEventListener('click', () => {
    selectedSceneIds.clear();
    resultsEl.querySelectorAll('.card.is-selected').forEach(c => c.classList.remove('is-selected'));
    resultsEl.querySelectorAll('[data-card-select]').forEach(c => { c.checked = false; });
    syncBatchBar();
  });
  $('#catalogBatchCopy')?.addEventListener('click', async () => {
    const ids = [...selectedSceneIds.keys()];
    if (!ids.length) return;
    const lines = ids.map(id => {
      const sc = renderedSceneMap.get(id);
      return sc ? formatCanonicalTitle(sc) : id;
    }).filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      showToast(`已复制 ${lines.length} 部影片的规范片名清单`, 'ok');
    } catch {
      showToast('复制失败，请检查浏览器剪贴板权限', 'warn');
    }
  });
  $('#catalogBatchWatch')?.addEventListener('click', async event => {
    const entries = [...selectedSceneIds.entries()];
    if (!entries.length) return;
    const btn = event.currentTarget;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < entries.length; i++) {
      const [sid, mode] = entries[i];
      btn.textContent = `订阅中 (${i + 1}/${entries.length})…`;
      try {
        const res = await apiPost('/api/cloud/watch', { scene_id: sid, min_height: 1080, mode, action: 'add' });
        if (res?.ok) okCount++;
        else failCount++;
      } catch { failCount++; }
    }
    btn.disabled = false;
    btn.innerHTML = prevHtml;
    selectedSceneIds.clear();
    batchSelectMode = false;
    resultsEl.querySelectorAll('.card.is-selected').forEach(c => c.classList.remove('is-selected'));
    resultsEl.querySelectorAll('[data-card-select]').forEach(c => { c.checked = false; });
    syncBatchBar();
    showToast(failCount ? `批量订阅完成：成功 ${okCount}，失败 ${failCount}` : `已批量加入 ${okCount} 部追新订阅`, failCount ? 'warn' : 'ok');
  });

  $('#v12QlClose')?.addEventListener('click', closeQuickLook);
  $('#v12QuickLook')?.addEventListener('click', e => { if (e.target.id === 'v12QuickLook') closeQuickLook(); });
  $('#v12QlDetail')?.addEventListener('click', () => { const sid = qlSceneId; closeQuickLook(); if (sid) openScene(sid); });
  $('#v12QlPlay')?.addEventListener('click', () => {
    const sid = qlSceneId; closeQuickLook();
    if (sid) resultsEl.querySelector(`[data-card-play="${CSS.escape(sid)}"]`)?.click();
  });
  $('#v12QlWatch')?.addEventListener('click', () => {
    const sid = qlSceneId; closeQuickLook();
    if (sid) resultsEl.querySelector(`[data-card-watch="${CSS.escape(sid)}"]`)?.click();
  });

  window.openCatalogAction = action => {
    if (action === 'sync_latest') syncBtnEl?.click();
  };
  window.openCatalogScene = openScene;
  window.openCatalogView = view => {
    if (!['search', 'watch', 'quality'].includes(view)) return;
    if (view === 'search') { resetToSearch(); return; }
    state.view = view;
    state.page = 1;
    syncUrl(true);
    updateInputs();
    load();
  };
  pollSyncStatus();
  const initCatAct = new URLSearchParams(location.search).get('action');
  if (initCatAct && typeof window.openCatalogAction === 'function') {
    setTimeout(() => window.openCatalogAction(initCatAct), 120);
  }
})();
