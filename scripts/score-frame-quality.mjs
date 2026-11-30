#!/usr/bin/env node
/**
 * Score local frames and write state/auto/frame-quality.json. Read-only with
 * respect to tasks, frames and cloud; only the local quality index is written.
 *
 * Usage:
 *   node scripts/score-frame-quality.mjs
 *   node scripts/score-frame-quality.mjs --limit 20
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFrameIndex } from './lib/auto-pipeline.mjs';
import { rankFrameRecords } from './lib/frame-quality.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const limit = Number(arg('limit', '0'));
const keep = Math.max(1, Math.min(Number(arg('keep', '3')) || 3, 20));
const outFile = path.resolve(arg('out', path.join(ROOT, 'state/auto/frame-quality.json')));
const python = process.env.PIKPAK_FRAME_PYTHON || path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
if (!fs.existsSync(python)) throw new Error(`vision python missing: ${python}`);

const index = buildFrameIndex(ROOT);
let taskIds = [...index.keys()].sort();
if (limit > 0) taskIds = taskIds.slice(0, limit);
const allRefs = [];
const refsByTask = new Map();
for (const taskId of taskIds) {
  const refs = [...new Set(index.get(taskId) || [])].filter(ref => fs.existsSync(ref));
  refsByTask.set(taskId, refs);
  allRefs.push(...refs);
}
if (!allRefs.length) {
  console.log(JSON.stringify({ tasks: 0, frames: 0, output: outFile }, null, 2));
  process.exit(0);
}

function runScorer(paths) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-I', path.join(ROOT, 'scripts/frame-quality.py')],
      { cwd: ROOT, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`frame-quality exited ${code}: ${stderr.slice(0, 500)}`));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error(`invalid JSON: ${stdout.slice(0, 300)}`)); }
    });
    child.stdin.end(JSON.stringify({ paths }));
  });
}

const scored = await runScorer(allRefs);
if (!scored.items?.length) throw new Error(`frame scorer returned no items${scored.error ? `: ${scored.error}` : ''}`);
const byPath = new Map((scored.items || []).map(item => [path.resolve(item.path), item]));
const tasks = {};
let rejected = 0;
for (const [taskId, refs] of refsByTask) {
  const records = refs.map(ref => byPath.get(path.resolve(ref)) || { path: ref, score: -1, valid: false });
  const ranked = rankFrameRecords(records, keep);
  rejected += records.filter(record => record.valid === false || Number(record.score) <= 0).length;
  tasks[taskId] = ranked.map(record => ({ ...record, path: path.relative(ROOT, record.path).replaceAll('\\', '/') }));
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), task_count: Object.keys(tasks).length,
  frame_count: allRefs.length, rejected_or_invalid: rejected, tasks, cloud_writes: 0, task_state_changed: false };
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output: outFile, tasks: report.task_count, frames: report.frame_count,
  rejected_or_invalid: report.rejected_or_invalid, cloud_writes: 0 }, null, 2));
