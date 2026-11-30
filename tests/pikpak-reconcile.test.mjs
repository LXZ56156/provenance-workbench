import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanInventory } from '../scripts/lib/pikpak-inventory.mjs';
import { reconcileInventory, INDEX_COLUMNS, serializeIndexRows } from '../scripts/lib/pikpak-reconcile.mjs';
import { parseCsv } from '../scripts/lib/workflow-store.mjs';

const hash = 'A'.repeat(40);
const file = (id, parent_id = '', extra = {}) => ({ id, parent_id, name: id, kind: 'drive#file', size: '12', hash, ...extra });
const folder = (id, parent_id = '', name = id) => file(id, parent_id, { name, kind: 'drive#folder', size: '0', hash: '' });
const row = (id, parent_id = '', extra = {}) => ({ ...Object.fromEntries(INDEX_COLUMNS.map(key => [key, ''])), entry_type: 'file', id, parent_id, name: id, path: id, size_bytes: '12', hash, trashed: 'false', ...extra });
async function fixture(t) {
  const scanDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pikpak-reconcile-'));
  t.after(() => fs.rm(scanDir, { recursive: true, force: true }));
  return scanDir;
}
async function scan(t, listing, options = {}) {
  const scanDir = await fixture(t);
  await scanInventory({ scanDir, listPage: async (parent, token) => listing[parent]?.[token] ?? { files: [] }, ...options });
  return scanDir;
}

test('partial scope updates observed IDs but cannot remove unseen direct children', async t => {
  const listing = { '': { '': { files: [file('new')], next_page_token: 'tail' }, tail: { files: [] } } };
  const scanDir = await scan(t, listing, { maxPages: 1 });
  const existingRows = [row('old')];
  const partial = await reconcileInventory({ scanDir, existingRows });
  assert.equal(partial.summary.complete, false);
  assert.equal(partial.nextRows.length, 2);
  assert.equal(partial.no_longer_listed.length, 0);
  await scanInventory({ scanDir, listPage: async (parent, token) => listing[parent][token] });
  const complete = await reconcileInventory({ scanDir, existingRows });
  assert.equal(complete.summary.complete, true);
  assert.deepEqual(complete.nextRows.map(r => r.id), ['new']);
  assert.equal(complete.no_longer_listed[0].id, 'old');
  assert.equal(complete.no_longer_listed[0].deletion_inferred, false);
});

test('excluded and unknown coverage is retained; a missing old root folder cannot erase its cached subtree', async t => {
  const scanDir = await scan(t, { '': { '': { files: [folder('excluded', '', 'iPhone')] } } }, { recursive: true });
  const existingRows = [row('lost-folder', '', { entry_type: 'folder' }), row('unknown-child', 'lost-folder', { path: 'lost-folder/unknown-child' }),
    row('excluded', '', { entry_type: 'folder', name: 'iPhone', path: 'iPhone', hash: '', size_bytes: '0' }), row('excluded-child', 'excluded', { path: 'iPhone/excluded-child' }),
    row('trashed-old', '', { trashed: 'true' })];
  const result = await reconcileInventory({ scanDir, existingRows });
  assert.equal(result.summary.complete, true);
  assert.deepEqual(result.no_longer_listed.map(r => r.id), ['lost-folder']);
  assert.deepEqual(result.nextRows.map(r => r.id), ['unknown-child', 'excluded', 'excluded-child', 'trashed-old']);
  assert.equal(result.nextRows.find(r => r.id === 'excluded-child').path, 'iPhone/excluded-child');
});

test('move and rename update the same case-sensitive ID without treating the same hash as another identity', async t => {
  const scanDir = await scan(t, { '': { '': { files: [folder('Dest')] } }, Dest: { '': { files: [file('A', 'Dest', { name: 'renamed.mp4' })] } } }, { recursive: true });
  const existingRows = [row('Dest', '', { entry_type: 'folder', hash: '', size_bytes: '0' }), row('A', '', { name: 'old.mp4', path: 'old.mp4' }), row('a')];
  const result = await reconcileInventory({ scanDir, existingRows });
  const change = result.changes.updated.find(r => r.id === 'A');
  assert.equal(change.moved, true);
  assert.equal(change.renamed, true);
  assert.equal(change.content_identity_changed, false);
  assert.equal(result.nextRows.find(r => r.id === 'A').path, 'Dest/renamed.mp4');
  assert.deepEqual(result.no_longer_listed.map(r => r.id), ['a']);
  assert.equal(result.changes.added.length, 0);
});

test('current parent names rebuild descendant paths; an ancestor rename does not imply a child rename', async t => {
  const scanDir = await scan(t, { '': { '': { files: [folder('dir', '', 'New Folder')] } }, dir: { '': { files: [file('child', 'dir')] } } }, { recursive: true });
  const result = await reconcileInventory({ scanDir, existingRows: [row('dir', '', { entry_type: 'folder', name: 'Old Folder', path: 'Old Folder', size_bytes: '0', hash: '' }), row('child', 'dir', { path: 'Old Folder/child' })] });
  const change = result.changes.updated.find(c => c.id === 'child');
  assert.equal(change.renamed, false);
  assert.equal(change.moved, false);
  assert.deepEqual(change.changed_fields, ['path']);
  assert.equal(result.nextRows.find(r => r.id === 'child').path, 'New Folder/child');
});

test('missing optional metadata preserves cached video fields; duration changes are metadata only', async t => {
  const scanDir = await scan(t, { '': { '': { files: [file('video', '', { hash: '', mime_type: '', params: { duration: '181' } })] } } });
  const previous = row('video', '', { duration_seconds: '180', width: '1920', height: '1080', mime_type: 'video/mp4', reviewed: 'yes' });
  const before = structuredClone(previous);
  const result = await reconcileInventory({ scanDir, existingRows: [previous] });
  assert.deepEqual(previous, before);
  assert.equal(result.nextRows[0].hash, hash);
  assert.equal(result.nextRows[0].mime_type, 'video/mp4');
  assert.equal(result.nextRows[0].width, '1920');
  assert.equal(result.nextRows[0].height, '1080');
  assert.equal(result.nextRows[0].reviewed, 'yes');
  assert.deepEqual(result.changes.updated[0].changed_fields, ['duration_seconds']);
  assert.equal(result.changes.updated[0].content_identity_changed, false);
});

test('hash comparisons ignore hex case, bytes stay exact beyond Number precision, and type transitions are explicit', async t => {
  const scanDir = await scan(t, { '': { '': { files: [file('case', '', { hash: hash.toLowerCase() }),
    file('changed', '', { hash: 'B'.repeat(40), size: '9007199254740993' }), folder('type')] } } });
  const result = await reconcileInventory({ scanDir, existingRows: [row('case'), row('changed', '', { size_bytes: '9007199254740992' }), row('type', '', { duration_seconds: '180', mime_type: 'video/mp4' }), row('child', 'type', { path: 'type/child' })] });
  assert.equal(result.changes.updated.find(c => c.id === 'case').content_identity_changed, false);
  assert.deepEqual(result.changes.updated.find(c => c.id === 'changed').content_identity_fields, ['hash', 'size_bytes']);
  assert.equal(result.nextRows.find(r => r.id === 'changed').size_bytes, '9007199254740993');
  assert.deepEqual(result.changes.updated.find(c => c.id === 'type').content_identity_fields, ['entry_type', 'size_bytes']);
  assert.equal(result.nextRows.find(r => r.id === 'type').duration_seconds, '');
  assert.equal(result.nextRows.some(r => r.id === 'child'), true); // This new folder's children were not scanned.
});

test('a nonroot scan requires a verified path anchor and does not touch objects outside its parent coverage', async t => {
  const scanDir = await scan(t, { RootID: { '': { files: [file('new', 'RootID')] } } }, { rootId: 'RootID' });
  const existingRows = [row('RootID', '', { entry_type: 'folder', path: 'Old anchor' }), row('gone', 'RootID'), row('outside', 'rootid')];
  await assert.rejects(reconcileInventory({ scanDir, existingRows }), { code: 'ROOT_PATH_REQUIRED' });
  const result = await reconcileInventory({ scanDir, existingRows, rootPath: 'My Pack/Current Folder' });
  assert.equal(result.nextRows.find(r => r.id === 'new').path, 'My Pack/Current Folder/new');
  assert.equal(result.nextRows.some(r => r.id === 'outside'), true);
  assert.deepEqual(result.no_longer_listed.map(r => r.id), ['gone']);
});

test('corrupted cursor/completion evidence is rejected rather than producing missing objects', async t => {
  const scanDir = await scan(t, { '': { '': { files: [] } } });
  const checkpointFile = path.join(scanDir, 'checkpoint.json');
  const checkpoint = JSON.parse(await fs.readFile(checkpointFile, 'utf8'));
  checkpoint.directories[''].cursor = 'wrong';
  await fs.writeFile(checkpointFile, JSON.stringify(checkpoint));
  await assert.rejects(reconcileInventory({ scanDir, existingRows: [row('old')] }), { code: 'INVALID_INVENTORY' });
});

test('duplicate cached IDs are rejected; same-hash distinct IDs are valid', async t => {
  const scanDir = await scan(t, { '': { '': { files: [file('A'), file('a')] } } });
  await assert.rejects(reconcileInventory({ scanDir, existingRows: [row('A'), row('A')] }), { code: 'DUPLICATE_INDEX_ID' });
  assert.equal((await reconcileInventory({ scanDir, existingRows: [] })).nextRows.length, 2);
});

test('CSV output round-trips multiline/quoted names through the existing parser and reconciliation performs no writes', async t => {
  const name = 'comma, "quoted"\r\nname';
  const scanDir = await scan(t, { '': { '': { files: [file('one', '', { name })] } } });
  const checkpointFile = path.join(scanDir, 'checkpoint.json');
  const before = await fs.readFile(checkpointFile, 'utf8');
  const result = await reconcileInventory({ scanDir, existingRows: [] });
  assert.equal(await fs.readFile(checkpointFile, 'utf8'), before);
  assert.deepEqual(parseCsv(serializeIndexRows(result.nextRows)), result.nextRows);
  assert.equal(result.nextRows[0].name, name);
});
