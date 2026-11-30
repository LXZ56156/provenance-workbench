import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPipelineRecord, extractKeys, writePipelineRecord } from '../scripts/lib/research-pipeline.mjs';
import { planBatch } from '../scripts/lib/research-packets.mjs';

async function fixture(root, count = 10) {
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  for (let index = 1; index <= count; index++) {
    const taskId = `TW-90${String(index).padStart(2, '0')}`;
    const task = {
      task_id: taskId,
      revision: 1,
      status: 'hold',
      sha1: String(index).padStart(40, 'A'),
      members: [{ file_id: `file${index}`, path: `My Twitter/${taskId}.mp4` }],
      metadata: {
        name: `Fan Mike Adriano Feed - Performer ${index}.mp4`,
        duration_seconds: '61', width: '1280', height: '720',
        status_url: `https://x.com/test/status/${index}`
      }
    };
    await fs.writeFile(path.join(root, 'state', 'tasks', `${taskId}.json`), JSON.stringify(task));
    const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
    keys.duration_seconds = 61;
    const { record } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
    record.stage = 'S4_READY_VISUAL';
    record.candidates = [{
      candidate_id: `candidate-${index}`, tier: 'B',
      official_url: `https://www.evilangel.com/en/video/evilangel/Test-${index}/1`,
      title: `Test ${index}`, performers: [`Performer ${index}`],
      preview_images: [], score: 55, reasons: ['model_in_name']
    }];
    record.weak_leads = [];
    await writePipelineRecord(root, taskId, record);
  }
}

test('planBatch splits tasks into 5-10 task groups', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-groups-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fixture(root, 10);
  const result = await planBatch(root, {
    runId: 'group-test', stage: 'S4_READY_VISUAL', tiers: ['B'], limit: 10, groupSize: 5
  });
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups.map(group => group.tasks.length), [5, 5]);
  assert.deepEqual(result.groups.map(group => group.worker_id), ['worker-01', 'worker-02']);
  const dispatch = JSON.parse(await fs.readFile(path.join(root, 'runs', 'group-test', 'dispatch.json'), 'utf8'));
  assert.equal(dispatch.group_size, 5);
  assert.equal(dispatch.groups.length, 2);
  for (const task of dispatch.tasks) {
    assert.ok(task.group_id);
    assert.ok(task.worker_id);
  }
});

test('planBatch defaults to eight tasks per group', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-groups-default-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fixture(root, 10);
  const result = await planBatch(root, {
    runId: 'group-default', stage: 'S4_READY_VISUAL', tiers: ['B'], limit: 10
  });
  assert.deepEqual(result.groups.map(group => group.tasks.length), [8, 2]);
});
