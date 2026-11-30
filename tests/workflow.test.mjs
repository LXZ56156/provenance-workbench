import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WorkflowStore, parseCsv } from '../scripts/lib/workflow-store.mjs';

const cli = fileURLToPath(new URL('../scripts/workflow.mjs', import.meta.url));
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pikpak-workflow-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/tasks'), { recursive: true });
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'twitter' }));
  await fs.writeFile(path.join(root, 'state/tasks/item-1.json'), JSON.stringify({ task_id: 'item-1', revision: 0, status: 'queued', source_group: 'TW', next_action: 'review', blocker: null, resume_condition: null, evidence_refs: [] }));
  return { root, store: await new WorkflowStore(root).init() };
}
const resultFor = claim => ({ version: 1, task_id: 'item-1', expected_revision: claim.revision, run_id: claim.claim.run_id, worker_id: claim.claim.worker_id, claim_token: claim.claim.token, idempotency_key: 'result-1', patch: { status: 'complete', next_action: null, evidence_refs: ['research/items/item-1/evidence.json'] } });
function runCli(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--root', root], { windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', x => { stdout += x; }); child.stderr.on('data', x => { stderr += x; });
    child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
  });
}
const command = (root, worker) => runCli(root, ['claim', 'item-1', '--worker', worker, '--run', 'run-1']);
test('cross-process competing claims admit exactly one worker', async t => {
  const { root, store } = await fixture(t);
  const results = await Promise.all([command(root, 'worker-a'), command(root, 'worker-b')]);
  assert.equal(results.filter(r => r.code === 0).length, 1);
  assert.match(results.find(r => r.code !== 0).stderr, /already claimed/);
  assert.equal((await store.task('item-1')).revision, 1);
});
test('revision rejection, invalid input and repeat commit are consistent', async t => {
  const { store } = await fixture(t);
  const claim = await store.claim('item-1', 'worker-a', 'run-1');
  const result = resultFor(claim);
  await assert.rejects(store.commit({ ...result, expected_revision: 0 }), /Revision conflict/);
  await assert.rejects(store.commit({ ...result, patch: { revision: 99 } }), /Unsupported patch/);
  assert.equal((await store.task('item-1')).revision, 1);
  assert.equal((await store.commit(result)).duplicate, false);
  assert.equal((await store.commit(result)).duplicate, true);
  assert.equal((await store.commit({ ...result, patch: { evidence_refs: result.patch.evidence_refs, next_action: null, status: 'complete' } })).duplicate, true);
  assert.equal((await store.task('item-1')).revision, 2);
  await assert.rejects(store.commit({ ...result, patch: { status: 'hold' } }), /Idempotency key/);
});
test('interrupted commit recovers task, event and receipt once', async t => {
  const { root, store } = await fixture(t);
  const result = resultFor(await store.claim('item-1', 'worker-a', 'run-1'));
  await assert.rejects(store.commit(result, { crashAfter: 1 }), /Simulated interruption/);
  const reopened = await new WorkflowStore(root).init();
  assert.equal((await reopened.recover()).length, 1);
  assert.equal((await reopened.commit(result)).duplicate, true);
  assert.equal((await reopened.task('item-1')).revision, 2);
  assert.equal((await fs.readdir(reopened.paths.events)).length, 1);
  for (const name of (await fs.readdir(reopened.paths.transactions)).filter(n => n.endsWith('.json'))) {
    const journal = await reopened.read(path.join(reopened.paths.transactions, name));
    assert.equal(journal.state, 'committed');
    assert.equal(journal.writes.every(write => !('content' in write) && Number.isInteger(write.bytes) && write.after_hash), true);
  }
});
test('committed journal cache still discovers and repairs a new transaction from another store', async t => {
  const {root,store}=await fixture(t);
  const target=await store.safe('state/recovery-probe.txt');
  await store.apply(await store.prepare('probe',[[target,'one']]));
  assert.equal(store.committedTransactions.size,1);
  assert.deepEqual(await store.recover(),[]);
  const other=await new WorkflowStore(root).init();
  const pending=await other.prepare('probe',[[target,'two']]);
  assert.deepEqual(await store.recover(),[pending.id]);
  assert.equal(await fs.readFile(target,'utf8'),'two');
  assert.equal(store.committedTransactions.size,2);
  assert.deepEqual(await store.recover(),[]);
});
test('expired claims reject commit; stage gates reject Twitter work', async t => {
  const { root, store } = await fixture(t);
  const claim = await store.claim('item-1', 'worker-a', 'run-1');
  const task = await store.task('item-1'); task.claim.expires_at = '2000-01-01T00:00:00Z';
  await fs.writeFile(store.taskPath('item-1'), JSON.stringify(task));
  await assert.rejects(store.commit(resultFor(claim)), /Claim expired/);
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'workflow_optimization' }));
  const gated = await new WorkflowStore(root).init();
  await assert.rejects(gated.claim('item-1', 'worker-b', 'run-2'), /project phase/);
  assert.equal(gated.phaseAllows({ source_group: 'TW' }), false);
  gated.config.phase = 'organization';
  assert.equal(gated.phaseAllows({ source_group: 'TW' }), false);
  assert.equal(gated.phaseAllows({ source_group: 'ROOT' }), true);
  assert.equal(gated.phaseAllows({ source_group: 'PACK' }), true);
  gated.config.phase = 'twitter';
  assert.equal(gated.phaseAllows({ source_group: 'TW' }), true);
  assert.equal(gated.phaseAllows({ source_group: 'PACK' }), false);
  gated.config.phase = 'unknown';
  assert.equal(gated.phaseAllows({ source_group: 'TW' }), false);
  await assert.rejects(gated.safe('../outside.json'), /escapes/);
});
test('CSV parser preserves commas, multiline fields and escaped quotes', () => {
  assert.deepEqual(parseCsv('id,path,hash\r\na,"one,two\nthree ""quote""",ABC\r\n'), [{ id: 'a', path: 'one,two\nthree "quote"', hash: 'ABC' }]);
});
test('CLI gives light summaries, stage-paused queue and latest history', async t => {
  const { root } = await fixture(t);
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'workflow_optimization', paths: { hold_index: 'reports/holds.csv', proposals: 'reports/proposals.csv', central_log: 'reports/log.csv' } }));
  const store = await new WorkflowStore(root).init();
  assert.equal(store.paths.hold_index, path.join(root, 'reports/holds.csv'));
  await assert.rejects(fs.stat(path.join(root, 'reports')), { code: 'ENOENT' });
  const status = JSON.parse((await runCli(root, ['status'])).stdout);
  assert.equal(status.phase, 'workflow_optimization');
  assert.deepEqual(status.counts, { queued: 1 });
  assert.equal('evidence_refs' in status.tasks[0], false);
  const queue = JSON.parse((await runCli(root, ['queue'])).stdout);
  assert.equal(queue.actionable, 0); assert.equal(queue.tasks.length, 0);
  assert.equal(queue.phase_paused, 1); assert.equal(queue.paused_tasks[0].execution, 'phase_paused');
  await fs.mkdir(path.join(root, 'research/items/item-1'), { recursive: true });
  await fs.writeFile(path.join(root, 'research/items/item-1/index.json'), JSON.stringify({ evidence: [{ wave: 4, path: 'b' }, { wave: 9, path: 'c' }, { wave: 9, path: 'a' }] }));
  const history = JSON.parse((await runCli(root, ['history', 'item-1', '--limit', '2'])).stdout);
  assert.deepEqual(history.entries, [{ wave: 9, path: 'a' }, { wave: 9, path: 'c' }]);
});
test('pausing a phase rejects previously claimed result without writes', async t => {
  const { root, store } = await fixture(t);
  const claim = await store.claim('item-1', 'worker-a', 'run-1');
  const taskBefore = await fs.readFile(store.taskPath('item-1'), 'utf8');
  const journalsBefore = await fs.readdir(store.paths.transactions);
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'workflow_optimization' }));
  const paused = await new WorkflowStore(root).init();
  await assert.rejects(paused.commit(resultFor(claim)), /commit blocked by project phase/);
  await assert.rejects(store.commit(resultFor(claim)), /commit blocked by project phase/);
  assert.equal(await fs.readFile(store.taskPath('item-1'), 'utf8'), taskBefore);
  assert.deepEqual(await fs.readdir(store.paths.transactions), journalsBefore);
  await assert.rejects(fs.stat(store.paths.events), { code: 'ENOENT' });
});

test('twitter_paused gates queue and a previously initialized store without changing phase', async t => {
  const { root, store } = await fixture(t);
  const claim = await store.claim('item-1', 'worker-a', 'run-1');
  const before = await fs.readFile(store.taskPath('item-1'), 'utf8');
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'twitter', twitter_paused: true }));
  await assert.rejects(store.commit(resultFor(claim)), /commit blocked by project phase/);
  assert.equal(await fs.readFile(store.taskPath('item-1'), 'utf8'), before);
  const queue = JSON.parse((await runCli(root, ['queue'])).stdout);
  assert.equal(queue.twitter_paused, true);
  assert.equal(queue.actionable, 0);
  const task = await store.task('item-1'); delete task.claim;
  await fs.writeFile(store.taskPath('item-1'), JSON.stringify(task));
  await assert.rejects(store.claim('item-1', 'worker-b', 'run-2'), /claim blocked by project phase/);
  const unclaimedQueue = JSON.parse((await runCli(root, ['queue'])).stdout);
  assert.equal(unclaimedQueue.phase_paused, 1);
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ phase: 'twitter', twitter_paused: false }));
  assert.equal((await store.claim('item-1', 'worker-b', 'run-2')).claim.worker_id, 'worker-b');
});

test('queue distinguishes evidence waits, blockers and manual work using structured actions', async t => {
  const { root, store } = await fixture(t);
  const samples = [
    ['waiting', 'await_new_source_key', null], ['blocked', 'blocked_image_upload', 'upload failed'],
    ['manual', 'manual_visual_comparison', null], ['ready', 'extract_full_frames', null],
    ['conflict', 'resolve_release_version_and_performer', 'edition conflict'], ['review', null, null],
  ];
  for (const [id, next_action, blocker] of samples) {
    await fs.writeFile(path.join(root, 'state/tasks', `${id}.json`), JSON.stringify({task_id: id, revision: 0, source_group: 'TW', status: 'hold', next_action, blocker, resume_condition: 'specific new evidence'}));
  }
  const queue = JSON.parse((await runCli(root, ['queue'])).stdout);
  assert.equal(queue.actionable, 2); assert.equal(queue.waiting_evidence, 1);
  assert.equal(queue.blocked, 2); assert.equal(queue.manual_review, 1); assert.equal(queue.needs_review, 1);
  assert.equal(queue.waiting_tasks[0].resume_condition, 'specific new evidence');
  assert.equal(store.executionState({source_group:'ROOT',next_action:'review'}), 'phase_paused');
});

test('blocker grouping retains diagnostic categories while every task is phase paused', async t => {
  const {root,store}=await fixture(t);
  const task=await store.task('item-1');task.next_action='blocked_image_upload';task.blocker='method failure';
  await fs.writeFile(store.taskPath('item-1'),JSON.stringify(task));
  await fs.writeFile(path.join(root,'state/project.json'),JSON.stringify({phase:'twitter',twitter_paused:true}));
  const result=JSON.parse((await runCli(root,['blockers','--limit','1'])).stdout);
  assert.equal(result.groups[0].work_state,'blocked');assert.equal(result.groups[0].method,'blocked_image_upload');
  assert.equal(result.groups[0].phase_paused,1);assert.equal(result.groups[0].count,1);
  assert.equal(JSON.parse((await runCli(root,['queue'])).stdout).actionable,0);
});

// Append these tests to tests/workflow.test.mjs. Reuses its fixture/imports.
const committedIndexPath = store => path.join(store.paths.transactions, '.committed-index');
const countJournalReads = store => {
  const read = store.read.bind(store);
  const observation = { count: 0 };
  store.read = async file => {
    if (path.dirname(file) === store.paths.transactions && file.endsWith('.json')) observation.count++;
    return read(file);
  };
  return observation;
};
async function commitProbe(store, relative, value) {
  return store.locked(async () => {
    await store.recoverUnlocked();
    return store.apply(await store.prepare('probe', [[await store.safe(relative), value]]));
  });
}

test('durably committed journals are indexed without changing journal recovery data', async t => {
  const { store } = await fixture(t);
  const txn = await commitProbe(store, 'state/index-probe.txt', 'one');
  const journal = await store.read(path.join(store.paths.transactions, `${txn.id}.json`));
  const index = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.equal(journal.state, 'committed');
  assert.ok(journal.writes.every(write => !('content' in write) && write.after_hash && Number.isInteger(write.bytes)));
  assert.ok(index.entries.includes(`${txn.id}.json`));
  assert.ok(index.entries_sha256);
  assert.equal(index.schema_version, 1);
});

test('a fresh store recovers without reading indexed committed journal bodies', async t => {
  const { root, store } = await fixture(t);
  await commitProbe(store, 'state/index-probe.txt', 'one');
  const reopened = await new WorkflowStore(root).init();
  const reads = countJournalReads(reopened);
  assert.deepEqual(await reopened.recover(), []);
  assert.equal(reads.count, 0);
  assert.equal(await fs.readFile(path.join(root, 'state/index-probe.txt'), 'utf8'), 'one');
});

test('persistent committed index still discovers another store new prepared journal', async t => {
  const { root, store } = await fixture(t);
  await commitProbe(store, 'state/index-probe.txt', 'one');
  assert.deepEqual(await store.recover(), []);
  const other = await new WorkflowStore(root).init();
  const pending = await other.locked(() => other.prepare('probe', [[path.join(root, 'state/index-probe.txt'), 'two']]));
  const before = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.equal(before.entries.includes(`${pending.id}.json`), false);
  assert.deepEqual(await store.recover(), [pending.id]);
  assert.equal(await fs.readFile(path.join(root, 'state/index-probe.txt'), 'utf8'), 'two');
  const after = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.ok(after.entries.includes(`${pending.id}.json`));
  assert.deepEqual(await (await new WorkflowStore(root).init()).recover(), []);
});

test('partial target write never enters committed index and fresh recovery completes it', async t => {
  const { root, store } = await fixture(t);
  await commitProbe(store, 'state/index-probe.txt', 'one');
  const pending = await store.locked(() => store.prepare('probe', [
    [path.join(root, 'state/index-probe.txt'), 'two'],
    [path.join(root, 'state/index-second.txt'), 'second'],
  ]));
  await assert.rejects(store.locked(() => store.apply(pending, 1)), /Simulated interruption/);
  const index = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.equal(index.entries.includes(`${pending.id}.json`), false);
  const reopened = await new WorkflowStore(root).init();
  assert.deepEqual(await reopened.recover(), [pending.id]);
  assert.equal(await fs.readFile(path.join(root, 'state/index-probe.txt'), 'utf8'), 'two');
  assert.equal(await fs.readFile(path.join(root, 'state/index-second.txt'), 'utf8'), 'second');
  assert.deepEqual(await reopened.recover(), []);
});

test('committed journal survives failure before the index update and is safely rediscovered', async t => {
  const { root, store } = await fixture(t);
  await commitProbe(store, 'state/index-probe.txt', 'one');
  const pending = await store.locked(() => store.prepare('probe', [[path.join(root, 'state/index-probe.txt'), 'two']]));
  const atomic = store.atomic.bind(store);
  store.atomic = async (file, content) => {
    if (file === committedIndexPath(store)) throw new Error('Simulated index update interruption');
    return atomic(file, content);
  };
  await assert.rejects(store.locked(() => store.apply(pending)), /index update interruption/);
  assert.equal((await store.read(path.join(store.paths.transactions, `${pending.id}.json`))).state, 'committed');
  const before = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.equal(before.entries.includes(`${pending.id}.json`), false);
  const reopened = await new WorkflowStore(root).init();
  const reads = countJournalReads(reopened);
  assert.deepEqual(await reopened.recover(), []);
  assert.equal(reads.count, 1);
  assert.equal(await fs.readFile(path.join(root, 'state/index-probe.txt'), 'utf8'), 'two');
  const after = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
  assert.ok(after.entries.includes(`${pending.id}.json`));
});

test('invalid persistent committed indexes fall back to journal scan and rebuild', async t => {
  for (const corruption of ['malformed', 'checksum']) await t.test(corruption, async t => {
    const { root, store } = await fixture(t);
    await commitProbe(store, 'state/index-probe.txt', 'one');
    await commitProbe(store, 'state/index-probe.txt', 'two');
    const original = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
    const raw = corruption === 'malformed' ? '{invalid' : JSON.stringify({ ...original, entries_sha256: '0'.repeat(64) });
    await fs.writeFile(committedIndexPath(store), raw);
    const reopened = await new WorkflowStore(root).init();
    const reads = countJournalReads(reopened);
    assert.deepEqual(await reopened.recover(), []);
    assert.equal(reads.count, 2);
    const rebuilt = JSON.parse(await fs.readFile(committedIndexPath(store), 'utf8'));
    assert.deepEqual(rebuilt.entries, original.entries);
    assert.equal(rebuilt.entries_sha256, original.entries_sha256);
  });
});

test('independent processes preserve both commits and committed index entries', async t => {
  const { root } = await fixture(t);
  const moduleUrl = new URL('../scripts/lib/workflow-store.mjs', import.meta.url).href;
  const source = `
    import { WorkflowStore } from ${JSON.stringify(moduleUrl)};
    import path from 'node:path';
    const store = await new WorkflowStore(process.argv[1]).init();
    const label = process.argv[2];
    await store.locked(async () => {
      await store.recoverUnlocked();
      const target = await store.safe(path.join('state', label + '.txt'));
      await store.apply(await store.prepare('process-probe', [[target, label]]));
    });
  `;
  const child = label => new Promise((resolve, reject) => {
    const processHandle = spawn(process.execPath, ['--input-type=module', '-e', source, root, label], { windowsHide: true });
    let stderr = '';
    processHandle.stderr.on('data', value => { stderr += value; });
    processHandle.on('error', reject);
    processHandle.on('close', code => code === 0 ? resolve() : reject(new Error(`child ${label} exited ${code}: ${stderr}`)));
  });
  await Promise.all([child('index-process-a'), child('index-process-b')]);
  const reopened = await new WorkflowStore(root).init();
  const journals = (await fs.readdir(reopened.paths.transactions)).filter(name => name.endsWith('.json')).sort();
  const index = JSON.parse(await fs.readFile(committedIndexPath(reopened), 'utf8'));
  assert.equal(journals.length, 2);
  assert.deepEqual(index.entries, journals);
  assert.equal(await fs.readFile(path.join(root, 'state/index-process-a.txt'), 'utf8'), 'index-process-a');
  assert.equal(await fs.readFile(path.join(root, 'state/index-process-b.txt'), 'utf8'), 'index-process-b');
  const reads = countJournalReads(reopened);
  assert.deepEqual(await reopened.recover(), []);
  assert.equal(reads.count, 0);
});
