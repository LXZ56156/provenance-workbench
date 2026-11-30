#!/usr/bin/env node
/**
 * Coordinator-side batch apply for a research dispatch.
 * Workers write result.json + ledger entries; this script validates each
 * result and applies it to pipeline.json, producing commit-proposal.json.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { applyResult, validateResult } from './lib/research-validation.mjs';

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const runId = opt('run');
  const dryRun = args.includes('--dry-run');
  if (!runId) throw new Error('--run is required');
  const root = path.resolve(opt('root') || '.');
  const dispatch = JSON.parse(await fs.readFile(path.join(root, 'runs', runId, 'dispatch.json'), 'utf8'));
  const rows = [];
  const globalQueries = new Map();
  let duplicateQueries = 0;
  for (const entry of dispatch.tasks) {
    const resultPath = path.join(root, 'research', 'items', entry.task_id, 'result.json');
    let result;
    try { result = JSON.parse(await fs.readFile(resultPath, 'utf8')); }
    catch (error) {
      rows.push({ task_id: entry.task_id, valid: false, failures: [{ code: 'missing_result', message: error.message }] });
      continue;
    }
    const validation = await validateResult(root, result);
    const row = {
      task_id: entry.task_id,
      valid: validation.ok,
      failures: validation.failures,
      overall_verdict: result.overall_verdict,
      attempts: result.attempts.length,
      candidate_results: result.candidate_results.length
    };
    const seen = new Set();
    for (const attempt of result.attempts) {
      const key = `${attempt.provider}\n${String(attempt.query).toLowerCase().replace(/\s+/g, ' ').trim()}`;
      if (seen.has(key)) duplicateQueries++;
      seen.add(key);
      globalQueries.set(key, (globalQueries.get(key) || 0) + 1);
    }
    if (validation.ok) {
      const applied = await applyResult(root, result, { dryRun });
      row.applied = applied.written;
      row.changed = applied.changed;
      row.stage = applied.stage;
      row.decision = applied.decision?.status;
    }
    rows.push(row);
  }
  const summary = {
    schema_version: 1,
    run_id: runId,
    dry_run: dryRun,
    finalized_at_utc: new Date().toISOString(),
    tasks: rows.length,
    valid: rows.filter(row => row.valid).length,
    invalid: rows.filter(row => !row.valid).length,
    applied: rows.filter(row => row.applied).length,
    duplicate_queries_within_task: duplicateQueries,
    duplicate_queries_across_tasks: [...globalQueries.values()].filter(count => count > 1).length,
    verdicts: rows.reduce((counts, row) => {
      if (row.overall_verdict) counts[row.overall_verdict] = (counts[row.overall_verdict] || 0) + 1;
      return counts;
    }, {}),
    stages: rows.reduce((counts, row) => {
      if (row.stage) counts[row.stage] = (counts[row.stage] || 0) + 1;
      return counts;
    }, {}),
    rows
  };
  const outPath = path.join(root, 'runs', runId, 'batch-final.json');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify({ ...summary, batch_final_ref: path.relative(root, outPath).replace(/\\/g, '/') }, null, 2)}\n`);
  if (summary.invalid) process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ error: String(error?.stack || error) })}\n`);
  process.exitCode = 1;
});
