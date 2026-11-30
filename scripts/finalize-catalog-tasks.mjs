#!/usr/bin/env node
/** Mark the five catalog-first tasks archived after verified cloud moves. */
import { WorkflowStore } from './lib/workflow-store.mjs';

const runId = 'catalog-first-20261022-01';
const worker = 'coordinator_archive';
const tasks = ['TW-0052', 'TW-0118', 'TW-0229', 'TW-0307', 'TW-0580'];
const store = await new WorkflowStore(process.cwd()).init();
const results = [];

for (const taskId of tasks) {
  const current = await store.task(taskId);
  if (current.status === 'archived') { results.push({ task_id: taskId, already_archived: true, revision: current.revision }); continue; }
  const key = `catalog-first-${taskId.toLowerCase()}-archive-v1`;
  const refs = [
    `runs/${runId}/archive/${taskId}-manifest.json`,
    `runs/${runId}/cloud-archive/${key}.json`,
    ...(taskId === 'TW-0118' ? [`runs/${runId}/workers/coordinator_visual/TW-0118-duplicate-member-note.json`] : [])
  ];
  const claimed = await store.claim(taskId, worker, runId, 900);
  const result = {
    version: 1,
    task_id: taskId,
    expected_revision: claimed.revision,
    run_id: runId,
    worker_id: worker,
    claim_token: claimed.claim.token,
    idempotency_key: `archive-final-${taskId}-v${claimed.revision}`,
    patch: {
      status: 'archived',
      next_action: 'archived',
      blocker: null,
      resume_condition: taskId === 'TW-0118'
        ? 'Archived to My Twitter/found. TW-0126 is an exact SHA-1 duplicate left at its source path intentionally; no delete or rename.'
        : 'None; archived to My Twitter/found after verified rename and move.',
      evidence_refs: [...new Set([...(claimed.evidence_refs || []), ...refs])]
    }
  };
  await store.writeResult(result, worker, runId);
  const receipt = await store.commit(result);
  results.push({ task_id: taskId, previous_revision: current.revision, new_revision: receipt.revision, duplicate: receipt.duplicate });
}

console.log(JSON.stringify({ run_id: runId, worker, results }, null, 2));
