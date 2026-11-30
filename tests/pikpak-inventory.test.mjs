import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { scanInventory, sanitizeFile, DEFAULT_ROOT_EXCLUSIONS } from '../scripts/lib/pikpak-inventory.mjs';

const item = (id, parent_id = '', extra = {}) => ({ id, parent_id, name: id, kind: 'drive#file', size: '12', hash: 'A'.repeat(40), ...extra });
const folder = (id, parent_id = '', name = id) => item(id, parent_id, { kind: 'drive#folder', name });
const read = file => fs.readFile(file, 'utf8').then(JSON.parse);
async function fixture(t) {
  const scanDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pikpak-inventory-'));
  t.after(() => fs.rm(scanDir, { recursive: true, force: true }));
  return scanDir;
}

test('one page is not complete; budget resumes from cursor, preserving case-sensitive IDs', async t => {
  const scanDir = await fixture(t), calls = [];
  const listPage = async (parent, token, limit) => {
    calls.push([parent, token, limit]);
    return token === '' ? { files: [item('A')], next_page_token: 'next' } : { files: [item('a')], next_page_token: '' };
  };
  const first = await scanInventory({ scanDir, listPage, maxPages: 1 });
  assert.equal(first.complete, false);
  assert.equal(first.directories[0].cursor, 'next');
  assert.equal(first.directories[0].ended_at_utc, null);
  const second = await scanInventory({ scanDir, listPage });
  assert.equal(second.complete, true);
  assert.equal(second.counts.objects, 2);
  assert.deepEqual(calls, [['', '', 500], ['', 'next', 500]]);
  assert.match(second.directories[0].started_at_utc, /Z$/);
  assert.match(second.directories[0].ended_at_utc, /Z$/);
  const third = await scanInventory({ scanDir, listPage: async () => { throw Error('must not relist'); } });
  assert.equal(third.api_calls_this_call, 0);
  assert.equal(third.complete, true);
});

test('a page saved before a checkpoint interruption is reused without a second API call', async t => {
  const scanDir = await fixture(t);
  let calls = 0;
  await assert.rejects(scanInventory({ scanDir,
    listPage: async () => { calls++; return { files: [item('one')] }; },
    onPageSaved: async () => { throw Error('simulated interruption'); }
  }), /simulated interruption/);
  const checkpoint = await read(path.join(scanDir, 'checkpoint.json'));
  assert.equal(checkpoint.directories[''].page_refs.length, 0);
  assert.equal(checkpoint.directories[''].complete, false);
  assert.equal((await fs.readdir(path.join(scanDir, 'pages'))).length, 1);
  const resumed = await scanInventory({ scanDir, listPage: async () => { calls++; throw Error('must reuse saved page'); } });
  assert.equal(calls, 1);
  assert.equal(resumed.complete, true);
  assert.equal(resumed.counts.objects, 1);
  assert.equal(resumed.api_calls_this_call, 0);
});

test('directory failures retain cursor and retry only failed/unlisted work', async t => {
  const scanDir = await fixture(t), calls = [];
  let blocked = true;
  const listPage = async (parent, token) => {
    calls.push([parent, token]);
    if (parent === '') return { files: [folder('bad'), folder('good')] };
    if (parent === 'bad' && blocked) throw Object.assign(Error('Bearer SECRET https://signed/SECRET'), { code: 'NETWORK_ERROR' });
    return { files: [item(`${parent}-file`, parent)] };
  };
  const first = await scanInventory({ scanDir, listPage, recursive: true });
  assert.equal(first.complete, false);
  assert.deepEqual(first.failures, [{ parent_id: 'bad', code: 'NETWORK_ERROR' }]);
  assert.equal(first.counts.completed_directories, 2);
  assert.equal((await fs.readFile(path.join(scanDir, 'checkpoint.json'), 'utf8')).includes('SECRET'), false);
  blocked = false;
  const second = await scanInventory({ scanDir, listPage, recursive: true });
  assert.equal(second.complete, true);
  assert.deepEqual(calls, [['', ''], ['bad', ''], ['good', ''], ['bad', '']]);
  assert.equal(second.counts.objects, 4);
});

test('malformed responses, duplicate IDs and parent mismatch cannot claim complete', async t => {
  for (const [code, response] of [
    ['INVALID_RESPONSE', {}],
    ['INVALID_RESPONSE', { files: [], next_page_token: {} }],
    ['DUPLICATE_ID', { files: [item('one'), item('one')] }],
    ['PARENT_MISMATCH', { files: [item('one', 'wrong')] }]
  ]) {
    const scanDir = await fixture(t);
    const result = await scanInventory({ scanDir, listPage: async () => response });
    assert.equal(result.complete, false, code);
    assert.equal(result.counts.pages, 0, code);
    assert.equal(result.failures[0].code, code);
    assert.deepEqual(await fs.readdir(path.join(scanDir, 'pages')), []);
  }
});

test('duplicate IDs across pages and cursor loops stop at the last valid checkpoint', async t => {
  for (const mode of ['duplicate', 'cycle']) {
    const scanDir = await fixture(t);
    let calls = 0;
    const result = await scanInventory({ scanDir, listPage: async (parent, token) => {
      calls++;
      if (!token) return { files: [item('one')], next_page_token: 'two' };
      return mode === 'duplicate' ? { files: [item('one')] } : { files: [], next_page_token: 'two' };
    } });
    assert.equal(result.complete, false);
    assert.equal(result.counts.pages, 1);
    assert.equal(result.directories[0].cursor, 'two');
    assert.equal(result.failures[0].code, mode === 'duplicate' ? 'DUPLICATE_ID' : 'CURSOR_CYCLE');
    assert.equal(calls, 2);
  }
});

test('only whitelisted scalar metadata is persisted, including exact bytes and raw timestamps', async t => {
  const scanDir = await fixture(t);
  const raw = item('safe', '', { size: '9007199254740993', created_time: '2026-10-14T10:00:00+08:00', modified_time: '2026-10-14T02:00:00.123Z',
    params: { duration: '180.5', width: '1920', height: '1080', task_id: 'task_A', url: 'https://signed/SECRET', platform_icon: 'SECRET' },
    audit: { status: 'STATUS_OK', message: 'SECRET', title: 'SECRET' }, medias: [{ link: { url: 'https://signed/SECRET' } }],
    thumbnail_link: 'SECRET', icon_link: 'SECRET', web_content_link: 'SECRET', credentials: { token: 'SECRET' }, arbitrary: 'SECRET' });
  const result = await scanInventory({ scanDir, listPage: async () => ({ files: [raw], credential: 'SECRET' }) });
  assert.equal(result.complete, true);
  const pageName = (await fs.readdir(path.join(scanDir, 'pages')))[0];
  const contents = await fs.readFile(path.join(scanDir, 'pages', pageName), 'utf8');
  assert.equal(contents.includes('SECRET'), false);
  const stored = JSON.parse(contents).files[0];
  assert.equal(stored.size, '9007199254740993');
  assert.equal(stored.created_time, raw.created_time);
  assert.deepEqual(stored.params, { duration: '180.5', width: '1920', height: '1080', task_id: 'task_A' });
  assert.deepEqual(stored.audit, { status: 'STATUS_OK' });
  assert.deepEqual(sanitizeFile(raw), stored); // Also supports standalone get --raw metadata.
});

test('the six root exclusions remain visible without being recursed; same name below root is allowed', async t => {
  const scanDir = await fixture(t), calls = [];
  const result = await scanInventory({ scanDir, recursive: true, listPage: async parent => {
    calls.push(parent);
    if (!parent) return { files: [...DEFAULT_ROOT_EXCLUSIONS.map((name, i) => folder(`excluded-${i}`, '', name)), folder('open')] };
    if (parent === 'open') return { files: [folder('nested', 'open', 'iPhone')] };
    return { files: [] };
  } });
  assert.equal(result.complete, true);
  assert.equal(result.scope, 'recursive_nonexcluded');
  assert.equal(result.counts.excluded_directories, 6);
  assert.deepEqual(calls, ['', 'open', 'nested']);
  assert.equal(result.directories.filter(d => d.excluded).every(d => !d.complete && d.pages === 0), true);
});

test('page budget includes failures and reports incomplete rather than exhausting all pending directories', async t => {
  const scanDir = await fixture(t);
  await scanInventory({ scanDir, recursive: true, maxPages: 1, listPage: async () => ({ files: [folder('a'), folder('b')] }) });
  let calls = 0;
  const result = await scanInventory({ scanDir, recursive: true, maxPages: 1, listPage: async () => { calls++; throw Error('SECRET'); } });
  assert.equal(calls, 1);
  assert.equal(result.complete, false);
  assert.equal(result.page_attempts_this_call, 1);
  assert.equal(result.failures[0].code, 'LIST_FAILED');
});

test('an active scan lock excludes another scanner and is never removed by the loser', async t => {
  const scanDir = await fixture(t);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { entered = resolve; });
  const first = scanInventory({ scanDir, listPage: async () => { entered(); await gate; return { files: [] }; } });
  await ready;
  await assert.rejects(scanInventory({ scanDir, listPage: async () => ({ files: [] }) }), { code: 'SCAN_LOCK_BUSY' });
  assert.equal((await read(path.join(scanDir, '.scan-lock/owner.json'))).pid, process.pid);
  release();
  assert.equal((await first).complete, true);
  await assert.rejects(fs.stat(path.join(scanDir, '.scan-lock')), { code: 'ENOENT' });
});

test('a scan cannot be resumed under a different root or recursion scope', async t => {
  const scanDir = await fixture(t);
  await scanInventory({ scanDir, listPage: async () => ({ files: [] }) });
  await assert.rejects(scanInventory({ scanDir, recursive: true, listPage: async () => ({ files: [] }) }), { code: 'SCAN_OPTIONS_MISMATCH' });
});

test('real text MIME parameters are valid metadata rather than a failed page', async t => {
  const scanDir=await fixture(t);
  const result=await scanInventory({scanDir,listPage:async()=>({files:[item('subtitle','',{mime_type:'text/plain; charset=utf-8'})]})});
  assert.equal(result.complete,true);assert.equal(result.failures.length,0);
  assert.equal(sanitizeFile(item('s','',{mime_type:'text/plain; charset="utf-8"'})).mime_type,'text/plain; charset="utf-8"');
});
