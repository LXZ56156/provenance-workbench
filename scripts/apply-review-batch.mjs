#!/usr/bin/env node
/**
 * Apply coordinator-reviewed evidence references in one batch.
 *
 * For each task: re-claim with a short TTL, build a version-1 result whose only
 * patch field is evidence_refs, write the result package, then commit. Tasks
 * whose report reference is already present are skipped, making reruns safe.
 *
 * Default is dry-run; pass --apply to mutate task state.
 *
 * Manifest:
 * {
 *   "schema_version": 1,
 *   "run_id": "twitter-followups-20261021-04",
 *   "worker_id": "coordinator",
 *   "tasks": [
 *     {"task_id": "TW-XXXX", "evidence_refs": ["runs/...report.md", "runs/...preflight.json"]}
 *   ]
 * }
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { WorkflowStore } from './lib/workflow-store.mjs';

const identifier = value => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes('..');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function main() {
  const args = process.argv.slice(2);
  let manifestPath = null, apply = false, ttl = 300, runOverride = null, workerOverride = null, projectRoot = process.cwd();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifest') manifestPath = args[++i];
    else if (args[i] === '--apply') apply = true;
    else if (args[i] === '--ttl') ttl = Number(args[++i]);
    else if (args[i] === '--run') runOverride = args[++i];
    else if (args[i] === '--worker') workerOverride = args[++i];
    else if (args[i] === '--root') projectRoot = path.resolve(args[++i]);
    else throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (!manifestPath) throw new Error('Usage: node scripts/apply-review-batch.mjs --manifest <file> [--apply] [--ttl 300] [--root DIR]');
  if (!Number.isSafeInteger(ttl) || ttl < 30 || ttl > 3600) throw new Error('ttl must be 30..3600 seconds');

  const store = await new WorkflowStore(projectRoot).init();
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const runId = runOverride || manifest.run_id;
  const workerId = workerOverride || manifest.worker_id || 'coordinator';
  if (!identifier(runId) || !identifier(workerId)) throw new Error('Invalid run_id or worker_id');
  if (!Array.isArray(manifest.tasks) || !manifest.tasks.length) throw new Error('Manifest has no tasks');

  const summary = { apply, run_id: runId, worker_id: workerId, total: manifest.tasks.length,
    skipped_already_applied: 0, dry_run_ready: 0, committed: 0, failed: 0, tasks: [] };

  for (const entry of manifest.tasks) {
    const taskId = entry.task_id;
    const refs = [...new Set((entry.evidence_refs || []).filter(Boolean))];
    const record = { task_id: taskId, status: 'pending', evidence_refs: refs };
    try {
      if (!identifier(taskId)) throw new Error('Invalid task_id');
      if (!refs.length) throw new Error('No evidence_refs');
      for (const ref of refs) {
        const target = path.resolve(projectRoot, ref);
        const rel = path.relative(projectRoot, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Evidence ref escapes project: ${ref}`);
        if (!(await exists(target))) throw new Error(`Evidence ref missing: ${ref}`);
      }
      const task = await store.task(taskId);
      const existing = new Set(task.evidence_refs || []);
      const missing = refs.filter(ref => !existing.has(ref));
      if (!missing.length) { record.status = 'skipped_already_applied'; summary.skipped_already_applied++; summary.tasks.push(record); continue; }
      if (task.status === 'complete' || task.status === 'archived' || task.status === 'cancelled') throw new Error(`Task is terminal: ${task.status}`);
      if (!apply) { record.status = 'dry_run_ready'; record.missing_refs = missing; summary.dry_run_ready++; summary.tasks.push(record); continue; }

      const claimed = await store.claim(taskId, workerId, runId, ttl);
      const claimToken = claimed.claim?.token;
      if (!claimToken) throw new Error('Claim did not return a token');
      const idempotencyKey = `review-${taskId}-${digest(refs.join('\n')).slice(0, 12)}`;
      const result = {
        version: 1,
        task_id: taskId,
        expected_revision: claimed.revision,
        run_id: runId,
        worker_id: workerId,
        claim_token: claimToken,
        idempotency_key: idempotencyKey,
        patch: { evidence_refs: [...new Set([...(claimed.evidence_refs || []), ...missing])] },
      };
      const resultPath = await store.writeResult(result, workerId, runId);
      const receipt = await store.commit(result);
      record.status = receipt.duplicate ? 'duplicate' : 'committed';
      record.result_path = path.relative(projectRoot, resultPath);
      record.revision = receipt.revision;
      summary.committed++;
    } catch (error) {
      record.status = 'failed';
      record.error = String(error?.message || error);
      summary.failed++;
    }
    summary.tasks.push(record);
  }

  const outDir = path.join(projectRoot, 'runs', runId, 'coordinator', 'review');
  await fs.mkdir(outDir, { recursive: true });
  const outPath = path.join(outDir, `apply-${apply ? 'result' : 'dry-run'}-${Date.now()}.json`);
  await fs.writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ out: outPath, apply, total: summary.total, committed: summary.committed,
    dry_run_ready: summary.dry_run_ready, skipped_already_applied: summary.skipped_already_applied,
    failed: summary.failed }, null, 2));
  if (summary.failed) process.exitCode = 1;
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
