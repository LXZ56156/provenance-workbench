import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ImageSearchJobs } from '../scripts/lib/image-search-jobs.mjs';

const cli = fileURLToPath(new URL('../scripts/image-jobs.mjs', import.meta.url));
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pikpak-image-jobs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const image = Buffer.from('synthetic non-person image fixture');
  await fs.writeFile(path.join(root, 'image.bin'), image);
  const meta = { path: 'image.bin', bytes: image.length, sha256: crypto.createHash('sha256').update(image).digest('hex') };
  await fs.writeFile(path.join(root, 'meta.json'), JSON.stringify(meta));
  const jobs = await new ImageSearchJobs(root).init();
  return { root, meta, jobs };
}
function command(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--root', root], { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
const credentials = job => ({ revision: job.revision, token: job.lease.token, worker: job.lease.owner });
const records = meta => ['google_lens', 'yandex'].map(engine => ({ engine, input_sha256: meta.sha256, query_ready: true, full_frame_verified: true, matches: [{ title: 'source', url: 'https://example.org/source' }], query_url: `https://example.org/${engine}` }));

test('cross-process identical creates deduplicate; claim has one winner', async t => {
  const { root, jobs } = await fixture(t);
  const created = await Promise.all(['a', 'b'].map(worker => command(root, ['create', 'meta.json', '--worker', worker, '--run', 'run-1'])));
  assert.equal(created.every(result => result.code === 0), true);
  const packets = created.map(result => JSON.parse(result.stdout));
  assert.equal(packets.filter(packet => packet.created).length, 1);
  assert.equal(packets[0].job.id, packets[1].job.id);
  assert.equal((await jobs.list()).total, 1);
  const id = packets[0].job.id;
  const claimed = await Promise.all(['a', 'b'].map(worker => command(root, ['claim', id, '--worker', worker])));
  assert.equal(claimed.filter(result => result.code === 0).length, 1);
});

test('exact SHA lookup finds a job beyond the first list page',async t=>{
  const {root,jobs}=await fixture(t);
  const created=[];
  for(let i=0;i<21;i++){
    const bytes=Buffer.from(`distinct image fixture ${i}`),file=`image-${i}.bin`;
    await fs.writeFile(path.join(root,file),bytes);
    const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
    created.push({sha256,id:(await jobs.create({path:file,sha256,bytes:bytes.length})).job.id});
  }
  const listed=await jobs.list();
  assert.equal(listed.total,21);
  assert.equal(listed.jobs.length,20);
  const omitted=created.find(item=>!listed.jobs.some(job=>job.id===item.id));
  assert.ok(omitted);
  assert.equal((await jobs.findBySha(omitted.sha256)).id,omitted.id);
  assert.equal(JSON.parse((await command(root,['find',omitted.sha256])).stdout).id,omitted.id);
  assert.equal(await jobs.findBySha('f'.repeat(64)),null);
});

test('changed file SHA rejects creation, plan and lease without mutation', async t => {
  const { root, jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  await fs.writeFile(path.join(root, 'image.bin'), 'changed');
  await assert.rejects(jobs.create(meta), /SHA256 mismatch/);
  await assert.rejects(jobs.plan(job.id), /SHA256 mismatch/);
  await assert.rejects(jobs.claim(job.id, { worker: 'a' }), /SHA256 mismatch/);
  assert.equal((await jobs.get(job.id)).revision, 0);
});

test('interrupted submission survives expired lease without reupload plan', async t => {
  const { jobs, meta } = await fixture(t);
  const { job: initial } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(initial.id, { worker: 'a' });
  const pending = await jobs.progress(initial.id, 'google_lens', { status: 'submitting', tab_id: 'tab-a', attempt_id: 'attempt-a' }, credentials(claimed));
  pending.lease.expires_at = '2000-01-01T00:00:00Z';
  await fs.writeFile(jobs.file(pending.id), JSON.stringify(pending));
  const { job: reclaimed } = await jobs.claim(pending.id, { worker: 'b' });
  const plan = await jobs.plan(pending.id);
  assert.equal(plan.engines[0].action, 'recover_existing_query');
  assert.equal(plan.engines[0].tab_id, 'tab-a');
  await assert.rejects(jobs.progress(pending.id, 'google_lens', { status: 'submitting' }, credentials(reclaimed)), /Resubmission forbidden/);
  await assert.rejects(jobs.progress(pending.id, 'google_lens', { attempt_id: null }, credentials(reclaimed)), /Attempt binding mismatch/);
});

test('only verified unselected chooser failure can requeue the same bound tab and attempt', async t => {
  const {jobs,meta}=await fixture(t);
  const {job}=await jobs.create(meta);
  const {job:claimed}=await jobs.claim(job.id,{worker:'a'});
  const pending=await jobs.progress(job.id,'yandex',{status:'submitting',tab_id:'tab-y',attempt_id:'attempt-y'},credentials(claimed));
  await jobs.release(job.id,credentials(pending));
  const {job:reclaimed}=await jobs.claim(job.id,{worker:'a'});
  const proof={tab_id:'tab-y',attempt_id:'attempt-y',prior_file_selected:false,prior_selection_performed:false,
    entry_page:true,popup_present:true,file_input_empty:true,query_image_loaded:false};
  await assert.rejects(jobs.requeueUnselected(job.id,'yandex',{...proof,file_input_empty:false},credentials(reclaimed)),/proof required/);
  await assert.rejects(jobs.requeueUnselected(job.id,'yandex',{...proof,tab_id:'other'},credentials(reclaimed)),/state mismatch/);
  const requeued=await jobs.requeueUnselected(job.id,'yandex',proof,credentials(reclaimed));
  assert.equal(requeued.engines.yandex.status,'queued');
  assert.equal(requeued.engines.yandex.tab_id,'tab-y');
  assert.equal(requeued.engines.yandex.attempt_id,'attempt-y');
  assert.equal((await jobs.plan(job.id)).engines[1].action,'submit_once');
  const again=await jobs.progress(job.id,'yandex',{status:'submitting'},credentials(requeued));
  assert.equal(again.engines.yandex.status,'submitting');
});

test('missing input is recoverable only when the original chooser was never received',async t=>{
  const {jobs,meta}=await fixture(t);const {job}=await jobs.create(meta);
  const {job:claimed}=await jobs.claim(job.id,{worker:'a'});
  const pending=await jobs.progress(job.id,'yandex',{status:'submitting',tab_id:'tab-y',attempt_id:'attempt-y'},credentials(claimed));
  await jobs.release(job.id,credentials(pending));
  const {job:reclaimed}=await jobs.claim(job.id,{worker:'a'});
  const proof={tab_id:'tab-y',attempt_id:'attempt-y',prior_file_selected:false,prior_selection_performed:false,
    entry_page:true,popup_present:true,file_input_present:false,file_input_empty:false,query_image_loaded:false};
  await assert.rejects(jobs.requeueUnselected(job.id,'yandex',proof,credentials(reclaimed)),/proof required/);
  const resumed=await jobs.requeueUnselected(job.id,'yandex',{...proof,chooser_never_received:true},credentials(reclaimed));
  assert.equal(resumed.engines.yandex.status,'queued');
});

test('results reject stale revision, wrong owner, wrong input and wrong tab', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  const pending = await jobs.progress(job.id, 'google_lens', { status: 'submitting', tab_id: 'tab-a', attempt_id: 'attempt-a' }, credentials(claimed));
  const record = { ...records(meta)[0], tab_id: 'tab-a', attempt_id: 'attempt-a' };
  await assert.rejects(jobs.commitResults(job.id, [record], credentials(claimed)), /Revision conflict/);
  await assert.rejects(jobs.commitResults(job.id, [record], { ...credentials(pending), worker: 'b' }), /owner\/token/);
  await assert.rejects(jobs.commitResults(job.id, [{ ...record, input_sha256: 'f'.repeat(64) }], credentials(pending)), /input SHA256 mismatch/);
  await assert.rejects(jobs.commitResults(job.id, [{ ...record, tab_id: 'other-tab' }], credentials(pending)), /binding mismatch/);
  const ready = await jobs.commitResults(job.id, [record], credentials(pending));
  assert.equal(ready.engines.google_lens.status, 'ready');
  assert.equal((await jobs.plan(job.id)).engines[0].action, 'reuse_results');
  const eventNames = await fs.readdir(jobs.events);
  assert.equal(eventNames.length, 1); // no click/lease/progress event accumulation
});

test('positive whole-image cache reuses imported records; negative import rejects', async t => {
  const { jobs, meta } = await fixture(t);
  const imported = await jobs.importReady(meta, records(meta));
  assert.equal(imported.cached, true);
  const reused = await jobs.create(meta, { worker: 'b' });
  assert.equal(reused.created, false); assert.equal(reused.cached, true);
  assert.equal((await jobs.plan(imported.job.id)).engines.every(engine => engine.action === 'reuse_results'), true);
  const cachedClaim = await jobs.claim(imported.job.id, { worker: 'b' });
  assert.equal(cachedClaim.cached, true);
  assert.equal(cachedClaim.job.revision, imported.job.revision);
  assert.equal(cachedClaim.job.lease, undefined);
  await assert.rejects(jobs.importReady(meta, records(meta).map(record => ({ ...record, matches: [] }))), /positive ready/);
  assert.equal((await jobs.get(imported.job.id)).negative_query_cached, false);
});

test('pending query URL can change after crop, sites or exact tab navigation', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  let staged = await jobs.progress(job.id, 'google_lens', { status: 'submitting', tab_id: 'tab-a', attempt_id: 'attempt-a' }, credentials(claimed));
  staged = await jobs.progress(job.id, 'google_lens', { status: 'needs_scope_verification', query_url: 'https://example.org/initial-query' }, credentials(staged));
  staged = await jobs.progress(job.id, 'google_lens', { status: 'collecting', query_url: 'https://example.org/full-frame-exact' }, credentials(staged));
  const record = { ...records(meta)[0], tab_id: 'tab-a', attempt_id: 'attempt-a', query_url: 'https://example.org/final-exact' };
  const ready = await jobs.commitResults(job.id, [record], credentials(staged));
  assert.equal(ready.engines.google_lens.query_url, 'https://example.org/final-exact');
  await assert.rejects(jobs.progress(job.id, 'google_lens', { query_url: 'https://example.org/other' }, credentials(ready)), /immutable/);
});

test('already ready engine cannot be downgraded; exact repeated result is idempotent', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  const staged = await jobs.progress(job.id, 'google_lens', { status: 'submitting', tab_id: 'tab-a', attempt_id: 'attempt-a' }, credentials(claimed));
  const record = { ...records(meta)[0], tab_id: 'tab-a', attempt_id: 'attempt-a' };
  const ready = await jobs.commitResults(job.id, [record], credentials(staged));
  assert.equal((await jobs.plan(job.id)).cached, false); // Yandex is still pending
  await assert.rejects(jobs.commitResults(job.id, [{ ...record, query_ready: false, matches: [] }], credentials(ready)), /cannot be changed or downgraded/);
  await assert.rejects(jobs.commitResults(job.id, [{ ...record, query_url: 'https://example.org/new-ready-query' }], credentials(ready)), /cannot be changed or downgraded/);
  const eventsBefore = await fs.readdir(jobs.events);
  const duplicate = await jobs.commitResults(job.id, [record], credentials(ready));
  assert.equal(duplicate.revision, ready.revision);
  assert.deepEqual(await fs.readdir(jobs.events), eventsBefore);
});

test('verified completed query with no links waits for new evidence and never resubmits', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  const staged = await jobs.progress(job.id, 'yandex', { status: 'submitting', tab_id: 'tab-y', attempt_id: 'attempt-y' }, credentials(claimed));
  const empty = { ...records(meta)[1], tab_id: 'tab-y', attempt_id: 'attempt-y', matches: [] };
  const complete = await jobs.commitResults(job.id, [empty], credentials(staged));
  assert.equal(complete.engines.yandex.status, 'query_complete_no_links');
  const plan = await jobs.plan(job.id);
  assert.equal(plan.engines.find(engine => engine.engine === 'yandex').action, 'await_new_evidence');
  assert.equal(plan.negative_query_cached, false);
  assert.equal(plan.cached, false);
  await assert.rejects(jobs.progress(job.id, 'yandex', { status: 'queued' }, credentials(complete)), /Resubmission forbidden/);
});

test('expired queries and unavailable tabs require manual recovery without invalidating ready cache', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  let staged = await jobs.progress(job.id, 'google_lens', { status: 'submitting', tab_id: 'tab-a', attempt_id: 'attempt-a' }, credentials(claimed));
  staged = await jobs.progress(job.id, 'google_lens', { status: 'query_expired' }, credentials(staged));
  assert.equal((await jobs.plan(job.id)).engines[0].action, 'needs_manual_recovery');
  staged = await jobs.progress(job.id, 'google_lens', { status: 'tab_unavailable' }, credentials(staged));
  assert.equal((await jobs.plan(job.id)).engines[0].action, 'needs_manual_recovery');
  await assert.rejects(jobs.progress(job.id, 'google_lens', { status: 'queued' }, credentials(staged)), /Resubmission forbidden/);
  const record = { ...records(meta)[0], tab_id: 'tab-a', attempt_id: 'attempt-a' };
  const ready = await jobs.commitResults(job.id, [record], credentials(staged));
  await assert.rejects(jobs.progress(job.id, 'google_lens', { status: 'query_expired' }, credentials(ready)), /immutable/);
  await assert.rejects(jobs.progress(job.id, 'google_lens', { status: 'tab_unavailable' }, credentials(ready)), /immutable/);
  assert.equal((await jobs.plan(job.id)).engines[0].action, 'reuse_results');
});

test('metadata image dimensions accept null or positive integers only', async t => {
  const { jobs, meta } = await fixture(t);
  await jobs.create({ ...meta, width: null, height: 23 });
  for (const dimensions of [{ width: 0 }, { height: -1 }, { width: 2.5 }, { height: '23' }]) {
    await assert.rejects(jobs.create({ ...meta, ...dimensions }), /Invalid input (width|height)/);
  }
});

test('small adapter cursor survives pending result commits and remains immutable when ready', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  let staged = await jobs.progress(job.id, 'yandex', { status: 'submitting', tab_id: 'tab-y', attempt_id: 'attempt-y' }, credentials(claimed));
  const cursor = { resume: 'collecting', normalization: { drags: [{ corner: 'top_left' }] }, normalization_all: true, historical_all_scope: true };
  staged = await jobs.progress(job.id, 'yandex', { status: 'collecting', cursor }, credentials(staged));
  const record = { ...records(meta)[1], tab_id: 'tab-y', attempt_id: 'attempt-y', query_ready: false, full_frame_verified: false, matches: [] };
  const pending = await jobs.commitResults(job.id, [record], credentials(staged));
  assert.deepEqual(pending.engines.yandex.cursor, cursor);
  const next = await jobs.progress(job.id, 'yandex', { status: 'collecting' }, credentials(pending));
  assert.deepEqual((await jobs.get(job.id)).engines.yandex.cursor, cursor);
  await assert.rejects(jobs.progress(job.id, 'yandex', { cursor: { resume: 'x'.repeat(8193) } }, credentials(next)), /8KB/);
  await assert.rejects(jobs.progress(job.id, 'yandex', { cursor: { normalization: { drags: [{ corner: 'top_left', before: '<html>' }] } } }, credentials(next)), /drag corners/);
  await assert.rejects(jobs.progress(job.id, 'yandex', { cursor: { unsupported: true } }, credentials(next)), /Unsupported cursor/);
  const ready = await jobs.commitResults(job.id, [{ ...records(meta)[1], tab_id: 'tab-y', attempt_id: 'attempt-y' }], credentials(next));
  assert.deepEqual(ready.engines.yandex.cursor, cursor);
  await assert.rejects(jobs.progress(job.id, 'yandex', { cursor: { resume: 'other' } }, credentials(ready)), /immutable/);
});

test('result and compact resume cursor commit atomically in one job revision', async t => {
  const {jobs,meta}=await fixture(t);
  const {job}=await jobs.create(meta);
  const {job:claimed}=await jobs.claim(job.id,{worker:'a'});
  const staged=await jobs.progress(job.id,'yandex',{status:'submitting',tab_id:'tab-y',attempt_id:'attempt-y'},credentials(claimed));
  const cursor={resume:{sites_clicked:true},normalization:{drags:[{corner:'right-bottom'}]}};
  const committed=await jobs.commitResults(job.id,[{...records(meta)[1],tab_id:'tab-y',attempt_id:'attempt-y',cursor}],credentials(staged));
  assert.equal(committed.revision,staged.revision+1);
  assert.deepEqual(committed.engines.yandex.cursor,cursor);
  assert.equal(committed.engines.yandex.status,'ready');
});

test('preexisting tab query cannot auto-recover or commit results before input verification', async t => {
  const { jobs, meta } = await fixture(t);
  const { job } = await jobs.create(meta);
  const { job: claimed } = await jobs.claim(job.id, { worker: 'a' });
  const uncertain = await jobs.progress(job.id, 'yandex', { status: 'needs_input_verification', tab_id: 'tab-y', attempt_id: 'attempt-y', query_url: 'https://example.org/existing-query' }, credentials(claimed));
  const plan = await jobs.plan(job.id);
  assert.equal(plan.engines[1].action, 'verify_existing_query_identity');
  assert.equal(plan.engines[1].status, 'needs_input_verification');
  assert.notEqual(plan.engines[1].action, 'recover_existing_query');
  assert.notEqual(plan.engines[1].action, 'collect_existing_query');
  const record = { ...records(meta)[1], tab_id: 'tab-y', attempt_id: 'attempt-y' };
  await assert.rejects(jobs.commitResults(job.id, [record], credentials(uncertain)), /input identity must be verified/);
  await assert.rejects(jobs.progress(job.id, 'yandex', { status: 'queued' }, credentials(uncertain)), /Resubmission forbidden/);
  assert.equal((await jobs.get(job.id)).revision, uncertain.revision);
});
