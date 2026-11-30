#!/usr/bin/env node
/**
 * Merge image-search leads into a review-only results file.
 *
 * The added candidates are explicitly review-only. They do not change auto
 * state, do not create strong matches, and do not write the cloud.
 *
 * Usage:
 *   node scripts/merge-mike-leads.mjs \
 *     --results runs/mike-strong-match-20261025/results-sprites-v14-multimodal.json \
 *     --leads data/mike/lead-verification-2026-10-25.json \
 *     --out runs/mike-strong-match-20261025/results-sprites-v15-leads.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { openCatalogDb } from './lib/catalog-db.mjs';

const root = process.cwd();
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
};
const resultsFile = path.resolve(arg('results',
  'runs/mike-strong-match-20261025/results-sprites-v14-multimodal.json'));
const leadsFile = path.resolve(arg('leads', 'data/mike/lead-verification-2026-10-25.json'));
const outFile = path.resolve(arg('out',
  'runs/mike-strong-match-20261025/results-sprites-v15-leads.json'));

const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const leads = JSON.parse(fs.readFileSync(leadsFile, 'utf8'));
const db = openCatalogDb(path.join(root, 'data/catalog.sqlite'));
const taskById = new Map((results.tasks || []).map(task => [task.task_id, task]));
const summary = { tasks: 0, candidates_added: 0, mirror_only: 0, official: 0, cloud_writes: 0 };

for (const lead of leads.tasks || []) {
  const task = taskById.get(lead.task_id);
  if (!task) continue;
  const officialId = lead.official_scene_id || null;
  let previews = [];
  if (officialId) {
    previews = db.prepare("SELECT path FROM previews WHERE scene_id = ? AND status = 'ok' LIMIT 4")
      .all(officialId).map(row => row.path);
  }
  if (!previews.length && lead.lead_thumbnail) previews = [lead.lead_thumbnail];
  if (!previews.length) continue;

  const evidence = lead.evidence || {};
  const candidate = {
    scene_id: officialId || `lead:${lead.task_id}:${lead.lead_engine || 'search'}:${lead.lead_rank ?? 0}`,
    title: lead.scene_title || '(image lead)',
    url: lead.official_url || lead.public_mirror_url || null,
    cast_kind: officialId ? 'actor_field' : 'public_mirror',
    strong_eligible: false,
    review_match: false,
    lead_review_only: true,
    lead_status: lead.status || null,
    lead_source: {
      engine: lead.lead_engine || null,
      rank: lead.lead_rank ?? null,
      public_mirror_url: lead.public_mirror_url || null,
      official_url: lead.official_url || null,
    },
    previews,
    sprite: null,
    signals: {
      best: {
        inliers: evidence.sift_max_inliers ?? null,
        valid: evidence.sift_valid_pairs > 0,
        valid_pairs: evidence.sift_valid_pairs ?? 0,
      },
      dino_best: evidence.dino_best ?? null,
      outfit_best: evidence.outfit_best ?? null,
    },
    dino_best: evidence.dino_best ?? null,
    outfit_best: evidence.outfit_best ?? null,
    reason: `image_lead_${lead.status || 'unknown'}`,
  };

  task.candidates = task.candidates || [];
  const existing = task.candidates.find(item => item.scene_id === candidate.scene_id);
  if (existing) Object.assign(existing, candidate);
  else {
    task.candidates.unshift(candidate);
    summary.candidates_added++;
  }
  task.lead_review_candidate = true;
  task.lead_candidate = candidate;
  task.lead_status = lead.status || null;
  task.auto_previous = task.auto || null;
  task.auto = null;
  task.best = candidate;
  summary.tasks++;
  if (officialId) summary.official++; else summary.mirror_only++;
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify({ out: path.relative(root, outFile).replaceAll('\\', '/'), ...summary }, null, 2));
