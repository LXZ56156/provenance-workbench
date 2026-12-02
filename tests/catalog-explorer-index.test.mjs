import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXPLORER = path.join(ROOT, 'data/catalog-explorer/explorer.sqlite');
const MIKE_SET = path.join(ROOT, 'data/catalog-explorer/mike-scene-set.json');
const SOURCES = path.join(ROOT, 'data/catalog-explorer/sources.json');
const BLACK_PREVIEWS = path.join(ROOT, 'data/catalog-explorer/black-previews.json');

function open() {
  return new DatabaseSync(EXPLORER, { readOnly: true });
}

test('explorer index materializes the confirmed Mike baseline', t => {
  assert.ok(fs.existsSync(EXPLORER), 'run scripts/build-explorer-index.mjs first');
  const db = open();
  t.after(() => db.close());
  const totals = db.prepare(`
    SELECT COUNT(*) AS total, SUM(is_mike) AS mike,
      SUM(CASE WHEN is_mike = 1 AND mike_confidence = 'confirmed' THEN 1 ELSE 0 END) AS explicit
    FROM scenes
  `).get();
  assert.ok(totals.total >= 24313, `expected total scenes >= 24313, got ${totals.total}`);
  assert.ok(totals.mike >= 5247, `expected mike scenes >= 5247, got ${totals.mike}`);
  assert.ok(totals.explicit >= 1194, `expected explicit Mike scenes >= 1194, got ${totals.explicit}`);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM scenes WHERE is_mike = 1 AND studio_id = 'bangbros'").get().n >= 442);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scenes WHERE is_mike = 1 AND (mike_evidence IS NULL OR mike_evidence = \'\')').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scenes WHERE is_mike = 1 AND (official_url IS NULL OR official_url = \'\')').get().n, 0);
});

test('explorer FTS supports title, actor and description search', t => {
  const db = open();
  t.after(() => db.close());
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM scene_fts').get().n >= 24313);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM scene_fts WHERE scene_fts MATCH 'creampie'").get().n > 0);
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM scene_fts WHERE scene_fts MATCH 'adriano'").get().n > 0);
  const snippet = db.prepare("SELECT snippet(scene_fts, 6, '[', ']', '...', 12) AS s FROM scene_fts WHERE scene_fts MATCH 'gaping' LIMIT 1").get();
  assert.ok(snippet?.s?.includes('['), 'description snippet should mark the match');
});

test('preview aggregates separate official gallery stills from storyboard cells', t => {
  const db = open();
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scene_previews WHERE kind = \'storyboard\' AND width >= 400').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scene_previews WHERE kind = \'gallery\' AND width < 600').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM (SELECT preview_id FROM scene_previews GROUP BY preview_id HAVING COUNT(*) > 1)').get().n, 0);
  const duplicateRemote = db.prepare(`
    SELECT COUNT(*) AS n FROM scenes s
    JOIN json_each(s.remote_previews_json) j
    JOIN scene_previews p ON p.scene_id = s.id AND p.url = j.value
    WHERE s.remote_previews_json IS NOT NULL AND s.remote_previews_json != '[]'
  `).get().n;
  assert.equal(duplicateRemote, 0, 'remote previews must not duplicate locally downloaded URLs');
  const evilangel = db.prepare("SELECT COUNT(*) AS n FROM scenes WHERE studio_id = 'evilangel' AND is_mike = 1 AND gallery_count >= 4").get();
  assert.equal(evilangel.n, 1, 'EvilAngel officially exposes one high-res still per scene');
});

test('detail gallery keeps the highest-resolution copy of each official frame', t => {
  const db = open();
  t.after(() => db.close());
  const trueanal = db.prepare(`SELECT width FROM scene_previews
    WHERE scene_id = 'trueanal:033179bc818273be' AND kind = 'gallery'`).all();
  assert.ok(trueanal.length >= 4);
  assert.ok(trueanal.every(row => row.width >= 1000), 'mjedge frames should resolve to 1920x1080');
  const swallowed = db.prepare(`SELECT width FROM scene_previews
    WHERE scene_id = 'swallowed:009d7f91416924a8' AND kind = 'gallery'`).all();
  assert.ok(swallowed.length >= 4);
  assert.ok(swallowed.every(row => row.width >= 600), 'swallowed detail should not show sub-600px thumbnails');
  const storyboardOnly = db.prepare(`SELECT gallery_count, storyboard_count FROM scenes
    WHERE id = 'evilangel:f0634bead91f8bec'`).get();
  assert.equal(storyboardOnly.storyboard_count, 6);
  assert.equal(storyboardOnly.gallery_count, 1, '100x56 storyboards must not count as gallery stills');
});

test('blank preview audit excludes black frames from the explorer', t => {
  const db = open();
  t.after(() => db.close());
  const blacklist = fs.existsSync(BLACK_PREVIEWS)
    ? JSON.parse(fs.readFileSync(BLACK_PREVIEWS, 'utf8'))
    : { black_paths: [] };
  for (const relative of (blacklist.black_paths || []).slice(0, 20)) {
    const count = db.prepare('SELECT COUNT(*) AS n FROM scene_previews WHERE path = ?').get(relative).n;
    assert.equal(count, 0, `black preview leaked into index: ${relative}`);
  }
  const scene = db.prepare("SELECT cover_path FROM scenes WHERE id = 'swallowed:9ba34166901e8b37'").get();
  assert.ok(scene?.cover_path);
  assert.notEqual(scene.cover_path, 'data/previews/swallowed/73/739e8d033a1019df70de6d450c9441b90b52ec8075629e3705cf6be7617d6753.jpg');
});

test('every valid Mike scene has an official or auto description', t => {
  const db = open();
  t.after(() => db.close());
  const missing = db.prepare(`SELECT COUNT(*) AS n FROM scenes
    WHERE is_mike = 1 AND is_valid_scene = 1 AND description_status = 'missing'`).get().n;
  assert.equal(missing, 0);
  assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM scenes
    WHERE is_mike = 1 AND is_valid_scene = 1 AND description_status = 'auto_summary'`).get().n >= 1);
  assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM scenes
    WHERE is_mike = 1 AND description_status = 'invalid'`).get().n >= 0);
  const cast = db.prepare(`SELECT name FROM scene_actors WHERE scene_id = 'allanal:31863e41275bccdc'`).all().map(row => row.name);
  assert.ok(cast.includes('Lola Grant'), 'cast override should be merged');
  assert.ok(cast.includes('Ginger Angel'), 'cast override should be merged');
});

test('source registry records the new-source audit conclusions', () => {
  assert.ok(fs.existsSync(SOURCES), 'run scripts/build-source-registry.mjs first');
  const registry = JSON.parse(fs.readFileSync(SOURCES, 'utf8'));
  assert.ok(registry.baseline_mike_scenes >= 5247);
  const byId = new Map(registry.external.map(item => [item.id, item]));
  assert.equal(byId.get('cum4k').status, 'excluded');
  assert.equal(byId.get('cum4k').audit.mike_scenes, 0);
  assert.equal(byId.get('realmikeadriano').status, 'unavailable');
  const dirty = registry.sources.find(item => item.id === 'dirtyauditions');
  assert.ok(dirty, 'DirtyAuditions should be an active catalog source');
  assert.equal(dirty.kind, 'dedicated_site');
  assert.ok(dirty.mike_scenes >= 250, `expected DirtyAuditions mike_scenes >= 250, got ${dirty.mike_scenes}`);
});

test('Mike scene set export is complete and evidence-labelled', () => {
  assert.ok(fs.existsSync(MIKE_SET), 'run scripts/export-mike-scene-set.py first');
  const payload = JSON.parse(fs.readFileSync(MIKE_SET, 'utf8'));
  assert.ok(payload.mike_scenes >= 5247);
  assert.ok(payload.explicit_cast_scenes >= 1194, `expected explicit_cast_scenes >= 1194, got ${payload.explicit_cast_scenes}`);
  assert.ok(payload.scenes.length >= 5247);
  for (const scene of payload.scenes) {
    assert.ok(scene.id, 'scene id');
    assert.ok(scene.evidence?.length, `evidence for ${scene.id}`);
    assert.ok(scene.evidence_level, `evidence level for ${scene.id}`);
    assert.ok(scene.confidence, `confidence for ${scene.id}`);
  }
});
