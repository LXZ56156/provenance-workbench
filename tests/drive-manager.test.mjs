import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createDriveManagerServer, driveManagerAddress } from '../apps/drive-manager/server.mjs';
import { openDriveState, upsertCloudFile } from '../scripts/lib/drive-state.mjs';

function makeTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-mgr-'));
  return dir;
}

async function stopServerAndClean(server, root) {
  if (server) {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
  if (root) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

function makeMemoryBackend(initialTree) {
  const nodes = new Map(initialTree.map(n => [n.id, { ...n }]));
  let seq = 1;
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
    async mkdir(name, parentId = '') {
      const id = `dir_${seq++}`;
      const folder = { id, parent_id: parentId || '', name, kind: 'drive#folder', size: 0 };
      nodes.set(id, folder);
      return { file: folder };
    },
    async rename(id, newName) {
      const item = nodes.get(id);
      if (!item) throw new Error(`FILE_NOT_FOUND:${id}`);
      item.name = newName;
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
    async remove(id) {
      if (!nodes.has(id)) throw new Error(`FILE_NOT_FOUND:${id}`);
      nodes.delete(id);
      return { ok: true };
    },
    _nodes: nodes,
  };
}

test('Drive Manager 8792 serves UI, overview, browse filters, cross-links and PotPlayer playback without leaking play URLs', async t => {
  const root = makeTempRoot(t);
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const db = openDriveState(dbPath);
  upsertCloudFile(db, {
    file_id: 'f-keep', parent_id: 'd-act', name: 'TrueAnal - Alpha - Alice - 2026-01-01 - 1080p.mp4',
    path: 'Actress/Alice/TrueAnal - Alpha - Alice - 2026-01-01 - 1080p.mp4', size: 2_000_000_000, sha1: 'DUP1', height: 1080,
  });
  upsertCloudFile(db, {
    file_id: 'f-dup', parent_id: 'd-act', name: 'TrueAnal - Alpha - Alice - 2026-01-01 - 1080p_2.mp4',
    path: 'Actress/Alice/TrueAnal - Alpha - Alice - 2026-01-01 - 1080p_2.mp4', size: 2_000_000_000, sha1: 'DUP1', height: 1080,
  });
  upsertCloudFile(db, {
    file_id: 'f-ill', parent_id: 'd-ill', name: 'cover.jpg', path: 'Illustrations/cover.jpg', size: 120_000,
  });
  db.close();

  const spawned = [];
  const server = await createDriveManagerServer({
    root,
    dbPath,
    explorerDbPath: '',
    readPlayUrl: async fid => `https://signed.example.invalid/stream/${fid}?token=SECRET`,
    spawnPlayer: (_exe, url) => spawned.push(url),
  });
  try {
    const base = driveManagerAddress(server);

  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /PikPak 网盘管家/);
  assert.match(html, /127\.0\.0\.1:8790/);
  assert.match(html, /127\.0\.0\.1:8791/);

  const ov = await (await fetch(`${base}/api/overview`)).json();
  assert.equal(ov.counts.active_files, 3);

  const br = await (await fetch(`${base}/api/browse?prefix=Actress&q=Alpha`)).json();
  assert.equal(br.total, 2);

  // PotPlayer playback launches player in-process without returning signed URL in response
  const playRes = await (await fetch(`${base}/api/play`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_id: 'f-keep' }),
  })).json();
  assert.equal(playRes.ok, true);
  assert.equal(JSON.stringify(playRes).includes('SECRET'), false);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0], /f-keep/);

  // Cross-origin POST rejected
  const cross = await fetch(`${base}/api/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ file_id: 'f-keep' }),
  });
  assert.equal(cross.status, 403);
  } finally {
    await stopServerAndClean(server, root);
  }
});

test('Drive Manager audit -> isolate -> restore -> 2-step confirmed purge & organize workflow', async t => {
  const root = makeTempRoot(t);
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const backend = makeMemoryBackend([
    { id: 'd-act', parent_id: '', name: 'Actress', kind: 'drive#folder' },
    { id: 'd-eva', parent_id: 'd-act', name: 'Eva', kind: 'drive#folder' },
    { id: 'd-mp', parent_id: '', name: 'My Pack', kind: 'drive#folder' },
    { id: 'f-keep', parent_id: 'd-eva', name: 'TrueAnal - Scene - Eva - 2026-01-01 - 1080p.mp4', size: 1_000_000_000, hash: 'H1', height: 1080 },
    { id: 'f-dup', parent_id: 'd-eva', name: 'TrueAnal - Scene - Eva - 2026-01-01 - 1080p_2.mp4', size: 1_000_000_000, hash: 'H1', height: 1080 },
    { id: 'f-org', parent_id: 'd-mp', name: 'TrueAnal.Great.Video.2026.02.02.1080p.mp4', size: 800_000_000, hash: 'H2', height: 1080 },
  ]);

  const db = openDriveState(dbPath);
  upsertCloudFile(db, {
    file_id: 'f-keep', parent_id: 'd-eva', name: 'TrueAnal - Scene - Eva - 2026-01-01 - 1080p.mp4',
    path: 'Actress/Eva/TrueAnal - Scene - Eva - 2026-01-01 - 1080p.mp4', size: 1_000_000_000, sha1: 'H1', height: 1080,
  });
  upsertCloudFile(db, {
    file_id: 'f-dup', parent_id: 'd-eva', name: 'TrueAnal - Scene - Eva - 2026-01-01 - 1080p_2.mp4',
    path: 'Actress/Eva/TrueAnal - Scene - Eva - 2026-01-01 - 1080p_2.mp4', size: 1_000_000_000, sha1: 'H1', height: 1080,
  });
  upsertCloudFile(db, {
    file_id: 'f-org', parent_id: 'd-mp', name: 'TrueAnal.Great.Video.2026.02.02.1080p.mp4',
    path: 'My Pack/TrueAnal.Great.Video.2026.02.02.1080p.mp4', size: 800_000_000, sha1: 'H2', height: 1080,
  });
  upsertCloudFile(db, {
    file_id: 'f-unparseable', parent_id: 'd-mp', name: 'cover01.jpg',
    path: 'My Pack/cover01.jpg', size: 250_000, sha1: 'H3',
  });
  db.close();

  const server = await createDriveManagerServer({ root, dbPath, explorerDbPath: '', backend });
  try {
    const base = driveManagerAddress(server);

  // Preview My Pack safely tolerates non-parseable cover images without failing the whole batch
  const prevRes = await fetch(`${base}/api/organize/preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prefix: 'My Pack' }),
  });
  assert.equal(prevRes.status, 200);
  const prevBody = await prevRes.json();
  assert.equal(prevBody.suggestions.length, 2);
  assert.equal(prevBody.suggestions.find(s => s.file_id === 'f-unparseable').parse_ok, false);

  // 1. Audit L1
  const auditRes = await (await fetch(`${base}/api/dedup/audit`, { method: 'POST', body: '{}' })).json();
  assert.equal(auditRes.summary.L1.actionable_groups, 1);

  const dedup = await (await fetch(`${base}/api/dedup?level=L1&status=open&safety=safe_auto&page=1&page_size=20`)).json();
  assert.equal(dedup.total, 1);
  assert.equal(dedup.safe_auto_groups, 1);
  assert.equal(dedup.total_pages, 1);
  const gid = dedup.groups[0].group_id;

  // Browse sorting & snapshot overview check
  const brAsc = await (await fetch(`${base}/api/browse?sort=size_asc`)).json();
  assert.equal(brAsc.ok, true);
  assert.ok(Number(brAsc.items[0].size || 0) <= Number(brAsc.items[brAsc.items.length - 1].size || 0));

  // Batch isolate safety gates
  const badBatch = await fetch(`${base}/api/dedup/isolate-batch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ safety: 'safe_auto' }),
  });
  assert.equal(badBatch.status, 400);
  const badPlanOnly = await fetch(`${base}/api/dedup/isolate-batch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ safety: 'plan_only', confirm: true }),
  });
  assert.equal(badPlanOnly.status, 400);

  // Keeper cannot be isolated
  const badIso = await fetch(`${base}/api/dedup/isolate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ group_id: gid, file_ids: ['f-keep'], level: 'L1' }),
  });
  assert.equal(badIso.status, 400);

  // 2. Isolate f-dup -> moves to _trash/去重隔离/L1-物理重复
  const isoRes = await (await fetch(`${base}/api/dedup/isolate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ group_id: gid, level: 'L1' }),
  })).json();
  assert.equal(isoRes.results[0].status, 'isolated');

  let trash = await (await fetch(`${base}/api/trash`)).json();
  assert.equal(trash.total, 1);
  assert.equal(trash.items[0].file_id, 'f-dup');

  // 3. Restore f-dup -> back to d-eva, then test batch isolate of safe_auto
  const resRestore = await (await fetch(`${base}/api/trash/restore`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_ids: ['f-dup'] }),
  })).json();
  assert.equal(resRestore.results[0].status, 'restored');
  assert.equal(backend._nodes.get('f-dup').parent_id, 'd-eva');

  await fetch(`${base}/api/dedup/audit`, { method: 'POST', body: '{}' });
  const batchOk = await (await fetch(`${base}/api/dedup/isolate-batch`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ level: 'L1', safety: 'safe_auto', confirm: true }),
  })).json();
  assert.equal(batchOk.ok, true);
  assert.equal(batchOk.isolated_groups, 1);
  assert.equal(batchOk.isolated_files, 1);

  // 4. Restore then re-isolate and permanently purge ONLY with explicit token
  await fetch(`${base}/api/trash/restore`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_ids: ['f-dup'] }),
  });
  await fetch(`${base}/api/dedup/isolate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_ids: ['f-dup'], level: 'L1' }),
  });
  const unconfirmed = await fetch(`${base}/api/trash/purge`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_ids: ['f-dup'], confirm: true }),
  });
  assert.equal(unconfirmed.status, 400);

  const purged = await (await fetch(`${base}/api/trash/purge`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file_ids: ['f-dup'], confirm: true, confirmation_token: 'PERMANENT_DELETE' }),
  })).json();
  assert.equal(purged.results[0].status, 'purged');
  assert.equal(backend._nodes.has('f-dup'), false);

  // 5. Organize My Pack file with rename -> mkdir -> move -> readback
  const orgRes = await (await fetch(`${base}/api/organize/execute`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      items: [{
        file_id: 'f-org',
        target_name: 'TrueAnal - Great Video - Eva - 2026-02-02 - 1080p.mp4',
        target_dir: 'Actress/Eva',
      }],
    }),
  })).json();
  assert.equal(orgRes.results[0].status, 'organized');
  assert.equal(backend._nodes.get('f-org').name, 'TrueAnal - Great Video - Eva - 2026-02-02 - 1080p.mp4');
  assert.equal(backend._nodes.get('f-org').parent_id, 'd-eva');
  } finally {
    await stopServerAndClean(server, root);
  }
});

test('Drive Manager 8792 queryBrowse prioritizes best scene_cloud tier and exposes semantic scene metadata & search query', async t => {
  const root = makeTempRoot(t);
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const driveDb = openDriveState(dbPath);
  t.after(() => { try { driveDb.close(); } catch {} });
  upsertCloudFile(driveDb, {
    file_id: 'f-keep', parent_id: 'd-eva', name: 'Evil Angel-Slut Auditions 3-Scene 02-Mandy Muse-2017-2160p.mp4',
    path: 'Actress/Eva/Evil Angel-Slut Auditions 3-Scene 02-Mandy Muse-2017-2160p.mp4', size: 15_000_000_000, height: 2160,
  });
  upsertCloudFile(driveDb, {
    file_id: 'f-dup', parent_id: 'd-eva', name: 'TrueAnal - Unmatched Clip - Eva - 2026-01-01 - 1080p.mp4',
    path: 'Actress/Eva/TrueAnal - Unmatched Clip - Eva - 2026-01-01 - 1080p.mp4', size: 1_000_000_000, height: 1080,
  });
  upsertCloudFile(driveDb, {
    file_id: 'f-dir-mp4', parent_id: 'd-eva', name: 'Weird Folder.mp4',
    path: 'Actress/Eva/Weird Folder.mp4', kind: 'folder', size: 0,
  });
  upsertCloudFile(driveDb, {
    file_id: 'f-img', parent_id: 'd-eva', name: 'preview_24743.jpg',
    path: 'Actress/Eva/Weird Folder.mp4/preview_24743.jpg', kind: 'file', size: 12678,
  });
  const backend = makeMemoryBackend([]);
  const exPath = path.join(root, 'explorer.sqlite');
  const exDb = new DatabaseSync(exPath);
  exDb.exec(`
    CREATE TABLE scenes (
      id TEXT PRIMARY KEY,
      studio_id TEXT,
      studio_name TEXT,
      title TEXT,
      movie_title TEXT,
      date_iso TEXT,
      actors_json TEXT
    );
  `);
  exDb.prepare('INSERT INTO scenes VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'ea:real-scene', 'evilangel', 'Evil Angel', "Big-Assed Mandy's Anal Audition", 'Slut Auditions #03', '2017-03-04', '["Mandy Muse"]'
  );
  exDb.prepare('INSERT INTO scenes VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'ea:weak-likely', 'evilangel', 'Evil Angel', 'Unrelated Scene', null, '2011-10-11', '["Other Star"]'
  );
  exDb.close();

  // Attach two scene_cloud mappings to the same file ('f-keep'): likely + complete
  driveDb.prepare(`
    INSERT INTO scene_cloud (scene_id, file_id, tier, score, evidence_json, source, updated_at)
    VALUES ('ea:weak-likely', 'f-keep', 'likely', 89, '{}', 'index', '2026-11-28T00:00:00Z'),
           ('ea:real-scene', 'f-keep', 'complete', 173, '{}', 'index', '2026-11-28T00:00:00Z')
  `).run();
  driveDb.close();

  const server = await createDriveManagerServer({
    root, dbPath, explorerDbPath: exPath, backend,
    potplayerExe: path.join(root, 'fake.exe'),
  });
  try {
    const base = driveManagerAddress(server);
    const res = await (await fetch(`${base}/api/browse?prefix=Actress/Eva`)).json();
    const keepItem = res.items.find(i => i.file_id === 'f-keep');
    assert.equal(keepItem.scene_id, 'ea:real-scene', 'complete tier must win over likely');
    assert.equal(keepItem.scene_tier, 'complete');
    assert.equal(keepItem.scene_title, "Big-Assed Mandy's Anal Audition");
    assert.equal(keepItem.scene_studio, 'Evil Angel');
    assert.deepEqual(keepItem.scene_actors, ['Mandy Muse']);
    assert.equal(keepItem.catalog_search_q, null);

    const dupItem = res.items.find(i => i.file_id === 'f-dup');
    assert.equal(dupItem.scene_id, null);
    assert.equal(dupItem.playable, true);
    assert.ok(dupItem.catalog_search_q, 'unmatched video should provide catalog search query');

    const dirItem = res.items.find(i => i.file_id === 'f-dir-mp4');
    assert.equal(dirItem.file_kind, 'folder');
    assert.equal(dirItem.playable, false);
    assert.equal(dirItem.standardized, null);

    const imgItem = res.items.find(i => i.file_id === 'f-img');
    assert.equal(imgItem.file_kind, 'image');
    assert.equal(imgItem.playable, false);
    assert.equal(imgItem.standardized, null);
    assert.equal(imgItem.catalog_search_q, null);

    const badPlay = await fetch(`${base}/api/play`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file_id: 'f-img' }),
    });
    assert.equal(badPlay.status, 400, 'non-video image file must be rejected by /api/play');

    const appJs = await (await fetch(`${base}/app.js`)).text();
    assert.ok(appJs.includes('data-svc-port="8791"') && appJs.includes('shortTitle'), 'should render semantic scene label with auto-launch svc port');
    assert.ok(appJs.includes('搜片库'), 'should render semantic search fallback for unmatched videos');
    assert.ok(appJs.includes('isPlayableItem(item)'), 'browse UI should use isPlayableItem fallback for videos');
  } finally {
    await stopServerAndClean(server, root);
  }
});
