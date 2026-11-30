import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildFrameIndex, findFrames, processTask, runAuto, selectTasks } from '../scripts/lib/auto-pipeline.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-pipeline-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeJson(root, relative, value) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
}

function fixture(root, count = 20) {
  const results = [];
  for (let index = 1; index <= count; index++) {
    const id = `TW-${String(index).padStart(4, '0')}`;
    const task = {
      task_id: id, revision: 1, status: 'hold', next_action: 'research', evidence_refs: [],
      members: [{ file_id: `file-${index}`, path: `My Twitter/old-${index}.mp4` }],
      metadata: { name: `TrueAnal Fixture ${index} - 1080p.mp4`, duration_seconds: '600', width: '1920', height: '1080' },
    };
    writeJson(root, `state/tasks/${id}.json`, task);
    results.push({
      task_id: id, next_action: 'research', duration_seconds: 600, name: task.metadata.name,
      candidates: [{ site: 'trueanal', url: `https://tour.trueanal.com/scenes/fixture-${index}`,
        title: `Fixture Scene ${index}`, models: ['Fixture Performer'], runtime: '10:00', runtime_seconds: 600,
        date: '2026-10-01', score: 100, reasons: ['runtime_exact:0s'] }],
    });
  }
  return { schema_version: 1, results };
}

test('selects 20 nonterminal tasks with catalog candidates', t => {
  const root = temporary(t);
  const matches = fixture(root, 25);
  const selected = selectTasks({ root, matches, scope: 'mike', limit: 20 });
  assert.equal(selected.length, 20);
  assert.ok(selected.every(item => item.match?.candidates?.length));
});

test('20 tasks run unattended to a reasoned stop and never write the cloud in dry-run', async t => {
  const root = temporary(t);
  const matches = fixture(root, 20);
  const state = await runAuto({ root, runId: 'auto-test', matches, limit: 20,
    visualQuery: async () => { throw new Error('must not run without frames'); } });
  assert.equal(state.status, 'completed');
  assert.equal(state.counts.processed, 20);
  assert.equal(state.counts.needs_frames, 20);
  assert.equal(state.cloud_writes, 0);
  assert.equal(state.tasks.length, 20);
  for (const task of state.tasks) {
    assert.equal(task.status, 'needs_frames');
    assert.ok(task.reason);
    assert.ok(task.next_action);
    assert.ok(task.resume_condition);
  }
});

test('approved gate is required before --apply; dry-run only proposes a name', async t => {
  const root = temporary(t);
  const matches = fixture(root, 1);
  const frame = path.join(root, 'frame.png');
  fs.writeFileSync(frame, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const task = JSON.parse(fs.readFileSync(path.join(root, 'state/tasks/TW-0001.json'), 'utf8'));
  task.members[0].frame_refs = ['frame.png'];
  writeJson(root, 'state/tasks/TW-0001.json', task);
  const candidate = matches.results[0].candidates[0];
  const visualQuery = async () => ({ results: [{ scene: { url: candidate.url }, auto_confirm_eligible: true, signals: {} }] });
  const base = { root, taskId: 'TW-0001', match: matches.results[0], visualQuery,
    frameIndex: new Map([['TW-0001', new Set([frame])]]) };
  const dry = await processTask(base);
  assert.equal(dry.status, 'needs_approval');
  assert.equal(dry.proposed_name, 'TrueAnal-Fixture Scene 1-Fixture Performer-TwitterClip-2026.10.01-1080p.mp4');
  let writes = 0;
  const execute = async () => { writes++; return { readback: { id: 'file-1' } }; };
  const blocked = await processTask({ ...base, apply: true, execute });
  assert.equal(blocked.status, 'blocked_approval');
  assert.equal(writes, 0);
  writeJson(root, 'research/items/TW-0001/archive-approval.json', { status: 'approved' });
  const applied = await processTask({ ...base, apply: true, folderId: 'folder-1', execute });
  assert.equal(applied.status, 'applied');
  assert.equal(writes, 1);
  assert.equal(applied.archive.readback.id, 'file-1');
});

test('visual rerank evaluates every top candidate and names the eligible winner', async t => {
  const root = temporary(t);
  const matches = fixture(root, 1);
  const frame = path.join(root, 'frame.png');
  fs.writeFileSync(frame, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const task = JSON.parse(fs.readFileSync(path.join(root, 'state/tasks/TW-0001.json'), 'utf8'));
  task.members[0].frame_refs = ['frame.png'];
  writeJson(root, 'state/tasks/TW-0001.json', task);
  const first = matches.results[0].candidates[0];
  const second = { ...first, url: 'https://tour.trueanal.com/scenes/second', title: 'Second Scene',
    models: ['Second Performer'], date: '2026-10-02' };
  matches.results[0].candidates = [first, second];
  let seen = [];
  const visualQuery = async ({ candidates }) => {
    seen = candidates;
    return { results: [
      { scene: { url: first.url }, auto_confirm_eligible: false, score: 200,
        signals: { sift_inliers: 5, sift_good: 10, edge: 0.5 } },
      { scene: { url: second.url }, auto_confirm_eligible: true, score: 170,
        signals: { sift_inliers: 30, sift_good: 50, edge: 0.8 } },
    ] };
  };
  const result = await processTask({ root, taskId: 'TW-0001', match: matches.results[0],
    visualQuery, frameIndex: new Map([['TW-0001', new Set([frame])]]) });
  assert.equal(seen.length, 2);
  assert.equal(result.status, 'needs_approval');
  assert.equal(result.visual.rank, 2);
  assert.equal(result.visual.eligible, true);
  assert.equal(result.proposed_name, 'TrueAnal-Second Scene-Second Performer-TwitterClip-2026.10.02-1080p.mp4');
});

test('visual rerank keeps the best candidate for review when none pass the gate', async t => {
  const root = temporary(t);
  const matches = fixture(root, 1);
  const frame = path.join(root, 'frame.png');
  fs.writeFileSync(frame, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const task = JSON.parse(fs.readFileSync(path.join(root, 'state/tasks/TW-0001.json'), 'utf8'));
  task.members[0].frame_refs = ['frame.png'];
  writeJson(root, 'state/tasks/TW-0001.json', task);
  const first = matches.results[0].candidates[0];
  const second = { ...first, url: 'https://tour.trueanal.com/scenes/second', title: 'Second Scene' };
  matches.results[0].candidates = [first, second];
  const visualQuery = async () => ({ results: [
    { scene: { url: first.url }, auto_confirm_eligible: false, score: 100,
      signals: { sift_inliers: 8, sift_good: 20, edge: 0.6 } },
    { scene: { url: second.url }, auto_confirm_eligible: false, score: 40,
      signals: { sift_inliers: 2, sift_good: 5, edge: 0.3 } },
  ] });
  const result = await processTask({ root, taskId: 'TW-0001', match: matches.results[0],
    visualQuery, frameIndex: new Map([['TW-0001', new Set([frame])]]) });
  assert.equal(result.status, 'needs_review');
  assert.equal(result.visual_rank, 1);
  assert.equal(result.top_candidates.length, 2);
  assert.equal(result.top_candidates[0].scene.url, first.url);
  assert.equal(result.proposed_name, 'TrueAnal-Fixture Scene 1-Fixture Performer-TwitterClip-2026.10.01-1080p.mp4');
});

test('visual rerun stops with visual_query_failed when every candidate errors', async t => {
  const root = temporary(t);
  const matches = fixture(root, 1);
  const frame = path.join(root, 'frame.png');
  fs.writeFileSync(frame, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const task = JSON.parse(fs.readFileSync(path.join(root, 'state/tasks/TW-0001.json'), 'utf8'));
  task.members[0].frame_refs = ['frame.png'];
  writeJson(root, 'state/tasks/TW-0001.json', task);
  const visualQuery = async () => ({ results: [
    { scene: { url: matches.results[0].candidates[0].url }, error: 'candidate_preview_download_failed', signals: null },
  ] });
  const result = await processTask({ root, taskId: 'TW-0001', match: matches.results[0],
    visualQuery, frameIndex: new Map([['TW-0001', new Set([frame])]]) });
  assert.equal(result.status, 'needs_visual_check');
  assert.equal(result.reason, 'visual_query_failed');
  assert.equal(result.candidate_errors.length, 1);
});

test('kill then resume continues from the checkpoint without duplicating tasks', async t => {
  const root = temporary(t);
  const matches = fixture(root, 20);
  const killed = await runAuto({ root, runId: 'auto-resume', matches, limit: 20, simulateKillAfter: 5 });
  assert.equal(killed.status, 'interrupted');
  assert.equal(killed.counts.processed, 5);
  const resumed = await runAuto({ root, runId: 'auto-resume', matches, limit: 20 });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.counts.processed, 20);
  assert.equal(new Set(resumed.tasks.map(task => task.task_id)).size, 20);
  assert.equal(resumed.tasks.length, 20);
});

test('a paused run stops and can resume', async t => {
  const root = temporary(t);
  const matches = fixture(root, 10);
  let pause = false;
  const paused = await runAuto({ root, runId: 'auto-pause', matches, limit: 10,
    pauseCheck: () => { if (pause) return true; pause = true; return false; } });
  assert.equal(paused.status, 'paused');
  assert.ok(paused.cursor >= 1);
  const resumed = await runAuto({ root, runId: 'auto-pause', matches, limit: 10 });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.counts.processed, 10);
});

test('buildFrameIndex includes auto-extracted frames from state/auto/frame-index.json', async t => {
  const root = temporary(t);
  const frame = path.join(root, 'extracted.png');
  fs.writeFileSync(frame, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  writeJson(root, 'state/auto/frame-index.json', { schema_version: 1, tasks: { 'TW-9001': ['extracted.png'] } });
  const index = buildFrameIndex(root);
  assert.deepEqual([...index.get('TW-9001')], [frame]);
  const found = findFrames(root, { task_id: 'TW-9001', members: [], evidence_refs: [] }, index);
  assert.deepEqual(found, [frame]);
});
