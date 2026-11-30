import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  openDriveState,
  upsertCloudFile,
  getCloudFile,
  markFileTrashed,
  deleteCloudFile,
  upsertSceneCloud,
  clearSceneCloud,
  loadSceneCloudMap,
  upsertCloudTask,
  listPendingCloudTasks,
  upsertDedupGroup,
  listDedupGroups,
  upsertWatchSubscription,
  listWatchSubscriptions,
  appendOpsLog,
  listOpsLog,
  getMeta,
  setMeta,
} from '../scripts/lib/drive-state.mjs';
import { migrateDriveState } from '../scripts/migrate-drive-state.mjs';

test('openDriveState initializes all tables and supports Write-Through operations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-state-test-'));
  const dbPath = path.join(tmpDir, 'drive-state.sqlite');
  const db = openDriveState(dbPath);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    for (const expected of ['meta', 'cloud_files', 'dedup_groups', 'scene_cloud', 'cloud_tasks', 'watch_subscriptions', 'cloud_ops_log']) {
      assert.ok(tables.includes(expected), `missing table ${expected}`);
    }

    setMeta(db, 'snapshot_at', '2026-11-28T00:00:00Z');
    assert.equal(getMeta(db, 'snapshot_at'), '2026-11-28T00:00:00Z');

    const inserted = upsertCloudFile(db, {
      file_id: 'F1',
      parent_id: 'P1',
      name: 'TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
      path: 'Actress/Jane Doe/TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
      size: 2_000_000_000,
      sha1: 'abcdef0123456789abcdef0123456789abcdef01',
      duration: 1800,
      width: 1920,
      height: 1080,
      parsed: { studio: 'TrueAnal' },
    });
    assert.equal(inserted.file_id, 'F1');
    assert.equal(inserted.sha1, 'ABCDEF0123456789ABCDEF0123456789ABCDEF01');
    assert.equal(inserted.trashed, 0);

    upsertSceneCloud(db, {
      scene_id: 'trueanal:123',
      file_id: 'F1',
      tier: 'complete',
      score: 130,
      evidence: { coverage: 1.0 },
      source: 'download',
    });
    const map = loadSceneCloudMap(db);
    assert.equal(map.get('trueanal:123')?.file?.name, 'TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4');

    markFileTrashed(db, 'F1', {
      trashed: true,
      newPath: '_trash/TrueAnal-Demo-Jane Doe-2026-11-20-1080p.mp4',
      newParentId: 'TRASH',
    });
    assert.equal(getCloudFile(db, 'F1').trashed, 1);
    assert.equal(loadSceneCloudMap(db).has('trueanal:123'), false, 'trashed file hidden from active scene_cloud');

    upsertCloudTask(db, {
      scene_id: 'trueanal:999',
      task_id: 'T999',
      status: 'downloading',
      magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40),
      info_hash: 'a'.repeat(40),
      expected_name: 'x.mp4',
      auto_archive: 1,
      created_at: '2026-11-28T00:00:00Z',
      updated_at: '2026-11-28T00:00:00Z',
    });
    assert.equal(listPendingCloudTasks(db).length, 1);

    upsertDedupGroup(db, {
      group_id: 'L1:abc',
      level: 'L1',
      key_hash: 'ABC',
      keep_file_id: 'F1',
      status: 'open',
      reclaimable_bytes: 123456,
      evidence: { count: 2 },
    });
    assert.equal(listDedupGroups(db, { level: 'L1' }).length, 1);

    upsertWatchSubscription(db, {
      scene_id: 'trueanal:999',
      min_height: 2160,
      mode: 'upgrade',
      status: 'active',
    });
    assert.equal(listWatchSubscriptions(db).length, 1);

    appendOpsLog(db, {
      source: 'test',
      action: 'move',
      fileId: 'F1',
      before: { parent_id: 'P1' },
      after: { parent_id: 'TRASH' },
      readbackOk: true,
    });
    const logs = listOpsLog(db);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].readback_ok, 1);

    clearSceneCloud(db, 'trueanal:123');
    deleteCloudFile(db, 'F1');
    assert.equal(getCloudFile(db, 'F1'), null);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('migrateDriveState imports CSV and legacy cloud-links.sqlite into drive-state.sqlite', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-migrate-test-'));
  const csvPath = path.join(tmpDir, 'drive-index-live.csv');
  const legacyPath = path.join(tmpDir, 'cloud-links.sqlite');
  const outPath = path.join(tmpDir, 'drive-state.sqlite');

  fs.writeFileSync(csvPath, [
    'id,entry_type,trashed,name,path,parent_id,size_bytes,duration_seconds,width,height,hash',
    'F_1,file,false,TrueAnal-Scene One-Jane Doe-2026-01-01-1080p.mp4,Actress/Jane Doe/TrueAnal-Scene One-Jane Doe-2026-01-01-1080p.mp4,P_JD,1500000000,1800,1920,1080,1111111111111111111111111111111111111111',
    'D_1,folder,false,Jane Doe,Actress/Jane Doe,P_ACT,0,,,,',
  ].join('\n'), 'utf8');

  const legacyDb = new DatabaseSync(legacyPath);
  legacyDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cloud_files (file_id TEXT PRIMARY KEY, name TEXT, path TEXT, parent_id TEXT, size INTEGER, duration INTEGER, width INTEGER, height INTEGER, parsed_json TEXT, snapshot_at TEXT);
    CREATE TABLE scene_cloud (scene_id TEXT PRIMARY KEY, file_id TEXT, tier TEXT, score REAL, evidence_json TEXT, source TEXT, updated_at TEXT);
    CREATE TABLE cloud_tasks (scene_id TEXT PRIMARY KEY, task_id TEXT, status TEXT, magnet TEXT, info_hash TEXT, file_id TEXT, file_name TEXT, expected_name TEXT, error_code TEXT, created_at TEXT, updated_at TEXT, collection_json TEXT);
    INSERT INTO meta VALUES ('download_folder_id', 'DL_ROOT'), ('snapshot_at', '2026-11-28T01:00:00Z');
    INSERT INTO scene_cloud VALUES ('trueanal:s1', 'F_1', 'complete', 125, '{"coverage":1}', 'index', '2026-11-28T01:00:00Z');
  `);
  legacyDb.close();

  try {
    const res = migrateDriveState({
      csvPath,
      legacyDbPath: legacyPath,
      catalogPath: null,
      outPath,
    });
    assert.equal(res.ok, true);
    assert.equal(res.migrated_files, 2);
    assert.equal(res.migrated_scenes, 1);

    const db = openDriveState(outPath, { readOnly: true });
    try {
      assert.equal(getMeta(db, 'download_folder_id'), 'DL_ROOT');
      const f1 = getCloudFile(db, 'F_1');
      assert.equal(f1.sha1, '1111111111111111111111111111111111111111');
      assert.equal(f1.kind, 'file');
      const d1 = getCloudFile(db, 'D_1');
      assert.equal(d1.kind, 'folder');
      assert.equal(loadSceneCloudMap(db).get('trueanal:s1')?.tier, 'complete');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
