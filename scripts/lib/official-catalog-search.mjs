/**
 * FTS-backed official-catalog lookup.
 *
 * The public lookup should not hydrate all 23k scenes for every lead. FTS5
 * narrows the candidate set by title/performer tokens; the existing scoring
 * functions still decide the tier and score from the hydrated rows.
 */
import { openCatalogDb, searchCatalogFts } from './catalog-db.mjs';
import { buildPerformerIndex, buildSceneIndex } from './twitter-image-text.mjs';
import { catalogOfficialResults, prepareCatalogLead } from './twitter-official-catalog.mjs';

function parseJsonArray(value) {
  try {
    const rows = JSON.parse(value || '[]');
    return Array.isArray(rows) ? rows.filter(item => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function hydrateScenes(db, ids) {
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  const performerRows = db.prepare(`SELECT scene_id, performer_id FROM scene_performers
    WHERE scene_id IN (${placeholders})`).all(...ids);
  const performerIdsByScene = new Map();
  for (const row of performerRows) {
    if (!performerIdsByScene.has(row.scene_id)) performerIdsByScene.set(row.scene_id, new Set());
    performerIdsByScene.get(row.scene_id).add(String(row.performer_id));
  }
  return db.prepare(`SELECT id, studio_id, url, title, date, runtime, runtime_seconds,
    models_json, all_actors_json, preview_candidates_json, movie_title, series
    FROM scenes WHERE id IN (${placeholders})`).all(...ids).map(row => ({
    id: row.id,
    studio_id: row.studio_id,
    url: row.url,
    title: row.title,
    date: row.date,
    runtime: row.runtime,
    runtime_seconds: row.runtime_seconds,
    models: parseJsonArray(row.models_json),
    all_actors: parseJsonArray(row.all_actors_json),
    performer_ids: [...(performerIdsByScene.get(row.id) || [])],
    preview_images: parseJsonArray(row.preview_candidates_json),
    movie_title: row.movie_title,
    series: row.series,
  }));
}

export function openOfficialCatalogSearch(catalogPath) {
  const db = openCatalogDb(catalogPath);
  const performers = db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT sp.scene_id) AS scene_count
    FROM performers p LEFT JOIN scene_performers sp ON sp.performer_id = p.id GROUP BY p.id`).all();
  const performerIndex = buildPerformerIndex(performers,
    { totalScenes: db.prepare('SELECT COUNT(*) AS count FROM scenes').get()?.count || 0 });
  const studios = new Map(db.prepare('SELECT id, name FROM studios').all().map(row => [row.id, row.name]));
  let closed = false;
  return {
    results(lead, { studioId = null, limit = 3, minScore = 45 } = {}) {
      if (closed) throw new Error('Catalog search is closed');
      const prepared = prepareCatalogLead(lead, { performerIndex });
      if (!prepared) return [];
      const parsed = prepared.parsed;
      const terms = [...parsed.tokens, ...parsed.performers.map(performer => performer.name)];
      let ids = searchCatalogFts(db, { terms, performers: parsed.performers.map(performer => performer.name),
        studioId, limit: 1000 });
      if (!ids.length && studioId) {
        // A studio hint can be wrong. Keep the provider preference in ranking,
        // but do not hide a catalog scene under another official studio.
        ids = searchCatalogFts(db, { terms, performers: parsed.performers.map(performer => performer.name),
          limit: 1000 });
      }
      if (!ids.length) return [];
      const scenes = hydrateScenes(db, [...new Set(ids)]);
      const catalog = { scenes, studios, performerIndex, sceneIndex: buildSceneIndex(scenes) };
      return catalogOfficialResults(lead, catalog, { studioId, limit, minScore });
    },
    close() { if (!closed) { closed = true; db.close(); } },
    get db() { return db; },
  };
}
