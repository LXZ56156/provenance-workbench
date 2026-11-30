#!/usr/bin/env node
/**
 * Detect multi-scene clips from OCR performer labels.
 *
 * A single task-level candidate is invalid when a clip contains several
 * performers/scenes. This script groups OCR-labeled frames into segments and
 * marks compilations. It never changes task state or writes the cloud.
 *
 * Usage: node scripts/build-video-segments.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ocrFile = path.join(ROOT, 'data/mike/ocr-evidence.json');
const hintsFile = path.join(ROOT, 'data/mike/actor-hints.json');
const outFile = path.join(ROOT, 'data/mike/segments.json');
const ocr = JSON.parse(fs.readFileSync(ocrFile, 'utf8'));
const hints = JSON.parse(fs.readFileSync(hintsFile, 'utf8'));
const hintsByTask = new Map((hints.results || []).map(task => [task.task_id, task]));

const normalize = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const timestamp = ref => {
  const match = /-(\d+(?:\.\d+)?)s-/.exec(String(ref || ''));
  return match ? Number(match[1]) : null;
};
const brandStudio = new Map([
  ['EVIL ANGEL', 'evilangel'], ['PERVCITY', 'pervcity'],
  ['TRUE ANAL', 'trueanal'], ['ALL ANAL', 'allanal'],
  ['NYMPHO', 'nympho'], ['SWALLOWED', 'swallowed'], ['ANAL ONLY', 'analonly'],
]);

const report = { schema_version: 1, generated_at_utc: new Date().toISOString(),
  tasks: [], compilation_tasks: 0, task_state_changed: false, cloud_writes: 0 };
for (const task of ocr.tasks || []) {
  const hint = hintsByTask.get(task.task_id);
  const ocrActors = (hint?.actors || []).filter(actor => (actor.source_kinds || []).includes('ocr_frame'));
  const rows = (task.frames || []).map(frame => {
    const text = normalize(frame.text);
    const performers = ocrActors.filter(actor => text.includes(normalize(actor.name)))
      .map(actor => actor.name);
    const studios = (frame.brands || []).map(brand => brandStudio.get(brand)).filter(Boolean);
    return { path: frame.path, seconds: timestamp(frame.path), text: frame.text || '',
      performers, studios };
  }).filter(row => row.seconds !== null).sort((a, b) => a.seconds - b.seconds);

  const segments = [];
  let carriedStudio = null;
  for (const row of rows) {
    // Watermark OCR can miss a frame; carry the last known studio forward so a
    // missing brand does not split a scene.
    if (row.studios.length) carriedStudio = row.studios[0];
    const performer = row.performers[0] || null;
    const studio = carriedStudio;
    const previous = segments.at(-1);
    // Unlabeled frames belong to the current segment, not a new one. A
    // performer change or a studio change within the same performer (Gia
    // TrueAnal -> Gia AnalOnly) starts a new scene.
    const performerChanged = Boolean(performer && previous?.performer && performer !== previous.performer);
    const studioChanged = Boolean(studio && previous?.studio && studio !== previous.studio);
    if (!previous && !performer && !studio) continue;
    if (!previous || performerChanged || studioChanged) {
      const key = performer || studio || previous?.key || 'unlabeled';
      segments.push({ key, performer, studio, performers: new Set(row.performers),
        studios: new Set(row.studios), frames: [], start_seconds: row.seconds, end_seconds: row.seconds });
    }
    const segment = segments.at(-1);
    if (performer && !segment.performer) segment.performer = performer;
    if (studio && !segment.studio) segment.studio = studio;
    row.performers.forEach(value => segment.performers.add(value));
    row.studios.forEach(value => segment.studios.add(value));
    segment.frames.push(row.path);
    segment.end_seconds = row.seconds;
  }
  const serialized = segments.map(segment => ({
    key: segment.key, start_seconds: segment.start_seconds, end_seconds: segment.end_seconds,
    performers: [...segment.performers].sort(), studios: [...segment.studios].sort(),
    frames: segment.frames,
  }));
  const performers = new Set(serialized.flatMap(segment => segment.performers));
  const studios = new Set(serialized.flatMap(segment => segment.studios));
  // Missing labels are not evidence of a new scene; only conflicting performer
  // or studio labels are.
  const compilation = performers.size > 1 || studios.size > 1;
  if (compilation) report.compilation_tasks++;
  report.tasks.push({ task_id: task.task_id, compilation, performers: [...performers].sort(),
    studios: [...studios].sort(), segments: serialized });
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ out: outFile, tasks: report.tasks.length,
  compilation_tasks: report.compilation_tasks, cloud_writes: 0 }, null, 2));
