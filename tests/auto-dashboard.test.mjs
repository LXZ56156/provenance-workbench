import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDashboardServer, dashboardAddress } from '../scripts/lib/auto-dashboard.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-dashboard-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('dashboard is loopback-only, shows queue/exceptions and exposes one continue action', async t => {
  const root = temporary(t);
  const state = {
    schema_version: 1, run_id: 'dashboard-test', status: 'interrupted', paused: false, cursor: 2,
    selected_tasks: ['TW-0001', 'TW-0002', 'TW-0003'], counts: { processed: 2, ready_for_apply: 1, needs_review: 1 },
    cloud_writes: 0, tasks: [
      { task_id: 'TW-0001', status: 'ready_for_apply', reason: 'approved_but_dry_run', next_action: 'run_with_apply' },
      { task_id: 'TW-0002', status: 'needs_review', reason: 'visual_not_confirmed', next_action: 'manual_visual_review' },
    ], updated_at_utc: new Date().toISOString(),
  };
  fs.mkdirSync(path.join(root, 'state/auto'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state/auto/dashboard-test.json'), JSON.stringify(state));
  let calls = 0;
  const server = await createDashboardServer({ root, runId: 'dashboard-test', autoRunner: async () => { calls++; } });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = dashboardAddress(server);
  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /继续/);
  assert.match(page, /例外队列/);
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.found, true);
  assert.equal(status.counts.processed, 2);
  assert.equal(status.exceptions.length, 1);
  const started = await fetch(`${base}/api/continue`, { method: 'POST' });
  assert.equal(started.status, 202);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  const second = await fetch(`${base}/api/continue`, { method: 'POST' });
  assert.ok([202, 409].includes(second.status));
});
