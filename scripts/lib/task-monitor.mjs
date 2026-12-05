import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PROFILE_PRESETS, readRuntimeProfile, writeRuntimeProfile } from './runtime-profile.mjs';
import {
  checkServicesStatus,
  ensureWorkspaceServices,
  handleUiPrefsRequest,
  pingLocalPort,
  restartWorkspaceService,
  sendJsonCompressed,
  serveSharedAsset,
} from './workspace-services.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = path.join(ROOT, 'apps', 'task-monitor', 'public');

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > limit) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function localWriteAllowed(req, server) {
  const port = server.address()?.port;
  const host = req.headers.host || '';
  if (host && !/^((127\.0\.0\.1|localhost)(:\d+)?)$/i.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && port && !new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${port}$`, 'i').test(origin)) {
    return false;
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return true;
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function cpuSnapshot() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu.times || {};
    idle += Number(t.idle || 0);
    total += Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.irq || 0) + Number(t.idle || 0);
  }
  return { idle, total, cores: cpus.length };
}

async function sampleNvidiaGpu() {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw',
      '--format=csv,noheader,nounits',
    ], { timeout: 1800, windowsHide: true });
    const line = String(stdout || '').trim().split(/\r?\n/)[0] || '';
    if (!line) return { gpu: null, warning: null };
    const parts = line.split(',').map(s => s.trim());
    const num = i => {
      const v = Number(parts[i]);
      return Number.isFinite(v) ? v : null;
    };
    return {
      gpu: {
        name: parts[0] || 'NVIDIA GPU',
        gpu_util_pct: num(1),
        mem_util_pct: num(2),
        vram_used_mb: num(3),
        vram_total_mb: num(4),
        temp_c: num(5),
        power_w: num(6),
      },
      warning: null,
    };
  } catch {
    return { gpu: null, warning: 'nvidia-smi 不可用，独显指标已降级' };
  }
}

async function sampleWinProcessesAndIgpu() {
  if (process.platform !== 'win32') return { processes: [], igpu_pct: null, warning: null };
  const wanted = new Set(['node.exe', 'python.exe', 'llama-server.exe', 'ffmpeg.exe']);
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 2500,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const processes = [];
    for (const rawLine of String(stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('"')) continue;
      const cols = line.slice(1, -1).split('","');
      if (cols.length < 5) continue;
      const img = String(cols[0] || '').toLowerCase();
      if (!wanted.has(img)) continue;
      const pid = Number(cols[1] || 0);
      const memKb = Number(String(cols[4] || '').replace(/[^\d]/g, '')) || 0;
      if (!pid) continue;
      processes.push({
        pid,
        name: img.replace(/\.exe$/i, ''),
        mem_mb: Math.round((memKb / 1024) * 10) / 10,
        cpu_s: 0,
        priority: 'Normal',
      });
    }
    processes.sort((a, b) => b.mem_mb - a.mem_mb);
    return { processes: processes.slice(0, 16), igpu_pct: null, warning: null };
  } catch {
    return { processes: [], igpu_pct: null, warning: 'Windows 进程采样暂不可用，已自动降级' };
  }
}

export function parseVllmPrometheusMetrics(text = '') {
  const src = String(text || '');
  if (!src.trim()) return null;
  const pick = (patterns) => {
    for (const pat of patterns) {
      const m = src.match(pat);
      if (m) {
        const v = Number(m[1]);
        if (Number.isFinite(v)) return v;
      }
    }
    return null;
  };
  const running = pick([/^vllm:num_requests_running(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m]);
  const waiting = pick([/^vllm:num_requests_waiting(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m]);
  const kvCachePct = pick([
    /^vllm:gpu_cache_usage_perc(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m,
    /^vllm:kv_cache_usage_perc(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m,
  ]);
  let prefixHitPct = pick([
    /^vllm:gpu_prefix_cache_hit_rate(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m,
    /^vllm:prefix_cache_hit_rate(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m,
  ]);
  if (prefixHitPct == null) {
    const hits = pick([/^vllm:prefix_cache_hits_total(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m]);
    const queries = pick([/^vllm:prefix_cache_queries_total(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m]);
    if (hits != null && queries != null && queries > 0) prefixHitPct = hits / queries;
  }
  const genToksPerSec = pick([
    /^vllm:avg_generation_throughput_toks_per_s(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m,
  ]);
  const genTokensTotal = pick([/^vllm:generation_tokens_total(?:\{[^}]*\})?\s+([0-9.eE+-]+)/m]);
  if (running == null && waiting == null && kvCachePct == null && prefixHitPct == null && genToksPerSec == null && genTokensTotal == null) {
    return null;
  }
  return {
    requests_running: running,
    requests_waiting: waiting,
    kv_cache_pct: kvCachePct != null ? Math.round((kvCachePct <= 1 ? kvCachePct * 100 : kvCachePct) * 10) / 10 : null,
    prefix_cache_hit_pct: prefixHitPct != null ? Math.round((prefixHitPct <= 1 ? prefixHitPct * 100 : prefixHitPct) * 10) / 10 : null,
    gen_toks_per_sec: genToksPerSec != null ? Math.round(genToksPerSec * 10) / 10 : null,
    gen_tokens_total: genTokensTotal,
  };
}

function resolveGnvitopBin(root = ROOT) {
  const venvBin = path.join(root, '.venv-vision', process.platform === 'win32' ? 'Scripts/gnvitop.exe' : 'bin/gnvitop');
  if (fs.existsSync(venvBin)) return venvBin;
  return null;
}

async function probeVllmMetrics(url, timeoutMs = 450) {
  if (!url) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: ac.signal });
    if (!resp.ok) return null;
    return parseVllmPrometheusMetrics(await resp.text());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function resolveActivePipeline(root = ROOT) {
  const lock = readJson(path.join(root, 'runs', '.twitter-workbench-run.lock'), null);
  let lockAlive = Boolean(lock?.pid && processAlive(Number(lock.pid)));
  let lockPid = lockAlive ? Number(lock.pid) : null;
  let runId = lockAlive && lock?.run_id ? String(lock.run_id) : null;
  let runState = runId ? readJson(path.join(root, 'runs', runId, 'run-state.json'), null) : null;

  // 若无主控锁，优先扫描 runs/*/batch-state.json 中正在运行的独立批处理（如 v14-full-eval）
  if (!lockAlive) {
    const runsDir = path.join(root, 'runs');
    if (fs.existsSync(runsDir)) {
      const activeBatches = [];
      for (const name of fs.readdirSync(runsDir)) {
        const bsPath = path.join(runsDir, name, 'batch-state.json');
        if (!fs.existsSync(bsPath)) continue;
        try {
          const stat = fs.statSync(bsPath);
          const bsObj = readJson(bsPath, null);
          if (!bsObj) continue;
          const isCandidate = bsObj.status === 'running'
            || ((bsObj.status === 'paused' || bsObj.status === 'interrupted' || bsObj.status === 'error') && name !== 'twitter-match-current');
          if (!isCandidate) continue;
          const bLock = readJson(path.join(runsDir, name, '.batch.lock'), null);
          const candPid = Number(bLock?.pid || bsObj.pid || 0);
          const alive = candPid > 0
            ? processAlive(candPid)
            : (bsObj.status === 'running' && (Date.now() - stat.mtimeMs) < 120_000);
          activeBatches.push({ name, bsPath, bsObj, mtime: stat.mtimeMs, alive, pid: alive && candPid > 0 ? candPid : null });
        } catch {}
      }
      activeBatches.sort((a, b) => {
        if (a.alive !== b.alive) return a.alive ? -1 : 1;
        return b.mtime - a.mtime;
      });
      if (activeBatches[0]) {
        const picked = activeBatches[0];
        runId = String(picked.bsObj.run_id || picked.name);
        lockAlive = picked.alive;
        lockPid = picked.pid;
        const pFlag = fs.existsSync(path.join(root, 'runs', runId, 'pause.flag'));
        const effStatus = (picked.bsObj.status === 'running' && !picked.alive)
          ? (pFlag ? 'paused' : 'interrupted')
          : (picked.bsObj.status || 'paused');
        runState = readJson(path.join(root, 'runs', runId, 'run-state.json'), null) || {
          run_id: runId,
          status: effStatus,
          progress: picked.bsObj.progress ?? 0,
          counts: picked.bsObj.counts || {},
          cloud_writes: picked.bsObj.cloud_writes ?? 0,
          started_at_utc: picked.bsObj.started_at_utc,
          updated_at_utc: picked.bsObj.updated_at_utc,
          standalone_batch: true,
          stages: { match: { status: effStatus } },
        };
      }
    }
  }

  if (!runState) {
    const cur = readJson(path.join(root, 'runs', 'twitter-match-current', 'run-state.json'), null);
    if (cur?.run_id) {
      runId = String(cur.run_id);
      runState = readJson(path.join(root, 'runs', runId, 'run-state.json'), cur);
    }
  }
  if (!runState) {
    const runsDir = path.join(root, 'runs');
    if (fs.existsSync(runsDir)) {
      const candidates = [];
      for (const name of fs.readdirSync(runsDir)) {
        const rs = path.join(runsDir, name, 'run-state.json');
        if (!fs.existsSync(rs)) continue;
        try { candidates.push({ name, rs, mtime: fs.statSync(rs).mtimeMs }); } catch {}
      }
      candidates.sort((a, b) => b.mtime - a.mtime);
      if (candidates[0]) {
        runId = candidates[0].name;
        runState = readJson(candidates[0].rs, null);
      }
    }
  }
  const batchState = (runId && readJson(path.join(root, 'runs', runId, 'batch-state.json'), null))
    || readJson(path.join(root, 'runs', 'twitter-match-current', 'batch-state.json'), null);
  const segProgress = runId
    ? (readJson(path.join(root, 'runs', `${runId}-segments`, 'segments-progress.json'), null)
      || readJson(path.join(root, 'runs', runId, 'segments-progress.json'), null))
    : null;
  const pauseFlagExists = Boolean(lockAlive && runId && fs.existsSync(path.join(root, 'runs', runId, 'pause.flag')));
  return {
    lock_alive: lockAlive,
    lock_pid: lockPid,
    run_id: runId,
    pause_requested: pauseFlagExists,
    run_state: runState,
    batch_state: batchState,
    segments_progress: segProgress,
  };
}

export function readLogTail(root = ROOT, runId = null, fileKey = 'match', tailLines = 120) {
  const safeKey = String(fileKey || 'match').trim().toLowerCase();
  const linesCount = Math.max(10, Math.min(400, Number(tailLines) || 120));
  const safeRunId = (runId && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) && !runId.includes('..')) ? runId : null;
  let target = null;
  const svcMatch = /^svc_(8789|8790|8791|8792|8793)$/.exec(safeKey);
  if (svcMatch) {
    target = path.join(root, 'runs', 'workspace-logs', `${svcMatch[1]}.log`);
  } else if (safeKey === 'vlm') {
    target = path.join(root, 'runs', 'local-vlm-server.log');
  } else if (safeKey === 'batch') {
    const p1Log = safeRunId ? path.join(root, 'runs', safeRunId, 'batch-p1.log') : null;
    const runBatchLog = safeRunId ? path.join(root, 'runs', safeRunId, 'batch.log') : null;
    if (p1Log && fs.existsSync(p1Log)) {
      target = p1Log;
    } else {
      target = (runBatchLog && fs.existsSync(runBatchLog))
        ? runBatchLog
        : path.join(root, 'runs', 'twitter-match-current', 'batch.log');
    }
  } else if (safeRunId) {
    const map = { run: 'run.log', frames: 'frames.log', match: 'match.log', segments: 'segments.log' };
    if (map[safeKey]) {
      target = path.join(root, 'runs', safeRunId, map[safeKey]);
      if (safeKey === 'match' && !fs.existsSync(target)) {
        const p1Log = path.join(root, 'runs', safeRunId, 'batch-p1.log');
        const fallbackBatch = path.join(root, 'runs', safeRunId, 'batch.log');
        if (fs.existsSync(p1Log)) target = p1Log;
        else if (fs.existsSync(fallbackBatch)) target = fallbackBatch;
      }
    }
  }
  if (!target || !fs.existsSync(target)) {
    return { exists: false, file: target ? path.relative(root, target).replaceAll('\\', '/') : null, lines: [] };
  }
  try {
    const stat = fs.statSync(target);
    const maxBytes = 192 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    const fd = fs.openSync(target, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, start);
    } finally {
      fs.closeSync(fd);
    }
    const allLines = buf.toString('utf8').split(/\r?\n/);
    const trimmed = allLines.slice(-linesCount).filter(Boolean);
    return {
      exists: true,
      file: path.relative(root, target).replaceAll('\\', '/'),
      size_bytes: stat.size,
      mtime_utc: stat.mtime.toISOString(),
      lines: trimmed,
    };
  } catch {
    return { exists: false, file: path.relative(root, target).replaceAll('\\', '/'), lines: [] };
  }
}

export function parseLiveProgress(root = ROOT, pipeline = null, vlmStats = null) {
  const pipe = pipeline || resolveActivePipeline(root);
  const runId = pipe.run_id;
  const rs = pipe.run_state || {};
  const stages = rs.stages || {};
  const activeStage = Object.entries(stages).find(([, v]) => v?.status === 'running')?.[0] || null;

  if (activeStage === 'segments' && pipe.segments_progress) {
    const sp = pipe.segments_progress;
    return {
      active_stage: 'segments',
      substage: '合集智能分段与 VLM 复核',
      done: sp.tasks_done ?? 0,
      total: sp.tasks_total ?? 0,
      current_task: sp.current_task || null,
      detail: `${sp.tasks_compilation ?? 0} 合集 · ${sp.segments_done ?? 0} 段`,
      eta_minutes: null,
    };
  }

  const logKey = activeStage === 'frames' ? 'frames' : (activeStage === 'segments' ? 'segments' : 'match');
  const tail = readLogTail(root, runId, logKey, 80);
  const allLines = tail.lines || [];
  let lastSepIdx = -1;
  for (let i = allLines.length - 1; i >= 0; i -= 1) {
    if (/^---\s+\d{4}-\d{2}-\d{2}T/.test(allLines[i])) {
      lastSepIdx = i;
      break;
    }
  }
  const lines = lastSepIdx >= 0 ? allLines.slice(lastSepIdx + 1) : allLines;
  let substage = activeStage ? `阶段 ${activeStage}` : (rs.status === 'complete' ? '已完成' : '等待中');
  let done = null;
  let total = null;
  let currentTask = null;
  let detail = '';

  // 读取 V14 Stage-Major run.sqlite 精确累计进度（VLM 进度 + pending_35b 队列）
  let v14Sql = null;
  if (runId) {
    const sqlPath = path.join(root, 'runs', runId, 'run.sqlite');
    if (fs.existsSync(sqlPath)) {
      try {
        const db = new DatabaseSync(sqlPath, { readOnly: true });
        try {
          const vlmDone = Number(db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE result_json LIKE '%"vlm":%'`).get()?.c || 0);
          const vlmEligible = Number(db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE result_json LIKE '%"candidates": [%' AND result_json NOT LIKE '%"user_locked": true%'`).get()?.c || 0);
          const p35 = Number(db.prepare(`SELECT COUNT(*) AS c FROM pending_35b WHERE status='pending'`).get()?.c || 0);
          v14Sql = { vlmDone, vlmEligible, p35 };
        } finally {
          db.close();
        }
      } catch { /* ignore */ }
    }
  }

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    let m;
    if ((m = line.match(/\[Stage 5 35B\s+(\d+)\/(\d+)\]\s+(TW-\d+)\s+->\s+([^\s]+)\s*(.*)/))) {
      substage = 'Stage 5 (35B-Heretic 空闲终审)';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = `${m[4]} ${m[5]}`.trim();
      break;
    }
    if ((m = line.match(/\[Stage 5 4B\s+(\d+)\/(\d+)\]\s+(TW-\d+)\s+->\s+([^\s]+)\s*(.*)/))) {
      substage = 'Stage 5 (4B VLM 法医初审)';
      done = v14Sql && v14Sql.vlmEligible > 0 ? v14Sql.vlmDone : Number(m[1]);
      total = v14Sql && v14Sql.vlmEligible > 0 ? v14Sql.vlmEligible : Number(m[2]);
      currentTask = m[3];
      const p35Txt = v14Sql ? ` · 35B队列=${v14Sql.p35}` : '';
      detail = `本片 ${m[1]}/${m[2]} · ${m[4]} ${m[5]}${p35Txt}`.trim();
      break;
    }
    if ((m = line.match(/>>>\s*\[Stage 5 \(4B\):.*?\((\d+)\.\.(\d+)\/(\d+)\)\]/))) {
      substage = 'Stage 5 (4B VLM 法医初审)';
      done = v14Sql && v14Sql.vlmEligible > 0 ? v14Sql.vlmDone : Math.max(0, Number(m[1]) - 1);
      total = v14Sql && v14Sql.vlmEligible > 0 ? v14Sql.vlmEligible : Number(m[3]);
      detail = `启动分片 ${m[1]}..${m[2]}/${m[3]}${v14Sql ? ` · 35B队列=${v14Sql.p35}` : ''}`;
      break;
    }
    if ((m = line.match(/\[Stage 4\]\s+Rerank\s+(\d+)\/(\d+)\s+(TW-\d+)\s*(.*)/))) {
      substage = 'Stage 4 Qwen3-VL-Reranker 精排';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = m[4].trim();
      break;
    }
    if ((m = line.match(/\[Stage 2([bc])\]\s+([^\s]+)\s+[^\d]*(\d+)\/(\d+)\s*(.*)/))) {
      substage = m[1] === 'b' ? 'Stage 2b DINOv3 纯背景提取' : 'Stage 2c SigLIP2 纯服饰提取';
      done = Number(m[3]);
      total = Number(m[4]);
      detail = m[5].trim();
      break;
    }
    if ((m = line.match(/\[Stage 1\]\s+掩码进度\s+(\d+)\/(\d+)\s*(.*)/))) {
      substage = 'Stage 1 SegFormer+U2Net 掩码预提取';
      done = Number(m[1]);
      total = Number(m[2]);
      detail = m[3].trim();
      break;
    }
    if ((m = line.match(/\[VLM-35B\s+(\d+)\/(\d+)\]\s+(TW-\d+)\s+->\s+([^\s]+)\s*(.*)/))) {
      substage = '35B-Heretic 终审仲裁';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = `${m[4]} ${m[5]}`.trim();
      break;
    }
    if ((m = line.match(/>>>\s*升级\s*35B-Heretic.*?\((\d+)\s*疑难任务/))) {
      substage = '35B-Heretic 终审仲裁';
      done = 0;
      total = Number(m[1]);
      break;
    }
    if ((m = line.match(/\[VLM\s+(\d+)\/(\d+)\]\s+(TW-\d+)\s+->\s+([^\s]+)\s*(.*)/))) {
      substage = '9B VLM 1v1 取证';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = `${m[4]} ${m[5]}`.trim();
      break;
    }
    if ((m = line.match(/\[Rerank\s+(\d+)\/(\d+)\]\s+(TW-\d+)\s*(.*)/))) {
      substage = 'Phase B Qwen3-VL-Reranker 精排';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = m[4].trim();
      break;
    }
    if ((m = line.match(/^\[(\d+)\/(\d+)\]\s+(TW-\d+)\s+(.*)/))) {
      substage = 'Phase A 多模态召回与几何对齐';
      done = Number(m[1]);
      total = Number(m[2]);
      currentTask = m[3];
      detail = m[4].trim();
      break;
    }
    if (/Phase A\+B/.test(line)) {
      substage = 'Phase A+B 视觉召回与精排';
      if (pipe.batch_state?.counts?.total) {
        done = Number(pipe.batch_state.counts.done || 0);
        total = Number(pipe.batch_state.counts.total || 0);
      }
      break;
    }
  }

  let etaMinutes = null;
  if (pipe.lock_alive && done !== null && total !== null && total > done && vlmStats?.summary) {
    const remaining = total - done;
    let avgSec = null;
    if (substage.includes('35B')) {
      avgSec = vlmStats.summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('35b'))?.avg_latency_s;
    } else if (substage.includes('9B')) {
      avgSec = vlmStats.summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('9b'))?.avg_latency_s;
    }
    if (avgSec && avgSec > 0) {
      etaMinutes = Math.round((remaining * avgSec) / 60);
    }
  }

  return {
    active_stage: activeStage,
    substage,
    done,
    total,
    current_task: currentTask,
    detail,
    eta_minutes: etaMinutes,
    log_mtime_utc: tail.mtime_utc || null,
  };
}

function readUserResolvedTaskIds(root) {
  const resolved = new Set();
  const labelsDir = path.join(root, 'data', 'twitter-match', 'labels');
  if (fs.existsSync(labelsDir)) {
    for (const name of fs.readdirSync(labelsDir)) {
      if (!name.endsWith('.json') || name.endsWith('.segments.json')) continue;
      const saved = readJson(path.join(labelsDir, name), null);
      if (saved?.task_id && saved.label === 'correct' && !saved.pending_label) {
        resolved.add(String(saved.task_id));
      }
    }
  }
  const ignoreDir = path.join(root, 'data', 'twitter-match', 'ignore');
  if (fs.existsSync(ignoreDir)) {
    for (const name of fs.readdirSync(ignoreDir)) {
      if (!name.endsWith('.json')) continue;
      resolved.add(name.replace(/\.json$/i, ''));
    }
  }
  return resolved;
}

export function buildPendingReport(root = ROOT, pipeline = null, vlmStats = null) {
  const pipe = pipeline || resolveActivePipeline(root);
  const rs = pipe.run_state || {};
  const bs = pipe.batch_state || readJson(path.join(root, 'runs', 'twitter-match-current', 'batch-state.json'), null) || {};
  const resData = readJson(path.join(root, 'runs', 'twitter-match-current', 'results.json'), null) || {};
  const userResolved = readUserResolvedTaskIds(root);

  const bsMap = new Map((bs.tasks || []).map(t => [t.task_id, t]));
  const resMap = new Map((resData.tasks || []).map(t => [t.task_id, t]));

  const summary = vlmStats?.summary || [];
  const avg9b = Number(summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('9b'))?.avg_latency_s) || 141;
  const avg35b = Number(summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('35b'))?.avg_latency_s) || 543;
  const perTaskLowSec = Math.round(15 + avg9b * 0.85);
  const perTaskHighSec = Math.round(15 + avg9b * 0.85 + avg35b * 0.45);
  const terminal = new Set(['auto_accept', 'needs_review', 'blocked_no_frames', 'blocked_no_candidates']);

  const toItem = (tid, overrideStage = null) => {
    const bRow = bsMap.get(tid) || {};
    const rRow = resMap.get(tid) || {};
    const stage = overrideStage || bRow.stage || rRow.stage || 'queued';
    return {
      task_id: tid,
      stage,
      stage_text: bRow.stage_text || rRow.stage_text || stage,
      task_name: rRow.task_name || bRow.best_title || '',
      frames: bRow.frames ?? rRow.frame_count ?? 0,
      candidates: bRow.candidates ?? (Array.isArray(rRow.candidates) ? rRow.candidates.length : 0),
      compilation: Boolean(rRow.compilation),
      updated_at_utc: bRow.updated_at_utc || rRow.updated_at_utc || null,
      est_sec_low: perTaskLowSec,
      est_sec_high: perTaskHighSec,
    };
  };

  const targetIds = Array.isArray(rs.target_tasks) && rs.target_tasks.length
    ? rs.target_tasks
    : (bs.tasks || []).filter(t => !terminal.has(t.stage)).map(t => t.task_id);

  const batchItems = [];
  for (const tid of targetIds) {
    const bRow = bsMap.get(tid);
    const st = bRow?.stage || 'queued';
    if (!terminal.has(st)) {
      batchItems.push(toItem(tid, st));
    }
  }
  batchItems.sort((a, b) => {
    const aRun = a.stage !== 'queued' ? 0 : 1;
    const bRun = b.stage !== 'queued' ? 0 : 1;
    return aRun - bRun || a.task_id.localeCompare(b.task_id);
  });

  const queuedRunning = [];
  const oldRerun = [];
  const blocked = [];
  const reviewAll = [];

  const envCutoff = String(process.env.TASK_MONITOR_OLD_RERUN_BEFORE || '').trim();
  const baseTs = resData.generated_at_utc && Number.isFinite(Date.parse(resData.generated_at_utc))
    ? Date.parse(resData.generated_at_utc)
    : Date.now();
  const oldRerunCutoff = envCutoff || new Date(baseTs - 7 * 86400000).toISOString().slice(0, 10);

  for (const rRow of resData.tasks || []) {
    const tid = rRow.task_id;
    const bRow = bsMap.get(tid) || {};
    const st = bRow.stage || rRow.stage;
    if (!terminal.has(st)) {
      queuedRunning.push(toItem(tid, st));
    } else if (st === 'blocked_no_frames') {
      blocked.push(toItem(tid, st));
    } else if (st === 'needs_review' && !rRow.user_locked && !userResolved.has(tid)) {
      const item = toItem(tid, st);
      reviewAll.push(item);
      const upd = String(rRow.updated_at_utc || '');
      if (!upd || upd < oldRerunCutoff) {
        oldRerun.push(item);
      }
    }
  }

  const sumEta = count => ({
    min_low: Math.round((count * perTaskLowSec) / 60),
    min_high: Math.round((count * perTaskHighSec) / 60),
  });

  const batchEta = sumEta(batchItems.length);
  const oldEta = sumEta(oldRerun.length);
  const allWorkCount = batchItems.length + oldRerun.filter(x => !batchItems.some(b => b.task_id === x.task_id)).length;
  const totalEta = sumEta(allWorkCount);

  return {
    generated_at_utc: new Date().toISOString(),
    model_rates: { avg_9b_sec: Math.round(avg9b), avg_35b_sec: Math.round(avg35b), per_task_low_sec: perTaskLowSec, per_task_high_sec: perTaskHighSec },
    current_batch: {
      run_id: pipe.run_id,
      total_targets: targetIds.length,
      done: Math.max(0, targetIds.length - batchItems.length),
      remaining: batchItems.length,
      eta_min_low: batchEta.min_low,
      eta_min_high: batchEta.min_high,
      items: batchItems,
    },
    global_pending: {
      queued_or_running: queuedRunning,
      old_rerun: oldRerun,
      blocked,
      review_all: reviewAll,
      totals: {
        queued_count: queuedRunning.length,
        old_rerun_count: oldRerun.length,
        blocked_count: blocked.length,
        review_count: reviewAll.length,
        old_eta_min_low: oldEta.min_low,
        old_eta_min_high: oldEta.min_high,
        all_work_count: allWorkCount,
        total_eta_min_low: totalEta.min_low,
        total_eta_min_high: totalEta.min_high,
      },
    },
  };
}

export function readResultsSummary(root = ROOT) {
  const file = path.join(root, 'runs', 'twitter-match-current', 'results.json');
  const data = readJson(file, null);
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  if (!tasks.length) return null;
  const stages = { auto_accept: 0, needs_review: 0, blocked_no_frames: 0, other: 0 };
  let compilation = 0;
  let segments = 0;
  let vlmEscalated = 0;
  let userLocked = 0;
  for (const t of tasks) {
    const st = t.stage;
    if (st === 'auto_accept') stages.auto_accept += 1;
    else if (st === 'needs_review') stages.needs_review += 1;
    else if (st === 'blocked_no_frames') stages.blocked_no_frames += 1;
    else stages.other += 1;
    if (t.compilation) {
      compilation += 1;
      segments += Array.isArray(t.segments) ? t.segments.length : 0;
    }
    if (t.vlm_escalated) vlmEscalated += 1;
    if (t.user_locked) userLocked += 1;
  }
  return {
    total: tasks.length,
    stages,
    compilation,
    segments,
    vlm_escalated: vlmEscalated,
    user_locked: userLocked,
    generated_at_utc: data?.generated_at_utc || null,
  };
}

function queryVlmCacheStatsNative(root = ROOT) {
  const dbPath = path.join(root, 'state', 'vlm-cache', 'vlm_cache.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  let conn = null;
  try {
    conn = new DatabaseSync(dbPath, { readOnly: true });
    conn.exec('PRAGMA busy_timeout = 1500; PRAGMA query_only = ON;');
    const summaryRows = conn.prepare(`
      SELECT cache_kind, model, COUNT(*) AS cnt,
             ROUND(AVG(CASE WHEN latency_s > 0 THEN latency_s END), 1) AS avg_lat,
             MAX(created_at_utc) AS last_at
      FROM vlm_cache
      GROUP BY cache_kind, model
      ORDER BY MAX(created_at_utc) DESC
    `).all();
    const recentRows = conn.prepare(`
      SELECT cache_kind, model, ROUND(latency_s, 1) AS lat, created_at_utc, result_json
      FROM vlm_cache
      WHERE cache_kind IN ('candidate_judge_pairwise','boundary_split')
      ORDER BY created_at_utc DESC
      LIMIT 8
    `).all();
    return {
      summary: summaryRows.map(r => ({
        cache_kind: r.cache_kind,
        model: r.model,
        count: Number(r.cnt || 0),
        avg_latency_s: r.avg_lat != null ? Number(r.avg_lat) : null,
        last_at: r.last_at || null,
      })),
      recent: recentRows.map(r => {
        let verdict = null;
        try { verdict = JSON.parse(r.result_json || '{}')?.verdict ?? null; } catch {}
        return {
          cache_kind: r.cache_kind,
          model: r.model,
          latency_s: r.lat != null ? Number(r.lat) : null,
          created_at_utc: r.created_at_utc || null,
          verdict,
        };
      }),
    };
  } catch {
    return null;
  } finally {
    try { conn?.close(); } catch {}
  }
}

export class TelemetrySampler {
  constructor({ root = ROOT, historyLimit = 450, sampleIntervalMs = 2000, enableSystemProbes = true } = {}) {
    this.root = root;
    this.historyLimit = historyLimit;
    this.sampleIntervalMs = sampleIntervalMs;
    this.enableSystemProbes = enableSystemProbes;
    this.history = [];
    this.latestProcesses = [];
    this.probeWarning = null;
    this.vlmStats = null;
    this.lastVlmQueryAt = 0;
    this.resultsSummaryCache = { mtimeMs: 0, data: null };
    this.lastCpu = cpuSnapshot();
    this.tickCount = 0;
    this.timer = null;
    this.sampling = false;
  }

  getResultsSummaryCached() {
    const file = path.join(this.root, 'runs', 'twitter-match-current', 'results.json');
    try {
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (mtimeMs !== this.resultsSummaryCache.mtimeMs || !this.resultsSummaryCache.data) {
        this.resultsSummaryCache = { mtimeMs, data: readResultsSummary(this.root) };
      }
      return this.resultsSummaryCache.data;
    } catch {
      return null;
    }
  }

  async sampleOnce() {
    if (this.sampling) return this.history[this.history.length - 1] || null;
    this.sampling = true;
    try {
      const nowCpu = cpuSnapshot();
      const totalDiff = Math.max(1, nowCpu.total - this.lastCpu.total);
      const idleDiff = Math.max(0, nowCpu.idle - this.lastCpu.idle);
      const cpuPct = Math.round(((totalDiff - idleDiff) / totalDiff) * 1000) / 10;
      this.lastCpu = nowCpu;

      const totalMemGb = Math.round((os.totalmem() / (1024 ** 3)) * 100) / 100;
      const freeMemGb = Math.round((os.freemem() / (1024 ** 3)) * 100) / 100;
      const usedMemGb = Math.round((totalMemGb - freeMemGb) * 100) / 100;
      const ramPct = totalMemGb > 0 ? Math.round((usedMemGb / totalMemGb) * 1000) / 10 : 0;

      let gpu = null;
      let winStats = { processes: this.latestProcesses, igpu_pct: null, warning: null };
      const warnings = [];
      if (this.enableSystemProbes) {
        const shouldPollWin = this.tickCount % 2 === 0;
        const [gpuRes, winRes] = await Promise.all([
          sampleNvidiaGpu(),
          shouldPollWin ? sampleWinProcessesAndIgpu() : Promise.resolve(null),
        ]);
        gpu = gpuRes?.gpu || null;
        if (gpuRes?.warning) warnings.push(gpuRes.warning);
        if (winRes) {
          this.latestProcesses = winRes.processes;
          winStats = winRes;
          if (winRes.warning) warnings.push(winRes.warning);
        }
        const nowMs = Date.now();
        if (nowMs - this.lastVlmQueryAt > 15000) {
          this.lastVlmQueryAt = nowMs;
          const vStats = queryVlmCacheStatsNative(this.root);
          if (vStats) this.vlmStats = vStats;
        }
      }
      this.probeWarning = warnings.length ? warnings.join('；') : null;
      this.tickCount += 1;

      const point = {
        ts: new Date().toISOString(),
        cpu_pct: cpuPct,
        cpu_cores: nowCpu.cores,
        ram_used_gb: usedMemGb,
        ram_free_gb: freeMemGb,
        ram_total_gb: totalMemGb,
        ram_pct: ramPct,
        dgpu_pct: gpu?.gpu_util_pct ?? null,
        dgpu_name: gpu?.name ?? null,
        vram_used_gb: gpu?.vram_used_mb != null ? Math.round((gpu.vram_used_mb / 1024) * 100) / 100 : null,
        vram_total_gb: gpu?.vram_total_mb != null ? Math.round((gpu.vram_total_mb / 1024) * 100) / 100 : null,
        vram_pct: (gpu?.vram_used_mb != null && gpu?.vram_total_mb) ? Math.round((gpu.vram_used_mb / gpu.vram_total_mb) * 1000) / 10 : null,
        dgpu_temp_c: gpu?.temp_c ?? null,
        dgpu_power_w: gpu?.power_w ?? null,
        igpu_pct: winStats.igpu_pct,
      };
      this.history.push(point);
      if (this.history.length > this.historyLimit) {
        this.history.splice(0, this.history.length - this.historyLimit);
      }
      return point;
    } finally {
      this.sampling = false;
    }
  }

  start() {
    if (this.timer) return;
    void this.sampleOnce();
    this.timer = setInterval(() => { void this.sampleOnce(); }, this.sampleIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

function serveMonitorStatic(pathname, res) {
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

export async function startTaskMonitorServer({
  root = ROOT,
  port = 8793,
  host = '127.0.0.1',
  enableSystemProbes = true,
  sampleIntervalMs = 2000,
} = {}) {
  const sampler = new TelemetrySampler({ root, enableSystemProbes, sampleIntervalMs });
  sampler.start();
  const gnvitopPort = Number(process.env.GNVITOP_PORT || '8794');
  let gnvitopChild = null;
  const gnvitopSshCfg = path.join(root, 'state', 'gnvitop-ssh.config');
  const getGnvitopStatus = async () => {
    const bin = resolveGnvitopBin(root);
    const running = await pingLocalPort(gnvitopPort, '/', 400).catch(() => false);
    return {
      installed: Boolean(bin),
      running,
      port: gnvitopPort,
      url: `http://127.0.0.1:${gnvitopPort}/`,
      ssh_config: path.relative(root, gnvitopSshCfg).replaceAll('\\', '/'),
    };
  };
  let pendingCache = { key: '', ts: 0, data: null };
  const statSig = p => {
    try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; } catch { return '0'; }
  };
  const dirContentSig = dirPath => {
    try {
      const entries = fs.readdirSync(dirPath);
      let maxMtime = 0;
      let totalSize = 0;
      let count = 0;
      for (const name of entries) {
        if (!name.endsWith('.json')) continue;
        try {
          const st = fs.statSync(path.join(dirPath, name));
          count += 1;
          totalSize += st.size;
          if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        } catch { /* ignore */ }
      }
      return `${count}:${maxMtime}:${totalSize}`;
    } catch { return '0'; }
  };
  const getPendingCached = pipe => {
    const runId = pipe?.run_id || '';
    const nowMs = Date.now();
    const key = [
      runId,
      statSig(path.join(root, 'runs', 'twitter-match-current', 'results.json')),
      statSig(path.join(root, 'runs', 'twitter-match-current', 'batch-state.json')),
      runId ? statSig(path.join(root, 'runs', runId, 'run-state.json')) : '0',
      dirContentSig(path.join(root, 'data', 'twitter-match', 'labels')),
    ].join('|');
    if (pendingCache.key === key && pendingCache.data && (nowMs - pendingCache.ts) < 5000) return pendingCache.data;
    const data = buildPendingReport(root, pipe, sampler.vlmStats);
    pendingCache = { key, ts: nowMs, data };
    return data;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (handleUiPrefsRequest(root, req, res, url.pathname, { port: server.address()?.port || port })) return;
    if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname.startsWith('/shared/'))) {
      if (serveSharedAsset(root, url.pathname, res)) return;
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, { ok: true, service: 'task-monitor', port: server.address()?.port || port });
    }
    if (req.method === 'GET' && url.pathname === '/api/services-status') {
      const services = await checkServicesStatus([8790, 8791, 8792, 8793]);
      return json(res, 200, { ok: true, services });
    }
    if (req.method === 'GET' && url.pathname === '/api/gnvitop/status') {
      return json(res, 200, { ok: true, ...(await getGnvitopStatus()) });
    }
    if (req.method === 'POST' && url.pathname === '/api/gnvitop/start') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const bin = resolveGnvitopBin(root);
      if (!bin) return json(res, 404, { ok: false, error: 'GNVITOP_NOT_INSTALLED' });
      const alreadyUp = await pingLocalPort(gnvitopPort, '/', 400).catch(() => false);
      if (!alreadyUp) {
        fs.mkdirSync(path.dirname(gnvitopSshCfg), { recursive: true });
        if (!fs.existsSync(gnvitopSshCfg)) {
          fs.writeFileSync(gnvitopSshCfg, '# Managed by 8793 task-monitor\n');
        }
        gnvitopChild = spawn(bin, ['--host', '127.0.0.1', '-p', String(gnvitopPort), '--no-browser', '--ssh-config', gnvitopSshCfg], {
          cwd: root,
          windowsHide: true,
          stdio: 'ignore',
        });
        gnvitopChild.unref?.();
        for (let i = 0; i < 10; i += 1) {
          await new Promise(r => setTimeout(r, 250));
          if (await pingLocalPort(gnvitopPort, '/', 300).catch(() => false)) break;
        }
      }
      return json(res, 200, { ok: true, ...(await getGnvitopStatus()) });
    }
    if (req.method === 'GET' && url.pathname === '/api/telemetry') {
      if (!sampler.history.length) await sampler.sampleOnce();
      const cloudSession = readJson(path.join(root, 'state', 'colab-session.json'), null);
      const vllmMetricsUrl = process.env.COLAB_VLLM_METRICS_URL || (cloudSession?.active ? 'http://127.0.0.1:8000/metrics' : '');
      const [services, shellUp, gnvitopSt, vllmMetrics] = await Promise.all([
        checkServicesStatus([8790, 8791, 8792, 8793]).catch(() => ({})),
        pingLocalPort(8789, '/api/health', 800).catch(() => false),
        getGnvitopStatus().catch(() => ({ installed: false, running: false, port: gnvitopPort, url: `http://127.0.0.1:${gnvitopPort}/` })),
        enableSystemProbes && vllmMetricsUrl ? probeVllmMetrics(vllmMetricsUrl).catch(() => null) : Promise.resolve(null),
      ]);
      const pipeline = resolveActivePipeline(root);
      const liveProgress = parseLiveProgress(root, pipeline, sampler.vlmStats);
      const since = url.searchParams.get('since') || '';
      const historyOut = since
        ? sampler.history.filter(pt => pt?.ts && pt.ts > since)
        : sampler.history;
      return sendJsonCompressed(req, res, 200, {
        ok: true,
        now_utc: new Date().toISOString(),
        latest: sampler.history[sampler.history.length - 1] || null,
        history: historyOut,
        incremental: Boolean(since),
        processes: sampler.latestProcesses,
        probe_warning: sampler.probeWarning,
        pipeline,
        live_progress: liveProgress,
        results_summary: sampler.getResultsSummaryCached(),
        vlm_stats: sampler.vlmStats,
        profile: readRuntimeProfile(root),
        presets: PROFILE_PRESETS,
        services: { ...services, 8789: shellUp },
        cloud_gpu: cloudSession,
        vllm_metrics: vllmMetrics,
        gnvitop: gnvitopSt,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const pipe = resolveActivePipeline(root);
      const runId = url.searchParams.get('run_id') || pipe.run_id;
      const fileKey = url.searchParams.get('file') || 'match';
      const tail = url.searchParams.get('tail') || '200';
      return json(res, 200, { ok: true, ...readLogTail(root, runId, fileKey, tail) });
    }
    if (req.method === 'GET' && url.pathname === '/api/pending') {
      const pipe = resolveActivePipeline(root);
      return json(res, 200, { ok: true, ...getPendingCached(pipe) });
    }
    if (req.method === 'POST' && url.pathname === '/api/ensure-services') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const body = await readBody(req).catch(() => ({}));
      const targets = Array.isArray(body?.targets) && body.targets.length ? body.targets : [8790, 8791, 8792, 8793];
      const services = await ensureWorkspaceServices({ root, targets });
      return json(res, 200, { ok: true, services });
    }
    if (req.method === 'POST' && url.pathname === '/api/restart-service') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const body = await readBody(req).catch(() => ({}));
      const result = await restartWorkspaceService({ root, port: Number(body?.port) });
      return json(res, result.ok ? 200 : 500, result);
    }
    if (req.method === 'POST' && url.pathname === '/api/profile') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const body = await readBody(req);
      const next = writeRuntimeProfile(root, { profile: body?.profile, overrides: body?.overrides });
      return json(res, 200, { ok: true, profile: next });
    }
    if (req.method === 'POST' && url.pathname === '/api/pause') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const pipe = resolveActivePipeline(root);
      const runId = pipe.run_id;
      if (!runId) return json(res, 400, { ok: false, error: 'NO_RUN' });
      const flagPath = path.join(root, 'runs', runId, 'pause.flag');
      fs.mkdirSync(path.dirname(flagPath), { recursive: true });
      fs.writeFileSync(flagPath, `${JSON.stringify({ requested_at_utc: new Date().toISOString(), source: 'task-monitor' })}\n`);
      return json(res, 200, { ok: true, run_id: runId, when: 'task_or_stage_boundary' });
    }
    if (req.method === 'POST' && url.pathname === '/api/resume') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const pipe = resolveActivePipeline(root);
      if (pipe.lock_alive) return json(res, 409, { ok: false, error: 'RUN_LOCK_BUSY', pid: pipe.lock_pid });
      const runId = pipe.run_id;
      if (!runId) return json(res, 400, { ok: false, error: 'NO_RUN' });
      const runDir = path.join(root, 'runs', runId);
      fs.mkdirSync(runDir, { recursive: true });
      fs.rmSync(path.join(runDir, 'pause.flag'), { force: true });
      const rs = pipe.run_state || {};
      const isStandaloneBatch = Boolean(rs.standalone_batch || (!fs.existsSync(path.join(runDir, 'run-state.json')) && fs.existsSync(path.join(runDir, 'batch-state.json'))));
      if (isStandaloneBatch) {
        const pyExe = path.join(root, '.venv-vision', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        const useStageMajor = runId.startsWith('v14') || fs.existsSync(path.join(runDir, 'run.sqlite'));
        const bArgs = useStageMajor
          ? ['-u', path.join(root, 'scripts', 'v14_stage_pipeline.py'), '--run-id', runId, '--chunk-size', '25']
          : [path.join(root, 'scripts', 'twitter-match-batch.py'), '--run-id', runId, '--out-dir', path.join('runs', runId), '--engine', 'v13'];
        if (useStageMajor && Number(pipe.batch_state?.counts?.queued || 0) === 0 && Number(pipe.batch_state?.counts?.done || 0) > 0) {
          bArgs.push('--skip-precompute', '--skip-score', '--no-rerank');
        }
        const logFile = path.join(runDir, useStageMajor ? 'batch-p1.log' : 'batch.log');
        const bLogFd = fs.openSync(logFile, 'a');
        let bChild;
        try {
          bChild = spawn(pyExe, bArgs, {
            cwd: root,
            detached: true,
            windowsHide: true,
            stdio: ['ignore', bLogFd, bLogFd],
            env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          });
        } finally {
          fs.closeSync(bLogFd);
        }
        try {
          fs.writeFileSync(path.join(runDir, '.batch.lock'), JSON.stringify({
            pid: bChild.pid, run_id: runId, started_at_utc: new Date().toISOString(), mode: useStageMajor ? 'v14_stage_major_wal' : 'legacy',
          }));
        } catch { /* ignore */ }
        bChild.unref();
        return json(res, 200, { ok: true, run_id: runId, resumed: true, stages: [useStageMajor ? 'v14_stage_major' : 'match'], pid: bChild.pid });
      }
      const stageEntries = Object.entries(rs.stages || {});
      const pendingStages = stageEntries.filter(([, v]) => v?.status !== 'complete').map(([k]) => k);
      let stages = pendingStages.length
        ? pendingStages
        : (stageEntries.length ? stageEntries.map(([k]) => k) : ['frames', 'match', 'segments']);
      if (stages.includes('ingest') && !stages.includes('scan') && !fs.existsSync(path.join(runDir, 'scan', 'checkpoint.json'))) {
        stages = ['scan', ...stages];
      }
      const args = [path.join(root, 'scripts', 'twitter-workbench-run.mjs'), '--run-id', runId, '--stages', stages.join(','), '--resume'];
      if (Array.isArray(rs.target_tasks) && rs.target_tasks.length) {
        args.push('--tasks', rs.target_tasks.join(','));
      }
      const logFd = fs.openSync(path.join(runDir, 'run.log'), 'a');
      let child;
      try {
        child = spawn(process.execPath, args, { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
      } finally {
        fs.closeSync(logFd);
      }
      const earlyExit = await new Promise(resolve => {
        let settled = false;
        const done = info => { if (!settled) { settled = true; clearTimeout(timer); resolve(info); } };
        const timer = setTimeout(() => done(null), 350);
        child.once('error', err => done({ error: err?.code || String(err?.message || err) }));
        child.once('exit', (code, signal) => {
          if (code === 0) done(null);
          else done({ code, signal });
        });
      });
      if (earlyExit) {
        const latestState = readJson(path.join(runDir, 'run-state.json'), null);
        const errCode = earlyExit.error
          || latestState?.error?.code
          || latestState?.error?.message
          || `RUNNER_EXITED_${earlyExit.code ?? earlyExit.signal ?? 'UNKNOWN'}`;
        return json(res, 500, { ok: false, error: errCode, run_id: runId, stages });
      }
      child.unref();
      return json(res, 200, { ok: true, run_id: runId, resumed: true, stages, pid: child.pid });
    }
    if (req.method === 'GET' && serveMonitorStatic(url.pathname, res)) {
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('close', () => {
    sampler.stop();
    try { gnvitopChild?.kill(); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return { server, sampler, address: `http://${host}:${server.address().port}` };
}
