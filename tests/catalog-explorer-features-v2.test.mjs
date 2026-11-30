import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8798;

test('frontend contains search history and immediate play elements', () => {
  const html = fs.readFileSync(path.join(ROOT, 'apps/catalog-explorer/public/index.html'), 'utf8');
  assert.ok(html.includes('id="searchHistory"'), 'HTML must contain #searchHistory container');
  assert.ok(html.includes('id="searchHistoryList"'), 'HTML must contain #searchHistoryList');
  assert.ok(html.includes('id="historyClearAll"'), 'HTML must contain #historyClearAll button');

  const css = fs.readFileSync(path.join(ROOT, 'apps/catalog-explorer/public/style.css'), 'utf8');
  assert.ok(css.includes('.search-history'), 'CSS must define .search-history');
  assert.ok(css.includes('.cloud-task.ready'), 'CSS must define .cloud-task.ready');
  assert.ok(css.includes('.cloud-task-header'), 'CSS must define .cloud-task-header');
  assert.ok(css.includes('.mini-btn'), 'CSS must define .mini-btn');

  const js = fs.readFileSync(path.join(ROOT, 'apps/catalog-explorer/public/app.js'), 'utf8');
  assert.ok(js.includes('catalog-explorer-search-history'), 'app.js must use search history localStorage key');
  assert.ok(js.includes('saveSearchQuery'), 'app.js must implement saveSearchQuery');
  assert.ok(js.includes('playScene'), 'app.js must implement playScene');
  assert.ok(js.includes('cloudTaskRefresh'), 'app.js must support cloudTaskRefresh');
  assert.ok(js.includes('cloudTaskPlay'), 'app.js must support cloudTaskPlay');
});

test('launcher starts server non-blocking with --auto-sync and server integrates fetch + refresh + reload', () => {
  const launcher = fs.readFileSync(path.join(ROOT, 'scripts/catalog-explorer-launch.mjs'), 'utf8');
  assert.ok(launcher.includes('--auto-sync'), 'launcher must pass --auto-sync for non-blocking startup sync');
  assert.ok(launcher.includes('refresh-catalog-explorer.mjs'), 'launcher must keep fallback initial index build');
  const server = fs.readFileSync(path.join(ROOT, 'apps/catalog-explorer/server.mjs'), 'utf8');
  assert.ok(server.includes('fetch_latest_scenes.py'), 'server must execute fetch_latest_scenes.py');
  assert.ok(server.includes('refresh-catalog-explorer.mjs'), 'server must execute refresh-catalog-explorer.mjs');
  assert.ok(server.includes('reloadExplorerDb'), 'server must hot-reload explorer.sqlite');
});

test('server API supports force refresh and catalog sync-latest endpoint', async (t) => {
  const serverProc = spawn(process.execPath, [
    path.join(ROOT, 'apps/catalog-explorer/server.mjs'),
    '--port', String(PORT),
    '--host', '127.0.0.1',
  ], { cwd: ROOT, stdio: 'pipe' });

  t.after(() => {
    serverProc.kill();
  });

  // 等待服务监听
  await new Promise((resolve) => setTimeout(resolve, 800));

  function request(pathName, options = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: PORT,
        path: pathName,
        method: options.method || 'GET',
        headers: {
          accept: 'application/json',
          'origin': `http://127.0.0.1:${PORT}`,
          'sec-fetch-site': 'same-origin',
          ...(options.headers || {}),
        },
      }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = body; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (options.body) req.write(JSON.stringify(options.body));
      req.end();
    });
  }

  // 1. health 检查
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  // 2. task API 支持 force=1
  const taskRes = await request('/api/cloud/task?scene_id=nonexistent&force=1');
  assert.equal(taskRes.status, 404, 'returns 404 for nonexistent scene but accepts force=1');

  // 3. 校验同源防护
  const crossOrigin = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: '/api/catalog/sync-latest',
      method: 'POST',
      headers: { origin: 'http://malicious.com' },
    }, (res) => resolve({ status: res.statusCode }));
    req.on('error', reject);
    req.end();
  });
  assert.equal(crossOrigin.status, 403, 'cross-origin POST must be blocked');
});
