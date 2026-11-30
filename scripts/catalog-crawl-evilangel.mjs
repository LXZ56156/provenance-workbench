#!/usr/bin/env node
/**
 * Build an Evil Angel scene catalog from the public Algolia index used by the
 * site's own video listing. The index key is read from the live Edge page's
 * own network resource entry, so no key is hardcoded.
 *
 * Usage: node scripts/catalog-crawl-evilangel.mjs --output research/catalogs/evilangel.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN
  || path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe');
const INDEX = 'all_scenes_latest_desc';
const FILTERS = "(NOT availableOnSite:'evilangelpartners') AND (NOT categories.name:'Member Compilation') AND (compilation:'0') AND (upcoming:'0') AND compilation: 0";
const ATTRIBUTES = ['clip_id', 'title', 'description', 'length', 'release_date', 'date', 'movie_id', 'movie_title',
  'serie_name', 'studio_name', 'sitename', 'url_title', 'actors', 'female_actors', 'pictures', 'objectID',
  'compilation', 'upcoming', 'availableOnSite', 'clip_path', 'network_name'];

const option = (args, name, fallback = null) => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback;
const secondsToRuntime = seconds => {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total <= 0) return null;
  const hours = Math.floor(total / 3600), minutes = Math.floor((total % 3600) / 60), secs = total % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
};

function algoliaUrl() {
  const env = { ...process.env, AGENT_BROWSER_EXECUTABLE_PATH: process.env.AGENT_BROWSER_EXECUTABLE_PATH || EDGE };
  execFileSync(AGENT_BROWSER, ['open', 'https://www.evilangel.com/en/videos'], { encoding: 'utf8', timeout: 90000, env, shell: false });
  execFileSync(AGENT_BROWSER, ['eval', 'new Promise(resolve => setTimeout(() => resolve(location.href), 3500))'], { encoding: 'utf8', timeout: 60000, env, shell: false });
  const script = 'performance.getEntriesByType("resource").map(entry => entry.name).find(name => name.includes("algolia.net/1/indexes")) || ""';
  const stdout = execFileSync(AGENT_BROWSER, ['eval', script], { encoding: 'utf8', timeout: 60000, env, shell: false }).trim();
  const value = JSON.parse(stdout);
  if (!value || typeof value !== 'string' || !value.includes('algolia')) throw new Error('Could not find the live Algolia request URL');
  return value;
}

async function queryAll(url, onProgress) {
  const scenes = [];
  let page = 0, nbPages = 1, nbHits = null;
  while (page < nbPages && page < 200) {
    const body = { requests: [{ indexName: INDEX, hitsPerPage: 1000, page, query: '', filters: FILTERS, attributesToRetrieve: ATTRIBUTES }] };
    const response = await fetch(url, { method: 'POST', headers: {
      'content-type': 'text/plain', accept: 'application/json',
      referer: 'https://www.evilangel.com/', origin: 'https://www.evilangel.com',
    }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`Algolia HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const json = await response.json();
    const result = json.results?.[0];
    if (!result) throw new Error('Algolia response has no results');
    nbHits = result.nbHits; nbPages = result.nbPages;
    scenes.push(...result.hits);
    onProgress?.({ page, nbPages, nbHits, collected: scenes.length });
    page++;
  }
  return { scenes, nbHits, nbPages };
}

async function main() {
  const args = process.argv.slice(2);
  const output = option(args, 'output', 'research/catalogs/evilangel.json');
  const started = Date.now();
  const url = algoliaUrl();
  const { scenes: hits, nbHits, nbPages } = await queryAll(url, progress => console.log(JSON.stringify(progress)));
  const scenes = hits.map(hit => {
    const female = (hit.female_actors || []).map(actor => actor.name).filter(Boolean);
    const allActors = (hit.actors || []).map(actor => actor.name).filter(Boolean);
    return {
      url: hit.url_title && hit.clip_id ? `https://www.evilangel.com/en/video/evilangel/${hit.url_title}/${hit.clip_id}` : null,
      slug: hit.url_title || null,
      clip_id: hit.clip_id,
      object_id: hit.objectID,
      title: hit.title || null,
      models: female.length ? female : allActors,
      all_actors: allActors,
      runtime: secondsToRuntime(hit.length),
      runtime_seconds: Number(hit.length) || null,
      date: hit.release_date || null,
      movie_id: hit.movie_id,
      movie_title: hit.movie_title || null,
      series: hit.serie_name || null,
      studio: hit.studio_name || hit.network_name || null,
      site: hit.sitename || 'evilangel',
      description: hit.description ? String(hit.description).slice(0, 1200) : null,
      pictures: hit.pictures || null,
      compilation: hit.compilation,
      upcoming: hit.upcoming,
      available_on_site: hit.availableOnSite || [],
    };
  }).filter(scene => scene.url);

  const catalog = { site: 'evilangel', source: 'evilelangel public Algolia index via live Edge page',
    index: INDEX, filters: FILTERS, nb_hits: nbHits, nb_pages: nbPages,
    pages_fetched: nbPages, pagination_supported: true, scene_count: scenes.length,
    scenes, crawled_at_utc: new Date().toISOString(), fetched_via: 'algolia public index',
    elapsed_ms: Date.now() - started,
    quality: { with_title: scenes.filter(scene => scene.title).length,
      with_runtime: scenes.filter(scene => scene.runtime).length,
      with_models: scenes.filter(scene => scene.models.length).length,
      with_date: scenes.filter(scene => scene.date).length } };
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await fs.writeFile(path.resolve(output), `${JSON.stringify(catalog, null, 2)}\n`);
  console.log(JSON.stringify({ output: path.resolve(output), nb_hits: nbHits, scene_count: scenes.length,
    pages_fetched: nbPages, quality: catalog.quality, elapsed_ms: catalog.elapsed_ms }, null, 2));
}

main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
