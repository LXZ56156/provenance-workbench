import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDriveManagerServer, driveManagerAddress } from '../apps/drive-manager/server.mjs';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from '../scripts/lib/mike-workbench.mjs';
import { openDriveState, setMeta, upsertCloudFile, upsertSceneCloud } from '../scripts/lib/drive-state.mjs';
import { syncLiveCloudTree } from '../scripts/cloud-autopilot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMemoryBackend(initialTree) {
  const nodes = new Map(initialTree.map(n => [n.id, { ...n }]));
  return {
    async list(parentId = '') {
      const files = [...nodes.values()].filter(n => String(n.parent_id || '') === String(parentId || ''));
      return { files, next_page_token: '' };
    },
    async getRaw(id) {
      const item = nodes.get(id);
      if (!item) throw new Error(`FILE_NOT_FOUND:${id}`);
      return { file: { ...item } };
    },
    async moveMany(ids, toParentId) {
      for (const id of ids) {
        const item = nodes.get(id);
        if (!item) throw new Error(`FILE_NOT_FOUND:${id}`);
        item.parent_id = toParentId;
      }
      return { ok: true };
    },
    async mkdir(name, parentId = '') {
      const id = `dir_${name}_${nodes.size + 1}`;
      const folder = { id, parent_id: parentId || '', name, kind: 'drive#folder', size: 0 };
      nodes.set(id, folder);
      return { file: folder };
    },
    _nodes: nodes,
  };
}

test('V7: syncLiveCloudTree reconciles disappeared files inside scanned delta roots as trashed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const db = openDriveState(dbPath);
  upsertCloudFile(db, {
    file_id: 'f-gone', parent_id: 'd-mp', name: 'gone.mp4', path: 'My Pack/gone.mp4', size: 1000,
  });
  upsertCloudFile(db, {
    file_id: 'f-stay', parent_id: 'd-mp', name: 'stay.mp4', path: 'My Pack/stay.mp4', size: 2000,
  });
  upsertCloudFile(db, {
    file_id: 'f-other', parent_id: 'd-act', name: 'actress.mp4', path: 'Actress/Jane/actress.mp4', size: 3000,
  });

  const backend = makeMemoryBackend([
    { id: 'd-mp', parent_id: '', name: 'My Pack', kind: 'drive#folder' },
    { id: 'f-stay', parent_id: 'd-mp', name: 'stay.mp4', type: 'file', size: 2000 },
  ]);

  const res = await syncLiveCloudTree(backend, db, { mode: 'delta' });
  assert.equal(res.reconciledMissing, 1);
  assert.equal(db.prepare('SELECT trashed FROM cloud_files WHERE file_id = ?').get('f-gone').trashed, 1);
  assert.equal(db.prepare('SELECT trashed FROM cloud_files WHERE file_id = ?').get('f-stay').trashed, 0);
  // Untraversed root Actress/ must remain untouched in delta mode
  assert.equal(db.prepare('SELECT trashed FROM cloud_files WHERE file_id = ?').get('f-other').trashed, 0);
  db.close();
});

test('V7: 8792 browse supports >3000 records, bidirectional sort, organize total/truncated, and shared UI kit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-8792-'));
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const db = openDriveState(dbPath);
  for (let i = 0; i < 3010; i += 1) {
    upsertCloudFile(db, {
      file_id: `f-${i}`,
      parent_id: 'd-act',
      name: `TrueAnal - Scene ${String(i).padStart(4, '0')} - Eva - 2026-01-01 - 1080p.mp4`,
      path: `Actress/Eva/TrueAnal - Scene ${String(i).padStart(4, '0')} - Eva - 2026-01-01 - 1080p.mp4`,
      size: 10_000 + i,
      height: i % 2 === 0 ? 1080 : 720,
    });
  }
  upsertCloudFile(db, {
    file_id: 'f-unstd-tail',
    parent_id: 'd-mp',
    name: 'ZZZ_unstandardized_clip.mp4',
    path: 'My Pack/ZZZ_unstandardized_clip.mp4',
    size: 500,
    height: 480,
  });
  db.close();

  const server = await createDriveManagerServer({ root, dbPath, explorerDbPath: '' });
  try {
    const base = driveManagerAddress(server);
    const unstdRes = await fetch(`${base}/api/browse?only_unstd=1`).then(r => r.json());
    assert.equal(unstdRes.ok, true);
    assert.ok(unstdRes.items.some(it => it.file_id === 'f-unstd-tail'), 'only_unstd must find items beyond 3000 rows');

    const nameDesc = await fetch(`${base}/api/browse?sort=name_desc&page_size=10`).then(r => r.json());
    assert.equal(nameDesc.items[0].file_id, 'f-unstd-tail');

    const heightAsc = await fetch(`${base}/api/browse?sort=height_asc&page_size=10`).then(r => r.json());
    assert.equal(heightAsc.items[0].height, 480);

    const orgPrev = await fetch(`${base}/api/organize/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prefix: 'My Pack' }),
    }).then(r => r.json());
    assert.equal(orgPrev.total, 1);
    assert.equal(orgPrev.truncated, false);

    const uiCss = await fetch(`${base}/shared/ui-kit.css`);
    const uiJs = await fetch(`${base}/shared/ui-kit.js`);
    assert.equal(uiCss.status, 200);
    assert.equal(uiJs.status, 200);
    const svcStatus = await fetch(`${base}/api/services-status`).then(r => r.json());
    assert.equal(svcStatus.ok, true);
    assert.ok('8790' in svcStatus.services && '8791' in svcStatus.services && '8792' in svcStatus.services);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('V7: 8790 serves shared UI kit, topbar, note chips and preserves inline script extraction', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-8790-'));
  const resultsFile = path.join(root, 'runs/twitter-match-current/results.json');
  fs.mkdirSync(path.dirname(resultsFile), { recursive: true });
  fs.writeFileSync(resultsFile, JSON.stringify({ schema_version: 1, run_id: 'r1', tasks: [] }));

  const server = await createMikeWorkbenchServer({
    root,
    resultsFile,
    labelsDir: 'data/twitter-match/labels',
    enableRunControls: true,
    port: 0,
  });
  try {
    const base = mikeWorkbenchAddress(server);
    const html = await fetch(`${base}/`).then(r => r.text());
    assert.match(html, /href="\/shared\/ui-kit\.css"/);
    assert.match(html, /class="v7-topbar"/);
    assert.match(html, /id="themeBtn"/);
    assert.match(html, /id="searchClear"/);
    assert.match(html, /data-hot-combo/);
    assert.match(html, /data-note-insert/);
    assert.equal((await fetch(`${base}/shared/ui-kit.css`)).status, 200);
    assert.equal((await fetch(`${base}/shared/ui-kit.js`)).status, 200);
    const svc = await fetch(`${base}/api/services-status`).then(r => r.json());
    assert.equal(svc.ok, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('V7: 8791 fixes openScene/satisfied bugs, serves shared UI kit, and auto-reloads drive-state updates', async () => {
  const js = fs.readFileSync(path.join(ROOT, 'apps/catalog-explorer/public/app.js'), 'utf8');
  assert.equal(js.includes('openDetail('), false, 'openDetail must be replaced by openScene');
  assert.ok(js.includes("statusLabels = { active: '巡检中', queued: '已入列', satisfied: '已满足'"), 'satisfied status must be localized');
  assert.ok(js.includes('openGalleryLightbox'), 'gallery lightbox must be implemented');
  assert.ok(js.includes('copyCanonicalTitle'), 'copy canonical title must be implemented');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-8791-'));
  const driveDbPath = path.join(tmpDir, 'drive-state.sqlite');
  const ddb = openDriveState(driveDbPath);
  upsertCloudFile(ddb, {
    file_id: 'F_V7_1',
    parent_id: 'P_V7',
    name: 'TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
    path: 'Actress/Jane Doe/TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
    size: 2_000_000_000,
    height: 1080,
  });
  upsertSceneCloud(ddb, {
    scene_id: 'trueanal:033179bc818273be',
    file_id: 'F_V7_1',
    tier: 'complete',
    score: 120,
    evidence: { coverage: 1.0 },
    source: 'index',
  });
  ddb.close();

  const port = 8897;
  const server = spawn(process.execPath, ['apps/catalog-explorer/server.mjs', '--port', String(port)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PIKPAK_DRIVE_STATE: driveDbPath, PIKPAK_POLLER_INTERVAL_MS: '0' },
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('8791 start timeout')), 12000);
      let buf = '';
      server.stdout.on('data', chunk => {
        buf += String(chunk);
        if (buf.includes(`127.0.0.1:${port}`)) { clearTimeout(timer); resolve(); }
      });
      server.on('exit', c => { clearTimeout(timer); reject(new Error(`8791 exited ${c}`)); });
    });

    const health1 = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json());
    assert.equal(health1.cloud_links.scenes_matched, 1);
    assert.ok(health1.counts.mike_scenes > 5000);

    // Simulate 8792 trashing F_V7_1 and bumping cloud_links_updated_at
    const ddb2 = openDriveState(driveDbPath);
    ddb2.prepare('UPDATE cloud_files SET trashed = 1 WHERE file_id = ?').run('F_V7_1');
    setMeta(ddb2, 'cloud_links_updated_at', new Date().toISOString());
    ddb2.close();

    const health2 = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.json());
    assert.equal(health2.cloud_links.scenes_matched, 0, '8791 must auto-reload cloudByScene when drive-state meta stamp updates');

    assert.equal((await fetch(`http://127.0.0.1:${port}/shared/ui-kit.css`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/services-status`)).status, 200);
    const prefs = await fetch(`http://127.0.0.1:${port}/api/ui-prefs`).then(r => r.json());
    assert.equal(prefs.ok, true);
    assert.ok(prefs.theme === 'dark' || prefs.theme === 'light');
  } finally {
    await new Promise(resolve => {
      server.once('exit', resolve);
      server.kill();
      setTimeout(resolve, 1500).unref();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V8: cross-app /api/ui-prefs sync, 8792 dedup undo dismiss, and shared SVG + Ctrl+K kit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v8-prefs-'));
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const db = openDriveState(dbPath);
  db.prepare(`INSERT INTO dedup_groups (group_id, level, key_hash, status, reclaimable_bytes, evidence_json, updated_at)
    VALUES ('g-undo-1', 'L1', 'k1', 'open', 1024, '{}', ?)`).run(new Date().toISOString());
  db.close();

  const server = await createDriveManagerServer({ root, dbPath, explorerDbPath: '' });
  try {
    const base = driveManagerAddress(server);
    const setRes = await fetch(`${base}/api/ui-prefs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    }).then(r => r.json());
    assert.equal(setRes.ok, true);
    assert.equal(setRes.theme, 'light');
    const getRes = await fetch(`${base}/api/ui-prefs`).then(r => r.json());
    assert.equal(getRes.theme, 'light');

    const d1 = await fetch(`${base}/api/dedup/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ group_id: 'g-undo-1' }),
    }).then(r => r.json());
    assert.equal(d1.status, 'dismissed');

    const d2 = await fetch(`${base}/api/dedup/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ group_id: 'g-undo-1', status: 'open' }),
    }).then(r => r.json());
    assert.equal(d2.status, 'open');

    const kitJs = await (await fetch(`${base}/shared/ui-kit.js`)).text();
    assert.ok(kitJs.includes('mountCommandPalette'), 'shared UI kit must expose Ctrl+K command palette');
    assert.ok(kitJs.includes('ICON_PATHS'), 'shared UI kit must provide built-in SVG icon system');
  } finally {
    server.closeAllConnections?.();
    await new Promise(r => server.close(r));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
