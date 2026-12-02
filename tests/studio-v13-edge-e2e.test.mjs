import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EDGE_BIN = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function waitHealth(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        const data = await res.json();
        if (data?.ok) return true;
      }
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

test('V13 Full-Suite Real Edge CDP E2E: 8789 shell + 8790/8791/8792/8793 switching, zero overflow, dual themes, deep links, and standalone mode', async t => {
  if (!fs.existsSync(EDGE_BIN)) {
    t.skip('Microsoft Edge not installed');
    return;
  }

  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v13-e2e-'));
  const procs = [];
  const startSvc = (scriptRel, args) => {
    const child = spawn(process.execPath, [path.join(ROOT, scriptRel), ...args], {
      cwd: ROOT,
      stdio: 'ignore',
      windowsHide: true,
    });
    procs.push(child);
    return child;
  };

  let ws = null;
  let edge = null;
  try {
    startSvc('scripts/twitter-match-launch.mjs', ['--port', '8790', '--no-open', '--no-batch']);
    startSvc('apps/catalog-explorer/server.mjs', ['--port', '8791']);
    startSvc('apps/drive-manager/server.mjs', ['--port', '8792']);
    startSvc('scripts/task-monitor-server.mjs', ['--port', '8793', '--no-open']);
    startSvc('apps/studio-shell/server.mjs', ['--port', '8789']);

    const health = await Promise.all([8789, 8790, 8791, 8792, 8793].map(async p => [p, await waitHealth(p)]));
    for (const [port, ok] of health) {
      assert.equal(ok, true, `Service ${port} failed to pass /api/health`);
    }

    const cdpPort = 9358;
    edge = spawn(EDGE_BIN, [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${tmpProfile}`,
      '--window-size=1920,1080',
      'http://127.0.0.1:8789/',
    ], { stdio: 'ignore' });

    let target = null;
    for (let i = 0; i < 30; i += 1) {
      await new Promise(r => setTimeout(r, 300));
      try {
        const list = await fetch(`http://127.0.0.1:${cdpPort}/json`).then(r => r.json());
        target = list.find(x => x.type === 'page' && x.url.includes('8789'));
        if (target?.webSocketDebuggerUrl) break;
      } catch { /* retry */ }
    }
    assert.ok(target?.webSocketDebuggerUrl, 'Could not connect to Edge CDP');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let msgId = 1;
    const pending = new Map();
    const jsExceptions = [];
    const consoleErrors = [];
    const networkErrors = [];
    ws.onmessage = ev => {
      const d = JSON.parse(ev.data);
      if (d.id && pending.has(d.id)) {
        pending.get(d.id)(d);
        pending.delete(d.id);
      }
      if (d.method === 'Runtime.exceptionThrown') {
        jsExceptions.push(d.params?.exceptionDetails?.text || 'exception');
      }
      if (d.method === 'Log.entryAdded' && d.params?.entry?.level === 'error') {
        consoleErrors.push(d.params.entry.text || 'console error');
      }
      if (d.method === 'Network.responseReceived') {
        const resp = d.params?.response;
        if (resp && resp.status >= 400 && String(resp.url || '').startsWith('http://127.0.0.1:')) {
          networkErrors.push(`${resp.status} ${resp.url}`);
        }
      }
    };

    const cdp = (method, params = {}) => new Promise(res => {
      const id = msgId++;
      pending.set(id, res);
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async expr => {
      const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) {
        throw new Error(`Eval exception: ${r.result.exceptionDetails.text}`);
      }
      return r.result?.result?.value;
    };

    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Log.enable');
    await cdp('Network.enable');
    await new Promise(r => setTimeout(r, 1500));

    // 1. Switch across all 4 apps and verify 3 viewports have ZERO horizontal overflow
    for (const port of [8790, 8791, 8792, 8793]) {
      await evalJs(`window.postMessage({ proto: 'studio-v2', type: 'nav:switch', payload: { port: ${port} } }, location.origin)`);
      await new Promise(r => setTimeout(r, 1300));
      for (const [w, h] of [[1920, 1080], [1280, 720], [960, 720]]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
        await new Promise(r => setTimeout(r, 180));
        const metrics = await evalJs(`(() => {
          const f = document.getElementById('studio-frame-${port}');
          const doc = f?.contentDocument;
          if (!doc) return { err: 'no doc' };
          const tb = doc.querySelector('.v7-topbar');
          return {
            docOv: doc.documentElement.scrollWidth - f.clientWidth,
            tbOv: tb ? tb.scrollWidth - tb.clientWidth : 0,
            tbH: tb ? Math.round(tb.getBoundingClientRect().height) : 0,
          };
        })()`);
        assert.equal(metrics.err, undefined, `Frame ${port} failed to load`);
        assert.ok(metrics.docOv <= 2, `Port ${port} at ${w}x${h} has document overflow: ${metrics.docOv}px`);
        assert.ok(metrics.tbOv <= 2, `Port ${port} at ${w}x${h} has topbar overflow: ${metrics.tbOv}px`);
        assert.ok(metrics.tbH <= 60, `Port ${port} at ${w}x${h} topbar wrapped: ${metrics.tbH}px`);
      }
    }

    // Restore 1920x1080
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 200));

    // 2. Verify 8793 KPI color integrity (auto_accept != needs_review, blocked != white, 35B != white)
    const kpiColors = await evalJs(`(() => {
      const doc = document.getElementById('studio-frame-8793')?.contentDocument;
      if (!doc) return [];
      return [...doc.querySelectorAll('#resultsKpis .k-num')].map(el => getComputedStyle(el).color);
    })()`);
    if (kpiColors.length >= 5) {
      assert.notEqual(kpiColors[0], kpiColors[1], '8793 auto_accept and needs_review colors must be distinct');
      assert.notEqual(kpiColors[2], 'rgb(245, 245, 247)', '8793 blocked KPI must use error color, not default white');
      assert.notEqual(kpiColors[4], 'rgb(245, 245, 247)', '8793 35B KPI must use purple color, not default white');
    }

    // 3. Verify 8792 CLI auth pill renders
    const dmAuthText = await evalJs(`document.getElementById('studio-frame-8792')?.contentDocument?.getElementById('dmAuthPill')?.textContent || ''`);
    assert.ok(dmAuthText.includes('CLI'), `8792 CLI auth pill must render, got: ${dmAuthText}`);

    // 4. Verify dual-theme sync across all 4 iframes
    await evalJs(`document.getElementById('studio-frame-8790')?.contentDocument?.getElementById('themeBtn')?.click()`);
    await new Promise(r => setTimeout(r, 400));
    const themesAfterToggle = await evalJs(`[8790,8791,8792,8793].map(p => document.getElementById('studio-frame-' + p)?.contentDocument?.documentElement?.dataset?.theme)`);
    assert.equal(new Set(themesAfterToggle).size, 1, `All 4 iframes must sync theme, got: ${JSON.stringify(themesAfterToggle)}`);
    // Toggle back to restore original theme
    await evalJs(`document.getElementById('studio-frame-8790')?.contentDocument?.getElementById('themeBtn')?.click()`);
    await new Promise(r => setTimeout(r, 300));

    // 5. Verify 8793 -> 8790 deep-link + return breadcrumb
    await evalJs(`window.postMessage({ proto: 'studio-v2', type: 'nav:switch', payload: { port: 8790, url: 'http://127.0.0.1:8790/?task=TW-0007', fromContext: { port: 8793, label: '返回 8793 任务监视' } } }, location.origin)`);
    await new Promise(r => setTimeout(r, 600));
    const crumbVisible = await evalJs(`(() => {
      const btn = document.getElementById('studio-frame-8790')?.contentDocument?.getElementById('v12ReturnCrumb');
      return Boolean(btn && !btn.hidden && btn.textContent.includes('8793'));
    })()`);
    assert.equal(crumbVisible, true, 'Return breadcrumb must appear on cross-app deep link');

    // 5b. Open 8791 scene detail modal inside 8789 shell and verify ZERO broken images & ZERO 404s
    await evalJs(`window.postMessage({ proto: 'studio-v2', type: 'nav:switch', payload: { port: 8791 } }, location.origin)`);
    await new Promise(r => setTimeout(r, 800));
    const modalCheck = await evalJs(`(async () => {
      const doc = document.getElementById('studio-frame-8791')?.contentDocument;
      if (!doc) return { err: 'no 8791 doc' };
      const card = doc.querySelector('.card');
      if (!card) return { err: 'no card' };
      card.click();
      await new Promise(r => setTimeout(r, 900));
      const modal = doc.getElementById('sceneModal') || doc.querySelector('.modal.open, dialog[open]');
      const imgs = [...doc.querySelectorAll('img')].filter(im => Boolean(im.getAttribute('src')));
      const broken = imgs.filter(im => im.complete && im.naturalWidth === 0).map(im => im.getAttribute('src'));
      return { opened: Boolean(modal), totalImgs: imgs.length, brokenCount: broken.length, broken: broken.slice(0, 5) };
    })()`);
    assert.equal(modalCheck.err, undefined, `8791 modal check error: ${modalCheck.err}`);
    assert.equal(modalCheck.brokenCount, 0, `8791 modal produced broken images: ${JSON.stringify(modalCheck.broken)}`);

    // 5c. Verify 8790 /api/results warm latency (< 500ms), gzip compression, and ETag/304
    await fetch('http://127.0.0.1:8790/api/results'); // ensure warm
    const t0 = performance.now();
    const warmRes = await fetch('http://127.0.0.1:8789/proxy/8790/api/results', { headers: { 'accept-encoding': 'gzip' } });
    await warmRes.arrayBuffer();
    const warmMs = Math.round(performance.now() - t0);
    assert.equal(warmRes.status, 200);
    assert.ok(warmMs < 500, `8790 /api/results warm latency too slow: ${warmMs}ms`);
    const etag = warmRes.headers.get('etag');
    assert.ok(etag, '8790 /api/results must return ETag');
    const notMod = await fetch('http://127.0.0.1:8789/proxy/8790/api/results', { headers: { 'if-none-match': etag } });
    assert.equal(notMod.status, 304, '8790 /api/results must honor If-None-Match with 304');

    // 6. Verify 0 JS exceptions, 0 console errors, and 0 local HTTP 4xx/5xx errors
    assert.deepEqual(jsExceptions, [], `Unexpected JS exceptions: ${JSON.stringify(jsExceptions)}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${JSON.stringify(consoleErrors)}`);
    assert.deepEqual(networkErrors, [], `Unexpected local HTTP 4xx/5xx responses: ${JSON.stringify(networkErrors)}`);

    // 7. Verify standalone direct access to 8793 without shell
    const directRes = await fetch('http://127.0.0.1:8793/');
    assert.equal(directRes.status, 200);
    const directHtml = await directRes.text();
    assert.match(directHtml, /任务与资源监视工作台/);
  } finally {
    try { ws?.close(); } catch {}
    try { edge?.kill(); } catch {}
    for (const p of procs) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          p.kill('SIGTERM');
        }
      } catch {}
    }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }
});
