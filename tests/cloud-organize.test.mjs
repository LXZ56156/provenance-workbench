import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readScan, planMyTwitter, applyActions, verifyActions, structuralFoundName, cleanParentTitle, titleVolume, seriesBase, fileSceneNumber, dedupeActors, sanitizeActors } from '../scripts/cloud-organize.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-organize-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return root;
}

function write(pageDir, name, payload) {
  fs.mkdirSync(pageDir, { recursive: true });
  fs.writeFileSync(path.join(pageDir, name), `${JSON.stringify(payload, null, 2)}\n`);
}

function fixtureScan(t) {
  const root = temporary(t);
  const pages = path.join(root, 'pages');
  write(pages, 'root.json', {
    version: 1, parent_id: 'root', request_token: '', files: [
      { id: 'found', parent_id: 'root', name: 'found', kind: 'drive#folder' },
      { id: 'xcom', parent_id: 'root', name: 'x.com_1', kind: 'drive#folder' },
      { id: 'root-video', parent_id: 'root', name: 'Tweet original.mp4', kind: 'drive#file', size: '1000', params: { duration: '10' } },
    ],
  });
  const canonical = 'EvilAngel-Gaping Chloe\'s Anal-Chloe Cherry-TwitterClip-@iiksse-Post2026.10.04-Release2018.06.10-1080p.mp4';
  write(pages, 'found.json', {
    version: 1, parent_id: 'found', request_token: '', files: [
      { id: 'found-a', parent_id: 'found', name: canonical, kind: 'drive#file', size: '100', params: { duration: '10' } },
      { id: 'found-b', parent_id: 'found', name: 'EvilAngel-Gaping Chloe\'s Anal-Chloe Cherry-TwitterClip-@other-Post2026.10.05-Release2018.06.10-1080p.mp4', kind: 'drive#file', size: '200', params: { duration: '10' } },
    ],
  });
  write(pages, 'xcom.json', {
    version: 1, parent_id: 'xcom', request_token: '', files: [
      { id: 'xcom-video', parent_id: 'xcom', name: 'clip.mp4', kind: 'drive#file', size: '300', params: { duration: '10' } },
    ],
  });
  fs.writeFileSync(path.join(root, 'checkpoint.json'), `${JSON.stringify({
    version: 1,
    options: { rootId: 'root', recursive: true },
    updated_at_utc: '2026-11-17T00:00:00Z',
    directories: {
      root: { name: '', complete: true, page_refs: ['pages/root.json'] },
      found: { name: 'found', complete: true, page_refs: ['pages/found.json'] },
      xcom: { name: 'x.com_1', complete: true, page_refs: ['pages/xcom.json'] },
    },
  }, null, 2)}\n`);
  return root;
}

function fakeBackend() {
  const state = new Map([
    ['found', { id: 'found', parent_id: 'root', name: 'found', kind: 'drive#folder', size: 0, duration: 0 }],
    ['xcom', { id: 'xcom', parent_id: 'root', name: 'x.com_1', kind: 'drive#folder', size: 0, duration: 0 }],
    ['root-video', { id: 'root-video', parent_id: 'root', name: 'Tweet original.mp4', kind: 'drive#file', size: 1000, duration: 10 }],
    ['found-a', { id: 'found-a', parent_id: 'found', name: 'A.mp4', kind: 'drive#file', size: 100, duration: 10 }],
    ['found-b', { id: 'found-b', parent_id: 'found', name: 'B.mp4', kind: 'drive#file', size: 200, duration: 10 }],
    ['xcom-video', { id: 'xcom-video', parent_id: 'xcom', name: 'clip.mp4', kind: 'drive#file', size: 300, duration: 10 }],
  ]);
  return {
    state,
    async list(parent) { return { files: [...state.values()].filter(item => item.parent_id === parent) }; },
    async getRaw(id) {
      const item = state.get(id);
      if (!item) throw Object.assign(new Error('FILE_NOT_FOUND'), { code: 'FILE_NOT_FOUND' });
      return { ...item };
    },
    async mkdir(name, parent) {
      const id = `new-${name}`;
      state.set(id, { id, parent_id: parent, name, kind: 'drive#folder', size: 0, duration: 0 });
      return { id };
    },
    async rename(id, name) { state.get(id).name = name; return null; },
    async move(id, parent) { state.get(id).parent_id = parent; return null; },
    async remove(id) { state.delete(id); return null; },
  };
}

test('structuralFoundName removes handles and post dates but keeps the title', () => {  const name = 'EvilAngel-Bff Butt Fucking With Maria And Anastasia-Anastasia Rose&Maria Jade-TwitterClip-@x-Post2026.10.04-Release2018.10.25-720p.mp4';
  assert.equal(structuralFoundName(name),
    'EvilAngel-Bff Butt Fucking With Maria And Anastasia-Anastasia Rose&Maria Jade-TwitterClip-2018.10.25-720p.mp4');
  assert.equal(structuralFoundName('Just A Tweet.mp4'), null);
  assert.equal(structuralFoundName('Studio-Title-Actor-TwitterClip-@x-Post2026.10.04-720p.mp4'),
    'Studio-Title-Actor-TwitterClip-720p.mp4');
});

test('readScan reconstructs paths and folders from pages', t => {
  const scanDir = fixtureScan(t);
  const scan = readScan(scanDir);
  assert.equal(scan.root_id, 'root');
  assert.equal(scan.files.find(file => file.id === 'root-video').path, 'Tweet original.mp4');
  assert.equal(scan.files.find(file => file.id === 'found-a').path,
    "found/EvilAngel-Gaping Chloe's Anal-Chloe Cherry-TwitterClip-@iiksse-Post2026.10.04-Release2018.06.10-1080p.mp4");
  assert.equal(scan.folders.find(folder => folder.id === 'xcom').path, 'x.com_1');
});

test('My Twitter plan renames found files, moves root/x.com and suffixes conflicts', t => {
  const scanDir = fixtureScan(t);
  const plan = planMyTwitter({ scanDir, now: new Date('2026-11-17T00:00:00Z') });
  assert.equal(plan.summary.rename, 2);
  assert.equal(plan.summary.move_files, 1);
  assert.equal(plan.summary.move_folders, 1);
  assert.equal(plan.summary.conflicts, 1);
  assert.equal(plan.summary.holds, 0);
  const renames = plan.actions.filter(action => action.kind === 'rename');
  assert.equal(renames[0].to_name, "EvilAngel-Gaping Chloe's Anal-Chloe Cherry-TwitterClip-2018.06.10-1080p.mp4");
  assert.match(renames[1].to_name, /_2\.mp4$/);
  assert.ok(plan.actions.some(action => action.kind === 'mkdir' && action.name === 'to-find'));
  const moves = plan.actions.filter(action => action.kind === 'move');
  assert.equal(moves.length, 2);
  assert.ok(moves.every(action => action.target_path.startsWith('to-find/')));
});

test('applyActions and verifyActions use read-back and stop on success', async t => {
  const scanDir = fixtureScan(t);
  const plan = planMyTwitter({ scanDir, now: new Date('2026-11-17T00:00:00Z') });
  const backend = fakeBackend();
  const result = await applyActions(plan, {
    backend,
    logPath: path.join(temporary(t), 'log.jsonl'),
  });
  assert.equal(result.ok, true);
  assert.equal(result.failed, null);
  assert.ok(result.folder_refs['to-find']);
  const foundA = backend.state.get('found-a');
  assert.equal(foundA.name, "EvilAngel-Gaping Chloe's Anal-Chloe Cherry-TwitterClip-2018.06.10-1080p.mp4");
  assert.equal(backend.state.get('root-video').parent_id, result.folder_refs['to-find']);
  assert.equal(backend.state.get('xcom').parent_id, result.folder_refs['to-find']);
  const verified = await verifyActions(plan, { backend });
  assert.equal(verified.ok, true);
  assert.equal(verified.checked, 4);
  assert.equal(verified.found_handles_remaining, 0);
  assert.equal(verified.to_find_moved, 2);
});

test('My Pack parent titles drop torrent noise, years and Cyrillic resolutions', () => {
  assert.equal(
    cleanParentTitle('Anal.Casting.Calls.2.[Evil.Angel.2013].XXX.WEB-DL.1080p.SPLIT.SCENES.[XC]'),
    'Anal Casting Calls 2',
  );
  assert.equal(cleanParentTitle('True Anal Sluts 2 1080р'), 'True Anal Sluts 2');
  assert.equal(cleanParentTitle('Tight Anal Sluts 4 (2017) 1080p'), 'Tight Anal Sluts 4');
  assert.equal(titleVolume('Rectal Workout #02'), 2);
  assert.equal(seriesBase('Rectal Workout 3'), 'rectalworkout');
  assert.equal(fileSceneNumber('Scene_04_1080p.mp4'), 4);
});

test('My Pack actor sanitising drops studio words and duplicate aliases', () => {
  assert.deepEqual(sanitizeActors(['Angel', 'Whitney Wright'], 'Evil Angel'), ['Whitney Wright']);
  assert.deepEqual(dedupeActors(['Maddy May', 'Maddy', 'Payton Preslee']), ['Maddy May', 'Payton Preslee']);
  assert.deepEqual(dedupeActors(['Anny Aurora', 'Anny Aurora']), ['Anny Aurora']);
});

test('My Pack apply archives, quarantines holds and removes empty folders', async t => {
  const backend = fakeBackend();
  backend.state.set('pack', { id: 'pack', parent_id: 'root', name: 'My Pack', kind: 'drive#folder', size: 0, duration: 0 });
  backend.state.set('actress-root', { id: 'actress-root', parent_id: 'root', name: 'Actress', kind: 'drive#folder', size: 0, duration: 0 });
  backend.state.set('vid1', { id: 'vid1', parent_id: 'pack', name: 'Scene_01_1080p.mp4', kind: 'drive#file', size: 123, duration: 1800 });
  backend.state.set('hold1', { id: 'hold1', parent_id: 'pack', name: 'hold.mp4', kind: 'drive#file', size: 50, duration: 60 });
  backend.state.set('empty1', { id: 'empty1', parent_id: 'pack', name: 'empty', kind: 'drive#folder', size: 0, duration: 0 });
  const plan = {
    scope: 'mypack', root_id: 'root', mypack_root_id: 'pack', actress_root_id: 'actress-root',
    actions: [
      { kind: 'mkdir', name: '_trash', parent_ref: null, ref: '_trash' },
      { kind: 'mkdir', name: 'My Pack', parent_ref: '_trash', ref: '_trash/My Pack' },
      { kind: 'mkdir', name: '待确认', parent_ref: '_trash', ref: '_trash/待确认' },
      { kind: 'mkdir', name: 'Jane Doe', parent_id: 'actress-root', ref: 'actress:Jane Doe' },
      { kind: 'move', file_id: 'hold1', is_folder: false, from_parent_id: 'pack', to_parent_id: '_trash/待确认', name: 'hold.mp4' },
      { kind: 'archive', file_id: 'vid1', is_folder: false, from_parent_id: 'pack', to_parent_id: 'actress:Jane Doe', target_name: 'EvilAngel-Title-Jane Doe-1080p.mp4', target_path: 'Actress/Jane Doe/EvilAngel-Title-Jane Doe-1080p.mp4', size: 123 },
      { kind: 'remove', file_id: 'empty1', is_folder: true, delete_safe: true },
    ],
    holds: [{ file_id: 'hold1', name: 'hold.mp4' }],
    skips: [],
  };
  const result = await applyActions(plan, { backend, logPath: path.join(temporary(t), 'log.jsonl') });
  assert.equal(result.ok, true);
  const archived = backend.state.get('vid1');
  assert.equal(archived.parent_id, 'new-Jane Doe');
  assert.equal(archived.name, 'EvilAngel-Title-Jane Doe-1080p.mp4');
  assert.equal(backend.state.get('hold1').parent_id, 'new-待确认');
  assert.equal(backend.state.has('empty1'), false);
  const verified = await verifyActions(plan, { backend });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));
  assert.equal(verified.archive_checked, 1);
  assert.equal(verified.hold_checked, 1);
  assert.equal(verified.mypack_remaining, 0);
});
