#!/usr/bin/env node
/**
 * Normalize evidence_refs without guessing: only rewrite a reference when the
 * candidate path actually exists. Unresolved references are preserved and
 * reported, never deleted.
 *
 * Rules:
 *  - `foo/bar.json` -> `runs/foo/bar.json` when only the runs-prefixed path exists.
 *  - A whitespace-joined list is split only when every part exists as a file.
 *  - Existing files, `path#fragment` refs whose base exists, and existing
 *    directories are left untouched.
 *
 * Default is dry-run; pass --apply to write revisions through the workflow
 * transaction store.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowStore } from './lib/workflow-store.mjs';

const terminal = new Set(['complete', 'done', 'archived', 'cancelled']);

async function statKind(file) {
  try { const s = await fs.stat(file); return s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other'; }
  catch { return null; }
}

async function tryJoin(refs, index) {
  const first = refs[index];
  if (await statKind(first.split('#')[0]) === 'file') return null;
  const next = refs[index + 1];
  if (!next) return null;
  const looksLikeFragment = /[\\/]$/.test(first) || /^[\\/]/.test(next)
    || /^\.[A-Za-z0-9]+$/.test(next) || !/\.[A-Za-z0-9]{1,8}$/.test(first.split('#')[0]);
  if (!looksLikeFragment) return null;
  for (let count = 2; count <= 3 && index + count <= refs.length; count++) {
    const parts = refs.slice(index, index + count);
    const candidates = [
      parts.join(''),
      parts.join('/'),
      `${parts[0].replace(/[\\/]$/, '')}/${parts.slice(1).join('/')}`,
    ];
    for (const candidate of [...new Set(candidates)]) {
      if (await statKind(candidate.split('#')[0]) === 'file') return { joined: candidate, consumed: count };
      if (!candidate.startsWith('runs/') && await statKind(`runs/${candidate.split('#')[0]}`) === 'file') {
        return { joined: `runs/${candidate}`, consumed: count };
      }
    }
  }
  return null;
}

async function normalizeRef(ref) {
  const raw = String(ref);
  const hashIndex = raw.indexOf('#');
  const base = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const suffix = hashIndex >= 0 ? raw.slice(hashIndex) : '';
  if (await statKind(base)) return { ref, action: 'kept', kind: await statKind(base) };
  if (!base.startsWith('runs/') && await statKind(`runs/${base}`)) {
    return { ref, replacement: `runs/${base}${suffix}`, action: 'prefix_runs' };
  }
  if (/\s/.test(base)) {
    const parts = base.split(/\s+/).filter(Boolean);
    const all = await Promise.all(parts.map(part => statKind(part)));
    if (parts.length > 1 && all.every(kind => kind === 'file')) {
      return { ref, replacement: parts, action: 'split_whitespace' };
    }
  }
  return { ref, action: 'unresolved' };
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const runId = args.includes('--run') ? args[args.indexOf('--run') + 1] : 'evidence-ref-normalization-20261022-01';
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId)) throw new Error('Invalid run id');

  const store = await new WorkflowStore(process.cwd()).init();
  const tasks = await store.list();
  const report = { schema_version: 1, run_id: runId, generated_at_utc: new Date().toISOString(), apply,
    scanned_tasks: tasks.length, tasks_with_changes: 0, refs_changed: 0, refs_kept: 0,
    unresolved: 0, unresolved_examples: [], changes: [], errors: [] };

  for (const task of tasks) {
    if (terminal.has(task.status)) continue;
    const refs = Array.isArray(task.evidence_refs) ? task.evidence_refs : [];
    const nextRefs = [];
    const changes = [];
    for (let i = 0; i < refs.length; i++) {
      const joined = await tryJoin(refs, i);
      if (joined) {
        nextRefs.push(joined.joined);
        changes.push({ action: 'join_fragments', from: refs.slice(i, i + joined.consumed), to: joined.joined });
        report.refs_changed++;
        i += joined.consumed - 1;
        continue;
      }
      const ref = refs[i];
      const outcome = await normalizeRef(ref);
      if (outcome.action === 'unresolved') { report.unresolved++; if (report.unresolved_examples.length < 30) report.unresolved_examples.push({ task_id: task.task_id, ref }); nextRefs.push(ref); continue; }
      if (outcome.action === 'kept') { report.refs_kept++; nextRefs.push(ref); continue; }
      if (outcome.action === 'split_whitespace') { nextRefs.push(...outcome.replacement); changes.push({ action: 'split_whitespace', from: ref, to: outcome.replacement }); report.refs_changed += outcome.replacement.length; continue; }
      nextRefs.push(outcome.replacement); changes.push({ action: outcome.action, from: ref, to: outcome.replacement }); report.refs_changed++;
    }
    const deduped = [...new Set(nextRefs)];
    if (!changes.length) continue;
    report.tasks_with_changes++;
    report.changes.push({ task_id: task.task_id, changes, revision_before: task.revision });
    if (!apply) continue;
    try {
      const updated = { ...task, evidence_refs: deduped, revision: task.revision + 1, updated_at: new Date().toISOString() };
      const txn = await store.locked(async () => {
        await store.recoverUnlocked();
        const prepared = await store.prepare('evidence-ref-normalization', [[store.taskPath(task.task_id), `${JSON.stringify(updated, null, 2)}\n`]], { task_id: task.task_id, run_id: runId });
        await store.apply(prepared);
        return prepared;
      });
      report.changes[report.changes.length - 1].transaction_id = txn.id;
      report.changes[report.changes.length - 1].revision_after = updated.revision;
    } catch (error) {
      report.errors.push({ task_id: task.task_id, error: String(error?.message || error) });
    }
  }

  const outDir = path.join('runs', runId, 'coordinator');
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `${apply ? 'apply' : 'dry-run'}.json`);
  await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ out: outPath, apply, scanned_tasks: report.scanned_tasks, tasks_with_changes: report.tasks_with_changes,
    refs_changed: report.refs_changed, refs_kept: report.refs_kept, unresolved: report.unresolved, errors: report.errors.length }, null, 2));
  if (report.errors.length) process.exitCode = 1;
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
