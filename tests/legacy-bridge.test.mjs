import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function write(root, relative, value) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
}
function csv(root, relative, rows) {
  const headers = Object.keys(rows[0]);
  const cell = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
  write(root, relative, [headers.join(','), ...rows.map(row => headers.map(h => cell(row[h])).join(','))].join('\n') + '\n');
}
function invoke(root, script, ...args) {
  return spawnSync(process.execPath, [path.join(repo, 'scripts', script), ...args], { cwd: root, encoding: 'utf8' });
}
function successful(root, script, ...args) {
  const result = invoke(root, script, ...args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
function fixture(root) {
  write(root, 'state/project.json', { phase: 'twitter' });
  write(root, 'state/tasks/TW-0001.json', {
    task_id: 'TW-0001', id: 'TW-0001', sha1: 'ABC', revision: 0,
    status: 'hold', next_action: 'source_discovery', evidence_refs: [],
    members: [{ review_id: 'TW-0001', file_id: 'fixture-file', path: 'My Twitter/old.mp4' }],
  });
  csv(root, 'reports/drive-index.csv', [{
    id: 'fixture-file', parent_id: 'source', name: 'old.mp4', path: 'My Twitter/old.mp4',
    hash: 'ABC', size_bytes: '10', duration_seconds: '2', width: '3', height: '4',
    entry_type: 'file', modified_time: 'old',
  }]);
  csv(root, 'reports/execution-2026-10-05/hold-review-index.csv', [{
    review_id: 'TW-0001', file_id: 'fixture-file', source_group: 'TW',
    current_review_status: 'hold', current_path: 'My Twitter/old.mp4',
    proposed_actor_paths: '', proposed_filename: '', confidence: '',
    // Deliberately contradict explicit state: history must not drive queue action.
    evidence_or_gap: 'Wave999 next_action: blocked_image_upload', work_date: '',
    path: 'My Twitter/old.mp4', tweet_url: '',
  }]);
  csv(root, 'reports/execution-2026-10-05/twitter-found-proposals.csv', [{
    file_id: 'fixture-file', status: 'hold', path: 'My Twitter/old.mp4',
    source_title: '', performers: '', scene: '', work_date: '', evidence: '',
    confidence: '', status_url: '', studio: '',
  }]);
  write(root, 'reports/execution-2026-10-05/manual-resolution-overrides.csv', 'file_id,status\n');
  write(root, 'reports/execution-2026-10-05/full-run.jsonl', '');
  write(root, 'EXECUTION_PROGRESS.md', 'Obsolete fixture history.\n');
  const file = {
    id: 'fixture-file', sha1: 'ABC', path: 'My Twitter/old.mp4', parentId: 'source',
    name: 'old.mp4', sizeBytes: 10, durationSeconds: 2, width: 3, height: 4,
  };
  const actions = [
    { op: 'rename', id: file.id, actionId: 'fixture-rename', from: 'old.mp4', to: 'new.mp4' },
    { op: 'mv', id: file.id, actionId: 'fixture-move', fromParent: 'source', toParent: 'found' },
  ];
  write(root, 'fixture/test-manifest.json', {
    runId: 'fixture-run', reviewId: 'TW-0001', file,
    target: { path: 'My Twitter/found/new.mp4', filename: 'new.mp4', parentId: 'found' },
    officialScene: { studio: 'Fixture', title: 'Ordinary source sample', performers: ['Sample'], releaseDate: '2026-10-01', sceneUrl: 'https://example.com' },
    evidence: { summary: 'Synthetic ordinary-media fixture; no media is accessed.', confidence: 'verified', imageEvidencePath: 'fixture/image.json' },
    actions, date: '2026-10-12', proposedActorPaths: ['Sample'],
  });
  write(root, 'fixture/remote.json', {
    runId: 'fixture-run', file,
    sourceRoot: { finished: true, idMatches: 1, sameSha1Matches: 1, totalItems: 1 },
    foundFolder: { id: 'found', hasContinuation: false, sameSha1Matches: 0, targetNameMatches: 0, items: 0 },
  });
  write(root, 'fixture/image.json', {
    reviewId: 'TW-0001', fileId: file.id, localFile: { sha1: 'ABC' },
    imageSearch: { negativeSearchClaimed: false },
  });
  write(root, 'fixture/test-postflight.json', {
    runId: 'fixture-run', readbackPassed: true, primaryCloudActionsCompleted: 2,
    duplicateCloudActionsCompleted: 0,
    primary: { ...file, parentId: 'found', name: 'new.mp4', modifiedTime: '2026-10-12T00:00:00Z' },
    sourceRoot: { finished: true, pages: 1, totalItems: 0, idCount: 0, sameSha1Count: 0 },
    foundFolder: { hasContinuation: false, idCount: 1, nameCount: 1, sameSha1Count: 1, items: 1 },
  });
}
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-legacy-bridge-'));
  t.after(() => {
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('pikpak-legacy-bridge-'));
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return root;
}

test('legacy queue, preflight and finalization share structured state and support idempotent retry', t => {
  const root = temporary(t);
  fixture(root);
  successful(root, 'pikpak_build_twitter_research_queue.mjs', 'queue.json');
  const queue = JSON.parse(fs.readFileSync(path.join(root, 'queue.json'), 'utf8'));
  assert.equal(queue.groups[0].nextAction, 'source_discovery');
  assert.equal(queue.groups[0].canonicalResearchId, 'TW-0001');
  successful(root, 'pikpak_prepare_twitter_archive.mjs', 'fixture/test-manifest.json', 'fixture/remote.json');
  const pre = JSON.parse(fs.readFileSync(path.join(root, 'fixture/test-preflight.json'), 'utf8'));
  assert.ok(pre.backups.every(b => b.destination.startsWith(path.join('runs', 'fixture-run', 'backups'))));
  assert.ok(pre.backups.every(b => !b.source.includes('EXECUTION_PROGRESS') && !b.source.includes('full-run.jsonl')));
  assert.equal(pre.structuredTask.revision, 0);
  const first = successful(root, 'pikpak_finalize_twitter_archive.mjs', 'fixture/test-manifest.json');
  assert.equal(first.localReadbackPassed, true);
  assert.equal(first.found, 1);
  const taskPath = path.join(root, 'state/tasks/TW-0001.json');
  const task = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
  assert.equal(task.status, 'complete');
  assert.equal(task.next_action, null);
  assert.equal(task.revision, 1);
  const baseline = fs.readFileSync(taskPath, 'utf8');
  const repeated = successful(root, 'pikpak_finalize_twitter_archive.mjs', 'fixture/test-manifest.json');
  assert.equal(repeated.idempotent, true);
  assert.equal(fs.readFileSync(taskPath, 'utf8'), baseline);
  const events = fs.readFileSync(path.join(root, 'reports/execution-2026-10-05/full-run.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(e => e.event === 'action-completed').length, 2);
  assert.ok(!fs.readFileSync(path.join(root, 'EXECUTION_PROGRESS.md'), 'utf8').includes('Obsolete fixture history'));
  for (const file of fs.readdirSync(path.join(root, 'state/transactions')).filter(f => f.endsWith('.json'))) {
    const txn = JSON.parse(fs.readFileSync(path.join(root, 'state/transactions', file), 'utf8'));
    assert.equal(txn.state, 'committed');
    assert.ok(txn.writes.every(w => !Object.hasOwn(w, 'content')));
    assert.ok(txn.writes.every(w => w.after_hash && Object.hasOwn(w, 'before_hash')));
  }
});

test('optimization phase blocks prepare and finalizer before archive output creation', t => {
  const root = temporary(t);
  write(root, 'state/project.json', { phase: 'workflow_optimization' });
  for (const [script, args] of [
    ['pikpak_prepare_twitter_archive.mjs', ['absent-manifest.json', 'absent-remote.json']],
    ['pikpak_finalize_twitter_archive.mjs', ['absent-manifest.json']],
  ]) {
    const result = invoke(root, script, ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Archive phase gate/);
  }
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
  assert.equal(fs.existsSync(path.join(root, 'fixture')), false);
  assert.equal(fs.existsSync(path.join(root, 'state/transactions')), false);
});

test('explicit Twitter pause blocks legacy prepare and finalizer before any transaction', t => {
  const root = temporary(t);
  write(root, 'state/project.json', { phase: 'twitter', twitter_paused: true });
  for (const [script, args] of [
    ['pikpak_prepare_twitter_archive.mjs', ['absent-manifest.json', 'absent-remote.json']],
    ['pikpak_finalize_twitter_archive.mjs', ['absent-manifest.json']],
  ]) {
    const result = invoke(root, script, ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Twitter is paused/);
  }
  assert.equal(fs.existsSync(path.join(root, 'runs')), false);
  assert.equal(fs.existsSync(path.join(root, 'state/transactions')), false);
});
