import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const script = path.resolve('scripts/search-ledger.mjs');
const run = (cwd, args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' }));

test('search ledger appends, detects duplicates and validates reviews', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-ledger-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state'), { recursive: true });

  const entryFile = path.join(root, 'entry.json');
  await fs.writeFile(entryFile, JSON.stringify({
    provider: 'google', query: 'site:example.com "Scene One"', observed_at: '2026-10-22T00:00:00Z',
    result_state: 'empty', next_route: 'query the official catalog by product key', evidence_ref: 'runs/fixture/report.md',
  }));
  const appended = run(root, ['append', '--task', 'TW-9001', '--run', 'run-a', '--worker', 'w1', '--input', entryFile]);
  assert.equal(appended.task_id, 'TW-9001');
  assert.equal(appended.result_state, 'empty');

  const duplicate = run(root, ['check', '--task', 'TW-9001', '--provider', 'google', '--query', '  SITE:example.com   "Scene One" ']);
  assert.equal(duplicate.duplicate, true);

  const listed = run(root, ['list', '--task', 'TW-9001']);
  assert.equal(listed.total, 1);

  const summary = run(root, ['summary', '--run', 'run-a']);
  assert.equal(summary.tasks, 1);
  assert.equal(summary.entries, 1);

  const reviewFile = path.join(root, 'review.json');
  await fs.writeFile(reviewFile, JSON.stringify({
    run_id: 'run-a', tasks: [{ task_id: 'TW-9001', verdict: 'approve', report_ref: 'runs/fixture/report.md' }],
  }));
  await fs.mkdir(path.join(root, 'runs/fixture'), { recursive: true });
  await fs.writeFile(path.join(root, 'runs/fixture/report.md'), '# report\n');
  const valid = run(root, ['validate', '--review', reviewFile]);
  assert.equal(valid.ok, true);

  // A second identical query in the same run is a duplicate and must fail validation.
  run(root, ['append', '--task', 'TW-9001', '--run', 'run-a', '--worker', 'w1', '--input', entryFile]);
  let failed;
  try { run(root, ['validate', '--review', reviewFile]); } catch (error) { failed = error.stdout; }
  assert.ok(failed, 'duplicate query should fail validation');
  assert.match(failed, /duplicate query within run/);
});

test('search ledger validation fails when a run has no entries', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'search-ledger-empty-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'runs/fixture'), { recursive: true });
  await fs.writeFile(path.join(root, 'runs/fixture/report.md'), '# report\n');
  const reviewFile = path.join(root, 'review.json');
  await fs.writeFile(reviewFile, JSON.stringify({
    run_id: 'run-b', tasks: [{ task_id: 'TW-9002', verdict: 'approve', report_ref: 'runs/fixture/report.md' }],
  }));
  let failed;
  try { run(root, ['validate', '--review', reviewFile]); } catch (error) { failed = error.stdout; }
  assert.ok(failed);
  assert.match(failed, /no ledger entries for run/);
});
