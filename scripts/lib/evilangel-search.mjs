/**
 * Public EvilAngel site-search adapter.
 *
 * The public tour page exposes a short-lived Algolia search config in
 * `window.env`. This module reads that public page, queries the same public
 * scene index with the documented search key, and returns official scene
 * links. It does not log or persist the key and does not touch member pages.
 */
const PAGE_URL = 'https://www.evilangel.com/en/videos';
const ORIGIN = 'https://www.evilangel.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const CACHE_MS = 60 * 60 * 1000;
const configCache = new Map();

export function parseEvilAngelConfig(html) {
  const text = String(html || '');
  const applicationId = /"applicationID"\s*:\s*"([^"]+)"/.exec(text)?.[1] || null;
  const apiKey = /"apiKey"\s*:\s*"([^"]+)"/.exec(text)?.[1] || null;
  const index = /"searchIndex"\s*:\s*"([^"]+)"[^}]*"title"\s*:\s*"Videos"/.exec(text)?.[1]
    || /"searchIndex"\s*:\s*"all_scenes"/.exec(text)?.[1] || 'all_scenes';
  if (!applicationId || !apiKey) return null;
  return { applicationId, apiKey, index };
}

export function evilAngelRowsFromHits(hits, { studio = null, platform = null } = {}) {
  const rows = [];
  const seen = new Set();
  for (const hit of hits || []) {
    const clipId = Number(hit?.clip_id);
    const urlTitle = String(hit?.url_title || '').trim();
    const segment = String(hit?.segment || 'evilangel').trim();
    if (!Number.isSafeInteger(clipId) || !urlTitle || !/^[A-Za-z0-9_-]+$/.test(urlTitle)
      || !/^[A-Za-z0-9_-]+$/.test(segment)) continue;
    const url = `${ORIGIN}/en/video/${segment}/${urlTitle}/${clipId}`;
    if (seen.has(url)) continue;
    seen.add(url);
    const female = Array.isArray(hit.female_actors) ? hit.female_actors.map(actor => actor?.name).filter(Boolean)
      : [];
    const actors = Array.isArray(hit.actors) ? hit.actors.map(actor => actor?.name).filter(Boolean) : [];
    const cast = [...new Set([...female, ...actors])];
    rows.push({
      url,
      title: String(hit.title || urlTitle.replace(/[-_]+/g, ' ')).trim(),
      snippet: [...cast.slice(0, 6), hit.studio_name || 'Evil Angel', hit.release_date || ''].filter(Boolean).join(' · '),
      host: 'www.evilangel.com',
      official: true,
      platform_id: 'evilangel',
      platform_name: studio?.name || platform?.name || 'Evil Angel',
      platform_priority: Number(studio?.priority || platform?.priority || 7),
      clip_id: clipId,
      movie_title: hit.movie_title || null,
      release_date: hit.release_date || null,
      performers: cast,
    });
  }
  return rows;
}

async function loadConfig(fetchImpl, pageUrl) {
  const cached = configCache.get(pageUrl);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  const response = await fetchImpl(pageUrl, { headers: { 'user-agent': USER_AGENT, accept: 'text/html' } });
  if (!response.ok) throw new Error(`EVILANGEL_PAGE_HTTP_${response.status}`);
  const html = await response.text();
  const config = parseEvilAngelConfig(html);
  if (!config) throw new Error('EVILANGEL_ALGOLIA_CONFIG_MISSING');
  configCache.set(pageUrl, { at: Date.now(), value: config });
  return config;
}

export async function searchEvilAngel(query, { fetchImpl = fetch, pageUrl = PAGE_URL, hitsPerPage = 10 } = {}) {
  const text = String(query || '').replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { provider: 'evilangel', query: '', search_url: pageUrl, page: { title: '', text: '', items: [] }, rows: [] };
  const config = await loadConfig(fetchImpl, pageUrl);
  const endpoint = `https://${config.applicationId}-dsn.algolia.net/1/indexes/${encodeURIComponent(config.index)}/query`;
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'x-algolia-application-id': config.applicationId,
      'x-algolia-api-key': config.apiKey,
      'content-type': 'application/json',
      origin: ORIGIN,
      referer: pageUrl,
      'user-agent': USER_AGENT,
    },
    body: JSON.stringify({ query: text, hitsPerPage: Math.max(1, Math.min(20, Number(hitsPerPage) || 10)),
      attributesToRetrieve: ['clip_id', 'title', 'url_title', 'segment', 'release_date', 'movie_title',
        'female_actors', 'actors', 'studio_name'] }),
  });
  if (!response.ok) throw new Error(`EVILANGEL_SEARCH_HTTP_${response.status}`);
  const payload = await response.json();
  const rows = evilAngelRowsFromHits(payload?.hits || []);
  return { provider: 'evilangel', query: text, search_url: `${ORIGIN}/en/search?q=${encodeURIComponent(text)}`,
    page: { title: 'Evil Angel public search', text: `hits ${payload?.nbHits ?? rows.length}`,
      items: rows.map(row => ({ title: row.title, url: row.url, snippet: row.snippet })) },
    rows, nb_hits: payload?.nbHits ?? null };
}
