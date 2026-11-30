/**
 * Public magnet search for catalog scenes.
 *
 * Zero-dependency: node:http/https plus regular expressions. Never creates an
 * account, subscribes or pays. Only magnet:?xt=urn:btih:<40hex> links are kept.
 */
import http from 'node:http';
import https from 'node:https';
import { parseDate as parseNameDate, parseResolution, stopTokens, compactName } from './name-parse.mjs';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const RELEASE_URL = 'https://xn--tfr036ez7d.xyz/';
const CODE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const DOMAIN_TTL_MS = 10 * 60_000;
const SEARCH_TTL_MS = 10 * 60_000;
const MAX_BYTES = 4 * 1024 * 1024;

const TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
];

const MALE_PERFORMERS = new Set([
  'mike adriano', 'mick blue', 'manuel ferrara', 'james deen', 'johnny sins',
  'mark wood', 'toni ribas', 'ramon nomar', 'steve holmes', 'alex legend',
  'chris strokes', 'eric everhard', 'kieran lee', 'logan long', 'danny mountain',
  'jonni darkko', 'nacho vidal', 'rocco siffredi', 'david perry', 'vince voyeur',
  'jules jordan', 'bryan gozzling', 'stirling cooper', 'zac wild', 'mick blue',
  'mr. anal', 'tommy pistol', 'scott nails', 'xander corvus', 'keiran lee', 'karlo karrera',
]);

const EXCLUDE = /\b(?:compilation|collection|sample|trailer|behind[\s._-]*the[\s._-]*scenes|bts)\b/i;
const COLLECTION_TITLE = /\b(?:split[\s._-]*scenes?|complete|collection|compilation|(?:multi[\s._-]*)?pack|disc\s*\d+)\b/i;
const GENERIC_TITLE = /^(?:our\s+scenes?|latest\s+scenes?|scenes?|untitled|new\s+scene|scene\s*\d+)$/i;
const VIDEO_FILE = /\.(?:mp4|m4v|mkv|avi|mov|wmv)$/i;

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}

function stripTags(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanTitle(value) {
  return stripTags(value)
    .replace(/^【[^】]*】\s*/, '')
    .replace(/^\[[^\]]{1,12}\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function isChallenge(text) {
  if (text.length > 200_000) return false;
  return /cf-chl|__cf_chl|Just a moment|Attention Required!|正在验证您是否是自动程序|安全验证|请稍候/i.test(text);
}

/** GET text with redirects, timeout, size cap and Cloudflare-challenge detection. */
export function fetchText(url, { timeoutMs = 20000, headers = {}, maxBytes = MAX_BYTES, redirects = 4 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(fail('INVALID_URL')); return; }
    const lib = target.protocol === 'http:' ? http : https;
    const request = lib.get(target, {
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'cache-control': 'no-cache',
        ...headers,
      },
    }, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location && redirects > 0) {
        response.resume();
        resolve(fetchText(new URL(response.headers.location, url).toString(), {
          timeoutMs, headers, maxBytes, redirects: redirects - 1,
        }));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy();
          reject(fail('RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (status < 200 || status >= 300) {
          const error = fail(`HTTP_${status}`, `HTTP ${status}`);
          error.status = status;
          reject(error);
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8');
        if (isChallenge(text)) { reject(fail('BLOCKED')); return; }
        resolve({ text, url, status });
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(fail('TIMEOUT')));
    request.on('error', error => reject(error?.code ? error : fail('NETWORK', error.message)));
  });
}

export function parseReleaseConfig(html) {
  const configMatch = String(html || '').match(/const\s+CONFIG\s*=\s*\{([\s\S]*?)\n?\s*\};/);
  if (!configMatch) return null;
  const block = configMatch[1];
  const domainsMatch = block.match(/domains\s*:\s*\[([\s\S]*?)\]/);
  if (!domainsMatch) return null;
  const domains = [...domainsMatch[1].matchAll(/["']([^"']+)["']/g)].map(match => match[1]);
  if (!domains.length) return null;
  return {
    domains,
    intervalMinutes: Number(block.match(/intervalMinutes\s*:\s*(\d+)/)?.[1] ?? 30),
    codeLength: Number(block.match(/codeLength\s*:\s*(\d+)/)?.[1] ?? 8),
    salt: block.match(/salt\s*:\s*["']([^"']*)["']/)?.[1] ?? '',
  };
}

function hash32(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededCode(seedText, length) {
  let state = hash32(seedText) || 1;
  let output = '';
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    output += CODE_ALPHABET[state % CODE_ALPHABET.length];
  }
  return output;
}

export function computeBaseUrls(config, now = Date.now()) {
  const slot = Math.floor(now / (config.intervalMinutes * 60_000));
  const bases = [];
  for (const [index, domain] of (config.domains || []).entries()) {
    const raw = String(domain || '').trim();
    if (!raw) continue;
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      const host = url.hostname.toLowerCase();
      const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
      const code = seededCode(`${config.salt}|${host}|${slot}|${index}`, config.codeLength);
      bases.push(`https://${code}.${host}${path}/`);
    } catch {
      // Ignore malformed release-page domains.
    }
  }
  return [...new Set(bases)];
}

let cachedBases = null;

export async function resolveCilidogBases({ fetchText: fetcher = fetchText, now = Date.now(), force = false, timeoutMs = 10000 } = {}) {
  if (!force && cachedBases && now - cachedBases.at < DOMAIN_TTL_MS) return cachedBases.bases;
  const { text } = await fetcher(RELEASE_URL, { timeoutMs });
  const config = parseReleaseConfig(text);
  if (!config) throw fail('CILIDOG_CONFIG', '无法解析磁力狗发布页');
  const bases = computeBaseUrls(config, now);
  if (!bases.length) throw fail('CILIDOG_NO_BASE', '发布页没有可用域名');
  cachedBases = { at: now, bases };
  return bases;
}

export function buildCilidogSearchUrl(baseUrl, query) {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${base}search?q=${encodeURIComponent(query)}`;
}

export function parseCilidogSearch(html, baseUrl) {
  const results = [];
  const articles = String(html || '').matchAll(/<article\b[^>]*class="[^"]*\bresource\b[^"]*"[^>]*>([\s\S]*?)<\/article>/gi);
  for (const article of articles) {
    const block = article[1];
    const hash = block.match(/\/hash\/([a-f0-9]{40})\.html/i)?.[1];
    if (!hash) continue;
    const href = block.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"/i)?.[1] || `/hash/${hash}.html`;
    const title = cleanTitle(block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || '');
    if (!title) continue;
    const meta = stripTags(block);
    const sizeText = meta.match(/大小[:：]\s*(\d+(?:\.\d+)?\s*[A-Za-z]+)/)?.[1];
    const addedText = meta.match(/添加时间[:：]\s*([\d-]+)/)?.[1];
    let sourceUrl;
    try { sourceUrl = new URL(href, baseUrl).toString(); } catch { sourceUrl = baseUrl; }
    results.push({
      info_hash: hash.toLowerCase(),
      title,
      size_bytes: parseSize(sizeText),
      added_at: addedText ? Date.parse(`${addedText}T00:00:00Z`) : null,
      seeders: null,
      source: 'cilidog',
      source_url: sourceUrl,
      magnet: buildMagnet(hash, title),
    });
  }
  return results;
}

export function parseSize(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  const text = String(value || '').replace(/,/g, '').trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const bytes = Number(text);
    return Number.isFinite(bytes) && bytes > 0 ? bytes : null;
  }
  const match = text.match(/([\d.]+)\s*(b|kb|mb|gb|tb|kib|mib|gib|tib)\b/i);
  if (!match) return null;
  const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
  const amount = Number(match[1]);
  return Number.isFinite(amount) ? Math.round(amount * (units[match[2].toLowerCase()] || 1)) : null;
}

export function normalizeInfoHash(value) {
  const text = String(value || '').trim();
  return /^[a-f0-9]{40}$/i.test(text) ? text.toLowerCase() : null;
}

export function buildMagnet(infoHash, name = '') {
  const hash = normalizeInfoHash(infoHash);
  if (!hash) throw fail('INVALID_INFO_HASH');
  const parts = [`magnet:?xt=urn:btih:${hash}`];
  if (name) parts.push(`dn=${encodeURIComponent(name)}`);
  for (const tracker of TRACKERS) parts.push(`tr=${encodeURIComponent(tracker)}`);
  return parts.join('&');
}

export function validMagnet(value) {
  return /^magnet:\?xt=urn:btih:[a-f0-9]{40}(?:&|$)/i.test(String(value || ''));
}

async function searchCilidog(query, opts) {
  const bases = await resolveCilidogBases({
    fetchText: opts.fetchText, now: opts.now, force: opts.forceDomains, timeoutMs: opts.timeoutMs,
  });
  let lastError = null;
  for (const base of bases.slice(0, 2)) {
    try {
      const { text } = await opts.fetchText(buildCilidogSearchUrl(base, query), {
        timeoutMs: opts.timeoutMs, headers: { referer: base },
      });
      return parseCilidogSearch(text, base);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || fail('CILIDOG_FAILED');
}

async function searchBitsearch(query, opts) {
  const url = `https://bitsearch.eu/api/v1/search?q=${encodeURIComponent(query)}`;
  const { text } = await opts.fetchText(url, { timeoutMs: opts.timeoutMs });
  let payload;
  try { payload = JSON.parse(text); } catch { throw fail('BITSEARCH_PARSE'); }
  const results = [];
  for (const item of payload.results || []) {
    const hash = normalizeInfoHash(item.infohash);
    if (!hash) continue;
    const title = cleanTitle(item.title);
    if (!title) continue;
    results.push({
      info_hash: hash,
      title,
      size_bytes: Number(item.size) > 0 ? Number(item.size) : null,
      added_at: item.createdAt ? Date.parse(item.createdAt) : null,
      seeders: Number.isFinite(Number(item.seeders)) ? Number(item.seeders) : null,
      source: 'bitsearch',
      source_url: `https://bitsearch.eu/search?q=${encodeURIComponent(query)}`,
      magnet: buildMagnet(hash, title),
    });
  }
  return results;
}

async function searchBt4g(query, opts) {
  const url = `https://bt4gprx.com/search?page=rss&q=${encodeURIComponent(query)}`;
  const { text } = await opts.fetchText(url, { timeoutMs: opts.timeoutMs });
  const results = [];
  for (const match of text.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = match[1];
    const title = cleanTitle(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '');
    const magnet = decodeEntities(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '').trim();
    const hash = magnet.match(/urn:btih:([a-f0-9]{40})/i)?.[1];
    if (!title || !hash || !validMagnet(magnet)) continue;
    const description = decodeEntities(block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] || '');
    const sizeText = description.match(/([\d.]+\s*(?:TB|GB|MB|KB))/i)?.[1];
    const pubDate = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1];
    results.push({
      info_hash: hash.toLowerCase(),
      title,
      size_bytes: parseSize(sizeText),
      added_at: pubDate && !Number.isNaN(Date.parse(pubDate)) ? Date.parse(pubDate) : null,
      seeders: null,
      source: 'bt4g',
      source_url: `https://bt4gprx.com/search?q=${encodeURIComponent(query)}`,
      magnet,
    });
  }
  return results;
}

function postJson(url, payload, { timeoutMs = 15000, headers = {}, maxBytes = MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { reject(fail('INVALID_URL')); return; }
    const lib = target.protocol === 'http:' ? http : https;
    const body = JSON.stringify(payload);
    const request = lib.request(target, {
      method: 'POST',
      headers: {
        'user-agent': USER_AGENT,
        'content-type': 'application/json',
        accept: 'application/json',
        'content-length': Buffer.byteLength(body),
        ...headers,
      },
    }, response => {
      const status = response.statusCode || 0;
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy();
          reject(fail('RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (status < 200 || status >= 300) {
          const error = fail(`HTTP_${status}`, `HTTP ${status}`);
          error.status = status;
          reject(error);
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8');
        if (isChallenge(text)) { reject(fail('BLOCKED')); return; }
        resolve({ text, url, status });
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(fail('TIMEOUT')));
    request.on('error', error => reject(error?.code ? error : fail('NETWORK', error.message)));
    request.write(body);
    request.end();
  });
}

async function searchKnaben(query, opts) {
  const url = 'https://api.knaben.org/v1';
  const fetcher = opts.postJson || ((u, payload, o) => {
    if (opts.fetchText && opts.fetchText !== fetchText) {
      return opts.fetchText(`${u}?q=${encodeURIComponent(payload.query)}`, o);
    }
    return postJson(u, payload, o);
  });
  const { text } = await fetcher(url, {
    search_field: 'title',
    query,
    order_by: 'seeders',
    order_direction: 'desc',
    from: 0,
    size: 30,
    hide_unsafe: false,
  }, { timeoutMs: opts.timeoutMs });
  let payload;
  try { payload = JSON.parse(text); } catch { throw fail('KNABEN_PARSE'); }
  const results = [];
  for (const item of payload.hits || []) {
    const magnetRaw = String(item.magnetUrl || '').trim();
    const hash = normalizeInfoHash(item.hash || magnetRaw.match(/urn:btih:([a-f0-9]{40})/i)?.[1]);
    if (!hash) continue;
    const title = cleanTitle(item.title);
    if (!title) continue;
    const magnet = validMagnet(magnetRaw) ? magnetRaw : buildMagnet(hash, title);
    results.push({
      info_hash: hash,
      title,
      size_bytes: Number(item.bytes) > 0 ? Number(item.bytes) : parseSize(item.bytes),
      added_at: item.date ? Date.parse(item.date) : null,
      seeders: Number.isFinite(Number(item.seeders)) ? Number(item.seeders) : null,
      source: 'knaben',
      source_url: item.details || `https://knaben.org/search/${encodeURIComponent(query)}/0/1/seeders`,
      magnet,
    });
  }
  return results;
}

async function searchApibay(query, opts) {
  const url = `https://apibay.org/q.php?q=${encodeURIComponent(query)}`;
  const { text } = await opts.fetchText(url, { timeoutMs: opts.timeoutMs });
  let items;
  try { items = JSON.parse(text); } catch { throw fail('APIBAY_PARSE'); }
  if (!Array.isArray(items)) return [];
  const results = [];
  for (const item of items) {
    if (!item || String(item.id) === '0') continue;
    const hash = normalizeInfoHash(item.info_hash);
    if (!hash) continue;
    const title = cleanTitle(item.name);
    if (!title) continue;
    const addedSec = Number(item.added);
    results.push({
      info_hash: hash,
      title,
      size_bytes: Number(item.size) > 0 ? Number(item.size) : null,
      added_at: Number.isFinite(addedSec) && addedSec > 0 ? addedSec * 1000 : null,
      seeders: Number.isFinite(Number(item.seeders)) ? Number(item.seeders) : null,
      source: 'apibay',
      source_url: `https://thepiratebay.org/description.php?id=${encodeURIComponent(item.id)}`,
      magnet: buildMagnet(hash, title),
    });
  }
  return results;
}

async function searchTorrentsCsv(query, opts) {
  const url = `https://torrents-csv.com/service/search?q=${encodeURIComponent(query)}&size=30`;
  const { text } = await opts.fetchText(url, { timeoutMs: opts.timeoutMs });
  let payload;
  try { payload = JSON.parse(text); } catch { throw fail('TORRENTS_CSV_PARSE'); }
  const results = [];
  for (const item of payload.torrents || []) {
    const hash = normalizeInfoHash(item.infohash);
    if (!hash) continue;
    const title = cleanTitle(item.name);
    if (!title) continue;
    const createdUnix = Number(item.created_unix);
    results.push({
      info_hash: hash,
      title,
      size_bytes: Number(item.size_bytes) > 0 ? Number(item.size_bytes) : null,
      added_at: Number.isFinite(createdUnix) && createdUnix > 0 ? createdUnix * 1000 : null,
      seeders: Number.isFinite(Number(item.seeders)) ? Number(item.seeders) : null,
      source: 'torrents-csv',
      source_url: `https://torrents-csv.com/search?q=${encodeURIComponent(query)}`,
      magnet: buildMagnet(hash, title),
    });
  }
  return results;
}

const searchCache = new Map();
const PROVIDERS = {
  cilidog: searchCilidog,
  bitsearch: searchBitsearch,
  bt4g: searchBt4g,
  knaben: searchKnaben,
  apibay: searchApibay,
  'torrents-csv': searchTorrentsCsv,
};

/** Search one provider chain; optionally merge every provider's results. */
export async function searchMagnet(query, {
  providers = ['cilidog', 'bitsearch', 'bt4g'],
  fetchText: fetcher = fetchText,
  timeoutMs = 20000,
  now = Date.now(),
  forceDomains = false,
  cache = true,
  mergeProviders = false,
} = {}) {
  const text = String(query || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const key = `${mergeProviders ? 'merge' : 'first'}|${providers.join(',')}|${text.toLowerCase()}`;
  const cached = searchCache.get(key);
  if (cache && cached && now - cached.at < SEARCH_TTL_MS) return cached.results;
  const opts = { fetchText: fetcher, timeoutMs, now, forceDomains };
  const errors = [];
  if (mergeProviders) {
    const settled = await Promise.allSettled(providers.map(name => {
      const provider = PROVIDERS[name];
      return provider ? provider(text, opts) : Promise.resolve([]);
    }));
    const collected = [];
    for (const item of settled) {
      if (item.status === 'fulfilled') collected.push(...item.value);
      else errors.push(item.reason?.code || item.reason?.message || 'PROVIDER_FAILED');
    }
    const results = mergeProviderResults(collected);
    if (cache) searchCache.set(key, { at: now, results });
    if (!results.length && errors.length === providers.filter(name => PROVIDERS[name]).length) {
      throw fail('ALL_SOURCES_FAILED', errors.join('; '));
    }
    return results;
  }
  for (const name of providers) {
    const provider = PROVIDERS[name];
    if (!provider) continue;
    try {
      const results = await provider(text, opts);
      // An empty source must not hide a later source with actual results.
      if (!results.length) continue;
      if (cache) searchCache.set(key, { at: now, results });
      return results;
    } catch (error) {
      errors.push(`${name}:${error.code || error.message}`);
    }
  }
  if (errors.length) {
    // Keep the historical empty-result contract when every source was empty,
    // but surface a real source failure when every provider failed.
    if (errors.length === providers.length) throw fail('ALL_SOURCES_FAILED', errors.join('; '));
  }
  if (cache) searchCache.set(key, { at: now, results: [] });
  return [];
}

export function cleanQuery(value) {
  return String(value || '')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Repair anti-scrape spacing such as "Sophi a" or "A ll A n a l". */
export function normalizeMagnetWords(value) {
  const tokens = String(value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.length === 1 && /^[a-z]$/.test(token) && out.length && out[out.length - 1].length >= 4) {
      const joined = `${out[out.length - 1]}${token}`;
      if (joined.length >= 5) {
        out[out.length - 1] = joined;
        continue;
      }
    }
    if (token.length <= 2 && /^[a-z]+$/.test(token)) {
      const run = [token];
      let cursor = index;
      while (cursor + 1 < tokens.length && /^[a-z]{1,2}$/.test(tokens[cursor + 1])
        && run.join('').length < 8) {
        run.push(tokens[++cursor]);
      }
      const joined = run.join('');
      if (run.length > 1 && joined.length >= 3) {
        out.push(joined);
        index = cursor;
        continue;
      }
    }
    out.push(token);
  }
  return out.join(' ');
}

export function magnetTokens(value) {
  return [...new Set(stopTokens(normalizeMagnetWords(value)))];
}

export function extractSceneNumber(value) {
  const match = String(value || '').match(/\b(?:scene|sc)\s*[.#:_-]*\s*(\d{1,3})\b/i);
  const number = match ? Number(match[1]) : null;
  return Number.isFinite(number) && number > 0 ? number : null;
}

function cleanSeriesBase(value) {
  return cleanQuery(String(value || '')
    .replace(/#\s*\d+\b/g, ' ')
    .replace(/\b(?:scene|sc)\s*#?\s*\d+\b/gi, ' ')
    .replace(/\b(?:vol|volume)\s*\d+\b/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b\d{3,4}p\b/gi, ' ')
    .replace(/\b(?:split\s+scenes?|complete|collection|pack)\b/gi, ' '));
}

/**
 * Scene identity used by both query generation and collection mapping.
 */
export function parseSceneIdentity(scene = {}) {
  const title = String(scene.title || '');
  const movie = String(scene.movie_title || '');
  const series = String(scene.series || '');
  const suppliedNumber = Number(scene.scene_number);
  const rawBase = series || movie || title.split(/\s*[,|]\s*/)[0] || title;
  let seriesBase = cleanSeriesBase(rawBase);
  const sceneNumber = suppliedNumber > 0 ? suppliedNumber
    : (extractSceneNumber(title) || extractSceneNumber(movie) || extractSceneNumber(series));
  const hashes = [...new Set([...`${title} ${movie} ${series}`.matchAll(/#\s*(\d{1,2})\b/g)]
    .map(match => Number(match[1])).filter(number => number > 0))];
  const remainingHashes = sceneNumber == null ? hashes : hashes.filter(number => number !== sceneNumber);
  let volume = remainingHashes[0] || null;
  if (volume == null) {
    // Also accept "Series 3" without a leading #, but never treat a year as a volume.
    const trailing = seriesBase.match(/^(.*?)(?:\s+#?(\d{1,2}))$/i);
    if (trailing && Number(trailing[2]) > 0 && Number(trailing[2]) <= 50) {
      volume = Number(trailing[2]);
      seriesBase = cleanSeriesBase(trailing[1]);
    }
  }
  const normalizedTitle = normalizeMagnetWords(title);
  const genericTitle = GENERIC_TITLE.test(normalizedTitle)
    || (magnetTokens(title).length <= 2 && /scene/i.test(title));
  return {
    title,
    series_base: seriesBase,
    series_compact: compactName(seriesBase),
    has_series: Boolean(series || movie),
    scene_number: sceneNumber,
    volume,
    generic_title: genericTitle,
  };
}

function officialSlug(scene = {}) {
  if (!scene.official_url) return '';
  try {
    const pathname = new URL(scene.official_url).pathname;
    const last = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '');
    const slug = cleanQuery(last.replace(/\.(?:html?|php)$/i, '').replace(/[-_]+/g, ' '));
    return /[a-z]{3}/i.test(slug) ? slug : '';
  } catch {
    return '';
  }
}

/**
 * Ordered, de-duplicated queries. `merge` asks searchScene to merge fallback
 * providers for this query because the source is likely a series/collection.
 */
export function buildSearchQueryPlan(scene = {}) {
  const plan = [];
  const push = (query, kind, merge = false) => {
    const text = cleanQuery(query);
    if (!text) return;
    const key = text.toLowerCase();
    if (plan.some(item => item.query.toLowerCase() === key)) return;
    plan.push({ query: text, kind, merge });
  };
  const equivalents = Array.isArray(scene.equivalents) ? scene.equivalents : [];
  const allProfiles = [scene, ...equivalents];
  const actor = firstFemaleActor(scene.actors);
  const females = femaleActors(scene.actors);

  // 0. 专辑/合集优先：多视频拼接/打包专辑优先搜整个专辑，再从中提取对应 scene
  for (const profile of allProfiles) {
    const idn = parseSceneIdentity(profile);
    if (!idn.has_series || !idn.series_base || idn.series_base.length < 4) continue;
    const profileActor = firstFemaleActor(profile.actors) || actor;
    const profileStudio = String(profile.studio_name || profile.studio_id || '').trim();
    if (idn.volume) {
      push(`${idn.series_base} ${idn.volume}`, 'series_volume', true);
      if (profileActor) push(`${idn.series_base} ${idn.volume} ${profileActor}`, 'series_actor', true);
    } else {
      push(idn.series_base, 'series', true);
      if (profileActor) push(`${idn.series_base} ${profileActor}`, 'series_actor', true);
    }
    if (profileStudio) {
      push(`${idn.series_base} ${idn.volume || ''} ${profileStudio}`, 'series_studio', true);
    }
    if (idn.scene_number) {
      push(`${idn.series_base} ${idn.volume || ''} scene ${idn.scene_number}`, 'series_scene', false);
    }
  }

  for (const [idx, profile] of allProfiles.entries()) {
    const identity = parseSceneIdentity(profile);
    const title = cleanQuery(profile.title);
    const pActor = firstFemaleActor(profile.actors) || actor;
    const pFemales = femaleActors(profile.actors).length ? femaleActors(profile.actors) : females;
    const studio = String(profile.studio_name || profile.studio_id || '').trim();
    const dateStr = String(profile.date_iso || '');
    const year = dateStr.slice(0, 4);

    // 1. 精准标题（若非占位标题）
    if (!identity.generic_title && title) {
      push(title, idx === 0 ? 'title' : 'alias_title', false);
    }

    // 2. 欧美发售组业界命名格式：Studio YY.MM.DD Actor
    if (studio && dateStr && pActor) {
      const m = dateStr.match(/^(\d{2,4})-(\d{2})-(\d{2})/);
      if (m) {
        const yy = m[1].slice(-2);
        const mm = m[2];
        const dd = m[3];
        push(`${studio} ${yy}.${mm}.${dd} ${pActor}`, 'studio_date_actor', false);
      }
    }

    // 3. 通用主演 + 厂牌格式
    if (pActor && studio) {
      push(`${pActor} ${studio}`, identity.generic_title ? 'generic_actor_studio' : 'actor_studio', false);
      if (idx === 0) push(`${studio} ${pActor}`, 'studio_actor', false);
    }

    // 4. 多演员场景
    if (idx === 0 && pFemales.length >= 2 && studio) {
      push(`${pFemales[0]} ${pFemales[1]} ${studio}`, 'multi_actor_studio', false);
      push(`${pFemales[0]} ${pFemales[1]}`, 'multi_actor', false);
    }

    // 5. Slug 格式
    if (idx === 0) {
      const slug = officialSlug(profile);
      if (slug && slug.toLowerCase() !== title.toLowerCase()) {
        push(slug, 'official_slug', true);
      }
    }

    // 6. 带 4 位年份格式兜底
    if (idx === 0) {
      if (pActor && studio && year) {
        push(`${pActor} ${studio} ${year}`, identity.generic_title ? 'generic_actor_studio' : 'actor_studio_year', true);
      } else if (pActor && year) {
        push(`${pActor} ${year}`, 'actor_year', true);
      }
      if (identity.generic_title && title) {
        push(`${pActor || ''} ${studio || ''} ${year || ''}`, 'generic_actor_studio', true);
      }
    }
  }

  return plan.slice(0, 12);
}

function mergeProviderResults(results) {
  const merged = new Map();
  for (const item of results) {
    const key = item.info_hash || item.infoHash;
    if (!key) continue;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...item });
      continue;
    }
    if (!existing.size_bytes && item.size_bytes) existing.size_bytes = item.size_bytes;
    if (existing.seeders == null && item.seeders != null) existing.seeders = item.seeders;
    if ((!existing.title || existing.title.length < item.title.length) && item.title) existing.title = item.title;
  }
  return [...merged.values()];
}

export function femaleActors(actors = []) {
  const list = (actors || []).filter(name => typeof name === 'string' && name.trim());
  const female = list.filter(name => !MALE_PERFORMERS.has(name.trim().toLowerCase()));
  return female.length ? female : list;
}

export function firstFemaleActor(actors = []) {
  return femaleActors(actors)[0] || null;
}

export function buildPrimaryQueries(scene) {
  const primary = cleanQuery(scene.title);
  const queries = primary ? [primary] : [];
  const studio = String(scene.studio_name || '').trim();
  const actor = firstFemaleActor(scene.actors);
  if (studio) queries.push(cleanQuery(`${primary} ${studio}`));
  if (actor && studio) queries.push(cleanQuery(`${actor} ${studio}`));
  return [...new Set(queries.filter(Boolean))];
}

function mergeResults(base, extra) {
  const merged = new Map(base.map(item => [item.info_hash, item]));
  for (const item of extra) {
    const existing = merged.get(item.info_hash);
    if (!existing) { merged.set(item.info_hash, item); continue; }
    if (!existing.size_bytes && item.size_bytes) existing.size_bytes = item.size_bytes;
    if (existing.seeders == null && item.seeders != null) existing.seeders = item.seeders;
  }
  return [...merged.values()];
}

export function extractVolume(value, seriesBase = '') {
  const text = String(value || '');
  const scene = extractSceneNumber(text);
  const hashes = [...text.matchAll(/#\s*(\d{1,2})\b/g)]
    .map(match => Number(match[1])).filter(number => number > 0);
  const remaining = scene == null ? hashes : hashes.filter(number => number !== scene);
  if (remaining.length) return remaining[0];
  const volume = text.match(/\b(?:vol|volume)\s*(\d{1,2})\b/i)?.[1];
  if (volume) return Number(volume);
  if (seriesBase) {
    const escaped = seriesBase.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s._-]+');
    const trailing = new RegExp(`${escaped}[\\s._-]+#?(\\d{1,2})\\b`, 'i').exec(text);
    if (trailing) return Number(trailing[1]);
  }
  return null;
}

function scoreResultForProfile(profile, result, isAlias, fallbackActors, fallbackDuration) {
  const identity = parseSceneIdentity(profile);
  const generic = identity.generic_title;
  const titleTokens = magnetTokens(profile.title);
  const extraTokens = magnetTokens(`${profile.movie_title || ''} ${profile.series || ''}`);
  const effectiveActors = (profile.actors && profile.actors.length) ? profile.actors : (fallbackActors || []);
  const actorTitleTokens = magnetTokens(effectiveActors.join(' '));
  const studioTitleTokens = magnetTokens(profile.studio_name || profile.studio_id || '');
  const denominator = generic
    ? [...new Set([...actorTitleTokens, ...studioTitleTokens])]
    : (titleTokens.length >= 2 ? titleTokens : [...new Set([...titleTokens, ...extraTokens])]);
  if (denominator.length < 2) return null;

  const denominatorSet = new Set(denominator);
  const actors = effectiveActors.map(name => ({ name, compact: compactName(name) }))
    .filter(entry => entry.compact.length >= 5);
  const studio = compactName(profile.studio_name || profile.studio_id || '');
  const sceneTitle = String(profile.title || '');
  const sceneDuration = Number(profile.duration) || Number(fallbackDuration) || 0;
  const sceneExcluded = EXCLUDE.test(sceneTitle);
  const seriesCompact = identity.series_compact;

  const resultTokens = magnetTokens(result.title);
  const resultSet = new Set(resultTokens);
  const matched = denominator.filter(token => resultSet.has(token));
  const coverage = matched.length / denominator.length;
  const resultCompact = compactName(result.title);
  const actorHits = actors.filter(entry => resultCompact.includes(entry.compact)).map(entry => entry.name);
  const studioHit = studio.length >= 5 && resultCompact.includes(studio);
  const seriesHit = identity.has_series && seriesCompact.length >= 5 && resultCompact.includes(seriesCompact);
  const collection = COLLECTION_TITLE.test(result.title);
  const resultDate = parseNameDate(result.title);
  const dateDelta = resultDate && profile.date_iso
    ? Math.round(Math.abs(Date.parse(`${resultDate}T00:00:00Z`) - Date.parse(`${profile.date_iso}T00:00:00Z`)) / 86400000)
    : null;
  const resultScene = extractSceneNumber(result.title);
  const resultVolume = extractVolume(result.title, identity.series_base);
  const sceneMatch = Boolean(identity.scene_number && resultScene === identity.scene_number);
  const sceneMismatch = Boolean(identity.scene_number && resultScene && resultScene !== identity.scene_number);
  const volumeMatch = Boolean(identity.volume && resultVolume === identity.volume);
  const volumeMismatch = Boolean(
    (identity.volume && resultVolume && resultVolume !== identity.volume)
    || (!identity.volume && identity.has_series && resultVolume && resultVolume > 1)
  );
  const isSeriesAlbum = Boolean(seriesHit && !resultScene && (identity.scene_number != null || identity.has_series));
  const isCollectionLike = collection || isSeriesAlbum;
  const strong = [actorHits.length > 0, studioHit, seriesHit, sceneMatch, volumeMatch, dateDelta != null && dateDelta <= 1]
    .filter(Boolean).length;

  const isExactSceneRelease = Boolean(
    studioHit && actorHits.length >= 1 && (dateDelta === 0 || (dateDelta != null && dateDelta <= 1))
  );

  // A different known volume/scene is a hard contradiction, not a weak match.
  if (sceneMismatch || volumeMismatch) return null;
  if (isCollectionLike) {
    if (!seriesHit && coverage < 0.5) return null;
    if (!(seriesHit && (volumeMatch || sceneMatch || actorHits.length || isSeriesAlbum)) && strong < 2) return null;
  } else if (generic) {
    if (!actorHits.length || coverage < 0.5 || (!studioHit && !(dateDelta != null && dateDelta <= 30))) return null;
  } else {
    const longTitleRelaxed = titleTokens.length >= 5 && actorHits.length >= 1 && (studioHit || seriesHit) && coverage >= 0.35;
    if (!isExactSceneRelease && !longTitleRelaxed && (coverage < 0.85 || strong < 1)) return null;
  }
  if (!sceneExcluded && !isCollectionLike && EXCLUDE.test(result.title)) return null;
  if (result.size_bytes && result.size_bytes < 200 * 1024 ** 2 && sceneDuration >= 300) return null;
  if (!isCollectionLike && !isAlias && !seriesHit && !isExactSceneRelease && dateDelta != null && dateDelta > 365 && coverage < 0.95) return null;

  const resolution = parseResolution(result.title) || 0;
  const score = (isExactSceneRelease ? 120 : (isSeriesAlbum ? Math.max(coverage * 100, 80) : coverage * 100))
    + strong * 8 + actorHits.length * 4
    + (seriesHit ? 14 : 0) + (volumeMatch ? 10 : 0) + (sceneMatch ? 10 : 0)
    + (dateDelta === 0 ? 10 : dateDelta != null && dateDelta <= 1 ? 5 : 0)
    + (resolution >= 2000 ? 15 : resolution >= 1000 ? 10 : resolution >= 700 ? 5 : resolution ? 2 : 0)
    + (isCollectionLike ? -2 : 0);

  return {
    ...result,
    coverage: Number(coverage.toFixed(3)),
    matched_tokens: matched,
    actor_hits: actorHits,
    studio_hit: studioHit,
    series_hit: seriesHit,
    scene_number: identity.scene_number,
    result_scene_number: resultScene,
    scene_match: sceneMatch,
    volume: identity.volume,
    result_volume: resultVolume,
    volume_match: volumeMatch,
    collection: isCollectionLike,
    kind: isCollectionLike ? 'collection' : 'single',
    date_delta_days: dateDelta,
    resolution,
    resolution_rank: resolution >= 2000 ? 4 : resolution >= 1000 ? 3 : resolution >= 700 ? 2 : resolution ? 1 : 0,
    source_rank: result.source === 'cilidog' ? 3 : result.source === 'bitsearch' ? 2 : 1,
    seeders_unknown: result.seeders == null,
    matched_profile: isAlias ? { studio_id: profile.studio_id, title: profile.title, series: profile.series || null, scene_number: identity.scene_number } : null,
    _target_profile: { ...profile, actors: effectiveActors, scene_number: identity.scene_number },
    score,
    evidence: {
      coverage: Number(coverage.toFixed(3)),
      matched_tokens: matched,
      actor_hits: actorHits,
      studio_hit: studioHit,
      series_hit: seriesHit,
      scene_number: identity.scene_number,
      result_scene_number: resultScene,
      volume: identity.volume,
      result_volume: resultVolume,
      scene_match: sceneMatch,
      volume_match: volumeMatch,
      collection: isCollectionLike,
      date_delta_days: dateDelta,
      size_bytes: result.size_bytes,
      resolution,
      matched_alias: isAlias ? profile.title : null,
    },
  };
}

/**
 * Compute optimal source recommendation score considering resolution, seeder health,
 * bitrate/size sanity relative to duration, single-file preference and match score.
 */
export function rankOptimalSource(scene = {}, candidates = []) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const duration = Number(scene.duration) || 0;
  const scored = candidates.map(candidate => {
    const res = Number(candidate.resolution) || 0;
    const resScore = res >= 2000 ? 40 : res >= 1400 ? 32 : res >= 1000 ? 28 : res >= 700 ? 12 : res ? 2 : 4;

    const seeders = candidate.seeders == null ? null : Number(candidate.seeders);
    const seedScore = seeders == null ? 0 : seeders >= 20 ? 16 : seeders >= 5 ? 10 : seeders >= 1 ? 5 : -12;

    const sizeBytes = Number(candidate.size_bytes) || 0;
    const isSingle = candidate.kind !== 'collection';
    let bitrateScore = 0;
    let bitrateNote = '';
    let suspiciousBitrate = false;
    let mbps = null;

    if (duration >= 300 && sizeBytes > 0 && isSingle) {
      mbps = Number(((sizeBytes * 8) / (duration * 1_000_000)).toFixed(2));
      if (res >= 2000 && (mbps < 1.2 || sizeBytes < 600 * 1024 ** 2)) {
        bitrateScore = -30;
        bitrateNote = '码率疑似虚标';
        suspiciousBitrate = true;
      } else if (res >= 1000 && (mbps < 0.6 || sizeBytes < 250 * 1024 ** 2)) {
        bitrateScore = -25;
        bitrateNote = '体积过小疑似压缩/假高分';
        suspiciousBitrate = true;
      } else if (mbps > 35 || (sizeBytes > 18 * 1024 ** 3 && duration < 3600)) {
        bitrateScore = -15;
        bitrateNote = '单包体积异常偏大';
      } else if (mbps >= 1.5 && mbps <= 25) {
        bitrateScore = 10;
        bitrateNote = `${mbps} Mbps 码率健康`;
      } else {
        bitrateScore = 4;
        bitrateNote = `${mbps} Mbps`;
      }
    } else if (sizeBytes > 0 && isSingle) {
      if (sizeBytes < 350 * 1024 ** 2) {
        bitrateScore = -10;
        bitrateNote = '体积偏小';
      } else if (sizeBytes <= 10 * 1024 ** 3) {
        bitrateScore = 6;
        bitrateNote = '体积正常';
      }
    }

    const singleBonus = isSingle ? 14 : 0;
    const matchBonus = (Number(candidate.score) || 0) * 0.35
      + (candidate.date_delta_days === 0 ? 8 : candidate.date_delta_days != null && candidate.date_delta_days <= 1 ? 4 : 0);

    const optimalScore = Number((resScore + seedScore + bitrateScore + singleBonus + matchBonus).toFixed(2));
    const reasons = [
      res ? `${res}p` : '分辨率未知',
      seeders != null ? `${seeders} 做种` : null,
      bitrateNote || null,
      isSingle ? '单片直出' : '合集提取',
    ].filter(Boolean);

    return {
      ...candidate,
      optimal_score: optimalScore,
      optimal_reason: reasons.join(' · '),
      estimated_mbps: mbps,
      suspicious_bitrate: suspiciousBitrate,
    };
  });

  scored.sort((a, b) => b.optimal_score - a.optimal_score
    || b.resolution_rank - a.resolution_rank
    || (b.seeders ?? -1) - (a.seeders ?? -1)
    || (b.size_bytes || 0) - (a.size_bytes || 0));

  return scored.map((item, idx) => ({
    ...item,
    optimal: idx === 0,
    best: idx === 0,
  }));
}

export function rankCandidates(scene, results, { limit = 5 } = {}) {
  const equivalents = Array.isArray(scene.equivalents) ? scene.equivalents : [];
  const profiles = [{ profile: scene, isAlias: false }, ...equivalents.map(eq => ({ profile: eq, isAlias: true }))];
  const ranked = [];

  for (const result of results) {
    if (!validMagnet(result.magnet)) continue;
    let bestMatch = null;
    for (const { profile, isAlias } of profiles) {
      const candidate = scoreResultForProfile(profile, result, isAlias, scene.actors, scene.duration);
      if (candidate && (!bestMatch || candidate.score > bestMatch.score)) {
        bestMatch = candidate;
      }
    }
    if (bestMatch) ranked.push(bestMatch);
  }

  return rankOptimalSource(scene, ranked).slice(0, limit).map((item, index) => ({
    ...item,
    optimal: index === 0,
    best: index === 0,
  }));
}

export function parseCilidogFiles(html) {
  const block = String(html || '').match(/<ul\b[^>]*class=["'][^"']*\bfiles\b[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i)?.[1];
  if (!block) return [];
  const files = [];
  for (const match of block.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const text = decodeEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const parts = text.split(/\s+·\s+/);
    const filePath = parts[0].trim();
    if (!filePath) continue;
    files.push({
      path: filePath,
      name: filePath.split('/').filter(Boolean).pop() || filePath,
      size_bytes: parseSize(parts[1] || ''),
    });
  }
  return files;
}

const detailCache = new Map();
const DETAIL_TTL_MS = 10 * 60_000;

export async function fetchCilidogDetail(infoHash, {
  fetchText: fetcher = fetchText, now = Date.now(), timeoutMs = 20000,
} = {}) {
  const hash = normalizeInfoHash(infoHash);
  if (!hash) throw fail('INVALID_INFO_HASH');
  const cached = detailCache.get(hash);
  if (cached && now - cached.at < DETAIL_TTL_MS) return cached;
  const bases = await resolveCilidogBases({ fetchText: fetcher, now, timeoutMs });
  let lastError = null;
  for (const base of bases.slice(0, 2)) {
    try {
      const url = new URL(`hash/${hash}.html`, base).toString();
      const { text } = await fetcher(url, { timeoutMs, headers: { referer: base } });
      const detail = { at: now, info_hash: hash, source_url: url, files: parseCilidogFiles(text) };
      detailCache.set(hash, detail);
      return detail;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || fail('DETAIL_UNAVAILABLE');
}

export function fileSceneNumber(name) {
  const base = String(name || '').replace(/\.[a-z0-9]{1,8}$/i, '');
  const named = base.match(/\b(?:scene|sc|part|episode|ep)\s*#?[._-]?0*(\d{1,3})\b/i)?.[1];
  if (named && Number(named) > 0) return Number(named);
  for (const match of base.matchAll(/(?:^|[\s._-])0*(\d{1,3})(?=[\s._-]|$)/g)) {
    const value = Number(match[1]);
    if (value > 0 && value <= 99) return value;
  }
  return null;
}

export function mapCollectionTarget(scene, files) {
  const identity = parseSceneIdentity(scene);
  const videos = (files || []).filter(file => VIDEO_FILE.test(file.name || file.path || ''));
  const isSingleMergedMovie = (() => {
    if (videos.length !== 1) return false;
    const single = videos[0];
    const name = String(single.name || single.path || '');
    const explicitSceneTag = /\b(?:scene|sc|part|episode|ep)\s*#?[._-]?0*\d{1,3}\b/i.test(name);
    if (explicitSceneTag) return false;
    const largeMergedSize = (Number(single.size_bytes) || 0) >= 5.5 * 1024 ** 3;
    return largeMergedSize || identity.has_series || COLLECTION_TITLE.test(name);
  })();
  const target = (() => {
    if (isSingleMergedMovie) {
      return { file: null, matched_by: 'merged_full_movie', confidence: 'rejected', is_merged_full_movie: true };
    }
    if (identity.scene_number != null && videos.length > 1) {
      const numeric = videos.filter(file => fileSceneNumber(file.name) === identity.scene_number);
      if (numeric.length) return { file: numeric.sort((left, right) => (right.size_bytes || 0) - (left.size_bytes || 0))[0], matched_by: 'scene_number', confidence: 'high' };
    }
    const actorHits = (scene.actors || []).map(name => ({ name, compact: compactName(name) }))
      .filter(entry => entry.compact.length >= 5);
    const byActor = videos.filter(file => actorHits.some(actor => compactName(file.name).includes(actor.compact)));
    if (byActor.length === 1) return { file: byActor[0], matched_by: 'actor_name', confidence: 'medium' };
    if (byActor.length > 1) {
      return { file: byActor.sort((left, right) => (right.size_bytes || 0) - (left.size_bytes || 0))[0], matched_by: 'actor_name', confidence: 'medium' };
    }
    if (videos.length === 1) return { file: videos[0], matched_by: 'single_video', confidence: 'low' };
    return { file: null, matched_by: null, confidence: 'unknown' };
  })();
  return {
    files: videos.slice(0, 40),
    video_count: videos.length,
    is_merged_full_movie: Boolean(target.is_merged_full_movie),
    target_file: target.file?.name || null,
    target_path: target.file?.path || null,
    target_size: target.file?.size_bytes || null,
    folder_name: target.file?.path?.includes('/') ? target.file.path.split('/')[0] : null,
    resolution: parseResolution(target.file?.path || '') || parseResolution(videos.map(file => file.path || file.name).join(' ')),
    matched_by: target.matched_by,
    confidence: target.confidence,
    scene_number: identity.scene_number,
  };
}

function enrichCollection(scene, candidate, detail) {
  const mapping = mapCollectionTarget(scene, detail.files);
  const isCollection = mapping.video_count > 1 || candidate.collection;
  return {
    ...candidate,
    kind: isCollection ? 'collection' : candidate.kind,
    is_merged_full_movie: Boolean(mapping.is_merged_full_movie),
    resolution: isCollection ? (mapping.resolution || candidate.resolution) : candidate.resolution,
    collection: isCollection ? {
      ...mapping,
      total_files: detail.files.length,
      source_url: detail.source_url,
    } : null,
    target_file: isCollection ? mapping.target_file : null,
    mapping_confidence: isCollection ? mapping.confidence : null,
  };
}

export async function searchScene(scene, opts = {}) {
  const plan = buildSearchQueryPlan(scene);
  if (!plan.length) return { queries: [], raw_count: 0, candidates: [], errors: [] };
  const byHash = new Map();
  const queries = [];
  const errors = [];

  // 将查询计划分组并发执行以极大缩短响应时间（第一批核心高概率词并发查询）
  const batchSize = 3;
  const batches = [];
  for (let i = 0; i < plan.length; i += batchSize) {
    batches.push(plan.slice(i, i + batchSize));
  }

  for (const batch of batches) {
    const promises = batch.map(async item => {
      queries.push(item.query);
      try {
        const results = await searchMagnet(item.query, {
          ...opts,
          timeoutMs: opts.timeoutMs || 8000,
          mergeProviders: item.merge || Boolean(opts.mergeProviders),
        });
        return { item, results };
      } catch (error) {
        errors.push({ query: item.query, code: error.code || 'SEARCH_FAILED' });
        return { item, results: [] };
      }
    });

    const batchResults = await Promise.all(promises);
    for (const { results } of batchResults) {
      for (const result of results) {
        const key = result.info_hash || result.infoHash;
        if (!key) continue;
        const existing = byHash.get(key);
        if (!existing || (!existing.size_bytes && result.size_bytes)
          || (existing.seeders == null && result.seeders != null)) {
          byHash.set(key, { ...existing, ...result });
        }
      }
    }

    const currentRanked = rankCandidates(scene, [...byHash.values()], { limit: 10 });
    // 早停条件：若当前批次已召回至少 2 个高质量候选（评分 >= 100 或日期完全吻合），提前退出避免无效等待
    const hasSolidHits = currentRanked.filter(c => c.score >= 100 || c.date_delta_days === 0).length >= 2;
    if (hasSolidHits && currentRanked.length >= 3) break;
  }

  let candidates = rankCandidates(scene, [...byHash.values()], { limit: 8 });
  const enriched = [];
  for (const candidate of candidates) {
    const targetScene = candidate._target_profile || scene;
    const cleanCandidate = { ...candidate, _target_profile: undefined };
    if (cleanCandidate.collection || (cleanCandidate.series_hit && !cleanCandidate.scene_match)) {
      try {
        const detail = await fetchCilidogDetail(cleanCandidate.info_hash, {
          ...(opts.fetchText ? { fetchText: opts.fetchText } : {}),
          ...(opts.now ? { now: opts.now } : {}),
          ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
        });
        enriched.push(enrichCollection(targetScene, cleanCandidate, detail));
      } catch {
        enriched.push({
          ...cleanCandidate,
          kind: cleanCandidate.collection ? 'collection' : cleanCandidate.kind,
          collection: { status: 'unavailable', confidence: 'unknown', video_count: null, target_file: null },
          target_file: null,
          mapping_confidence: 'unknown',
        });
      }
    } else {
      enriched.push(cleanCandidate);
    }
  }
  candidates = rankOptimalSource(scene, enriched.filter(item => !item.is_merged_full_movie));
  return {
    queries,
    raw_count: byHash.size,
    candidates,
    errors,
  };
}

/** Run searchScene for many scenes with a hard concurrency cap. */
export async function searchScenes(scenes, { concurrency = 3, ...opts } = {}) {
  const results = new Array(scenes.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, scenes.length) }, async () => {
    while (cursor < scenes.length) {
      const index = cursor;
      cursor += 1;
      try { results[index] = await searchScene(scenes[index], opts); }
      catch (error) { results[index] = { error: error.code || 'SEARCH_FAILED', queries: [], raw_count: 0, candidates: [] }; }
    }
  });
  await Promise.all(workers);
  return results;
}
