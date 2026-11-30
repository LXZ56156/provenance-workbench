import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCatalogDb, importCatalog, catalogStats, previewCandidates, sceneId, searchCatalogFts } from '../scripts/lib/catalog-db.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-db-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const studio = {
  id: 'fixture', name: 'Fixture', priority: 1, enabled: true, catalog_path: 'catalog.json',
  preview: { enabled: true, field: 'preview_images' },
};
const scenes = [
  { url: 'https://example.com/scene/1', slug: 'one', title: 'One', models: ['Alice'], date: '2026-01-01', runtime: '10:00', preview_images: ['https://cdn.example/1.jpg'] },
  { url: 'https://example.com/scene/1', slug: 'one', title: 'One duplicate', models: ['Alice'], date: '2026-01-01', runtime: '10:00', preview_images: ['https://cdn.example/1.jpg'] },
  { url: 'https://example.com/scene/2', slug: 'two', title: 'Two', models: ['Alice', 'Bob'], date: '2026-01-02', runtime: '11:00', preview_images: ['https://cdn.example/2.jpg'] },
  { url: 'https://example.com/scene/3', slug: 'three', title: 'Three', models: ['Bob'], date: '2026-01-03', runtime: '12:00', preview_images: ['https://cdn.example/3.jpg'] },
];

test('catalog import is idempotent, dedupes URLs and keeps performer links', t => {
  const root = temporary(t);
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const first = importCatalog(db, studio, { scene_count: 4, scenes }, { sourcePath: 'catalog.json', sourceHash: 'hash-1' });
  assert.equal(first.scene_count, 3);
  assert.equal(first.inserted, 3);
  assert.equal(first.duplicate_urls_skipped, 1);
  assert.equal(first.catalog_count_matches, false, 'declared count includes the duplicate');
  const stats = catalogStats(db);
  assert.equal(stats.totals.scenes, 3);
  assert.equal(stats.totals.performers, 2);
  const second = importCatalog(db, studio, { scene_count: 4, scenes }, { sourcePath: 'catalog.json', sourceHash: 'hash-1' });
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 3);
  assert.equal(catalogStats(db).totals.scenes, 3);
  const removed = importCatalog(db, studio, { scene_count: 2, scenes: scenes.slice(0, 1) }, { sourcePath: 'catalog.json', sourceHash: 'hash-2' });
  assert.equal(removed.removed, 2);
  assert.equal(catalogStats(db).totals.scenes, 1);
  const indexed = db.prepare('SELECT COUNT(*) AS c FROM scene_search').get().c;
  assert.equal(indexed, 1, 'FTS is refreshed after import');
  assert.equal(searchCatalogFts(db, { terms: ['one'], performers: ['Alice'] }).length, 1);
  db.close();
});

test('scene identity is stable and preview candidates are normalised', () => {
  assert.equal(sceneId('fixture', 'https://example.com/x'), sceneId('fixture', 'https://example.com/x'));
  assert.notEqual(sceneId('fixture', 'https://example.com/x'), sceneId('other', 'https://example.com/x'));
  const evil = {
    id: 'evilangel', preview: { enabled: true, field: 'pictures', base_url: 'https://transform.gammacdn.com/movies' },
  };
  const candidates = previewCandidates({ pictures: {
    resized: '/1/2/resized.jpg', '1920x1080': '/1/2/full.jpg',
    nsfw: { top: { '1920x1080': '/1/2/nsfw.jpg' } },
  } }, evil);
  assert.deepEqual(candidates, [
    'https://transform.gammacdn.com/movies/1/2/resized.jpg',
    'https://transform.gammacdn.com/movies/1/2/full.jpg',
    'https://transform.gammacdn.com/movies/1/2/nsfw.jpg',
  ]);
  assert.deepEqual(previewCandidates({ preview_images: ['//cdn.example/a.jpg', 'https://cdn.example/a.jpg'] }, studio),
    ['https://cdn.example/a.jpg']);
});

test('pervcity-style duplicate URL shards do not create duplicate scene rows', t => {
  const root = temporary(t);
  const db = openCatalogDb(path.join(root, 'catalog.sqlite'));
  const pervcity = { ...studio, id: 'pervcity', name: 'PervCity' };
  const duplicateCatalog = { scenes: [
    { url: 'https://pervcity.com/scene/a', slug: 'a', title: 'A' },
    { url: 'https://pervcity.com/scene/a', slug: 'a', title: 'A again' },
    { url: 'https://pervcity.com/scene/b', slug: 'b', title: 'B' },
  ] };
  const result = importCatalog(db, pervcity, duplicateCatalog, { sourcePath: 'pervcity.json', sourceHash: 'h' });
  assert.equal(result.scene_count, 2);
  assert.equal(result.duplicate_urls_skipped, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM scenes WHERE studio_id=?').get('pervcity').c, 2);
  assert.equal(db.prepare('SELECT COUNT(DISTINCT url) AS c FROM scenes WHERE studio_id=?').get('pervcity').c, 2);
  db.close();
});
