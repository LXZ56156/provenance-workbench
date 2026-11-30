/**
 * Pure helpers for resolving external image-search leads to official public
 * pages. A search result is a lead, never a confirmed scene.
 */
import { cleanLeadTitle, studioHints } from './twitter-image-text.mjs';

const STOP = new Set(['the', 'and', 'with', 'for', 'from', 'feat', 'featuring', 'video', 'videos']);
const QUERY_STOP = new Set([...STOP, 'cant', 'can', 'get', 'gets', 'enough', 'only', 'com', 'www']);
const TOUR_STUDIO_IDS = new Set(['trueanal', 'allanal', 'analonly', 'nympho', 'swallowed']);
const BLOCK_PATTERNS = [
  [/captcha|unusual traffic|verify (?:that )?you are (?:a )?human|not a robot|robot check/i, 'blocked_captcha'],
  [/access denied|forbidden|request blocked|content policy|terms of use violation/i, 'blocked_policy'],
];

export function normalizeHost(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function mergePlatforms(configPlatforms, studioConfig) {
  const byId = new Map();
  for (const platform of configPlatforms || []) {
    if (!platform?.id || !Array.isArray(platform.domains)) continue;
    byId.set(platform.id, {
      id: platform.id,
      name: platform.name || platform.id,
      domains: platform.domains.map(domain => String(domain).toLowerCase().replace(/^\./, '')),
      priority: Number.isFinite(Number(platform.priority)) ? Number(platform.priority) : 5,
    });
  }
  for (const studio of studioConfig?.studios || []) {
    if (!studio?.id || !studio.source_url) continue;
    const host = normalizeHost(studio.source_url);
    if (!host) continue;
    const domain = host.startsWith('tour.') ? host.slice(5) : host;
    const existing = byId.get(studio.id);
    if (existing) {
      if (!existing.domains.includes(domain)) existing.domains.push(domain);
    } else {
      byId.set(studio.id, { id: studio.id, name: studio.name || studio.id,
        domains: [domain], priority: Number(studio.priority) || 5 });
    }
  }
  return [...byId.values()];
}

export function officialPlatformFor(url, platforms) {
  const host = normalizeHost(url);
  if (!host) return null;
  let best = null;
  for (const platform of platforms || []) {
    for (const domain of platform.domains || []) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        if (!best || platform.priority > best.priority) best = platform;
      }
    }
  }
  return best;
}

export function resolveOfficialProvider({ lead, watermark = {}, studios = [], platforms = [] } = {}) {
  const studioById = new Map((studios || []).filter(studio => studio?.id).map(studio => [String(studio.id).toLowerCase(), studio]));
  const text = `${lead?.title || ''} ${(lead?.performers || []).join(' ')}`.trim();
  const hintIds = [...new Set([
    ...(lead?.studio_hints || []),
    ...studioHints(text, lead?.sources?.[0]?.url || ''),
  ].map(value => String(value).toLowerCase()))];
  for (const id of hintIds) {
    const studio = studioById.get(id);
    if (studio) return { id, kind: 'studio', studio, source: 'lead' };
  }
  const brandIds = [...new Set([...(watermark?.confident_brands || []), ...(watermark?.brands || [])]
    .map(value => String(value).toLowerCase()))];
  for (const id of brandIds) {
    const studio = studioById.get(id);
    if (studio) return { id, kind: 'studio', studio, source: 'watermark' };
  }
  if (hintIds.includes('bangbros') || brandIds.includes('bangbros') || /(^|\s)bang\s*bros(\s|$)/i.test(text)) {
    return { id: 'bangbros', kind: 'bangbros', source: 'brand' };
  }
  const platform = (platforms || []).find(item => brandIds.includes(String(item.id).toLowerCase())
    || hintIds.includes(String(item.id).toLowerCase()));
  if (platform) return { id: platform.id, kind: 'platform', platform, source: 'watermark' };
  return null;
}

export function buildStudioSearchQueries(lead, { limit = 2, avoidTerms = [] } = {}) {
  const avoid = new Set((avoidTerms || []).map(value => String(value).toLowerCase().trim()).filter(Boolean));
  // Official sites index scenes by performer names. Never search noisy third-party titles
  // on official studio search bars; only use verified performer names.
  const performers = [...new Set((lead?.performers || [])
    .map(value => String(value).trim())
    .filter(name => name && !avoid.has(name.toLowerCase())))];
  const queries = [];
  for (const name of performers) {
    const q = words(name).join(' ');
    if (q) queries.push(q);
  }
  if (performers.length >= 2) {
    queries.push(performers.slice(0, 2).map(p => words(p).join(' ')).join(' '));
  }
  return [...new Set(queries.map(query => query.replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, limit);
}

export function parseTourSearchHtml(html, { studio = null, platform = null } = {}) {
  if (!studio?.source_url || !TOUR_STUDIO_IDS.has(String(studio.id))) return [];
  const raw = String(html || '').trim();
  if (!raw) return [];
  let pageProps;
  try {
    if (raw.startsWith('{')) {
      pageProps = JSON.parse(raw)?.props?.pageProps;
    } else {
      const match = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(raw);
      if (!match) return [];
      pageProps = JSON.parse(match[1])?.props?.pageProps;
    }
  } catch { return []; }
  const items = pageProps?.contents?.data;
  if (!Array.isArray(items)) return [];
  let host;
  try { host = new URL(studio.source_url).hostname.toLowerCase(); }
  catch { return []; }
  const canonicalHost = host.startsWith('tour.') ? host : `tour.${host}`;
  const rows = [];
  for (const item of items) {
    const slug = String(item?.slug || '').trim();
    if (!slug || !/^[a-z0-9-]+$/i.test(slug)) continue;
    rows.push({
      url: `https://${canonicalHost}/scenes/${slug}`,
      title: String(item.title || item.name || slug).trim(),
      snippet: 'tour search',
      host: canonicalHost,
      official: true,
      platform_id: studio.id || platform?.id || null,
      platform_name: studio.name || platform?.name || studio.id,
      platform_priority: Number(studio.priority || platform?.priority || 0),
      scene_id: item.id ?? null,
      slug,
    });
  }
  return rows;
}

export function parsePervCitySearchHtml(html, { studio = null, platform = null } = {}) {
  const rows = [];
  const seen = new Set();
  const pattern = /<h2[^>]*>\s*<a[^>]+href="([^"]*\/trailers\/[^"]+\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of String(html || '').matchAll(pattern)) {
    const url = match[1].replace(/&amp;/g, '&');
    if (seen.has(url)) continue;
    seen.add(url);
    const title = match[2].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    rows.push({
      url,
      title,
      snippet: 'pervcity search',
      host: 'pervcity.com',
      official: true,
      platform_id: 'pervcity',
      platform_name: studio?.name || platform?.name || 'PervCity',
      platform_priority: Number(studio?.priority || platform?.priority || 6),
    });
  }
  return rows;
}

export function buildSearchQuery(lead) {
  // Image-search titles are frequently noisy third-party titles. Use the
  // performer names first; the official site already indexes its own titles.
  const performers = [...new Set((lead?.performers || [])
    .map(value => String(value || '').trim())
    .filter(Boolean))].slice(0, 3);
  if (performers.length) return performers.join(' ').slice(0, 300);
  const title = cleanLeadTitle(String(lead?.title || ''), lead?.sources?.[0]?.url || '')
    .replace(/["“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Only when no performer could be extracted, use a short token query. Never
  // quote the full third-party title.
  return [...new Set(words(title))].slice(0, 5).join(' ').slice(0, 300);
}

function words(value) {
  return String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/).filter(word => word.length >= 3 && !STOP.has(word));
}

function overlap(left, right) {
  const a = new Set(words(left)), b = new Set(words(right));
  if (!a.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / a.size;
}

export function normalizeSearchResults(items, platforms, { limit = 30 } = {}) {
  const seen = new Set();
  const rows = [];
  for (const item of items || []) {
    const url = String(item?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const host = normalizeHost(url);
    if (!host || /(^|\.)(bing|microsoft|msn)\.com$/.test(host)) continue;
    const key = url.replace(/[#?].*$/, '').replace(/\/+$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const platform = officialPlatformFor(url, platforms);
    rows.push({
      url,
      title: String(item?.title || '').trim(),
      snippet: String(item?.snippet || '').trim(),
      host,
      official: Boolean(platform),
      platform_id: platform?.id || null,
      platform_name: platform?.name || null,
      platform_priority: platform?.priority || 0,
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

export function scoreOfficialResult(result, lead, platform) {
  const performerWords = new Set((lead?.performers || []).flatMap(name => words(name)));
  const leadTokens = [...new Set(words(lead?.title).filter(word => !performerWords.has(word)))];
  const resultText = words(`${result.title} ${result.snippet}`).join(' ');
  const titleHits = leadTokens.filter(word => resultText.includes(word)).length;
  const titleSim = leadTokens.length ? titleHits / leadTokens.length : 0;
  const leadPerformers = (lead?.performers || []).map(value => words(value).join(' '));
  const fullResultText = words(`${result.title} ${result.snippet} ${result.url}`).join(' ');
  const performerHits = leadPerformers.filter(name => name && fullResultText.includes(name)).length;
  const urlWords = new Set(words(result.url.replace(/[^a-z0-9]+/gi, ' ')));
  const pathSim = leadTokens.length ? leadTokens.filter(word => urlWords.has(word)).length / leadTokens.length : 0;
  const resultTitleTokens = [...new Set(words(result.title))];
  const leadText = words(lead.title).join(' ');
  const resultCoverage = resultTitleTokens.length
    ? resultTitleTokens.filter(word => leadText.includes(word)).length / resultTitleTokens.length : 0;
  const exactTitle = leadTokens.length > 0 && resultTitleTokens.length === leadTokens.length
    && leadTokens.every(word => resultTitleTokens.includes(word));
  const score = Math.round(titleSim * 60 + Math.min(2, performerHits) * 10
    + Math.min(10, Number(platform?.priority || result.platform_priority || 0))
    + pathSim * 10 + resultCoverage * 10 + (exactTitle ? 25 : 0));
  return {
    score,
    metrics: { title_overlap: Number(titleSim.toFixed(3)), result_title_coverage: Number(resultCoverage.toFixed(3)),
      title_tokens: leadTokens, result_title_tokens: resultTitleTokens,
      exact_title_match: exactTitle, performer_hits: performerHits, url_overlap: Number(pathSim.toFixed(3)),
      platform_priority: platform?.priority || result.platform_priority || 0 },
  };
}

export function watermarkProfileResults(watermark, platforms) {
  const rows = [];
  for (const handle of watermark?.handles || []) {
    const platform = (platforms || []).find(item => item.id === handle.platform);
    if (!handle.url || !platform) continue;
    rows.push({
      url: handle.url,
      title: `${platform.name} @${handle.handle}`,
      snippet: 'watermark profile',
      host: normalizeHost(handle.url),
      official: true,
      platform_id: platform.id,
      platform_name: platform.name,
      platform_priority: platform.priority,
      watermark_profile: true,
      handle: handle.handle,
    });
  }
  return rows;
}

export function shouldProtectPrevious({ incomplete = false, hasPrevious = false } = {}) {
  return Boolean(incomplete && hasPrevious);
}

export function officialCandidateEligible(result) {
  if (!result) return { eligible: false, reasons: ['no_result'] };
  if (result.watermark_profile) return { eligible: true, reasons: ['watermark_profile'] };
  const reasons = [];
  if (result.catalog_scene) {
    const metrics = result.catalog_metrics || result.metrics || {};
    if (result.catalog_tier === 'A') reasons.push('catalog_tier_a');
    if (result.catalog_tier === 'B' && (metrics.specific_performer_hits?.length || metrics.title_jaccard >= 0.6)) {
      reasons.push('catalog_tier_b_grounded');
    }
    if (reasons.length) return { eligible: true, reasons };
  }
  const metrics = result.metrics || {};
  if (metrics.exact_title_match && Number(metrics.performer_hits || 0) >= 1) {
    reasons.push('exact_title_with_performer');
  }
  if (Number(metrics.title_overlap || 0) >= 0.8 && Number(metrics.performer_hits || 0) >= 1) {
    reasons.push('high_title_with_performer');
  }
  // A one-word result such as "/alexis" can be fully covered by a performer
  // name while saying nothing about the scene. Require at least two scene
  // title tokens on both sides before treating coverage as scene evidence.
  if (Number(metrics.result_title_coverage || 0) >= 0.8 && Number(metrics.performer_hits || 0) >= 1
    && (metrics.title_tokens?.length || 0) >= 2 && (metrics.result_title_tokens?.length || 0) >= 2) {
    reasons.push('result_title_coverage_with_performer');
  }
  return { eligible: reasons.length > 0, reasons };
}

export function classifyLookup(lead, results, platforms, { exclude = null } = {}) {
  const official = [];
  for (const result of results || []) {
    if (exclude && exclude(result)) continue;
    const platform = officialPlatformFor(result.url, platforms);
    if (!platform) continue;
    if (result.watermark_profile) {
      official.push({ ...result, platform_id: platform.id, platform_name: platform.name,
        score: 90 + Math.min(10, Number(platform.priority || 0)),
        metrics: { watermark_profile: true, handle: result.handle || null } });
      continue;
    }
    const scored = scoreOfficialResult(result, lead, platform);
    if (result.catalog_scene) {
      scored.score = Math.max(scored.score, Math.min(100, Number(result.catalog_score) || 0));
      scored.catalog_metrics = result.metrics || null;
      scored.metrics.catalog_scene = true;
      scored.metrics.catalog_tier = result.catalog_tier || null;
    }
    official.push({ ...result, platform_id: platform.id, platform_name: platform.name, ...scored });
  }
  official.sort((left, right) => right.score - left.score || left.url.localeCompare(right.url));
  const best = official[0] || null;
  const eligibility = officialCandidateEligible(best);
  if (best) {
    best.strict_eligible = eligibility.eligible;
    best.strict_reasons = eligibility.reasons;
  }
  const status = !best ? 'no_official_result'
    : best.score >= 30 && eligibility.eligible ? 'official_found' : 'official_weak';
  return { status, best, official: official.slice(0, 5) };
}

export function rankTaskOfficialLeads(leads, { watermarkBrands = [] } = {}) {
  const byUrl = new Map();
  const brands = new Set((watermarkBrands || []).map(value => String(value).toLowerCase()));
  for (const lead of leads || []) {
    const best = lead?.best;
    if (!best?.url) continue;
    const found = lead.status === 'official_found' || best.status === 'official_found';
    if (!found) continue;
    const metrics = best.metrics || {};
    let score = Number(best.score || 0);
    if (best.catalog_scene) score += 12;
    if (best.watermark_profile) score += 8;
    if (best.visual_status === 'verified') score += 6;
    if (metrics.exact_title_match) score += 8;
    if (Number(metrics.performer_hits || 0) >= 2) score += 5;
    if (lead.provider === 'catalog') score += 5;
    if ((lead.official_results || []).length > 1) score += Math.min(5, (lead.official_results || []).length);
    const platform = String(best.platform_id || '').toLowerCase();
    if (brands.has(platform)) score += 10;
    const row = {
      url: best.url,
      score,
      lead_title: lead.title || null,
      provider: lead.provider || null,
      platform_id: best.platform_id || null,
      platform_name: best.platform_name || null,
      catalog_scene: Boolean(best.catalog_scene),
      watermark_profile: Boolean(best.watermark_profile),
      strict_reasons: best.strict_reasons || [],
      visual_status: best.visual_status || null,
      evidence_count: 1,
    };
    const previous = byUrl.get(best.url);
    if (previous) {
      previous.evidence_count += 1;
      previous.score = Math.max(previous.score, score);
      if (!previous.visual_status && row.visual_status) previous.visual_status = row.visual_status;
    } else {
      byUrl.set(best.url, row);
    }
  }
  for (const row of byUrl.values()) {
    row.score += Math.min(12, Math.max(0, row.evidence_count - 1) * 3);
  }
  return [...byUrl.values()].sort((left, right) => right.score - left.score
    || left.url.localeCompare(right.url));
}

export function detectBlock({ title = '', text = '', url = '' } = {}) {
  const haystack = `${title} ${text} ${url}`;
  for (const [pattern, status] of BLOCK_PATTERNS) {
    if (pattern.test(haystack)) return status;
  }
  return null;
}
