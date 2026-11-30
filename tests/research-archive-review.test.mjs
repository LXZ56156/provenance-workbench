import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPipelineRecord, extractKeys, writePipelineRecord } from '../scripts/lib/research-pipeline.mjs';
import { review } from '../scripts/research-archive-review.mjs';

const task = {
  task_id: 'TW-9001', revision: 3, status: 'hold', sha1: 'A'.repeat(40),
  members: [{ file_id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', path: 'My Twitter/Test.mp4' }],
  metadata: { name: 'Test.mp4', duration_seconds: '61', width: '1280', height: '720', status_url: null }
};
const candidate = {
  candidate_id: 'cand-1', tier: 'B', official_url: 'https://www.evilangel.com/en/video/evilangel/Test/1',
  title: 'Test', performers: ['Test'], preview_images: ['runs/candidate.png']
};

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-archive-review-'));
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'runs'), { recursive: true });
  await fs.mkdir(path.join(root, 'research', 'items', task.task_id), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'tasks', `${task.task_id}.json`), JSON.stringify(task));
  const target = Buffer.from('target');
  const image = Buffer.from('candidate');
  await fs.writeFile(path.join(root, 'runs', 'target.png'), target);
  await fs.writeFile(path.join(root, 'runs', 'candidate.png'), image);
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  await fs.writeFile(path.join(root, 'research', 'items', task.task_id, 'visual-input-cand-1.json'), JSON.stringify({
    schema_version: 1, task_id: task.task_id, run_id: 'review-run', candidate_id: 'cand-1',
    target_frames: [{ ref: 'runs/target.png', sha256: hash(target) }],
    candidate_images: [{ ref: 'runs/candidate.png', sha256: hash(image) }],
    input_ref: 'research/items/TW-9001/visual-input-cand-1.json'
  }));
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const { record } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
  record.stage = 'S4_READY_VISUAL';
  record.candidates = [candidate];
  record.decision = { status: 'needs_visual', candidate_id: 'cand-1', official_url: candidate.official_url };
  record.visual = {
    status: 'visual_confirmed', candidate_id: 'cand-1', strong_matches: 2, key_conflicts: 0,
    run_id: 'review-run', evidence_refs: ['runs/target.png']
  };
  await writePipelineRecord(root, task.task_id, record);
  return root;
}

test('coordinator review approves a consistent visual confirmation', async t => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const approval = await review(task.task_id, 'review-run', root);
  assert.equal(approval.status, 'approved', JSON.stringify(approval.checks));
});

test('coordinator review rejects conflicts or missing text candidate', async t => {
  const root = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipelineFile = path.join(root, 'research', 'items', task.task_id, 'pipeline.json');
  const pipeline = JSON.parse(await fs.readFile(pipelineFile, 'utf8'));
  pipeline.visual.key_conflicts = 1;
  pipeline.decision.status = 'blocked';
  await fs.writeFile(pipelineFile, JSON.stringify(pipeline));
  const approval = await review(task.task_id, 'review-run', root);
  assert.equal(approval.status, 'rejected');
  assert.ok(approval.checks.some(check => check.name === 'key_conflicts' && !check.ok));
  assert.ok(approval.checks.some(check => check.name === 'text_decision' && !check.ok));
});
