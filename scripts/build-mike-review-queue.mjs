#!/usr/bin/env node
/**
 * Turn the auto-gate result into an explicit review queue.
 *
 * Auto-confirmed tasks/segments are not listed. Everything else gets a stable
 * reason and a next route so an unattended run can continue without an LLM in
 * the loop. This script only reads local results; it never writes the cloud.
 *
 * Usage:
 *   node scripts/build-mike-review-queue.mjs \
 *     --results runs/mike-strong-match-20261025/results-sprites-v12-multimodal.json
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
};
const resultsFile = path.resolve(arg('results',
  'runs/mike-strong-match-20261025/results-sprites-v12-multimodal.json'));
const outFile = path.resolve(arg('out', 'data/mike/review-queue-2026-10-25.json'));
const labelsDir = path.resolve(arg('labels-dir', 'data/mike/labels'));
const leadsFile = path.resolve(arg('leads', 'data/mike/lead-verification-2026-10-25.json'));
const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const leadVerification = fs.existsSync(leadsFile) ? JSON.parse(fs.readFileSync(leadsFile, 'utf8')) : { tasks: [] };
const leadByTask = new Map((leadVerification.tasks || []).map(task => [task.task_id, task]));

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function taskLabel(taskId) {
  return readJson(path.join(labelsDir, `${taskId}.json`), null);
}
function segmentLabel(taskId, startSeconds) {
  const saved = readJson(path.join(labelsDir, `${taskId}.segments.json`), null);
  return saved?.segments?.[String(Number(startSeconds))] || null;
}

function reasonFor(match) {
  if (!match || !match.scene_id) return 'no_candidate';
  if (match.auto_scene_match) return null;
  if (match.auto_margin != null && match.auto_margin < 0.10) return 'margin_below_0.10';
  if (match.outfit_best != null && match.outfit_best < 0.45) return 'outfit_below_0.45';
  if (match.dino_best != null && match.dino_best < 0.55) return 'dino_below_0.55';
  return 'gate_not_met';
}

const queue = {
  schema_version: 1,
  generated_at_utc: new Date().toISOString(),
  source: path.relative(ROOT, resultsFile).replaceAll('\\', '/'),
  tasks: [],
  segments: [],
  resolved: { tasks: [], segments: [] },
  cloud_writes: 0,
};
for (const task of results.tasks || []) {
  if (task.compilation) {
    for (const segment of task.segments || []) {
      const match = segment.match || null;
      const saved = segmentLabel(task.task_id, segment.start_seconds);
      if (saved?.label === 'correct') {
        queue.resolved.segments.push({ task_id: task.task_id, start_seconds: segment.start_seconds,
          label: saved.label, notes: saved.notes || '' });
        continue;
      }
      const reason = reasonFor(match);
      if (!reason && !saved?.label) continue;
      queue.segments.push({
        task_id: task.task_id,
        start_seconds: segment.start_seconds,
        end_seconds: segment.end_seconds,
        performers: segment.performers || [],
        studios: segment.studios || [],
        auto_scene_id: match?.auto_scene_id ?? null,
        auto_title: match?.auto_title ?? null,
        matcher_top_title: match?.matcher_top_title ?? null,
        visual_audit: match?.visual_audit ?? null,
        audit_title: match?.title ?? null,
        auto_margin: match?.auto_margin ?? null,
        outfit_best: match?.outfit_best ?? null,
        dino_best: match?.dino_best ?? null,
        user_label: saved?.label ?? null,
        user_notes: saved?.notes ?? null,
        status: saved?.label === 'wrong' ? 'candidate_rejected' : 'needs_review',
        reason: saved?.label ? `user_label_${saved.label}` : reason,
        next_route: saved?.label === 'wrong'
          ? 'lens_frame_search_then_visual_review'
          : (match?.visual_audit === 'correct'
            ? 'manual_visual_review_or_more_labels'
            : 'lens_frame_search_then_visual_review'),
      });
    }
    continue;
  }
  const savedTask = taskLabel(task.task_id);
  const userSettled = Boolean(savedTask?.label && !savedTask.pending_label);
  const userCorrect = userSettled && savedTask.label === 'correct';
  const userWrong = userSettled && savedTask.label === 'wrong';
  const reason = task.auto?.auto_scene_match ? null : reasonFor(task.auto);
  const lead = leadByTask.get(task.task_id) || null;
  if (userCorrect) {
    queue.resolved.tasks.push({ task_id: task.task_id, label: savedTask.label, notes: savedTask.notes || '' });
    continue;
  }
  if (!reason && !userSettled && !lead) continue;
  const leadStatus = lead?.status || null;
  const leadResolved = leadStatus?.startsWith('exact_visual_confirmed') || leadStatus === 'lead_visual_confirmed_geometry_weak';
  const leadOnly = leadStatus === 'lead_only' || leadStatus === 'lead_only_conflict';
  queue.tasks.push({
    task_id: task.task_id,
    best_title: task.best?.title ?? null,
    auto_scene_id: task.auto?.scene_id ?? null,
    auto_title: task.auto?.title ?? null,
    auto_margin: task.auto?.margin ?? null,
    user_label: userSettled ? savedTask.label : null,
    user_notes: savedTask?.notes ?? null,
    lead_status: leadStatus,
    lead_performer: lead?.performer ?? null,
    lead_scene_title: lead?.scene_title ?? null,
    lead_url: lead?.official_url || lead?.public_mirror_url || null,
    status: leadResolved ? 'lead_candidate_found' : leadOnly ? 'lead_only' : (userWrong ? 'candidate_rejected' : 'needs_review'),
    reason: lead ? `image_lead_${leadStatus}` : (userSettled
      ? `user_label_${savedTask.label}`
      : (task.task_id === 'TW-0469' ? 'user_label_wrong_visual_mismatch' : reason)),
    next_route: lead?.next_action || (userWrong
      ? 'expand_candidate_recall_or_lens'
      : (userSettled
        ? 'manual_visual_review'
        : (task.auto?.scene_id ? 'manual_visual_review'
          : (task.task_id === 'TW-0469' ? 'lens_frame_search_then_visual_review' : 'expand_candidate_recall_or_lens')))),
  });
}
queue.counts = { tasks: queue.tasks.length, segments: queue.segments.length,
  resolved_tasks: queue.resolved.tasks.length, resolved_segments: queue.resolved.segments.length };
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(queue, null, 2)}\n`);
console.log(JSON.stringify({ out: outFile, ...queue.counts, cloud_writes: 0 }, null, 2));
