(() => {
  'use strict';
  let currentLog = 'match';
  let lastRunId = null;
  let winSize = 180;
  let lastHist = [];
  let currentProfileName = 'desktop';
  let currentPendingTab = 'batch';
  let latestPendingData = null;
  let currentGpuSource = 'local';

  const toast = (msg, kind = 'info') => window.PikPakUI?.toast?.(msg, kind);
  const escHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const cssVar = (name, fallback) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

  if (window.PikPakUI) {
    window.PikPakUI.initTheme(['#themeBtn'], ['pikpak-monitor-theme']);
    window.PikPakUI.mountServiceLinks({ currentPort: 8793 });
  }

  const chartSeries = {};
  function drawSpark(svgId, slice, field, colorVar, fallbackColor, unit) {
    const el = document.getElementById(svgId);
    if (!el) return;
    const color = cssVar(colorVar, fallbackColor);
    chartSeries[svgId] = { slice, field, unit };
    const vals = slice.map(x => x[field]);
    const nums = vals.filter(v => v !== null && v !== undefined && Number.isFinite(v));
    if (nums.length < 2) { el.innerHTML = ''; return; }
    const w = 300, h = 88, pad = 5, max = 100;
    const pts = vals.map((v, i) => {
      const x = (i / Math.max(1, vals.length - 1)) * w;
      const val = (v === null || v === undefined) ? 0 : v;
      const y = h - pad - ((Math.min(max, Math.max(0, val)) / max) * (h - pad * 2));
      return x.toFixed(1) + ',' + y.toFixed(1);
    });
    const grid = [25, 50, 75].map(pct => {
      const y = (h - pad - (pct / 100) * (h - pad * 2)).toFixed(1);
      return '<line x1="0" y1="' + y + '" x2="' + w + '" y2="' + y + '" stroke="currentColor" stroke-opacity="0.09" stroke-dasharray="3,3" />';
    }).join('');
    const area = '0,' + h + ' ' + pts.join(' ') + ' ' + w + ',' + h;
    el.innerHTML = grid
      + '<polygon points="' + area + '" fill="' + color + '" fill-opacity="0.18" />'
      + '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + color + '" stroke-width="2" />';
  }

  for (const svgId of ['cpuChart', 'dgpuChart', 'vramChart', 'ramChart']) {
    const svg = document.getElementById(svgId);
    const tip = document.getElementById('chartTip');
    if (!svg || !tip) continue;
    svg.addEventListener('mousemove', e => {
      const meta = chartSeries[svgId];
      if (!meta || !meta.slice.length) return;
      const rect = svg.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const idx = Math.min(meta.slice.length - 1, Math.round(ratio * (meta.slice.length - 1)));
      const pt = meta.slice[idx];
      const t = pt?.ts ? new Date(pt.ts).toLocaleTimeString() : '';
      const v = pt?.[meta.field];
      tip.textContent = t + ' · ' + (v != null ? v + meta.unit : 'N/A');
      tip.style.display = 'block';
      tip.style.left = (e.clientX + 12) + 'px';
      tip.style.top = (e.clientY - 26) + 'px';
    });
    svg.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  }

  const SVC_META = [
    { port: 8789, name: '8789 统一壳层', logKey: 'svc_8789', restartable: false },
    { port: 8790, name: '8790 视觉匹配', logKey: 'svc_8790', restartable: true },
    { port: 8791, name: '8791 片库检索', logKey: 'svc_8791', restartable: true },
    { port: 8792, name: '8792 网盘管家', logKey: 'svc_8792', restartable: true },
    { port: 8793, name: '8793 任务监视', logKey: 'svc_8793', restartable: false },
  ];

  function renderServiceControlGrid(services = {}) {
    const grid = document.getElementById('svcControlGrid');
    if (!grid) return;
    grid.innerHTML = SVC_META.map(s => {
      const up = s.port === 8793 ? true : (s.port === 8789 ? Boolean(services[8789] ?? true) : services[s.port]);
      const dotCls = up === true ? 'up' : (up === false ? 'down' : '');
      const statusTxt = up === true ? '在线' : (up === false ? '离线' : '探测中');
      return `<div class="svc-tile">
        <div class="svc-tile-top"><span><span class="v7-dot ${dotCls}" style="margin-right:6px"></span>${escHtml(s.name)}</span><span class="muted" style="font-size:11px">${statusTxt}</span></div>
        <div class="svc-tile-actions">
          <button type="button" class="btn sm" data-view-svc-log="${escHtml(s.logKey)}">查看日志</button>
          ${s.restartable ? `<button type="button" class="btn sm" data-restart-port="${s.port}">${up === false ? '唤醒' : '重启'}</button>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  document.getElementById('svcControlGrid')?.addEventListener('click', async e => {
    const logBtn = e.target.closest('[data-view-svc-log]');
    if (logBtn) {
      const key = logBtn.dataset.viewSvcLog;
      currentLog = key;
      for (const b of document.querySelectorAll('#logTabs .seg-btn')) {
        b.classList.toggle('active', b.dataset.log === key);
      }
      refreshLogs();
      document.getElementById('logBox')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const rstBtn = e.target.closest('[data-restart-port]');
    if (rstBtn) {
      const port = Number(rstBtn.dataset.restartPort);
      const prev = rstBtn.textContent;
      rstBtn.disabled = true;
      rstBtn.textContent = '处理中…';
      try {
        const res = await fetch('/api/restart-service', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ port }),
        }).then(r => r.json());
        if (res?.ok) toast(`服务 ${port} 已就绪`, 'ok');
        else toast(`服务 ${port} 操作失败：${res?.error || '未知错误'}`, 'bad');
        await refreshTelemetry();
      } catch (err) {
        toast(`请求失败：${err?.message || err}`, 'bad');
      } finally {
        rstBtn.disabled = false;
        rstBtn.textContent = prev;
      }
    }
  });

  async function refreshTelemetry() {
    if (document.hidden) return;
    try {
      const lastTs = lastHist.length ? lastHist[lastHist.length - 1]?.ts : '';
      const q = lastTs ? ('?since=' + encodeURIComponent(lastTs)) : '';
      const res = await fetch('/api/telemetry' + q, { cache: 'no-store' });
      const data = await res.json();
      if (!data.ok) return;

      const warnBanner = document.getElementById('probeWarnBanner');
      if (warnBanner) {
        if (data.probe_warning) {
          warnBanner.textContent = '硬件遥测降级提示：' + data.probe_warning;
          warnBanner.hidden = false;
        } else {
          warnBanner.hidden = true;
        }
      }

      const p = data.pipeline || {};
      const rs = p.run_state || {};
      const live = data.live_progress || {};
      lastRunId = p.run_id || null;
      document.getElementById('runIdText').textContent = p.run_id || '暂无运行批次';
      const badge = document.getElementById('runStatusBadge');
      const isRunning = Boolean(p.lock_alive);
      const isStaleRunning = !isRunning && rs.status === 'running';
      let st = rs.status || 'idle';
      let stText = st;
      if (p.pause_requested && isRunning) {
        st = 'paused';
        stText = '正在安全暂停…';
      } else if (isStaleRunning) {
        st = 'paused';
        stText = '已中断（可点继续）';
      } else if (isRunning) {
        st = 'running';
        stText = '运行中';
      } else if (st === 'paused') {
        stText = '已安全暂停';
      } else if (st === 'complete') {
        stText = '已完成';
      }
      badge.textContent = stText;
      badge.className = 'badge ' + st;

      const seg = p.segments_progress || {};
      const parts = [];
      if (p.lock_alive) parts.push('PID ' + p.lock_pid);
      if (live.current_task) parts.push('当前: ' + live.current_task);
      if (live.done !== null && live.total !== null) parts.push('子进度 ' + live.done + '/' + live.total);
      if (seg.tasks_total) parts.push('Segments ' + (seg.tasks_done ?? 0) + '/' + seg.tasks_total);
      parts.push('云盘写入: ' + (rs.cloud_writes ?? 0));
      document.getElementById('runDetailText').textContent = parts.join(' · ');

      document.getElementById('liveSubstage').textContent = (live.substage || '空闲') + (live.detail ? ' (' + live.detail + ')' : '');
      document.getElementById('liveEta').textContent = live.eta_minutes != null ? ('预计剩余 ~' + live.eta_minutes + ' 分钟') : (p.lock_alive ? '计算中' : '空闲');

      const pauseBtn = document.getElementById('pauseBtn');
      const resumeBtn = document.getElementById('resumeBtn');
      if (!pauseBtn.dataset.busy) {
        pauseBtn.disabled = !isRunning || Boolean(p.pause_requested);
        pauseBtn.textContent = p.pause_requested && isRunning ? '⏸ 暂停指令已下发…' : '⏸ 安全暂停';
      }
      if (!resumeBtn.dataset.busy) {
        resumeBtn.disabled = isRunning || !p.run_id;
        resumeBtn.textContent = isRunning ? '▶ 运行中' : (rs.status === 'complete' ? '▶ 重跑本批' : '▶ 继续运行');
      }

      const prof = data.profile || {};
      currentProfileName = prof.profile || 'v14_desktop_safe';
      const uiProfileKey = (currentProfileName === 'idle' || currentProfileName === 'v14_idle_max')
        ? 'v14_idle_max'
        : 'v14_desktop_safe';
      const eff = prof.effective || {};
      for (const btn of document.querySelectorAll('#profileGroup .seg-btn')) {
        btn.classList.toggle('active', btn.dataset.profile === uiProfileKey);
      }
      const vlmTag = uiProfileKey === 'v14_idle_max' ? '35B-Heretic 满载' : '4B Q8_0 (≤5.8GB)';
      document.getElementById('profileDesc').textContent =
        (eff.label || currentProfileName) + ' | 模型=' + vlmTag + ' | 线程=' + (eff.max_threads ?? '?') + ' | VRAM=' + Math.round((eff.cuda_mem_fraction ?? 0.70) * 100) + '%';

      if (!document.getElementById('tuneDrawer').classList.contains('open')) {
        document.getElementById('inThreads').value = eff.max_threads ?? 3;
        document.getElementById('inVlmThreads').value = eff.vlm_threads ?? 2;
        document.getElementById('inCudaFrac').value = eff.cuda_mem_fraction ?? 0.55;
        document.getElementById('inNgl').value = eff.dense_ngl ?? 14;
        document.getElementById('inCooldown').value = eff.vlm_cooldown_ms ?? 350;
      }

      const stages = rs.stages || {};
      const stageKeys = Object.keys(stages);
      let overallPct = 0;
      if (live.done !== null && live.total > 0) {
        overallPct = Math.round((live.done / live.total) * 100);
      } else if (stageKeys.length) {
        overallPct = Math.round(stageKeys.reduce((s, k) => s + (stages[k]?.progress ?? (stages[k]?.status === 'complete' ? 100 : 0)), 0) / stageKeys.length);
      }
      document.getElementById('overallProg').style.width = overallPct + '%';
      document.getElementById('stagesRow').innerHTML = stageKeys.map(k => {
        const s = stages[k] || {};
        const pct = s.progress ?? (s.status === 'complete' ? 100 : 0);
        return '<span class="stage-chip"><b>' + escHtml(k) + '</b>: ' + escHtml(s.status || '?') + ' (' + pct + '%)</span>';
      }).join('') || '<span class="muted">无阶段数据</span>';

      const sum = data.results_summary;
      if (sum) {
        document.getElementById('resultsTotal').textContent = '共 ' + sum.total + ' 条';
        const stg = sum.stages || {};
        const pAuto = ((stg.auto_accept || 0) / sum.total * 100).toFixed(1);
        const pRev = ((stg.needs_review || 0) / sum.total * 100).toFixed(1);
        const pBlk = ((stg.blocked_no_frames || 0) / sum.total * 100).toFixed(1);
        document.getElementById('distBar').innerHTML =
          '<div style="width:' + pAuto + '%;background:var(--tm-ok)" title="自动命中 ' + stg.auto_accept + '"></div>'
          + '<div style="width:' + pRev + '%;background:var(--tm-info)" title="人工复核 ' + stg.needs_review + '"></div>'
          + '<div style="width:' + pBlk + '%;background:var(--tm-bad)" title="阻塞无帧 ' + stg.blocked_no_frames + '"></div>';
        document.getElementById('resultsKpis').innerHTML =
          '<div class="kpi"><div class="k-lbl">自动命中</div><div class="k-num tone-ok">' + (stg.auto_accept || 0) + '</div></div>'
          + '<div class="kpi"><div class="k-lbl">人工复核</div><div class="k-num tone-info">' + (stg.needs_review || 0) + '</div></div>'
          + '<div class="kpi"><div class="k-lbl">阻塞无帧</div><div class="k-num tone-bad">' + (stg.blocked_no_frames || 0) + '</div></div>'
          + '<div class="kpi"><div class="k-lbl">合集 / 分段</div><div class="k-num">' + sum.compilation + ' / ' + sum.segments + '</div></div>'
          + '<div class="kpi"><div class="k-lbl">35B 终审</div><div class="k-num tone-purple">' + sum.vlm_escalated + '</div></div>';
      }

      const latest = data.latest || {};
      const incomingHist = Array.isArray(data.history) ? data.history : [];
      if (data.incremental && lastHist.length) {
        const lastExistingTs = lastHist[lastHist.length - 1]?.ts || '';
        for (const pt of incomingHist) {
          if (pt?.ts && pt.ts > lastExistingTs) lastHist.push(pt);
        }
        if (lastHist.length > 450) lastHist = lastHist.slice(-450);
      } else {
        lastHist = incomingHist;
      }
      const slice = lastHist.slice(-winSize);
      const avg = field => {
        const ns = slice.map(x => x[field]).filter(v => v != null && Number.isFinite(v));
        return ns.length ? (ns.reduce((a, b) => a + b, 0) / ns.length).toFixed(1) : '—';
      };

      document.getElementById('cpuVal').textContent = (latest.cpu_pct ?? '—') + '%';
      document.getElementById('cpuSub').textContent = (latest.cpu_cores || '?') + ' 核 · 均值 ' + avg('cpu_pct') + '%';
      drawSpark('cpuChart', slice, 'cpu_pct', '--tm-info', '#6c8cff', '%');

      document.getElementById('dgpuVal').textContent = latest.dgpu_pct != null ? latest.dgpu_pct + '%' : '不可用';
      document.getElementById('dgpuSub').textContent = [latest.dgpu_temp_c != null ? latest.dgpu_temp_c + '°C' : '', latest.dgpu_power_w != null ? latest.dgpu_power_w + 'W' : '', '均值 ' + avg('dgpu_pct') + '%'].filter(Boolean).join(' · ');
      drawSpark('dgpuChart', slice, 'dgpu_pct', '--tm-ok', '#34d399', '%');

      document.getElementById('vramVal').textContent = latest.vram_used_gb != null ? (latest.vram_used_gb + ' / ' + latest.vram_total_gb + ' GB') : '—';
      document.getElementById('vramSub').textContent = latest.vram_pct != null ? ('占用 ' + latest.vram_pct + '% · 均值 ' + avg('vram_pct') + '%') : '—';
      drawSpark('vramChart', slice, 'vram_pct', '--tm-purple', '#a78bfa', '%');

      // 远程 Colab GPU 与 vLLM /metrics 平滑覆盖显示
      const cloud = data.cloud_gpu;
      const cloudBadge = document.getElementById('cloudGpuBadge');
      if (cloudBadge) {
        if (cloud && cloud.active) {
          cloudBadge.hidden = false;
          cloudBadge.className = 'badge running';
          cloudBadge.textContent = `Colab ${cloud.profile || ''} · ${cloud.gpu_name || 'GPU'} (${cloud.vram_gb || '?'}GB)`;
        } else {
          cloudBadge.hidden = true;
        }
      }
      if (currentGpuSource === 'colab') {
        const gl = cloud?.active ? cloud.gpu_live : null;
        if (gl) {
          const usedGb = gl.vram_used_mb != null ? (gl.vram_used_mb / 1024).toFixed(2) : null;
          const totGb = gl.vram_total_mb != null ? (gl.vram_total_mb / 1024).toFixed(1) : cloud.vram_gb;
          const vPct = (gl.vram_used_mb != null && gl.vram_total_mb) ? Math.round((gl.vram_used_mb / gl.vram_total_mb) * 1000) / 10 : null;
          document.getElementById('dgpuVal').textContent = gl.gpu_util_pct != null ? `${gl.gpu_util_pct}%` : '在线';
          document.getElementById('dgpuSub').textContent = [gl.name || cloud.gpu_name, gl.temp_c != null ? `${gl.temp_c}°C` : '', gl.power_w != null ? `${gl.power_w}W` : ''].filter(Boolean).join(' · ');
          document.getElementById('vramVal').textContent = usedGb != null ? `${usedGb} / ${totGb} GB` : `${totGb || '?'} GB`;
          document.getElementById('vramSub').textContent = vPct != null ? `Colab VRAM ${vPct}% · 会话 ${cloud.session || ''}` : `会话 ${cloud.session || ''}`;
        } else if (cloud?.active) {
          document.getElementById('dgpuVal').textContent = '已连接';
          document.getElementById('dgpuSub').textContent = `${cloud.gpu_name || 'Colab GPU'} · 等待首次采样`;
          document.getElementById('vramVal').textContent = `${cloud.vram_gb || '?'} GB`;
          document.getElementById('vramSub').textContent = `初始余额 ${cloud.cu_balance_start ?? '?'} CU`;
        } else {
          document.getElementById('dgpuVal').textContent = '未连接';
          document.getElementById('dgpuSub').textContent = '当前无活跃 Colab 会话（0 CU/hr）';
          document.getElementById('vramVal').textContent = '—';
          document.getElementById('vramSub').textContent = '启动 colab-gpu-grabber.py 后自动接入';
        }
      }

      const vllmBar = document.getElementById('vllmMetricsBar');
      if (vllmBar) {
        const vm = data.vllm_metrics;
        if (vm) {
          vllmBar.hidden = false;
          const mParts = ['vLLM 实时指标:'];
          if (vm.gen_toks_per_sec != null) mParts.push(`吞吐 ${vm.gen_toks_per_sec} tok/s`);
          if (vm.prefix_cache_hit_pct != null) mParts.push(`Prefix Cache 命中 ${vm.prefix_cache_hit_pct}%`);
          if (vm.kv_cache_pct != null) mParts.push(`KV Cache ${vm.kv_cache_pct}%`);
          if (vm.requests_running != null) mParts.push(`并发运行 ${vm.requests_running}`);
          if (vm.requests_waiting != null) mParts.push(`排队 ${vm.requests_waiting}`);
          vllmBar.textContent = mParts.join(' · ');
        } else {
          vllmBar.hidden = true;
        }
      }

      document.getElementById('ramVal').textContent = latest.ram_used_gb != null ? (latest.ram_used_gb + ' / ' + latest.ram_total_gb + ' GB') : '—';
      document.getElementById('igpuSub').textContent = '可用 ' + (latest.ram_free_gb ?? '—') + ' GB' + (latest.igpu_pct != null ? ' · 核显 ' + latest.igpu_pct + '%' : '');
      drawSpark('ramChart', slice, 'ram_pct', '--tm-warn', '#e5a93c', '%');

      const procs = data.processes || [];
      document.getElementById('procCount').textContent = procs.length + ' 个活动进程';
      document.getElementById('procBody').innerHTML = procs.length
        ? procs.map(x => '<tr><td>' + x.pid + '</td><td>' + escHtml(x.name) + '</td><td>' + x.mem_mb + ' MB</td><td>' + x.cpu_s + '</td><td>' + escHtml(x.priority || '—') + '</td></tr>').join('')
        : '<tr><td colspan="5" class="muted">当前无关联工作进程</td></tr>';

      const vSum = data.vlm_stats?.summary || [];
      document.getElementById('vlmBody').innerHTML = vSum.length
        ? vSum.slice(0, 6).map(v => '<tr><td>' + escHtml(v.cache_kind) + '</td><td>' + escHtml(v.model) + '</td><td>' + v.count + '</td><td>' + (v.avg_latency_s != null ? v.avg_latency_s + 's' : '—') + '</td></tr>').join('')
        : '<tr><td colspan="4" class="muted">暂无 VLM 缓存统计</td></tr>';

      renderServiceControlGrid(data.services || {});
    } catch { /* ignore */ }
  }

  function renderLogLines(lines) {
    const kw = document.getElementById('logFilter').value.trim().toLowerCase();
    const filtered = kw ? lines.filter(l => l.toLowerCase().includes(kw)) : lines;
    if (!filtered.length) return '<div class="muted">（无匹配日志）</div>';
    return filtered.map(line => {
      let cls = 'log-line';
      if (line.includes('EXACT_MATCH') || line.includes('auto_accept') || line.includes('[UP]')) cls += ' ok';
      else if (line.includes('NONE_MATCH') || line.includes('error') || line.includes('FAILED') || line.includes('Error:')) cls += ' err';
      else if (line.includes('UNCERTAIN') || line.includes('[warn]') || line.includes('[WARN]') || line.includes('[pause]')) cls += ' warn';
      else if (line.includes('>>>')) cls += ' accent';
      return '<div class="' + cls + '">' + escHtml(line) + '</div>';
    }).join('');
  }

  async function refreshLogs() {
    if (document.hidden) return;
    try {
      const q = new URLSearchParams({ file: currentLog, tail: '200' });
      if (lastRunId) q.set('run_id', lastRunId);
      const res = await fetch('/api/logs?' + q.toString(), { cache: 'no-store' });
      const data = await res.json();
      document.getElementById('logMeta').textContent = data.file || '无日志';
      const box = document.getElementById('logBox');
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
      box.innerHTML = renderLogLines(data.lines || []);
      if (document.getElementById('autoScrollChk').checked && atBottom) box.scrollTop = box.scrollHeight;
    } catch { /* ignore */ }
  }

  document.getElementById('profileGroup').addEventListener('click', async e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    try {
      const res = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profile: btn.dataset.profile }),
      }).then(r => r.json());
      if (res?.ok) toast('已切换运行档位为 ' + btn.textContent.trim(), 'ok');
      else toast('切换档位失败：' + (res?.error || '未知错误'), 'bad');
      await refreshTelemetry();
    } catch (err) {
      toast('切换档位失败：' + (err?.message || err), 'bad');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('tuneToggleBtn').addEventListener('click', () => {
    document.getElementById('tuneDrawer').classList.toggle('open');
  });

  document.getElementById('saveTuneBtn').addEventListener('click', async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          profile: currentProfileName,
          overrides: {
            max_threads: Number(document.getElementById('inThreads').value),
            vlm_threads: Number(document.getElementById('inVlmThreads').value),
            cuda_mem_fraction: Number(document.getElementById('inCudaFrac').value),
            dense_ngl: Number(document.getElementById('inNgl').value),
            vlm_cooldown_ms: Number(document.getElementById('inCooldown').value),
          },
        }),
      }).then(r => r.json());
      if (res?.ok) {
        toast('微调参数已保存并将在下一边界热生效', 'ok');
        document.getElementById('tuneDrawer').classList.remove('open');
      } else {
        toast('保存失败：' + (res?.error || '未知错误'), 'bad');
      }
      await refreshTelemetry();
    } catch (err) {
      toast('保存失败：' + (err?.message || err), 'bad');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('gpuSourceGroup')?.addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    currentGpuSource = btn.dataset.gpuSrc || 'local';
    for (const b of document.querySelectorAll('#gpuSourceGroup .seg-btn')) b.classList.toggle('active', b === btn);
    refreshTelemetry();
  });

  document.getElementById('openGnvitopBtn')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    const prev = btn.textContent;
    btn.disabled = true;
    btn.textContent = '启动 gnvitop…';
    try {
      const res = await fetch('/api/gnvitop/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }).then(r => r.json());
      if (res?.ok && res.url) {
        toast('gnvitop 已就绪，正在打开面板', 'ok');
        window.open(res.url, '_blank', 'noopener');
      } else {
        toast('启动 gnvitop 失败：' + (res?.error || '未知错误'), 'bad');
      }
    } catch (err) {
      toast('启动 gnvitop 失败：' + (err?.message || err), 'bad');
    } finally {
      btn.disabled = false;
      btn.textContent = prev;
    }
  });

  document.getElementById('windowGroup').addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    winSize = Number(btn.dataset.win) || 180;
    for (const b of document.querySelectorAll('#windowGroup .seg-btn')) b.classList.toggle('active', b === btn);
    refreshTelemetry();
  });

  document.getElementById('pauseBtn').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    btn.textContent = '⏸ 下发暂停…';
    try {
      const res = await fetch('/api/pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(r => r.json());
      if (res?.ok) toast('已写入安全暂停信号，将在当前任务边界优雅停止', 'ok');
      else toast('暂停失败：' + (res?.error || '当前无运行中批次'), 'bad');
    } catch (err) {
      toast('暂停请求失败：' + (err?.message || err), 'bad');
    } finally {
      delete btn.dataset.busy;
      await refreshTelemetry();
    }
  });

  document.getElementById('resumeBtn').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.dataset.busy = '1';
    btn.disabled = true;
    btn.textContent = '▶ 正在拉起…';
    try {
      const resp = await fetch('/api/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const res = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
      if (resp.ok && res?.ok) {
        const stg = Array.isArray(res.stages) && res.stages.length ? ` (${res.stages.join(',')})` : '';
        toast(`已恢复批次 ${res.run_id || ''}${stg}`, 'ok');
      } else {
        toast('恢复失败：' + (res?.error || `HTTP ${resp.status}`), 'bad');
      }
    } catch (err) {
      toast('恢复请求失败：' + (err?.message || err), 'bad');
    } finally {
      delete btn.dataset.busy;
      await refreshTelemetry();
    }
  });

  document.getElementById('logTabs').addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    currentLog = btn.dataset.log;
    for (const b of document.querySelectorAll('#logTabs .seg-btn')) b.classList.toggle('active', b === btn);
    refreshLogs();
  });
  document.getElementById('logFilter').addEventListener('input', refreshLogs);

  function fmtDuration(mins) {
    if (mins == null || !Number.isFinite(mins)) return '—';
    if (mins < 60) return mins + ' 分钟';
    const h = (mins / 60).toFixed(1);
    return h + ' 小时 (' + mins + ' 分)';
  }

  function renderPendingTable() {
    const data = latestPendingData;
    if (!data) return;
    const gp = data.global_pending || {};
    const cb = data.current_batch || {};
    const tot = gp.totals || {};

    document.getElementById('cntBatch').textContent = cb.remaining ?? 0;
    document.getElementById('cntOld').textContent = tot.old_rerun_count ?? 0;
    document.getElementById('cntBlocked').textContent = tot.blocked_count ?? 0;
    document.getElementById('cntReview').textContent = tot.review_count ?? 0;

    document.getElementById('pendingTotalEta').textContent =
      '全部待跑 ' + (tot.all_work_count ?? 0) + ' 条 · 预计 ' + fmtDuration(tot.total_eta_min_low) + ' ~ ' + fmtDuration(tot.total_eta_min_high);

    const rates = data.model_rates || {};
    document.getElementById('pendingSummaryLine').textContent =
      '当前批次剩余 ' + (cb.remaining ?? 0) + '/' + (cb.total_targets ?? 0) + ' 条（预计 ' + fmtDuration(cb.eta_min_low) + ' ~ ' + fmtDuration(cb.eta_min_high) + '）'
      + ' ｜ 历史旧管线待重跑 ' + (tot.old_rerun_count ?? 0) + ' 条（预计 ' + fmtDuration(tot.old_eta_min_low) + ' ~ ' + fmtDuration(tot.old_eta_min_high) + '）'
      + ' ｜ 实测均耗：9B≈' + (rates.avg_9b_sec ?? '?') + 's, 35B≈' + (rates.avg_35b_sec ?? '?') + 's';

    const map = {
      batch: cb.items || [],
      old: gp.old_rerun || [],
      blocked: gp.blocked || [],
      review: gp.review_all || [],
    };
    const kw = document.getElementById('pendingFilter').value.trim().toLowerCase();
    const list = (map[currentPendingTab] || []).filter(it =>
      !kw || String(it.task_id).toLowerCase().includes(kw) || String(it.task_name || '').toLowerCase().includes(kw) || String(it.stage_text || '').toLowerCase().includes(kw)
    );
    const body = document.getElementById('pendingBody');
    if (!list.length) {
      body.innerHTML = '<tr><td colspan="5" class="muted">当前分类无待完成任务</td></tr>';
      return;
    }
    body.innerHTML = list.map(it => {
      const est = currentPendingTab === 'blocked' ? '需先解锁帧' : (Math.round(it.est_sec_low / 60 * 10) / 10 + '~' + Math.round(it.est_sec_high / 60 * 10) / 10 + ' 分');
      const stBadge = it.stage === 'queued' ? '排队中' : (it.stage === 'blocked_no_frames' ? '阻塞无帧' : (it.stage === 'needs_review' ? '待复核' : '运行中: ' + it.stage));
      return '<tr><td><a class="tm-task-link" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?task=' + encodeURIComponent(it.task_id) + '" title="在 8790 视觉匹配工作台打开该任务">' + escHtml(it.task_id) + '</a>' + (it.compilation ? ' <span class="badge">合集</span>' : '') + '</td>'
        + '<td>' + escHtml(stBadge) + '</td>'
        + '<td>' + (it.frames ?? 0) + ' 帧 / ' + (it.candidates ?? 0) + ' 候选</td>'
        + '<td>' + escHtml(est) + '</td>'
        + '<td class="muted">' + escHtml(it.task_name || it.stage_text || '—') + '</td></tr>';
    }).join('');
  }

  async function refreshPending() {
    if (document.hidden) return;
    try {
      const res = await fetch('/api/pending', { cache: 'no-store' });
      const data = await res.json();
      if (!data.ok) return;
      latestPendingData = data;
      renderPendingTable();
    } catch { /* ignore */ }
  }

  document.getElementById('pendingTabs').addEventListener('click', e => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    currentPendingTab = btn.dataset.ptab;
    for (const b of document.querySelectorAll('#pendingTabs .seg-btn')) b.classList.toggle('active', b === btn);
    renderPendingTable();
  });
  document.getElementById('pendingFilter').addEventListener('input', renderPendingTable);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshTelemetry();
      refreshLogs();
      refreshPending();
    }
  });

  refreshTelemetry().then(() => { refreshLogs(); refreshPending(); });
  setInterval(refreshTelemetry, 2000);
  setInterval(refreshLogs, 3000);
  setInterval(refreshPending, 6000);
})();
