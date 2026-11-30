import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildFrameIndex, isFinalName, isVideo, nextTaskNumber, planIngest, readScanFiles,
  selectNoFrameTasks, selectTasksNeedingFrames, taskStub,
} from '../scripts/lib/twitter-workbench.mjs';

const SHA_A = 'A'.repeat(40);
const SHA_B = 'B'.repeat(40);
const SHA_C = 'C'.repeat(40);

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twitter-workbench-lib-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function video(id, name, sha1, parent = 'root') {
  return {
    kind: 'drive#file', id, parent_id: parent, name,
    mime_type: 'video/mp4', hash: sha1, size: '100',
    params: { duration: '120', width: '1920', height: '1080' },
  };
}

test('planIngest creates one grouped task for new root videos and skips known/unsafe files', () => {
  const existing = {
    task_id: 'TW-0001', status: 'hold', sha1: SHA_A,
    members: [{ file_id: 'existing-1', path: 'My Twitter/existing.mp4' }],
    metadata: { name: 'existing.mp4' },
  };
  const archived = {
    task_id: 'TW-0002', status: 'archived', sha1: SHA_B,
    members: [{ file_id: 'archived-1', path: 'My Twitter/archived.mp4' }],
    metadata: { name: 'archived.mp4' },
  };
  const scanFiles = [
    video('new-1', 'New One.mp4', SHA_C),
    video('new-2', 'New One copy.mp4', SHA_C),
    video('existing-1', 'existing.mp4', SHA_A),
    video('archived-copy', 'archived copy.mp4', SHA_B),
    { kind: 'drive#file', id: 'img-1', parent_id: 'root', name: 'pic.jpg', mime_type: 'image/jpeg', hash: SHA_A, size: '1' },
    video('final-1', 'Studio-Scene-TwitterClip-2026.mp4', SHA_A),
    { kind: 'drive#file', id: 'no-hash', parent_id: 'root', name: 'no hash.mp4', mime_type: 'video/mp4', size: '1' },
    video('sub-1', 'subfolder.mp4', SHA_A, 'folder-id'),
  ];

  const plan = planIngest({ scanFiles, tasks: [existing, archived], rootId: 'root', nextId: 600 });
  assert.equal(plan.create.length, 1);
  assert.equal(plan.create[0].task_id, 'TW-0600');
  assert.equal(plan.create[0].sha1, SHA_C);
  assert.equal(plan.create[0].files.length, 2);
  assert.equal(plan.nextId, 601);

  const reasons = plan.skipped.reduce((counts, row) => {
    counts[row.reason] = (counts[row.reason] || 0) + 1;
    return counts;
  }, {});
  assert.equal(reasons.already_in_task, 1);
  assert.equal(reasons.duplicate_sha, 1);
  assert.equal(reasons.not_video, 1);
  assert.equal(reasons.final_name, 1);
  assert.equal(reasons.missing_sha1, 1);
  assert.equal(plan.skipped.some(row => row.file_id === 'sub-1'), false,
    'subfolder files are outside the root source scope');
});

test('taskStub keeps deterministic members, metadata and zero cloud writes', () => {
  const stub = taskStub({
    taskId: 'TW-0600', sha1: SHA_C,
    files: [video('new-1', 'New One.mp4', SHA_C), video('new-2', 'New One copy.mp4', SHA_C)],
    scanRef: 'runs/r/scan/checkpoint.json', ingestRef: 'runs/r/ingest.json',
    now: '2026-10-27T00:00:00.000Z',
  });
  assert.equal(stub.task_id, 'TW-0600');
  assert.equal(stub.status, 'hold');
  assert.equal(stub.next_action, 'extract_full_frames');
  assert.equal(stub.blocker, null);
  assert.equal(stub.sha1, SHA_C);
  assert.deepEqual(stub.members.map(row => row.file_id), ['new-1', 'new-2']);
  assert.equal(stub.members[0].review_id, 'TW-0600');
  assert.equal(stub.members[1].review_id, 'TW-0600-D2');
  assert.equal(stub.metadata.duration_seconds, '120');
  assert.equal(stub.metadata.size_bytes, '100');
  assert.equal(stub.evidence_refs.length, 2);
  assert.equal(Object.hasOwn(stub, 'cloud_writes'), false);
});

test('selectNoFrameTasks only returns unmatched tasks without any indexed frame', () => {
  const tasks = [
    { task_id: 'TW-0001', status: 'hold', members: [{ path: 'My Twitter/a.mp4' }] },
    { task_id: 'TW-0002', status: 'hold', members: [{ path: 'My Twitter/b.mp4' }] },
    { task_id: 'TW-0003', status: 'complete', members: [{ path: 'My Twitter/c.mp4' }] },
    { task_id: 'TW-0004', status: 'hold', members: [{ path: 'My Twitter/X-TwitterClip-c.mp4' }] },
  ];
  const frameIndex = new Map([
    ['TW-0001', ['runs/x/frames/TW-0001-1s.png']],
    ['TW-0004', ['runs/x/frames/TW-0004-1s.png']],
  ]);
  assert.deepEqual(selectNoFrameTasks(tasks, frameIndex), ['TW-0002']);
  assert.deepEqual(selectTasksNeedingFrames(tasks, frameIndex, 3), ['TW-0001', 'TW-0002'],
    'tasks with fewer than three frames are re-extracted');
});

test('readScanFiles rejects incomplete scan checkpoints and reads complete pages', t => {
  const root = temporary(t);
  fs.mkdirSync(path.join(root, 'pages'), { recursive: true });
  const page = {
    version: 1, parent_id: 'root', request_token: '', next_page_token: '',
    files: [video('new-1', 'New One.mp4', SHA_C)],
  };
  fs.writeFileSync(path.join(root, 'pages/a.json'), JSON.stringify(page));
  const checkpoint = {
    version: 1,
    options: { rootId: 'root', recursive: true, limit: 500, excludedRootNames: [] },
    directories: { root: { parent_id: 'root', name: '', complete: true, excluded: false, page_refs: ['pages/a.json'] } },
  };
  fs.writeFileSync(path.join(root, 'checkpoint.json'), JSON.stringify(checkpoint));
  const result = readScanFiles(root);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].id, 'new-1');

  checkpoint.directories.root.complete = false;
  fs.writeFileSync(path.join(root, 'checkpoint.json'), JSON.stringify(checkpoint));
  assert.throws(() => readScanFiles(root), error => error.code === 'SCAN_INCOMPLETE');
});

test('buildFrameIndex finds task frames under runs and nextTaskNumber avoids collisions', t => {
  const root = temporary(t);
  const frames = path.join(root, 'runs/a/frames/TW-0001');
  fs.mkdirSync(frames, { recursive: true });
  fs.writeFileSync(path.join(frames, 'TW-0001-12s.png'), 'x');
  const index = buildFrameIndex(root);
  assert.deepEqual(index.get('TW-0001'), ['runs/a/frames/TW-0001/TW-0001-12s.png']);
  assert.equal(nextTaskNumber([{ task_id: 'TW-0001' }, { task_id: 'TW-0600' }]), 601);
});

test('video and final-name helpers match the ingest boundary', () => {
  assert.equal(isVideo({ name: 'a.mp4', mime_type: 'application/octet-stream' }), true);
  assert.equal(isVideo({ name: 'a.jpg', mime_type: 'image/jpeg' }), false);
  assert.equal(isFinalName('Studio-Scene-TwitterClip-x.mp4'), true);
  assert.equal(isFinalName('Studio-Scene-x.mp4'), false);
});
