import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openCatalogDb } from '../scripts/lib/catalog-db.mjs';
import { buildOfficialCatalog, catalogOfficialResults } from '../scripts/lib/twitter-official-catalog.mjs';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-catalog-'));
  const dbPath = path.join(dir, 'catalog.sqlite');
  const db = openCatalogDb(dbPath);
  db.prepare(`INSERT INTO studios (id, name, priority, enabled, catalog_path, source_url, source_kind,
    config_json, source_sha256, imported_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('analonly', 'AnalOnly', 3, 1, 'research/catalogs/analonly.json',
      'https://tour.analonly.com/scenes', 'tour_scenes', '{}', 'sha', new Date().toISOString());
  db.prepare('INSERT INTO performers (id, name) VALUES (?, ?)').run('p1', 'Erin Everheart');
  db.prepare(`INSERT INTO scenes (id, studio_id, url, title, models_json, all_actors_json)
    VALUES (?, ?, ?, ?, ?, ?)`).run('analonly:1', 'analonly',
    'https://tour.analonly.com/scenes/erin-cant-get-enough-anal', 'Erin Can’t Get Enough Anal',
    JSON.stringify(['Erin Everheart']), JSON.stringify(['Erin Everheart']));
  db.prepare('INSERT INTO scene_performers (scene_id, performer_id) VALUES (?, ?)').run('analonly:1', 'p1');
  const filler = db.prepare(`INSERT INTO scenes (id, studio_id, url, title, models_json, all_actors_json)
    VALUES (?, ?, ?, ?, ?, ?)`);
  for (let index = 0; index < 40; index++) {
    filler.run(`analonly:filler-${index}`, 'analonly', `https://tour.analonly.com/scenes/filler-${index}`,
      `Filler Scene ${index}`, '[]', '[]');
  }
  db.close();
  return { dir, dbPath };
}

test('official catalog resolves an exact scene URL and keeps it a lead', () => {
  const { dir, dbPath } = fixture();
  try {
    const catalog = buildOfficialCatalog(dbPath);
    const rows = catalogOfficialResults({
      title: 'ANAL ONLY Erin Everheart cant get enough anal',
      performers: ['Erin Everheart'],
      studio_hints: ['analonly'],
    }, catalog, { studioId: 'analonly' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].url, 'https://tour.analonly.com/scenes/erin-cant-get-enough-anal');
    assert.equal(rows[0].catalog_scene, true);
    assert.ok(rows[0].catalog_score >= 45);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
