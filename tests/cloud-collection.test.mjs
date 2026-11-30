import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCollectionFile } from '../scripts/lib/cloud-collection.mjs';

function backend({ root, tree }) {
  return {
    async getRaw(id) {
      if (id === 'task-root') return { file: { id: 'task-root', name: 'Straight Up Anal 3 (540p)', type: 'folder', parent_id: 'dest' } };
      if (id === 'first') return { file: { id: 'first', name: '50981_01_hd.mp4', parent_id: 'task-root', size: 100 } };
      throw Object.assign(new Error('missing'), { code: 'FILE_NOT_FOUND' });
    },
    async list(id) {
      return { files: tree[id] || [], next_page_token: '' };
    },
  };
}

test('collection resolver finds the target file inside a nested task folder', async () => {
  const files = [
    { id: 'f2', name: '50981_02_hd.mp4', type: 'file', size: 900 },
    { id: 'f1', name: '50981_01_hd.mp4', type: 'file', size: 800 },
    { id: 'cover', name: 'Cover.jpg', type: 'file', size: 10 },
  ];
  const downloader = backend({ tree: { 'task-root': files } });
  const found = await resolveCollectionFile(downloader, 'task-root', {
    target_file: '50981_02_hd.mp4', target_path: 'Straight Up Anal 3 (540p)/50981_02_hd.mp4',
  });
  assert.equal(found.id, 'f2');
});

test('collection resolver can start from a single returned video and search its parent', async () => {
  const files = [
    { id: 'f2', name: '50981_02_hd.mp4', type: 'file', size: 900 },
    { id: 'f1', name: '50981_01_hd.mp4', type: 'file', size: 800 },
  ];
  const downloader = backend({ tree: { 'task-root': files } });
  const found = await resolveCollectionFile(downloader, 'first', {
    target_file: '50981_02_hd.mp4',
  });
  assert.equal(found.id, 'f2');
});

test('collection resolver returns null when the target is ambiguous', async () => {
  const files = [
    { id: 'f2', name: 'August Taylor.mp4', type: 'file', size: 900 },
    { id: 'f1', name: 'Arya Fae.mp4', type: 'file', size: 800 },
  ];
  const downloader = backend({ tree: { 'task-root': files } });
  const found = await resolveCollectionFile(downloader, 'task-root', {
    target_file: '50981_02_hd.mp4',
  });
  assert.equal(found, null);
});
