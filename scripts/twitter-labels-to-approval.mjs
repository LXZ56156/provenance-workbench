#!/usr/bin/env node
/**
 * Read workbench `correct` labels and write pending approval drafts.
 *
 * Default: dry-run. `--write` writes only
 * `research/items/<ID>/twitter-label-approval-draft.json`.
 * It never writes `archive-approval.json`, never marks approved, never writes
 * the cloud.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApprovalDraft } from './lib/twitter-label-approval.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}
function relative(file) { return path.relative(ROOT, file).replaceAll('\\', '/'); }

const labelsDir = path.resolve(ROOT, arg('labels-dir', 'data/twitter-match/labels'));
const resultsPath = path.resolve(ROOT, arg('results', 'runs/twitter-match-current/results.json'));
const outDir = path.resolve(ROOT, arg('out-dir', 'research/items'));
const onlyTask = arg('task', null);
const write = flag('write');
const results = readJson(resultsPath, null);
if (!results || !Array.isArray(results.tasks)) {
  console.error(JSON.stringify({ error: 'RESULTS_MISSING', path: relative(resultsPath) }));
  process.exit(1);
}
if (!fs.existsSync(labelsDir)) {
  console.log(JSON.stringify({ labels_dir: relative(labelsDir), labels: 0, pending: 0, written: 0, skipped: 0, cloud_writes: 0 }, null, 2));
  process.exit(0);
}
const resultById = new Map(results.tasks.map(task => [task.task_id, task]));
const labelFiles = fs.readdirSync(labelsDir)
  .filter(name => /^TW-.*\.json$/.test(name) && !name.endsWith('.segments.json'))
  .filter(name => !onlyTask || name === `${onlyTask}.json`)
  .sort();
const summary = { labels_dir: relative(labelsDir), labels: 0, correct: 0, pending: 0, rejected: 0,
  written: 0, skipped: 0, rows: [], cloud_writes: 0, dry_run: !write };
for (const name of labelFiles) {
  const label = readJson(path.join(labelsDir, name), null);
  if (!label?.task_id) { summary.skipped += 1; continue; }
  summary.labels += 1;
  const taskId = label.task_id;
  const result = resultById.get(taskId) || null;
  const taskPath = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  const task = readJson(taskPath, null);
  const approvedPath = path.join(outDir, taskId, 'archive-approval.json');
  const existingApproval = readJson(approvedPath, null);
  const row = { task_id: taskId, label: label.label, status: null, reason: null, draft_ref: null };
  if (existingApproval?.status === 'approved') {
    row.status = 'skipped'; row.reason = 'existing_approved'; summary.skipped += 1;
    summary.rows.push(row); continue;
  }
  if (label.label === 'correct') summary.correct += 1;
  const draft = buildApprovalDraft({ label, task, result, runId: results.run_id });
  row.status = draft.status;
  if (draft.status !== 'pending') {
    row.reason = draft.checks.find(check => !check.ok && check.name !== 'age_authorization_evidence')?.name || 'not_pending';
    summary.rejected += 1;
  } else {
    summary.pending += 1;
  }
  const draftPath = path.join(outDir, taskId, 'twitter-label-approval-draft.json');
  row.draft_ref = relative(draftPath);
  if (write) {
    writeJsonAtomic(draftPath, draft);
    summary.written += 1;
    row.written = true;
  }
  summary.rows.push(row);
}
console.log(JSON.stringify(summary, null, 2));
