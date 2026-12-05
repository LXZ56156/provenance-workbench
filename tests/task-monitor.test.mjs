import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyProfileToEnv, readRuntimeProfile, writeRuntimeProfile } from '../scripts/lib/runtime-profile.mjs';
import { parseVllmPrometheusMetrics, startTaskMonitorServer } from '../scripts/lib/task-monitor.mjs';
import { createStudioShellServer } from '../apps/studio-shell/server.mjs';
import { handlePikPakAuthRoutes, isAuthError } from '../scripts/lib/pikpak-cli.mjs';
import http from 'node:http';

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
    assert.match(html, /data-app="8793"/);
    assert.match(html, /\/shared\/ui-kit\.css/);
    assert.match(html, /\/shared\/ui-kit\.js/);
    assert.match(html, /data-svc-port="8790"/);
    assert.match(html, /data-svc-port="8791"/);
    assert.match(html, /data-svc-port="8792"/);
    assert.doesNotMatch(html, /target="_blank"/);
    assert.doesNotMatch(html, /v8-theme\.css/);
    assert.match(html, /cpuChart/);

    const prefsRes = await (await fetch(`${address}/api/ui-prefs`)).json();
    assert.equal(prefsRes.ok, true);
    const svcStatusRes = await (await fetch(`${address}/api/services-status`)).json();
    assert.equal(svcStatusRes.ok, true);
    assert.ok('8793' in svcStatusRes.services);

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

test('studio-shell 8789 exposes health, favicon, services-status and JSON 503 on API upstream errors', async () => {
  const shell = createStudioShellServer({ port: 0 });
  await new Promise(resolve => shell.listen(0, '127.0.0.1', resolve));
  const addr = `http://127.0.0.1:${shell.address().port}`;
  try {
    const health = await (await fetch(`${addr}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 'studio-shell');

    const fav = await fetch(`${addr}/favicon.ico`);
    assert.equal(fav.status, 200);

    const status = await (await fetch(`${addr}/api/services-status`)).json();
    assert.equal(status.ok, true);
    assert.ok('8790' in status.services && '8793' in status.services);
  } finally {
    await new Promise(resolve => shell.close(resolve));
  }
});

test('pikpak-cli auth helpers detect auth errors and serve status/login routes', async () => {
  assert.equal(isAuthError({ code: 'UNAUTHENTICATED' }), true);
  assert.equal(isAuthError(new Error('TOKEN_EXPIRED')), true);
  assert.equal(isAuthError(new Error('NETWORK_ERROR')), false);

  let loginTriggered = false;
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const handled = await handlePikPakAuthRoutes(req, res, u.pathname, {
      localWriteAllowed: () => true,
      checkAuth: async () => ({ logged_in: loginTriggered, account: loginTriggered ? 'tester@example.com' : null, login_in_progress: false }),
      startLogin: async () => { loginTriggered = true; return { ok: true, started: true, logged_in: false, method: 'browser' }; },
    });
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const addr = `http://127.0.0.1:${srv.address().port}`;
  try {
    const s1 = await (await fetch(`${addr}/api/pikpak-auth/status`)).json();
    assert.equal(s1.ok, true);
    assert.equal(s1.logged_in, false);

    const l1 = await (await fetch(`${addr}/api/pikpak-auth/login`, { method: 'POST' })).json();
    assert.equal(l1.ok, true);
    assert.equal(l1.started, true);

    const s2 = await (await fetch(`${addr}/api/pikpak-auth/status`)).json();
    assert.equal(s2.ok, true);
    assert.equal(s2.logged_in, true);
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});

test('task-monitor parses vLLM Prometheus metrics and exposes gnvitop status + cloud_gpu', async () => {
  const sampleProm = [
    '# HELP vllm:num_requests_running Number of requests currently running',
    'vllm:num_requests_running{model_name="qwen32b"} 12',
    'vllm:num_requests_waiting{model_name="qwen32b"} 4',
    'vllm:gpu_cache_usage_perc{model_name="qwen32b"} 0.625',
    'vllm:gpu_prefix_cache_hit_rate{model_name="qwen32b"} 0.842',
    'vllm:avg_generation_throughput_toks_per_s{model_name="qwen32b"} 198.4',
  ].join('\n');
  const parsed = parseVllmPrometheusMetrics(sampleProm);
  assert.equal(parsed.requests_running, 12);
  assert.equal(parsed.requests_waiting, 4);
  assert.equal(parsed.kv_cache_pct, 62.5);
  assert.equal(parsed.prefix_cache_hit_pct, 84.2);
  assert.equal(parsed.gen_toks_per_sec, 198.4);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-mon-cloud-'));
  fs.mkdirSync(path.join(tmp, 'state'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'state', 'colab-session.json'),
    JSON.stringify({ active: true, session: 'v14-cloud', profile: 'G4', gpu_name: 'NVIDIA RTX PRO 6000', vram_gb: 96.0 }),
  );
  const { server, address } = await startTaskMonitorServer({
    root: tmp,
    port: 0,
    enableSystemProbes: false,
    sampleIntervalMs: 60000,
  });
  try {
    const gSt = await (await fetch(`${address}/api/gnvitop/status`)).json();
    assert.equal(gSt.ok, true);
    assert.equal(typeof gSt.running, 'boolean');

    const tel = await (await fetch(`${address}/api/telemetry`)).json();
    assert.equal(tel.ok, true);
    assert.equal(tel.cloud_gpu.active, true);
    assert.equal(tel.cloud_gpu.profile, 'G4');
    assert.ok(tel.gnvitop && typeof tel.gnvitop.url === 'string');
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
