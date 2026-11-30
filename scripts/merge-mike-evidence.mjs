#!/usr/bin/env node
/**
 * Attach OCR/logo and face evidence to Mike matcher results.
 *
 * This is a review merge, not a re-match: it never changes strong_local, never
 * writes the cloud and never creates an archive approval.
 *
 * Usage:
 *   node scripts/merge-mike-evidence.mjs \
 *     --results runs/mike-strong-match-20261025/results-sprites-v3.json \
 *     --ocr data/mike/ocr-evidence.json \
 *     --face data/mike/face-evidence.json \
 *     --out runs/mike-strong-match-20261025/results-sprites-v3-multimodal.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { autoPick } from './lib/mike-auto-gate.mjs';

const root = process.cwd();
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
};
const resultsFile = path.resolve(arg('results', 'runs/mike-strong-match-20261025/results-sprites-v3.json'));
const ocrFile = path.resolve(arg('ocr', 'data/mike/ocr-evidence.json'));
const faceFile = path.resolve(arg('face', 'data/mike/face-evidence.json'));
const patchFile = path.resolve(arg('patch', 'data/mike/dino-patch-evidence.json'));
const segmentsFile = path.resolve(arg('segments', 'data/mike/segments.json'));
const segmentResultsFile = path.resolve(arg('segment-results',
  'runs/mike-strong-match-20261025/results-TW-0356-segments.json'));
const segmentAuditFile = path.resolve(arg('segment-audit',
  'data/mike/segment-visual-audit-2026-10-25-v2.json'));
const outFile = path.resolve(arg('out', 'runs/mike-strong-match-20261025/results-sprites-v3-multimodal.json'));

const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const ocr = fs.existsSync(ocrFile) ? JSON.parse(fs.readFileSync(ocrFile, 'utf8')) : { tasks: [] };
const face = fs.existsSync(faceFile) ? JSON.parse(fs.readFileSync(faceFile, 'utf8')) : { tasks: [] };
const patch = fs.existsSync(patchFile) ? JSON.parse(fs.readFileSync(patchFile, 'utf8')) : { tasks: [] };
const segments = fs.existsSync(segmentsFile) ? JSON.parse(fs.readFileSync(segmentsFile, 'utf8')) : { tasks: [] };
const segmentResults = fs.existsSync(segmentResultsFile)
  ? JSON.parse(fs.readFileSync(segmentResultsFile, 'utf8')) : { tasks: [] };
const segmentAudit = fs.existsSync(segmentAuditFile)
  ? JSON.parse(fs.readFileSync(segmentAuditFile, 'utf8')) : { tasks: [] };
const segmentsByTask = new Map((segments.tasks || []).map(task => [task.task_id, task]));
const auditByTask = new Map((segmentAudit.tasks || []).map(task => [task.task_id,
  new Map((task.segments || []).map(row => [Number(row.start_seconds), row]))]));
const segmentResultsByTask = new Map();
for (const result of segmentResults.tasks || []) {
  const match = /^(TW-\d{4})-seg-(\d+(?:\.\d+)?)$/.exec(result.task_id || '');
  if (!match) continue;
  if (!segmentResultsByTask.has(match[1])) segmentResultsByTask.set(match[1], new Map());
  segmentResultsByTask.get(match[1]).set(Number(match[2]), result);
}
const ocrByTask = new Map((ocr.tasks || []).map(task => [task.task_id, task]));
const faceByTask = new Map((face.tasks || []).map(task => [task.task_id, task]));
const patchByTask = new Map((patch.tasks || []).map(task => [task.task_id, task]));
const brandStudio = new Map([
  ['EVIL ANGEL', 'evilangel'], ['PERVCITY', 'pervcity'],
  ['TRUE ANAL', 'trueanal'], ['ALL ANAL', 'allanal'],
  ['NYMPHO', 'nympho'], ['SWALLOWED', 'swallowed'], ['ANAL ONLY', 'analonly'],
]);

function brandsIn(rows) {
  return [...new Set((rows || []).flatMap(row => row.brands || []))].sort();
}


for (const task of results.tasks || []) {
  const ocrTask = ocrByTask.get(task.task_id);
  const faceTask = faceByTask.get(task.task_id);
  const patchTask = patchByTask.get(task.task_id);
  const segmentTask = segmentsByTask.get(task.task_id);
  task.compilation = Boolean(segmentTask?.compilation);
  task.segments = (segmentTask?.segments || []).map(segment => {
    const result = segmentResultsByTask.get(task.task_id)?.get(Number(segment.start_seconds));
    const top = result?.candidates?.[0] || null;
    const auto = autoPick(result?.candidates);
    const audit = auditByTask.get(task.task_id)?.get(Number(segment.start_seconds));
    // The matcher can rank a same-set/same-performer scene above the real
    // scene: SIFT then matches skin/background, not the outfit. When the
    // visual audit names a different candidate, show that candidate; the
    // algorithm's own pick is kept separately for accuracy measurement.
    const override = audit?.scene_id
      ? (result?.candidates || []).find(candidate => candidate.scene_id === audit.scene_id) || null
      : null;
    const shown = override || auto.top || top;
    const match = shown ? {
      scene_id: shown.scene_id, title: shown.title, studio: shown.studio,
      url: shown.url ?? null,
      previews: (shown.previews || []).slice(0, 3),
      segment_review: Boolean(shown.segment_review),
      inliers: shown.signals?.best?.inliers ?? null,
      good: shown.signals?.best?.good ?? null,
      det: shown.signals?.best?.det ?? null,
      dino_best: shown.dino_best ?? null,
      outfit_best: shown.outfit_best ?? null,
      outfit_frames_hit_50: shown.outfit_frames_hit_50 ?? null,
      matcher_top_scene_id: top?.scene_id ?? null,
      matcher_top_title: top?.title ?? null,
      auto_scene_id: auto.top?.scene_id ?? null,
      auto_title: auto.top?.title ?? null,
      auto_score: auto.score,
      auto_margin: auto.margin,
      auto_scene_match: auto.auto,
      auto_agrees_with_audit: Boolean(audit?.scene_id && auto.top?.scene_id === audit.scene_id),
      audit_override: Boolean(override && top && override.scene_id !== top.scene_id),
      audit_candidate_scene_id: audit?.scene_id || null,
    } : null;
    if (match && audit) {
      match.visual_audit = audit.verdict;
      match.audit_note = audit.note;
      if (audit.verdict === 'mismatch') {
        match.segment_review = false;
        match.visual_mismatch = true;
      } else if (audit.verdict === 'correct') {
        match.visual_confirmed_by_claude = true;
        // Geometry-weak visual confirmations stay review-only; do not
        // advertise them as segment_review.
        if (!match.segment_review) match.visual_only = true;
      }
    }
    return { ...segment, match };
  });
  if (task.compilation) task.compilation_note = 'Multiple performer/scene labels detected; task-level candidate is invalid.';
  const targetBrands = brandsIn(ocrTask?.frames);
  const targetStudios = new Set(targetBrands.map(brand => brandStudio.get(brand)).filter(Boolean));
  task.ocr_brands = targetBrands;
  const faceCandidates = new Map((faceTask?.candidates || []).map(candidate => [candidate.scene_id, candidate]));
  for (const candidate of task.candidates || []) {
    const ocrCandidate = (ocrTask?.candidates || []).find(row => row.scene_id === candidate.scene_id);
    const candidateBrands = brandsIn((ocrCandidate?.previews || []));
    const faceRow = faceCandidates.get(candidate.scene_id) || null;
    const patchRow = (patchTask?.candidates || []).find(row => row.scene_id === candidate.scene_id) || null;
    const ocrStudioMatch = targetStudios.size > 0 ? targetStudios.has(candidate.studio) : null;
    const faceBest = faceRow?.best_face_cosine ?? null;
    candidate.ocr = {
      target_brands: targetBrands,
      candidate_brands: candidateBrands,
      studio_match: ocrStudioMatch,
    };
    candidate.face = {
      best_cosine: faceBest,
      frame_faces: faceRow?.frame_faces ?? 0,
      preview_faces: faceRow?.preview_faces ?? 0,
      // Low-resolution/angled faces can collide; require a high score and
      // keep this a review signal rather than an automatic gate.
      review_only: true,
      strong_face_match: faceBest !== null && faceBest >= 0.55,
      review_consistent: faceBest === null ? null : faceBest >= 0.45,
    };
    candidate.patch = patchRow?.best ? {
      best: patchRow.best.best,
      mean: patchRow.best.mean,
      review_only: true,
    } : null;
    candidate.multimodal = {
      geometry: Boolean(candidate.sprite?.verified_frames > 0),
      dino_scene: Boolean((candidate.sprite?.verified_best_dino || 0) >= 0.52),
      ocr_studio: ocrStudioMatch,
      face_review: candidate.face.strong_face_match,
    };
    // Deliberately do not promote this merge to strong; the matcher remains
    // the only writer of strong_local.
    candidate.multimodal_review = Boolean(candidate.multimodal.geometry
      && candidate.multimodal.dino_scene
      && (ocrStudioMatch !== false)
      && (faceBest === null || candidate.face.strong_face_match));
    if (candidate.face.review_consistent === false) {
      // Face is unreliable on angled/low-resolution frames (TW-0076 is a
      // user-confirmed correct match at cosine 0.09). Keep the warning, but
      // do not let face alone erase a geometry-valid review match.
      candidate.review_conflict = 'face_low_similarity';
      candidate.face.warning = true;
    }
    if (task.compilation) {
      candidate.review_match = false;
      candidate.single_frame_review = false;
      candidate.compilation_review_only = true;
    }
  }
  const bestScene = task.best?.scene_id;
  task.best = task.candidates.find(candidate => candidate.scene_id === bestScene)
    || task.candidates[0] || null;
  if (task.compilation && task.best) task.best.review_match = false;
  const taskAuto = autoPick(task.candidates, { strict: true });
  task.auto = {
    scene_id: taskAuto.top?.scene_id || null,
    title: taskAuto.top?.title || null,
    score: taskAuto.score,
    margin: taskAuto.margin,
    // A task-level candidate is invalid for a compilation; its segments must
    // be decided independently.
    auto_scene_match: Boolean(taskAuto.auto && !task.compilation),
  };
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify({ out: outFile, tasks: results.tasks.length,
  strong: results.tasks.filter(task => task.strong_local).length,
  with_ocr_brands: results.tasks.filter(task => task.ocr_brands.length).length,
  cloud_writes: 0 }, null, 2));
