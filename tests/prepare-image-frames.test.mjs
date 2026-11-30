import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { prepareImageFrames, sampleTimes, validateLiveIdentity, evidenceSupportsFrame } from '../scripts/prepare-image-frames.mjs';

test('three-frame parallelism shares a batch-wide cap instead of multiplying source workers', async t => {
  for (const frame_concurrency of [1, 2, 3]) {
    const f = await fixture(t, 3), helper = stubHelper();
    for (const item of f.manifest.items) item.timestamps_seconds = [3, 10, 17];
    f.manifest.concurrency = 3; f.manifest.frame_concurrency = frame_concurrency;
    let activeProcesses = 0, peak = 0;
    const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false,
      cliRead: cliReader(f, [f.raw('file1'), f.raw('file2'), f.raw('file3')]), helper: async config => {
        assert.equal(config.frame_concurrency, frame_concurrency);
        activeProcesses += config.frame_concurrency; peak = Math.max(peak, activeProcesses);
        await new Promise(resolve => setTimeout(resolve, 20));
        const value = await helper.run(config); activeProcesses -= config.frame_concurrency;
        value.timings_ms = { neutral_https: 1, range_preflight: 2, frame_extraction: 3, total: 6, url: 'VERY_SECRET' };
        return value;
      } });
    assert.ok(peak <= 3);
    assert.equal(result.items.filter(item => item.status === 'prepared').length, 3);
    assert.equal(result.execution_plan.source_workers, Math.floor(3 / frame_concurrency));
    assert.deepEqual(result.items[0].helper_timings_ms, { neutral_https: 1, range_preflight: 2, frame_extraction: 3, total: 6 });
    assert.ok(result.items[0].timings_ms.helper >= 0);
    assert.ok(!JSON.stringify(result).includes('VERY_SECRET'));
  }
});

test('changing frame concurrency reuses identical source/timestamp evidence without backend or decoder calls', async t => {
  const f = await fixture(t), helper = stubHelper();
  f.manifest.frame_concurrency = 1;
  f.manifest.items[0].timestamps_seconds = [3, 10, 17];
  const first = await prepareImageFrames(f.manifest, {root:f.root,dryRun:false,cliRead:cliReader(f),helper:helper.run});
  f.manifest.frame_concurrency = 3;
  const second = await prepareImageFrames(f.manifest, {root:f.root,dryRun:false,
    cliRead:()=>assert.fail('scheduling changed cache identity'),helper:()=>assert.fail('scheduling re-extracted media')});
  assert.equal(second.items[0].status, 'reused');
  assert.deepEqual(second.items[0].frames.map(frame=>frame.sha256), first.items[0].frames.map(frame=>frame.sha256));
});

const sha1 = 'A'.repeat(40);
const run = 'test-run';
const worker = 'frames';
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const value of buffer) { crc ^= value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function png() {
  const chunk = (kind, body) => {
    const type = Buffer.from(kind), size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(body.length); crc.writeUInt32BE(crc32(Buffer.concat([type, body])));
    return Buffer.concat([size, type, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(3, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(21))), chunk('IEND', Buffer.alloc(0))]);
}
async function fixture(t, count = 1) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prepare-frames-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/tasks'), { recursive: true });
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'twitter', twitter_paused: false }));
  const items = [];
  const tasks = [];
  for (let i = 1; i <= count; i++) {
    const task_id = `TW-${String(i).padStart(4, '0')}`;
    const task = { task_id, revision: 1, status: 'researching', next_action: 'extract_full_frames', blocker: null,
      source_group: 'TW', sha1: i === 1 ? sha1 : String(i).repeat(40), members: [{ file_id: `file${i}` }],
      metadata: { size_bytes: '98765', duration_seconds: '20', width: '2', height: '3' },
      claim: { worker_id: worker, run_id: run, token: `claim-${i}`, expires_at: new Date(Date.now() + 600000).toISOString() } };
    await fs.writeFile(path.join(root, `state/tasks/${task_id}.json`), JSON.stringify(task));
    tasks.push(task);
    items.push({ task_id, expected_revision: 1, file_id: `file${i}`, expected_parent_id: 'parent', claim_token: `claim-${i}`, timestamps_seconds: [3] });
  }
  const manifest = { schema_version: 1, run_id: run, worker_id: worker, items };
  const raw = (file = 'file1') => ({ id: file, parent_id: 'parent', name: 'source.mp4', sha1: tasks[Number(file.slice(4)) - 1].sha1, size: '98765',
    params: { duration: '20', width: '2', height: '3' }, web_content_link: 'https://dl-fixture.mypikpak.com/source?token=VERY_SECRET' });
  return { root, manifest, tasks, raw, writeTask: async (task = tasks[0]) => fs.writeFile(path.join(root, `state/tasks/${task.task_id}.json`), JSON.stringify(task)) };
}
function cliReader(f, files = null) {
  return async args => {
    if (args[0] === 'ls') return { files: files ?? [f.raw()], next_page_token: '' };
    if (args[0] === 'get') return f.raw(args[1] ?? 'file1');
    throw new Error('unexpected CLI args: ' + args.join(' '));
  };
}

function stubHelper() {
  let calls = 0;
  return { get calls() { return calls; }, async run(config) {
    calls++;
    assert.equal(config.url.includes('VERY_SECRET'), true);
    const records = [];
    for (const seconds of config.timestamps_seconds) {
      const relative = `runs/${config.run_id}/workers/${config.worker_id}/frames/${config.task_id}/${seconds}s.png`;
      const file = path.join(config.root, relative), data = png();
      await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data);
      records.push({ path: relative, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length, width: 2, height: 3, seconds });
    }
    return { status: 'prepared', frames: records, neutral_https: { passed: true, status: 200, secret: 'VERY_SECRET' },
      range_preflight: { passed: true, status: 206, bytes_received: 1, content_range: 'bytes 0-0/98765', secret: 'VERY_SECRET' },
      unsafe_debug: config.url };
  } };
}

test('plan is local read only and produces required review work without calling backend/helper', async t => {
  const f = await fixture(t);
  const result = await prepareImageFrames(f.manifest, { root: f.root,
    cliRead: () => assert.fail('plan called CLI'), helper: () => assert.fail('plan called extraction') });
  assert.equal(result.items[0].status, 'planned');
  assert.deepEqual(result.items[0].timestamps_seconds, [3]);
  await assert.rejects(fs.access(path.join(f.root, 'runs')));
});

test('fresh CLI identity fields must all match before helper receives any signed endpoint', async t => {
  for (const field of ['id', 'parent_id', 'sha1', 'size', 'duration', 'width', 'height']) {
    const f = await fixture(t); const helper = stubHelper();
    const raw = f.raw();
    if (['duration', 'width', 'height'].includes(field)) raw.params[field] = '999';
    else raw[field] = field === 'sha1' ? 'B'.repeat(40) : field === 'size' ? '999' : 'other';
    const listed = f.raw();
    if (field === 'id') listed.id = 'file1';
    const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false,
      cliRead: async args => args[0] === 'ls' ? { files: [listed], next_page_token: '' } : raw, helper: helper.run });
    assert.equal(result.items[0].error_code, 'LIVE_METADATA_CONFLICT', field);
    assert.equal(helper.calls, 0);
  }
});

test('phase, hold, blocker, revision and claim guards cannot wake or claim a task', async t => {
  const scenarios = [
    [task => { task.status = 'hold'; }, 'TASK_NOT_ACTIONABLE'],
    [task => { task.status = 'blocked'; }, 'TASK_NOT_ACTIONABLE'],
    [task => { task.status = 'complete'; }, 'TASK_TERMINAL'],
    [task => { task.next_action = 'await_new_source_key'; }, 'TASK_NOT_ACTIONABLE'],
    [task => { task.blocker = 'existing blocker'; }, 'TASK_NOT_ACTIONABLE'],
    [task => { task.revision = 2; }, 'TASK_REVISION_CONFLICT'],
    [task => { task.members[0].file_id = 'other'; }, 'TASK_MEMBER_MISMATCH'],
    [task => { delete task.claim; }, 'TASK_CLAIM_MISMATCH'],
    [task => { task.claim.token = 'other'; }, 'TASK_CLAIM_MISMATCH'],
    [task => { task.claim.worker_id = 'other'; }, 'TASK_CLAIM_MISMATCH'],
    [task => { task.claim.run_id = 'other'; }, 'TASK_CLAIM_MISMATCH'],
    [task => { task.claim.expires_at = '2000-01-01T00:00:00Z'; }, 'TASK_CLAIM_EXPIRED'],
  ];
  for (const [change, expected] of scenarios) {
    const f = await fixture(t); change(f.tasks[0]); await f.writeTask();
    const before = await fs.readFile(path.join(f.root, 'state/tasks/TW-0001.json'), 'utf8');
    const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: () => assert.fail('guard called CLI') });
    assert.equal(result.items[0].error_code, expected);
    assert.equal(await fs.readFile(path.join(f.root, 'state/tasks/TW-0001.json'), 'utf8'), before);
  }
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'state/project.json'), JSON.stringify({ phase: 'twitter', twitter_paused: true }));
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: () => assert.fail('paused called CLI') });
  assert.equal(result.items[0].error_code, 'PROJECT_PHASE_BLOCKED');
});

test('prepared manifest is source-bound, pending actual view_image, worker-only and secret-free', async t => {
  const f = await fixture(t), helper = stubHelper();
  const before = await fs.readFile(path.join(f.root, 'state/tasks/TW-0001.json'), 'utf8');
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false,
    cliRead: async args => { if (args[0] === 'ls') return { files: [f.raw()], next_page_token: '' }; assert.deepEqual(args, ['get', 'file1', '--raw', '-F', 'json']); return f.raw(); }, helper: helper.run });
  assert.equal(result.items[0].status, 'prepared');
  const frame = result.items[0].pending_view_image[0];
  assert.equal(frame.source_sha1, sha1); assert.equal(frame.file_id, 'file1'); assert.equal(frame.time_seconds, 3);
  assert.equal(frame.visual_review_status, 'pending_view_image'); assert.equal(result.visual_review_performed, false);
  assert.equal(await fs.readFile(path.join(f.root, 'state/tasks/TW-0001.json'), 'utf8'), before);
  assert.equal(JSON.stringify(result).includes('VERY_SECRET'), false);
  for (const file of await fs.readdir(path.join(f.root, `runs/${run}/workers/${worker}`))) {
    if (file.endsWith('.json')) assert.equal((await fs.readFile(path.join(f.root, `runs/${run}/workers/${worker}/${file}`), 'utf8')).includes('VERY_SECRET'), false);
  }
  assert.deepEqual(await fs.readdir(path.join(f.root, `runs/${run}/workers`)), [worker]);
  await assert.rejects(fs.access(path.join(f.root, `runs/${run}/workers/${worker}/.prepare-frames.lock`)));
});

test('a recorded valid still is reused without CLI/network even when research waits', async t => {
  const f = await fixture(t), helper = stubHelper();
  await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: cliReader(f), helper: helper.run });
  f.tasks[0].status = 'hold'; f.tasks[0].next_action = 'await_new_source_key'; delete f.tasks[0].claim; await f.writeTask();
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false,
    cliRead: () => assert.fail('reuse called CLI'), helper: () => assert.fail('reuse extracted') });
  assert.equal(result.items[0].status, 'reused');
  assert.equal(result.items[0].frames[0].reused, true);
  assert.equal(result.items[0].fresh_cloud_identity_verified, false);
  assert.equal(result.items[0].pending_view_image[0].visual_review_status, 'pending_view_image');
});

test('reuse requires existing provenance binding file source, frame SHA, path and time', async t => {
  const f = await fixture(t), helper = stubHelper();
  const prepared = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: cliReader(f), helper: helper.run });
  const frame = prepared.items[0].frames[0];
  for (const mutation of [record => { record.source_sha1 = 'B'.repeat(40); }, record => { record.seconds = 4; record.time_seconds = 4; },
    record => { record.evidence_ref = 'missing.json'; }, record => { record.sha256 = '0'.repeat(64); }]) {
    const invalid = structuredClone(frame); mutation(invalid);
    f.manifest.items[0].reuse_frames = [invalid];
    const result = await prepareImageFrames(f.manifest, { root: f.root, cliRead: () => assert.fail('invalid reuse called CLI') });
    assert.equal(result.items[0].status, 'blocked');
    assert.deepEqual(result.items[0].frames, []);
  }
  assert.equal(evidenceSupportsFrame({ source: { file_id: 'other', sha1 }, frames: [frame] }, frame, { file_id: 'file1', sha1 }), true,
    'explicit per-frame source binds identity itself');
  const { file_id, source_sha1, ...withoutOwnSource } = frame;
  assert.equal(evidenceSupportsFrame({ source: { file_id: 'other', sha1 }, frames: [withoutOwnSource] }, frame, { file_id: 'file1', sha1 }), false);
});

test('mid-flight revision change quarantines output instead of admitting it to review', async t => {
  const f = await fixture(t), helper = stubHelper();
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: cliReader(f), helper: async config => {
    const value = await helper.run(config); f.tasks[0].revision++; await f.writeTask(); return value;
  } });
  assert.equal(result.items[0].error_code, 'TASK_REVISION_CONFLICT');
  assert.deepEqual(result.items[0].pending_view_image, []);
});

test('CLI errors and helper failures never persist raw secret-bearing exception strings', async t => {
  for (const mode of ['cli', 'helper']) {
    const f = await fixture(t);
    const failure = () => { throw new Error('https://dl-fixture.mypikpak.com/f?token=VERY_SECRET'); };
    const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false,
      cliRead: mode === 'cli' ? failure : cliReader(f), helper: failure });
    assert.equal(result.items[0].status, 'blocked');
    assert.equal(JSON.stringify(result).includes('VERY_SECRET'), false);
    const persisted = await fs.readFile(path.join(f.root, result.manifest_ref), 'utf8');
    assert.equal(persisted.includes('VERY_SECRET'), false);
  }
});

test('path escape, foreign-worker helper output and duplicated SHA cannot cause extra extraction', async t => {
  const f = await fixture(t, 2);
  await assert.rejects(prepareImageFrames({ ...f.manifest, worker_id: '../escape' }, { root: f.root }), /INVALID_IDENTIFIER/);
  const first = f.tasks[0], second = f.tasks[1]; second.sha1 = first.sha1; await f.writeTask(second);
  const helper = stubHelper();
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: cliReader(f, [f.raw('file1'), f.raw('file2')]), helper: helper.run });
  assert.equal(helper.calls, 1); assert.equal(result.items[1].status, 'duplicate_source');
  const f2 = await fixture(t);
  const foreign = await prepareImageFrames(f2.manifest, { root: f2.root, dryRun: false, cliRead: cliReader(f2), helper: async () => ({
    status: 'prepared', neutral_https: { passed: true }, range_preflight: { passed: true, status: 206, bytes_received: 1, content_range: 'bytes 0-0/98765' },
    frames: [{ path: 'state/stolen.png', seconds: 3 }]
  }) });
  assert.equal(foreign.items[0].error_code, 'FRAME_HELPER_PATH_OR_TIME_MISMATCH');
});

test('batch preparation overlaps independent tasks within configured concurrency', async t => {
  const f = await fixture(t, 3), helper = stubHelper();
  let active = 0, maximum = 0;
  const result = await prepareImageFrames(f.manifest, { root: f.root, dryRun: false, cliRead: cliReader(f, [f.raw('file1'), f.raw('file2'), f.raw('file3')]), helper: async config => {
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 15));
    const value = await helper.run(config); active--; return value;
  } });
  assert.equal(maximum, 2); assert.equal(result.items.every(item => item.status === 'prepared'), true);
});

test('sampling defaults are sparse and configurable with an exact three-point limit', () => {
  assert.deepEqual(sampleTimes(20), [3, 10, 17]);
  assert.deepEqual(sampleTimes(20, [0, 19]), [0, 19]);
  for (const values of [[], [1, 2, 3, 4], [1, 1], [-1], [20], [true]]) assert.throws(() => sampleTimes(20, values), /INVALID_TIMESTAMPS/);
  const raw = { id: 'x', parent_id: '', name: 'source.mp4', sha1, size: '1', params: { duration: '1', width: '2', height: '3' } };
  assert.equal(validateLiveIdentity(raw, { file_id: 'x', parent_id: '', sha1, size_bytes: 1, duration_seconds: 1, width: 2, height: 3 }).parent_id, true);
});


test('a different requested time never reuses the earlier frame or overwrites its evidence',async t=>{
 const f=await fixture(t),helper=stubHelper();const first=await prepareImageFrames(f.manifest,{root:f.root,dryRun:false,cliRead:cliReader(f),helper:helper.run});const old=first.items[0].frames[0],evidence=await fs.readFile(path.join(f.root,old.evidence_ref),'utf8');
 f.manifest.items[0].timestamps_seconds=[4];const second=await prepareImageFrames(f.manifest,{root:f.root,dryRun:false,cliRead:cliReader(f),helper:helper.run});assert.equal(second.items[0].status,'prepared');assert.equal(second.items[0].frames[0].seconds,4);assert.equal(helper.calls,2);assert.notEqual(second.items[0].frames[0].evidence_ref,old.evidence_ref);assert.equal(await fs.readFile(path.join(f.root,old.evidence_ref),'utf8'),evidence);
 const third=await prepareImageFrames(f.manifest,{root:f.root,dryRun:false,cliRead:()=>assert.fail('same timestamp re-read cloud'),helper:()=>assert.fail('same timestamp extracted')});assert.equal(third.items[0].status,'reused');assert.equal(third.items[0].frames[0].seconds,4);
});
