#!/usr/bin/env node
/**
 * Per-task append-only search ledger.
 *
 * Layout: state/search-ledger/<task_id>.jsonl, one JSON object per attempt.
 * A task has a single owner at a time, so per-task files avoid cross-worker
 * append races. The coordinator can scan all files for coverage summaries.
 *
 * Commands:
 *   append --task ID --run RUN --worker W --input entry.json
 *   list --task ID [--limit N]
 *   check --task ID --provider P --query Q
 *   summary --run RUN
 *   validate --review <group-review.json>
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve('.');
const ledgerDir = path.join(root, 'state', 'search-ledger');
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes('..');
const normalize = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
const queryHash = (provider, query) => crypto.createHash('sha256').update(`${normalize(provider)}\n${normalize(query)}`).digest('hex');

async function readEntries(taskId) {
  const file = path.join(ledgerDir, `${taskId}.jsonl`);
  let raw = '';
  try { raw = await fs.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return raw.split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch { return { _invalid_line: index + 1, _raw: line.slice(0, 200) }; }
  });
}

async function allLedgerFiles() {
  try { return (await fs.readdir(ledgerDir)).filter(name => name.endsWith('.jsonl')).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function appendEntry(taskId, entryFile) {
  const entry = JSON.parse(await fs.readFile(entryFile, 'utf8'));
  return appendObject(taskId, entry);
}

async function appendObject(taskId, entry) {
  if (!identifier(taskId)) throw new Error('Invalid task id');
  for (const key of ['run_id', 'worker_id', 'provider', 'query', 'observed_at', 'result_state']) {
    if (typeof entry[key] !== 'string' || !entry[key].trim()) throw new Error(`Missing ${key}`);
  }
  if (!/^(candidate|empty|blocked|error|reused)$/.test(entry.result_state)) throw new Error('Invalid result_state');
  const normalized = { schema_version: 1, task_id: taskId, run_id: entry.run_id, worker_id: entry.worker_id,
    provider: entry.provider, query: entry.query, query_hash: queryHash(entry.provider, entry.query),
    url: entry.url || null, observed_at: entry.observed_at, result_state: entry.result_state,
    candidates: Array.isArray(entry.candidates) ? entry.candidates : [],
    supports: Array.isArray(entry.supports) ? entry.supports : [],
    conflicts: Array.isArray(entry.conflicts) ? entry.conflicts : [],
    next_route: entry.next_route || null, evidence_ref: entry.evidence_ref || null,
    source: entry.source || 'worker' };
  await fs.mkdir(ledgerDir, { recursive: true });
  await fs.appendFile(path.join(ledgerDir, `${taskId}.jsonl`), `${JSON.stringify(normalized)}\n`);
  return normalized;
}

async function checkDuplicate(taskId, provider, query) {
  const hash = queryHash(provider, query);
  const matches = (await readEntries(taskId)).filter(entry => entry.query_hash === hash);
  return { task_id: taskId, query_hash: hash, duplicate: matches.length > 0, matches };
}

async function summary(runId) {
  const files = await allLedgerFiles();
  const out = { run_id: runId, tasks: 0, entries: 0, by_result_state: {}, tasks_without_run_entries: [], invalid_lines: 0 };
  for (const file of files) {
    const taskId = file.replace(/\.jsonl$/, '');
    const entries = await readEntries(taskId);
    out.invalid_lines += entries.filter(entry => entry._invalid_line).length;
    const runEntries = entries.filter(entry => entry.run_id === runId);
    if (!runEntries.length) { out.tasks_without_run_entries.push(taskId); continue; }
    out.tasks++;
    out.entries += runEntries.length;
    for (const entry of runEntries) out.by_result_state[entry.result_state] = (out.by_result_state[entry.result_state] || 0) + 1;
  }
  return out;
}

async function validateReview(reviewFile) {
  const review = JSON.parse(await fs.readFile(reviewFile, 'utf8'));
  const failures = [];
  let checked = 0;
  for (const task of review.tasks || []) {
    if (task.verdict !== 'approve') continue;
    checked++;
    if (!task.report_ref) { failures.push({ task_id: task.task_id, error: 'missing report_ref' }); continue; }
    try { await fs.access(path.resolve(task.report_ref)); } catch { failures.push({ task_id: task.task_id, error: `report_ref missing: ${task.report_ref}` }); }
    const entries = await readEntries(task.task_id);
    const runEntries = entries.filter(entry => entry.run_id === review.run_id);
    if (!runEntries.length) { failures.push({ task_id: task.task_id, error: 'no ledger entries for run' }); continue; }
    if (!runEntries.some(entry => entry.next_route)) failures.push({ task_id: task.task_id, error: 'no next_route recorded' });
    const seen = new Set();
    for (const entry of runEntries) {
      if (seen.has(entry.query_hash)) failures.push({ task_id: task.task_id, error: `duplicate query within run: ${entry.provider} ${entry.query}` });
      seen.add(entry.query_hash);
    }
    const earlierHashes = new Set(entries.filter(entry => entry.run_id !== review.run_id).map(entry => entry.query_hash));
    if (runEntries.every(entry => earlierHashes.has(entry.query_hash))) failures.push({ task_id: task.task_id, error: 'all run queries repeat earlier ledger entries' });
  }
  return { review: reviewFile, run_id: review.run_id, approved_tasks_checked: checked, failures, ok: failures.length === 0 };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const cmd = args[0];
  let output;
  if (cmd === 'append') {
    const taskId = opt('task'), runId = opt('run'), worker = opt('worker'), input = opt('input');
    if (!taskId || !runId || !worker || !input) throw new Error('append requires --task --run --worker --input');
    if (!identifier(runId) || !identifier(worker)) throw new Error('Invalid run/worker');
    const entry = JSON.parse(await fs.readFile(input, 'utf8'));
    entry.run_id = entry.run_id || runId; entry.worker_id = entry.worker_id || worker;
    if (entry.run_id !== runId || entry.worker_id !== worker) throw new Error('Entry run/worker mismatch');
    output = await appendObject(taskId, entry);
  } else if (cmd === 'list') {
    const taskId = opt('task'); if (!identifier(taskId)) throw new Error('list requires --task');
    const limit = Number(opt('limit') || 50);
    const entries = await readEntries(taskId);
    output = { task_id: taskId, total: entries.length, entries: entries.slice(-limit) };
  } else if (cmd === 'check') {
    const taskId = opt('task'), provider = opt('provider'), query = opt('query');
    if (!identifier(taskId) || !provider || !query) throw new Error('check requires --task --provider --query');
    output = await checkDuplicate(taskId, provider, query);
  } else if (cmd === 'summary') {
    const runId = opt('run'); if (!identifier(runId)) throw new Error('summary requires --run');
    output = await summary(runId);
  } else if (cmd === 'validate') {
    const review = opt('review'); if (!review) throw new Error('validate requires --review');
    output = await validateReview(review);
    if (!output.ok) process.exitCode = 1;
  } else {
    throw new Error('Usage: node scripts/search-ledger.mjs <append|list|check|summary|validate> ...');
  }
  console.log(JSON.stringify(output, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
