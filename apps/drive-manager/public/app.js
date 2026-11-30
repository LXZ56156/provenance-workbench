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

  async function withBtnBusy(btn, busyText, fn) {
    if (!btn) return fn();
    const prevText = btn.textContent;
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    try {
      return await fn();
    } finally {
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    }
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP_' + res.status));
    return data;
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
  };

  if (window.PikPakUI) {
    window.PikPakUI.initTheme(['#themeBtn'], ['drive-manager-theme']);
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

  function syncUrl() {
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
      history.replaceState(null, '', u);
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
    el.querySelectorAll('[data-crumb]').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.crumb || '';
        state.page = 1;
        syncUrl();
        loadBrowse();
        loadOverview();
      };
    });
  }

  async function loadOverview() {
    const ov = await api('/api/overview');
    const c = ov.counts || {};
    $('#overviewPill').textContent = `${Number(c.active_files || 0).toLocaleString()} 文件 · ${fmtBytes(c.active_bytes)} · 隔离 ${Number(c.trashed_count || 0)}`;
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
    const chips = [''].concat((ov.roots || []).slice(0, 12).map(r => r.root_dir).filter(r => r && !r.startsWith('(')));
    $('#rootChips').innerHTML = chips.map(p =>
      `<button class="chip ${state.prefix === p ? 'active' : ''}" data-prefix="${esc(p)}">${esc(p || '全部目录')}</button>`
    ).join('');
    $('#rootChips').querySelectorAll('.chip').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.prefix || '';
        state.page = 1;
        syncUrl();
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
      return `<a class="badge ${isLikely ? 'warn' : 'ok'} v7-link-pill" data-svc-port="8791" href="http://127.0.0.1:8791/?scene=${encodeURIComponent(item.scene_id)}" target="_blank" rel="noopener" title="${esc(tipLines)}">${ico('film', 11)}${isLikely ? '疑似 · ' : ''}${esc(shortTitle)}</a>`;
    }
    if (item.kind !== 'folder' && item.catalog_search_q) {
      return `<a class="badge muted v7-link-pill" data-svc-port="8791" href="http://127.0.0.1:8791/?scope=all&q=${encodeURIComponent(item.catalog_search_q)}" target="_blank" rel="noopener" title="前往 8791 片库检索搜索：${esc(item.catalog_search_q)}">${ico('search', 11)}搜片库</a>`;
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
      badges.push(`<span class="badge muted" title="${fakeVideoName ? '该条目在云盘里实际为文件夹（仅名称带有视频后缀），可点击进入内部' : '云盘目录'}">${fakeVideoName ? '📁 云盘目录(后缀.mp4)' : '文件夹'}</span>`);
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

  async function loadBrowse() {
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
    $('#browseBody').innerHTML = (res.items || []).map(item => `
      <tr>
        <td><input type="checkbox" class="browse-chk" data-id="${esc(item.file_id)}" ${state.selectedBrowse.has(item.file_id) ? 'checked' : ''}></td>
        <td>
          <div>${item.kind === 'folder'
            ? `<button type="button" class="folder-link" data-folder-path="${esc(item.path)}" title="进入目录：${esc(item.path)}">${ico('folder', 14)}${esc(item.name)}</button>`
            : `<b>${esc(item.name)}</b>`}</div>
          <div class="muted">${esc(item.path)}</div>
        </td>
        <td class="tabular-nums">${item.kind === 'folder' ? '-' : fmtBytes(item.size)}</td>
        <td class="tabular-nums">${item.height ? esc(item.height + 'p') : '-'}</td>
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
      updateBrowseStatsBar(res);
    });
    $('#browseBody').querySelectorAll('.folder-link, .open-folder-btn').forEach(btn => {
      btn.onclick = () => {
        state.prefix = btn.dataset.folderPath || '';
        state.page = 1;
        syncUrl();
        loadBrowse();
        loadOverview();
      };
    });
    $('#browseBody').querySelectorAll('.play-btn').forEach(btn => {
      btn.onclick = () => playFile(btn.dataset.id);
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
    } catch (e) { toast('播放失败：' + e.message, 'bad'); }
  }

  function extractL3TaskId(g, ev) {
    if (ev?.task_id) return String(ev.task_id);
    const m = /^(TW-\d+):/.exec(String(g.key_hash || ''));
    return m ? m[1] : '';
  }

  function updateIsolateBtnText() {
    const btn = $('#isolateSelectedBtn');
    if (!btn) return;
    const cnt = state.selectedDedup.size;
    btn.disabled = cnt === 0;
    btn.textContent = cnt ? `隔离所选 (${cnt})` : '隔离所选组';
  }

  async function loadDedup() {
    $('#dedupList').innerHTML = Array.from({ length: 3 }, () =>
      `<div class="v7-skeleton" style="height:110px;width:100%"></div>`
    ).join('');
    const level = $('#dedupLevel').value;
    const status = $('#dedupStatus').value;
    const safety = $('#dedupSafety')?.value || '';
    const subtype = $('#dedupSubtype')?.value || '';
    const q = $('#dedupSearch')?.value.trim() || '';
    const qs = new URLSearchParams({
      level, status, safety, subtype, q,
      page: String(state.dedupPage), page_size: '50',
    });
    const res = await api('/api/dedup?' + qs.toString());
    state.dedupTotalPages = Math.max(1, Number(res.total_pages || 1));
    state.dedupSafeAutoCount = Number(res.safe_auto_groups || 0);
    if ($('#dedupSubtype') && res.subtypes) {
      const prev = subtype;
      const entries = Object.entries(res.subtypes).sort((a, b) => b[1] - a[1]);
      $('#dedupSubtype').innerHTML = '<option value="">全部子类型</option>' + entries.map(([k, n]) =>
        `<option value="${esc(k)}" ${k === prev ? 'selected' : ''}>${esc(k)} (${n})</option>`
      ).join('');
    }
    $('#dedupSummaryText').textContent = `共 ${res.total} 组 · 第 ${res.page}/${state.dedupTotalPages} 页 · 可释放 ${fmtBytes(res.total_reclaimable_bytes || 0)} · safe_auto ${state.dedupSafeAutoCount} 组`;
    if ($('#selectAllDedup')) $('#selectAllDedup').checked = false;
    updateIsolateBtnText();

    $('#dedupList').innerHTML = (res.groups || []).map(g => {
      const ev = g.evidence || {};
      const k = ev.keeper;
      const targets = ev.targets || [];
      const l3Task = g.level === 'L3' ? extractL3TaskId(g, ev) : '';
      const diffHeights = k && targets.length
        ? targets.map(t => (k.height && t.height && k.height !== t.height) ? `${k.height}p vs ${t.height}p` : '').filter(Boolean)[0]
        : '';
      return `<div class="dedup-card">
        <div class="dedup-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            ${g.status === 'open' && targets.length ? `<input type="checkbox" class="dedup-chk" data-group="${esc(g.group_id)}" ${state.selectedDedup.has(g.group_id) ? 'checked' : ''}>` : ''}
            <span class="badge ${g.level === 'L1' ? 'bad' : 'warn'}">${esc(g.level)} · ${esc(ev.subtype || '')}</span>
            <span class="badge ${ev.safety === 'safe_auto' ? 'ok' : 'muted'}">${esc(ev.safety || g.status)}</span>
            <span class="size-diff-pill tabular-nums">可省 ${fmtBytes(g.reclaimable_bytes)}${diffHeights ? ` · ${esc(diffHeights)}` : ''}</span>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${l3Task ? `<a class="btn small secondary" data-svc-port="8790" href="http://127.0.0.1:8790/?task=${encodeURIComponent(l3Task)}" target="_blank" rel="noopener" title="在 8790 工作台核对任务 ${esc(l3Task)}">${ico('crosshair', 12)}核对 ${esc(l3Task)}</a>` : ''}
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
            ${targets.map(t => `<div class="target-row"><span class="tabular-nums" style="overflow-wrap:anywhere">${esc(t.path)} <span class="muted">(${fmtBytes(t.size)}${t.height ? ` · ${t.height}p` : ''})</span></span>${PLAYABLE_VIDEO_RE.test(t.name || '') && g.level !== 'L4' ? `<button class="btn small secondary play-btn" data-id="${esc(t.file_id)}">${ico('play', 11)}播放</button>` : ''}</div>`).join('') || '<div class="muted">白名单豁免，无隔离项</div>'}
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
    $('#dedupList').querySelectorAll('.play-btn').forEach(b => { b.onclick = () => playFile(b.dataset.id); });
    $('#dedupList').querySelectorAll('.isolate-btn').forEach(b => {
      b.onclick = () => withBtnBusy(b, '隔离中…', async () => {
        try {
          await api('/api/dedup/isolate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ group_id: b.dataset.group, level: b.dataset.level }),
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

  function renderOrganizeRows(meta = {}) {
    const onlyVideo = Boolean($('#orgOnlyVideo')?.checked);
    const onlyParseOk = Boolean($('#orgOnlyParseOk')?.checked);
    const visible = (state.orgSuggestions || []).filter(s => {
      if (onlyVideo && !VIDEO_RE.test(s.current_name || '')) return false;
      if (onlyParseOk && !s.parse_ok) return false;
      return true;
    });
    const okCount = visible.filter(s => s.parse_ok).length;
    if ($('#orgSummaryText')) {
      const trunc = meta.truncated ? ` · ⚠️ 总共 ${meta.total} 项（已载入前 ${state.orgSuggestions.length} 项）` : '';
      $('#orgSummaryText').textContent = `显示 ${visible.length}/${state.orgSuggestions.length} 项（可规范 ${okCount} 项）${trunc}`;
    }
    $('#orgBody').innerHTML = visible.map(s => `
      <tr data-id="${esc(s.file_id)}" class="${s.parse_ok ? '' : 'dimmed'}">
        <td><input type="checkbox" class="org-chk" ${s.parse_ok ? 'checked' : ''}></td>
        <td>
          <div><b>${esc(s.current_name)}</b> ${s.parse_ok ? '<span class="badge ok">已解析</span>' : '<span class="badge warn">未识别厂牌/标题</span>'}</div>
          <div class="muted">${esc(s.current_path)}</div>
        </td>
        <td><input type="text" class="org-name" value="${esc(s.proposed_name)}" style="width:100%"></td>
        <td>
          <input type="text" class="org-dir" value="${esc(s.proposed_dir)}" style="width:100%">
          ${s.proposed_dir === 'Actress/Unknown' ? '<div class="badge warn" style="margin-top:3px">⚠️ 目标演员 Unknown，建议核改</div>' : ''}
        </td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">当前过滤下无待整理文件</td></tr>';
    state.lastCheckedIdx['.org-chk'] = null;
    bindShiftRange('.org-chk', () => {});
  }

  async function loadOrganizePreview(fileIds = []) {
    const res = await api('/api/organize/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_ids: fileIds, prefix: $('#orgPrefix').value.trim(), limit: 250 }),
    });
    state.orgSuggestions = res.suggestions || [];
    renderOrganizeRows({ total: res.total, truncated: res.truncated });
  }

  function updateTrashActionButtons() {
    const cnt = document.querySelectorAll('.trash-chk:checked').length;
    if ($('#restoreTrashBtn')) $('#restoreTrashBtn').disabled = cnt === 0;
    if ($('#purgeTrashBtn')) $('#purgeTrashBtn').disabled = cnt === 0;
  }

  async function loadTrashAndLogs() {
    const [tr, lg] = await Promise.all([api('/api/trash'), api('/api/ops-log?limit=80')]);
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
    $('#opsLogBody').innerHTML = (lg.items || []).map(l => `
      <tr>
        <td class="muted tabular-nums">${esc((l.created_at || '').replace('T', ' ').slice(0, 19))}</td>
        <td><b>${esc(l.action)}</b></td>
        <td class="muted tabular-nums">${esc((l.file_id || '').slice(0, 14) || '-')}</td>
        <td>${l.readback_ok ? '<span class="badge ok">OK</span>' : '<span class="badge bad">NO</span>'}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="muted">暂无审计记录</td></tr>';
  }

  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => { p.hidden = true; });
      btn.classList.add('active');
      state.tab = btn.dataset.tab || 'browse';
      syncUrl();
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
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && state.tab === 'browse') {
      e.preventDefault();
      $('#browseSearch')?.focus();
    }
  });
  $('#syncFolderBtn').onclick = () => withBtnBusy($('#syncFolderBtn'), '同步中…', async () => {
    try {
      toast('正在调用 pikpak CLI 实时同步…', 'info');
      const r = await api('/api/sync-folder', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefix: state.prefix }),
      });
      const recMsg = r.reconciledMissing ? `，回收幽灵 ${r.reconciledMissing}` : '';
      toast(`同步完成：${r.upsertedItems} 个对象${recMsg}`, 'ok');
      loadOverview(); loadBrowse();
    } catch (e) { toast('同步失败：' + e.message, 'bad'); }
  });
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
    $('#isolateSelectedBtn').onclick = () => withBtnBusy($('#isolateSelectedBtn'), '隔离中…', async () => {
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
          body: JSON.stringify({ group_ids, confirm: true }),
        });
        group_ids.forEach(id => state.selectedDedup.delete(id));
        toast(`批量隔离完成：${res.isolated_groups} 组 / ${res.isolated_files} 个文件`, 'ok');
        loadDedup(); loadOverview();
      } catch (e) { toast('批量隔离失败：' + e.message, 'bad'); }
    });
  }
  if ($('#isolateSafeAutoBtn')) {
    $('#isolateSafeAutoBtn').onclick = () => withBtnBusy($('#isolateSafeAutoBtn'), '批量隔离中…', async () => {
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
          body: JSON.stringify({ level, safety: 'safe_auto', subtype, q, limit: 50, confirm: true }),
        });
        toast(`安全批量隔离完成：${res.isolated_groups} 组 / ${res.isolated_files} 个文件`, 'ok');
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
      let updated = 0;
      document.querySelectorAll('#orgBody tr[data-id]').forEach(tr => {
        if (tr.querySelector('.org-chk')?.checked) {
          const inp = tr.querySelector('.org-dir');
          if (inp) { inp.value = dir; updated += 1; }
        }
      });
      toast(updated ? `已更新 ${updated} 项的目标目录` : '请先勾选至少 1 项', updated ? 'ok' : 'warn');
    };
  }
  $('#orgPreviewBtn').onclick = () => withBtnBusy($('#orgPreviewBtn'), '生成中…', () => loadOrganizePreview([]));
  $('#orgExecBtn').onclick = () => withBtnBusy($('#orgExecBtn'), '串行归档中…', async () => {
    const rows = [...document.querySelectorAll('#orgBody tr[data-id]')];
    const items = rows.filter(r => r.querySelector('.org-chk')?.checked).map(r => ({
      file_id: r.dataset.id,
      target_name: r.querySelector('.org-name').value.trim(),
      target_dir: r.querySelector('.org-dir').value.trim(),
    }));
    if (!items.length) return toast('请先勾选至少 1 个归档条目', 'warn');
    const unknownCnt = items.filter(i => i.target_dir === 'Actress/Unknown').length;
    const ok = await confirmAction({
      title: '确认串行重命名并归档',
      message: `将按官方命名规范串行重命名并移动 ${items.length} 个云盘文件，每项均执行回读核验。`,
      warnNote: unknownCnt ? `其中 ${unknownCnt} 项目的标目录仍为 Actress/Unknown，建议先修改目标演员目录。` : '',
      items: items.map(i => ({ label: i.target_name, meta: i.target_dir })),
      confirmText: `确认归档 ${items.length} 项`,
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const r = await api('/api/organize/execute', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }),
      });
      toast(`已串行归档 ${(r.results || []).length} 项`, 'ok');
      await loadOrganizePreview([]);
      loadOverview();
    } catch (e) { toast('归档失败：' + e.message, 'bad'); await loadOrganizePreview([]); loadOverview(); }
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
})();
