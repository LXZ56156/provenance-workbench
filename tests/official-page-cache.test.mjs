import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mergeCacheDocuments, mergeCacheShard } from '../scripts/lib/official-page-cache.mjs';

test('cache shard merge keeps all groups without replacing newer entries', () => {
  const base = { schema_version: 1, entries: {
    a: { status: 'official_found', updated_at_utc: '2026-10-27T10:00:00.000Z' },
    b: { status: 'official_weak', updated_at_utc: '2026-10-27T09:00:00.000Z' },
  } };
  const shard = { schema_version: 1, entries: {
    a: { status: 'stale', updated_at_utc: '2026-10-27T08:00:00.000Z' },
    b: { status: 'official_found', updated_at_utc: '2026-10-27T11:00:00.000Z' },
    c: { status: 'no_official_result', updated_at_utc: '2026-10-27T11:00:00.000Z' },
  } };
  const result = mergeCacheDocuments(base, shard);
  assert.equal(result.merged, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.document.entries.a.status, 'official_found');
  assert.equal(result.document.entries.b.status, 'official_found');
  assert.equal(result.document.entries.c.status, 'no_official_result');
});

test('parallel shard merge is atomic and removes only applied shards', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'official-cache-merge-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/official-page-cache.shards'), { recursive: true });
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await fs.writeFile(path.join(root, 'state/official-page-cache.json'), JSON.stringify({ schema_version: 1,
    entries: { existing: { status: 'official_found', updated_at_utc: '2026-10-27T10:00:00.000Z' } } }));
  await fs.writeFile(path.join(root, 'state/official-page-cache.shards/run-a.json'), JSON.stringify({ schema_version: 1,
    entries: { a: { status: 'official_weak', updated_at_utc: '2026-10-27T11:00:00.000Z' } } }));
  await fs.writeFile(path.join(root, 'state/official-page-cache.shards/run-b.json'), JSON.stringify({ schema_version: 1,
    entries: { b: { status: 'no_official_result', updated_at_utc: '2026-10-27T11:01:00.000Z' } } }));
  const a = await mergeCacheShard({ root, cacheRef: 'state/official-page-cache.json',
    shardRef: 'state/official-page-cache.shards/run-a.json' });
  const b = await mergeCacheShard({ root, cacheRef: 'state/official-page-cache.json',
    shardRef: 'state/official-page-cache.shards/run-b.json' });
  assert.equal(a.merged, 1);
  assert.equal(b.merged, 1);
  const document = JSON.parse(await fs.readFile(path.join(root, 'state/official-page-cache.json'), 'utf8'));
  assert.deepEqual(Object.keys(document.entries).sort(), ['a', 'b', 'existing']);
  await assert.rejects(fs.access(path.join(root, 'state/official-page-cache.shards/run-a.json')));
});
