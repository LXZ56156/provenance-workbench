#!/usr/bin/env node
/**
 * Safe workspace disk garbage collector (default: --dry-run).
 * Never touches active SQLite DBs, user labels, twitter-match-current, or project.json.
 *
 * Usage:
 *   node scripts/workspace-gc.mjs                    # dry-run preview (no deletions)
 *   node scripts/workspace-gc.mjs --apply            # delete safe stale artifacts
 *   node scripts/workspace-gc.mjs --keep-runs 5 --max-age-days 14 --json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROTECTED_PATTERNS = [
  /^data\/catalog\.sqlite/i,
  /^data\/catalog-explorer\/explorer\.sqlite/i,
  /^data\/drive-state\.sqlite/i,
  /^state\/vlm-cache\//i,
  /^data\/twitter-match\/labels/i,
  /^data\/twitter-match\/frames/i,
  /^data\/twitter-match\/ignore/i,
  /^data\/twitter-match\/rejected-candidates/i,
  /^data\/mike\/labels/i,
  /^runs\/twitter-match-current/i,
  /^runs\/twitter-workbench-frames-current/i,
  /^runs\/workspace-logs/i,
  /^runs\/\.workspace-supervisor\.json$/i,
  /^runs\/\.twitter-workbench-run\.lock$/i,
  /^state\/project\.json$/i,
];

function collectReferencedPrefixes(root) {
  const refs = new Set();
  const addPath = p => {
    if (typeof p !== 'string' || !p) return;
    const norm = p.replaceAll('\\', '/').replace(/^\/+/, '');
    const parts = norm.split('/');
    if (parts.length >= 2 && (parts[0] === 'runs' || parts[0] === 'reports')) {
      refs.add(`${parts[0]}/${parts[1]}`);
    }
  };
  try {
    const resPath = path.join(root, 'runs', 'twitter-match-current', 'results.json');
    if (fs.existsSync(resPath)) {
      const data = JSON.parse(fs.readFileSync(resPath, 'utf8'));
      for (const tk of data?.tasks || []) {
        for (const f of tk?.frames || []) addPath(f);
        for (const c of tk?.candidates || []) {
          for (const pr of c?.previews || []) addPath(pr);
          for (const ev of c?.sprite?.evidence_paths || []) addPath(ev);
        }
        for (const seg of Array.isArray(tk?.segments) ? tk.segments : []) {
          for (const f of seg?.frames || []) addPath(f);
        }
      }
    }
  } catch { /* ignore */ }
  return refs;
}

export function isProtectedRelativePath(rel) {
  const norm = String(rel || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm || norm.startsWith('..')) return true;
  return PROTECTED_PATTERNS.some(re => re.test(norm));
}

function getDirStats(absPath) {
  let bytes = 0;
  let files = 0;
  const stack = [absPath];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      let entries = [];
      try { entries = fs.readdirSync(cur); } catch { continue; }
      for (const name of entries) stack.push(path.join(cur, name));
    } else if (st.isFile()) {
      bytes += st.size;
      files += 1;
    }
  }
  return { bytes, files };
}

function readActiveRunId(root) {
  try {
    const p = path.join(root, 'runs', 'twitter-match-current', 'run-state.json');
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return data?.run_id ? String(data.run_id) : null;
  } catch {
    return null;
  }
}

export function planWorkspaceGc({
  root = ROOT,
  keepRuns = 5,
  keepReports = 5,
  maxAgeDays = 14,
  nowMs = Date.now(),
} = {}) {
  const ageCutoffMs = nowMs - Math.max(1, maxAgeDays) * 86400000;
  const activeRunId = readActiveRunId(root);
  const referencedPrefixes = collectReferencedPrefixes(root);
  const candidates = [];

  const pushCandidate = (category, absPath, reason) => {
    const rel = path.relative(root, absPath).replaceAll('\\', '/');
    if (isProtectedRelativePath(rel) || referencedPrefixes.has(rel)) return;
    let st;
    try { st = fs.lstatSync(absPath); } catch { return; }
    if (st.isSymbolicLink()) return;
    const stats = st.isDirectory() ? getDirStats(absPath) : { bytes: st.size, files: 1 };
    candidates.push({
      category,
      path: rel,
      abs_path: absPath,
      is_dir: st.isDirectory(),
      mtime_iso: new Date(st.mtimeMs).toISOString(),
      bytes: stats.bytes,
      files: stats.files,
      reason,
    });
  };

  // 1. scratch/ entries older than maxAgeDays
  const scratchDir = path.join(root, 'scratch');
  if (fs.existsSync(scratchDir)) {
    for (const name of fs.readdirSync(scratchDir)) {
      const full = path.join(scratchDir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.mtimeMs < ageCutoffMs) pushCandidate('scratch', full, `older than ${maxAgeDays}d`);
      } catch { /* ignore */ }
    }
  }

  // 2. Old runs/ directories (keep activeRunId, twitter-match-current, workspace-logs, and newest keepRuns)
  const runsDir = path.join(root, 'runs');
  if (fs.existsSync(runsDir)) {
    const runDirs = [];
    for (const name of fs.readdirSync(runsDir)) {
      if (name.startsWith('.') || name === 'twitter-match-current' || name === 'workspace-logs' || name === activeRunId) continue;
      const full = path.join(runsDir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isDirectory()) runDirs.push({ name, full, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
    runDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of runDirs.slice(Math.max(0, keepRuns))) {
      if (item.mtimeMs < ageCutoffMs) {
        pushCandidate('old_runs', item.full, `beyond newest ${keepRuns} runs & older than ${maxAgeDays}d`);
      }
    }
  }

  // 3. Old reports/ entries (keep newest keepReports)
  const reportsDir = path.join(root, 'reports');
  if (fs.existsSync(reportsDir)) {
    const repEntries = [];
    for (const name of fs.readdirSync(reportsDir)) {
      if (name.startsWith('.')) continue;
      const full = path.join(reportsDir, name);
      try {
        const st = fs.lstatSync(full);
        repEntries.push({ name, full, mtimeMs: st.mtimeMs });
      } catch { /* ignore */ }
    }
    repEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of repEntries.slice(Math.max(0, keepReports))) {
      if (item.mtimeMs < ageCutoffMs) {
        pushCandidate('old_reports', item.full, `beyond newest ${keepReports} reports & older than ${maxAgeDays}d`);
      }
    }
  }

  // 4. Stray *.tmp / *.bak / *.old files directly under data/ or runs/ older than 24h
  const tmpCutoff = nowMs - 86400000;
  for (const sub of ['data', 'runs']) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!/\.(?:tmp|bak|old)$/i.test(name)) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && st.mtimeMs < tmpCutoff) pushCandidate('temp_files', full, 'stale temp/bak file (>24h)');
      } catch { /* ignore */ }
    }
  }

  const byCategory = {};
  let totalBytes = 0;
  let totalFiles = 0;
  for (const c of candidates) {
    totalBytes += c.bytes;
    totalFiles += c.files;
    if (!byCategory[c.category]) byCategory[c.category] = { count: 0, files: 0, bytes: 0 };
    byCategory[c.category].count += 1;
    byCategory[c.category].files += c.files;
    byCategory[c.category].bytes += c.bytes;
  }

  return {
    root,
    active_run_id: activeRunId,
    keep_runs: keepRuns,
    keep_reports: keepReports,
    max_age_days: maxAgeDays,
    total_candidates: candidates.length,
    total_files: totalFiles,
    total_bytes: totalBytes,
    total_mb: Math.round((totalBytes / (1024 * 1024)) * 100) / 100,
    by_category: byCategory,
    candidates,
  };
}

export function applyWorkspaceGc(plan) {
  const deleted = [];
  const failed = [];
  for (const c of plan.candidates || []) {
    if (isProtectedRelativePath(c.path)) {
      failed.push({ path: c.path, error: 'PROTECTED_PATH' });
      continue;
    }
    try {
      fs.rmSync(c.abs_path, { recursive: c.is_dir, force: true });
      deleted.push({ path: c.path, bytes: c.bytes, files: c.files });
    } catch (err) {
      failed.push({ path: c.path, error: String(err?.message || err) });
    }
  }
  return {
    deleted_count: deleted.length,
    deleted_mb: Math.round((deleted.reduce((s, x) => s + x.bytes, 0) / (1024 * 1024)) * 100) / 100,
    failed,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argVal = (flag, fallback) => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && idx + 1 < process.argv.length ? Number(process.argv[idx + 1]) : fallback;
  };
  const apply = process.argv.includes('--apply');
  const asJson = process.argv.includes('--json');
  const keepRuns = argVal('--keep-runs', 5);
  const keepReports = argVal('--keep-reports', 5);
  const maxAgeDays = argVal('--max-age-days', 14);

  const plan = planWorkspaceGc({ root: ROOT, keepRuns, keepReports, maxAgeDays });
  const outcome = apply ? applyWorkspaceGc(plan) : null;
  if (asJson) {
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', plan, outcome }, null, 2));
  } else {
    console.log(`[workspace-gc] mode=${apply ? 'APPLY' : 'DRY-RUN'} candidates=${plan.total_candidates} files=${plan.total_files} reclaimable=${plan.total_mb} MB`);
    for (const [cat, info] of Object.entries(plan.by_category)) {
      console.log(`  - ${cat}: ${info.count} entries (${info.files} files, ${(info.bytes / (1024 * 1024)).toFixed(2)} MB)`);
    }
    if (!apply) {
      console.log('Dry-run only. Pass --apply to delete the listed candidates.');
    } else {
      console.log(`Deleted ${outcome.deleted_count} entries (${outcome.deleted_mb} MB), failed=${outcome.failed.length}`);
    }
  }
}
