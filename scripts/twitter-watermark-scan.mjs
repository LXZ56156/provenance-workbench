#!/usr/bin/env node
/**
 * Run local OCR on target frames and extract watermark domains/handles.
 *
 * No network, no full media, no cloud writes. The output is evidence for the
 * official-page lookup stage, not a scene confirmation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractWatermarks, extractWatermarkVotes } from './lib/twitter-watermark.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}
function now() { return new Date().toISOString(); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`);
  try { fs.renameSync(temporary, file); }
  catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}
function relative(file) { return path.relative(ROOT, file).replaceAll('\\', '/'); }
function log(message) { console.log(`[${now()}] ${message}`); }
function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd: ROOT, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stderr || ''}`)) : resolve(stdout));
  });
}

const runId = arg('run-id', `twitter-watermark-${stamp()}`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) throw new Error('INVALID_RUN_ID');
const write = flag('write');
const resultsPath = path.resolve(ROOT, arg('results', 'runs/twitter-match-current/results.json'));
const results = readJson(resultsPath, null);
if (!Array.isArray(results?.tasks)) throw new Error(`RESULTS_MISSING:${resultsPath}`);
const only = new Set(String(arg('tasks', '')).split(',').map(value => value.trim()).filter(Boolean));
const tasks = results.tasks.filter(task => (!only.size || only.has(task.task_id))
  && Array.isArray(task.frames) && task.frames.length);
const runDir = path.join(ROOT, 'runs', runId);
const summaryPath = path.join(runDir, 'summary.json');
const python = path.join(ROOT, '.venv-vision', 'Scripts', 'python.exe');
const ocrScript = path.join(ROOT, 'scripts/ocr-evidence.py');
if (!fs.existsSync(python)) throw new Error('VISION_PYTHON_MISSING');

const summary = { schema_version: 1, run_id: runId, started_at_utc: now(), results_ref: relative(resultsPath),
  tasks: tasks.length, frames: 0, handles: 0, brands: 0, errors: 0, rows: [], cloud_writes: 0, network_calls: 0 };
for (const task of tasks) {
  const taskId = task.task_id;
  const frames = task.frames.filter(ref => typeof ref === 'string');
  const textCandidates = readJson(path.join(ROOT, 'research/items', taskId, 'image-text-candidates.json'), null);
  const leadThumbnails = [...new Set((textCandidates?.external_leads || [])
    .flatMap(lead => lead.sources || []).map(source => source.thumbnail_path).filter(Boolean))].slice(0, 12);
  const images = [...new Set([...frames, ...leadThumbnails])];
  const temp = path.join(runDir, `${taskId}-ocr.json`);
  const row = { task_id: taskId, frames: frames.length, lead_thumbnails: leadThumbnails.length };
  try {
    await run(python, [ocrScript, '--images', images.join(','), '--out', temp]);
    const ocr = readJson(temp, { images: [] });
    const texts = (ocr.images || []).map(item => item.text || '');
    const watermark = extractWatermarks(texts);
    const votes = extractWatermarkVotes(ocr.images || []);
    watermark.votes = votes;
    watermark.confident_brands = votes.confident_brands;
    watermark.confident_handles = votes.confident_handles;
    const payload = { schema_version: 1, task_id: taskId, generated_at_utc: now(),
      source: 'local_ocr', results_ref: relative(resultsPath), frames: ocr.images || [],
      lead_thumbnails: leadThumbnails, watermark, cloud_writes: 0, network_calls: 0 };
    const target = path.join(ROOT, 'research/items', taskId, 'watermark-evidence.json');
    if (write) writeJsonAtomic(target, payload);
    Object.assign(row, { ref: relative(target), handles: watermark.handles.length,
      brands: watermark.brands.length, domains: watermark.domains.slice(0, 8), written: write });
    summary.frames += images.length;
    summary.handles += watermark.handles.length;
    summary.brands += watermark.brands.length;
    log(`task ${taskId} images=${images.length} handles=${watermark.handles.map(item => item.handle).join(',') || '-'} brands=${watermark.brands.join(',') || '-'}`);
  } catch (error) {
    summary.errors += 1;
    row.error = String(error?.message || error).slice(0, 300);
    log(`task ${taskId} error ${row.error.slice(0, 160)}`);
  }
  summary.rows.push(row);
}
summary.finished_at_utc = now();
summary.summary_ref = relative(summaryPath);
if (write) writeJsonAtomic(summaryPath, summary);
console.log(JSON.stringify({ run_id: runId, write, summary_ref: relative(summaryPath),
  totals: { tasks: summary.tasks, frames: summary.frames, handles: summary.handles,
    brands: summary.brands, errors: summary.errors }, rows: summary.rows, cloud_writes: 0 }, null, 2));
