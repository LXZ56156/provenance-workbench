#!/usr/bin/env node
/**
 * Resolve external image-search leads to official public pages.
 *
 * Provider order:
 *   1. Watermark profile (OnlyFans/Fansly/...): the official profile URL comes
 *      directly from local OCR; no page is opened.
 *   2. BangBros public site search when the watermark brand is BangBros.
 *   3. Bing public result page only when no watermark provider exists.
 *
 * The result is a lead, not a confirmed scene. No login, paywall, captcha
 * bypass or cloud writes. Search pages are recorded, then closed.
 *
 * Usage:
 *   node scripts/twitter-official-page-lookup.mjs --tasks TW-0170,TW-0368 --write
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexBridgeClient } from './lib/codex-bridge-client.mjs';
import { CodexBridgeCua } from './lib/cua-bridge-adapter.mjs';
import {
  buildSearchQuery, buildStudioSearchQueries, classifyLookup, detectBlock, mergePlatforms,
  normalizeSearchResults, parsePervCitySearchHtml, parseTourSearchHtml, rankTaskOfficialLeads,
  resolveOfficialProvider,
  shouldProtectPrevious, watermarkProfileResults,
} from './lib/twitter-official-pages.mjs';
import { buildOfficialCatalog, catalogOfficialResults } from './lib/twitter-official-catalog.mjs';
import { openOfficialCatalogSearch } from './lib/official-catalog-search.mjs';
import { mergeCacheShard } from './lib/official-page-cache.mjs';
import { cleanLeadTitle } from './lib/twitter-image-text.mjs';
import { verifyOfficialCatalogResult } from './lib/official-visual-verify.mjs';
import { searchEvilAngel } from './lib/evilangel-search.mjs';
import { feedbackForTask, feedbackExcludesResult } from './lib/search-feedback.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function stamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}
function now() { return new Date().toISOString(); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 1)}\n`);
  try { fs.renameSync(temporary, file); }
  catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}
function relative(file) { return path.relative(ROOT, file).replaceAll('\\', '/'); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function log(message) { console.log(`[${now()}] ${message}`); }
function isBridgeError(error) {
  return /EDGE_EXTENSION|bridge|connect|spawn|ENOENT|ECONN|browser|tab/i.test(String(error?.message || error));
}
async function withBridgeRetry(action, { attempts = bridgeAttempts, delayMs: waitMs = 500 } = {}) {
  let last;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { return await action(); }
    catch (error) {
      last = error;
      if (!isBridgeError(error) || attempt + 1 >= attempts) throw error;
      summary.bridge_retries += 1;
      await sleep(waitMs);
    }
  }
  throw last;
}

const runId = arg('run-id', `twitter-official-pages-${stamp()}`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) throw new Error('INVALID_RUN_ID');
const write = flag('write');
const force = flag('force');
const ignorePrevious = flag('ignore-previous');
const visualVerify = !flag('no-visual-verify');
const useCache = !flag('no-cache');
const maxLeads = Number(arg('max-leads', '5'));
const delayMs = Number(arg('delay-ms', '1200'));
const bridgeAttempts = Number(arg('bridge-attempts', '2'));
if (!Number.isSafeInteger(bridgeAttempts) || bridgeAttempts < 1 || bridgeAttempts > 3) throw new Error('--bridge-attempts must be 1–3');
if (!Number.isSafeInteger(maxLeads) || maxLeads < 1 || maxLeads > 20) throw new Error('--max-leads must be 1–20');
if (!Number.isSafeInteger(delayMs) || delayMs < 250 || delayMs > 30000) throw new Error('--delay-ms must be 250–30000');
const taskIds = String(arg('tasks', '')).split(',').map(value => value.trim()).filter(Boolean);
const matchResultsPath = path.resolve(ROOT, arg('results', 'runs/twitter-match-current/results.json'));
const matchResults = readJson(matchResultsPath, null);
const framesByTask = new Map((matchResults?.tasks || []).map(task => [task.task_id, task.frames || []]));
const summaryPath = path.resolve(ROOT, arg('summary', `runs/${runId}/summary.json`));
const cachePath = path.resolve(ROOT, arg('cache', 'state/official-page-cache.json'));
const cacheShardPath = path.resolve(ROOT, arg('cache-shard', `state/official-page-cache.shards/${runId}.json`));
const CACHE_VERSION = 'official-page-v2-name-first';
function partialPathFor(file) { return file.replace(/\.json$/i, '.partial.json'); }

const platformConfig = readJson(path.join(ROOT, 'config/official-domains.json'), {}) || {};
const studioConfig = readJson(path.join(ROOT, 'config/studios.json'), {}) || {};
const platforms = mergePlatforms(platformConfig.platforms, studioConfig);
const studios = (studioConfig.studios || []).filter(studio => studio?.id && studio.enabled !== false);
let officialCatalog = null;
let officialCatalogSearch = null;
function getOfficialCatalog() {
  if (!officialCatalog) officialCatalog = buildOfficialCatalog(path.join(ROOT, 'data/catalog.sqlite'));
  return officialCatalog;
}
function getOfficialCatalogSearch() {
  if (!officialCatalogSearch) officialCatalogSearch = openOfficialCatalogSearch(path.join(ROOT, 'data/catalog.sqlite'));
  return officialCatalogSearch;
}
function officialCatalogRows(lead, provider) {
  try {
    const rows = getOfficialCatalogSearch().results(lead, { studioId: provider?.id || null });
    if (rows.length) {
      summary.catalog_fts_hits += 1;
      return rows;
    }
  } catch (error) {
    summary.catalog_search_errors += 1;
    log(`catalog FTS unavailable: ${String(error?.message || error).slice(0, 160)}`);
  }
  const rows = catalogOfficialResults(lead, getOfficialCatalog(), { studioId: provider?.id || null });
  if (rows.length) summary.catalog_fallback_hits += 1;
  return rows;
}

function candidateTasks() {
  const itemsDir = path.join(ROOT, 'research/items');
  const ids = taskIds.length ? taskIds : fs.readdirSync(itemsDir).filter(name => /^TW-.*$/.test(name));
  return ids.filter(id => fs.existsSync(path.join(itemsDir, id, 'image-text-candidates.json')));
}

const cache = useCache ? readJson(cachePath, { schema_version: 1, entries: {} }) : { schema_version: 1, entries: {} };
if (!cache.entries || typeof cache.entries !== 'object') cache.entries = {};
const cacheUpdates = {};

function cacheKey(lead) {
  const title = cleanLeadTitle(String(lead?.title || ''), lead?.sources?.[0]?.url || '');
  const performers = [...new Set((lead?.performers || []).map(value => String(value).toLowerCase()))].sort().join('|');
  return crypto.createHash('sha256').update(`${CACHE_VERSION}|${title}|${performers}`).digest('hex');
}
function stripVisual(value) {
  if (!value || typeof value !== 'object') return value;
  const copy = { ...value };
  delete copy.visual;
  delete copy.visual_status;
  delete copy.visual_verified;
  return copy;
}
function cacheLead(lead, provider) {
  if (!useCache || !write || !lead || ['blocked_captcha', 'blocked_policy', 'blocked_bridge', 'search_error'].includes(lead.status)) return;
  const key = cacheKey(lead);
  const entry = {
    schema_version: 1,
    cache_version: CACHE_VERSION,
    status: lead.status,
    provider: lead.provider || provider?.id || null,
    query: lead.query || null,
    search_url: lead.search_url || null,
    best: stripVisual(lead.best),
    official_results: (lead.official_results || []).map(stripVisual).slice(0, 5),
    results: (lead.results || []).slice(0, 5),
    updated_at_utc: now(),
  };
  cache.entries[key] = entry;
  cacheUpdates[key] = entry;
}

const tasks = candidateTasks();
const summary = { schema_version: 1, run_id: runId, started_at_utc: now(),
  providers: { watermark: 0, catalog: 0, tour: 0, pervcity: 0, evilangel: 0, bangbros: 0, bing: 0, google: 0, unsupported: 0 },
  tasks: tasks.length, leads_considered: 0, leads_searched: 0, official_found: 0, official_weak: 0,
  no_official_result: 0, blocked_captcha: 0, blocked_policy: 0, blocked_bridge: 0, search_errors: 0,
  unsupported_brand: 0, bridge_retries: 0, visual_verified: 0, visual_needs_review: 0,
  visual_unavailable: 0, visual_errors: 0, cache_hits: 0, catalog_fts_hits: 0,
  catalog_fallback_hits: 0, catalog_search_errors: 0, feedback_cache_invalidated: 0,
  rows: [], cloud_writes: 0, full_media_downloaded: false };

if (!tasks.length) {
  summary.status = 'no_external_leads';
  summary.finished_at_utc = now();
  if (write) writeJsonAtomic(summaryPath, summary);
  console.log(JSON.stringify({ run_id: runId, status: summary.status, summary_ref: relative(summaryPath), cloud_writes: 0 }, null, 2));
  process.exit(0);
}

let client = null, cua = null, tab = null, blocked = null, bridgeError = null;
async function ensureBrowser() {
  if (cua) return;
  if (bridgeError) throw bridgeError;
  try {
    client = new CodexBridgeClient({ uploadBase: path.join(ROOT, 'runs/image-search-bridge-uploads'), profile: 'full' });
    await client.init();
    if (client.info?.family !== 'edge' || client.info?.type !== 'extension') throw new Error('EDGE_EXTENSION_NOT_CONNECTED');
    cua = new CodexBridgeCua({ client, root: ROOT, uploadBase: path.join(ROOT, 'runs/image-search-bridge-uploads') });
  } catch (error) {
    bridgeError = error;
    throw error;
  }
}
async function openTab(url) {
  await ensureBrowser();
  if (!tab) {
    tab = await cua.createBrowserTab(cua.browserId, url);
    return;
  }
  try {
    await tab.goto(url);
  } catch (error) {
    // A search page may be closed by the site or the previous navigation may
    // leave a stale handle. Replace the single owned tab once instead of
    // failing the whole task batch.
    try { await tab.close(); } catch { /* already gone */ }
    tab = await cua.createBrowserTab(cua.browserId, url);
  }
}

async function extractBingPage() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const page = await tab.evaluate(() => {
      const read = selector => [...document.querySelectorAll(selector)].map(li => {
        const anchor = li.querySelector('h2 a');
        return { title: anchor?.innerText?.trim() || '', url: anchor?.href || '',
          snippet: li.querySelector('.b_caption p, .b_snippet, p')?.innerText?.trim() || '' };
      }).filter(item => item.url);
      let items = read('li.b_algo');
      if (!items.length) {
        items = [...document.querySelectorAll('#b_results h2 a, #b_results a[href]')].map(anchor => ({
          title: anchor.innerText?.trim() || '', url: anchor.href || '',
          snippet: anchor.closest('li')?.innerText?.slice(0, 400) || '',
        })).filter(item => item.url);
      }
      return { title: document.title, text: document.body?.innerText?.slice(0, 5000) || '', items };
    });
    if (page?.items?.length) return page;
    if (attempt < 3) await sleep(600);
  }
  return { title: '', text: '', items: [] };
}

async function extractBangBrosPage() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const page = await tab.evaluate(() => {
      const body = document.body?.innerText || '';
      const map = new Map();
      for (const anchor of document.querySelectorAll('a[href*="/video/"]')) {
        const url = anchor.href;
        if (!/\/video\/\d+/.test(url)) continue;
        const title = (anchor.innerText || '').trim();
        const current = map.get(url);
        if (!current || (!current.title && title)) map.set(url, { title, url, snippet: '' });
      }
      for (const item of map.values()) {
        if (!item.title) continue;
        const index = body.indexOf(item.title);
        if (index >= 0) item.snippet = body.slice(Math.max(0, index - 260), index + item.title.length + 120);
      }
      return { title: document.title, text: body.slice(0, 5000), items: [...map.values()] };
    });
    if (page?.items?.length) return page;
    if (attempt < 4) await sleep(900);
  }
  return { title: '', text: '', items: [] };
}

async function acceptEntryGate(page) {
  if (page.items?.length) return null;
  if (!/before you continue|accept all|同意|接受全部|enter|18\+|age verification/i.test(`${page.title} ${page.text}`)) return null;
  const clicked = await tab.evaluate(() => {
    const candidates = [...document.querySelectorAll('button, input[type=submit], a')];
    const button = candidates.find(item => /^(accept all|accept|enter|i am 18|agree|同意|接受全部|进入)$/i
      .test((item.innerText || item.value || '').trim()));
    if (!button) return null;
    button.click();
    return (button.innerText || button.value || '').trim();
  });
  if (!clicked) return null;
  await sleep(1000);
  return { button: clicked, accepted_at_utc: now() };
}

async function extractGooglePage() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const page = await tab.evaluate(() => {
      const items = [];
      const seen = new Set();
      const blocks = document.querySelectorAll('#search .g, #rso .g, div[data-hveid]');
      for (const block of blocks) {
        const anchor = block.querySelector('a[href^="http"]');
        if (!anchor) continue;
        const href = anchor.href;
        if (!href || href.includes('google.com') || seen.has(href)) continue;
        seen.add(href);
        const heading = block.querySelector('h3');
        const title = heading?.innerText?.trim() || anchor.innerText?.trim() || '';
        const snippetEl = block.querySelector('div[data-sncf], div[style*="-webkit-line-clamp"], .VwiC3b, span.aCOpRe');
        const snippet = snippetEl?.innerText?.trim() || block.innerText?.slice(0, 300) || '';
        if (title) items.push({ title, url: href, snippet });
      }
      if (!items.length) {
        for (const anchor of document.querySelectorAll('#search a[href^="http"]')) {
          const href = anchor.href;
          if (!href || href.includes('google.com') || seen.has(href)) continue;
          seen.add(href);
          const heading = anchor.querySelector('h3') || anchor.closest('div')?.querySelector('h3');
          const title = heading?.innerText?.trim() || anchor.innerText?.trim() || '';
          if (title) items.push({ title, url: href, snippet: '' });
        }
      }
      return { title: document.title, text: document.body?.innerText?.slice(0, 5000) || '', items };
    });
    if (page?.items?.length) return page;
    if (attempt < 3) await sleep(600);
  }
  return { title: '', text: '', items: [] };
}

async function searchGoogle(query) {
  const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=us&num=20`;
  await openTab(url);
  let page = await extractGooglePage();
  let consent = await acceptEntryGate(page);
  if (consent) page = await extractGooglePage();
  return { provider: 'google', url, page, block: detectBlock(page), consent };
}

async function searchWeb(query) {
  try {
    const res = await searchGoogle(query);
    if (!res.block && res.page?.items?.length) return res;
    if (res.block) return res;
  } catch {}
  return searchBing(query);
}

async function searchBing(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en-US&cc=US&count=20`;
  await openTab(url);
  let page = await extractBingPage();
  let consent = await acceptEntryGate(page);
  if (consent) page = await extractBingPage();
  return { provider: 'bing', url, page, block: detectBlock(page), consent };
}

function siteQuery(lead) {
  // Site search should start from performers, not from a third-party title.
  const performers = [...new Set((lead?.performers || [])
    .map(value => String(value || '').trim()).filter(Boolean))].slice(0, 3);
  if (performers.length) return performers.join(' ');
  const performerWords = new Set((lead?.performers || [])
    .flatMap(performer => String(performer).toLowerCase().split(/\s+/))
    .map(word => word.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean));
  const kept = String(lead?.title || '').split(/\s+/).filter(word => {
    const cleaned = word.toLowerCase().replace(/[^a-z0-9]/g, '');
    return cleaned && !performerWords.has(cleaned);
  });
  return kept.join(' ').replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '').replace(/\s+/g, ' ').trim()
    .replace(/^(?:and|with|feat)/i, '').replace(/^[\s\-–—|:]+/, '').trim()
    || String(lead?.title || '');
}

async function extractTourPage() {
  return tab.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText?.slice(0, 5000) || '',
    nextData: document.getElementById('__NEXT_DATA__')?.textContent || '',
  }));
}

async function searchTour(studio, query) {
  const host = new URL(studio.source_url).hostname;
  const url = `https://${host}/search?q=${encodeURIComponent(query)}`;
  await openTab(url);
  await sleep(1200);
  let page = await extractTourPage();
  let consent = await acceptEntryGate(page);
  if (consent) page = await extractTourPage();
  return { provider: 'tour', studio, url, page, block: detectBlock(page), consent };
}

async function extractPervCityPage() {
  return tab.evaluate(() => ({
    title: document.title,
    text: document.body?.innerText?.slice(0, 5000) || '',
    html: document.documentElement?.outerHTML?.slice(0, 500000) || '',
  }));
}

async function searchPervCity(query) {
  const url = `https://pervcity.com/search.php?query=${encodeURIComponent(query)}`;
  await openTab(url);
  await sleep(1200);
  let page = await extractPervCityPage();
  let consent = await acceptEntryGate(page);
  if (consent) page = await extractPervCityPage();
  return { provider: 'pervcity', url, page, block: detectBlock(page), consent };
}

async function verifyResultVisual(result, { taskId, lead } = {}) {
  if (!visualVerify || !result?.url) return { status: visualVerify ? 'unavailable' : 'disabled' };
  const frames = [...new Set([...(lead?.sources || []).map(source => source?.frame_path).filter(Boolean),
    ...(framesByTask.get(taskId) || [])])];
  const visual = await verifyOfficialCatalogResult({ root: ROOT, candidateUrl: result.url, frames });
  result.visual = visual;
  result.visual_status = visual.status;
  result.visual_verified = visual.status === 'verified';
  if (visual.status === 'verified') summary.visual_verified += 1;
  else if (visual.status === 'needs_review') summary.visual_needs_review += 1;
  else if (visual.status === 'unavailable') summary.visual_unavailable += 1;
  else summary.visual_errors += 1;
  return visual;
}

async function searchBangBros(query) {
  const url = `https://bangbros.com/search?q=${encodeURIComponent(query)}`;
  await openTab(url);
  await sleep(1500);
  let page = await extractBangBrosPage();
  let consent = await acceptEntryGate(page);
  if (consent) page = await extractBangBrosPage();
  return { provider: 'bangbros', url, page, block: detectBlock(page), consent };
}

for (const taskId of tasks) {
  const inputPath = path.join(ROOT, 'research/items', taskId, 'image-text-candidates.json');
  const input = readJson(inputPath, null);
  if (!input) continue;
  const watermarkEvidence = readJson(path.join(ROOT, 'research/items', taskId, 'watermark-evidence.json'), null);
  const feedback = feedbackForTask(ROOT, taskId);
  const excludeRejected = result => feedbackExcludesResult(feedback, result);
  const watermark = watermarkEvidence?.watermark || {};
  const watermarkRows = watermarkProfileResults(watermark, platforms);
  const outputPath = path.join(ROOT, 'research/items', taskId, 'official-page-leads.json');
  const previous = readJson(outputPath, null);
  const previousByTitle = new Map((previous?.leads || []).map(lead => [lead.title, lead]));
  const leads = [...(input.external_leads || [])]
    .sort((left, right) => Number(right.score || 0) - Number(left.score || 0))
    .slice(0, maxLeads);
  summary.leads_considered += leads.length;
  const output = { schema_version: 1, task_id: taskId, generated_at_utc: now(),
    source_ref: relative(inputPath),
    watermark_ref: watermarkEvidence ? relative(path.join(ROOT, 'research/items', taskId, 'watermark-evidence.json')) : null,
    watermark: { handles: watermark.handles || [], brands: watermark.brands || [],
      domains: watermark.domains || [] },
    feedback: { counts: feedback.counts || {}, excluded_urls: feedback.excluded_urls || [],
      excluded_scene_ids: feedback.excluded_scene_ids || [], excluded_terms: feedback.excluded_terms || [],
      preferred_terms: feedback.preferred_terms || [], wrong_providers: feedback.wrong_providers || [] },
    leads: [], cloud_writes: 0 };
  log(`task ${taskId} leads=${leads.length} handles=${watermarkRows.length} brands=${(watermark.brands || []).join(',') || '-'}`);
  for (const lead of leads) {
    if (!force && !ignorePrevious && previousByTitle.has(lead.title)) {
      const previousLead = previousByTitle.get(lead.title);
      if (previousLead?.best && feedbackExcludesResult(feedback, previousLead.best)) {
        log(`task ${taskId} previous result excluded by feedback; re-querying`);
      } else {
        output.leads.push(previousLead);
        summary.leads_searched += 1;
        if (previousLead.status === 'official_found') summary.official_found += 1;
        else if (previousLead.status === 'official_weak') summary.official_weak += 1;
        else if (previousLead.status === 'no_official_result') summary.no_official_result += 1;
        continue;
      }
    }
    if (watermarkRows.length) {
      const usableWatermarkRows = watermarkRows.filter(result => !excludeRejected(result));
      if (usableWatermarkRows.length) {
        const lookup = classifyLookup(lead, usableWatermarkRows, platforms, { exclude: excludeRejected });
        const best = lookup.best;
        output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
          provider: 'watermark', query: null, search_url: null, status: lookup.status,
          best, official_results: lookup.official, results: [], searched_at_utc: now(),
          note: 'Official profile inferred from a local frame/thumbnail watermark; the exact scene page is not opened.' });
        summary.providers.watermark += 1;
        summary.leads_searched += 1;
        if (lookup.status === 'official_found') summary.official_found += 1;
        else summary.official_weak += 1;
        log(`task ${taskId} watermark ${lookup.status} best=${best?.url || '-'}`);
        if (delayMs) await sleep(Math.min(delayMs, 300));
        continue;
      }
      log(`task ${taskId} watermark profile rejected by feedback; trying alternate route`);
    }
    const query = buildSearchQuery(lead);
    const provider = resolveOfficialProvider({ lead, watermark, studios, platforms });
    const brandBangBros = provider?.kind === 'bangbros'
      && !(feedback.wrong_providers || []).some(value => value === 'bangbros' || value === 'bangbros.com'
        || value.endsWith('.bangbros.com'));
    const unsupported = !provider && (watermark.brands || []).length > 0;
    if (unsupported) {
      summary.unsupported_brand += 1;
      output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
        provider: 'unsupported', status: 'no_supported_provider', query, results: [],
        official_results: [], best: null,
        note: `No official-page adapter for watermark brands: ${(watermark.brands || []).join(', ')}` });
      summary.providers.unsupported += 1;
      continue;
    }
    try {
      if (useCache && !force) {
        const key = cacheKey(lead);
        const entry = cache.entries[key];
        if (entry?.cache_version === CACHE_VERSION && !String(entry.status || '').startsWith('blocked')) {
          const cached = {
            title: lead.title,
            performers: lead.performers || [],
            lead_score: lead.score || 0,
            provider: entry.provider || provider?.id || null,
            query: entry.query || null,
            search_url: entry.search_url || null,
            status: entry.status,
            best: entry.best ? { ...entry.best } : null,
            official_results: (entry.official_results || []).map(item => ({ ...item })),
            results: (entry.results || []).map(item => ({ ...item })),
            cached: true,
            cache_version: CACHE_VERSION,
            searched_at_utc: entry.updated_at_utc || null,
          };
          const rejected = cached.best && feedbackExcludesResult(feedback, cached.best);
          if (!rejected) {
            const visual = cached.best?.url ? await verifyResultVisual(cached.best, { taskId, lead }) : null;
            if (visual) cached.visual = visual;
            if (visual) cached.visual_status = visual.status;
            output.leads.push(cached);
            summary.cache_hits += 1;
            summary.leads_searched += 1;
            if (cached.status === 'official_found') summary.official_found += 1;
            else if (cached.status === 'official_weak') summary.official_weak += 1;
            else if (cached.status === 'no_official_result') summary.no_official_result += 1;
            log(`task ${taskId} cache ${cached.status} best=${cached.best?.url || '-'}`);
            continue;
          }
          summary.feedback_cache_invalidated += 1;
          log(`task ${taskId} cache rejected by feedback; re-querying`);
        }
      }
      // The local official catalog is the highest-precision provider: it
      // returns the exact public scene URL and never opens a search page.
      if (provider?.kind === 'studio') {
        const catalogRows = officialCatalogRows(lead, provider);
        if (catalogRows.length) {
          const visual = await verifyResultVisual(catalogRows[0], { taskId, lead });
          const lookup = classifyLookup(lead, [...watermarkRows, ...catalogRows], platforms, { exclude: excludeRejected });
          output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
            provider: 'catalog', query: null, search_url: null, status: lookup.status,
            best: lookup.best, official_results: lookup.official, results: catalogRows,
            studio_id: catalogRows[0]?.platform_id || provider.id, visual, visual_status: visual.status,
            searched_at_utc: now(),
            note: 'Matched against the local official catalog; visual review is still required.' });
          summary.providers.catalog += 1;
          summary.leads_searched += 1;
          if (lookup.status === 'official_found') summary.official_found += 1;
          else if (lookup.status === 'official_weak') summary.official_weak += 1;
          else summary.no_official_result += 1;
          log(`task ${taskId} catalog ${lookup.status} best=${lookup.best?.url || '-'} rows=${catalogRows.length}`);
          continue;
        }
        if (provider.studio?.id === 'evilangel') {
          const evilQuery = cleanLeadTitle(String(lead.title || ''), lead?.sources?.[0]?.url || '')
            .replace(/["“”]/g, ' ').replace(/\s+/g, ' ').trim();
          if (evilQuery) {
            const searched = await searchEvilAngel(evilQuery);
            const rows = searched.rows || [];
            if (rows.length) {
              const lookup = classifyLookup(lead, [...watermarkRows, ...rows], platforms, { exclude: excludeRejected });
              const visual = await verifyResultVisual(lookup.best, { taskId, lead });
              output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
                provider: 'evilangel', query: searched.query, search_url: searched.search_url, status: lookup.status,
                best: lookup.best, official_results: lookup.official, results: rows.slice(0, 10),
                visual, visual_status: visual.status, searched_at_utc: now(),
                note: 'Public EvilAngel site search; visual review is still required.' });
              summary.providers.evilangel += 1;
              summary.leads_searched += 1;
              if (lookup.status === 'official_found') summary.official_found += 1;
              else if (lookup.status === 'official_weak') summary.official_weak += 1;
              else summary.no_official_result += 1;
              log(`task ${taskId} evilangel ${lookup.status} best=${lookup.best?.url || '-'} rows=${rows.length}`);
              if (delayMs) await sleep(Math.min(delayMs, 400));
              continue;
            }
          }
        }
        // The five tour studios expose a public Next.js search endpoint. It is
        // a fallback when the local catalog has no exact scene.
        if (provider.studio?.source_kind === 'tour_scenes') {
          let best = null, bestQuery = null, bestUrl = null, bestRows = [], bestConsent = null;
          for (const candidateQuery of buildStudioSearchQueries(lead, { avoidTerms: feedback.excluded_terms })) {
            const searched = await withBridgeRetry(() => searchTour(provider.studio, candidateQuery));
            if (searched.block) {
              blocked = searched.block;
              summary.blocked_captcha += searched.block === 'blocked_captcha' ? 1 : 0;
              summary.blocked_policy += searched.block === 'blocked_policy' ? 1 : 0;
              output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
                provider: 'tour', status: searched.block, query: candidateQuery, search_url: searched.url,
                results: [], official_results: [], best: null });
              log(`task ${taskId} tour blocked=${searched.block}`);
              break;
            }
            const rows = parseTourSearchHtml(searched.page.nextData, {
              studio: provider.studio, platform: platforms.find(item => item.id === provider.id),
            });
            const lookup = classifyLookup(lead, [...watermarkRows, ...rows], platforms, { exclude: excludeRejected });
            if (!best || Number(lookup.best?.score || 0) > Number(best.best?.score || 0)) {
              best = lookup; bestQuery = candidateQuery; bestUrl = searched.url; bestRows = rows;
              bestConsent = searched.consent || null;
            }
            if (lookup.status === 'official_found') break;
          }
          if (blocked) break;
          if (best?.official?.length) {
            const visual = await verifyResultVisual(best.best, { taskId, lead });
            output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
              provider: 'tour', query: bestQuery, search_url: bestUrl, status: best.status,
              best: best.best, official_results: best.official, results: bestRows.slice(0, 10),
              consent: bestConsent, visual, visual_status: visual.status, searched_at_utc: now() });
            summary.providers.tour += 1;
            summary.leads_searched += 1;
            if (best.status === 'official_found') summary.official_found += 1;
            else if (best.status === 'official_weak') summary.official_weak += 1;
            else summary.no_official_result += 1;
            log(`task ${taskId} tour ${best.status} best=${best.best?.url || '-'} rows=${bestRows.length}`);
            if (delayMs) await sleep(delayMs);
            continue;
          }
        }
      }
      if (provider?.kind === 'studio' && provider.studio?.id === 'pervcity') {
        let best = null, bestQuery = null, bestUrl = null, bestRows = [], bestConsent = null;
        for (const candidateQuery of buildStudioSearchQueries(lead, { avoidTerms: feedback.excluded_terms })) {
          const searched = await withBridgeRetry(() => searchPervCity(candidateQuery));
          if (searched.block) {
            blocked = searched.block;
            summary.blocked_captcha += searched.block === 'blocked_captcha' ? 1 : 0;
            summary.blocked_policy += searched.block === 'blocked_policy' ? 1 : 0;
            output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
              provider: 'pervcity', status: searched.block, query: candidateQuery, search_url: searched.url,
              results: [], official_results: [], best: null });
            log(`task ${taskId} pervcity blocked=${searched.block}`);
            break;
          }
          const rows = parsePervCitySearchHtml(searched.page.html, {
            studio: provider.studio, platform: platforms.find(item => item.id === provider.id),
          });
          const lookup = classifyLookup(lead, [...watermarkRows, ...rows], platforms, { exclude: excludeRejected });
          if (!best || Number(lookup.best?.score || 0) > Number(best.best?.score || 0)) {
            best = lookup; bestQuery = candidateQuery; bestUrl = searched.url; bestRows = rows;
            bestConsent = searched.consent || null;
          }
          if (lookup.status === 'official_found') break;
        }
        if (blocked) break;
        if (best?.official?.length) {
          const visual = await verifyResultVisual(best.best, { taskId, lead });
          output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
            provider: 'pervcity', query: bestQuery, search_url: bestUrl, status: best.status,
            best: best.best, official_results: best.official, results: bestRows.slice(0, 10),
            consent: bestConsent, visual, visual_status: visual.status, searched_at_utc: now() });
          summary.providers.pervcity += 1;
          summary.leads_searched += 1;
          if (best.status === 'official_found') summary.official_found += 1;
          else if (best.status === 'official_weak') summary.official_weak += 1;
          else summary.no_official_result += 1;
          log(`task ${taskId} pervcity ${best.status} best=${best.best?.url || '-'} rows=${bestRows.length}`);
          if (delayMs) await sleep(delayMs);
          continue;
        }
      }
      if (!query) {
        output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
          provider: provider?.id || 'bing', status: 'empty_query', query, results: [],
          official_results: [], best: null });
        continue;
      }
      const providerQuery = brandBangBros ? siteQuery(lead) : query;
      const searched = await withBridgeRetry(() => brandBangBros
        ? searchBangBros(providerQuery) : searchWeb(providerQuery));
      summary.providers[searched.provider] = (summary.providers[searched.provider] || 0) + 1;
      if (searched.block) {
        blocked = searched.block;
        summary.blocked_captcha += searched.block === 'blocked_captcha' ? 1 : 0;
        summary.blocked_policy += searched.block === 'blocked_policy' ? 1 : 0;
        output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
          provider: searched.provider, status: searched.block, query, search_url: searched.url,
          results: [], official_results: [], best: null });
        log(`task ${taskId} blocked=${searched.block}`);
        break;
      }
      const rows = normalizeSearchResults(searched.page.items, platforms);
      const lookup = classifyLookup(lead, [...watermarkRows, ...rows], platforms, { exclude: excludeRejected });
      output.leads.push({
        title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
        provider: searched.provider, query: providerQuery, search_url: searched.url, status: lookup.status,
        best: lookup.best, official_results: lookup.official,
        results: rows.slice(0, 10), consent: searched.consent,
        searched_at_utc: now(),
      });
      summary.leads_searched += 1;
      if (lookup.status === 'official_found') summary.official_found += 1;
      else if (lookup.status === 'official_weak') summary.official_weak += 1;
      else summary.no_official_result += 1;
      log(`task ${taskId} ${searched.provider} ${lookup.status} best=${lookup.best?.url || '-'} results=${rows.length}`);
      if (delayMs) await sleep(delayMs);
    } catch (error) {
      const bridgeUnavailable = /EDGE_EXTENSION|bridge|connect|spawn|ENOENT|ECONN|browser/i.test(String(error?.message || error));
      if (bridgeUnavailable) summary.blocked_bridge += 1;
      else summary.search_errors += 1;
      output.leads.push({ title: lead.title, performers: lead.performers || [], lead_score: lead.score || 0,
        provider: provider?.id || (brandBangBros ? 'bangbros' : 'bing'),
        status: bridgeUnavailable ? 'blocked_bridge' : 'search_error',
        query, error: String(error?.message || error).slice(0, 300),
        results: [], official_results: [], best: null });
      log(`task ${taskId} ${bridgeUnavailable ? 'blocked_bridge' : 'search_error'} ${String(error?.message || error).slice(0, 160)}`);
      if (bridgeUnavailable) break;
    }
  }
  const ranked = rankTaskOfficialLeads(output.leads, { watermarkBrands: watermark.brands || [] });
  output.ranked_official = ranked.slice(0, 5);
  output.best = ranked[0] ? output.leads.map(lead => lead.best).filter(Boolean)
    .find(best => best.url === ranked[0].url) || null : null;
  output.weak_best = output.leads.map(lead => lead.best).filter(Boolean)
    .filter(best => !output.best || best.url !== output.best.url)
    .sort((left, right) => Number(right.score || 0) - Number(left.score || 0))[0] || null;
  output.status = output.leads.some(lead => lead.status === 'official_found') ? 'official_found'
    : output.leads.some(lead => lead.status === 'official_weak') ? 'official_weak'
      : output.leads.some(lead => ['blocked_captcha', 'blocked_policy'].includes(lead.status)) ? 'blocked'
        : output.leads.some(lead => lead.status === 'blocked_bridge') ? 'blocked_bridge'
          : output.leads.some(lead => lead.status === 'search_error') ? 'partial'
            : output.leads.some(lead => lead.status === 'no_supported_provider') ? 'no_supported_provider'
              : output.leads.length ? 'no_official_result' : 'no_external_leads';
  const incomplete = Boolean(blocked) || summary.blocked_bridge > 0 || summary.search_errors > 0;
  if (!incomplete) {
    for (const lead of output.leads) {
      if (!lead?.cached) cacheLead(lead);
    }
  }
  const hasPrevious = fs.existsSync(outputPath);
  const protectPrevious = shouldProtectPrevious({ incomplete, hasPrevious });
  const targetPath = protectPrevious ? partialPathFor(outputPath) : outputPath;
  output.partial = incomplete;
  output.output_ref = relative(targetPath);
  if (write) {
    if (!protectPrevious && hasPrevious) {
      try { fs.copyFileSync(outputPath, `${outputPath}.bak`); } catch { /* best effort backup */ }
    }
    writeJsonAtomic(targetPath, output);
  }
  summary.partial = Boolean(incomplete);
  summary.partial_ref = protectPrevious ? relative(targetPath) : null;
  summary.rows.push({ task_id: taskId, leads: output.leads.length,
    official_found: output.leads.filter(lead => lead.status === 'official_found').length,
    official_weak: output.leads.filter(lead => lead.status === 'official_weak').length,
    status: output.status, ref: relative(targetPath), written: write, partial: Boolean(incomplete),
    watermark_handles: watermarkRows.map(row => row.url),
    best: ranked.slice(0, 3).map(row => ({ url: row.url,
      title: row.lead_title, platform: row.platform_name, score: row.score,
      result_type: row.watermark_profile ? 'official_profile' : row.catalog_scene ? 'catalog_scene' : 'search_result',
      visual_status: row.visual_status })),
    weak_best: output.weak_best ? { url: output.weak_best.url, score: output.weak_best.score } : null,
    visual: output.leads.filter(lead => lead.visual_status).map(lead => ({ url: lead.best?.url || null,
      status: lead.visual_status })).slice(0, 5),
    ranked_ref: relative(targetPath) });
  if (blocked) break;
}
summary.status = blocked ? blocked
  : summary.blocked_bridge ? 'blocked_bridge'
    : summary.official_found ? 'official_found'
      : summary.search_errors ? 'partial'
        : 'complete';
summary.finished_at_utc = now();
summary.summary_ref = relative(summaryPath);
if (write) {
  if (useCache) {
    try {
      if (Object.keys(cacheUpdates).length) {
        writeJsonAtomic(cacheShardPath, { schema_version: 1, run_id: runId,
          updated_at_utc: now(), entries: cacheUpdates });
        const merged = await mergeCacheShard({ root: ROOT, cacheRef: relative(cachePath),
          shardRef: relative(cacheShardPath) });
        summary.cache_merged = merged.merged;
        summary.cache_shard_merged = true;
      }
    } catch (error) {
      summary.cache_merge_error = String(error?.message || error).slice(0, 300);
      summary.cache_shard_ref = fs.existsSync(cacheShardPath) ? relative(cacheShardPath) : null;
      log(`cache merge deferred: ${summary.cache_merge_error}`);
    }
  }
  writeJsonAtomic(summaryPath, summary);
}
console.log(JSON.stringify({ run_id: runId, status: summary.status, summary_ref: relative(summaryPath),
  totals: { tasks: summary.tasks, leads_considered: summary.leads_considered, leads_searched: summary.leads_searched,
    official_found: summary.official_found, official_weak: summary.official_weak,
    no_official_result: summary.no_official_result, blocked_captcha: summary.blocked_captcha,
    blocked_policy: summary.blocked_policy, blocked_bridge: summary.blocked_bridge,
    search_errors: summary.search_errors, unsupported_brand: summary.unsupported_brand,
    providers: summary.providers, bridge_retries: summary.bridge_retries, cache_hits: summary.cache_hits,
    visual_verified: summary.visual_verified,
    visual_needs_review: summary.visual_needs_review, visual_unavailable: summary.visual_unavailable,
    visual_errors: summary.visual_errors, catalog_fts_hits: summary.catalog_fts_hits,
    catalog_fallback_hits: summary.catalog_fallback_hits, catalog_search_errors: summary.catalog_search_errors,
    feedback_cache_invalidated: summary.feedback_cache_invalidated },
  rows: summary.rows, cloud_writes: 0 }, null, 2));
try { officialCatalogSearch?.close(); } catch {}
try { await tab?.close(); } catch {}
try { await client?.close(); } catch {}
