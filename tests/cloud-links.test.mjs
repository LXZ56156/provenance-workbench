import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildCloudLinks, parseCsv } from '../scripts/build-cloud-links.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSV_HEADER = ['entry_type', 'id', 'parent_id', 'name', 'path', 'size_bytes', 'mime_type',
  'hash', 'created_time', 'modified_time', 'duration_seconds', 'width', 'height', 'trashed'];

function temporary() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-links-test-'));
}

function cleanup(t, root) {
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
}

function csvRow(values) {
  return CSV_HEADER.map(key => values[key] ?? '').join(',');
}

function mediaRow({ id, name, path: filePath = name, duration = 0, width = 1920, height = 1080, trashed = 'false' }) {
  return csvRow({
    entry_type: 'file', id, name, path: filePath, size_bytes: '1000000',
    created_time: '2024-01-01T00:00:00Z', modified_time: '2024-01-01T00:00:00Z',
    duration_seconds: String(duration), width: String(width), height: String(height), trashed,
  });
}

function writeFixture() {
  const root = temporary();
  const explorerPath = path.join(root, 'explorer.sqlite');
  const db = new DatabaseSync(explorerPath);
  db.exec(`
    CREATE TABLE scenes (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      studio_name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      movie_title TEXT,
      series TEXT,
      date_iso TEXT,
      runtime TEXT,
      runtime_seconds INTEGER NOT NULL DEFAULT 0,
      actors_json TEXT NOT NULL DEFAULT '[]',
      is_valid_scene INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE scene_actors (
      scene_id TEXT NOT NULL,
      performer_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'model',
      source TEXT NOT NULL DEFAULT 'catalog'
    );
  `);
  const insert = db.prepare(`INSERT INTO scenes
    (id, studio_id, studio_name, title, movie_title, series, date_iso, runtime, runtime_seconds, actors_json, is_valid_scene)
    VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 0, ?, 1)`);
  insert.run('test:alpha', 'teststudio', 'TestStudio', 'Alpha Beta Gamma', '2024-01-02', '30:00', '["Jane Doe"]');
  insert.run('test:delta', 'teststudio', 'TestStudio', 'Delta Epsilon Zeta', '2024-02-03', '30:00', '["Jane Doe"]');
  insert.run('test:coverage', 'teststudio', 'TestStudio',
    'Apples Bananas Cherries Dates Elderberries Figs', null, '30:00', '["Jane Doe"]');
  insert.run('test:weak', 'otherstudio', 'OtherStudio', 'Kiwi Lemon Mango', null, '30:00', '["Nobody Known"]');
  insert.run('test:dategate', 'teststudio', 'TestStudio',
    'Grape Melon Peach Words Here Now', '2024-01-01', '30:00', '["Jane Doe"]');
  insert.run('test:best', 'teststudio', 'TestStudio', 'Best Choice Test', '2024-03-03', '1:00:00', '["Jane Doe"]');
  db.close();

  const csvPath = path.join(root, 'drive-index.csv');
  fs.writeFileSync(csvPath, [
    CSV_HEADER.join(','),
    mediaRow({ id: 'valpha', name: 'TestStudio-Alpha Beta Gamma-Jane Doe-2024.01.02-1080p.mp4', duration: 1805 }),
    mediaRow({ id: 'vdelta', name: 'TestStudio-Delta Epsilon Zeta-Jane Doe-2024.02.03-1080p.mp4', duration: 300 }),
    mediaRow({ id: 'vcoverage', name: 'TestStudio-Apples Bananas Cherries Dates Elderberries-Jane Doe-1080p.mp4', duration: 1800 }),
    mediaRow({ id: 'vweak', name: 'Different-Kiwi Lemon Mango-1080p.mp4', duration: 1800 }),
    mediaRow({ id: 'vdate', name: 'TestStudio-Grape Melon Peach Words Here-Jane Doe-2023.01.01-1080p.mp4', duration: 1800 }),
    mediaRow({ id: 'vbest-clip', name: 'TestStudio-Best Choice Test-Jane Doe-TwitterClip-2024.03.03-1080p.mp4', duration: 60 }),
    mediaRow({ id: 'vbest-full', name: 'TestStudio-Best Choice Test-Jane Doe-2024.03.03-2160p.mp4', duration: 3595, width: 3840, height: 2160 }),
    mediaRow({ id: 'vcover', name: 'cover.jpg', duration: 0 }),
    mediaRow({ id: 'vtrashed', name: 'TestStudio-Trashed Title-Jane Doe-2024.01.01-1080p.mp4', duration: 1800, trashed: 'true' }),
    '',
  ].join('\n'));
  return { root, explorerPath, csvPath, outPath: path.join(root, 'cloud-links.sqlite') };
}

function open(outPath) {
  return new DatabaseSync(outPath, { readOnly: true });
}

test('parseCsv keeps quoted commas and escaped quotes', () => {
  const rows = parseCsv('a,b\n"one, two","say ""hi"""\n');
  assert.deepEqual(rows, [['a', 'b'], ['one, two', 'say "hi"']]);
});

test('buildCloudLinks applies gates and tiers on a fixture', t => {
  const fixture = writeFixture();
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const summary = buildCloudLinks({
    csvPath: fixture.csvPath,
    explorerPath: fixture.explorerPath,
    catalogPath: null,
    outPath: fixture.outPath,
    force: true,
  });
  assert.equal(summary.built, true);
  assert.equal(summary.cloud_videos, 7, 'non-video and trashed rows are excluded');
  assert.equal(summary.scenes_total, 6);
  assert.equal(summary.scenes_matched, 4);
  assert.deepEqual(summary.tiers, { complete: 2, clip: 1, likely: 1 });

  const db = open(fixture.outPath);
  try {
    const tiers = Object.fromEntries(db.prepare('SELECT scene_id, tier FROM scene_cloud').all()
      .map(row => [row.scene_id, row.tier]));
    assert.equal(tiers['test:alpha'], 'complete');
    assert.equal(tiers['test:delta'], 'clip');
    assert.equal(tiers['test:coverage'], 'likely');
    assert.equal(tiers['test:weak'], undefined, 'no strong evidence must be rejected');
    assert.equal(tiers['test:dategate'], undefined, 'date mismatch over 30 days needs 0.95 coverage');
    assert.equal(tiers['test:best'], 'complete');
    const best = db.prepare("SELECT file_id FROM scene_cloud WHERE scene_id = 'test:best'").get();
    assert.equal(best.file_id, 'vbest-full', 'complete full file must beat the clip');

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cloud_files').get().n, 7);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cloud_files WHERE file_id = 'vcover'").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cloud_files WHERE file_id = 'vtrashed'").get().n, 0);
    const alpha = db.prepare("SELECT parsed_json FROM cloud_files WHERE file_id = 'valpha'").get();
    const parsed = JSON.parse(alpha.parsed_json);
    assert.equal(parsed.studio, 'TestStudio');
    assert.equal(parsed.title, 'Alpha Beta Gamma');
    assert.equal(parsed.date, '2024-01-02');

    const meta = Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map(row => [row.key, row.value]));
    assert.equal(meta.cloud_videos, '7');
    assert.equal(meta.scenes_matched, '4');
    assert.equal(meta.tier_complete, '2');
  } finally {
    db.close();
  }
});

test('buildCloudLinks skips unchanged inputs unless forced', t => {
  const fixture = writeFixture();
  cleanup(t, fixture.root);
  const options = {
    csvPath: fixture.csvPath,
    explorerPath: fixture.explorerPath,
    catalogPath: null,
    outPath: fixture.outPath,
  };
  assert.equal(buildCloudLinks({ ...options, force: true }).built, true);
  const skipped = buildCloudLinks(options);
  assert.equal(skipped.built, false);
  assert.equal(skipped.skipped, true);
  assert.equal(buildCloudLinks({ ...options, force: true }).built, true);
});

test('full production build completes under 30 seconds', t => {
  const csvPath = path.join(ROOT, 'reports/drive-index.csv');
  const explorerPath = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
  if (!fs.existsSync(csvPath) || !fs.existsSync(explorerPath)) {
    t.skip('production snapshots not present');
    return;
  }
  const outDir = temporary();
  cleanup(t, outDir);
  const outPath = path.join(outDir, 'cloud-links-full.sqlite');
  const summary = buildCloudLinks({ csvPath, explorerPath, outPath, force: true });
  assert.equal(summary.built, true);
  assert.ok(summary.elapsed_ms < 30000, `full build took ${summary.elapsed_ms}ms`);
  assert.ok(summary.cloud_videos > 4000);
  assert.ok(summary.scenes_matched > 0);
  assert.ok(summary.tiers.complete > 0);
});

test('buildCloudLinks blocks actor mismatches and prefers full movie_title+actor over clip', t => {
  const root = temporary();
  cleanup(t, root);
  const explorerPath = path.join(root, 'explorer.sqlite');
  const db = new DatabaseSync(explorerPath);
  db.exec(`
    CREATE TABLE scenes (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      studio_name TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      movie_title TEXT,
      series TEXT,
      date_iso TEXT,
      runtime TEXT,
      runtime_seconds INTEGER NOT NULL DEFAULT 0,
      actors_json TEXT NOT NULL DEFAULT '[]',
      is_valid_scene INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE scene_actors (
      scene_id TEXT NOT NULL,
      performer_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'model',
      source TEXT NOT NULL DEFAULT 'catalog'
    );
  `);
  const insert = db.prepare(`INSERT INTO scenes
    (id, studio_id, studio_name, title, movie_title, series, date_iso, runtime, runtime_seconds, actors_json, is_valid_scene)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
  insert.run('ea:wrong-actor', 'evilangel', 'Evil Angel', 'Evil Cuckold #03, Scene #02', 'Evil Cuckold #03', 'Evil Cuckold', '2011-10-11', '39:07', 2347, '["Jasmine Blaze"]');
  insert.run('ea:wrong-num', 'evilangel', 'Evil Angel', 'Slut Auditions #03, Scene #04', 'Slut Auditions #03', 'Slut Auditions', '2017-03-06', '46:12', 2772, '["Mandy Muse"]');
  insert.run('ea:real-mandy', 'evilangel', 'Evil Angel', "Big-Assed Mandy's Anal Audition", 'Slut Auditions #03', 'Slut Auditions', '2017-03-04', '1:01:15', 3675, '["Mandy Muse"]');
  db.close();

  const csvPath = path.join(root, 'drive-index.csv');
  fs.writeFileSync(csvPath, [
    CSV_HEADER.join(','),
    mediaRow({
      id: 'f-mandy-4k',
      name: 'Evil Angel-Slut Auditions 3-Scene 02-Mandy Muse-2017-2160p.mp4',
      path: 'Actress/Mandy Muse/Evil Angel-Slut Auditions 3-Scene 02-Mandy Muse-2017-2160p.mp4',
      duration: 3675, width: 3840, height: 2160,
    }),
    mediaRow({
      id: 'f-mandy-clip',
      name: "Evil Angel-Slut Auditions #03-Big-Assed Mandy's Anal Audition-Mandy Muse-TwitterClip-Release2017.03.04-720p.mp4",
      path: "My Twitter/Evil Angel-Slut Auditions #03-Big-Assed Mandy's Anal Audition-Mandy Muse-TwitterClip-Release2017.03.04-720p.mp4",
      duration: 59, width: 1280, height: 720,
    }),
    '',
  ].join('\n'));
  const outPath = path.join(root, 'cloud-links.sqlite');
  const summary = buildCloudLinks({ csvPath, explorerPath, catalogPath: null, outPath, force: true });
  assert.equal(summary.built, true);

  const outDb = open(outPath);
  try {
    const rows = outDb.prepare('SELECT scene_id, file_id, tier FROM scene_cloud').all();
    assert.deepEqual(rows.map(r => r.scene_id), ['ea:real-mandy']);
    assert.equal(rows[0].file_id, 'f-mandy-4k', 'complete 4K file via movie_title+actor must beat TwitterClip');
    assert.equal(rows[0].tier, 'complete');
  } finally {
    outDb.close();
  }
});
