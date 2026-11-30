import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  selectUpgradeTargets, classifyCandidate, chooseUpgradeCandidate, candidateSummary, buildPlanMarkdown,
} from '../scripts/lib/cloud-upgrade.mjs';
import { moveOldFile } from '../scripts/cloud-upgrade.mjs';

function fixture() {
  const cloudDb = new DatabaseSync(':memory:');
  cloudDb.exec(`
    CREATE TABLE cloud_files (
      file_id TEXT PRIMARY KEY, name TEXT, path TEXT, size INTEGER, duration INTEGER,
      width INTEGER, height INTEGER
    );
    CREATE TABLE scene_cloud (
      scene_id TEXT PRIMARY KEY, file_id TEXT, tier TEXT, score REAL
    );
  `);
  const file = cloudDb.prepare('INSERT INTO cloud_files VALUES (?, ?, ?, ?, ?, ?, ?)');
  const scene = cloudDb.prepare('INSERT INTO scene_cloud VALUES (?, ?, ?, ?)');
  file.run('f1', 'one.mp4', 'Actress/One/one.mp4', 1000, 900, 1280, 720);
  scene.run('s1', 'f1', 'complete', 95);
  file.run('f2', 'shared.mp4', 'Actress/Two/shared.mp4', 2000, 900, 854, 480);
  scene.run('s2', 'f2', 'complete', 90);
  scene.run('s3', 'f2', 'complete', 89);
  file.run('f3', 'hd.mp4', 'Actress/Three/hd.mp4', 3000, 900, 1920, 1080);
  scene.run('s4', 'f3', 'complete', 99);
  file.run('f4', 'clip.mp4', 'Actress/Four/clip.mp4', 4000, 900, 1280, 720);
  scene.run('s5', 'f4', 'likely', 80);
  file.run('f5', 'twitter.mp4', 'My Twitter/found/twitter.mp4', 5000, 900, 1280, 720);
  scene.run('s6', 'f5', 'complete', 70);

  const explorerDb = new DatabaseSync(':memory:');
  explorerDb.exec('CREATE TABLE scenes (id TEXT PRIMARY KEY, title TEXT, movie_title TEXT, series TEXT, studio_name TEXT, studio_id TEXT, date_iso TEXT, runtime TEXT, runtime_seconds INTEGER, actors_json TEXT)');
  const insert = explorerDb.prepare('INSERT INTO scenes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('s1', 'Scene One', null, null, 'Studio', 'studio', '2024-01-01', '15:00', 900, '["Jane Doe","Mike Adriano"]');
  return { cloudDb, explorerDb };
}

test('selects only unique complete low-resolution managed files', () => {
  const { cloudDb, explorerDb } = fixture();
  const result = selectUpgradeTargets({ cloudDb, explorerDb, maxHeight: 720 });
  assert.deepEqual(result.targets.map(item => item.scene_id), ['s1']);
  assert.equal(result.targets[0].current_file.height, 720);
  assert.deepEqual(result.targets[0].actors, ['Jane Doe', 'Mike Adriano']);
  const reasons = Object.fromEntries(result.skipped.map(item => [item.reason, (item.scene_ids || []).length]));
  assert.equal(reasons.shared_current_file, 2);
  assert.equal(reasons.outside_managed_roots, 1);
  cloudDb.close();
  explorerDb.close();
});

test('candidate selection requires a strictly higher resolution', () => {
  const current = 720;
  const candidates = [
    { info_hash: 'a'.repeat(40), resolution: 480, size_bytes: 9e9 },
    { info_hash: 'b'.repeat(40), resolution: 720, size_bytes: 9e9 },
    { info_hash: 'c'.repeat(40), resolution: 1080, size_bytes: 2e9, coverage: 0.9 },
    { info_hash: 'd'.repeat(40), resolution: 2160, size_bytes: 1e9, coverage: 0.9 },
  ];
  const best = chooseUpgradeCandidate(candidates, current);
  assert.equal(best.resolution, 2160);
  assert.equal(classifyCandidate(candidates[0], current).lower_resolution, true);
  assert.equal(classifyCandidate(candidates[1], current).same_resolution, true);
  assert.equal(classifyCandidate(candidates[2], current).higher_resolution, true);
  assert.equal(chooseUpgradeCandidate(candidates, 2160), null);
});

test('candidate summary omits magnets and plan markdown reports counts', () => {
  const summary = candidateSummary({
    info_hash: 'A'.repeat(40), title: 'Higher', resolution: 1080, size_bytes: 1024 ** 3,
    magnet: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), source: 'cilidog', coverage: 0.95,
    actor_hits: ['Jane Doe'], date_delta_days: 0,
  });
  assert.equal(summary.info_hash, 'a'.repeat(40));
  assert.equal('magnet' in summary, false);
  const markdown = buildPlanMarkdown({
    generated_at: '2026-01-01T00:00:00Z', cloud_snapshot_at: '2026-01-01T00:00:00Z',
    max_height: 720, run_dir: 'runs/test', skipped: [],
    items: [{
      scene_title: 'Scene One', actors: ['Jane Doe'], current_file: { height: 720 },
      best_candidate: summary, recommendation: 'upgrade',
    }],
  });
  assert.match(markdown, /可升级：1/);
  assert.match(markdown, /720→1080/);
});

test('old file move is confirmed by parent id and verifies the target folder', async () => {
  let moved = false;
  const backend = {
    async getRaw(id) {
      return { file: { id, name: 'old.mp4', parent_id: moved ? 'trash' : 'old-parent' } };
    },
    async moveMany(ids, parent) {
      assert.deepEqual(ids, ['old']);
      assert.equal(parent, 'trash');
      moved = true;
    },
    async list() { return { files: [] }; },
  };
  const result = await moveOldFile(backend, {
    file_id: 'new', old_file: { file_id: 'old', name: 'old.mp4' },
  }, 'trash');
  assert.equal(result.status, 'moved');
  assert.equal(result.file_id, 'old');
  assert.equal(moved, true);
});

test('old file move handles same file and already-trashed files', async () => {
  const same = await moveOldFile({}, {
    file_id: 'same', old_file: { file_id: 'same', name: 'same.mp4' },
  }, 'trash');
  assert.equal(same.status, 'skipped');
  assert.equal(same.reason, 'same_file');
  const backend = {
    async getRaw() { throw Object.assign(new Error('missing'), { code: 'FILE_NOT_FOUND' }); },
    async list() { return { files: [{ id: 'old', name: 'old.mp4' }] }; },
  };
  const already = await moveOldFile(backend, {
    file_id: 'new', old_file: { file_id: 'old', name: 'old.mp4' },
  }, 'trash');
  assert.equal(already.status, 'moved');
  assert.equal(already.reason, 'already_in_trash');
});
