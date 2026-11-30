/**
 * Integration fixtures only. These tests never call a cloud service or browser.
 * Every generated PNG visibly says FIXTURE, and every synthetic inspection/audit
 * says actual_tool_execution:false. No generated record is real research evidence.
 * Imports deliberately target the future tests/ location; root will review/copy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ImageSearchRunner } from '../scripts/image-search-runner.mjs';
import { ImageSearchJobs } from '../scripts/lib/image-search-jobs.mjs';
import { ImageSearchBatch } from '../scripts/lib/image-search-batch.mjs';

const ENGINES = ['google_lens', 'yandex'];
const RUN = 'synthetic-integration-fixture';
const WORKER = 'fixture-scheduler';
const sha = (data, algorithm = 'sha256') => crypto.createHash(algorithm).update(data).digest('hex');
const mark = { fixture: true, fixture_kind: 'synthetic_automated_test_only', actual_tool_execution: false };
const glyphs = {
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
};
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) { crc ^= value; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function fixturePng(index) {
  const width = 112, height = 40;
  const pixels = Buffer.alloc(width * height * 3);
  for (let offset = 0; offset < pixels.length; offset += 3) { pixels[offset] = 15 + index * 4; pixels[offset + 1] = 25; pixels[offset + 2] = 50; }
  for (const [letterIndex, letter] of [...'FIXTURE'].entries()) for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) {
    if (glyphs[letter][y][x] !== '1') continue;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const at = ((8 + y * 2 + dy) * width + 14 + letterIndex * 12 + x * 2 + dx) * 3;
      pixels.fill(255, at, at + 3);
    }
  }
  const chunk = (type, body) => {
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4), tag = Buffer.from(type);
    size.writeUInt32BE(body.length); checksum.writeUInt32BE(crc32(Buffer.concat([tag, body])));
    return Buffer.concat([size, tag, body, checksum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const scanlines = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), pixels.subarray(y * width * 3, (y + 1) * width * 3)])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from(`Description\0SYNTHETIC FIXTURE ${index}; no real media; no tool inspection`)),
    chunk('IDAT', zlib.deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))]);
}

async function write(root, relative, value) {
  const target = path.join(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, Buffer.isBuffer(value) ? value : `${JSON.stringify(value, null, 2)}\n`);
  return relative;
}

async function fixture(t, { count = 20, modeFor = index => ['normal', 'empty', 'policy', 'slow'][index % 4] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'synthetic-only-image-integration-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await write(root, 'state/project.json', { ...mark, phase: 'twitter', twitter_paused: false,
    note: 'Isolated synthetic fixture project. Never use this directory as actual provenance evidence.' });
  const manifest = { ...mark, schema_version: 1, batch_id: 'synthetic-twenty-fixture', items: [] };
  const taskBefore = new Map(), byPath = new Map(), tabs = new Map(), polls = new Map(), calls = [];
  const epoch = Date.now();
  let now = epoch;
  for (let index = 0; index < count; index++) {
    const task_id = `TW-${String(index).padStart(4, '0')}`, framePath = `fixtures/FIXTURE-${index}.png`;
    const data = fixturePng(index), frameSha = sha(data), fileSha = sha(`synthetic fixture source ${index}`, 'sha1').toUpperCase();
    await write(root, framePath, data);
    const taskPath = `state/tasks/${task_id}.json`;
    await write(root, taskPath, { ...mark, task_id, revision: 1, source_group: 'TW', sha1: fileSha,
      members: [{ ...mark, file_id: `fixture-file-${index}`, sha1: fileSha }],
      status: 'researching', next_action: 'synthetic_fixture_search', blocker: null,
      updated_at: new Date(epoch - 1000).toISOString(),
      claim: { token: `fixture-claim-${index}`, worker_id: WORKER, run_id: RUN, expires_at: new Date(epoch + 3600000).toISOString() } });
    taskBefore.set(taskPath, await fs.readFile(path.join(root, taskPath), 'utf8'));
    const receipt = await write(root, `fixtures/reviews/FIXTURE-RECEIPT-${index}.json`, { ...mark, schema_version: 1,
      tool: 'view_image', image: framePath, input_sha256: frameSha, result: 'synthetic contract fixture; no actual tool call occurred' });
    const reviewRef = await write(root, `fixtures/reviews/FIXTURE-REVIEW-${index}.json`, { ...mark, schema_version: 1,
      tool: 'view_image', task_id, task_revision: 1, input_sha256: frameSha, image_path: framePath, review_ref: receipt,
      full_frame: true, uncropped: true, panel_count: 1, composite: false, multi_scene: false, visible_marks: ['FIXTURE'],
      selection_reason: 'SYNTHETIC TEST ONLY: generated intact PNG with visible FIXTURE lettering', reviewed_at: new Date(epoch).toISOString() });
    const historyProof = await write(root, `fixtures/history/FIXTURE-PROOF-${index}.json`, { ...mark,
      task_id, file_sha1: fileSha, note: 'Synthetic task has no earlier query history or restrictions; fixture assessment only.' });
    const historyRef = await write(root, `fixtures/history/FIXTURE-AUDIT-${index}.json`, { ...mark, schema_version: 1,
      verified: true, task_id, file_sha1: fileSha, coverage_status: 'known', submission_allowed: true, evidence_ref: historyProof,
      engines: Object.fromEntries(ENGINES.map(engine => [engine, { restriction: 'none', evidence_ref: historyProof }])), known_frames: [] });
    const item = { ...mark, id: `fixture-item-${index}`, task_id, task_revision: 1, claim_token: `fixture-claim-${index}`,
      file_id: `fixture-file-${index}`, file_sha1: fileSha, review_ref: reviewRef, history_refs: [historyRef],
      frame: { ...mark, path: framePath, sha256: frameSha, bytes: data.length, width: 112, height: 40, time_seconds: index + 1 } };
    manifest.items.push(item); byPath.set(path.resolve(root, framePath), { index, mode: modeFor(index), item });
  }
  const adapter = {
    async submitImage(cua, options) {
      const source = byPath.get(options.imagePath);
      assert.ok(source, 'adapter sees only a generated synthetic fixture PNG');
      const results = [], returnedTabs = {};
      for (const engine of options.engines) {
        const tab = { id: `FIXTURE-TAB-${source.index}-${engine}`, ...source, async markHandoff() {},
          async close() { tabs.delete(this.id); } };
        tabs.set(tab.id, tab); returnedTabs[engine] = tab;
        calls.push({ type: 'submit', index: source.index, engine, tab_id: tab.id });
        await options.onProgress({ engine, stage: 'opening', phase: 'completed', tab_id: tab.id });
        await options.onProgress({ engine, stage: 'file_selected', phase: 'started', tab_id: tab.id });
        await options.onProgress({ engine, stage: 'file_selected', phase: 'completed', tab_id: tab.id });
        results.push({ ...mark, engine, status: 'awaiting_query', file_selected: true, tab_id: tab.id });
      }
      return { record: { ...mark, results }, tabs: returnedTabs };
    },
    async finishImage(tab, engine, options) {
      const key = `${tab.index}:${engine}`, round = (polls.get(key) || 0) + 1;
      polls.set(key, round); calls.push({ type: 'collect', index: tab.index, engine, tab_id: tab.id, round, timeout: options.timeoutMs });
      let record;
      if (tab.mode === 'policy' && engine === 'google_lens') {
        record = { status: 'blocked_policy', reason: 'SYNTHETIC FIXTURE provider refusal', matches: [], full_frame_verified: false };
      } else if (tab.mode === 'slow' && round < (engine === 'google_lens' ? 3 : 2)) {
        record = { status: 'awaiting_query', upload_verified: true, matches: [], full_frame_verified: false };
      } else {
        record = { status: 'query_ready', upload_verified: true, full_frame_verified: true,
          matches: tab.mode === 'empty' ? [] : [{ title: `FIXTURE Scene FXT${String(tab.index).padStart(4, '0')}`,
            url: `https://fixture.invalid/scene/${tab.index}` }] };
      }
      return { tab, record: { ...mark, engine, tab_id: tab.id, result_url: `https://fixture.invalid/query/${tab.index}/${engine}`, ...record } };
    },
  };
  const cua = { fixture: true, async getTab(tabId) { assert.ok(tabs.has(tabId), 'reattach original fixture tab'); return tabs.get(tabId); },
    async listTabs() { return [...tabs.keys()].map(id => ({ id })); } };
  const newRunner = async () => new ImageSearchRunner({ root, cua, browserId: 'fixture-edge-browser', run: RUN, worker: WORKER, adapter }).init();
  const runner = await newRunner();
  assert.ok(runner.jobs instanceof ImageSearchJobs);
  const options = { root, runner, manifest, run: RUN, worker: WORKER, maxInFlight: 20,
    maxCollectRounds: 8, maxEngineWaitMs: 120000, pollDelayMs: 0, collectTimeoutMs: 1000, clock: () => now };
  const batch = await ImageSearchBatch.open(options);
  return { root, manifest, batch, runner, options, calls, polls, taskBefore, newRunner,
    advance() { now++; }, modeFor };
}

async function drain(f, batch = f.batch, maximumTicks = 250) {
  const actions = [];
  let result;
  for (let tick = 0; tick < maximumTicks; tick++) {
    f.advance(); result = await batch.tick();
    assert.equal(result.summary.source_confirmed, 0, 'first-pass scheduling never confirms provenance');
    for (const row of result.summary.items) assert.equal(row.source_confirmed, false);
    actions.push(...(result.actions || (result.action ? [result.action] : [])));
    if (result.done) return { result, actions };
    assert.ok(result.actions?.length || result.action, `synthetic zero-delay batch unexpectedly stalled: ${JSON.stringify(result.summary.counts)}`);
  }
  assert.fail(`synthetic integration did not finish within ${maximumTicks} bounded ticks`);
}

async function persistedJob(f, item) {
  const found = await f.runner.jobs.findBySha(item.frame.sha256);
  assert.ok(found, `job exists for ${item.id}`);
  return f.runner.jobs.get(found.id);
}

test('real Runner + Jobs + Batch process 20 explicit fixtures with rolling submission, mixed outcomes and stable completion', async t => {
  const f = await fixture(t);
  const adapterSubmit = f.runner.adapter.submitImage.bind(f.runner.adapter);
  let adapterInFlight = 0, maxAdapterInFlight = 0, started = 0, releaseBarrier;
  const submittedPaths = [];
  const allStarted = new Promise(resolve => { releaseBarrier = resolve; });
  f.runner.adapter.submitImage = async (...args) => {
    adapterInFlight++; started++; maxAdapterInFlight = Math.max(maxAdapterInFlight, adapterInFlight);
    submittedPaths.push(args[1].imagePath);
    if (started === 20) releaseBarrier();
    let timeout;
    try {
      await Promise.race([allStarted, new Promise(resolve => { timeout = setTimeout(resolve, 10000); })]);
      return await adapterSubmit(...args);
    } finally { if (timeout) clearTimeout(timeout); adapterInFlight--; }
  };
  const { result, actions } = await drain(f);
  assert.equal(new Set(submittedPaths).size, 20, `all 20 distinct jobs reach the browser adapter; submissions=${JSON.stringify(submittedPaths)}`);
  assert.equal(started, 20, `each SHA/job is submitted once; submissions=${JSON.stringify(submittedPaths)}`);
  assert.equal(maxAdapterInFlight, 20, 'the independent query jobs overlap in the runtime');
  assert.deepEqual(actions.slice(0, 20).map(action => action.type), Array(20).fill('submit'));
  assert.deepEqual(actions.slice(0, 2).map(action => [action.type, action.item_id]), [['submit', 'fixture-item-0'], ['submit', 'fixture-item-1']]);
  const firstCollect = f.calls.findIndex(call => call.type === 'collect');
  assert.equal(firstCollect, 40, 'all 20 dual-engine submissions start before the first collection');
  assert.equal(new Set(f.calls.slice(0, firstCollect).map(call => `${call.index}:${call.engine}`)).size, 40);
  assert.equal(result.summary.items.length, 20);
  assert.equal(new Set(result.summary.items.map(row => row.id)).size, 20);
  assert.deepEqual(result.summary.counts, { pending: 0, active: 0, settled: 15, waiting: 0, blocked: 5 });
  assert.equal(result.summary.first_pass_finished, 20);
  assert.equal(result.summary.source_confirmed, 0);
  const submissions = f.calls.filter(call => call.type === 'submit');
  assert.equal(submissions.length, 40);
  assert.equal(new Set(submissions.map(call => `${call.index}:${call.engine}`)).size, 40, 'every frame/engine is uploaded once');
  const attemptIds = new Set(), jobIds = new Set();
  for (let index = 0; index < 20; index++) {
    const item = f.manifest.items[index], row = result.summary.items.find(value => value.id === item.id);
    const job = await persistedJob(f, item); jobIds.add(job.id);
    assert.equal(job.input.sha256, item.frame.sha256); assert.equal(row.job_id, job.id);
    assert.equal(job.lease, undefined, 'real image job claim is released');
    for (const engine of ENGINES) {
      assert.ok(job.engines[engine].attempt_id); attemptIds.add(job.engines[engine].attempt_id);
      assert.equal(job.engines[engine].tab_id, `FIXTURE-TAB-${index}-${engine}`);
      assert.equal(f.calls.filter(call => call.type === 'submit' && call.index === index && call.engine === engine).length, 1);
    }
    switch (f.modeFor(index)) {
      case 'normal':
        assert.equal(row.state, 'settled');
        assert.equal(job.engines.google_lens.status, 'ready'); assert.equal(job.engines.yandex.status, 'ready');
        break;
      case 'empty':
        assert.equal(row.state, 'settled'); assert.equal(row.route, 'waiting');
        for (const engine of ENGINES) {
          assert.equal(job.engines[engine].status, 'query_complete_no_links');
          assert.equal(job.engines[engine].query_ready, true); assert.equal(job.engines[engine].full_frame_verified, true);
          assert.deepEqual(job.engines[engine].matches, []);
        }
        break;
      case 'policy':
        assert.equal(row.state, 'blocked'); assert.equal(job.engines.google_lens.status, 'blocked_policy');
        assert.equal(job.engines.yandex.status, 'ready', 'one provider refusal must not strand the other original query');
        assert.equal(f.polls.get(`${index}:google_lens`), 1, 'policy refusal is never polled in a hot loop');
        break;
      case 'slow':
        assert.equal(row.state, 'settled'); assert.equal(job.engines.google_lens.status, 'ready'); assert.equal(job.engines.yandex.status, 'ready');
        assert.equal(f.polls.get(`${index}:google_lens`), 3); assert.equal(f.polls.get(`${index}:yandex`), 2);
        break;
    }
  }
  assert.equal(jobIds.size, 20); assert.equal(attemptIds.size, 40, 'real per-engine attempts stay distinct');
  for (const [ref, original] of f.taskBefore) assert.equal(await fs.readFile(path.join(f.root, ref), 'utf8'), original, 'first-pass integration does not rewrite research state');
  const beforeReopen = f.calls.length;
  await f.batch.dispose();
  const reopened = await ImageSearchBatch.open({ ...f.options, runner: await f.newRunner() });
  const again = await reopened.tick();
  assert.equal(again.done, true); assert.equal(again.summary.source_confirmed, 0); assert.equal(f.calls.length, beforeReopen);
  assert.equal(again.summary.items.length, 20); await reopened.dispose();
});

test('mid-flight checkpoint reopens with a fresh real Runner and resumes original attempts without retransmission', async t => {
  const f = await fixture(t, { count: 3, modeFor: index => index === 0 ? 'slow' : 'normal' });
  await f.batch.dispose();
  f.options = { ...f.options, maxInFlight: 2,
    checkpointPath: 'runs/synthetic-integration-fixture/workers/fixture-scheduler/resume-window-checkpoint.json' };
  f.batch = await ImageSearchBatch.open(f.options);
  const prefix = [];
  for (let tick = 0; tick < 2; tick++) { f.advance(); prefix.push(await f.batch.tick()); }
  assert.deepEqual(prefix.flatMap(result => result.actions).slice(0, 3).map(action => action.type), ['submit', 'submit', 'collect']);
  const before = new Map();
  for (const item of f.manifest.items.slice(0, 2)) {
    const job = await persistedJob(f, item);
    before.set(item.id, { id: job.id, attempts: Object.fromEntries(ENGINES.map(engine => [engine, {
      attempt_id: job.engines[engine].attempt_id, tab_id: job.engines[engine].tab_id }])) });
  }
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 4);
  await f.batch.dispose();
  const freshRunner = await f.newRunner();
  assert.notEqual(freshRunner, f.runner); assert.notEqual(freshRunner.jobs, f.runner.jobs);
  const resumed = await ImageSearchBatch.open({ ...f.options, runner: freshRunner });
  const { result } = await drain(f, resumed, 60);
  assert.equal(result.summary.counts.settled, 3); assert.equal(result.summary.first_pass_finished, 3);
  assert.equal(result.summary.source_confirmed, 0);
  assert.equal(f.calls.filter(call => call.type === 'submit').length, 6, 'reopening submits only the still-unsubmitted third fixture');
  for (const item of f.manifest.items.slice(0, 2)) {
    const job = await freshRunner.jobs.get(before.get(item.id).id);
    for (const engine of ENGINES) assert.deepEqual({ attempt_id: job.engines[engine].attempt_id, tab_id: job.engines[engine].tab_id }, before.get(item.id).attempts[engine]);
  }
  const callCount = f.calls.length;
  assert.equal((await resumed.tick()).done, true); assert.equal(f.calls.length, callCount); await resumed.dispose();
});
