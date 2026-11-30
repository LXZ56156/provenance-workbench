import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  CloudDurationResolver,
  buildPipelineRecord,
  extractKeys,
  listTaskRecords,
  parseFilename,
  profileTasks,
  readPipelineRecord,
  writePipelineRecord
} from '../scripts/lib/research-pipeline.mjs';

const taskRecord = (overrides = {}) => ({
  schema_version: 1,
  task_id: 'TW-9001',
  revision: 3,
  status: 'hold',
  next_action: null,
  blocker: null,
  resume_condition: null,
  evidence_refs: [],
  source_group: 'TW',
  sha1: 'A'.repeat(40),
  members: [{ review_id: 'TW-9001', file_id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', path: 'My Twitter/Fan Mike Adriano Feed - Jessie Rogers 👀.mp4' }],
  metadata: {
    name: 'Fan Mike Adriano Feed - Jessie Rogers 👀.mp4',
    duration_seconds: '',
    width: '1280',
    height: '720',
    size_bytes: '11050964',
    status_url: 'https://x.com/madrianofeed/status/2030154312714694679'
  },
  ...overrides
});

test('profile filename parsing keeps the title and account display', () => {
  const parsed = parseFilename('Fan Mike Adriano Feed - Jessie Rogers 👀.mp4');
  assert.equal(parsed.accountDisplay, 'Fan Mike Adriano Feed');
  assert.equal(parsed.title, 'Jessie Rogers 👀');
  assert.equal(parseFilename('https___t.co_lg5wxMEx32.mp4').title, 'https___t.co_lg5wxMEx32');
});

test('extractKeys profiles accounts, titles, tco token and product codes', () => {
  const keys = extractKeys(taskRecord(), { modelIndex: new Map(), seriesIndex: new Map() });
  assert.deepEqual(keys.titles, ['Jessie Rogers 👀']);
  assert.deepEqual(keys.accounts, ['madrianofeed']);
  assert.equal(keys.status_url, 'https://x.com/madrianofeed/status/2030154312714694679');
  assert.equal(keys.tco_token, null);
  assert.equal(keys.duration_seconds, null);
  assert.equal(keys.resolution, '1280x720');

  const tco = extractKeys(taskRecord({
    metadata: {
      ...taskRecord().metadata,
      name: 'gonzogoonslop 😵‍💫 - https___t.co_lg5wxMEx32.mp4',
      status_url: null
    }
  }), { modelIndex: new Map(), seriesIndex: new Map() });
  assert.equal(tco.tco_token, 'lg5wxMEx32');
  assert.deepEqual(tco.product_codes, []);
  assert.deepEqual(tco.accounts, []);

  const fc2 = extractKeys(taskRecord({
    metadata: {
      ...taskRecord().metadata,
      name: 'FC2-PPV-4566405-sample.mp4',
      status_url: null
    }
  }), { modelIndex: new Map(), seriesIndex: new Map() });
  assert.deepEqual(fc2.product_codes, ['FC2-PPV-4566405']);
});

test('catalog vocabulary fills performers and series without changing the title', () => {
  const context = {
    modelIndex: new Map([['jessie rogers', 'Jessie Rogers']]),
    seriesIndex: new Map([['jessie rogers', 'Jessie Rogers Series']]),
    genericModels: new Set()
  };
  const keys = extractKeys(taskRecord(), context);
  assert.deepEqual(keys.performers, ['Jessie Rogers']);
  assert.deepEqual(keys.series, ['Jessie Rogers Series']);
  assert.deepEqual(keys.titles, ['Jessie Rogers 👀']);
});

test('profile writes pipeline.json and is idempotent until an input changes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-profile-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'research', 'items', 'TW-9001'), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'tasks', 'TW-9001.json'), JSON.stringify(taskRecord()));
  await fs.writeFile(path.join(root, 'research', 'items', 'TW-9001', 'index.json'), JSON.stringify({
    task_id: 'TW-9001', evidence: [{ path: 'reports/evidence.json' }], summary_refs: ['reports/summary.md']
  }));
  const resolver = { resolve: async () => ({ duration: 61, source: 'pikpak_get', error: null }) };
  const first = await profileTasks(root, [taskRecord()], { resolver, catalogKeys: false, now: '2026-10-23T00:00:00.000Z' });
  assert.equal(first.tasks, 1);
  assert.equal(first.written, 1);
  const record = await readPipelineRecord(root, 'TW-9001');
  assert.equal(record.revision, 0);
  assert.equal(record.stage, 'S1_CANDIDATES');
  assert.equal(record.keys.duration_seconds, 61);
  assert.equal(record.profile.duration_source, 'pikpak_get');
  assert.deepEqual(record.profile.evidence_refs, ['reports/evidence.json', 'reports/summary.md']);
  assert.equal(record.missing_fields.includes('duration_seconds'), false);

  record.candidates = [{ candidate_id: 'abc', tier: 'B' }];
  await writePipelineRecord(root, 'TW-9001', record);
  const second = await profileTasks(root, [taskRecord()], {
    resolver, catalogKeys: false, now: '2026-10-23T00:01:00.000Z'
  });
  assert.equal(second.unchanged, 1);
  const preserved = await readPipelineRecord(root, 'TW-9001');
  assert.equal(preserved.revision, 0);
  assert.deepEqual(preserved.candidates, [{ candidate_id: 'abc', tier: 'B' }]);

  const changed = taskRecord({ metadata: { ...taskRecord().metadata, duration_seconds: '62' } });
  const third = await profileTasks(root, [changed], {
    resolver, catalogKeys: false, now: '2026-10-23T00:02:00.000Z'
  });
  assert.equal(third.written, 1);
  const updated = await readPipelineRecord(root, 'TW-9001');
  assert.equal(updated.revision, 1);
  assert.equal(updated.keys.duration_seconds, 62);
  assert.equal(updated.profile.duration_source, 'task.metadata');
  assert.deepEqual(updated.candidates, [{ candidate_id: 'abc', tier: 'B' }]);
});

test('missing duration is recorded explicitly and does not block candidate stage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-profile-missing-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'tasks', 'TW-9001.json'), JSON.stringify(taskRecord()));
  const resolver = { resolve: async () => ({ duration: null, source: 'unavailable', error: 'no duration in pikpak get' }) };
  const summary = await profileTasks(root, [taskRecord()], { resolver, catalogKeys: false });
  assert.equal(summary.duration_unavailable, 1);
  const record = await readPipelineRecord(root, 'TW-9001');
  assert.equal(record.stage, 'S1_CANDIDATES');
  assert.equal(record.profile.status, 'complete');
  assert.equal(record.profile.duration_source, 'unavailable');
  assert.equal(record.missing_fields.includes('duration_seconds'), true);
  assert.match(record.stage_reason, /duration unresolved/);
});

test('listTaskRecords defaults to hold and blocked only', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-profile-list-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  for (const [id, status] of [['TW-0001', 'hold'], ['TW-0002', 'blocked'], ['TW-0003', 'complete']]) {
    await fs.writeFile(path.join(root, 'state', 'tasks', `${id}.json`), JSON.stringify(taskRecord({ task_id: id, status })));
  }
  const tasks = await listTaskRecords(root);
  assert.deepEqual(tasks.map(task => task.task_id), ['TW-0001', 'TW-0002']);
});

test('CloudDurationResolver falls back to the parent listing when get omits duration', async () => {
  const resolver = new CloudDurationResolver({ bin: 'pikpak' });
  resolver.run = async args => {
    if (args[0] === 'get') {
      return { stdout: JSON.stringify({ parent_id: 'VNvB8y4nygcAerVbrVeOTGfpo1', params: {} }) };
    }
    if (args[0] === 'ls') {
      return { stdout: JSON.stringify({
        files: [{ id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', params: { duration: '61' } }],
        next_page_token: null
      }) };
    }
    throw new Error(`unexpected args ${args.join(' ')}`);
  };
  const resolved = await resolver.resolve(taskRecord());
  assert.equal(resolved.duration, 61);
  assert.equal(resolved.source, 'pikpak_ls_parent');
  assert.equal(resolved.file_id, 'VOn5rNM8tRP0FPiCrrnnGpiEo2');
});

test('buildPipelineRecord preserves a later stage when reprofiling', () => {
  const task = taskRecord();
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const existing = {
    ...buildPipelineRecord(task, { keys, durationSource: 'task.metadata' }).record,
    stage: 'S2_TEXT_VERIFY',
    revision: 4
  };
  const rebuilt = buildPipelineRecord(task, { keys, existing, durationSource: 'task.metadata' });
  assert.equal(rebuilt.record.stage, 'S2_TEXT_VERIFY');
  assert.equal(rebuilt.changed, false);
});
