import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDriveManagerServer, driveManagerAddress } from '../apps/drive-manager/server.mjs';
import { createStudioShellServer } from '../apps/studio-shell/server.mjs';
import { openDriveState } from '../scripts/lib/drive-state.mjs';
import { rotateLogIfNeeded, writeJsonAtomic } from '../scripts/lib/fs-atomic.mjs';
import { handlePikPakAuthRoutes, parseDeviceLoginOutput } from '../scripts/lib/pikpak-cli.mjs';
import { isOwnedProcess, startParentWatchdog } from '../scripts/lib/process-watchdog.mjs';
import { buildPendingReport, readLogTail, startTaskMonitorServer } from '../scripts/lib/task-monitor.mjs';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from '../scripts/lib/mike-workbench.mjs';
import { isProtectedRelativePath, planWorkspaceGc } from '../scripts/workspace-gc.mjs';

test('V13 M1: fs-atomic writes JSON atomically and rotates oversized log files', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v13-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const target = path.join(dir, 'nested', 'state.json');
  writeJsonAtomic(target, { ok: true, count: 42 });
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(parsed.count, 42);

  const logFile = path.join(dir, '8790.log');
  fs.writeFileSync(logFile, 'x'.repeat(2048), 'utf8');
  assert.equal(rotateLogIfNeeded(logFile, { maxBytes: 1024 }), true);
  assert.equal(fs.existsSync(path.join(dir, '8790.1.log')), true);
});

test('V13 M1: process-watchdog identifies owned scripts safely and detects dead parent PID', async () => {
  assert.equal(isOwnedProcess({ cmd: 'node D:\\projects\\PikPak\\apps\\drive-manager\\server.mjs --port 8792' }, ['drive-manager']), true);
  assert.equal(isOwnedProcess({ cmd: 'C:\\Program Files\\SomeOtherApp\\app.exe' }, ['drive-manager']), false);

  let triggered = false;
  const wd = startParentWatchdog({
    parentPid: 9999999,
    intervalMs: 500,
    onParentGone: () => { triggered = true; },
  });
  await new Promise(r => setTimeout(r, 700));
  wd.stop();
  assert.equal(triggered, true, 'watchdog must fire when parent PID is not alive');
});

test('V13 M1: pikpak-cli parses device login output and passes method=device through route', async () => {
  const parsed = parseDeviceLoginOutput('Open https://user.mypikpak.com/device and enter code: ABCD-1234');
  assert.equal(parsed.verification_url, 'https://user.mypikpak.com/device');
  assert.equal(parsed.device_code, 'ABCD-1234');

  let receivedMethod = null;
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const handled = await handlePikPakAuthRoutes(req, res, u.pathname, {
      localWriteAllowed: () => true,
      checkAuth: async () => ({ logged_in: false, account: null }),
      startLogin: async ({ method }) => {
        receivedMethod = method;
        return { ok: true, method, verification_url: 'https://user.mypikpak.com/device', device_code: 'WXYZ-9999' };
      },
    });
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/pikpak-auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'device' }),
    }).then(r => r.json());
    assert.equal(receivedMethod, 'device');
    assert.equal(res.device_code, 'WXYZ-9999');
  } finally {
    await new Promise(r => srv.close(r));
  }
});

test('V13 M2: studio-shell 8789 serves static public files (index.html, shell.js, shell.css, proxy-bridge.js)', async () => {
  const server = createStudioShellServer({ port: 0, host: '127.0.0.1' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const [idx, js, css, bridge] = await Promise.all([
      fetch(`${base}/`).then(r => r.text()),
      fetch(`${base}/shell.js`).then(r => r.text()),
      fetch(`${base}/shell.css`).then(r => r.text()),
      fetch(`${base}/proxy-bridge.js`).then(r => r.text()),
    ]);
    assert.match(idx, /src="\/shell\.js"/);
    assert.match(js, /studio-v2/);
    assert.match(js, /pendingDeepLinks/);
    assert.match(css, /\.stage/);
    assert.match(bridge, /XMLHttpRequest/);
    assert.match(bridge, /replaceState/);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});

test('V13 M3: task-monitor serves static UI, supports svc_8789..8793 logs, and filters user-resolved tasks', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v13-tm-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(root, 'runs', 'workspace-logs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'runs', 'workspace-logs', '8789.log'), '[UP] studio-shell ready\n', 'utf8');

  fs.mkdirSync(path.join(root, 'runs', 'twitter-match-current'), { recursive: true });
  fs.writeFileSync(path.join(root, 'runs', 'twitter-match-current', 'results.json'), JSON.stringify({
    tasks: [
      { task_id: 'TW-0001', stage: 'needs_review', task_name: 'Already Confirmed' },
      { task_id: 'TW-0002', stage: 'needs_review', task_name: 'Still Pending' },
    ],
  }));
  fs.mkdirSync(path.join(root, 'data', 'twitter-match', 'labels'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'twitter-match', 'labels', 'TW-0001.json'), JSON.stringify({
    task_id: 'TW-0001', label: 'correct', pending_label: false,
  }));

  const logRes = readLogTail(root, null, 'svc_8789', 20);
  assert.equal(logRes.exists, true);
  assert.match(logRes.lines[0], /studio-shell ready/);

  const pending = buildPendingReport(root);
  assert.equal(pending.global_pending.review_all.length, 1);
  assert.equal(pending.global_pending.review_all[0].task_id, 'TW-0002');

  const { server, address } = await startTaskMonitorServer({ root, port: 0, enableSystemProbes: false });
  try {
    const [html, appJs, css] = await Promise.all([
      fetch(`${address}/`).then(r => r.text()),
      fetch(`${address}/app.js`).then(r => r.text()),
      fetch(`${address}/style.css`).then(r => r.text()),
    ]);
    assert.match(html, /src="\/app\.js"/);
    assert.match(appJs, /svc_8789/);
    assert.match(css, /tone-info/);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});

test('V13 M4: drive-manager async sync-folder tracks progress and invalidates foldersCache', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v13-dm-sync-'));
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const db = openDriveState(dbPath);
  db.close();

  const backend = {
    async list(parentId = '') {
      if (!parentId) return { files: [{ id: 'd1', parent_id: '', name: 'My Pack', kind: 'drive#folder' }], next_page_token: '' };
      if (parentId === 'd1') return { files: [{ id: 'f1', parent_id: 'd1', name: 'clip.mp4', type: 'file', size: 12345 }], next_page_token: '' };
      return { files: [], next_page_token: '' };
    },
  };

  const server = await createDriveManagerServer({ root, dbPath, explorerDbPath: '', backend });
  try {
    const base = driveManagerAddress(server);
    const f1 = await fetch(`${base}/api/folders`).then(r => r.json());
    assert.equal(f1.folders.length, 0);

    const startRes = await fetch(`${base}/api/sync-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ prefix: 'My Pack', async: true }),
    });
    assert.equal(startRes.status, 202);
    const { job_id } = await startRes.json();
    assert.ok(job_id);

    let finalJob = null;
    for (let i = 0; i < 20; i += 1) {
      await new Promise(r => setTimeout(r, 80));
      const { job } = await fetch(`${base}/api/jobs/${job_id}`).then(r => r.json());
      if (job.status !== 'running') { finalJob = job; break; }
    }
    assert.equal(finalJob?.status, 'done');
    assert.equal(finalJob?.upserted_items, 2);

    const f2 = await fetch(`${base}/api/folders`).then(r => r.json());
    assert.equal(f2.folders.length, 1);
    assert.equal(f2.folders[0].path, 'My Pack');
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('V13.1: 8790 /api/results supports ETag/304 & gzip, and blocks cross-origin POSTs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v13-1-8790-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resultsFile = path.join(root, 'results.json');
  fs.writeFileSync(resultsFile, JSON.stringify({
    schema_version: 1,
    tasks: [{ task_id: 'TW-1001', stage: 'needs_review', candidates: [], best: null }],
  }));
  const server = await createMikeWorkbenchServer({ root, resultsFile });
  try {
    const base = mikeWorkbenchAddress(server);
    const res1 = await fetch(`${base}/api/results`, { headers: { 'accept-encoding': 'gzip' } });
    assert.equal(res1.status, 200);
    const etag = res1.headers.get('etag');
    assert.ok(etag, 'ETag header must be present');
    const data = await res1.json();
    assert.equal(data.tasks.length, 1);

    const res304 = await fetch(`${base}/api/results`, { headers: { 'if-none-match': etag } });
    assert.equal(res304.status, 304);

    // Cross-origin POST must be rejected with 403
    const csrfRes = await fetch(`${base}/api/ignore`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ task_id: 'TW-1001', ignored: true }),
    });
    assert.equal(csrfRes.status, 403);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
  }
});

test('V13.1: workspace-gc protects active DBs/labels and only plans stale artifacts', t => {
  assert.equal(isProtectedRelativePath('data/catalog.sqlite'), true);
  assert.equal(isProtectedRelativePath('data/drive-state.sqlite-wal'), true);
  assert.equal(isProtectedRelativePath('data/twitter-match/labels/TW-0001.json'), true);
  assert.equal(isProtectedRelativePath('runs/twitter-match-current/results.json'), true);
  assert.equal(isProtectedRelativePath('state/project.json'), true);
  assert.equal(isProtectedRelativePath('scratch/old-temp.log'), false);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v13-1-gc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scratch'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const oldScratch = path.join(root, 'scratch', 'stale.txt');
  const protectedDb = path.join(root, 'data', 'catalog.sqlite');
  fs.writeFileSync(oldScratch, 'stale data');
  fs.writeFileSync(protectedDb, 'db bytes');
  const past = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(oldScratch, past, past);
  fs.utimesSync(protectedDb, past, past);

  const plan = planWorkspaceGc({ root, maxAgeDays: 14 });
  assert.equal(plan.candidates.some(c => c.path === 'scratch/stale.txt'), true);
  assert.equal(plan.candidates.some(c => c.path.includes('catalog.sqlite')), false);
});
