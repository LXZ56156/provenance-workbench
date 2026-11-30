import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const script = path.resolve('scripts/apply-review-batch.mjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apply-review-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'runs/fixture'), { recursive: true });
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify({ schema_version: 1, phase: 'twitter', twitter_paused: false }));
  await fs.writeFile(path.join(root, 'runs/fixture/report.md'), '# report\n');
  await fs.writeFile(path.join(root, 'state/tasks/TW-9001.json'), JSON.stringify({
    schema_version: 1, task_id: 'TW-9001', revision: 0, status: 'hold', next_action: 'await_new_source_key',
    blocker: 'fixture', resume_condition: 'fixture', evidence_refs: [], source_group: 'TW', sha1: 'A'.repeat(40),
    members: [], metadata: {}, updated_at: '2026-10-22T00:00:00Z',
  }, null, 2));
  const manifest = path.join(root, 'manifest.json');
  await fs.writeFile(manifest, JSON.stringify({
    schema_version: 1, run_id: 'review-test-run', worker_id: 'coordinator',
    tasks: [{ task_id: 'TW-9001', evidence_refs: ['runs/fixture/report.md'] }],
  }));
  return { root, manifest };
}

const run = (args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));

test('apply-review-batch claims, commits and is idempotent', async t => {
  const { root, manifest } = await fixture(t);
  const first = run(['--root', root, '--manifest', manifest, '--apply']);
  assert.equal(first.committed, 1);
  assert.equal(first.failed, 0);

  const task = JSON.parse(await fs.readFile(path.join(root, 'state/tasks/TW-9001.json'), 'utf8'));
  assert.equal(task.revision, 2);
  assert.deepEqual(task.evidence_refs, ['runs/fixture/report.md']);
  assert.equal(task.claim, undefined);
  assert.equal(task.status, 'hold');
  assert.equal(task.next_action, 'await_new_source_key');

  const second = run(['--root', root, '--manifest', manifest, '--apply']);
  assert.equal(second.skipped_already_applied, 1);
  assert.equal(second.committed, 0);
  const unchanged = JSON.parse(await fs.readFile(path.join(root, 'state/tasks/TW-9001.json'), 'utf8'));
  assert.equal(unchanged.revision, 2);
});

test('apply-review-batch dry-run does not mutate tasks', async t => {
  const { root, manifest } = await fixture(t);
  const dry = run(['--root', root, '--manifest', manifest]);
  assert.equal(dry.dry_run_ready, 1);
  const task = JSON.parse(await fs.readFile(path.join(root, 'state/tasks/TW-9001.json'), 'utf8'));
  assert.equal(task.revision, 0);
  assert.deepEqual(task.evidence_refs, []);
});

test('apply-review-batch rejects missing evidence refs without claiming', async t => {
  const { root, manifest } = await fixture(t);
  const broken = JSON.parse(await fs.readFile(manifest, 'utf8'));
  broken.tasks[0].evidence_refs = ['runs/fixture/missing.md'];
  await fs.writeFile(manifest, JSON.stringify(broken));
  let failed;
  try { run(['--root', root, '--manifest', manifest, '--apply']); } catch (error) { failed = error.stdout; }
  assert.ok(failed);
  assert.match(failed, /failed/);
  const task = JSON.parse(await fs.readFile(path.join(root, 'state/tasks/TW-9001.json'), 'utf8'));
  assert.equal(task.revision, 0);
  assert.equal(task.claim, undefined);
});
