import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyProfileToEnv, readRuntimeProfile, writeRuntimeProfile } from '../scripts/lib/runtime-profile.mjs';
import { startTaskMonitorServer } from '../scripts/lib/task-monitor.mjs';

test('runtime-profile read/write and env injection', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-prof-'));
  try {
    const def = readRuntimeProfile(tmp);
    assert.equal(def.profile, 'desktop');
    assert.equal(def.effective.max_threads, 3);

    const idle = writeRuntimeProfile(tmp, { profile: 'idle', overrides: { max_threads: 5 } });
    assert.equal(idle.profile, 'idle');
    assert.equal(idle.effective.max_threads, 5);
    assert.equal(idle.effective.dense_ngl, 99);

    const env = applyProfileToEnv(idle, {});
    assert.equal(env.PIKPAK_RUNTIME_PROFILE, 'idle');
    assert.equal(env.PIKPAK_MAX_THREADS, '5');
    assert.equal(env.LOCAL_VLM_DENSE_NGL, '99');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('task-monitor HTTP API telemetry, logs, profile switch & pause', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-mon-'));
  fs.mkdirSync(path.join(tmp, 'runs', 'demo-run'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'runs', 'twitter-match-current'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'runs', 'twitter-match-current', 'results.json'),
    JSON.stringify({ tasks: [{ task_id: 'TW-0001', stage: 'auto_accept' }, { task_id: 'TW-0002', stage: 'needs_review', vlm_escalated: true }] }),
  );
  fs.writeFileSync(
    path.join(tmp, 'runs', 'demo-run', 'run-state.json'),
    JSON.stringify({ run_id: 'demo-run', status: 'running', stages: { match: { status: 'running', progress: 40 } } }),
  );
  fs.writeFileSync(path.join(tmp, 'runs', 'demo-run', 'match.log'), 'line 1\n[VLM-35B 1/2] TW-0001 -> needs_review (EXACT_MATCH conf=0.95)\n');

  const { server, address } = await startTaskMonitorServer({
    root: tmp,
    port: 0,
    enableSystemProbes: false,
    sampleIntervalMs: 60000,
  });
  try {
    const health = await (await fetch(`${address}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'task-monitor');

    const html = await (await fetch(`${address}/`)).text();
    assert.match(html, /PikPak 任务与资源监视工作台/);
    assert.match(html, /cpuChart/);

    const tel = await (await fetch(`${address}/api/telemetry`)).json();
    assert.equal(tel.ok, true);
    assert.equal(tel.pipeline.run_id, 'demo-run');
    assert.equal(tel.profile.profile, 'desktop');
    assert.equal(tel.live_progress.current_task, 'TW-0001');
    assert.equal(tel.live_progress.done, 1);
    assert.equal(tel.live_progress.total, 2);
    assert.equal(tel.results_summary.total, 2);
    assert.equal(tel.results_summary.stages.auto_accept, 1);
    assert.equal(tel.results_summary.vlm_escalated, 1);

    const logs = await (await fetch(`${address}/api/logs?file=match&tail=10`)).json();
    assert.equal(logs.ok, true);
    assert.equal(logs.exists, true);
    assert.ok(logs.lines.some(l => l.includes('TW-0001')));

    const pend = await (await fetch(`${address}/api/pending`)).json();
    assert.equal(pend.ok, true);
    assert.equal(pend.global_pending.totals.review_count, 1);
    assert.ok(pend.model_rates.per_task_low_sec > 0);

    const profRes = await (await fetch(`${address}/api/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'low', overrides: { max_threads: 1 } }),
    })).json();
    assert.equal(profRes.ok, true);
    assert.equal(profRes.profile.profile, 'low');
    assert.equal(profRes.profile.effective.max_threads, 1);

    const pauseRes = await (await fetch(`${address}/api/pause`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).json();
    assert.equal(pauseRes.ok, true);
    assert.equal(fs.existsSync(path.join(tmp, 'runs', 'demo-run', 'pause.flag')), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
