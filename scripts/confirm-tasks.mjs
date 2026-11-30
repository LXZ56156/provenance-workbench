#!/usr/bin/env node
/** Commit visual-confirmation evidence for the five catalog-first scenes. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { WorkflowStore } from './lib/workflow-store.mjs';

const runId = 'catalog-first-20261022-01';
const worker = 'coordinator_visual';
const taskIds = ['TW-0052', 'TW-0118', 'TW-0229', 'TW-0307', 'TW-0580'];
const store = await new WorkflowStore(process.cwd()).init();
const results = [];

for (const taskId of taskIds) {
  const current = await store.task(taskId);
  const confirmation = `runs/${runId}/workers/visual_confirm/${taskId}-visual-confirmation.json`;
  const summary = `runs/${runId}/coordinator/visual-confirmation-summary.json`;
  const claimed = await store.claim(taskId, worker, runId, 900);
  const refs = [...new Set([...(claimed.evidence_refs || []), confirmation, summary])];
  const result = {
    version: 1,
    task_id: taskId,
    expected_revision: claimed.revision,
    run_id: runId,
    worker_id: worker,
    claim_token: claimed.claim.token,
    idempotency_key: `visual-confirm-${taskId}-v${claimed.revision}`,
    patch: {
      status: 'ready',
      next_action: 'archive_verified_scene',
      blocker: null,
      resume_condition: 'Official scene page credit, official runtime and unique visual match confirmed; archive to My Twitter/found after current manifest preflight.',
      evidence_refs: refs
    }
  };
  await store.writeResult(result, worker, runId);
  const receipt = await store.commit(result);
  results.push({ task_id: taskId, previous_revision: current.revision, new_revision: receipt.revision, duplicate: receipt.duplicate });
}

console.log(JSON.stringify({ run_id: runId, worker, results }, null, 2));
