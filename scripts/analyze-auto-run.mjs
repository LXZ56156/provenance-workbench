#!/usr/bin/env node
/**
 * Summarise candidate-rerank and visual-gate outcomes for an auto run.
 * Read-only: state files only, no task or cloud writes.
 *
 * Usage: node scripts/analyze-auto-run.mjs --run-id optimization-top5-full-20261025
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const runId = arg('run-id');
if (!runId) throw new Error('--run-id is required');
const stateFile = path.join(ROOT, 'state/auto', `${runId}.json`);
if (!fs.existsSync(stateFile)) throw new Error(`run not found: ${runId}`);
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const matchesFile = path.join(ROOT, 'research/catalogs/matches-all.json');
const matches = fs.existsSync(matchesFile) ? JSON.parse(fs.readFileSync(matchesFile, 'utf8')) : { results: [] };
const textRanks = new Map((matches.results || []).map(result =>
  [result.task_id, new Map((result.candidates || []).map((candidate, index) => [candidate.url, index + 1]))]));
const rows = [];
for (const task of state.tasks || []) {
  const ranks = textRanks.get(task.task_id) || new Map();
  const candidates = task.visual?.candidates || task.top_candidates || [];
  const clean = candidates.filter(row => !row?.error && row?.signals);
  const byScore = [...clean].sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  const best = byScore[0] || null;
  const eligible = clean.filter(row => row.auto_confirm_eligible === true);
  const top1 = candidates[0] || null;
  rows.push({
    task_id: task.task_id,
    status: task.status,
    reason: task.reason,
    candidate_count: candidates.length,
    error_count: candidates.filter(row => row?.error).length,
    chosen_rank: task.visual?.rank ?? task.visual_rank ?? null,
    top1_url: top1?.scene?.url || null,
    top1_score: top1?.score ?? null,
    top1_inliers: top1?.signals?.sift_inliers ?? null,
    best_url: best?.scene?.url || null,
    best_score: best?.score ?? null,
    best_inliers: best?.signals?.sift_inliers ?? null,
    best_good: best?.signals?.sift_good ?? null,
    best_edge: best?.signals?.edge ?? null,
    eligible_count: eligible.length,
    eligible_rank: eligible.length ? candidates.indexOf(eligible[0]) + 1 : null,
    eligible_url: eligible[0]?.scene?.url || null,
    chosen_text_rank: ranks.get(task.visual?.chosen_url) || null,
    best_text_rank: ranks.get(best?.scene?.url) || null,
    eligible_text_rank: ranks.get(eligible[0]?.scene?.url) || null,
    alternative_better_than_top1: Boolean(best && top1 && best.scene?.url !== top1.scene?.url
      && (Number(best.score) || 0) > (Number(top1.score) || 0)),
  });
}
const summary = {
  run_id: runId,
  status: state.status,
  processed: state.counts?.processed || 0,
  exception_rate: state.counts?.processed ? 1 - (state.counts.ready_for_apply + state.counts.applied) / state.counts.processed : null,
  tasks_with_candidates: rows.filter(row => row.candidate_count > 0).length,
  tasks_with_alternatives: rows.filter(row => row.candidate_count > 1).length,
  tasks_with_eligible_candidate: rows.filter(row => row.eligible_count > 0).length,
  tasks_rescued_by_rerank: rows.filter(row => row.eligible_count > 0 && row.status !== 'needs_review').length,
  eligible_at_rank_gt1: rows.filter(row => row.eligible_count > 0 && row.eligible_rank > 1).length,
  eligible_outside_text_top1: rows.filter(row => row.eligible_text_rank && row.eligible_text_rank > 1).length,
  eligible_text_ranks: rows.filter(row => row.eligible_text_rank).map(row => ({ task_id: row.task_id,
    text_rank: row.eligible_text_rank, visual_rank: row.eligible_rank, status: row.status })),
  tasks_alternative_better_than_top1: rows.filter(row => row.alternative_better_than_top1).length,
  candidate_errors: rows.reduce((sum, row) => sum + row.error_count, 0),
  max_best_inliers: Math.max(0, ...rows.map(row => row.best_inliers || 0)),
  by_status: rows.reduce((accumulator, row) => { accumulator[row.status] = (accumulator[row.status] || 0) + 1; return accumulator; }, {}),
  rows,
};
const outFile = path.resolve(arg('out', path.join(ROOT, 'runs/optimization-20261025', `analysis-${runId}.json`)));
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(summary, null, 2));
console.log(JSON.stringify({ output: outFile, ...summary, rows: undefined }, null, 2));
