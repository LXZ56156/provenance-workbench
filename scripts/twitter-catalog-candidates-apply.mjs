#!/usr/bin/env node
/**
 * Apply catalog-match candidate files as a fallback research-candidate source.
 *
 * Writes only `research/items/<ID>/catalog-candidates.json` and never
 * overwrites a non-empty `candidates.json`. Default: dry-run. `--write` writes.
 * No cloud writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogCandidatePayload } from './lib/twitter-catalog-candidates.mjs';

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

const runId = arg('run', null);
const candidatesDir = path.resolve(ROOT, arg('candidates-dir',
  runId ? `runs/${runId}/coordinator/candidates` : 'runs/catalog-first-20261027/coordinator/candidates'));
const matchesRef = arg('matches', null);
const write = flag('write');
const force = flag('force');
const summaryPath = path.resolve(ROOT, arg('summary',
  runId ? `runs/${runId}/coordinator/catalog-fallback-summary.json`
    : 'runs/catalog-first-20261027/coordinator/catalog-fallback-summary.json'));
if (!fs.existsSync(candidatesDir)) {
  console.error(JSON.stringify({ error: 'CANDIDATES_DIR_MISSING', path: relative(candidatesDir) }));
  process.exit(1);
}
const files = fs.readdirSync(candidatesDir).filter(name => /^TW-.*\.json$/.test(name)).sort();
const summary = { candidates_dir: relative(candidatesDir), files: files.length, written: 0, skipped: 0,
  skipped_by_reason: {}, rows: [], cloud_writes: 0, dry_run: !write };
for (const name of files) {
  const taskId = name.replace(/\.json$/, '');
  const taskPath = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  const task = readJson(taskPath, null);
  if (!task || ['archived', 'complete'].includes(task.status)) {
    summary.skipped += 1; summary.skipped_by_reason.no_task = (summary.skipped_by_reason.no_task || 0) + 1;
    continue;
  }
  const currentPath = path.join(ROOT, 'research/items', taskId, 'candidates.json');
  const current = readJson(currentPath, null);
  if (Array.isArray(current?.candidates) && current.candidates.length) {
    summary.skipped += 1; summary.skipped_by_reason.existing_candidates = (summary.skipped_by_reason.existing_candidates || 0) + 1;
    continue;
  }
  const targetPath = path.join(ROOT, 'research/items', taskId, 'catalog-candidates.json');
  if (fs.existsSync(targetPath) && !force) {
    summary.skipped += 1; summary.skipped_by_reason.existing_catalog_candidates = (summary.skipped_by_reason.existing_catalog_candidates || 0) + 1;
    continue;
  }
  const payload = readJson(path.join(candidatesDir, name), null);
  const candidates = payload?.candidates || [];
  if (!candidates.length) {
    summary.skipped += 1; summary.skipped_by_reason.no_candidates = (summary.skipped_by_reason.no_candidates || 0) + 1;
    continue;
  }
  const draft = buildCatalogCandidatePayload({
    taskId, candidates, matchesRef: matchesRef || payload.catalog_match_report || null,
  });
  if (!draft.candidates.length) {
    summary.skipped += 1; summary.skipped_by_reason.no_mappable_candidates = (summary.skipped_by_reason.no_mappable_candidates || 0) + 1;
    continue;
  }
  if (write) {
    writeJsonAtomic(targetPath, draft);
    summary.written += 1;
  }
  summary.rows.push({ task_id: taskId, candidates: draft.candidates.length, ref: relative(targetPath), written: write });
}
summary.summary_ref = relative(summaryPath);
if (write) writeJsonAtomic(summaryPath, summary);
console.log(JSON.stringify(summary, null, 2));
