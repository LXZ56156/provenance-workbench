import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyCandidateRecord,
  buildCandidateIndex,
  buildCandidateRecord,
  candidateId,
  tierCandidate
} from '../scripts/lib/research-candidates.mjs';
import {
  buildPipelineRecord,
  extractKeys,
  readPipelineRecord,
  writePipelineRecord
} from '../scripts/lib/research-pipeline.mjs';

const task = {
  task_id: 'TW-9001',
  revision: 3,
  status: 'hold',
  sha1: 'A'.repeat(40),
  members: [{ file_id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', path: 'My Twitter/Fan Mike Adriano Feed - Jessie Rogers Anal Lessons.mp4' }],
  metadata: {
    name: 'Fan Mike Adriano Feed - Jessie Rogers Anal Lessons.mp4',
    duration_seconds: '61',
    width: '1280',
    height: '720',
    status_url: 'https://x.com/madrianofeed/status/2030154312714694679'
  }
};

const candidate = (overrides = {}) => ({
  site: 'evilangel',
  url: 'https://www.evilangel.com/en/video/evilangel/Anal-Lessons-Scene-01/39056',
  title: 'Anal Lessons, Scene #01',
  models: ['Jessie Rogers'],
  runtime: '1:06',
  runtime_seconds: 66,
  date: '2012-07-07',
  score: 69,
  reasons: ['model_in_name:jessie rogers', 'runtime_close:5s'],
  movie_title: 'Anal Lessons',
  series: 'Anal Lessons',
  preview_images: ['https://example.invalid/preview.jpg'],
  ...overrides
});

test('tier A requires a performer hit plus a strong signal', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const result = tierCandidate(task, candidate(), { keys });
  assert.equal(result.tier, 'A');
  assert.deepEqual(result.metrics.performer_hit, true);
  assert.equal(result.metrics.runtime_delta_seconds, 5);
});

test('tier B keeps a performer hit without a strong signal', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const result = tierCandidate(task, candidate({
    runtime: '1:07:56', runtime_seconds: 4076, reasons: ['model_in_name:jessie rogers'], score: 55,
    title: 'Other Movie Scene 01', movie_title: 'Other Movie', series: 'Other Movie'
  }), { keys });
  assert.equal(result.tier, 'B');
});

test('tier C accepts an exact title match without a performer hit', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const result = tierCandidate(task, candidate({
    title: 'Jessie Rogers Anal Lessons', models: [], reasons: [], score: 20
  }), { keys });
  assert.equal(result.tier, 'C');
  assert.equal(result.metrics.performer_hit, false);
  assert.ok(result.metrics.title_jaccard >= 0.34);
});

test('tier D is duration-only and tier E is a weak model context', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const d = tierCandidate(task, candidate({
    title: 'Unrelated Scene', models: [], runtime_seconds: 61, runtime: '1:01',
    reasons: ['runtime_exact:0s'], score: 45, movie_title: 'Other Movie', series: 'Other Movie'
  }), { keys });
  assert.equal(d.tier, 'D');
  const e = tierCandidate(task, candidate({
    title: 'Unrelated Scene', models: ['Someone Else'], runtime_seconds: 500, runtime: '8:20',
    reasons: ['model_in_context:someone else'], score: 22, movie_title: 'Other Movie', series: 'Other Movie'
  }), { keys });
  assert.equal(e.tier, 'E');
});

test('candidate ids are stable and include studio, movie, title and runtime', () => {
  assert.equal(candidateId(candidate()), candidateId(candidate()));
  assert.notEqual(candidateId(candidate()), candidateId(candidate({ runtime_seconds: 67 })));
});

test('candidate records cap candidates and keep D/E as weak leads', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const record = buildCandidateRecord(task, {
    candidates: [
      candidate(),
      candidate({ title: 'Second B', runtime_seconds: 4076, runtime: '1:07:56', reasons: ['model_in_name:jessie rogers'], score: 55, movie_title: 'Other Movie', series: 'Other Movie' }),
      candidate({ title: 'Jessie Rogers Anal Lessons', models: [], reasons: [], runtime_seconds: 500, runtime: '8:20', score: 20 }),
      candidate({ title: 'Weak D', models: [], runtime_seconds: 61, reasons: ['runtime_exact:0s'], score: 45, movie_title: 'Other Movie', series: 'Other Movie' }),
      candidate({ title: 'Weak E', models: ['Someone Else'], reasons: ['model_in_context:someone else'], score: 22, movie_title: 'Other Movie', series: 'Other Movie' })
    ]
  }, { keys, maxCandidates: 2, maxWeakLeads: 1, matchesRef: 'matches.json' });
  assert.equal(record.candidates.length, 2);
  assert.deepEqual(record.candidates.map(candidate => candidate.tier), ['A', 'B']);
  assert.equal(record.weak_leads.length, 1);
  assert.equal(record.weak_leads[0].tier, 'D');
  assert.equal(record.candidate_coverage, true);
  assert.equal(record.negative, false);
});

test('a task with no matches gets an explicit negative record', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const record = buildCandidateRecord(task, { candidates: [] }, { keys, matchesRef: 'matches.json' });
  assert.equal(record.candidates.length, 0);
  assert.equal(record.weak_leads.length, 0);
  assert.equal(record.negative, true);
  assert.equal(record.negative_reason, 'no_catalog_candidate');
});

test('applyCandidateRecord advances an S1 task and is idempotent', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-candidates-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const { record: pipeline } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
  await writePipelineRecord(root, task.task_id, pipeline);
  const candidates = buildCandidateRecord(task, { candidates: [candidate()] }, { keys, matchesRef: 'matches.json' });
  const first = await applyCandidateRecord(root, task.task_id, candidates);
  assert.equal(first.changed, true);
  assert.equal(first.written, true);
  const updated = await readPipelineRecord(root, task.task_id);
  assert.equal(updated.stage, 'S2_TEXT_VERIFY');
  assert.equal(updated.candidates.length, 1);
  assert.equal(updated.revision, 1);
  const second = await applyCandidateRecord(root, task.task_id, candidates);
  assert.equal(second.changed, false);
  assert.equal(second.written, false);
  const unchanged = await readPipelineRecord(root, task.task_id);
  assert.equal(unchanged.revision, 1);
});

test('candidate refresh preserves a confirmed visual stage and restores a decision stage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-candidates-stage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const { record: pipeline } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
  pipeline.stage = 'S4_READY_VISUAL';
  pipeline.decision = { status: 'needs_visual', candidate_id: candidate().candidate_id };
  pipeline.attempts = [{ attempt_id: 'a1' }];
  await writePipelineRecord(root, task.task_id, pipeline);
  const record = buildCandidateRecord(task, { candidates: [candidate()] }, { keys });
  const applied = await applyCandidateRecord(root, task.task_id, record);
  assert.equal(applied.record.stage, 'S4_READY_VISUAL');

  const demoted = { ...applied.record, stage: 'S2_TEXT_VERIFY' };
  await writePipelineRecord(root, task.task_id, demoted);
  const restored = await applyCandidateRecord(root, task.task_id, record);
  assert.equal(restored.record.stage, 'S4_READY_VISUAL');

  const visualBlocked = { ...restored.record, visual: { status: 'visual_inconclusive' } };
  await writePipelineRecord(root, task.task_id, visualBlocked);
  const afterVisual = await applyCandidateRecord(root, task.task_id, record);
  assert.equal(afterVisual.record.stage, 'S5_WAIT_BLOCKED');
});

test('candidate index groups the same candidate across tasks', () => {
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const first = buildCandidateRecord(task, { candidates: [candidate()] }, { keys });
  const second = buildCandidateRecord(task, { candidates: [candidate()] }, { keys: { ...keys, titles: ['Other'] } });
  second.task_id = 'TW-9002';
  const index = buildCandidateIndex([
    { record: first, changed: true, written: true },
    { record: second, changed: true, written: true }
  ], { matchesRef: 'matches.json' });
  assert.equal(index.candidates.length, 1);
  assert.deepEqual(index.candidates[0].tasks.map(item => item.task_id).sort(), ['TW-9001', 'TW-9002']);
});
