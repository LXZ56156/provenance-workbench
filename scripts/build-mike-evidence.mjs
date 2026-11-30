#!/usr/bin/env node
/**
 * Assemble local frames + Mike candidate galleries into a matcher manifest.
 * Read-only: no task, cloud or gallery writes.
 *
 * Usage: node scripts/build-mike-evidence.mjs --task TW-0119,TW-0406 --candidates 5 --frames 12
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFrameIndex, findFrames } from './lib/auto-pipeline.mjs';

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
const tasksArg = list('task');
const limit = Number(arg('limit', '0'));
const candidatesPerTask = Math.max(1, Math.min(Number(arg('candidates', '5')) || 5, 20));
const frameLimit = Math.max(3, Math.min(Number(arg('frames', '12')) || 12, 20));
const outFile = path.resolve(arg('out', path.join(ROOT, 'runs/mike-strong-match-20261025/input.json')));
const candidatesFile = path.join(ROOT, 'data/mike/candidates.json');
if (!fs.existsSync(candidatesFile)) throw new Error('data/mike/candidates.json missing');
const candidates = JSON.parse(fs.readFileSync(candidatesFile, 'utf8'));
const candidateByTask = new Map((candidates.results || []).map(result => [result.task_id, result]));
const taskIds = (tasksArg.length ? tasksArg : [...candidateByTask.keys()]).slice(0, limit > 0 ? limit : undefined);
const frameIndex = buildFrameIndex(ROOT);
const tasks = [];
for (const taskId of taskIds) {
  const taskFile = path.join(ROOT, 'state/tasks', `${taskId}.json`);
  if (!fs.existsSync(taskFile)) continue;
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const frames = findFrames(ROOT, task, frameIndex, frameLimit).map(file => path.relative(ROOT, file).replaceAll('\\', '/'));
  const candidate = candidateByTask.get(taskId);
  const galleryCandidates = (candidate?.candidates || [])
    .filter(row => (row.local_previews || []).length > 0)
    .slice(0, candidatesPerTask)
    .map(row => ({
      scene_id: row.scene_id, studio: row.studio, url: row.url, title: row.title,
      cast_kind: row.cast_kind, on_camera: row.on_camera, cast_evidence: row.cast_evidence,
      score: row.score, reasons: row.reasons, previews: row.local_previews,
      sprite_path: row.sprite_path || null,
    }));
  tasks.push({ task_id: taskId, frames, candidates: galleryCandidates,
    candidate_count: candidate?.candidate_count || 0, mike_hint: candidate?.mike_hint || false,
    actor_hints: candidate?.actor_hints || [] });
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), frame_limit: frameLimit,
  candidates_per_task: candidatesPerTask, tasks: tasks.length,
  tasks_with_frames: tasks.filter(task => task.frames.length).length,
  tasks_with_candidates: tasks.filter(task => task.candidates.length).length,
  cloud_writes: 0, task_state_changed: false, items: tasks };
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output: outFile, tasks: report.tasks, tasks_with_frames: report.tasks_with_frames,
  tasks_with_candidates: report.tasks_with_candidates, cloud_writes: 0 }, null, 2));
