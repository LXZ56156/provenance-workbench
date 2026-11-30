import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { analyzeImageSearchCoverage, buildImageSearchCoverage, taskIdsFromFramePath } from '../scripts/lib/image-search-coverage.mjs';

const run = promisify(execFile);
const now = '2026-10-18T06:00:00.000Z';
const sha = digit => digit.repeat(64);
const fileSha = digit => digit.repeat(40);
const project = { phase: 'twitter', twitter_paused: false };
const task = (id = 'TW-0001', patch = {}) => ({ task_id: id, revision: 7, status: 'hold', source_group: 'TW',
  sha1: fileSha('A'), next_action: 'collect_image_results', blocker: null, resume_condition: null,
  updated_at: '2026-10-17T00:00:00Z', evidence_refs: [], ...patch });
const engine = (status = 'ready', patch = {}) => ({ status, query_ready: true, full_frame_verified: true,
  matches: status === 'query_complete_no_links' ? [] : [{ url: 'https://publisher.example/scene' }], ...patch });
const job = (id = 'image-one', hash = sha('a'), patch = {}) => ({ id, revision: 3, input: { path: 'frames/TW0001-5s.png', sha256: hash },
  engines: { google_lens: engine(), yandex: engine() }, ...patch });
const analyze = options => analyzeImageSearchCoverage({ now, project, tasks: [task()], ...options });
const lookup = (report, id = 'TW-0001') => report.tasks.find(item => item.task_id === id);

test('path associations require an exact four-digit TW token, and are explicitly inferred', () => {
  assert.deepEqual(taskIdsFromFramePath('frames/TW0001-5s.png'), ['TW-0001']);
  for (const name of ['TW00010.png', 'NOTTW0001.png', 'TW0001backup.png', 'XTW-0001.png']) assert.deepEqual(taskIdsFromFramePath(name), []);
  const report = analyze({ jobs: [job()] });
  assert.equal(lookup(report).coverage.state, 'dual_engine_usable');
  assert.equal(lookup(report).associations[0].inferred, true);
  const unknown = analyze({ jobs: [job('image-two', sha('a'), { input: { path: 'TW00010.png', sha256: sha('a') } })] });
  assert.equal(lookup(unknown).coverage.state, 'coverage_unknown');
  assert.equal(lookup(unknown).coverage.unknown_is_unsearched, false);
});

test('a direct job reference and a conflicting path token block both task attributions', () => {
  const report = analyze({ tasks: [task('TW-0001', { evidence_refs: ['state/image-search/jobs/image-one.json'] }), task('TW-0002', { sha1: fileSha('B') })],
    jobs: [job('image-one', sha('a'), { input: { path: 'frames/TW0002-5s.png', sha256: sha('a') } })] });
  assert.equal(lookup(report).coverage.state, 'association_conflict');
  assert.equal(lookup(report, 'TW-0002').coverage.state, 'association_conflict');
  assert.equal(report.priority_queue.length, 0);
  assert.equal(report.frames[0].dual_engine_usable, false);
});

test('direct references work without filename conventions; missing history is unknown, never unsearched', () => {
  const report = analyze({ tasks: [task('TW-0001', { evidence_refs: ['state/image-search/jobs/image-one.json'] })],
    jobs: [job('image-one', sha('a'), { input: { path: 'frames/opaque.png', sha256: sha('a') } })] });
  assert.equal(lookup(report).coverage.state, 'dual_engine_usable');
  assert.equal(lookup(report).associations[0].kind, 'direct_job_reference');
  const missing = analyze({ tasks: [task('TW-0001', { evidence_refs: ['state/image-search/jobs/image-gone.json', 'archive/old-review.md'] })] });
  assert.equal(lookup(missing).coverage.state, 'coverage_unknown');
  assert.equal(lookup(missing).missing_evidence[0].reason, 'missing_referenced_job');
  assert.equal(lookup(missing).coverage.historical_evidence_refs_not_indexed, 1);
  assert.equal(missing.priority_queue.length, 0);
  assert.equal(missing.reconciliation_queue.length, 1);
});

test('usable full-frame results and explicit full-frame empty results count as technical completion', () => {
  const report = analyze({ jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('query_complete_no_links'), yandex: engine() } })] });
  assert.equal(lookup(report).coverage.state, 'dual_engine_usable');
  assert.equal(report.frames[0].engines.google_lens.observations[0].explicit_no_results, true);
  assert.equal(lookup(report).research.status, 'hold');
  assert.equal(report.priority_queue.length, 0);
});

test('unverified range, unready flags, and ready labels without matches do not establish coverage', () => {
  for (const state of [engine('ready', { full_frame_verified: false }), engine('ready', { query_ready: false }), engine('ready', { query_ready: undefined }), engine('ready', { matches: [] }), engine('query_complete_no_links', { full_frame_verified: false })]) {
    const report = analyze({ jobs: [job('image-one', sha('a'), { engines: { google_lens: state, yandex: engine() } })] });
    assert.equal(lookup(report).coverage.state, 'single_engine_usable');
    assert.equal(report.frames[0].dual_engine_usable, false);
  }
});

test('two single-engine successes on different frames are not a dual-engine complete frame', () => {
  const report = analyze({ jobs: [
    job('image-one', sha('a'), { engines: { google_lens: engine(), yandex: engine('blocked_policy', { full_frame_verified: false }) } }),
    job('image-two', sha('b'), { input: { path: 'frames/TW0001-20s.png', sha256: sha('b') }, engines: { google_lens: engine('blocked_policy', { full_frame_verified: false }), yandex: engine() } }),
  ] });
  assert.equal(lookup(report).coverage.state, 'single_engine_usable');
  assert.equal(report.summary.twitter_nonterminal.with_usable_dual_engine_frame, 0);
});

test('an engine SHA mismatch cannot be counted or automatically collected', () => {
  const report = analyze({ jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('ready', { input_sha256: sha('b') }), yandex: engine() } })] });
  assert.equal(lookup(report).coverage.state, 'single_engine_usable');
  assert.equal(lookup(report).suggested_steps[0].required_action, 'verify_input_identity');
  assert.equal(report.priority_queue.length, 0);
});

test('pending collection queues only the missing engine with current task and job revisions', () => {
  const report = analyze({ jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('awaiting_query', { full_frame_verified: false, tab_id: 'tab-1', attempt_id: 'attempt-1', matches: [] }), yandex: engine() } })] });
  assert.equal(report.priority_queue.length, 1);
  assert.deepEqual(report.priority_queue[0].missing_engines, ['google_lens']);
  assert.equal(report.priority_queue[0].required_action, 'collect_existing_query');
  assert.equal(report.priority_queue[0].task_revision, 7);
  assert.deepEqual(report.priority_queue[0].job_ids, ['image-one']);
  assert.equal(report.frames[0].engines.google_lens.observations[0].job_revision, 3);
});

test('paused projects, other phases, task leases and job leases never dispatch', () => {
  const pending = job('image-one', sha('a'), { engines: { google_lens: engine('queued', { full_frame_verified: false, matches: [] }), yandex: engine() } });
  for (const config of [{ ...project, twitter_paused: true }, { phase: 'organization' }]) {
    const report = analyze({ project: config, jobs: [pending] });
    assert.equal(lookup(report).execution.state, 'phase_paused');
    assert.equal(report.priority_queue.length, 0);
  }
  for (const expires_at of ['2026-10-18T07:00:00Z', 'invalid']) {
    const report = analyze({ tasks: [task('TW-0001', { claim: { expires_at } })], jobs: [pending] });
    assert.equal(report.priority_queue.length, 0);
    const leasedJob = analyze({ jobs: [{ ...pending, lease: { expires_at } }] });
    assert.equal(leasedJob.priority_queue.length, 0);
  }
  const expired = analyze({ tasks: [task('TW-0001', { claim: { expires_at: '2026-10-17T00:00:00Z' } })], jobs: [pending] });
  assert.equal(expired.priority_queue.length, 1);
});

test('waiting items do not wake on a missing job or stale/unspecified new evidence', () => {
  const waiting = task('TW-0001', { next_action: 'await_new_source_key' });
  const knownFrames = [{ task_id: 'TW-0001', sha256: sha('b'), path: 'frames/new.png', evidence_ref: 'runs/new-frame.json' }];
  for (const newEvidence of [[], [{ task_id: 'TW-0001', type: 'new_frame', sha256: sha('b') }], [{ task_id: 'TW-0001', type: 'new_frame', sha256: sha('b'), evidence_ref: 'runs/new-frame.json', purpose: 'different scene', observed_at: '2026-10-16T00:00:00Z' }]]) {
    const report = analyze({ tasks: [waiting], knownFrames, newEvidence });
    assert.equal(report.priority_queue.length, 0);
    assert.equal(lookup(report).execution.auto_dispatch_allowed, false);
  }
  const report = analyze({ tasks: [waiting], knownFrames, newEvidence: [{ task_id: 'TW-0001', type: 'new_frame', sha256: sha('b'), evidence_ref: 'runs/new-frame.json', purpose: 'check the independently observed later scene', observed_at: '2026-10-18T05:00:00Z' }] });
  assert.equal(report.priority_queue.length, 1);
  assert.equal(report.priority_queue[0].required_action, 'inspect_then_submit_once');
  assert.equal(report.priority_queue[0].new_evidence_ref, 'runs/new-frame.json');
});

test('duplicate SHA-1 tasks and duplicate SHA-256 frame records dispatch the work once', () => {
  const report = analyze({ tasks: [task(), task('TW-0002')],
    jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('queued', { matches: [], full_frame_verified: false }), yandex: engine() } })],
    knownFrames: [{ task_id: 'TW-0001', sha256: sha('a'), path: 'frames/copy.png' }] });
  assert.equal(report.frames.length, 1);
  assert.equal(report.file_groups.length, 1);
  assert.equal(report.priority_queue.length, 1);
  assert.deepEqual(report.priority_queue[0].alias_task_ids, ['TW-0001', 'TW-0002']);
  assert.equal(lookup(report, 'TW-0002').associations[0].kind, 'same_file_sha1_alias');
});

test('a known frame path with a conflicting SHA cannot silently bind to a job', () => {
  const report = analyze({ knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'frames/TW0001-5s.png', evidence_ref: 'runs/frame.json' }], jobs: [job()] });
  assert.equal(lookup(report).coverage.state, 'association_conflict');
  assert.equal(report.priority_queue.length, 0);
});

test('source SHA mismatches are explicit conflicts and do not replace file identity', () => {
  const report = analyze({ knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), source_sha1: fileSha('B'), path: 'new.png' }] });
  assert.equal(lookup(report).coverage.state, 'association_conflict');
  assert.equal(lookup(report).file_sha1, fileSha('A'));
  assert.equal(report.priority_queue.length, 0);
});

test('multiple candidate frames require one representative; backup frames are not all queued', () => {
  const frames = [{ task_id: 'TW-0001', sha256: sha('a'), path: 'frame1.png' }, { task_id: 'TW-0001', sha256: sha('b'), path: 'frame2.png' }];
  const unresolved = analyze({ knownFrames: frames });
  assert.equal(unresolved.priority_queue.length, 0);
  assert.equal(unresolved.deferred_queue[0].required_action, 'select_representative_frame');
  const selected = analyze({ knownFrames: [{ ...frames[0], selected_for_search: true }, frames[1]] });
  assert.equal(selected.priority_queue.length, 1);
  assert.equal(selected.priority_queue[0].frame_sha256, sha('a'));
});

test('a duplicate queued job cannot turn an existing engine policy block into an upload', () => {
  const report = analyze({ jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('blocked_policy', { full_frame_verified: false }), yandex: engine() } }),
    job('image-two', sha('a'), { engines: { google_lens: engine('queued', { full_frame_verified: false, matches: [] }), yandex: engine() } })] });
  assert.equal(report.priority_queue.length, 0);
  assert.equal(lookup(report).suggested_steps[0].required_action, 'respect_inherited_constraint');
});

test('incomplete inventories are explicit and cannot schedule a supposedly new SHA', () => {
  const report = analyze({ knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'frame.png' }], diagnostics: [{ type: 'missing_directory', path: 'state/image-search/jobs' }] });
  assert.equal(report.inventory_complete, false);
  assert.equal(report.summary.inventory_complete, false);
  assert.equal(report.priority_queue.length, 0);
  assert.ok(lookup(report).execution.gating_reasons.includes('inventory_incomplete'));
});

test('a missing directly referenced job gates a separately known frame instead of treating it as a fresh submission', () => {
  const report = analyze({ tasks: [task('TW-0001', { evidence_refs: ['state/image-search/jobs/image-missing.json'] })],
    knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'new.png', evidence_ref: 'runs/verified-frame.json' }] });
  assert.equal(report.priority_queue.length, 0);
  assert.equal(report.reconciliation_queue.length, 1);
  assert.ok(lookup(report).execution.gating_reasons.includes('missing_job_reference_requires_reconciliation'));
  assert.equal(lookup(report).suggested_steps[0].auto_dispatch, false);
});

test('an existing engine policy refusal follows the file SHA-1 to a new frame, even with a new evidence signal', () => {
  const report = analyze({ tasks: [task('TW-0001', { next_action: 'await_new_source_key' })],
    jobs: [job('image-one', sha('a'), { engines: { google_lens: engine('blocked_policy', { query_ready: false, full_frame_verified: false, matches: [] }), yandex: engine() } })],
    knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'new.png', selected_for_search: true, evidence_ref: 'runs/new-frame.json' }],
    newEvidence: [{ task_id: 'TW-0001', type: 'new_frame', sha256: sha('b'), evidence_ref: 'runs/new-frame.json', purpose: 'look for a different visible source key', observed_at: '2026-10-18T05:00:00Z' }] });
  assert.equal(report.priority_queue.some(item => item.missing_engines.includes('google_lens')), false);
  assert.equal(report.priority_queue.length, 1);
  assert.deepEqual(report.priority_queue[0].missing_engines, ['yandex']);
  const google = lookup(report).suggested_steps.find(item => item.frame_sha256 === sha('b') && item.missing_engines.includes('google_lens'));
  assert.equal(google.required_action, 'respect_inherited_constraint');
  assert.equal(google.constraint_evidence[0].kind, 'blocked_policy');
});

test('legacy constraint evidence survives the absence of a modern job and age restrictions apply to both engines', () => {
  const knownFrames = [{ task_id: 'TW-0001', sha256: sha('b'), path: 'new.png', evidence_ref: 'runs/old-frame.json' }];
  const policy = analyze({ knownFrames, knownConstraints: [{ task_id: 'TW-0001', file_sha1: fileSha('A'), engine: 'google_lens', kind: 'blocked_policy', evidence_ref: 'reports/legacy-refusal.json' }] });
  assert.deepEqual(policy.priority_queue[0].missing_engines, ['yandex']);
  assert.equal(lookup(policy).execution.engine_constraints.google_lens[0].evidence_ref, 'reports/legacy-refusal.json');
  const age = analyze({ knownFrames, knownConstraints: { constraints: [{ file_sha1: fileSha('A'), kind: 'blocked_age_verification', evidence_ref: 'reports/age-hold.json' }] } });
  assert.equal(age.priority_queue.length, 0);
  assert.equal(lookup(age).suggested_steps[0].required_action, 'respect_inherited_constraint');
  assert.deepEqual(lookup(age).suggested_steps[0].missing_engines, ['google_lens', 'yandex']);
});

test('a recovered historical frame is not relabeled unsubmitted merely because its modern job is missing', () => {
  const report = analyze({ knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'old.png', evidence_ref: 'reports/old-search.json', submission_history: 'unknown_historical_frame' }] });
  assert.equal(lookup(report).coverage.state, 'coverage_unknown');
  assert.equal(report.priority_queue.length, 0);
  assert.equal(lookup(report).suggested_steps[0].required_action, 'reconcile_historical_query');
  assert.deepEqual(lookup(report).coverage.unindexed_historical_frame_sha256s, [sha('b')]);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'image-coverage-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'state/tasks'), { recursive: true });
  await fs.mkdir(path.join(root, 'state/image-search/jobs'), { recursive: true });
  await fs.writeFile(path.join(root, 'state/project.json'), JSON.stringify(project));
  await fs.writeFile(path.join(root, 'state/tasks/TW-0001.json'), JSON.stringify(task()));
  return root;
}

test('filesystem and CLI read full directories without a 20-item truncation or modifying state', async t => {
  const root = await fixture(t);
  for (let n = 0; n < 25; n++) await fs.writeFile(path.join(root, `state/image-search/jobs/image-${n}.json`), JSON.stringify(job(`image-${n}`, n.toString(16).padStart(64, '0'))));
  await fs.writeFile(path.join(root, 'state/image-search/jobs/broken.json'), '{');
  const before = await fs.readFile(path.join(root, 'state/tasks/TW-0001.json'), 'utf8');
  const report = await buildImageSearchCoverage({ root, now });
  assert.equal(report.summary.unique_job_ids, 25);
  assert.equal(report.diagnostics[0].type, 'unreadable_json');
  const command = path.resolve('scripts/image-search-coverage.mjs');
  const { stdout } = await run(process.execPath, [command, '--root', root, '--summary', '--output', 'report/full.json', '--limit', '1']);
  assert.equal(JSON.parse(stdout).all.tasks, 1);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'report/full.json'), 'utf8')).tasks.length, 1);
  assert.equal(await fs.readFile(path.join(root, 'state/tasks/TW-0001.json'), 'utf8'), before);
  assert.deepEqual((await fs.readdir(path.join(root, 'state'))).sort(), ['image-search', 'project.json', 'tasks']);
  await assert.rejects(run(process.execPath, [command, '--root', root, '--output', 'state/project.json']), /cannot overwrite state/);
});

async function writeCoverageIndex(root, { missing = false, wrongHash = false } = {}) {
  await fs.mkdir(path.join(root, 'evidence'), { recursive: true });
  const frames = JSON.stringify([{ task_id: 'TW-0001', sha256: sha('b'), path: 'frames/known.png', evidence_ref: 'evidence/frames.json' }]);
  const constraints = JSON.stringify([{ task_id: 'TW-0001', file_sha1: fileSha('A'), engine: 'google_lens', kind: 'blocked_policy', evidence_ref: 'reports/historical-refusal.json' }]);
  await fs.writeFile(path.join(root, 'evidence/frames.json'), frames);
  if (!missing) await fs.writeFile(path.join(root, 'evidence/constraints.json'), constraints);
  const digest = content => crypto.createHash('sha256').update(content).digest('hex');
  await fs.writeFile(path.join(root, 'state/image-search/coverage-index.json'), JSON.stringify({ schema_version: 1,
    frame_refs: [{ path: 'evidence/frames.json', sha256: digest(frames) }],
    constraint_refs: [{ path: 'evidence/constraints.json', sha256: wrongHash ? sha('0') : digest(constraints) }] }));
}

test('default coverage loading preserves indexed frames and policy constraints without required CLI arguments', async t => {
  const root = await fixture(t);
  const absent = await buildImageSearchCoverage({ root, now });
  assert.equal(absent.coverage_index.status, 'not_migrated');
  assert.equal(absent.inventory_complete, true);
  await writeCoverageIndex(root);
  const report = await buildImageSearchCoverage({ root, now });
  assert.equal(report.coverage_index.status, 'loaded');
  assert.equal(report.inventory_complete, true);
  assert.equal(report.frames.length, 1);
  assert.equal(lookup(report).execution.engine_constraints.google_lens[0].kind, 'blocked_policy');
  assert.equal(report.priority_queue.some(item => item.missing_engines.includes('google_lens')), false);
  assert.deepEqual(report.priority_queue[0].missing_engines, ['yandex']);
});

test('an indexed reference that is missing or has changed hash forbids automatic submission', async t => {
  for (const options of [{ missing: true }, { wrongHash: true }]) {
    const root = await fixture(t);
    await writeCoverageIndex(root, options);
    const report = await buildImageSearchCoverage({ root, now });
    assert.equal(report.coverage_index.status, 'invalid');
    assert.equal(report.inventory_complete, false);
    assert.equal(report.priority_queue.length, 0);
    assert.ok(report.diagnostics.some(item => item.type === (options.missing ? 'coverage_index_reference_unreadable' : 'coverage_index_reference_hash_mismatch')));
    assert.ok(lookup(report).execution.gating_reasons.includes('inventory_incomplete'));
  }
});

test('a malformed index is diagnosed rather than treated as an absent migration', async t => {
  const root = await fixture(t);
  await fs.writeFile(path.join(root, 'state/image-search/coverage-index.json'), '{');
  const report = await buildImageSearchCoverage({ root, now, knownFrames: [{ task_id: 'TW-0001', sha256: sha('b'), path: 'new.png' }] });
  assert.equal(report.inventory_complete, false);
  assert.equal(report.coverage_index.status, 'invalid');
  assert.equal(report.priority_queue.length, 0);
});

test('a syntactically valid but broken indexed constraint row is not silently discarded', async t => {
  const root = await fixture(t);
  await writeCoverageIndex(root);
  await fs.writeFile(path.join(root, 'evidence/constraints.json'), '[{"task_id":"TW-0001","kind":"blocked_policy"}]');
  await fs.writeFile(path.join(root, 'state/image-search/coverage-index.json'), JSON.stringify({ schema_version: 1,
    frame_refs: [{ path: 'evidence/frames.json' }], constraint_refs: [{ path: 'evidence/constraints.json' }] }));
  const report = await buildImageSearchCoverage({ root, now });
  assert.equal(report.inventory_complete, false);
  assert.equal(report.priority_queue.length, 0);
  assert.ok(report.diagnostics.some(item => item.type === 'coverage_index_reference_unreadable'));
});

test('explicit empty CLI manifests merge with the index and cannot erase historical restrictions', async t => {
  const root = await fixture(t);
  await writeCoverageIndex(root);
  await fs.writeFile(path.join(root, 'empty.json'), '[]');
  const { stdout } = await run(process.execPath, [path.resolve('scripts/image-search-coverage.mjs'), '--root', root,
    '--frames', 'empty.json', '--constraints', 'empty.json']);
  const report = JSON.parse(stdout);
  assert.equal(report.coverage_index.status, 'loaded');
  assert.equal(report.frames.length, 1);
  assert.equal(lookup(report).execution.engine_constraints.google_lens[0].kind, 'blocked_policy');
  assert.equal(report.priority_queue.some(item => item.missing_engines.includes('google_lens')), false);
  assert.equal(report.constraints.length, 1);
});
