#!/usr/bin/env node
/**
 * Actor-first Mike candidate retrieval.
 *
 * Reads data/mike/index.json and data/mike/actor-hints.json, then ranks Mike
 * scenes by official cast overlap, runtime, title and date. It is a candidate
 * generator only; no task or cloud writes.
 *
 * Usage: node scripts/build-mike-candidates.mjs --top 20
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
const topN = Math.max(1, Math.min(Number(arg('top', '20')) || 20, 100));
const outFile = path.resolve(arg('out', path.join(ROOT, 'data/mike/candidates.json')));
const queueFile = path.resolve(arg('queue', path.join(ROOT, 'runs/optimization-20261025/review-queue.json')));
const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mike/index.json'), 'utf8'));
const hints = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/mike/actor-hints.json'), 'utf8'));
const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
const spriteFile = path.join(ROOT, 'data/mike/evilangel-sprites.json');
const spriteByScene = new Map(fs.existsSync(spriteFile)
  ? JSON.parse(fs.readFileSync(spriteFile, 'utf8')).results
    .filter(row => row.status === 'fetched').map(row => [row.scene_id, row.sprite_path])
  : []);
const ocrFile = path.join(ROOT, 'data/mike/ocr-evidence.json');
const ocrByTask = new Map(fs.existsSync(ocrFile)
  ? JSON.parse(fs.readFileSync(ocrFile, 'utf8')).tasks.map(task => [task.task_id, task]) : []);
const brandStudio = new Map([
  ['EVIL ANGEL', 'evilangel'], ['PERVCITY', 'pervcity'],
  ['TRUE ANAL', 'trueanal'], ['ALL ANAL', 'allanal'],
  ['NYMPHO', 'nympho'], ['SWALLOWED', 'swallowed'], ['ANAL ONLY', 'analonly'],
]);
function ocrBrandsFor(taskId) {
  const task = ocrByTask.get(taskId);
  if (!task) return [];
  return [...new Set((task.frames || []).flatMap(frame => frame.brands || []))].sort();
}

const normalize = value => String(value || '').toLowerCase().normalize('NFKD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
const words = value => normalize(value).replace(/[^a-z0-9]+/g, ' ').split(/\s+/).filter(word => word.length > 1);
const parseRuntime = value => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  return match[3] ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
};
const parseDate = value => {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : null;
};
function jaccard(left, right) {
  const a = new Set(left), b = new Set(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / (a.size + b.size - common);
}
function taskPostDate(text) {
  const match = /Post(\d{4})[.\-](\d{2})[.\-](\d{2})/i.exec(text);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

const scenes = [...index.confirmed, ...index.site_prior].map(scene => ({
  ...scene,
  actor_keys: new Set([...(scene.models || []), ...(scene.all_actors || [])].map(normalize)),
}));
const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
// Prefer the largest public preview: 412x231 thumbnails are not enough for
// geometry on same-set/same-performer scenes.
const previewStmt = db.prepare(`SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' AND path IS NOT NULL
  ORDER BY width DESC, fetched_at_utc LIMIT 6`);
const hintsByTask = new Map((hints.results || []).map(row => [row.task_id, row]));

const results = [];
for (const item of queue.items || []) {
  const taskFile = path.join(ROOT, 'state/tasks', `${item.task_id}.json`);
  if (!fs.existsSync(taskFile)) continue;
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const hint = hintsByTask.get(item.task_id);
  const actorNames = (hint?.actors || []).map(actor => ({ ...actor, key: normalize(actor.name) }));
  const nonMikeActors = actorNames.filter(actor => !actor.mike);
  const nonMikeKeys = new Set(nonMikeActors.map(actor => actor.key));
  const actorWeight = actor => {
    const kinds = new Set(actor.source_kinds || []);
    if (kinds.has('task_name') || kinds.has('task_member') || kinds.has('task_blocker')) return 70;
    if (kinds.has('google_lens_title') || kinds.has('google_lens_result_text')) return 70;
    if (kinds.has('yandex_title') || kinds.has('yandex_result_text')) return 65;
    if (kinds.has('ocr_frame')) return 60;
    if (kinds.has('task_evidence_ref')) return 45;
    if (kinds.has('ocr_candidate')) return 30;
    return 20; // catalog_candidate: weak, often from the old generic top-1
  };
  const nonMikeWeight = new Map(nonMikeActors.map(actor => [actor.key, actorWeight(actor)]));
  const fullText = JSON.stringify(task);
  const taskSeconds = parseRuntime(task.metadata?.duration_seconds || task.metadata?.duration || null);
  const postDate = taskPostDate(fullText);
  const taskWords = words(`${task.metadata?.name || ''} ${task.members?.[0]?.path || ''}`);
  const targetBrands = ocrBrandsFor(item.task_id);
  const targetStudios = new Set(targetBrands.map(brand => brandStudio.get(brand)).filter(Boolean));
  const scored = [];
  for (const scene of scenes) {
    const nonMikeHits = [...scene.actor_keys].filter(key => nonMikeKeys.has(key));
    const confirmedCast = scene.cast_kind === 'actor_field' || scene.cast_kind === 'model_field';
    if (nonMikeKeys.size && !nonMikeHits.length && !confirmedCast) continue;
    if (!nonMikeKeys.size && !scene.actor_keys.has('mike adriano') && scene.cast_kind === 'site_prior' && hint?.mike_hint) {
      // A Mike-owned site with no cast confirmation is still allowed as a weaker candidate.
    }
    let score = 0;
    const reasons = [];
    // Mike is the constant in every candidate; only a non-Mike performer is
    // discriminating. Rewarding Mike alone promoted arbitrary EvilAngel scenes.
    if (nonMikeHits.length) {
      const weights = nonMikeHits.map(key => nonMikeWeight.get(key) || 20);
      const actorScore = Math.max(...weights) + Math.min(15, (weights.length - 1) * 5);
      score += actorScore;
      reasons.push(`actor_overlap:${nonMikeHits.join('|')}:${actorScore}`);
    } else if (scene.actor_keys.has('mike adriano')) {
      score += 5;
      reasons.push('mike_only');
    }
    const ocrStudioMatch = targetStudios.size > 0 && targetStudios.has(scene.studio);
    if (ocrStudioMatch) { score += 50; reasons.push(`ocr_studio:${scene.studio}`); }
    else if (targetStudios.size === 1) { score -= 25; reasons.push('ocr_studio_mismatch'); }
    if (scene.cast_kind === 'actor_field') { score += 25; reasons.push('mike_actor_field'); }
    else if (scene.cast_kind === 'model_field') { score += 20; reasons.push('mike_model_field'); }
    else { score += 5; reasons.push('mike_site_prior'); }
    let runtimeDelta = null;
    if (taskSeconds && scene.runtime_seconds) {
      runtimeDelta = Math.abs(taskSeconds - Number(scene.runtime_seconds));
      if (runtimeDelta <= 2) { score += 30; reasons.push(`runtime_exact:${runtimeDelta}s`); }
      else if (runtimeDelta <= 8) { score += 22; reasons.push(`runtime_close:${runtimeDelta}s`); }
      else if (runtimeDelta <= 30) { score += 10; reasons.push(`runtime_near:${runtimeDelta}s`); }
      else if (runtimeDelta <= 300) { score += 4; reasons.push(`runtime_near_wide:${runtimeDelta}s`); }
    }
    const titleScore = jaccard(words(scene.title), taskWords);
    if (titleScore >= 0.3) { score += Math.round(titleScore * 20); reasons.push(`title:${titleScore.toFixed(2)}`); }
    const sceneDate = parseDate(scene.date);
    if (postDate && sceneDate && Math.abs(postDate - sceneDate) <= 45 * 86400000) {
      score += 6; reasons.push('date_within_45d');
    }
    if (score <= 0) continue;
    scored.push({
      scene_id: scene.scene_id, studio: scene.studio, url: scene.url, title: scene.title,
      date: scene.date, runtime: scene.runtime, runtime_seconds: scene.runtime_seconds,
      models: scene.models, all_actors: scene.all_actors, cast_kind: scene.cast_kind,
      on_camera: scene.on_camera, cast_evidence: scene.cast_evidence,
      score, reasons, actor_hits: nonMikeHits, runtime_delta_seconds: runtimeDelta,
      title_jaccard: Number(titleScore.toFixed(3)),
      ocr_studio_match: ocrStudioMatch,
      sprite_path: spriteByScene.get(scene.scene_id) || null,
    });
  }
  scored.sort((left, right) => right.score - left.score || left.title.localeCompare(right.title));
  const top = scored.slice(0, topN).map(candidate => {
    const localPreviews = previewStmt.all(candidate.scene_id).map(row => row.path);
    return { ...candidate, local_previews: localPreviews, preview_count: localPreviews.length };
  });
  results.push({
    task_id: item.task_id, task_name: task.metadata?.name || null, duration_seconds: taskSeconds,
    mike_hint: Boolean(hint?.mike_hint), actor_hints: actorNames.map(actor => actor.name),
    ocr_brands: targetBrands, candidates: top, candidate_count: scored.length,
  });
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), top_n: topN,
  tasks: results.length, tasks_with_candidates: results.filter(row => row.candidates.length).length,
  tasks_without_candidates: results.filter(row => !row.candidates.length).length,
  cloud_writes: 0, task_state_changed: false, results };
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
db.close();
console.log(JSON.stringify({ output: outFile, tasks: report.tasks, tasks_with_candidates: report.tasks_with_candidates,
  tasks_without_candidates: report.tasks_without_candidates, cloud_writes: 0 }, null, 2));
