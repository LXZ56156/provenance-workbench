import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorkflowStore } from '../scripts/lib/workflow-store.mjs';
import { ImageSearchSlots, MAX_ACTIVE_IMAGE_SEARCH_JOBS } from '../scripts/lib/image-search-slots.mjs';

test('project-wide search slots never exceed 20 across concurrent workers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-search-slots-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await new WorkflowStore(root).init();
  const slots = await new ImageSearchSlots(store).init();
  const requests = await Promise.all(Array.from({ length: 25 }, (_, index) =>
    slots.tryAcquire(`image-job-${index}`, { run: 'fixture', worker: `worker-${index}` })));
  assert.equal(MAX_ACTIVE_IMAGE_SEARCH_JOBS, 20);
  assert.equal(requests.filter(result => result.acquired && !result.existing).length, 20);
  assert.equal((await slots.active()).length, 20);
  assert.equal((await slots.tryAcquire('image-job-0', { run: 'fixture', worker: 'recovery' })).existing, true,
    'resuming the same job does not consume another slot');
  const waitingIndex = requests.findIndex(result => !result.acquired);
  assert.notEqual(waitingIndex, -1);
  const waitingId = `image-job-${waitingIndex}`;
  assert.equal((await slots.tryAcquire(waitingId, { run: 'fixture', worker: `worker-${waitingIndex}` })).acquired, false);
  await slots.release((await slots.active())[0]);
  assert.equal((await slots.tryAcquire(waitingId, { run: 'fixture', worker: `worker-${waitingIndex}` })).acquired, true);
  assert.equal((await slots.active()).length, 20);
});

test('per-engine caps stop one engine saturating the whole project', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-search-engine-slots-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = await new WorkflowStore(root).init();
  const slots = await new ImageSearchSlots(store, 'runs/image-search-browser-coordination/browser-slots.json',
    { maxEngineJobs: 12 }).init();
  for (let index = 0; index < 12; index++) {
    assert.equal((await slots.tryAcquire(`lens-${index}`, { run: 'fixture', worker: `w-${index}` },
      { engines: ['google_lens'] })).acquired, true);
  }
  const blocked = await slots.tryAcquire('lens-12', { run: 'fixture', worker: 'w-12' }, { engines: ['google_lens'] });
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.engine, 'google_lens');
  assert.equal(blocked.engine_limit, 12);
  assert.equal((await slots.tryAcquire('yandex-1', { run: 'fixture', worker: 'w-y' },
    { engines: ['yandex'] })).acquired, true);
});
