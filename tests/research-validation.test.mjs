import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildPipelineRecord,
  extractKeys,
  writePipelineRecord
} from '../scripts/lib/research-pipeline.mjs';
import { buildPacket } from '../scripts/lib/research-packets.mjs';
import { applyResult, appendResultLedger, validateResult } from '../scripts/lib/research-validation.mjs';

const task = {
  schema_version: 1,
  task_id: 'TW-9001',
  revision: 3,
  status: 'hold',
  sha1: 'A'.repeat(40),
  members: [{ file_id: 'VOn5rNM8tRP0FPiCrrnnGpiEo2', path: 'My Twitter/Fan Mike Adriano Feed - Jessie Rogers Anal Lessons.mp4' }],
  metadata: {
    name: 'Fan Mike Adriano Feed - Jessie Rogers Anal Lessons.mp4',
    duration_seconds: '61',
    width: '1280',
    height: '720',
    status_url: 'https://x.com/madrianofeed/status/2030154312714694679'
  }
};

const candidate = {
  candidate_id: 'b25061903d189849',
  tier: 'B',
  official_url: 'https://www.evilangel.com/en/video/evilangel/Hellcats-5/17469',
  title: 'Hellcats 5',
  movie_title: 'Hellcats 5',
  series: 'Hellcats',
  performers: ['Jessie Rogers'],
  runtime_seconds: 66,
  runtime: '1:06',
  release_date: '2012-07-07',
  score: 55,
  reasons: ['model_in_name:jessie rogers'],
  tier_reasons: ['performer_exact'],
  metrics: {},
  conflicts: []
};

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'research-validation-'));
  const keys = extractKeys(task, { modelIndex: new Map(), seriesIndex: new Map() });
  keys.duration_seconds = 61;
  const { record: pipeline } = buildPipelineRecord(task, { keys, durationSource: 'task.metadata' });
  pipeline.stage = 'S2_TEXT_VERIFY';
  pipeline.candidates = [candidate];
  const candidatesRecord = {
    schema_version: 1, task_id: task.task_id, candidates: [candidate], weak_leads: []
  };
  const packet = buildPacket(task, pipeline, candidatesRecord, { runId: 'run-test', now: '2026-10-23T00:00:00.000Z' });
  await fs.mkdir(path.join(root, 'state', 'tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'research', 'items', task.task_id), { recursive: true });
  await fs.mkdir(path.join(root, 'runs', 'test'), { recursive: true });
  await fs.writeFile(path.join(root, 'state', 'tasks', `${task.task_id}.json`), JSON.stringify(task));
  await writePipelineRecord(root, task.task_id, pipeline);
  await fs.writeFile(path.join(root, 'research', 'items', task.task_id, 'candidates.json'), JSON.stringify(candidatesRecord));
  await fs.writeFile(path.join(root, 'research', 'items', task.task_id, 'packet.json'), JSON.stringify(packet));
  await fs.writeFile(path.join(root, 'runs', 'test', 'evidence.json'), JSON.stringify({ ok: true }));
  return { root, packet };
}

function goodResult(packet) {
  const route = packet.allowed_routes.find(route => route.provider === 'official_scene');
  return {
    schema_version: 1,
    task_id: task.task_id,
    packet_id: packet.packet_id,
    run_id: 'run-test',
    worker_id: 'worker-1',
    started_at_utc: '2026-10-23T00:00:00.000Z',
    completed_at_utc: '2026-10-23T00:05:00.000Z',
    old_next_route: null,
    attempts: [{
      attempt_id: 'attempt-1',
      route_id: route.route_id,
      provider: route.provider,
      query: route.query,
      url: route.url,
      observed_at: '2026-10-23T00:01:00.000Z',
      result_state: 'candidate',
      candidates: [candidate.official_url],
      supports: ['title', 'performer', 'runtime'],
      conflicts: [],
      evidence_ref: 'runs/test/evidence.json',
      next_route: null
    }],
    candidate_results: [{
      candidate_id: candidate.candidate_id,
      verdict: 'confirmed_text',
      fields: {
        title_match: true,
        movie_match: null,
        performer_match: true,
        release_date_match: null,
        runtime_match: true,
        scene_specific_credit: true,
        direct_status_bridge: false
      },
      official_url: candidate.official_url,
      supporting_evidence_refs: ['runs/test/evidence.json'],
      conflicts: [],
      notes: 'official page names the scene and performer'
    }],
    overall_verdict: 'confirmed_text',
    next_routes: [],
    evidence_refs: ['runs/test/evidence.json'],
    summary: 'Official page matches title, performer and runtime.'
  };
}

test('packet routes stay within the six-query and three-candidate limits', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.ok(packet.allowed_routes.length <= 6);
  assert.equal(new Set(packet.allowed_routes.map(route => route.route_id)).size, packet.allowed_routes.length);
  assert.ok(packet.candidates.length <= 3);
  assert.equal(packet.limits.max_queries, 6);
});

test('S3 packets cap allowed routes at two per round', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pipeline = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', task.task_id, 'pipeline.json'), 'utf8'));
  pipeline.stage = 'S3_KEY_EXPANSION';
  pipeline.candidates = [];
  const s3 = buildPacket(task, pipeline, { candidates: [], weak_leads: [] }, { runId: 's3-test', stage: pipeline.stage });
  assert.ok(s3.allowed_routes.length <= 2);
  assert.equal(s3.limits.max_queries, 2);
  assert.ok(s3.allowed_routes.length > 0);
  assert.ok(packet.allowed_routes.length <= 6);
});

test('valid confirmed result passes mechanical validation', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = goodResult(packet);
  await appendResultLedger(root, result);
  const validation = await validateResult(root, result);
  assert.equal(validation.ok, true, JSON.stringify(validation.failures));
});

test('validation rejects bad schema, duplicate queries, copied routes and bad refs', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const missing = goodResult(packet);
  await appendResultLedger(root, missing);
  delete missing.summary;
  assert.equal((await validateResult(root, missing)).ok, false);

  const duplicate = goodResult(packet);
  duplicate.attempts.push({ ...duplicate.attempts[0], attempt_id: 'attempt-2' });
  assert.equal((await validateResult(root, duplicate)).ok, false);

  const badRef = goodResult(packet);
  badRef.evidence_refs.push('runs/test/missing.json');
  assert.equal((await validateResult(root, badRef)).ok, false);

  const unknown = goodResult(packet);
  unknown.candidate_results[0].candidate_id = 'not-in-packet';
  assert.equal((await validateResult(root, unknown)).ok, false);

  const noCredit = goodResult(packet);
  noCredit.candidate_results[0].fields.performer_match = false;
  noCredit.candidate_results[0].fields.scene_specific_credit = false;
  assert.equal((await validateResult(root, noCredit)).ok, false);
});

test('validation requires a matching ledger entry for every query', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const validation = await validateResult(root, goodResult(packet));
  assert.equal(validation.ok, false);
  assert.ok(validation.failures.some(failure => failure.code === 'ledger_missing'));
});

test('applyResult merges new keys from an S3 result', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = goodResult(packet);
  result.overall_verdict = 'need_new_key';
  result.candidate_results = [];
  result.next_routes = [{
    route_id: 'new-title-route', provider: 'official_site_search',
    query: 'new scene title', expected_evidence: 'official scene page'
  }];
  result.new_keys = { titles: ['New Scene Title'], performers: ['New Performer'] };
  await appendResultLedger(root, result);
  const validation = await validateResult(root, result);
  assert.equal(validation.ok, true, JSON.stringify(validation.failures));
  const applied = await applyResult(root, result);
  assert.equal(applied.ok, true);
  assert.equal(applied.stage, 'S3_KEY_EXPANSION');
  const pipeline = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', task.task_id, 'pipeline.json'), 'utf8'));
  assert.ok(pipeline.keys.titles.includes('New Scene Title'));
  assert.ok(pipeline.keys.performers.includes('New Performer'));
  assert.equal(pipeline.key_expansion.new_keys.titles[0], 'New Scene Title');
});

test('validation rejects a copied old next route', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = { route_id: 'old-route', provider: 'official_site_search', query: 'old query', expected_evidence: 'x' };
  packet.pipeline.old_next_routes = [old];
  const result = goodResult(packet);
  await appendResultLedger(root, result);
  result.old_next_route = old;
  result.next_routes = [{ ...old }];
  const validation = await validateResult(root, result, { packet });
  assert.equal(validation.ok, false);
  assert.ok(validation.failures.some(failure => failure.code === 'copied_old_route'));
});

test('applyResult advances to S4, appends ledger and is idempotent', async t => {
  const { root, packet } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const result = goodResult(packet);
  await appendResultLedger(root, result);
  const first = await applyResult(root, result);
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.stage, 'S4_READY_VISUAL');
  const pipeline = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', task.task_id, 'pipeline.json'), 'utf8'));
  assert.equal(pipeline.stage, 'S4_READY_VISUAL');
  assert.equal(pipeline.attempts.length, 1);
  assert.equal(pipeline.decision.status, 'confirmed_text');
  const ledger = await fs.readFile(path.join(root, 'state', 'search-ledger', `${task.task_id}.jsonl`), 'utf8');
  assert.equal(ledger.trim().split(/\r?\n/).length, 1);
  const proposal = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', task.task_id, 'commit-proposal.json'), 'utf8'));
  assert.equal(proposal.patch.next_action, 'ready_for_visual_confirmation');
  const second = await applyResult(root, result);
  assert.equal(second.changed, false);
});
