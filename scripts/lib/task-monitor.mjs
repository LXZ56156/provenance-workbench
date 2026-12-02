import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PROFILE_PRESETS, readRuntimeProfile, writeRuntimeProfile } from './runtime-profile.mjs';
import { checkServicesStatus, ensureWorkspaceServices, handleUiPrefsRequest, serveSharedAsset } from './workspace-services.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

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
    if (!line) return null;
    const parts = line.split(',').map(s => s.trim());
    const num = i => {
      const v = Number(parts[i]);
      return Number.isFinite(v) ? v : null;
    };
    return {
      name: parts[0] || 'NVIDIA GPU',
      gpu_util_pct: num(1),
      mem_util_pct: num(2),
      vram_used_mb: num(3),
      vram_total_mb: num(4),
      temp_c: num(5),
      power_w: num(6),
    };
  } catch {
    return null;
  }
}

async function sampleWinProcessesAndIgpu() {
  if (process.platform !== 'win32') return { processes: [], igpu_pct: null };
  const psScript = [
    "$names = @('node','python','llama-server','ffmpeg');",
    "$procs = Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName } | Select-Object Id,ProcessName,@{N='MemMB';E={[math]::Round($_.WorkingSet64/1MB,1)}},@{N='CpuSec';E={[math]::Round(($_.CPU -as [double]),1)}},PriorityClass;",
    "$igpu = $null;",
    "try { $samples = (Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage','\\GPU Engine(*engtype_VideoDecode)\\Utilization Percentage' -ErrorAction Stop).CounterSamples; $igpu = [math]::Round(($samples | Measure-Object CookedValue -Sum).Sum, 1) } catch { $igpu = $null };",
    "@{ processes = @($procs); igpu_pct = $igpu } | ConvertTo-Json -Compress -Depth 3",
  ].join(' ');
  try {
    const { stdout } = await execFileAsync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      timeout: 3200,
      windowsHide: true,
    });
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    const list = Array.isArray(parsed.processes) ? parsed.processes : (parsed.processes ? [parsed.processes] : []);
    return {
      processes: list.map(p => ({
        pid: Number(p.Id || 0),
        name: String(p.ProcessName || ''),
        mem_mb: Number(p.MemMB || 0),
        cpu_s: Number(p.CpuSec || 0),
        priority: String(p.PriorityClass || ''),
      })).sort((a, b) => b.mem_mb - a.mem_mb).slice(0, 16),
      igpu_pct: parsed.igpu_pct !== null && parsed.igpu_pct !== undefined && Number.isFinite(Number(parsed.igpu_pct))
        ? Math.min(100, Math.max(0, Number(parsed.igpu_pct)))
        : null,
    };
  } catch {
    return { processes: [], igpu_pct: null };
  }
}

export function resolveActivePipeline(root = ROOT) {
  const lock = readJson(path.join(root, 'runs', '.twitter-workbench-run.lock'), null);
  const lockAlive = Boolean(lock?.pid && processAlive(Number(lock.pid)));
  let runId = lockAlive && lock?.run_id ? String(lock.run_id) : null;
  let runState = runId ? readJson(path.join(root, 'runs', runId, 'run-state.json'), null) : null;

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
  const batchState = readJson(path.join(root, 'runs', 'twitter-match-current', 'batch-state.json'), null);
  const segProgress = runId ? readJson(path.join(root, 'runs', `${runId}-segments`, 'segments-progress.json'), null) : null;
  const pauseFlagExists = Boolean(runId && fs.existsSync(path.join(root, 'runs', runId, 'pause.flag')));
  return {
    lock_alive: lockAlive,
    lock_pid: lockAlive ? Number(lock.pid) : null,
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
  let target = null;
  if (safeKey === 'vlm') {
    target = path.join(root, 'runs', 'local-vlm-server.log');
  } else if (safeKey === 'batch') {
    target = path.join(root, 'runs', 'twitter-match-current', 'batch.log');
  } else if (runId && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) && !runId.includes('..')) {
    const map = { run: 'run.log', frames: 'frames.log', match: 'match.log', segments: 'segments.log' };
    if (map[safeKey]) target = path.join(root, 'runs', runId, map[safeKey]);
  }
  if (!target || !fs.existsSync(target)) return { exists: false, file: target ? path.relative(root, target).replaceAll('\\', '/') : null, lines: [] };
  try {
    const stat = fs.statSync(target);
    const maxBytes = 192 * 1024;
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(target, 'r');
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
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
  const lines = tail.lines || [];
  let substage = activeStage ? `阶段 ${activeStage}` : (rs.status === 'complete' ? '已完成' : '等待中');
  let done = null;
  let total = null;
  let currentTask = null;
  let detail = '';

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    let m;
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

export function buildPendingReport(root = ROOT, pipeline = null, vlmStats = null) {
  const pipe = pipeline || resolveActivePipeline(root);
  const rs = pipe.run_state || {};
  const bs = pipe.batch_state || readJson(path.join(root, 'runs', 'twitter-match-current', 'batch-state.json'), null) || {};
  const resData = readJson(path.join(root, 'runs', 'twitter-match-current', 'results.json'), null) || {};

  const bsMap = new Map((bs.tasks || []).map(t => [t.task_id, t]));
  const resMap = new Map((resData.tasks || []).map(t => [t.task_id, t]));

  const summary = vlmStats?.summary || [];
  const avg9b = Number(summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('9b'))?.avg_latency_s) || 141;
  const avg35b = Number(summary.find(s => s.cache_kind === 'candidate_judge_pairwise' && String(s.model).includes('35b'))?.avg_latency_s) || 543;
  // 每条匹配任务实测估算：低估 = Phase A/B (~15s) + 9B 均值 * 0.85；高估 = 再叠加约 45% 概率升级 35B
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

  for (const rRow of resData.tasks || []) {
    const tid = rRow.task_id;
    const bRow = bsMap.get(tid) || {};
    const st = bRow.stage || rRow.stage;
    if (!terminal.has(st)) {
      queuedRunning.push(toItem(tid, st));
    } else if (st === 'blocked_no_frames') {
      blocked.push(toItem(tid, st));
    } else if (st === 'needs_review' && !rRow.user_locked) {
      const item = toItem(tid, st);
      reviewAll.push(item);
      const upd = String(rRow.updated_at_utc || '');
      if (!upd || upd < '2026-11-29') {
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

async function queryVlmCacheStats(root = ROOT) {
  const dbPath = path.join(root, 'state', 'vlm-cache', 'vlm_cache.sqlite');
  if (!fs.existsSync(dbPath)) return null;
  const venvPy = path.join(root, '.venv-vision', 'Scripts', 'python.exe');
  const pyExe = fs.existsSync(venvPy) ? venvPy : 'python';
  const pyCode = [
    'import json, sqlite3, sys',
    'db = sys.argv[1]',
    'conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1.5)',
    'summary = [{"cache_kind": r[0], "model": r[1], "count": r[2], "avg_latency_s": r[3], "last_at": r[4]} for r in conn.execute("SELECT cache_kind, model, COUNT(*), ROUND(AVG(CASE WHEN latency_s > 0 THEN latency_s END), 1), MAX(created_at_utc) FROM vlm_cache GROUP BY cache_kind, model ORDER BY MAX(created_at_utc) DESC").fetchall()]',
    'recent = []',
    'for r in conn.execute("SELECT cache_kind, model, ROUND(latency_s, 1), created_at_utc, result_json FROM vlm_cache WHERE cache_kind IN (\'candidate_judge_pairwise\',\'boundary_split\') ORDER BY created_at_utc DESC LIMIT 8").fetchall():',
    '    verdict = None',
    '    try: verdict = json.loads(r[4]).get("verdict")',
    '    except Exception: pass',
    '    recent.append({"cache_kind": r[0], "model": r[1], "latency_s": r[2], "created_at_utc": r[3], "verdict": verdict})',
    'print(json.dumps({"summary": summary, "recent": recent}, ensure_ascii=False))',
  ].join('\n');
  try {
    const { stdout } = await execFileAsync(pyExe, ['-c', pyCode, dbPath], { timeout: 2500, windowsHide: true });
    return JSON.parse(String(stdout || '{}').trim() || 'null');
  } catch {
    return null;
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
      let winStats = { processes: this.latestProcesses, igpu_pct: null };
      if (this.enableSystemProbes) {
        const shouldPollWin = this.tickCount % 2 === 0;
        const [gpuRes, winRes] = await Promise.all([
          sampleNvidiaGpu(),
          shouldPollWin ? sampleWinProcessesAndIgpu() : Promise.resolve(null),
        ]);
        gpu = gpuRes;
        if (winRes) {
          this.latestProcesses = winRes.processes;
          winStats = winRes;
        }
        const nowMs = Date.now();
        if (nowMs - this.lastVlmQueryAt > 15000) {
          this.lastVlmQueryAt = nowMs;
          const vStats = await queryVlmCacheStats(this.root);
          if (vStats) this.vlmStats = vStats;
        }
      }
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

function renderHtml() {
  return `<!doctype html>
<html lang="zh-CN" data-app="8793">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>PikPak 任务与资源监视工作台</title>
<link rel="icon" href="/favicon.ico" />
<link rel="stylesheet" href="/shared/ui-kit.css" />
<style>
  :root{--tm-card:var(--l2-surface,#151b23);--tm-card2:var(--l3-elevated,#1c2430);--tm-line:var(--hairline,rgba(255,255,255,.1));--tm-text:var(--ink,#e6edf3);--tm-muted:var(--muted,#8b949e);--tm-ok:var(--ok,#3fb950);--tm-warn:var(--warn,#d29922);--tm-err:var(--bad,#f85149);--tm-purple:#bc8cff;--chart-bg:rgba(0,0,0,.22);--code-bg:var(--l0-well,#090d13)}
  :root[data-theme="light"]{--tm-purple:#7c3aed;--chart-bg:rgba(15,23,42,.04);--code-bg:var(--l0-well,#eef2f7)}
  *{box-sizing:border-box}
  body{margin:0;color:var(--tm-text);font-size:13.5px;font-variant-numeric:tabular-nums}
  .wrap{max-width:1480px;margin:0 auto;padding:14px 18px;display:flex;flex-direction:column;gap:12px}
  .ctrl-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:var(--tm-card);border:1px solid var(--tm-line);border-radius:12px;padding:12px 16px}
  .run-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .badge{padding:3px 9px;border-radius:999px;font-size:12px;font-weight:600;background:var(--tm-card2);border:1px solid var(--tm-line)}
  .badge.running{color:var(--tm-ok);border-color:color-mix(in srgb,var(--tm-ok) 45%,transparent)}
  .badge.paused{color:var(--tm-warn);border-color:color-mix(in srgb,var(--tm-warn) 50%,transparent)}
  .badge.complete{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,transparent)}
  .badge.error{color:var(--tm-err);border-color:color-mix(in srgb,var(--tm-err) 45%,transparent)}
  .controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .seg-group{display:inline-flex;background:var(--l0-well,rgba(0,0,0,.2));border:1px solid var(--tm-line);border-radius:9px;padding:3px;gap:3px}
  .seg-btn{border:0;background:transparent;color:var(--tm-muted);padding:5px 11px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600}
  .seg-btn.active{background:var(--accent);color:#08120e}
  :root[data-theme="light"] .seg-btn.active{color:#fff}
  .btn{border:1px solid var(--tm-line);background:var(--tm-card2);color:var(--tm-text);padding:6px 12px;border-radius:8px;cursor:pointer;font-weight:600;font-size:12px}
  .btn:hover{border-color:var(--accent)}
  .btn.warn{border-color:color-mix(in srgb,var(--tm-warn) 60%,transparent);color:var(--tm-warn)}
  .btn.ok{border-color:color-mix(in srgb,var(--tm-ok) 60%,transparent);color:var(--tm-ok)}
  .btn:disabled{opacity:.45;cursor:not-allowed}
  .tune-drawer{background:var(--tm-card);border:1px solid var(--tm-line);border-radius:12px;padding:12px 16px;display:none;flex-wrap:wrap;gap:14px;align-items:end}
  .tune-drawer.open{display:flex}
  .field{display:flex;flex-direction:column;gap:4px;font-size:12px}
  .field input{width:96px;padding:5px 8px;border-radius:6px;border:1px solid var(--tm-line);background:var(--l0-well,rgba(0,0,0,.2));color:var(--tm-text);font-size:12px}
  .live-banner{display:grid;grid-template-columns:1.3fr 1fr;gap:12px}
  @media(max-width:1024px){.live-banner{grid-template-columns:1fr}}
  .card{background:var(--tm-card);border:1px solid var(--tm-line);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
  .card-title{font-size:12px;color:var(--tm-muted);font-weight:600}
  .card-val{font-size:21px;font-weight:700;letter-spacing:-.02em}
  .card-sub{font-size:12px;color:var(--tm-muted)}
  .grid-4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
  .grid-2{display:grid;grid-template-columns:1fr 1.2fr;gap:12px}
  @media(max-width:1180px){.grid-4{grid-template-columns:repeat(2,minmax(0,1fr))}.grid-2{grid-template-columns:1fr}}
  @media(max-width:640px){.grid-4{grid-template-columns:1fr}}
  .chart-wrap{position:relative}
  svg.spark{width:100%;height:88px;display:block;background:var(--chart-bg);border-radius:8px;cursor:crosshair}
  .tip{position:fixed;pointer-events:none;background:var(--tm-card);border:1px solid var(--accent);padding:4px 8px;border-radius:6px;font-size:11.5px;z-index:60;display:none;box-shadow:0 4px 12px rgba(0,0,0,.35)}
  .prog-bar{height:8px;border-radius:999px;background:var(--l0-well,rgba(0,0,0,.2));overflow:hidden;border:1px solid var(--tm-line);display:flex}
  .prog-fill{height:100%;background:linear-gradient(90deg,var(--accent),var(--tm-purple));transition:width .35s ease}
  .dist-bar{height:10px;border-radius:999px;overflow:hidden;display:flex;background:var(--l0-well,rgba(0,0,0,.2));border:1px solid var(--tm-line)}
  .stages-row{display:flex;gap:8px;flex-wrap:wrap}
  .stage-chip{padding:4px 9px;border-radius:8px;background:var(--tm-card2);border:1px solid var(--tm-line);font-size:12px}
  .kpi-row{display:flex;gap:10px;flex-wrap:wrap}
  .kpi{background:var(--tm-card2);border:1px solid var(--tm-line);border-radius:8px;padding:6px 10px;min-width:95px}
  .kpi .k-lbl{font-size:11px;color:var(--tm-muted)}
  .kpi .k-num{font-size:16px;font-weight:700}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th,td{padding:5px 8px;text-align:left;border-bottom:1px solid var(--tm-line)}
  th{color:var(--tm-muted);font-weight:600}
  .tm-task-link{color:var(--accent);text-decoration:none;font-weight:700}
  .tm-task-link:hover{text-decoration:underline}
  .log-controls{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .log-filter{padding:4px 9px;border-radius:7px;border:1px solid var(--tm-line);background:var(--l0-well,rgba(0,0,0,.2));color:var(--tm-text);font-size:12px;width:160px}
  .log-box{background:var(--code-bg);border:1px solid var(--tm-line);border-radius:8px;padding:10px;height:290px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.48}
  .log-line{white-space:pre-wrap;word-break:break-word;padding:1px 0}
  .log-line.ok{color:var(--tm-ok)}.log-line.err{color:var(--tm-err)}.log-line.warn{color:var(--tm-warn)}.log-line.accent{color:var(--accent)}
  .muted{color:var(--tm-muted)}
</style>
</head>
<body>
<div class="tip" id="chartTip"></div>
<header class="v7-topbar">
  <div class="v7-brand">
    <span class="v7-brand-mark">M</span>
    <span>任务与资源监视工作台</span>
  </div>
  <div class="v7-svc-links">
    <nav class="v8-switcher" aria-label="四端工作区">
      <a class="v7-svc-pill svc-link" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/"><span class="v7-dot" id="dot8790"></span>工作台</a>
      <a class="v7-svc-pill svc-link" data-svc-port="8791" data-same-tab="1" href="http://127.0.0.1:8791/"><span class="v7-dot" id="dot8791"></span>片库检索</a>
      <a class="v7-svc-pill svc-link" data-svc-port="8792" data-same-tab="1" href="http://127.0.0.1:8792/"><span class="v7-dot" id="dot8792"></span>网盘管家</a>
      <span class="v7-svc-pill active"><span class="v7-dot up" id="dot8793"></span>任务监视</span>
    </nav>
    <button type="button" id="launchAllServicesBtn" class="v8-launch-pill all-online" title="探活并拉起未启动服务"><span class="v8-ico"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 4 14 11 14 10 22 20 10 13 10 13 2"/></svg></span><span class="v8-launch-label">唤醒</span></button>
    <button type="button" class="v8-cmdk-trigger" data-v8-cmdk-open title="跨端快速切换与搜索 (Ctrl+K)"><span class="v8-cmdk-label">快搜</span><kbd>Ctrl K</kbd></button>
    <button type="button" id="themeBtn" class="v7-theme-btn" title="切换明暗主题">◐</button>
  </div>
</header>

<div class="wrap">
  <section class="ctrl-bar">
    <div class="run-meta">
      <strong id="runIdText">加载中…</strong>
      <span class="badge" id="runStatusBadge">—</span>
      <span class="muted" id="runDetailText"></span>
    </div>
    <div class="controls">
      <div class="seg-group" id="profileGroup" title="切换档位将在下一条任务/分段边界热生效，不牺牲准确率">
        <button class="seg-btn" data-profile="low">极低 Low</button>
        <button class="seg-btn" data-profile="desktop">桌面 Desktop</button>
        <button class="seg-btn" data-profile="idle">闲置 Idle</button>
      </div>
      <button class="btn" id="tuneToggleBtn">微调参数</button>
      <button class="btn ok" id="resumeBtn">▶ 开始 / 继续</button>
      <button class="btn warn" id="pauseBtn">⏸ 安全暂停</button>
    </div>
  </section>

  <section class="tune-drawer" id="tuneDrawer">
    <div class="field"><label>CPU 线程</label><input id="inThreads" type="number" min="1" max="16" /></div>
    <div class="field"><label>VLM 线程</label><input id="inVlmThreads" type="number" min="1" max="12" /></div>
    <div class="field"><label>显存上限占比</label><input id="inCudaFrac" type="number" step="0.05" min="0.3" max="0.95" /></div>
    <div class="field"><label>9B GPU 层数</label><input id="inNgl" type="number" min="0" max="99" /></div>
    <div class="field"><label>VLM 冷却 (ms)</label><input id="inCooldown" type="number" step="50" min="0" max="3000" /></div>
    <button class="btn ok" id="saveTuneBtn">保存并热应用</button>
    <span class="muted" style="font-size:12px">提示：在下一条任务/分段边界自动热生效；若切换 9B 层数，重拉起本地 VLM 时生效。</span>
  </section>

  <section class="live-banner">
    <div class="card">
      <div class="card-head">
        <span class="card-title">当前子阶段与实时进度</span>
        <span class="card-sub" id="profileDesc">—</span>
      </div>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <strong style="font-size:15px" id="liveSubstage">—</strong>
        <span class="badge" id="liveEta">ETA —</span>
      </div>
      <div class="prog-bar"><div class="prog-fill" id="overallProg" style="width:0%"></div></div>
      <div class="stages-row" id="stagesRow"></div>
    </div>

    <div class="card">
      <div class="card-head">
        <span class="card-title">全局任务库分布 (results.json)</span>
        <span class="card-sub" id="resultsTotal">—</span>
      </div>
      <div class="dist-bar" id="distBar"></div>
      <div class="kpi-row" id="resultsKpis"></div>
    </div>
  </section>

  <section class="card" style="padding:8px 14px">
    <div class="card-head">
      <span class="card-title">实时硬件遥测曲线（悬停曲线查看详细数值）</span>
      <div class="seg-group" id="windowGroup">
        <button class="seg-btn" data-win="60">2 分钟</button>
        <button class="seg-btn active" data-win="180">6 分钟</button>
        <button class="seg-btn" data-win="450">15 分钟</button>
      </div>
    </div>
  </section>

  <section class="grid-4">
    <div class="card">
      <div class="card-head"><span class="card-title">CPU 占用</span><span class="card-sub" id="cpuSub">—</span></div>
      <div class="card-val" id="cpuVal">—%</div>
      <div class="chart-wrap"><svg class="spark" id="cpuChart" viewBox="0 0 300 88" preserveAspectRatio="none"></svg></div>
    </div>
    <div class="card">
      <div class="card-head"><span class="card-title">独显算力 (dGPU)</span><span class="card-sub" id="dgpuSub">—</span></div>
      <div class="card-val" id="dgpuVal">—%</div>
      <div class="chart-wrap"><svg class="spark" id="dgpuChart" viewBox="0 0 300 88" preserveAspectRatio="none"></svg></div>
    </div>
    <div class="card">
      <div class="card-head"><span class="card-title">独显显存 (VRAM)</span><span class="card-sub" id="vramSub">—</span></div>
      <div class="card-val" id="vramVal">— GB</div>
      <div class="chart-wrap"><svg class="spark" id="vramChart" viewBox="0 0 300 88" preserveAspectRatio="none"></svg></div>
    </div>
    <div class="card">
      <div class="card-head"><span class="card-title">内存 RAM / 核显 iGPU</span><span class="card-sub" id="igpuSub">—</span></div>
      <div class="card-val" id="ramVal">— GB</div>
      <div class="chart-wrap"><svg class="spark" id="ramChart" viewBox="0 0 300 88" preserveAspectRatio="none"></svg></div>
    </div>
  </section>

  <section class="grid-2">
    <div style="display:flex;flex-direction:column;gap:12px">
      <div class="card">
        <div class="card-head">
          <span class="card-title">关键运行进程 (node / python / llama-server / ffmpeg)</span>
          <span class="card-sub" id="procCount">—</span>
        </div>
        <div style="overflow:auto;max-height:210px">
          <table>
            <thead><tr><th>PID</th><th>进程</th><th>内存 (MB)</th><th>CPU (s)</th><th>优先级</th></tr></thead>
            <tbody id="procBody"><tr><td colspan="5" class="muted">采样中…</td></tr></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <span class="card-title">VLM 推理耗时与缓存统计 (vlm_cache.sqlite)</span>
          <span class="card-sub">每 15s 刷新</span>
        </div>
        <div style="overflow:auto;max-height:190px">
          <table>
            <thead><tr><th>类型</th><th>模型</th><th>次数</th><th>均耗 (s)</th></tr></thead>
            <tbody id="vlmBody"><tr><td colspan="4" class="muted">等待统计…</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="seg-group" id="logTabs">
          <button class="seg-btn active" data-log="match">match.log</button>
          <button class="seg-btn" data-log="segments">segments.log</button>
          <button class="seg-btn" data-log="frames">frames.log</button>
          <button class="seg-btn" data-log="run">run.log</button>
          <button class="seg-btn" data-log="vlm">llama-server</button>
        </div>
        <div class="log-controls">
          <input class="log-filter" id="logFilter" placeholder="过滤关键字 (如 TW-02)" />
          <label style="font-size:12px;display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="autoScrollChk" checked />自动滚动</label>
          <span class="card-sub" id="logMeta">—</span>
        </div>
      </div>
      <div class="log-box" id="logBox">等待日志…</div>
    </div>
  </section>

  <section class="card">
    <div class="card-head">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span class="card-title">全部待完成任务与预计用时</span>
        <span class="badge" id="pendingTotalEta">预计总用时 —</span>
      </div>
      <div class="log-controls">
        <div class="seg-group" id="pendingTabs">
          <button class="seg-btn active" data-ptab="batch">当前批次待完成 (<span id="cntBatch">0</span>)</button>
          <button class="seg-btn" data-ptab="old">旧管线待重跑 (<span id="cntOld">0</span>)</button>
          <button class="seg-btn" data-ptab="blocked">阻塞无帧 (<span id="cntBlocked">0</span>)</button>
          <button class="seg-btn" data-ptab="review">全部待人工复核 (<span id="cntReview">0</span>)</button>
        </div>
        <input class="log-filter" id="pendingFilter" placeholder="搜索任务ID或名称…" />
      </div>
    </div>
    <div class="card-sub" id="pendingSummaryLine">正在统计待完成任务…</div>
    <div style="overflow:auto;max-height:340px">
      <table>
        <thead><tr><th>任务 ID</th><th>当前状态</th><th>帧数 / 候选</th><th>单条预计</th><th>文件/标题</th></tr></thead>
        <tbody id="pendingBody"><tr><td colspan="5" class="muted">加载中…</td></tr></tbody>
      </table>
    </div>
  </section>
</div>

<script src="/shared/ui-kit.js"></script>
<script>
let currentLog = 'match';
let lastRunId = null;
let winSize = 180;
let lastHist = [];
let currentProfileName = 'desktop';

if (window.PikPakUI) {
  window.PikPakUI.initTheme(['#themeBtn'], ['pikpak-monitor-theme']);
  window.PikPakUI.mountServiceLinks({ currentPort: 8793 });
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

const chartSeries = {};
function drawSpark(svgId, slice, field, color, unit) {
  const el = document.getElementById(svgId);
  if (!el) return;
  chartSeries[svgId] = { slice, field, unit };
  const vals = slice.map(x => x[field]);
  const nums = vals.filter(v => v !== null && v !== undefined && Number.isFinite(v));
  if (nums.length < 2) { el.innerHTML = ''; return; }
  const w = 300, h = 88, pad = 5;
  const max = 100;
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
  el.innerHTML = grid +
    '<polygon points="' + area + '" fill="' + color + '" fill-opacity="0.18" />' +
    '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + color + '" stroke-width="2" />';
}

for (const svgId of ['cpuChart', 'dgpuChart', 'vramChart', 'ramChart']) {
  const svg = document.getElementById(svgId);
  const tip = document.getElementById('chartTip');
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

async function refreshTelemetry() {
  try {
    const res = await fetch('/api/telemetry');
    const data = await res.json();
    if (!data.ok) return;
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

    const bs = p.batch_state || {};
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
    pauseBtn.disabled = !isRunning || Boolean(p.pause_requested);
    pauseBtn.textContent = p.pause_requested && isRunning ? '⏸ 暂停指令已下发…' : '⏸ 安全暂停';
    resumeBtn.disabled = isRunning || !p.run_id;
    resumeBtn.textContent = isRunning ? '▶ 运行中' : (rs.status === 'complete' ? '▶ 重跑本批' : '▶ 继续运行');

    const prof = data.profile || {};
    currentProfileName = prof.profile || 'desktop';
    const eff = prof.effective || {};
    for (const btn of document.querySelectorAll('#profileGroup .seg-btn')) {
      btn.classList.toggle('active', btn.dataset.profile === currentProfileName);
    }
    document.getElementById('profileDesc').textContent =
      (eff.label || currentProfileName) + ' | 线程=' + (eff.max_threads ?? '?') + ' | VRAM=' + Math.round((eff.cuda_mem_fraction ?? 0.55) * 100) + '% | 9B层=' + (eff.dense_ngl ?? '?');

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
        '<div style="width:' + pAuto + '%;background:var(--ok)" title="auto_accept ' + stg.auto_accept + '"></div>' +
        '<div style="width:' + pRev + '%;background:var(--accent)" title="needs_review ' + stg.needs_review + '"></div>' +
        '<div style="width:' + pBlk + '%;background:var(--err)" title="blocked ' + stg.blocked_no_frames + '"></div>';
      document.getElementById('resultsKpis').innerHTML =
        '<div class="kpi"><div class="k-lbl">自动命中</div><div class="k-num" style="color:var(--ok)">' + (stg.auto_accept || 0) + '</div></div>' +
        '<div class="kpi"><div class="k-lbl">人工复核</div><div class="k-num" style="color:var(--accent)">' + (stg.needs_review || 0) + '</div></div>' +
        '<div class="kpi"><div class="k-lbl">阻塞无帧</div><div class="k-num" style="color:var(--err)">' + (stg.blocked_no_frames || 0) + '</div></div>' +
        '<div class="kpi"><div class="k-lbl">合集 / 分段</div><div class="k-num">' + sum.compilation + ' / ' + sum.segments + '</div></div>' +
        '<div class="kpi"><div class="k-lbl">35B 终审</div><div class="k-num" style="color:var(--purple)">' + sum.vlm_escalated + '</div></div>';
    }

    const latest = data.latest || {};
    lastHist = data.history || [];
    const slice = lastHist.slice(-winSize);
    const avg = field => {
      const ns = slice.map(x => x[field]).filter(v => v != null && Number.isFinite(v));
      return ns.length ? (ns.reduce((a, b) => a + b, 0) / ns.length).toFixed(1) : '—';
    };

    document.getElementById('cpuVal').textContent = (latest.cpu_pct ?? '—') + '%';
    document.getElementById('cpuSub').textContent = (latest.cpu_cores || '?') + ' 核 · 均值 ' + avg('cpu_pct') + '%';
    drawSpark('cpuChart', slice, 'cpu_pct', '#58a6ff', '%');

    document.getElementById('dgpuVal').textContent = latest.dgpu_pct != null ? latest.dgpu_pct + '%' : '不可用';
    document.getElementById('dgpuSub').textContent = [latest.dgpu_temp_c != null ? latest.dgpu_temp_c + '°C' : '', latest.dgpu_power_w != null ? latest.dgpu_power_w + 'W' : '', '均值 ' + avg('dgpu_pct') + '%'].filter(Boolean).join(' · ');
    drawSpark('dgpuChart', slice, 'dgpu_pct', '#3fb950', '%');

    document.getElementById('vramVal').textContent = latest.vram_used_gb != null ? (latest.vram_used_gb + ' / ' + latest.vram_total_gb + ' GB') : '—';
    document.getElementById('vramSub').textContent = latest.vram_pct != null ? ('占用 ' + latest.vram_pct + '% · 均值 ' + avg('vram_pct') + '%') : '—';
    drawSpark('vramChart', slice, 'vram_pct', '#bc8cff', '%');

    document.getElementById('ramVal').textContent = latest.ram_used_gb != null ? (latest.ram_used_gb + ' / ' + latest.ram_total_gb + ' GB') : '—';
    document.getElementById('igpuSub').textContent = '可用 ' + (latest.ram_free_gb ?? '—') + ' GB' + (latest.igpu_pct != null ? ' · 核显 ' + latest.igpu_pct + '%' : '');
    drawSpark('ramChart', slice, 'ram_pct', '#d29922', '%');

    const procs = data.processes || [];
    document.getElementById('procCount').textContent = procs.length + ' 个活动进程';
    document.getElementById('procBody').innerHTML = procs.length
      ? procs.map(x => '<tr><td>' + x.pid + '</td><td>' + escHtml(x.name) + '</td><td>' + x.mem_mb + ' MB</td><td>' + x.cpu_s + '</td><td>' + escHtml(x.priority || '—') + '</td></tr>').join('')
      : '<tr><td colspan="5" class="muted">当前无关联工作进程</td></tr>';

    const vSum = data.vlm_stats?.summary || [];
    document.getElementById('vlmBody').innerHTML = vSum.length
      ? vSum.slice(0, 6).map(v => '<tr><td>' + escHtml(v.cache_kind) + '</td><td>' + escHtml(v.model) + '</td><td>' + v.count + '</td><td>' + (v.avg_latency_s != null ? v.avg_latency_s + 's' : '—') + '</td></tr>').join('')
      : '<tr><td colspan="4" class="muted">暂无 VLM 缓存统计</td></tr>';

    const svc = data.services || {};
    for (const port of [8790, 8791, 8792, 8793]) {
      const dot = document.getElementById('dot' + port);
      if (!dot) continue;
      dot.classList.remove('up', 'down');
      if (svc[port] === true || port === 8793) dot.classList.add('up');
      else if (svc[port] === false) dot.classList.add('down');
    }
  } catch {}
}

function renderLogLines(lines) {
  const kw = document.getElementById('logFilter').value.trim().toLowerCase();
  const filtered = kw ? lines.filter(l => l.toLowerCase().includes(kw)) : lines;
  if (!filtered.length) return '<div class="muted">（无匹配日志）</div>';
  return filtered.map(line => {
    let cls = 'log-line';
    if (line.includes('EXACT_MATCH') || line.includes('auto_accept')) cls += ' ok';
    else if (line.includes('NONE_MATCH') || line.includes('error') || line.includes('FAILED')) cls += ' err';
    else if (line.includes('UNCERTAIN') || line.includes('[warn]') || line.includes('[pause]')) cls += ' warn';
    else if (line.includes('>>>')) cls += ' accent';
    return '<div class="' + cls + '">' + escHtml(line) + '</div>';
  }).join('');
}

async function refreshLogs() {
  try {
    const q = new URLSearchParams({ file: currentLog, tail: '200' });
    if (lastRunId) q.set('run_id', lastRunId);
    const res = await fetch('/api/logs?' + q.toString());
    const data = await res.json();
    document.getElementById('logMeta').textContent = data.file || '无日志';
    const box = document.getElementById('logBox');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    box.innerHTML = renderLogLines(data.lines || []);
    if (document.getElementById('autoScrollChk').checked && atBottom) box.scrollTop = box.scrollHeight;
  } catch {}
}

document.getElementById('profileGroup').addEventListener('click', async e => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  await fetch('/api/profile', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ profile: btn.dataset.profile }),
  });
  refreshTelemetry();
});

document.getElementById('tuneToggleBtn').addEventListener('click', () => {
  document.getElementById('tuneDrawer').classList.toggle('open');
});

document.getElementById('saveTuneBtn').addEventListener('click', async () => {
  await fetch('/api/profile', {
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
  });
  document.getElementById('tuneDrawer').classList.remove('open');
  refreshTelemetry();
});

document.getElementById('windowGroup').addEventListener('click', e => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  winSize = Number(btn.dataset.win) || 180;
  for (const b of document.querySelectorAll('#windowGroup .seg-btn')) b.classList.toggle('active', b === btn);
  refreshTelemetry();
});

document.getElementById('pauseBtn').addEventListener('click', async () => {
  await fetch('/api/pause', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  refreshTelemetry();
});

document.getElementById('resumeBtn').addEventListener('click', async () => {
  await fetch('/api/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  refreshTelemetry();
});

document.getElementById('logTabs').addEventListener('click', e => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  currentLog = btn.dataset.log;
  for (const b of document.querySelectorAll('#logTabs .seg-btn')) b.classList.toggle('active', b === btn);
  refreshLogs();
});

document.getElementById('logFilter').addEventListener('input', refreshLogs);

let currentPendingTab = 'batch';
let latestPendingData = null;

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
    '当前批次剩余 ' + (cb.remaining ?? 0) + '/' + (cb.total_targets ?? 0) + ' 条（预计 ' + fmtDuration(cb.eta_min_low) + ' ~ ' + fmtDuration(cb.eta_min_high) + '）' +
    ' ｜ 历史旧管线待重跑 ' + (tot.old_rerun_count ?? 0) + ' 条（预计 ' + fmtDuration(tot.old_eta_min_low) + ' ~ ' + fmtDuration(tot.old_eta_min_high) + '）' +
    ' ｜ 实测均耗：9B≈' + (rates.avg_9b_sec ?? '?') + 's, 35B≈' + (rates.avg_35b_sec ?? '?') + 's';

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
    return '<tr><td><a class="tm-task-link" data-svc-port="8790" data-same-tab="1" href="http://127.0.0.1:8790/?task=' + encodeURIComponent(it.task_id) + '" title="在 8790 视觉匹配工作台打开该任务">' + escHtml(it.task_id) + '</a>' + (it.compilation ? ' <span class="badge">合集</span>' : '') + '</td>' +
      '<td>' + escHtml(stBadge) + '</td>' +
      '<td>' + (it.frames ?? 0) + ' 帧 / ' + (it.candidates ?? 0) + ' 候选</td>' +
      '<td>' + escHtml(est) + '</td>' +
      '<td class="muted">' + escHtml(it.task_name || it.stage_text || '—') + '</td></tr>';
  }).join('');
}

async function refreshPending() {
  try {
    const res = await fetch('/api/pending');
    const data = await res.json();
    if (!data.ok) return;
    latestPendingData = data;
    renderPendingTable();
  } catch {}
}

document.getElementById('pendingTabs').addEventListener('click', e => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  currentPendingTab = btn.dataset.ptab;
  for (const b of document.querySelectorAll('#pendingTabs .seg-btn')) b.classList.toggle('active', b === btn);
  renderPendingTable();
});
document.getElementById('pendingFilter').addEventListener('input', renderPendingTable);

refreshTelemetry().then(() => { refreshLogs(); refreshPending(); });
setInterval(refreshTelemetry, 2000);
setInterval(refreshLogs, 3000);
setInterval(refreshPending, 6000);
</script>
</body>
</html>`;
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (handleUiPrefsRequest(root, req, res, url.pathname)) return;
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
    if (req.method === 'GET' && url.pathname === '/api/telemetry') {
      if (!sampler.history.length) await sampler.sampleOnce();
      const [services] = await Promise.all([
        checkServicesStatus([8790, 8791, 8792, 8793]).catch(() => ({})),
      ]);
      const pipeline = resolveActivePipeline(root);
      const liveProgress = parseLiveProgress(root, pipeline, sampler.vlmStats);
      return json(res, 200, {
        ok: true,
        now_utc: new Date().toISOString(),
        latest: sampler.history[sampler.history.length - 1] || null,
        history: sampler.history,
        processes: sampler.latestProcesses,
        pipeline,
        live_progress: liveProgress,
        results_summary: sampler.getResultsSummaryCached(),
        vlm_stats: sampler.vlmStats,
        profile: readRuntimeProfile(root),
        presets: PROFILE_PRESETS,
        services,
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
      return json(res, 200, { ok: true, ...buildPendingReport(root, pipe, sampler.vlmStats) });
    }
    if (req.method === 'POST' && url.pathname === '/api/ensure-services') {
      if (!localWriteAllowed(req, server)) return json(res, 403, { ok: false, error: 'local same-origin required' });
      const body = await readBody(req).catch(() => ({}));
      const targets = Array.isArray(body?.targets) && body.targets.length ? body.targets : [8790, 8791, 8792, 8793];
      const services = await ensureWorkspaceServices({ root, targets });
      return json(res, 200, { ok: true, services });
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
      fs.rmSync(path.join(root, 'runs', runId, 'pause.flag'), { force: true });
      const rs = pipe.run_state || {};
      const stageEntries = Object.entries(rs.stages || {});
      const pendingStages = stageEntries.filter(([, v]) => v?.status !== 'complete').map(([k]) => k);
      const stages = pendingStages.length
        ? pendingStages
        : (stageEntries.length ? stageEntries.map(([k]) => k) : ['frames', 'match', 'segments']);
      const args = [path.join(root, 'scripts', 'twitter-workbench-run.mjs'), '--run-id', runId, '--stages', stages.join(','), '--resume'];
      if (Array.isArray(rs.target_tasks) && rs.target_tasks.length) {
        args.push('--tasks', rs.target_tasks.join(','));
      }
      const logFd = fs.openSync(path.join(root, 'runs', runId, 'run.log'), 'a');
      try {
        const child = spawn(process.execPath, args, { cwd: root, detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd] });
        child.unref();
      } finally {
        fs.closeSync(logFd);
      }
      return json(res, 200, { ok: true, run_id: runId, resumed: true });
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderHtml());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  server.on('close', () => sampler.stop());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return { server, sampler, address: `http://${host}:${server.address().port}` };
}
