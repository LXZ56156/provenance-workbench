#!/usr/bin/env node
/**
 * Candidate list per OCR-labelled segment (for compilations).
 * Read-only local pass; no task/cloud writes.
 *
 * Usage: node scripts/build-segment-candidates.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { openCatalogDb } from './lib/catalog-db.mjs';

const ROOT = process.cwd();
const segments = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mike/segments.json'), 'utf8'));
const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mike/index.json'), 'utf8'));
const scenes = [...index.confirmed, ...index.site_prior];
const normalize = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const actorKeys = scene => new Set([...(scene.models || []), ...(scene.all_actors || [])]
  .map(value => normalize(typeof value === 'string' ? value : value.name)));

const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
// Prefer the largest public preview: 412x231 thumbnails are not enough for
// geometry on same-set/same-performer scenes.
const previewStmt = db.prepare(`SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL
  ORDER BY width DESC, fetched_at_utc LIMIT 6`);
const output = { schema_version: 1, generated_at_utc: new Date().toISOString(),
  tasks: [], cloud_writes: 0, task_state_changed: false };
for (const task of segments.tasks || []) {
  if (!task.compilation) continue;
  const segmentsOut = [];
  for (const segment of task.segments) {
    const performerKeys = (segment.performers || []).map(normalize);
    if (!performerKeys.length) continue;
    const studios = new Set(segment.studios || []);
    const scored = [];
    for (const scene of scenes) {
      const keys = actorKeys(scene);
      const hits = performerKeys.filter(key => keys.has(key));
      if (!hits.length) continue;
      if (studios.size && !studios.has(scene.studio)) continue;
      const confirmed = scene.cast_kind === 'actor_field' || scene.cast_kind === 'model_field';
      scored.push({ scene_id: scene.scene_id, studio: scene.studio, title: scene.title,
        url: scene.url, cast_kind: scene.cast_kind, models: scene.models, all_actors: scene.all_actors,
        score: hits.length * 100 + (confirmed ? 20 : 5), actor_hits: hits,
        previews: previewStmt.all(scene.scene_id).map(row => row.path) });
    }
    scored.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
    segmentsOut.push({ start_seconds: segment.start_seconds, end_seconds: segment.end_seconds,
      performers: segment.performers, studios: segment.studios, frames: segment.frames,
      candidates: scored.slice(0, 10) });
  }
  output.tasks.push({ task_id: task.task_id, segments: segmentsOut });
}
const outFile = path.join(ROOT, 'data/mike/segment-candidates.json');
fs.writeFileSync(outFile, `${JSON.stringify(output, null, 2)}\n`);
const inputIndex = process.argv.indexOf('--matcher-input');
if (inputIndex >= 0 && inputIndex + 1 < process.argv.length) {
  const inputFile = path.resolve(process.argv[inputIndex + 1]);
  const items = output.tasks.flatMap(task => task.segments.map(segment => ({
    task_id: `${task.task_id}-seg-${segment.start_seconds}`,
    frames: segment.frames,
    candidates: segment.candidates.map(candidate => ({
      scene_id: candidate.scene_id, title: candidate.title, studio: candidate.studio,
      url: candidate.url, cast_kind: candidate.cast_kind, previews: candidate.previews,
    })),
  })));
  fs.mkdirSync(path.dirname(inputFile), { recursive: true });
  fs.writeFileSync(inputFile, `${JSON.stringify({ schema_version: 1, items }, null, 2)}\n`);
  console.log(JSON.stringify({ matcher_input: inputFile, items: items.length }, null, 2));
}
db.close();
console.log(JSON.stringify({ out: outFile, tasks: output.tasks.length,
  segments: output.tasks.reduce((sum, task) => sum + task.segments.length, 0), cloud_writes: 0 }, null, 2));
