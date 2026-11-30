import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildPipelineRecord,
  extractKeys,
  readPipelineRecord,
  writePipelineRecord
} from '../scripts/lib/research-pipeline.mjs';
import {
  applyVisualResult,
  prepareVisualInput,
  validateVisualResult
} from '../scripts/lib/research-visual.mjs';

const task = {
  task_id: 'TW-9001',
  revision: 3,
  status: 'hold',
  sha1: 'A'.repeat(40),
  members: [{ file_id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', path: 'My Twitter/Test.mp4' }],
  metadata: {
    name: 'Fan Mike Adriano Feed - Test.mp4', duration_seconds: '61',
    width: '1280', height: '720', status_url: 'https://x.com/test/status/1'
  }
};

const candidate = {
  candidate_id: 'cand-visual-1',
  tier: 'B',
  official_url: 'https://www.evilangel.com/en/video/evilangel/Test/1',
  title: 'Test Scene',
  movie_title: 'Test',
  series: 'Test',
  performers: ['Test Performer'],
  runtime_seconds: 66,
  preview_images: ['runs/test-candidate-1.png', 'runs/test-candidate-2.png'],
  preview_url: 'runs/test-candidate-1.png',
  score: 55,
  reasons: ['model_in_name:test performer'],
  tier_reasons: ['performer_exact'],
  metrics: {},
  conflicts: []
};

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-visual-'));
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'runs'), { recursive: true });
  await fs.mkdir(path.join(root, 'research', 'items', task.task_id), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'tasks', `${task.task_id}.json`), JSON.stringify(task));
  await fs.writeFile(path.join(root, 'runs', 'frame.png'), Buffer.from('target-frame'));
  await fs.writeFile(path.join(root, 'runs', 'test-candidate-1.png'), Buffer.from('candidate-one'));
  await fs.writeFile(path.join(root, 'runs', 'test-candidate-2.png'), Buffer.from('candidate-two'));
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const { record: pipeline } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
  pipeline.stage = 'S4_READY_VISUAL';
  pipeline.candidates = [candidate];
  pipeline.profile.evidence_refs = ['runs/frame.png'];
  await writePipelineRecord(root, task.task_id, pipeline);
  return { root };
}

function visualResult(input) {
  return {
    schema_version: 1,
    task_id: task.task_id,
    run_id: 'run-visual',
    worker_id: 'worker-visual',
    candidate_id: candidate.candidate_id,
    candidate_url: candidate.official_url,
    decision: 'visual_confirmed',
    dimensions: Object.fromEntries(['face', 'hair', 'makeup', 'clothing', 'body', 'pose', 'scene', 'props', 'camera']
      .map(name => [name, { status: name === 'face' || name === 'hair' || name === 'scene' ? 'match' : 'unknown', notes: '' }])),
    strong_matches: 2,
    key_conflicts: 0,
    target_frame_refs: [input.target_frames[0].ref],
    candidate_image_refs: [input.candidate_images[0].ref],
    evidence_refs: [input.input_ref, 'runs/frame.png'],
    summary: 'Face, hair and scene agree; no key conflict.',
    decided_at_utc: '2026-10-23T00:00:00.000Z'
  };
}

test('prepareVisualInput records target frames and candidate images', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, {
    runId: 'run-visual', taskId: task.task_id, pipeline, candidate
  });
  assert.equal(input.ready, true);
  assert.equal(input.target_frames.length, 1);
  assert.equal(input.candidate_images.length, 2);
  assert.match(input.input_ref, /visual-input\.json$/);
  const stored = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', task.task_id, 'visual-input.json'), 'utf8'));
  assert.equal(stored.target_frames[0].sha256, input.target_frames[0].sha256);
});

test('visual validation requires two strong matches and no conflict for confirmation', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, { runId: 'run-visual', taskId: task.task_id, pipeline, candidate });
  const good = visualResult(input);
  assert.equal((await validateVisualResult(root, good)).ok, true, JSON.stringify((await validateVisualResult(root, good)).failures));
  const weak = visualResult(input);
  weak.strong_matches = 1;
  assert.equal((await validateVisualResult(root, weak)).ok, false);
  const conflict = visualResult(input);
  conflict.key_conflicts = 1;
  assert.equal((await validateVisualResult(root, conflict)).ok, false);
  const inconclusive = visualResult(input);
  inconclusive.decision = 'visual_inconclusive';
  inconclusive.summary = '';
  assert.equal((await validateVisualResult(root, inconclusive)).ok, false);
});

test('applyVisualResult records confirmed visual status without archiving', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, { runId: 'run-visual', taskId: task.task_id, pipeline, candidate });
  const result = visualResult(input);
  const first = await applyVisualResult(root, result);
  assert.equal(first.ok, true);
  assert.equal(first.stage, 'S4_READY_VISUAL');
  const stored = await readPipelineRecord(root, task.task_id);
  assert.equal(stored.visual.status, 'visual_confirmed');
  assert.equal(stored.stage, 'S4_READY_VISUAL');
  assert.equal(stored.visual.candidate_id, candidate.candidate_id);
  assert.equal(await fs.access(path.join(root, 'research', 'items', task.task_id, 'visual-result.json')).then(() => true).catch(() => false), true);
  assert.equal(await fs.access(path.join(root, 'research', 'items', task.task_id, 'archive-approval.json')).then(() => true).catch(() => false), false);
  const second = await applyVisualResult(root, result);
  assert.equal(second.changed, false);
});

test('capability blocked can record missing candidate previews and moves to S5', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, { runId: 'run-visual', taskId: task.task_id, pipeline, candidate });
  const result = visualResult(input);
  result.decision = 'visual_capability_blocked';
  result.candidate_image_refs = [];
  result.error_code = 'no_candidate_preview_images';
  result.summary = 'No candidate preview image was available.';
  const validation = await validateVisualResult(root, result);
  assert.equal(validation.ok, true, JSON.stringify(validation.failures));
  const applied = await applyVisualResult(root, result);
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'S5_WAIT_BLOCKED');
});

test('inconclusive visual decision moves to S5', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, { runId: 'run-visual', taskId: task.task_id, pipeline, candidate });
  const result = visualResult(input);
  result.decision = 'visual_inconclusive';
  result.strong_matches = 1;
  result.summary = 'Only face is visible; candidate images are low resolution.';
  const applied = await applyVisualResult(root, result);
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'S5_WAIT_BLOCKED');
  const stored = await readPipelineRecord(root, task.task_id);
  assert.equal(stored.visual.status, 'visual_inconclusive');
  assert.match(stored.visual.resume_condition, /target frames|candidate preview/i);
});

test('visual rejection returns to S3 key expansion', async t => {
  const { root } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = await readPipelineRecord(root, task.task_id);
  const input = await prepareVisualInput(root, { runId: 'run-visual', taskId: task.task_id, pipeline, candidate });
  const result = visualResult(input);
  result.decision = 'visual_rejected';
  result.key_conflicts = 2;
  result.summary = 'Scene and clothing conflict.';
  const applied = await applyVisualResult(root, result);
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'S3_KEY_EXPANSION');
});
