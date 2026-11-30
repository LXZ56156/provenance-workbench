import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD = path.join(ROOT, 'data/catalog-explorer/cloud-links.sqlite');
const PORT = 8892;
let server;
let startupMs = 0;

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    let buffer = '';
    const onData = chunk => {
      buffer += String(chunk);
      const match = buffer.match(/"url":\s*"(http:\/\/127\.0\.0\.1:\d+)"/);
      if (match) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve({ url: match[1], elapsed_ms: Date.now() - started });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', chunk => { buffer += String(chunk); });
    child.on('exit', code => {
      clearTimeout(timer);
      reject(new Error(`server exited early with ${code}: ${buffer}`));
    });
  });
}

test.before(async () => {
  server = spawn(process.execPath, ['apps/catalog-explorer/server.mjs', '--port', String(PORT)], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const started = await waitForServer(server);
  startupMs = started.elapsed_ms;
});
test.after(() => {
  if (server && !server.killed) server.kill();
});

async function get(pathname) {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

async function post(pathname, payload, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${PORT}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

function cloudRows(tier, limit = 30) {
  const db = new DatabaseSync(CLOUD, { readOnly: true });
  try {
    return db.prepare(`SELECT sc.scene_id, sc.tier, sc.evidence_json, f.file_id, f.name
      FROM scene_cloud sc JOIN cloud_files f ON f.file_id = sc.file_id
      WHERE sc.tier = ? ORDER BY sc.score DESC LIMIT ?`).all(tier, limit)
      .map(row => ({ ...row, evidence: JSON.parse(row.evidence_json) }));
  } finally {
    db.close();
  }
}

function hasCloudData(t) {
  if (fs.existsSync(CLOUD)) return true;
  t.skip('run node scripts/build-cloud-links.mjs first');
  return false;
}

test('server starts with the cloud index in under five seconds', async () => {
  assert.ok(startupMs > 0 && startupMs < 5000, `startup took ${startupMs}ms`);
  const { status, body } = await get('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.cloud_links);
  if (fs.existsSync(CLOUD)) {
    assert.ok(body.cloud_links.scenes_matched > 0);
    assert.match(body.cloud_links.snapshot_at, /^\d{4}-\d{2}-\d{2}T/);
  }
});

test('scene detail injects tier, file metadata and evidence', async t => {
  if (!hasCloudData(t)) return;
  const [sample] = cloudRows('complete', 1);
  assert.ok(sample, 'need at least one complete match');
  const { status, body } = await get(`/api/scene?id=${encodeURIComponent(sample.scene_id)}`);
  assert.equal(status, 200);
  assert.equal(body.cloud.tier, 'complete');
  assert.equal(body.cloud.file_id, sample.file_id);
  assert.equal(body.cloud.file.name, sample.name);
  assert.ok(body.cloud.file.path);
  assert.ok(body.cloud.evidence.coverage >= 0.85);
});

test('search cards carry the cloud field', async () => {
  const { status, body } = await get('/api/search?scope=mike&page_size=5');
  assert.equal(status, 200);
  for (const item of body.items) assert.ok('cloud' in item, `${item.id} missing cloud`);
});

test('cloud status returns the batch and rejects more than 100 ids', async t => {
  if (!hasCloudData(t)) return;
  const complete = cloudRows('complete', 1)[0];
  const clip = cloudRows('clip', 1)[0];
  const ids = [complete.scene_id, clip?.scene_id || 'missing:clip', 'missing:scene'];
  const { status, body } = await get(`/api/cloud/status?ids=${encodeURIComponent(ids.join(','))}`);
  assert.equal(status, 200);
  assert.equal(body.items.length, 3);
  assert.equal(body.items[0].cloud.tier, 'complete');
  assert.equal(body.items[2].cloud, null);
  const tooMany = await get(`/api/cloud/status?ids=${encodeURIComponent(Array.from({ length: 101 }, (_, i) => `id${i}`).join(','))}`);
  assert.equal(tooMany.status, 400);
});

test('complete tier keeps its structural guarantees', async t => {
  if (!hasCloudData(t)) return;
  const rows = cloudRows('complete', 30);
  assert.ok(rows.length >= 20, `only ${rows.length} complete rows sampled`);
  for (const row of rows) {
    const evidence = row.evidence;
    assert.ok(evidence.coverage >= 0.85, `${row.scene_id} coverage ${evidence.coverage}`);
    const strong = (evidence.actor_hits?.length ? 1 : 0) + (evidence.studio_hit ? 1 : 0)
      + (evidence.date_delta_days != null && evidence.date_delta_days <= 1 ? 1 : 0);
    assert.ok(strong >= 2, `${row.scene_id} has only ${strong} strong signals`);
    if (evidence.scene_duration) {
      assert.ok(evidence.cloud_duration > 0, `${row.scene_id} complete without duration`);
      assert.ok(Math.abs(evidence.cloud_duration - evidence.scene_duration) <= 120,
        `${row.scene_id} duration delta ${evidence.cloud_duration - evidence.scene_duration}`);
    } else {
      assert.ok(evidence.cloud_duration >= 900, `${row.scene_id} unknown scene runtime needs >= 900s`);
    }
  }
});

test('clip matches are never reported as complete', async t => {
  if (!hasCloudData(t)) return;
  const rows = cloudRows('clip', 10);
  assert.ok(rows.length > 0, 'need at least one clip match');
  for (const row of rows) {
    assert.equal(row.tier, 'clip');
    assert.ok(['below_70_percent', 'scene_runtime_unknown_cloud_lt_600s'].includes(row.evidence.duration_reason));
    if (row.evidence.scene_duration) {
      assert.ok(row.evidence.cloud_duration < row.evidence.scene_duration * 0.7);
    } else {
      assert.ok(row.evidence.cloud_duration > 0 && row.evidence.cloud_duration < 600);
    }
  }
});

test('verify endpoint only accepts local same-origin JSON requests', async () => {
  const blocked = await post('/api/cloud/verify', { scene_id: 'x' }, { origin: 'https://evil.example' });
  assert.equal(blocked.status, 403);
  const noOrigin = await post('/api/cloud/verify', { scene_id: 'x' });
  assert.equal(noOrigin.status, 403);
  const invalidResponse = await fetch(`http://127.0.0.1:${PORT}/api/cloud/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${PORT}`, 'sec-fetch-site': 'same-origin' },
    body: '{',
  });
  assert.equal(invalidResponse.status, 400);
  const unmatched = await post('/api/cloud/verify', { scene_id: 'missing:scene' }, {
    origin: `http://127.0.0.1:${PORT}`, 'sec-fetch-site': 'same-origin',
  });
  assert.equal(unmatched.status, 404);
});
