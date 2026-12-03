import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDriveState, upsertCloudFile, upsertSceneCloud } from '../scripts/lib/drive-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8895;

function waitForServer(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    let buffer = '';
    const onData = chunk => {
      buffer += String(chunk);
      const match = buffer.match(/"url":\s*"(http:\/\/127\.0\.0\.1:\d+)"/);
      if (match) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve(match[1]);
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

test('8791 server V5 endpoints: drive-state backend, sync-status, watch subscriptions & UI controls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-v5-test-'));
  const driveDbPath = path.join(tmpDir, 'drive-state.sqlite');
  const ddb = openDriveState(driveDbPath);
  upsertCloudFile(ddb, {
    file_id: 'F_DEMO_1',
    parent_id: 'P_DEMO',
    name: 'TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
    path: 'Actress/Jane Doe/TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
    size: 2_000_000_000,
    duration: 1800,
    width: 1920,
    height: 1080,
  });
  upsertSceneCloud(ddb, {
    scene_id: 'trueanal:033179bc818273be',
    file_id: 'F_DEMO_1',
    tier: 'complete',
    score: 120,
    evidence: { coverage: 1.0 },
    source: 'index',
  });
  ddb.close();

  const server = spawn(process.execPath, ['apps/catalog-explorer/server.mjs', '--port', String(PORT)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      PIKPAK_DRIVE_STATE: driveDbPath,
      PIKPAK_POLLER_INTERVAL_MS: '0',
    },
  });

  try {
    await waitForServer(server);

    const health = await fetch(`http://127.0.0.1:${PORT}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.cloud_links.backend, 'drive-state.sqlite');
    assert.equal(health.cloud_links.scenes_matched, 1);
    assert.equal(health.sync.status, 'idle');

    const syncStatus = await fetch(`http://127.0.0.1:${PORT}/api/catalog/sync-status`).then(r => r.json());
    assert.equal(syncStatus.status, 'idle');

    const addWatch = await fetch(`http://127.0.0.1:${PORT}/api/cloud/watch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: `http://127.0.0.1:${PORT}`,
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ scene_id: 'trueanal:033179bc818273be', min_height: 2160, mode: 'upgrade', action: 'add' }),
    }).then(r => r.json());
    assert.equal(addWatch.ok, true);
    assert.equal(addWatch.subscription.min_height, 2160);
    assert.equal(addWatch.subscription.status, 'active');

    const watchList = await fetch(`http://127.0.0.1:${PORT}/api/cloud/watch`).then(r => r.json());
    assert.equal(watchList.items.length, 1);
    assert.ok('scene_title' in watchList.items[0]);
    assert.equal(watchList.items[0].cloud?.file_id, 'F_DEMO_1');

    const completeOnly = await fetch(`http://127.0.0.1:${PORT}/api/search?cloud_state=complete&page_size=5`).then(r => r.json());
    assert.equal(completeOnly.total, 1);
    assert.equal(completeOnly.items[0].id, 'trueanal:033179bc818273be');

    const missingOnly = await fetch(`http://127.0.0.1:${PORT}/api/search?cloud_state=missing&page_size=5`).then(r => r.json());
    assert.ok(missingOnly.total > 100);
    assert.ok(missingOnly.items.every(item => !item.cloud));

    const html = await fetch(`http://127.0.0.1:${PORT}/`).then(r => r.text());
    assert.ok(html.includes('syncStatusPill'));
    assert.ok(html.includes('syncBtn'));
    assert.ok(html.includes('id="cloudState"'));
    assert.ok(html.includes('data-view="watch"'));
    assert.ok(html.includes('id="syncPopover"'));
  } finally {
    await new Promise(resolve => {
      server.once('exit', resolve);
      server.kill();
      setTimeout(resolve, 1500).unref();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveSingleVideoInFolder picks main video inside wrapper folder and skips sample files', async () => {
  const { resolveSingleVideoInFolder } = await import('../scripts/lib/cloud-collection.mjs');
  const fakeDownloads = {
    async list(folderId) {
      if (folderId === 'DIR_ROOT') {
        return {
          files: [
            { id: 'SUB_1', name: 'Subs', type: 'folder', kind: 'drive#folder' },
            { id: 'VID_SAMPLE', name: 'sample-clip.mp4', size: 80 * 1024 ** 2 },
            { id: 'VID_MAIN', name: 'allanal.26.11.28.1080p.mp4', size: 2218545984 },
          ],
          next_page_token: '',
        };
      }
      return { files: [], next_page_token: '' };
    },
  };
  const picked = await resolveSingleVideoInFolder(fakeDownloads, 'DIR_ROOT');
  assert.equal(picked?.id, 'VID_MAIN');
});
