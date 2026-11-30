#!/usr/bin/env node
/**
 * Extract official performer-name hints from task text and existing image-search
 * result titles. Read-only local pass; no browser, no network, no cloud writes.
 *
 * This is a candidate generator, not confirmation: every hint is matched against
 * the official performer lexicon and keeps the text source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalogDb } from './lib/catalog-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function list(name) {
  const values = [];
  for (let index = 0; index < process.argv.length; index++) {
    if (process.argv[index] === `--${name}` && index + 1 < process.argv.length) {
      values.push(...process.argv[index + 1].split(',').map(value => value.trim()).filter(Boolean));
    }
  }
  return values;
}
function normalize(value) {
  return String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const outFile = path.resolve(arg('out', path.join(ROOT, 'data/mike/actor-hints.json')));
const queueFile = path.resolve(arg('queue', path.join(ROOT, 'runs/optimization-20261025/review-queue.json')));
const explicitTasks = list('task');
const queue = fs.existsSync(queueFile) ? JSON.parse(fs.readFileSync(queueFile, 'utf8')) : { items: [] };
let taskIds = explicitTasks.length ? explicitTasks : queue.items.map(item => item.task_id);
taskIds = [...new Set(taskIds)];

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
const names = db.prepare('SELECT name FROM performers').all().map(row => row.name)
  .map(name => ({ name, key: normalize(name) }))
  .filter(item => item.key.length >= 5 || item.key.includes(' '))
  .sort((left, right) => right.key.length - left.key.length);
const mikeKey = 'mike adriano';

const ocrFile = path.join(ROOT, 'data/mike/ocr-evidence.json');
const ocrByTask = new Map(fs.existsSync(ocrFile)
  ? JSON.parse(fs.readFileSync(ocrFile, 'utf8')).tasks.map(task => [task.task_id, task]) : []);
const jobsByTask = new Map();
const jobsDir = path.join(ROOT, 'state/image-search/jobs');
if (fs.existsSync(jobsDir)) {
  for (const file of fs.readdirSync(jobsDir)) {
    if (!file.endsWith('.json')) continue;
    let job;
    try { job = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8')); } catch { continue; }
    const match = /(TW-\d{4})/.exec(job?.input?.path || '');
    if (!match) continue;
    if (!jobsByTask.has(match[1])) jobsByTask.set(match[1], []);
    jobsByTask.get(match[1]).push(job);
  }
}

function sourcesForTask(taskId, task, item) {
  const sources = [];
  if (task.metadata?.name) sources.push({ kind: 'task_name', text: task.metadata.name });
  for (const member of task.members || []) if (member.path) sources.push({ kind: 'task_member', text: member.path });
  for (const key of ['blocker', 'resume_condition', 'next_action']) {
    if (task[key]) sources.push({ kind: `task_${key}`, text: task[key] });
  }
  for (const ref of task.evidence_refs || []) sources.push({ kind: 'task_evidence_ref', text: ref });
  const ocrTask = ocrByTask.get(taskId);
  for (const frame of ocrTask?.frames || []) {
    if (frame.text) sources.push({ kind: 'ocr_frame', text: frame.text, url: null });
  }
  for (const candidate of ocrTask?.candidates || []) {
    for (const preview of candidate.previews || []) {
      if (preview.text) sources.push({ kind: 'ocr_candidate', text: preview.text, url: null });
    }
  }
  // Candidate titles are deliberately NOT used as an actor-hint source. A
  // wrong candidate title used to inject its cast into the task hints, which
  // then recalled every scene with that cast and reinforced the same error on
  // the next run (the Ana Foxxx / PervCity loop). Hints must come from the
  // task text, OCR of the task's own frames, or image-search result titles.
  for (const job of jobsByTask.get(taskId) || []) {
    for (const [engine, value] of Object.entries(job.engines || {})) {
      // Yandex top matches (rank <= 3) or official/tube links with high relevance
      // can safely provide performer name discovery when Lens misses.
      if (engine === 'yandex') {
        for (const match of (value?.matches || []).slice(0, 3)) {
          if (match.title) sources.push({ kind: 'yandex_top_title', text: match.title, url: match.url || null });
        }
        continue;
      }
      for (const match of value?.matches || []) {
        if (match.title) sources.push({ kind: `${engine}_title`, text: match.title, url: match.url || null });
        if (match.result_text) sources.push({ kind: `${engine}_result_text`, text: match.result_text, url: match.url || null });
      }
    }
  }
  return sources;
}

const tasks = [];
for (const taskId of taskIds) {
  const taskFile = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  if (!fs.existsSync(taskFile)) continue;
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const item = queue.items?.find(row => row.task_id === taskId) || null;
  const sources = sourcesForTask(taskId, task, item);
  const actorHits = new Map();
  for (const source of sources) {
    const text = normalize(source.text);
    if (!text) continue;
    const occupied = new Uint8Array(text.length);
    for (const actor of names) {
      let start = text.indexOf(actor.key);
      while (start >= 0) {
        const end = start + actor.key.length;
        let overlap = false;
        for (let index = start; index < end; index++) if (occupied[index]) { overlap = true; break; }
        if (!overlap) {
          for (let index = start; index < end; index++) occupied[index] = 1;
          if (!actorHits.has(actor.name)) actorHits.set(actor.name, []);
          const hits = actorHits.get(actor.name);
          if (!hits.some(hit => hit.kind === source.kind && hit.url === (source.url || null))) {
            hits.push({ kind: source.kind, url: source.url || null });
          }
        }
        start = text.indexOf(actor.key, start + 1);
      }
    }
  }
  const actors = [...actorHits].map(([name, hits]) => ({ name, mike: normalize(name) === mikeKey,
    source_kinds: [...new Set(hits.map(hit => hit.kind))], hits: hits.slice(0, 20) }))
    .sort((left, right) => Number(right.mike) - Number(left.mike) || right.hits.length - left.hits.length
      || left.name.localeCompare(right.name));
  tasks.push({ task_id: taskId, actor_count: actors.length, mike_hint: actors.some(actor => actor.mike),
    actors, source_count: sources.length });
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), tasks: tasks.length,
  tasks_with_actors: tasks.filter(task => task.actor_count > 0).length,
  tasks_with_mike: tasks.filter(task => task.mike_hint).length,
  actor_lexicon: names.length, cloud_writes: 0, task_state_changed: false, results: tasks };
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
db.close();
console.log(JSON.stringify({ output: outFile, tasks: report.tasks, tasks_with_actors: report.tasks_with_actors,
  tasks_with_mike: report.tasks_with_mike, actor_lexicon: report.actor_lexicon, cloud_writes: 0 }, null, 2));
