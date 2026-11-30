/**
 * Local official-catalog provider for external image-search leads.
 *
 * The catalog already contains public official scene URLs for the seven
 * supported studios. Matching a lead against that index is an official-page
 * lookup, not a scene confirmation: the workbench still requires visual
 * review before any archive action.
 */
import { openCatalogDb } from './catalog-db.mjs';
import {
  buildPerformerIndex, buildSceneIndex, cleanLeadTitle, extractPerformers, matchScenes,
  parseSceneNumber, studioHints, titleTokens,
} from './twitter-image-text.mjs';

function parseJsonArray(value) {
  try {
    const rows = JSON.parse(value || '[]');
    return Array.isArray(rows) ? rows.filter(item => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function buildOfficialCatalog(catalogPath) {
  const db = openCatalogDb(catalogPath);
  try {
    const performerIdsByScene = new Map();
    for (const row of db.prepare('SELECT scene_id, performer_id FROM scene_performers').all()) {
      if (!performerIdsByScene.has(row.scene_id)) performerIdsByScene.set(row.scene_id, new Set());
      performerIdsByScene.get(row.scene_id).add(String(row.performer_id));
    }
    const scenes = [];
    for (const row of db.prepare(`SELECT id, studio_id, url, title, date, runtime, runtime_seconds,
      models_json, all_actors_json, preview_candidates_json, movie_title, series FROM scenes`).all()) {
      scenes.push({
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
      });
    }
    const performers = db.prepare(`SELECT p.id, p.name, COUNT(DISTINCT sp.scene_id) AS scene_count
      FROM performers p LEFT JOIN scene_performers sp ON sp.performer_id = p.id GROUP BY p.id`).all();
    const studios = new Map();
    for (const row of db.prepare('SELECT id, name FROM studios').all()) studios.set(row.id, row.name);
    return {
      scenes,
      studios,
      performerIndex: buildPerformerIndex(performers, { totalScenes: scenes.length }),
      sceneIndex: buildSceneIndex(scenes),
    };
  } finally {
    db.close();
  }
}

export function prepareCatalogLead(lead, catalog) {
  const rawTitle = String(lead?.title || '').trim();
  if (!rawTitle) return null;
  const title = cleanLeadTitle(rawTitle, lead?.sources?.[0]?.url || '') || rawTitle;
  const parsed = {
    clean_title: title,
    performers: extractPerformers(`${title} ${(lead?.performers || []).join(' ')}`, catalog.performerIndex),
    tokens: [],
    studio_hints: [...new Set([...(lead?.studio_hints || []), ...studioHints(title, lead?.sources?.[0]?.url || '')])]
      .map(value => String(value).toLowerCase()),
    scene_number: parseSceneNumber(title),
    date: lead?.date || null,
    url: lead?.sources?.[0]?.url || '',
  };
  parsed.tokens = titleTokens(title, parsed.performers);
  return { title, parsed };
}

export function catalogOfficialResults(lead, catalog, { studioId = null, limit = 3, minScore = 45 } = {}) {
  if (!catalog?.sceneIndex || !catalog?.performerIndex) return [];
  const prepared = prepareCatalogLead(lead, catalog);
  if (!prepared) return [];
  const { parsed } = prepared;
  const matches = matchScenes([parsed], catalog.sceneIndex, catalog.performerIndex,
    { limit: Math.max(limit * 3, 12), minScore });
  const eligible = matches.filter(match => match.tier !== 'C');
  const preferred = studioId ? eligible.filter(match => match.scene.studio_id === studioId) : [];
  return (preferred.length ? preferred : eligible).slice(0, limit).map(match => {
    const scene = match.scene;
    let host = '';
    try { host = new URL(scene.url).hostname.toLowerCase(); } catch { /* keep empty */ }
    return {
      url: scene.url,
      title: scene.title,
      snippet: `catalog ${scene.studio_id}`,
      host,
      official: true,
      platform_id: scene.studio_id,
      platform_name: catalog.studios.get(scene.studio_id) || scene.studio_id,
      platform_priority: 0,
      catalog_scene: true,
      catalog_score: match.score,
      catalog_tier: match.tier,
      metrics: { ...match.metrics, catalog_reasons: match.reasons },
    };
  });
}

