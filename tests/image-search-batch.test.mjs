import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ImageSearchBatch, classifyCandidates, normalizeCandidateUrl, normalizeCandidates } from '../scripts/lib/image-search-batch.mjs';
import { ImageSearchRunner } from '../scripts/image-search-runner.mjs';
import { ImageSearchTriplets } from '../scripts/lib/image-search-triplets.mjs';
import { tripletTimes, assessTriplet } from '../scripts/lib/image-search-triplet-policy.mjs';

// These fixtures contain plain test strings, never real media or genuine view_image receipts.
async function tripletFixture(t, options = {}) {
  const f = await fixture(t, { ...options, count: 6 });
  await f.batch.dispose();
  const first = f.manifest.items[0], taskFile = `state/tasks/${first.task_id}.json`;
  const task = JSON.parse(await fs.readFile(path.join(f.root, taskFile)));
  task.metadata = { duration_seconds: '100' };
  task.claim.expires_at = '2030-01-01T00:00:00Z';
  await write(f.root, taskFile, task);
  const items = [];
  for (let index = 0; index < 6; index++) {
    const original = f.manifest.items[index], round = Math.floor(index / 3), slot = index % 3;
    const frame = { ...original.frame, time_seconds: tripletTimes(100, round)[slot],
      evidence_ref: `frame-evidence/${index}.json` };
    await write(f.root, frame.evidence_ref, { source: { sha1: first.file_sha1.toUpperCase(), file_id: first.file_id },
      frames: [{ ...frame, seconds: frame.time_seconds }] });
    const review = JSON.parse(await fs.readFile(path.join(f.root, original.review_ref)));
    review.task_id = first.task_id;
    await write(f.root, original.review_ref, review);
    items.push({ ...first, id: `triplet-${index}`, frame, review_ref: original.review_ref,
      round_index: round, frame_slot: slot });
  }
  const manifest = { schema_version: 1, batch_id: 'triplets-first', mode: 'video_triplets',
    required_engines: ['google_lens'], items: items.slice(0, 3) };
  const openOptions = { ...f.openOptions, manifest, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/triplets-first.json' };
  const batch = await ImageSearchBatch.open(openOptions);
  return { ...f, items, manifest, batch, openOptions };
}

test('duration-based triplets have six distinct points and reject invalid/too-short videos', () => {
  assert.deepEqual(tripletTimes(100), [15, 50, 85]);
  assert.deepEqual(tripletTimes(100, 1), [30, 65, 95]);
  assert.deepEqual(tripletTimes(30), [4.5, 15, 25.5]);
  for (const duration of [0, -1, NaN, Infinity, '30', 0.000001]) assert.throws(() => tripletTimes(duration));
  assert.throws(() => tripletTimes(30, 2));
});

test('triplets finish all three slots even when first is positive or first two are empty', async t => {
  for (const positive of [true, false]) {
    const f = await tripletFixture(t, { finish: ({ tab }) => ({ status: 'query_ready', upload_verified: true,
      full_frame_verified: true, matches: positive && tab.id.startsWith('0.png') ? [{ url: 'https://example.org/work', title: 'work' }] : [] }) });
    const { result } = await drain(f.batch);
    assert.equal(result.summary.counts.settled, 3);
    assert.deepEqual(f.calls.filter(call => call.type === 'submit').map(call => call.frame).sort(), ['0.png', '1.png', '2.png']);
    assert.ok(f.calls.every(call => call.engine === 'google_lens'), 'Disabled Yandex is never contacted');
    const count = f.calls.length;
    const reopened = await ImageSearchBatch.open(f.openOptions);
    assert.equal((await reopened.tick()).done, true);
    assert.equal(f.calls.length, count, 'Resume reuses all three completed hashes');
  }
});

test('triplet manifest requires three distinct timestamps and all slots', async t => {
  const f = await tripletFixture(t);
  for (const bad of [
    { ...f.manifest, items: f.manifest.items.slice(0, 2) },
    { ...f.manifest, items: f.manifest.items.map(item => ({ ...item, frame: { ...item.frame, time_seconds: 15 } })) },
  ]) await assert.rejects(ImageSearchBatch.open({ ...f.openOptions, manifest: bad }), /requires all three|timestamps must be distinct/);
});

test('retry proof must contain three source-bound empty queries, never unrelated jobs', async t => {
  const f = await tripletFixture(t, { finish: () => ({ status: 'query_ready', upload_verified: true, full_frame_verified: true, matches: [] }) });
  await drain(f.batch);
  const frames = [];
  for (const item of f.manifest.items) frames.push({ ...item.frame, frame_slot: item.frame_slot,
    job_id: (await f.runner.jobs.findBySha(item.frame.sha256)).id });
  const proof = { schema_version: 1, kind: 'video_triplet_round', task_id: f.items[0].task_id,
    file_sha1: f.items[0].file_sha1.toUpperCase(), round_index: 0, required_engines: ['google_lens'], outcome: 'all_empty', frames };
  const ref = await write(f.root, 'proof/round0.json', proof);
  const manifest = { ...f.manifest, batch_id: 'triplets-second', items: f.items.slice(3).map(item => ({ ...item, prior_round_ref: ref })) };
  const options = { ...f.openOptions, manifest, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/triplets-second.json' };
  const batch = await ImageSearchBatch.open(options);
  await assert.doesNotReject(batch.supplementalGate(batch.manifest.items[0]));
  const forged = structuredClone(proof);
  forged.frames = [0, 1, 2].map(frame_slot => ({ ...proof.frames[0], frame_slot }));
  await write(f.root, ref, forged);
  await assert.rejects(batch.supplementalGate(batch.manifest.items[0]), /not a complete verified round/);
  const unrelated = structuredClone(proof);
  unrelated.frames[0].evidence_ref = f.items[3].frame.evidence_ref;
  await write(f.root, ref, unrelated);
  await assert.rejects(batch.supplementalGate(batch.manifest.items[0]), /source\/time provenance/);
  await write(f.root, ref, proof);
  await drain(batch);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 6);
});

test('triplet gates reject out-of-duration times and a forged all-empty proof over positive jobs', async t => {
  const f = await tripletFixture(t);
  const outside = structuredClone(f.batch.manifest.items[0]); outside.frame.time_seconds = 100;
  await assert.rejects(f.batch.supplementalGate(outside), /outside source duration/);
  await drain(f.batch);
  const frames = [];
  for (const item of f.manifest.items) frames.push({ ...item.frame, frame_slot: item.frame_slot,
    job_id: (await f.runner.jobs.findBySha(item.frame.sha256)).id });
  const ref = await write(f.root, 'proof/forged-positive.json', { schema_version: 1, kind: 'video_triplet_round',
    task_id: f.items[0].task_id, file_sha1: f.items[0].file_sha1.toUpperCase(), round_index: 0,
    required_engines: ['google_lens'], outcome: 'all_empty', frames });
  const item = { ...f.items[3], file_sha1: f.items[3].file_sha1.toUpperCase(), prior_round_ref: ref };
  await assert.rejects(f.batch.supplementalGate(item), /unverified\/blocked frame/);
});

test('assessment never treats a blocked, unverified, wrong-input or unfinished slot as empty', () => {
  const frame = slot => ({ frame_slot: slot, sha256: `hash-${slot}`, job: { id: `job-${slot}`, input: { sha256: `hash-${slot}` },
    engines: { google_lens: { input_sha256: `hash-${slot}`, query_ready: true, full_frame_verified: true,
      status: 'query_complete_no_links', matches: [] } } } });
  assert.equal(assessTriplet([0, 1, 2].map(frame), ['google_lens']).outcome, 'all_empty');
  for (const patch of [{ status: 'blocked_policy' }, { status: 'awaiting_query' }, { full_frame_verified: false },
    { query_ready: false }, { input_sha256: 'other' }, { matches: undefined }, { matches: [{ url: 'https://example.org' }] }]) {
    const frames = [0, 1, 2].map(frame);
    Object.assign(frames[1].job.engines.google_lens, patch);
    assert.equal(assessTriplet(frames, ['google_lens']).outcome, 'blocked');
  }
  assert.equal(assessTriplet([0, 1, 2].map(frame), ['google_lens', 'yandex']).outcome, 'blocked');
  const positive = [0, 1, 2].map(frame);
  Object.assign(positive[0].job.engines.google_lens, { status: 'ready', matches: [{ url: 'https://example.org' }] });
  assert.equal(assessTriplet(positive, ['google_lens']).outcome, 'no_lead_results');
  positive[0].job.engines.google_lens.matches[0].title = 'ABP-123 official scene';
  assert.equal(assessTriplet(positive, ['google_lens']).outcome, 'results_captured');
  positive[2].job.engines.google_lens.status = 'blocked_upload';
  assert.equal(assessTriplet(positive, ['google_lens']).outcome, 'partial_results');
});

test('controller resumes from review gate, retries exactly once on three empties and stops at six uploads', async t => {
  const f = await tripletFixture(t, { finish: () => ({ status: 'query_ready', upload_verified: true, full_frame_verified: true, matches: [] }) });
  const first = f.items[0];
  const config = { schema_version: 1, run_id: 'image-search-batch-20261018', worker_id: 'scheduler',
    batch_options: { pollDelayMs: 0 }, groups: [{ task_id: first.task_id, task_revision: 1, file_id: first.file_id,
      file_sha1: first.file_sha1, parent_id: 'parent', claim_token: first.claim_token, duration_seconds: 100, history_refs: first.history_refs }] };
  let extractions = 0;
  const prepareFrames = async input => {
    const round = input.items[0].timestamps_seconds[0] === 15 ? 0 : 1;
    extractions++;
    return { items: [{ task_id: first.task_id, status: 'prepared',
      frames: f.items.slice(round * 3, round * 3 + 3).map(item => item.frame) }] };
  };
  const options = { root: f.root, config, runner: f.runner, prepareFrames };
  let controller = await ImageSearchTriplets.open(options);
  const prepared = await controller.prepare();
  assert.equal(prepared.reviews_required.length, 3);
  assert.equal((await controller.runAutomatic()).phase, 'review_frames');
  assert.equal(f.calls.length, 0);
  for (const review of prepared.reviews_required) {
    const original = f.items[review.frame_slot];
    await write(f.root, review.review_ref, JSON.parse(await fs.readFile(path.join(f.root, original.review_ref))));
  }
  controller = await ImageSearchTriplets.open(options);
  assert.equal((await controller.runAutomatic()).next_action, 'prepare');
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 3);
  const second = await controller.prepare();
  for (const review of second.reviews_required) {
    const original = f.items[review.frame_slot + 3];
    await write(f.root, review.review_ref, JSON.parse(await fs.readFile(path.join(f.root, original.review_ref))));
  }
  const completed = await controller.runAutomatic();
  assert.equal(completed.done, true);
  assert.equal(completed.groups[first.task_id].outcome, 'empty_after_rounds');
  assert.equal(extractions, 2);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 6);
  controller = await ImageSearchTriplets.open(options);
  assert.equal((await controller.runAutomatic()).done, true);
  assert.equal((await controller.prepare()).done, true);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 6);
  await assert.rejects(ImageSearchTriplets.open({ ...options, config: { ...config, required_engines: ['yandex'] } }), /config\/checkpoint mismatch/);
});

test('controller automatically samples one final triplet when every first-round result lacks a usable lead', async t => {
  const f = await tripletFixture(t, { finish: () => ({ status: 'query_ready', upload_verified: true,
    full_frame_verified: true, matches: [{ url: 'https://example.org/generic', title: 'Generic video result' }] }) });
  const first = f.items[0];
  const config = { schema_version: 1, run_id: 'image-search-batch-20261018', worker_id: 'scheduler',
    batch_options: { pollDelayMs: 0 }, groups: [{ task_id: first.task_id, task_revision: 1, file_id: first.file_id,
      file_sha1: first.file_sha1, parent_id: 'parent', claim_token: first.claim_token,
      duration_seconds: 100, history_refs: first.history_refs }] };
  const prepareFrames = async input => {
    const round = input.items[0].timestamps_seconds[0] === 15 ? 0 : 1;
    return { items: [{ task_id: first.task_id, status: 'prepared',
      frames: f.items.slice(round * 3, round * 3 + 3).map(item => item.frame) }] };
  };
  const options = { root: f.root, config, runner: f.runner, prepareFrames };
  let controller = await ImageSearchTriplets.open(options);
  const prepared = await controller.prepare();
  for (const review of prepared.reviews_required) {
    const original = f.items[review.frame_slot];
    await write(f.root, review.review_ref, JSON.parse(await fs.readFile(path.join(f.root, original.review_ref))));
  }
  controller = await ImageSearchTriplets.open(options);
  const firstRound = await controller.runAutomatic();
  assert.equal(firstRound.phase, 'prepare_frames');
  assert.equal(firstRound.groups[first.task_id].outcome, 'retry_pending');
  const proof = JSON.parse(await fs.readFile(path.join(f.root, firstRound.groups[first.task_id].round_refs[0])));
  assert.equal(proof.outcome, 'no_lead_results');
  assert.equal(proof.has_candidate_lead, false);

  const next = await controller.prepare();
  for (const review of next.reviews_required) {
    const original = f.items[review.frame_slot + 3];
    await write(f.root, review.review_ref, JSON.parse(await fs.readFile(path.join(f.root, original.review_ref))));
  }
  const final = await controller.runAutomatic();
  assert.equal(final.done, true);
  assert.equal(final.groups[first.task_id].outcome, 'no_lead_after_rounds');
  assert.equal(final.next_action, 'continue_public_candidate_search');
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 6);
  await assert.rejects(ImageSearchTriplets.open({ ...options, config: { ...config, max_rounds: 3 } }), /Invalid triplet max_rounds/);
});

test('controller keeps extraction failures blocked and requires new-run recovery instead of reporting completion', async t => {
  const f = await tripletFixture(t), first = f.items[0];
  const config = { schema_version: 1, run_id: 'image-search-batch-20261018', worker_id: 'scheduler',
    groups: [{ task_id: first.task_id, task_revision: 1, file_id: first.file_id, file_sha1: first.file_sha1,
      parent_id: 'parent', claim_token: first.claim_token, duration_seconds: 100, history_refs: first.history_refs }] };
  const controller = await ImageSearchTriplets.open({ root: f.root, config, runner: f.runner,
    prepareFrames: async () => ({ items: [{ task_id: first.task_id, status: 'blocked', error_code: 'TRANSIENT_NETWORK_FAILURE', frames: [] }] }) });
  const result = await controller.prepare();
  assert.equal(result.phase, 'blocked'); assert.equal(result.done, false); assert.equal(result.processing_complete, true);
  assert.equal(result.groups[first.task_id].outcome, 'preparation_blocked');
  assert.match(result.next_action, /repair_recorded_blocker_then_new_run/);
  assert.equal(f.calls.length, 0);
});

test('triplet browser imports do not require Node process or load CLI extraction at module initialization', async () => {
  const url = pathToFileURL(path.resolve('scripts/lib/image-search-triplets.mjs')).href;
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `delete globalThis.process; await import(${JSON.stringify(url)}); console.log('imported')`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    child.on('error', reject); child.on('close', code => code ? reject(new Error(stderr)) : resolve(stdout));
  });
  assert.match(output, /imported/);
});

const ENGINES = ['google_lens', 'yandex'];
const hash = (value, algorithm = 'sha256') => crypto.createHash(algorithm).update(value).digest('hex');
async function write(root, file, value) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
async function fixture(t, { count = 3, finish, crash, taskPatch = {}, options = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-batch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await write(root, 'state/project.json', { phase: 'twitter', twitter_paused: false });
  const manifest = { schema_version: 1, batch_id: 'test-batch', items: [] };
  for (let i = 0; i < count; i++) {
    const task_id = `TW-${i}`, framePath = `frames/${i}.png`;
    const contents = `synthetic non-media fixture ${i}`;
    await write(root, framePath, contents);
    const sha256 = hash(contents), file_sha1 = hash(`source-${i}`, 'sha1');
    await write(root, `state/tasks/${task_id}.json`, { task_id, id: task_id, revision: 1, source_group: 'TW', sha1: file_sha1,
      members: [{ file_id: `file-${i}`, sha1: file_sha1 }], status: 'researching', next_action: 'research_source', blocker: null,
      claim: { token: `claim-${i}`, run_id: 'image-search-batch-20261018', worker_id: 'scheduler', expires_at: '2026-10-19T00:00:00Z' }, ...taskPatch });
    const proof = await write(root, `reviews/proof-${i}.json`, { tool: 'view_image', image: framePath, result: 'opened' });
    const review_ref = await write(root, `reviews/${i}.json`, { schema_version: 1, task_id, task_revision: 1,
      input_sha256: sha256, image_path: framePath, tool: 'view_image', review_ref: proof,
      full_frame: true, uncropped: true, panel_count: 1, composite: false, multi_scene: false,
      visible_marks: [], selection_reason: 'Distinct scene and intact frame', reviewed_at: '2026-10-18T01:00:00Z' });
    const historyRef = await write(root, `audits/${i}.json`, { schema_version: 1, verified: true, task_id, file_sha1,
      coverage_status: 'missing_job', submission_allowed: true, evidence_ref: proof,
      engines: Object.fromEntries(ENGINES.map(engine => [engine, { restriction: 'none', evidence_ref: proof }])), known_frames: [] });
    manifest.items.push({ id: `item-${i}`, task_id, task_revision: 1, claim_token: `claim-${i}`, file_id: `file-${i}`, file_sha1,
      frame: { path: framePath, sha256, bytes: Buffer.byteLength(contents), width: 4, height: 3, time_seconds: i + 1 }, review_ref,
      history_refs: [historyRef] });
  }
  const calls = [], tabs = new Map(), polls = new Map();
  const adapter = {
    async submitImage(cua, opts) {
      const results = [], returnedTabs = {};
      for (const engine of opts.engines) {
        const tab = { id: `${path.basename(opts.imagePath)}-${engine}`, async markHandoff() {} };
        tabs.set(tab.id, tab); returnedTabs[engine] = tab;
        calls.push({ type: 'submit', engine, frame: path.basename(opts.imagePath) });
        await opts.onProgress({ engine, stage: 'opening', phase: 'completed', tab_id: tab.id });
        await opts.onProgress({ engine, stage: 'file_selected', phase: 'started', tab_id: tab.id });
        if (crash?.({ engine, frame: path.basename(opts.imagePath), calls })) throw new Error('simulated interruption');
        await opts.onProgress({ engine, stage: 'file_selected', phase: 'completed', tab_id: tab.id });
        results.push({ engine, status: 'awaiting_query', file_selected: true, tab_id: tab.id });
      }
      return { record: { results }, tabs: returnedTabs };
    },
    async finishImage(tab, engine, opts) {
      const round = (polls.get(tab.id) || 0) + 1; polls.set(tab.id, round);
      calls.push({ type: 'collect', engine, tab_id: tab.id, timeout: opts.timeoutMs });
      const result = finish?.({ tab, engine, round }) || { status: 'query_ready', upload_verified: true,
        full_frame_verified: true, matches: [{ title: 'nym0089 candidate', url: `https://example.org/${tab.id}` }] };
      return { tab, record: { engine, tab_id: tab.id, result_url: `https://example.org/query/${tab.id}`, ...result } };
    },
  };
  const cua = { async getTab(id) { if (!tabs.has(id)) throw new Error('Missing tab'); return tabs.get(id); } };
  const runner = await new ImageSearchRunner({ root, cua, browserId: 'edge-test', adapter }).init();
  let now = 100000;
  const openOptions = { root, runner, manifest, run: 'image-search-batch-20261018', pollDelayMs: 0,
    maxInFlight: options.maxInFlight ?? 2, clock: () => now, ...options };
  const batch = await ImageSearchBatch.open(openOptions);
  return { root, runner, manifest, batch, calls, openOptions, advance(ms) { now += ms; } };
}
async function drain(batch, limit = 50) {
  const actions = [];
  for (let i = 0; i < limit; i++) {
    const result = await batch.tick(); actions.push(...(result.actions || (result.action ? [result.action] : [])));
    if (result.done) return { result, actions };
    if (!(result.actions?.length || result.action)) throw new Error('Fixture unexpectedly waiting for a timer');
  }
  throw new Error('Batch did not settle');
}
async function replacementFrame(f) {
  const item = structuredClone(f.manifest.items[0]);
  const contents = 'A new complete unmodified synthetic time point';
  item.id = 'replacement'; item.supplemental_index = 0;
  item.frame = { ...item.frame, path: await write(f.root, 'frames/replacement.png', contents), sha256: hash(contents), bytes: Buffer.byteLength(contents) };
  const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref)));
  review.image_path = item.frame.path; review.input_sha256 = item.frame.sha256;
  item.review_ref = await write(f.root, 'reviews/replacement.json', review);
  return { schema_version: 1, batch_id: 'new-batch-new-index-zero', items: [item] };
}

test('rolling window submits two frames before collection and fairly polls each engine', async t => {
  const f = await fixture(t, { finish: () => ({ status: 'awaiting_query', upload_verified: true, full_frame_verified: false, matches: [] }), options: { maxCollectRounds: 2 } });
  const actions = [];
  for (let i = 0; i < 3; i++) actions.push(...(await f.batch.tick()).actions);
  assert.deepEqual(actions.slice(0, 2).map(a => [a.type, a.item_id]), [['submit', 'item-0'], ['submit', 'item-1']]);
  assert.deepEqual(actions.slice(2).map(a => `${a.item_id}:${a.engine}`), ['item-0:google_lens', 'item-1:google_lens', 'item-0:yandex', 'item-1:yandex']);
  assert.equal(f.calls.filter(c => c.type === 'submit').length, 4);
  assert.ok(f.calls.filter(c => c.type === 'collect').every(c => c.timeout === 12000));
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.waiting, 3);
  const calls = f.calls.length; assert.equal((await f.batch.tick()).done, true); assert.equal(f.calls.length, calls);
});

test('partial positive result continues the other engine and explicit empty results settle', async t => {
  const f = await fixture(t, { count: 2, finish: ({ engine, round }) => engine === 'yandex' && round === 1
    ? { status: 'awaiting_query', upload_verified: true, full_frame_verified: false, matches: [] }
    : { status: 'query_ready', upload_verified: true, full_frame_verified: true,
      matches: engine === 'yandex' ? [] : [{ title: 'nym0089', url: 'https://publisher.example/scene/nym0089' }] } });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.settled, 2);
  assert.equal(f.calls.filter(c => c.type === 'submit').length, 4);
  assert.equal(result.summary.items[0].engine_states.google_lens, 'ready');
  assert.equal(result.summary.items[0].engine_states.yandex, 'query_complete_no_links');
  assert.equal(result.summary.items[0].route, 'converged');
  assert.equal(result.summary.items[0].source_confirmed, false);
});

test('both engines explicitly empty finish without negative source claims or a hot loop', async t => {
  const f = await fixture(t, { count: 1, finish: () => ({ status: 'query_ready', upload_verified: true, full_frame_verified: true, matches: [] }) });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.items[0].route, 'waiting');
  assert.equal(result.summary.counts.settled, 1);
  const count = f.calls.length;
  const reopened = await ImageSearchBatch.open(f.openOptions);
  assert.equal((await reopened.tick()).done, true);
  assert.equal(f.calls.length, count);
});

test('restart trusts saved jobs after an interrupted action and never reuploads selected frames', async t => {
  const f = await fixture(t, { count: 1 });
  await f.batch.tick();
  const saved = JSON.parse(await fs.readFile(f.batch.checkpointPath, 'utf8'));
  saved.pending_action = { type: 'submit', item_id: 'item-0' };
  saved.items['item-0'].state = 'pending'; // Simulate a kill after Runner persisted, before checkpoint completion.
  await fs.writeFile(f.batch.checkpointPath, JSON.stringify(saved));
  const reopened = await ImageSearchBatch.open(f.openOptions);
  await drain(reopened);
  assert.equal(f.calls.filter(c => c.type === 'submit').length, 2);
  assert.ok(f.calls.some(c => c.type === 'collect'));
  assert.ok(reopened.status().items[0].engine_states.google_lens === 'ready');
});

test('uncertain submission exits to technical recovery and cannot be awakened into reupload', async t => {
  let crashed = false;
  const f = await fixture(t, { count: 1, crash: ({ engine }) => engine === 'google_lens' && !crashed && (crashed = true) });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.blocked, 1);
  assert.equal(f.calls.filter(c => c.type === 'submit' && c.engine === 'google_lens').length, 1);
  await write(f.root, 'new-evidence.json', {});
  await assert.rejects(f.batch.wake('item-0', { evidence_refs: ['new-evidence.json'], information_goal: 'Inspect receipt' }), /Repair the existing engine blocker/);
  const reopened = await ImageSearchBatch.open(f.openOptions);
  const previous = f.calls.length; await reopened.tick(); assert.equal(f.calls.length, previous);
});

test('single-end policy block preserves useful candidates and does not strand the other endpoint', async t => {
  const f = await fixture(t, { count: 1, finish: ({ engine }) => engine === 'google_lens'
    ? { status: 'blocked_captcha', matches: [] }
    : { status: 'query_ready', upload_verified: true, full_frame_verified: true, matches: [{ title: 'key12345', url: 'https://official.example/key12345' }] } });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.blocked, 1);
  assert.equal(result.summary.items[0].candidates.length, 1);
  assert.equal(result.summary.items[0].engine_states.yandex, 'ready');
  assert.equal(f.calls.filter(c => c.type === 'collect').length, 2);
});

test('per-engine elapsed budget exits without extra collection; unseen evidence can resume the original query', async t => {
  const f = await fixture(t, { count: 1, finish: () => ({ status: 'awaiting_query', matches: [] }), options: { maxEngineWaitMs: 100 } });
  await f.batch.tick(); f.advance(101);
  const exhausted = await f.batch.tick();
  assert.equal(exhausted.summary.counts.waiting, 1);
  assert.equal(f.calls.filter(c => c.type === 'collect').length, 0);
  await write(f.root, 'wake.json', { evidence: 'Page became ready' });
  await f.batch.wake('item-0', { evidence_refs: ['wake.json'], information_goal: 'Read newly loaded same page' });
  assert.equal((await f.batch.tick()).action.type, 'collect');
  assert.equal(f.calls.filter(c => c.type === 'submit').length, 2);
  f.advance(101); await f.batch.tick();
  await assert.rejects(f.batch.wake('item-0', { evidence_refs: ['wake.json'], information_goal: 'Same observation' }), /previously unseen/);
});

test('inspection gate rejects a boolean, a false SHA, a cropped image and a self reference', async t => {
  for (const change of [
    async (f, item) => { item.review_ref = true; },
    async (f, item) => { const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref))); review.input_sha256 = '0'.repeat(64); await write(f.root, item.review_ref, review); },
    async (f, item) => { const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref))); review.uncropped = false; await write(f.root, item.review_ref, review); },
    async (f, item) => { const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref))); review.review_ref = item.review_ref; await write(f.root, item.review_ref, review); },
  ]) {
    const f = await fixture(t, { count: 1 });
    await change(f, f.manifest.items[0]);
    // Manifest is immutable once opened; update file-backed gate contents, or reopen with a distinct checkpoint for changed metadata.
    const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/gate.json' });
    const result = await batch.tick();
    assert.equal(result.summary.counts.blocked, 1); assert.equal(f.calls.length, 0);
  }
});

test('project pause, revision changes, waiting actions, blockers and member SHA mismatches cannot be bypassed', async t => {
  for (const mutate of [
    async f => write(f.root, 'state/project.json', { phase: 'twitter', twitter_paused: true }),
    async f => { const p = `state/tasks/TW-0.json`, task = JSON.parse(await fs.readFile(path.join(f.root, p))); task.revision++; await write(f.root, p, task); },
    async f => { const p = `state/tasks/TW-0.json`, task = JSON.parse(await fs.readFile(path.join(f.root, p))); task.next_action = 'await_new_key'; await write(f.root, p, task); },
    async f => { const p = `state/tasks/TW-0.json`, task = JSON.parse(await fs.readFile(path.join(f.root, p))); task.blocker = 'Policy pending'; await write(f.root, p, task); },
    async f => { const p = `state/tasks/TW-0.json`, task = JSON.parse(await fs.readFile(path.join(f.root, p))); task.members[0].sha1 = 'f'.repeat(40); await write(f.root, p, task); },
  ]) {
    const f = await fixture(t, { count: 1 }); await mutate(f);
    const result = await f.batch.tick(); assert.equal(result.summary.counts.blocked, 1); assert.equal(f.calls.length, 0);
  }
});

test('saved ready evidence is reusable while paused and does not require a new upload inspection', async t => {
  const f = await fixture(t, { count: 1 }); await drain(f.batch);
  await write(f.root, 'state/project.json', { phase: 'twitter', twitter_paused: true });
  await fs.unlink(path.join(f.root, f.manifest.items[0].review_ref));
  const count = f.calls.length, reopened = await ImageSearchBatch.open(f.openOptions);
  const result = await reopened.tick(); assert.equal(result.summary.counts.settled, 1); assert.equal(f.calls.length, count);
});

test('candidate normalization merges tracked repost links but never confirms a scene or person', () => {
  assert.equal(normalizeCandidateUrl('https://EXAMPLE.org/a/?utm_source=x&b=2#frag'), 'https://example.org/a?b=2');
  const grouped = classifyCandidates({ matchesByEngine: {
    google_lens: [{ title: 'nym0089', url: 'https://example.org/a?utm_source=x' }],
    yandex: [{ title: 'nym0089', url: 'https://example.org/a' }],
  } });
  assert.equal(grouped.route, 'converged'); assert.equal(grouped.candidates.length, 1);
  assert.equal(grouped.independent_sources_verified, false); assert.equal(grouped.performer_confirmed, false);
  assert.equal(classifyCandidates({ matchesByEngine: { yandex: [{ title: 'credit', url: 'https://e.org', public_credits: ['Publicly credited name'] }] } }).route, 'text_lead');
  assert.equal(classifyCandidates({ matchesByEngine: { yandex: [{ url: 'https://e.org', title: 'unrelated' }] } }).route, 'noisy');
  assert.equal(classifyCandidates({ visual: { panel_count: 2 } }).route, 'multi_scene');
});

test('checkpoint must stay inside its worker output directory and rejects manifest changes', async t => {
  const f = await fixture(t, { count: 1 });
  await assert.rejects(ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'state/forbidden.json' }), /worker directory/);
  const manifest = structuredClone(f.manifest); manifest.items[0].task_revision++;
  await assert.rejects(ImageSearchBatch.open({ ...f.openOptions, manifest }), /manifest\/options mismatch/);
});

test('supplemental frames require new information and stop after two consecutive searches add nothing', async t => {
  const f = await fixture(t, { count: 3, finish: () => ({ status: 'query_ready', upload_verified: true, full_frame_verified: true, matches: [] }) });
  const base = f.manifest.items[0];
  for (let i = 1; i < 3; i++) {
    const item = f.manifest.items[i];
    item.task_id = base.task_id; item.task_revision = base.task_revision; item.claim_token = base.claim_token; item.file_sha1 = base.file_sha1; item.file_id = base.file_id;
    item.history_refs = [...base.history_refs];
    item.supplemental_index = i; item.information_goal = `Check distinct complete time point ${i}`;
    item.wake_evidence_refs = [await write(f.root, `new-frame-${i}.json`, { frame: item.frame.sha256 })];
    const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref)));
    review.task_id = base.task_id; await write(f.root, item.review_ref, review);
  }
  const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/supplemental.json' });
  const { result } = await drain(batch);
  assert.equal(f.calls.filter(c => c.type === 'submit').length, 4);
  assert.equal(result.summary.items[2].state, 'blocked');
  assert.match(result.summary.items[2].gate, /Two consecutive/);
});

test('new browser work requires an active matching task claim; cached reads do not', async t => {
  for (const patch of [null, { token: 'wrong', run_id: 'image-search-batch-20261018', worker_id: 'scheduler', expires_at: '2026-10-19T00:00:00Z' },
    { token: 'claim-0', run_id: 'other-run', worker_id: 'scheduler', expires_at: '2026-10-19T00:00:00Z' },
    { token: 'claim-0', run_id: 'image-search-batch-20261018', worker_id: 'other-worker', expires_at: '2026-10-19T00:00:00Z' },
    { token: 'claim-0', run_id: 'image-search-batch-20261018', worker_id: 'scheduler', expires_at: '1970-01-01T00:00:01Z' }]) {
    const f = await fixture(t, { count: 1, taskPatch: { claim: patch } });
    assert.equal((await f.batch.tick()).summary.counts.blocked, 1); assert.equal(f.calls.length, 0);
  }
});

test('legacy empty status without query/scope proof remains blocked and is never a successful empty query', async t => {
  const f = await fixture(t, { count: 1 });
  const created = await f.runner.jobs.create(f.manifest.items[0].frame);
  const job = created.job;
  for (const engine of ENGINES) Object.assign(job.engines[engine], { status: 'query_complete_no_links', query_ready: false, full_frame_verified: false });
  await fs.writeFile(path.join(f.root, 'state/image-search/jobs', `${job.id}.json`), JSON.stringify(job));
  const result = await f.batch.tick();
  assert.equal(result.summary.counts.blocked, 1);
  assert.ok(result.summary.items[0].engine_blockers.every(block => block.reason === 'needs_input_verification'));
  assert.equal(f.calls.length, 0);
});

test('browser work releases the checkpoint lock and an item action lease prevents duplicate submission', async t => {
  const f = await fixture(t, { count: 1 });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const submit = f.runner.submit.bind(f.runner);
  let signal;
  const started = new Promise(resolve => { signal = resolve; });
  f.runner.submit = async metadata => { signal(); await held; return submit(metadata); };
  const sameCheckpoint = await ImageSearchBatch.open(f.openOptions);
  const first = f.batch.tick(); await started;
  await assert.rejects(fs.stat(`${f.batch.checkpointPath}.lock`), { code: 'ENOENT' });
  const waiting = await sameCheckpoint.tick();
  assert.equal(waiting.actions.length, 0, 'the active item lease blocks a duplicate submit while its owner works');
  await assert.rejects(fs.stat(`${f.batch.checkpointPath}.lock`), { code: 'ENOENT' });
  release(); await first;
  await assert.rejects(fs.stat(`${f.batch.checkpointPath}.lock`), { code: 'ENOENT' });
  await f.batch.dispose(); await assert.rejects(f.batch.tick(), /disposed/);
});

test('a separate process observes the persisted action lease and waits for expiry after owner interruption', async t => {
  const f = await fixture(t, { count: 1 });
  await write(f.root, 'manifest.json', f.manifest);
  const moduleUrl = pathToFileURL(path.resolve('scripts/lib/image-search-batch.mjs')).href;
  const jobsUrl = pathToFileURL(path.resolve('scripts/lib/image-search-jobs.mjs')).href;
  const source = `import { ImageSearchBatch } from ${JSON.stringify(moduleUrl)};
    import { ImageSearchJobs } from ${JSON.stringify(jobsUrl)};
    const runner = { browserId:'edge-test', jobs: await new ImageSearchJobs(${JSON.stringify(f.root)}).init(),
      async submit(){ console.log('LEASE_HELD'); await new Promise(()=>{}); }, async collect(){} };
    const keepalive=setInterval(()=>{},1000);
    const batch=await ImageSearchBatch.open({root:${JSON.stringify(f.root)},runner,manifest:'manifest.json',run:'image-search-batch-20261018',pollDelayMs:0,maxInFlight:2,clock:()=>100000});
    await batch.tick(); clearInterval(keepalive);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stderr.on('data', value => { errors += value; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill(); await exited; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Child did not acquire lease: ${errors}`)), 10000);
    child.stdout.on('data', value => { output += value; if (output.includes('LEASE_HELD')) { clearTimeout(timer); resolve(); } });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); if (!output.includes('LEASE_HELD')) reject(new Error(`Child exited ${code}: ${errors}`)); });
  });
  const waiting = await f.batch.tick();
  assert.equal(waiting.actions.length, 0);
  child.kill(); await exited;
  assert.equal((await f.batch.tick()).actions.length, 0, 'an unexpired lease is preserved after the process exits');
  f.advance(121000);
  assert.equal((await f.batch.tick()).actions[0].type, 'submit', 'the expired intent is reconciled and safely retried');
});

test('two task associations for the same SHA share one two-engine query', async t => {
  const f = await fixture(t, { count: 2 });
  const first = f.manifest.items[0], second = f.manifest.items[1];
  second.frame = { ...first.frame };
  const review = JSON.parse(await fs.readFile(path.join(f.root, second.review_ref)));
  review.input_sha256 = first.frame.sha256; review.image_path = first.frame.path;
  await write(f.root, second.review_ref, review);
  const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/shared-sha.json' });
  const { result } = await drain(batch);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 2);
  assert.equal(f.calls.filter(call => call.type === 'collect').length, 2);
  assert.equal(result.summary.items[0].job_id, result.summary.items[1].job_id);
  assert.equal(result.summary.counts.settled, 2);
});

test('changing an evidence filename does not make identical contents new evidence', async t => {
  const f = await fixture(t, { count: 1, finish: () => ({ status: 'awaiting_query', matches: [] }), options: { maxCollectRounds: 1 } });
  await drain(f.batch);
  await write(f.root, 'wake-first.json', { observation: 'new observed page state' });
  await f.batch.wake('item-0', { evidence_refs: ['wake-first.json'], information_goal: 'Check changed page' });
  await drain(f.batch);
  await write(f.root, 'wake-copy.json', { observation: 'new observed page state' });
  await assert.rejects(f.batch.wake('item-0', { evidence_refs: ['wake-copy.json'], information_goal: 'Repeated page state' }), /previously unseen evidence contents/);
});

test('failed pre-action checkpoint write releases its lock and performs no browser work', async t => {
  const f = await fixture(t, { count: 1 });
  const original = f.batch.store.atomic.bind(f.batch.store);
  let failOnce = true;
  try {
    f.batch.store.atomic = async (file, ...args) => {
      if (file === f.batch.checkpointPath && failOnce) { failOnce = false; throw new Error('Injected checkpoint write failure'); }
      return original(file, ...args);
    };
    await assert.rejects(f.batch.tick(), /Injected checkpoint write failure/);
  } finally { f.batch.store.atomic = original; }
  await assert.rejects(fs.stat(`${f.batch.checkpointPath}.lock`), { code: 'ENOENT' });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.batch.tick()).action.type, 'submit');
});

test('engine-level conflicting or absent input SHA downgrades ready and empty results while preserving candidates', async t => {
  for (const empty of [false, true]) {
    const f = await fixture(t, { count: 1, finish: () => ({ status: 'query_ready', upload_verified: true,
      full_frame_verified: true, matches: empty ? [] : [{ title: 'nym0089', url: 'https://example.org/candidate' }] }) });
    await drain(f.batch);
    const found = await f.runner.jobs.findBySha(f.manifest.items[0].frame.sha256);
    const job = await f.runner.jobs.get(found.id);
    if (empty) delete job.engines.google_lens.input_sha256;
    else job.engines.google_lens.input_sha256 = '0'.repeat(64);
    await fs.writeFile(path.join(f.root, 'state/image-search/jobs', `${job.id}.json`), JSON.stringify(job));
    const calls = f.calls.length;
    const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/conflicting-engine.json' });
    const result = await batch.tick();
    assert.equal(result.summary.counts.blocked, 1);
    assert.equal(result.summary.items[0].engine_states.google_lens, 'needs_input_verification');
    assert.equal(result.summary.items[0].route, 'blocked');
    if (!empty) assert.equal(result.summary.items[0].candidates.length, 1);
    assert.equal(f.calls.length, calls);
  }
});

test('missing and unknown historical coverage block fresh and pre-created queued jobs alike', async t => {
  for (const queued of [false, true]) for (const unknown of [false, true]) {
    const f = await fixture(t, { count: 1 });
    if (queued) await f.runner.jobs.create(f.manifest.items[0].frame);
    if (unknown) {
      const ref = f.manifest.items[0].history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, ref)));
      audit.coverage_status = 'unknown'; audit.submission_allowed = true; await write(f.root, ref, audit);
    } else delete f.manifest.items[0].history_refs;
    const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/no-history.json' });
    const result = await batch.tick();
    assert.equal(result.summary.counts.blocked, 1);
    assert.match(result.summary.items[0].gate, /coverage_unverified/); assert.equal(f.calls.length, 0);
  }
});

test('an explicit legacy refusal without a job persists across a new batch and index-zero replacement frame', async t => {
  const f = await fixture(t, { count: 1 });
  const item = f.manifest.items[0];
  await write(f.root, 'legacy-refusal.json', { fixture: true, observation: 'An old short report explicitly refused this file' });
  await write(f.root, 'constraints.json', [{ task_id: item.task_id, file_sha1: item.file_sha1, engine: 'google_lens',
    kind: 'blocked_policy', evidence_ref: 'legacy-refusal.json' }]);
  const auditRef = item.history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, auditRef)));
  audit.constraints_ref = 'constraints.json'; delete audit.engines; await write(f.root, auditRef, audit);
  const first = await f.batch.tick();
  assert.equal(first.summary.counts.blocked, 1); assert.match(first.summary.items[0].gate, /file_policy_restriction/);
  assert.equal(first.summary.items[0].file_history.restrictions.google_lens[0].kind, 'blocked_policy');
  assert.deepEqual(first.summary.items[0].file_history.available_engines, ['yandex']);
  delete audit.constraints_ref;
  audit.engines = Object.fromEntries(ENGINES.map(engine => [engine, { restriction: 'none', evidence_ref: 'legacy-refusal.json' }]));
  await write(f.root, auditRef, audit);
  const manifest = await replacementFrame(f);
  const next = await ImageSearchBatch.open({ ...f.openOptions, manifest, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/new-index-zero.json' });
  const result = await next.tick();
  assert.equal(result.summary.counts.blocked, 1); assert.match(result.summary.items[0].gate, /file_policy_restriction/);
  assert.equal(f.calls.length, 0);
});

test('an existing job with an explicit file SHA1 association contributes a persistent policy restriction', async t => {
  const f = await fixture(t, { count: 1 });
  const content = 'old synthetic full frame';
  await write(f.root, 'frames/old.png', content);
  const { job } = await f.runner.jobs.create({ path: 'frames/old.png', sha256: hash(content) });
  job.file_sha1 = f.manifest.items[0].file_sha1;
  job.engines.google_lens.status = 'blocked_policy';
  await fs.writeFile(path.join(f.root, 'state/image-search/jobs', `${job.id}.json`), JSON.stringify(job));
  const result = await f.batch.tick();
  assert.equal(result.summary.counts.blocked, 1); assert.match(result.summary.items[0].gate, /file_policy_restriction/);
  assert.equal(f.calls.length, 0);
});

test('audited known frames bind old jobs even when legacy jobs have no file SHA1 metadata', async t => {
  const f = await fixture(t, { count: 1 });
  const contents = 'explicitly associated prior time point';
  await write(f.root, 'frames/old.png', contents);
  const { job } = await f.runner.jobs.create({ path: 'frames/old.png', sha256: hash(contents) });
  job.engines.google_lens.status = 'blocked_policy';
  const jobRef = `state/image-search/jobs/${job.id}.json`;
  await write(f.root, jobRef, job);
  const ref = f.manifest.items[0].history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, ref)));
  audit.known_frames = [{ sha256: hash(contents), job_id: job.id, evidence_ref: jobRef }]; await write(f.root, ref, audit);
  const result = await f.batch.tick();
  assert.equal(result.summary.counts.blocked, 1); assert.match(result.summary.items[0].gate, /file_policy_restriction/);
  assert.equal(f.calls.length, 0);
});

test('ready requires boolean query/scope proof and historical age verification constraints also persist', async t => {
  for (const [field, state] of [['query_ready', 'needs_input_verification'], ['full_frame_verified', 'needs_scope_verification']]) {
    const f = await fixture(t, { count: 1 }); await drain(f.batch);
    const found = await f.runner.jobs.findBySha(f.manifest.items[0].frame.sha256), job = await f.runner.jobs.get(found.id);
    job.engines.google_lens[field] = 'true';
    await write(f.root, `state/image-search/jobs/${job.id}.json`, job);
    const calls = f.calls.length, batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/strict-proof.json' });
    const result = await batch.tick();
    assert.equal(result.summary.items[0].engine_states.google_lens, state);
    assert.equal(result.summary.counts.blocked, 1); assert.equal(f.calls.length, calls);
  }
  const f = await fixture(t, { count: 1 });
  const ref = f.manifest.items[0].history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, ref)));
  audit.constraints_ref = await write(f.root, 'age-constraints.json', { constraints: [{ file_sha1: f.manifest.items[0].file_sha1,
    engine: 'all', kind: 'blocked_age_verification', evidence_ref: 'reviews/proof-0.json' }] });
  await write(f.root, ref, audit);
  const result = await f.batch.tick();
  assert.equal(result.summary.counts.blocked, 1);
  assert.deepEqual(result.summary.items[0].file_history.available_engines, []);
  assert.equal(f.calls.length, 0);
});

test('a history change after planning is rechecked immediately before browser work', async t => {
  const f = await fixture(t, { count: 1 });
  const fileHistory = f.batch.fileHistory.bind(f.batch);
  let calls = 0;
  f.batch.fileHistory = async (...args) => {
    calls++;
    if (calls === 2) {
      const ref = f.manifest.items[0].history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, ref)));
      audit.engines.google_lens.restriction = 'blocked_policy';
      await write(f.root, ref, audit);
    }
    return fileHistory(...args);
  };
  const result = await f.batch.tick();
  assert.equal(result.actions[0].type, 'submit'); assert.equal(result.summary.counts.blocked, 1);
  assert.match(result.summary.items[0].gate, /file_policy_restriction/); assert.equal(f.calls.length, 0);
});

test('a maintenance block sends two frames only to the healthy engine and persists their partial outcome', async t => {
  const f = await fixture(t, { count: 2 });
  await write(f.root, 'maintenance.json', { fixture: true, engine: 'yandex', heading: 'The service is under construction. We will be back soon.' });
  const status = await f.batch.blockPlatform('yandex', { reason: 'Maintenance page observed', evidence_ref: 'maintenance.json' });
  assert.equal(status.platform_blocks.yandex.blocked, true);
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.settled, 2);
  assert.equal(f.calls.filter(call => call.type === 'submit' && call.engine === 'yandex').length, 0);
  assert.equal(f.calls.filter(call => call.type === 'submit' && call.engine === 'google_lens').length, 2);
  assert.equal(f.calls.filter(call => call.type === 'collect' && call.engine === 'yandex').length, 0);
  assert.ok(result.summary.items.every(item => item.engine_states.google_lens === 'ready'
    && item.engine_states.yandex === 'blocked_upload' && item.engine_blockers.some(block => block.platform === true)));
  const calls = f.calls.length; await f.batch.tick(); assert.equal(f.calls.length, calls);
  const reopened = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/maintenance-inherited.json' });
  const inherited = await reopened.tick();
  assert.equal(inherited.done, true); assert.equal(f.calls.length, calls);
  assert.equal(inherited.summary.platform_blocks.yandex.blocked, true);
});

test('platform recovery requires new evidence and cannot clear an independent file policy restriction', async t => {
  const f = await fixture(t, { count: 1 });
  await write(f.root, 'maintenance.json', { fixture: true, state: 'maintenance' });
  await f.batch.blockPlatform('yandex', { reason: 'Observed maintenance', evidence_ref: 'maintenance.json' });
  await assert.rejects(f.batch.clearPlatform('yandex', { reason: 'Retry', evidence_ref: 'maintenance.json' }), /previously unseen/);
  await write(f.root, 'maintenance-copy.json', { fixture: true, state: 'maintenance' });
  await assert.rejects(f.batch.clearPlatform('yandex', { reason: 'Copied observation', evidence_ref: 'maintenance-copy.json' }), /previously unseen/);
  const item = f.manifest.items[0], ref = item.history_refs[0], audit = JSON.parse(await fs.readFile(path.join(f.root, ref)));
  audit.engines.google_lens.restriction = 'blocked_policy'; await write(f.root, ref, audit);
  await write(f.root, 'restored.json', { fixture: true, state: 'normal search entry observed' });
  const status = await f.batch.clearPlatform('yandex', { reason: 'New entry readback shows service restored', evidence_ref: 'restored.json' });
  assert.equal(status.platform_blocks.yandex.blocked, false);
  const result = await f.batch.tick();
  assert.equal(result.summary.counts.blocked, 1); assert.match(result.summary.items[0].gate, /file_policy_restriction/);
  assert.equal(f.calls.length, 0);
});

test('platform changes require existing evidence and preserve already submitted uncertain engines', async t => {
  const f = await fixture(t, { count: 1 });
  await assert.rejects(f.batch.blockPlatform('yandex', { reason: 'Unproven', evidence_ref: 'missing.json' }), /ENOENT/);
  await assert.rejects(f.batch.blockPlatform('unknown', { reason: 'x', evidence_ref: 'reviews/proof-0.json' }), /engine, reason/);
  await f.batch.tick();
  const found = await f.runner.jobs.findBySha(f.manifest.items[0].frame.sha256), job = await f.runner.jobs.get(found.id);
  job.engines.yandex.status = 'submission_uncertain';
  await write(f.root, `state/image-search/jobs/${job.id}.json`, job);
  await write(f.root, 'maintenance.json', { fixture: true, state: 'maintenance' });
  await f.batch.blockPlatform('yandex', { reason: 'Under construction', evidence_ref: 'maintenance.json' });
  await write(f.root, 'restored.json', { fixture: true, state: 'restored' });
  await f.batch.clearPlatform('yandex', { reason: 'Entry restored', evidence_ref: 'restored.json' });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.items[0].engine_states.yandex, 'submission_uncertain');
  assert.equal(f.calls.filter(call => call.type === 'submit' && call.engine === 'yandex').length, 1);
});

test('one observed upload failure trips the platform breaker before the next frame', async t => {
  const f = await fixture(t, { count: 2, options: { maxInFlight: 1 } });
  await f.batch.tick();
  const found = await f.runner.jobs.findBySha(f.manifest.items[0].frame.sha256), job = await f.runner.jobs.get(found.id);
  job.engines.yandex.status = 'blocked_upload';
  await write(f.root, `state/image-search/jobs/${job.id}.json`, job);
  await write(f.root, 'maintenance.json', { fixture: true, heading: 'The service is under construction. We will be back soon.' });
  await f.batch.blockPlatform('yandex', { reason: 'First frame encountered maintenance', evidence_ref: 'maintenance.json' });
  const { result } = await drain(f.batch);
  assert.equal(result.summary.counts.settled, 2);
  assert.equal(f.calls.filter(call => call.type === 'submit' && call.engine === 'yandex').length, 1);
  assert.equal(f.calls.filter(call => call.type === 'submit' && call.engine === 'google_lens').length, 2);
  assert.equal(f.calls.filter(call => call.type === 'collect' && call.engine === 'yandex').length, 0);
  assert.ok(result.summary.items.every(item => item.engine_states.google_lens === 'ready'
    && item.engine_blockers.some(block => block.platform === true && block.engine === 'yandex')));
});


test('slow submission has independent timing and cannot consume the first collection window', async t => {
  const f = await fixture(t, { count: 1, options: { maxEngineWaitMs: 60000 } });
  const submit = f.runner.submit.bind(f.runner);
  f.runner.submit = async (...args) => { f.advance(94000); return submit(...args); };
  const result = await f.batch.tick(), item = result.summary.items[0];
  assert.equal(result.action.type, 'submit');
  assert.equal(item.state, 'active');
  assert.equal(item.engine_budgets.google_lens.started_at, 194000);
  assert.equal(item.engine_budgets.google_lens.rounds, 0);
  assert.deepEqual(item.timings_ms, { submit: 94000, collect: 0 });
  assert.equal(item.last_action_timing.elapsed_ms, 94000);
  assert.equal(item.last_action_timing.outcome, 'completed');
  f.advance(59000);
  assert.equal((await f.batch.tick()).action.type, 'collect');
  assert.equal(f.calls.find(call => call.type === 'collect').timeout, 1000);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 2);
});

test('slow interrupted submission resumes the persisted original query without retransmission', async t => {
  const f = await fixture(t, { count: 1, options: { maxEngineWaitMs: 60000 } });
  const submit = f.runner.submit.bind(f.runner);
  f.runner.submit = async (...args) => {
    await submit(...args); f.advance(94000);
    throw new Error('SYNTHETIC interruption after authoritative receipt');
  };
  const submitted = await f.batch.tick();
  const item = submitted.summary.items[0];
  assert.equal(item.state, 'active');
  assert.equal(item.engine_budgets.google_lens.started_at, 194000);
  assert.equal(item.last_action_timing.outcome, 'error');
  const before = await f.runner.jobs.get(item.job_id);
  const reopened = await ImageSearchBatch.open(f.openOptions);
  await drain(reopened);
  const after = await f.runner.jobs.get(item.job_id);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 2);
  assert.equal(after.id, before.id);
  for (const engine of ENGINES) {
    assert.equal(after.engines[engine].tab_id, before.engines[engine].tab_id);
    assert.equal(after.engines[engine].attempt_id, before.engines[engine].attempt_id);
    assert.equal(after.engines[engine].status, 'ready');
  }
});



test('candidate locale mirrors group one item and preserve raw collector observations', () => {
  const hosts = ['www', 'es', 'pl', 'fr'];
  const raw = hosts.map((host, index) => ({
    url: `https://${host}.eporner.com/video-rtqu3jp587B/leah-winters-1-big-ass/?utm_source=lens#result`,
    title: `Localized title ${index}`, snippet: `Observed snippet ${index}`,
    thumbnail_url: `https://thumb.example/${index}.jpg`,
    thumbnail: { url: `https://thumb.example/${index}.jpg`, width: 120, height: 80 },
    extra_future_field: { rank: index + 1 },
    public_credits: index % 2 ? ['Conflicting third-party label'] : ['First third-party label'],
  }));
  const result = classifyCandidates({ matchesByEngine: { google_lens: raw } });
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.url, 'https://www.eporner.com/video-rtqu3jp587B/leah-winters-1-big-ass');
  assert.match(candidate.content_key, /^eporner:video:rtqu3jp587B:/);
  assert.equal(candidate.urls.length, 4); assert.equal(candidate.observations.length, 4);
  assert.deepEqual(candidate.titles, raw.map(value => value.title));
  assert.deepEqual(candidate.public_credits, ['First third-party label', 'Conflicting third-party label']);
  assert.deepEqual(candidate.work_keys, []);
  for (const [index, observation] of candidate.observations.entries()) {
    for (const key of Object.keys(raw[index])) assert.deepEqual(observation[key], raw[index][key]);
    assert.equal(observation.engine, 'google_lens');
  }
  const reverse = normalizeCandidates({ google_lens: [...raw].reverse() })[0];
  assert.equal(candidate.url, reverse.url); assert.equal(candidate.content_key, reverse.content_key);
  assert.equal(result.source_confirmed, false); assert.equal(result.performer_confirmed, false);
  assert.equal(result.independent_sources_verified, false);
  const bothEngines = normalizeCandidates({ google_lens: [raw[0]], yandex: [raw[1]] });
  assert.equal(bothEngines.length, 1); assert.deepEqual(bothEngines[0].engines, ['google_lens', 'yandex']);
});

test('candidate locale grouping preserves IDs, path semantics and unrecognized hosts', () => {
  const url = 'https://www.eporner.com/video-rtqu3jp587B/example';
  for (const distinct of [
    'https://es.eporner.com/video-rtqu3jp587b/example',
    'https://es.eporner.com/video-AbCdEf12345/example',
    'https://es.eporner.com/video-rtqu3jp587B/other-slug',
    'https://es.eporner.com/video-rtqu3jp587B/example?part=2',
    'https://foo.eporner.com/video-rtqu3jp587B/example',
    'https://eporner.com.evil.test/video-rtqu3jp587B/example',
    'https://noteporner.com/video-rtqu3jp587B/example',
    'https://es.eporner.com:8443/video-rtqu3jp587B/example',
  ]) assert.equal(normalizeCandidates({ google_lens: [{ url, title: 'same' }, { url: distinct, title: 'same' }] }).length, 2, distinct);
  for (const urls of [
    ['https://www.example.org/item/123', 'https://fr.example.org/item/123'],
    ['https://www.eporner.com/search/rtqu3jp587B', 'https://es.eporner.com/search/rtqu3jp587B'],
  ]) assert.equal(normalizeCandidates({ google_lens: urls.map(url => ({ url })) }).length, 2);
  const tracked = normalizeCandidates({ google_lens: [
    { url: `${url}?part=1&utm_source=x#f` }, { url: url.replace('www.', 'fr.') + '?part=1' },
  ] });
  assert.equal(tracked.length, 1);
});

test('supplemental locale mirrors are not new candidate information', async t => {
  const f = await fixture(t, { count: 2, finish: ({ tab }) => ({ status: 'query_ready', upload_verified: true,
    full_frame_verified: true, matches: [{ title: 'Localized title',
      url: `https://${tab.id.startsWith('0.png') ? 'www' : 'fr'}.eporner.com/video-rtqu3jp587B/example` }] }) });
  const base = f.manifest.items[0], item = f.manifest.items[1];
  item.task_id = base.task_id; item.task_revision = base.task_revision; item.claim_token = base.claim_token;
  item.file_sha1 = base.file_sha1; item.file_id = base.file_id; item.history_refs = [...base.history_refs];
  item.supplemental_index = 1; item.information_goal = 'Check a separate complete time point';
  item.wake_evidence_refs = [await write(f.root, 'new-complete-frame.json', { frame: item.frame.sha256 })];
  const review = JSON.parse(await fs.readFile(path.join(f.root, item.review_ref)));
  review.task_id = base.task_id; await write(f.root, item.review_ref, review);
  const batch = await ImageSearchBatch.open({ ...f.openOptions, checkpointPath: 'runs/image-search-batch-20261018/workers/scheduler/mirrors.json' });
  const { result } = await drain(batch);
  assert.equal(result.summary.items[0].no_increment, false);
  assert.equal(result.summary.items[1].no_increment, true);
  assert.equal(result.summary.items[1].candidates.length, 1);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 4);
});


test('autonomous driver submits, verifies and collects a Lens-only batch without manual ticks',async t=>{
 const f=await fixture(t,{count:2});await write(f.root,'maintenance.json',{state:'maintenance'});await f.batch.blockPlatform('yandex',{reason:'Observed maintenance',evidence_ref:'maintenance.json'});
 const events=[];const result=await f.batch.runAutomatic({maxTicks:32,onProgress:e=>events.push(e)});
 assert.equal(result.done,true);assert.equal(result.exit_reason,'complete');assert.equal(result.summary.counts.settled,2);assert.ok(events.length>=2);
 assert.equal(f.calls.filter(c=>c.type==='submit').length,2);assert.ok(f.calls.every(c=>c.engine==='google_lens'));
 assert.ok(result.summary.items.every(i=>i.usable_engines.includes('google_lens')&&i.route==='converged'&&i.source_confirmed===false));
 const before=f.calls.length;await f.batch.runAutomatic();assert.equal(f.calls.length,before);
});

test('autonomous driver yields a checkpoint and resumes original queries without another upload',async t=>{
 const f=await fixture(t,{count:1});const first=await f.batch.runAutomatic({maxTicks:1});assert.equal(first.done,false);assert.equal(first.exit_reason,'tick_limit');
 const before=await f.runner.jobs.get(first.summary.items[0].job_id);const reopened=await ImageSearchBatch.open(f.openOptions);const result=await reopened.runAutomatic();const after=await f.runner.jobs.get(before.id);
 assert.equal(result.done,true);assert.equal(f.calls.filter(c=>c.type==='submit').length,2);assert.equal(after.engines.google_lens.attempt_id,before.engines.google_lens.attempt_id);
});


test('a reviewed supplemental frame proceeds after usable Lens results while the other platform is skipped',async t=>{
 const f=await fixture(t,{count:2});const base=f.manifest.items[0],next=f.manifest.items[1];Object.assign(next,{task_id:base.task_id,task_revision:base.task_revision,claim_token:base.claim_token,file_sha1:base.file_sha1,file_id:base.file_id,history_refs:[...base.history_refs],supplemental_index:1,information_goal:'Check a different full scene'});
 next.wake_evidence_refs=[await write(f.root,'new-scene.json',{time:43.5,sha:next.frame.sha256})];const review=JSON.parse(await fs.readFile(path.join(f.root,next.review_ref)));review.task_id=base.task_id;await write(f.root,next.review_ref,review);
 await write(f.root,'maintenance.json',{state:'maintenance'});const batch=await ImageSearchBatch.open({...f.openOptions,checkpointPath:'runs/image-search-batch-20261018/workers/scheduler/supplemental-platform.json'});await batch.blockPlatform('yandex',{reason:'Observed maintenance',evidence_ref:'maintenance.json'});
 const result=await batch.runAutomatic();assert.equal(result.done,true);assert.equal(result.summary.counts.settled,2);assert.equal(f.calls.filter(c=>c.type==='submit').length,2);assert.ok(f.calls.every(c=>c.engine==='google_lens'));
});


test('repeated passive loading backs off polling without uploading again',async t=>{
 const f=await fixture(t,{count:1,finish:()=>({status:'awaiting_query',reason:'query_image_loading',upload_verified:false,full_frame_verified:false,matches:[]})});await f.batch.tick();
 let r=await f.batch.tick();let b=r.summary.items[0].engine_budgets.google_lens;assert.equal(b.next_poll_delay_ms,500);f.advance(500);
 await f.batch.tick();f.advance(500);r=await f.batch.tick();b=r.summary.items[0].engine_budgets.google_lens;assert.equal(b.next_poll_delay_ms,1000);assert.equal(f.calls.filter(c=>c.type==='submit').length,2);assert.ok(r.summary.items[0].collection_observations.length>0);
});

// Append to tests/image-search-batch.test.mjs; uses its existing fixture/write helpers.

test('pre-submit gate repair and wake preserve a full collection window after a slow first upload', async t => {
  const f = await fixture(t, { count: 1, options: { maxEngineWaitMs: 60000 } });
  await write(f.root, 'state/project.json', { phase: 'twitter', twitter_paused: true });
  const blocked = await f.batch.tick();
  assert.equal(blocked.summary.items[0].state, 'blocked');
  assert.equal(blocked.summary.items[0].gate, 'phase_paused');
  assert.equal(f.calls.length, 0);
  await write(f.root, 'state/project.json', { phase: 'twitter', twitter_paused: false });
  await write(f.root, 'phase-repair.json', { fixture: true, observation: 'Project phase resumed; no query has been submitted' });
  const woken = await f.batch.wake('item-0', { evidence_refs: ['phase-repair.json'], information_goal: 'Perform the first query after project phase repair' });
  assert.equal(woken.items[0].engine_budgets.google_lens.started_at, null);
  const submit = f.runner.submit.bind(f.runner);
  f.runner.submit = async (...args) => { f.advance(94000); return submit(...args); };
  const submitted = await f.batch.tick(), item = submitted.summary.items[0];
  assert.equal(submitted.action.type, 'submit');
  assert.equal(item.state, 'active');
  assert.equal(item.engine_budgets.google_lens.started_at, 194000);
  assert.equal(item.engine_budgets.google_lens.rounds, 0);
  assert.equal((await f.batch.tick()).action.type, 'collect');
  assert.equal(f.calls.find(call => call.type === 'collect').timeout, 12000);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 2);
});

test('scope and Exact-after-scope processing back off and preserve the next due time across reopen', async t => {
  for (const reason of ['scope_processing', 'exact_processing_after_scope']) {
    const f = await fixture(t, { count: 1, finish: () => ({ status: 'awaiting_query', reason,
      upload_verified: true, full_frame_verified: false, matches: [] }) });
    await write(f.root, 'maintenance.json', { fixture: true, state: 'maintenance' });
    await f.batch.blockPlatform('yandex', { reason: 'Observed synthetic maintenance', evidence_ref: 'maintenance.json' });
    await f.batch.tick();
    let result = await f.batch.tick();
    let budget = result.summary.items[0].engine_budgets.google_lens;
    assert.equal(budget.idle_polls, 1, reason);
    assert.equal(budget.next_poll_delay_ms, 500, reason);
    assert.equal((await f.batch.tick()).action, null, 'No collection before the next due time');
    assert.equal(f.calls.filter(call => call.type === 'collect').length, 1);
    f.advance(500);
    result = await f.batch.tick();
    budget = result.summary.items[0].engine_budgets.google_lens;
    assert.equal(budget.idle_polls, 2, reason);
    assert.equal(budget.next_poll_delay_ms, 1000, reason);
    const reopened = await ImageSearchBatch.open(f.openOptions);
    assert.equal((await reopened.tick()).action, null, 'Restart must not poll before the persisted due time');
    assert.equal(f.calls.filter(call => call.type === 'collect').length, 2);
    assert.equal(f.calls.filter(call => call.type === 'submit').length, 1, 'Original Lens upload only');
    assert.ok(f.calls.every(call => call.engine === 'google_lens'));
  }
});
