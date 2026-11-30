import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCatalogDb, importCatalog } from '../scripts/lib/catalog-db.mjs';
import { openOfficialCatalogSearch } from '../scripts/lib/official-catalog-search.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'official-catalog-search-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'catalog.sqlite');
  const db = openCatalogDb(dbPath);
  const filler = Array.from({ length: 40 }, (_, index) => ({
    url: `https://tour.analonly.com/scenes/filler-${index}`, title: `Filler Scene ${index}`,
    models: [`Filler Performer ${index}`], date: '2021-08-22',
  }));
  importCatalog(db, { id: 'analonly', name: 'AnalOnly', priority: 3, catalog_path: 'analonly.json',
    preview: { enabled: false } }, { scenes: [
    { url: 'https://tour.analonly.com/scenes/erin-cant-get-enough-anal', title: 'Erin Can’t Get Enough Anal',
      models: ['Erin Everheart'], date: '2021-08-22' },
    { url: 'https://tour.analonly.com/scenes/unrelated-scene', title: 'Unrelated Scene',
      models: ['Someone Else'], date: '2021-08-22' },
    ...filler,
  ] }, { sourcePath: 'analonly.json', sourceHash: 'hash' });
  db.close();
  return dbPath;
}

test('FTS catalog search hydrates only matching official scenes', t => {
  const search = openOfficialCatalogSearch(fixture(t));
  try {
    const rows = search.results({ title: "Erin Can't Get Enough Anal",
      performers: ['Erin Everheart'], studio_hints: ['analonly'] }, { studioId: 'analonly' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://tour.analonly.com/scenes/erin-cant-get-enough-anal');
    assert.equal(rows[0].catalog_scene, true);
    assert.equal(search.results({ title: 'No Such Scene', performers: ['Nobody'] }, { studioId: 'analonly' }).length, 0);
  } finally { search.close(); }
});

test('FTS catalog search keeps a wrong studio hint from hiding another official scene', t => {
  const search = openOfficialCatalogSearch(fixture(t));
  try {
    const rows = search.results({ title: "Erin Can't Get Enough Anal",
      performers: ['Erin Everheart'], studio_hints: ['swallowed'] }, { studioId: 'swallowed' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].platform_id, 'analonly');
  } finally { search.close(); }
});
