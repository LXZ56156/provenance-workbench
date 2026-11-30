import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAutopilot } from '../scripts/cloud-autopilot.mjs';
import { openDriveState } from '../scripts/lib/drive-state.mjs';

function makeTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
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
    async moveMany(ids, toParentId) {
      for (const id of ids) {
        const item = nodes.get(id);
        if (!item) throw new Error(`FILE_NOT_FOUND:${id}`);
        item.parent_id = toParentId;
      }
      return { ok: true };
    },
    _nodes: nodes,
  };
}

test('cloud-autopilot delta dry-run performs zero cloud writes and writes report', async t => {
  const root = makeTempRoot(t);
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const backend = makeMemoryBackend([
    { id: 'd-mp', parent_id: '', name: 'My Pack', kind: 'drive#folder', size: 0 },
    { id: 'f-1', parent_id: 'd-mp', name: 'clip.mp4', type: 'file', size: 500_000_000, hash: 'SAMEHASH' },
    { id: 'f-2', parent_id: 'd-mp', name: 'clip_2.mp4', type: 'file', size: 500_000_000, hash: 'SAMEHASH' },
    { id: 'd-empty', parent_id: 'd-mp', name: 'EmptySub', kind: 'drive#folder', size: 0 },
  ]);

  const res = await runAutopilot({
    root,
    dbPath,
    explorerDbPath: '',
    mode: 'delta',
    apply: false,
    runId: 'cloud-autopilot-dry',
    backend,
  });

  assert.equal(res.cloud_writes, 0);
  assert.equal(res.summary.L1.safe_auto_groups, 1);
  assert.equal(res.summary.L4.safe_auto_groups, 1);
  assert.equal(fs.existsSync(path.join(root, 'runs/cloud-autopilot-dry/report.md')), true);
  assert.equal(backend._nodes.get('f-2').parent_id, 'd-mp');
});

test('cloud-autopilot apply isolates safe_auto items serially with readback and ops log', async t => {
  const root = makeTempRoot(t);
  const dbPath = path.join(root, 'data/drive-state.sqlite');
  const backend = makeMemoryBackend([
    { id: 'd-mp', parent_id: '', name: 'My Pack', kind: 'drive#folder', size: 0 },
    { id: 'f-1', parent_id: 'd-mp', name: 'video.mp4', type: 'file', size: 400_000_000, hash: 'H_DUP' },
    { id: 'f-2', parent_id: 'd-mp', name: 'video_2.mp4', type: 'file', size: 400_000_000, hash: 'H_DUP' },
    { id: 'f-samp', parent_id: 'd-mp', name: 'video-sample.mp4', type: 'file', size: 5_000_000, hash: 'H_SAMP' },
  ]);

  const res = await runAutopilot({
    root,
    dbPath,
    explorerDbPath: '',
    mode: 'delta',
    apply: true,
    includePlans: false,
    runId: 'cloud-autopilot-apply',
    backend,
  });

  // f-2 (safe_auto L1) must be moved into _trash/去重隔离/L1-物理重复; sample (plan_only) stays untouched
  assert.equal(res.cloud_writes, 1);
  assert.notEqual(backend._nodes.get('f-2').parent_id, 'd-mp');
  assert.equal(backend._nodes.get('f-samp').parent_id, 'd-mp');

  const db = openDriveState(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT trashed FROM cloud_files WHERE file_id = ?').get('f-2').trashed, 1);
    assert.equal(db.prepare('SELECT trashed FROM cloud_files WHERE file_id = ?').get('f-samp').trashed, 0);
    const logs = db.prepare('SELECT * FROM cloud_ops_log').all();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].readback_ok, 1);
    assert.equal(logs[0].action, 'isolate_L1');
  } finally {
    db.close();
  }
});
