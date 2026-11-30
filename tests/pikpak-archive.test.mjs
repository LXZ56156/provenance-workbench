import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkflowStore } from '../scripts/lib/workflow-store.mjs';
import { executeArchive, createArchiveBackend, normalizeArchiveManifest, writeArchiveCli } from '../scripts/lib/pikpak-archive.mjs';

const sha = 'A'.repeat(40);
const metadata = (id = 'FileA', parent_id = 'Source', name = 'old.mp4') => ({ id, parent_id, name, hash: sha, size: '123', kind: 'drive#file', params: { duration: '10', width: '1920', height: '1080', url: 'https://secret/?signature=NEVER_SAVE' }, thumbnail_link: 'https://secret/?token=NEVER_SAVE' });
const read = file => fs.readFile(file, 'utf8').then(JSON.parse);
async function fixture(t, patch = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pikpak-archive-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/tasks'), { recursive: true });
  const projectFile = path.join(root, 'state/project.json'), taskFile = path.join(root, 'state/tasks/PACK-1.json');
  await fs.writeFile(projectFile, JSON.stringify({ phase: 'organization', twitter_paused: true }));
  await fs.writeFile(taskFile, JSON.stringify({ task_id: 'PACK-1', source_group: 'PACK', sha1: sha, revision: 2, status: 'ready', members:[{file_id:'FileA'}], ...patch }));
  const store = await new WorkflowStore(root).init();
  const files = new Map([['Source', { id: 'Source', kind: 'drive#folder' }], ['Target', { id: 'Target', kind: 'drive#folder' }], ['FileA', metadata()]]);
  const writes = [], reads = [], pageSize = 1;
  const backend = {
    async get(id) { reads.push(['get', id]); if (!files.has(id)) throw Object.assign(Error('secret'), { code: 'FILE_NOT_FOUND' }); return structuredClone(files.get(id)); },
    async list(parent, token = '') {
      reads.push(['list', parent, token]);
      const children = [...files.values()].filter(f => f.parent_id === parent), offset = Number(token || 0);
      return { files: structuredClone(children.slice(offset, offset + pageSize)), next_page_token: children.length > offset + pageSize ? String(offset + pageSize) : '', secret: 'NEVER_SAVE' };
    },
    async rename(id, name) { writes.push(['rename', id, name]); files.get(id).name = name; },
    async move(id, parent) { writes.push(['move', id, parent]); files.get(id).parent_id = parent; }
  };
  const manifest = { version: 1, task_id: 'PACK-1', expected_revision: 2, run_id: 'test-run', idempotency_key: 'archive-key', lease: { mode: 'unclaimed', reason: 'archive_finalization' }, files: [{ original: metadata(), target: { parent_id: 'Target', name: 'new.mp4' } }], credentials: 'NEVER_SAVE' };
  const journal = path.join(root, 'runs/test-run/cloud-archive/archive-key.json');
  const options = { backend, coordinator: true };
  return { root, store, files, writes, reads, backend, manifest, journal, options, projectFile, taskFile };
}

test('rename/move persists intents under shared lock; metadata/inverses only; central state unchanged', async t => {
  const f = await fixture(t), taskBefore = await fs.readFile(f.taskFile, 'utf8');
  for (const command of ['rename', 'move']) {
    const original = f.backend[command];
    f.backend[command] = async (...args) => {
      assert.ok(await fs.stat(f.store.lockPath));
      assert.equal((await read(f.journal)).actions.find(a => a.kind === command).state, 'intent');
      return original(...args);
    };
  }
  const result = await executeArchive(f.store, f.manifest, f.options);
  assert.equal(result.state, 'cloud_changed_ledger_pending');
  assert.deepEqual(f.writes, [['rename', 'FileA', 'new.mp4'], ['move', 'FileA', 'Target']]);
  const txn = await read(f.journal);
  assert.deepEqual(txn.actions.map(a => a.inverse), [{ kind: 'rename', id: 'FileA', name: 'old.mp4' }, { kind: 'move', id: 'FileA', parent_id: 'Source' }]);
  assert.equal(txn.manifest.files[0].original.size, '123');
  assert.equal(txn.manifest.files[0].original.duration, '10');
  assert.doesNotMatch(await fs.readFile(f.journal, 'utf8'), /NEVER_SAVE|thumbnail|credentials|https:/);
  assert.equal(await fs.readFile(f.taskFile, 'utf8'), taskBefore);
  await assert.rejects(fs.stat(f.store.paths.transactions), { code: 'ENOENT' });
});

test('same idempotency key recovers journals but never replays successful actions', async t => {
  const f = await fixture(t);
  await executeArchive(f.store, f.manifest, f.options);
  await fs.writeFile(f.projectFile, JSON.stringify({ phase: 'twitter', twitter_paused: true }));
  const result = await executeArchive(f.store, f.manifest, f.options);
  assert.equal(result.state, 'cloud_changed_ledger_pending');
  assert.equal(f.writes.length, 2);
});

test('same key with changed manifest rejected before cloud reads', async t => {
  const f = await fixture(t);
  await executeArchive(f.store, f.manifest, f.options);
  const before = f.reads.length;
  f.manifest.files[0].target.name = 'different.mp4';
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_IDEMPOTENCY_CONFLICT/);
  assert.equal(f.reads.length, before);
});

test('Twitter pause, revision, task SHA, missing coordinator and implicit lease mode are guarded', async t => {
  const f = await fixture(t);
  await assert.rejects(executeArchive(f.store, f.manifest, { backend: f.backend }), /COORDINATOR_REQUIRED/);
  await assert.rejects(executeArchive(f.store, { ...f.manifest, lease: undefined }, f.options), /EXPLICIT_LEASE_MODE_REQUIRED/);
  await fs.writeFile(f.projectFile, JSON.stringify({ phase: 'twitter', twitter_paused: true }));
  await fs.writeFile(f.taskFile, JSON.stringify({ task_id: 'PACK-1', source_group: 'TW', sha1: sha, revision: 2, status: 'ready' }));
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_PHASE_BLOCKED/);
  await fs.writeFile(f.projectFile, JSON.stringify({ phase: 'organization' }));
  await fs.writeFile(f.taskFile, JSON.stringify({ task_id: 'PACK-1', source_group: 'PACK', sha1: sha, revision: 3, status: 'ready' }));
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_REVISION_CONFLICT/);
  await fs.writeFile(f.taskFile, JSON.stringify({ task_id: 'PACK-1', source_group: 'PACK', sha1: 'B'.repeat(40), revision: 2, status: 'ready' }));
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /TASK_SHA_MISMATCH/);
  assert.equal(f.reads.length, 0); assert.equal(f.writes.length, 0);
});

test('unclaimed mode never silently consumes active or expired research lease', async t => {
  const f = await fixture(t, { claim: { worker_id: 'w', run_id: 'test-run', token: 'tok', expires_at: new Date(Date.now() + 100000).toISOString() } });
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /UNCLAIMED_MODE_HAS_LEASE/);
  const task = await read(f.taskFile); task.claim.expires_at = '2000-01-01T00:00:00Z'; await fs.writeFile(f.taskFile, JSON.stringify(task));
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /UNCLAIMED_MODE_HAS_LEASE/);
  f.manifest.lease = { mode: 'claim', worker_id: 'w', claim_token: 'tok' };
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_LEASE_EXPIRED/);
  task.claim.expires_at = new Date(Date.now() + 100000).toISOString(); await fs.writeFile(f.taskFile, JSON.stringify(task));
  f.manifest.lease.claim_token = 'wrong';
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_LEASE_MISMATCH/);
  f.manifest.lease.claim_token = 'tok';
  assert.equal((await executeArchive(f.store, f.manifest, f.options)).state, 'cloud_changed_ledger_pending');
});

test('all target pages are inspected before mutation, including later-page conflicts', async t => {
  const f = await fixture(t);
  f.files.set('OtherA', metadata('OtherA', 'Target', 'unrelated.mp4'));
  f.files.set('OtherB', metadata('OtherB', 'Target', 'new.mp4'));
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /TARGET_NAME_CONFLICT/);
  assert.ok(f.reads.some(x => x[0] === 'list' && x[1] === 'Target' && x[2] === '1'));
  assert.equal(f.writes.length, 0);
});

test('source ID casing, byte size and SHA are exact preconditions', async t => {
  const f = await fixture(t);
  f.files.get('FileA').size = '124';
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /FILE_CONTENT_CONFLICT/);
  f.files.get('FileA').size = '123'; f.files.get('FileA').hash = 'B'.repeat(40);
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /FILE_CONTENT_CONFLICT/);
  f.files.get('FileA').hash = sha; f.files.get('FileA').id = 'filea';
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /FILE_CONTENT_CONFLICT/);
  assert.equal(f.writes.length, 0);
});

test('server succeeds then times out: get/list confirm success without replay', async t => {
  const f = await fixture(t), rename = f.backend.rename;
  f.backend.rename = async (...args) => { await rename(...args); throw Object.assign(Error('signed url secret'), { code: 'TIMEOUT' }); };
  const result = await executeArchive(f.store, f.manifest, f.options);
  assert.equal(result.state, 'cloud_changed_ledger_pending');
  assert.equal(f.writes.length, 2);
  assert.equal((await read(f.journal)).actions[0].error_code, 'TIMEOUT');
});

test('uncertain write unchanged: recovery reads current ID and never retries blindly', async t => {
  const f = await fixture(t);
  f.backend.rename = async (...args) => { f.writes.push(['attempt', ...args]); throw Object.assign(Error('Bearer SECRET https://signature'), { code: 'TIMEOUT' }); };
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /UNCERTAIN_WRITE_PENDING/);
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /UNCERTAIN_WRITE_PENDING/);
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(await fs.readFile(f.journal, 'utf8'), /Bearer|SECRET|https:/);
  // If the asynchronous cloud write subsequently settles, recovery skips it.
  f.files.get('FileA').name = 'new.mp4';
  await executeArchive(f.store, f.manifest, f.options);
  assert.equal(f.writes.length, 2); assert.equal(f.writes[1][0], 'move');
});

test('interruption after verified rename resumes only untouched move', async t => {
  const f = await fixture(t);
  await assert.rejects(executeArchive(f.store, f.manifest, { ...f.options, afterVerified: async a => { if (a.kind === 'rename') throw Error('crash sensitive'); } }), /BACKEND_FAILED/);
  assert.equal((await read(f.journal)).actions[0].state, 'verified');
  await executeArchive(f.store, f.manifest, f.options);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.writes.map(x => x[0]), ['rename', 'move']);
});

test('interruption after durable intent cannot invent evidence of non-submission', async t => {
  const f = await fixture(t);
  await assert.rejects(executeArchive(f.store, f.manifest, { ...f.options, afterIntent: async () => { throw Error('crash'); } }), /BACKEND_FAILED/);
  assert.equal(f.writes.length, 0);
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /UNCERTAIN_WRITE_PENDING/);
  assert.equal(f.writes.length, 0);
});

test('cloud succeeds but postflight get fails: later recovery avoids replay', async t => {
  const f = await fixture(t), get = f.backend.get, move = f.backend.move;
  let failOnce = false;
  f.backend.move = async (...args) => { await move(...args); failOnce = true; };
  f.backend.get = async id => { if (id === 'FileA' && failOnce) { failOnce = false; throw Object.assign(Error('secret'), { code: 'NETWORK_ERROR' }); } return get(id); };
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /POSTFLIGHT_READ_FAILED/);
  assert.equal((await read(f.journal)).state, 'cloud_result_uncertain');
  await executeArchive(f.store, f.manifest, f.options);
  assert.equal(f.writes.length, 2);
});

test('phase changes between actions stop remaining cloud mutation', async t => {
  const f = await fixture(t);
  await assert.rejects(executeArchive(f.store, f.manifest, { ...f.options, afterVerified: async () => fs.writeFile(f.projectFile, JSON.stringify({ phase: 'twitter', twitter_paused: true })) }), /ARCHIVE_PHASE_BLOCKED/);
  assert.deepEqual(f.writes.map(x => x[0]), ['rename']);
});

test('lease is rechecked after durable intent; a proven unsubmitted action stays pending', async t => {
  const f = await fixture(t, { claim: { worker_id: 'w', run_id: 'test-run', token: 'tok', expires_at: new Date(Date.now() + 100000).toISOString() } });
  f.manifest.lease = { mode: 'claim', worker_id: 'w', claim_token: 'tok' };
  await assert.rejects(executeArchive(f.store, f.manifest, { ...f.options, afterIntent: async () => {
    const task = await read(f.taskFile); task.claim.expires_at = '2000-01-01T00:00:00Z'; await fs.writeFile(f.taskFile, JSON.stringify(task));
  } }), /ARCHIVE_LEASE_EXPIRED/);
  assert.equal(f.writes.length, 0);
  assert.equal((await read(f.journal)).actions[0].state, 'pending');
});

test('new transactions reject stale source names even if they match the desired final name', async t => {
  const f = await fixture(t);
  f.files.get('FileA').name = 'new.mp4';
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /NEW_TRANSACTION_SOURCE_CHANGED/);
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /NEW_TRANSACTION_SOURCE_CHANGED/);
  assert.equal(f.writes.length, 0);
});

test('journal action tampering fails integrity checks before cloud reads', async t => {
  const f = await fixture(t);
  await executeArchive(f.store, f.manifest, f.options);
  const txn = await read(f.journal); txn.actions[0].after.name = 'injected.mp4';
  await fs.writeFile(f.journal, JSON.stringify(txn));
  const count = f.reads.length;
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /ARCHIVE_IDEMPOTENCY_CONFLICT/);
  assert.equal(f.reads.length, count);
});

test('pagination loops and get/list mismatch never reach writes', async t => {
  const f = await fixture(t), list = f.backend.list;
  f.backend.list = async parent => ({ files: [], next_page_token: 'repeat' });
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /PAGINATION_INVALID/);
  f.backend.list = async (...args) => { const result = await list(...args); result.files = []; return result; };
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /GET_LIST_MISMATCH/);
  assert.equal(f.writes.length, 0);
});

test('duplicate SHA group processes each distinct ID; conflicting manifest slots rejected', async t => {
  const f = await fixture(t);
  const task=await read(f.taskFile);task.members.push({file_id:'FileB'});await fs.writeFile(f.taskFile,JSON.stringify(task));
  f.files.set('FileB', metadata('FileB', 'Source', 'other.mp4'));
  f.manifest.files.push({ original: metadata('FileB', 'Source', 'other.mp4'), target: { parent_id: 'Target', name: 'new.mp4' } });
  await assert.rejects(executeArchive(f.store, f.manifest, f.options), /MANIFEST_TARGET_CONFLICT/);
  f.manifest.files[1].target.name = 'other-new.mp4';
  // A different manifest needs a different idempotency key even after preflight failure.
  f.manifest.idempotency_key = 'second-key';
  await executeArchive(f.store, f.manifest, f.options);
  assert.equal(f.writes.length, 4);
  assert.throws(() => normalizeArchiveManifest({ ...f.manifest, files: [f.manifest.files[0], f.manifest.files[0]] }), /DUPLICATE_FILE_ID/);
});

test('CLI command mapping is narrow, structured, and preserves argument boundaries', async () => {
  const calls = [], backend = createArchiveBackend({ cliRead: async args => calls.push(args), cliWrite: async args => calls.push(args) });
  await backend.get('CaseSensitiveID'); await backend.list('', 'next'); await backend.rename('CaseSensitiveID', 'Name with spaces.mp4'); await backend.move('CaseSensitiveID', 'Target');
  assert.deepEqual(calls[2], ['rename', 'CaseSensitiveID', 'Name with spaces.mp4', '-F', 'json']);
  assert.deepEqual(calls[3], ['mv', 'CaseSensitiveID', 'Target', '-F', 'json']);
  assert.throws(() => writeArchiveCli(['rm', 'id', '', '-F', 'json']), /UNSUPPORTED_WRITE_COMMAND/);
  assert.throws(() => writeArchiveCli(['mv', '--flag', 'Target', '-F', 'json']), /INVALID_IDENTIFIER/);
  // Current official CLI supports an empty root target. Validate the argument
  // boundary through the injected transport; unit tests must not invoke it live.
  await backend.move('CaseSensitiveID', '');
  assert.deepEqual(calls[4], ['mv', 'CaseSensitiveID', '', '-F', 'json']);
});

test('real CLI root-move limitation is rejected before intent or cloud calls', async t => {
  const f=await fixture(t);f.manifest.files[0].target.parent_id='';f.backend.capabilities={move_to_root:false};
  await assert.rejects(executeArchive(f.store,f.manifest,f.options),/CLI_ROOT_MOVE_UNSUPPORTED/);
  assert.equal(f.writes.length,0);assert.equal(f.reads.length,0);
  await assert.rejects(fs.stat(f.journal),{code:'ENOENT'});
  f.manifest.files[0].target.parent_id='Target';f.manifest.files[0].original.parent_id='';
  await assert.rejects(executeArchive(f.store,f.manifest,f.options),/CLI_ROOT_MOVE_UNSUPPORTED/);
  assert.equal(f.writes.length,0);assert.equal(f.reads.length,0);
});

test('same SHA cannot authorize a file ID outside the claimed task members', async t => {
  const f=await fixture(t,{members:[{file_id:'OtherID'}]});
  await assert.rejects(executeArchive(f.store,f.manifest,f.options),/TASK_MEMBER_MISMATCH/);
  assert.equal(f.writes.length,0);assert.equal(f.reads.length,0);
});

test('Twitter targets must resolve to My Twitter/found before any journal or cloud write', async t => {
  const f=await fixture(t,{source_group:'TW'});
  await fs.writeFile(f.projectFile,JSON.stringify({phase:'twitter',twitter_paused:false}));
  f.files.set('Target',{id:'Target',name:'Performer',parent_id:'Actress',kind:'drive#folder'});
  await assert.rejects(executeArchive(f.store,f.manifest,f.options),/TWITTER_TARGET_SCOPE_MISMATCH/);
  assert.equal(f.writes.length,0);
  f.files.set('Target',{id:'Target',name:'found',parent_id:'TwitterRoot',kind:'drive#folder'});
  f.files.set('TwitterRoot',{id:'TwitterRoot',name:'My Twitter',parent_id:'',kind:'drive#folder'});
  assert.equal((await executeArchive(f.store,f.manifest,f.options)).state,'cloud_changed_ledger_pending');
});
