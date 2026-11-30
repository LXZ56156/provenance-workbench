import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCleanupPlan } from '../scripts/cloud-cleanup.mjs';

function mockBackend() {
  const objects = new Map([
    ['trash', { id: 'trash', name: '_trash', parent_id: '', type: 'folder' }],
    ['mp', { id: 'mp', name: 'My Pack', parent_id: 'trash', type: 'folder' }],
    ['d1', { id: 'd1', name: 'dup.mp4', parent_id: 'mp', size: 10, type: 'file' }],
    ['f1', { id: 'f1', name: 'image-only', parent_id: 'mp', type: 'folder' }],
    ['f1a', { id: 'f1a', name: 'a.jpg', parent_id: 'f1', size: 3, type: 'file' }],
    ['f1b', { id: 'f1b', name: 'b.jpg', parent_id: 'f1', size: 2, type: 'file' }],
    ['p1', { id: 'p1', name: '待删除', parent_id: 'trash', type: 'folder' }],
    ['p1a', { id: 'p1a', name: 's.jpg', parent_id: 'p1', size: 3, type: 'file' }],
    ['p1b', { id: 'p1b', name: 's.mp4', parent_id: 'p1', size: 2, type: 'file' }],
    ['idx', { id: 'idx', name: '_index', parent_id: '', type: 'folder' }],
    ['old', { id: 'old', name: 'co-star-links.json', parent_id: 'idx', size: 1, type: 'file' }],
    ['v1', { id: 'v1', name: 'co-star-links-20261117.json', parent_id: 'idx', size: 2, type: 'file' }],
    ['v2', { id: 'v2', name: 'co-star-links-20261117b.json', parent_id: 'idx', size: 3, type: 'file' }],
  ]);
  let nextId = 1;
  const deleted = new Set();
  return {
    deleted,
    async list(parent, token) {
      if (token) return { files: [] };
      return { files: [...objects.values()].filter(item => item.parent_id === parent && !deleted.has(item.id)) };
    },
    async getRaw(id) {
      if (deleted.has(id) || !objects.has(id)) throw Object.assign(new Error('missing'), { code: 'FILE_NOT_FOUND' });
      return { file: objects.get(id) };
    },
    async remove(id) {
      assert.ok(objects.has(id));
      deleted.add(id);
    },
    async moveMany(ids, parent) {
      for (const id of ids) objects.get(id).parent_id = parent;
    },
    async rename(id, name) {
      objects.get(id).name = name;
    },
    async mkdir(name, parent) {
      const id = `new-${nextId++}`;
      objects.set(id, { id, name, parent_id: parent, type: 'folder' });
      return { id };
    },
  };
}

const plan = {
  mypack: {
    duplicate_files: [{ id: 'd1', name: 'dup.mp4', size: 10 }],
    image_only_folders: [{ id: 'f1', name: 'image-only', items: 2, files: 2, folders: 0, bytes: 5 }],
  },
  pending: {
    targets: [{ id: 'p1', name: '待删除', type: 'folder', items: 2, files: 2, folders: 0, bytes: 5 }],
  },
  index: {
    root_id: 'idx',
    actions: {
      move_to_trash: [
        { id: 'old', name: 'co-star-links.json' },
        { id: 'v1', name: 'co-star-links-20261117.json' },
      ],
      rename_latest: { id: 'v2', from: 'co-star-links-20261117b.json', to: 'co-star-links.json' },
    },
  },
};

test('cleanup apply deletes verified targets and consolidates the index', async () => {
  const backend = mockBackend();
  const result = await applyCleanupPlan({ plan, scope: 'all', backend });
  assert.equal(result.deleted.length, 3);
  assert.equal(result.moved.length, 2);
  assert.deepEqual(result.renamed, { from: 'co-star-links-20261117b.json', to: 'co-star-links.json' });
  assert.equal(backend.deleted.has('d1'), true);
  assert.equal(backend.deleted.has('f1'), true);
  assert.equal(backend.deleted.has('p1'), true);
  const object = await backend.getRaw('v2');
  assert.equal(object.file.name, 'co-star-links.json');
  assert.notEqual((await backend.getRaw('old')).file.parent_id, 'idx');
});

test('cleanup dry-run performs no writes', async () => {
  const backend = mockBackend();
  const result = await applyCleanupPlan({ plan, scope: 'all', backend, dryRun: true });
  assert.equal(result.deleted.length, 0);
  assert.equal(result.moved.length, 0);
  assert.equal(result.renamed, null);
  assert.equal(backend.deleted.size, 0);
  assert.equal((await backend.getRaw('v2')).file.name, 'co-star-links-20261117b.json');
});

test('cleanup aborts when a target changed after planning', async () => {
  const backend = mockBackend();
  const changed = structuredClone(plan);
  changed.mypack.image_only_folders[0].bytes = 999;
  await assert.rejects(
    () => applyCleanupPlan({ plan: changed, scope: 'mypack', backend }),
    /ACTION_CHANGED/,
  );
});
