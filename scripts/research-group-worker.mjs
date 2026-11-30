#!/usr/bin/env node
/**
 * Group worker for 5-10 research tasks.
 *
 * Phase prepare:
 *   - tasks already in S2 -> run the static text worker, validate, apply
 *   - tasks in S4 -> download official candidate previews and target frames
 *   - writes visual-queue.json for the subagent to inspect images
 *
 * Phase finalize:
 *   - reads visual decisions written by the subagent and applies them
 *
 * It never writes state/tasks/, never archives, and never writes cloud state.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readPipelineRecord } from './lib/research-pipeline.mjs';
import { buildPacket } from './lib/research-packets.mjs';
import { applyResult, validateResult } from './lib/research-validation.mjs';
import { applyVisualResult, invalidateFrameIndexes, prepareVisualInput } from './lib/research-visual.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve('.');

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function ensureProfileAndCandidates(taskId) {
  let pipeline = await readPipelineRecord(ROOT, taskId);
  if (!pipeline) {
    await execFileAsync(process.execPath, [path.join(ROOT, 'scripts', 'research-pipeline.mjs'),
      'profile', '--task', taskId, '--no-resolve-duration'], { cwd: ROOT, timeout: 120000 });
    pipeline = await readPipelineRecord(ROOT, taskId);
  }
  if (pipeline && !(pipeline.candidates || []).length && !(pipeline.weak_leads || []).length) {
    await execFileAsync(process.execPath, [path.join(ROOT, 'scripts', 'research-pipeline.mjs'),
      'candidates', '--task', taskId], { cwd: ROOT, timeout: 120000 });
    pipeline = await readPipelineRecord(ROOT, taskId);
  }
  return pipeline;
}

async function runStaticText(runId, groupId, taskId) {
  const workerId = `${groupId}-text`;
  const script = path.join(ROOT, 'scripts', 'research-worker-static.mjs');
  const { stdout } = await execFileAsync(process.execPath, [script,
    '--run', runId, '--worker', workerId, '--task', taskId
  ], { cwd: ROOT, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
  const resultPath = path.join(ROOT, 'research', 'items', taskId, 'result.json');
  const result = JSON.parse(await fs.readFile(resultPath, 'utf8'));
  const validation = await validateResult(ROOT, result);
  if (!validation.ok) return { ok: false, result, failures: validation.failures, stdout };
  const applied = await applyResult(ROOT, result);
  return { ok: true, result, applied, stdout };
}

async function prepareTaskVisuals(runId, groupId, taskId, pipeline) {
  const candidates = (pipeline.candidates || []).slice(0, 3);
  if (!candidates.length) return { task_id: taskId, status: 'no_candidates', inputs: [] };
  const prepareAll = async () => {
    const preparedInputs = [];
    for (const candidate of candidates) {
      try {
        const prepared = await prepareVisualInput(ROOT, {
          runId, workerId: groupId, taskId, pipeline, candidate,
          outputName: `visual-input-${candidate.candidate_id}.json`
        });
        preparedInputs.push({
          candidate_id: candidate.candidate_id,
          candidate_url: candidate.official_url,
          candidate_title: candidate.title,
          input_ref: prepared.input_ref,
          ready: prepared.ready,
          target_frames: prepared.target_frames.length,
          candidate_images: prepared.candidate_images.length,
          image_errors: prepared.image_errors
        });
      } catch (error) {
        preparedInputs.push({ candidate_id: candidate.candidate_id, error: String(error.message || error) });
      }
    }
    return preparedInputs;
  };
  let inputs = await prepareAll();
  if (!inputs.some(input => input.ready) && inputs.every(input => (input.target_frames || 0) === 0)) {
    try {
      const frameScript = path.join(ROOT, 'scripts', 'research-frames.mjs');
      await execFileAsync(process.execPath, [frameScript,
        '--tasks', taskId, '--run', runId, '--worker', `frame-prep-${groupId}`
      ], { cwd: ROOT, timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
      invalidateFrameIndexes(ROOT);
      inputs = await prepareAll();
    } catch (error) {
      inputs.push({ candidate_id: null, error: `frame_extraction: ${String(error.message || error).slice(0, 300)}` });
    }
  }
  const queue = {
    schema_version: 1,
    task_id: taskId,
    run_id: runId,
    group_id: groupId,
    created_at_utc: new Date().toISOString(),
    candidates: inputs,
    decision_template_ref: 'docs/templates/research-visual-result.schema.json',
    instructions: 'Read target frame and candidate images; write one visual decision per task under visual-decisions/<task_id>.json; do not archive.'
  };
  const dir = path.join(ROOT, 'runs', runId, 'groups', groupId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `visual-${taskId}.json`), `${JSON.stringify(queue, null, 2)}\n`, 'utf8');
  return { task_id: taskId, status: inputs.some(input => input.ready) ? 'visual_ready' : 'visual_input_missing', inputs };
}

async function prepareS3(runId, groupId, taskId, pipeline) {
  const task = JSON.parse(await fs.readFile(path.join(ROOT, 'state', 'tasks', `${taskId}.json`), 'utf8'));
  const candidatesRecord = await readJson(path.join(ROOT, 'research', 'items', taskId, 'candidates.json'));
  const packet = buildPacket(task, pipeline, candidatesRecord, {
    runId, workerId: groupId, stage: pipeline.stage
  });
  await fs.writeFile(path.join(ROOT, 'research', 'items', taskId, 'packet.json'),
    `${JSON.stringify(packet, null, 2)}\n`, 'utf8');
  const queue = {
    schema_version: 1,
    task_id: taskId,
    run_id: runId,
    group_id: groupId,
    stage: pipeline.stage,
    created_at_utc: new Date().toISOString(),
    packet_ref: `research/items/${taskId}/packet.json`,
    packet_id: packet.packet_id,
    keys: pipeline.keys,
    candidates: pipeline.candidates || [],
    weak_leads: pipeline.weak_leads || [],
    allowed_routes: packet.allowed_routes,
    old_next_routes: pipeline.next_routes || [],
    evidence_refs: pipeline.profile?.evidence_refs || [],
    instructions: 'Execute only allowed_routes; check the ledger; write result.json with the structured research-result schema; if a new key is found, record it in the result summary and next_routes; do not archive.'
  };
  const dir = path.join(ROOT, 'runs', runId, 'groups', groupId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `s3-${taskId}.json`), `${JSON.stringify(queue, null, 2)}\n`, 'utf8');
  return { task_id: taskId, status: 's3_research_ready', packet_ref: queue.packet_ref,
    routes: packet.allowed_routes.length, evidence_refs: queue.evidence_refs.length };
}

async function prepare(runId, groupId, taskIds) {
  const rows = [];
  for (const taskId of taskIds) {
    let pipeline = await ensureProfileAndCandidates(taskId);
    if (!pipeline) {
      rows.push({ task_id: taskId, status: 'missing_pipeline' });
      continue;
    }
    if (pipeline.stage === 'S2_TEXT_VERIFY') {
      try {
        const text = await runStaticText(runId, groupId, taskId);
        pipeline = await readPipelineRecord(ROOT, taskId);
        if (!text.ok) {
          rows.push({ task_id: taskId, status: 'text_validation_failed', failures: text.failures });
          continue;
        }
      } catch (error) {
        rows.push({ task_id: taskId, status: 'text_worker_error', error: String(error.message || error).slice(0, 400) });
        continue;
      }
    }
    if (pipeline.stage === 'S4_READY_VISUAL') {
      rows.push(await prepareTaskVisuals(runId, groupId, taskId, pipeline));
    } else if (pipeline.stage === 'S3_KEY_EXPANSION') {
      rows.push(await prepareS3(runId, groupId, taskId, pipeline));
    } else if (pipeline.stage === 'S5_WAIT_BLOCKED') {
      rows.push({ task_id: taskId, status: 'blocked', stage: pipeline.stage });
    } else {
      rows.push({ task_id: taskId, status: 'unexpected_stage', stage: pipeline.stage });
    }
  }
  const summary = { schema_version: 1, run_id: runId, group_id: groupId, phase: 'prepare',
    created_at_utc: new Date().toISOString(), tasks: rows.length, rows };
  const dir = path.join(ROOT, 'runs', runId, 'groups', groupId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'group-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summary;
}

async function finalize(runId, groupId) {
  const dir = path.join(ROOT, 'runs', runId, 'groups', groupId);
  const decisionsDir = path.join(dir, 'visual-decisions');
  let names = [];
  try { names = (await fs.readdir(decisionsDir)).filter(name => name.endsWith('.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const rows = [];
  for (const name of names) {
    const result = JSON.parse(await fs.readFile(path.join(decisionsDir, name), 'utf8'));
    const applied = await applyVisualResult(ROOT, result);
    const row = { task_id: result.task_id, decision: result.decision,
      ok: applied.ok, changed: applied.changed, stage: applied.stage, failures: applied.failures };
    if (applied.ok) {
      const pipeline = await readPipelineRecord(ROOT, result.task_id);
      if (pipeline?.stage === 'S3_KEY_EXPANSION') {
        row.s3_queue = await prepareS3(runId, groupId, result.task_id, pipeline);
      }
    }
    rows.push(row);
  }
  const summary = { schema_version: 1, run_id: runId, group_id: groupId, phase: 'finalize',
    completed_at_utc: new Date().toISOString(), decisions: rows.length, rows };
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'group-finalize.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  return summary;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const runId = opt('run');
  const groupId = opt('group');
  const phase = opt('phase') || 'prepare';
  if (!runId || !groupId) throw new Error('--run and --group are required');
  const dispatch = JSON.parse(await fs.readFile(path.join(ROOT, 'runs', runId, 'dispatch.json'), 'utf8'));
  const group = (dispatch.groups || []).find(item => item.group_id === groupId);
  if (!group) throw new Error(`Group not found in dispatch: ${groupId}`);
  const requested = opt('tasks') ? opt('tasks').split(',').map(id => id.trim()).filter(Boolean) : null;
  if (requested) {
    const missing = requested.filter(id => !group.tasks.includes(id));
    if (missing.length) throw new Error(`Task(s) not in group: ${missing.join(', ')}`);
  }
  const taskIds = requested || group.tasks;
  const output = phase === 'finalize'
    ? await finalize(runId, groupId)
    : await prepare(runId, groupId, taskIds);
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ error: String(error?.stack || error) })}\n`);
  process.exitCode = 1;
});
