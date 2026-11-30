/**
 * Normalize third-party image-search result text into traceable catalog leads.
 *
 * This module never confirms a scene, fetches a page, or writes task/cloud
 * state. A lead is only a candidate for visual review.
 */
import crypto from 'node:crypto';

const STOP = new Set([
  'the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'at', 'to', 'by',
  'from', 'that', 'this', 'she', 'he', 'it', 'her', 'his', 'my', 'me', 'is',
  'are', 'was', 'were', 'be', 'been', 'as', 'or', 'but', 'not', 'no', 'new',
  'hot', 'sexy', 'free', 'full', 'watch', 'video', 'videos', 'porn', 'porno',
  'xxx', 'hd', 'tube', 'site', 'page', 'scene', 'clip', 'movie', 'part',
  'foto', 'photo', 'photos', 'pic', 'pics', 'forum', 'database', 'complete',
  'latest', 'best', 'top', 'more', 'get', 'gets', 'got', 'her', 'his',
]);

const STUDIO_ALIASES = new Map([
  ['trueanal', ['true anal', 'trueanal']],
  ['analonly', ['anal only', 'analonly']],
  ['nympho', ['nympho']],
  ['swallowed', ['swallowed']],
  ['allanal', ['all anal', 'allanal']],
  ['pervcity', ['perv city', 'pervcity']],
  ['evilangel', ['evil angel', 'evilangel']],
]);

const SITE_WORD = /(?:\.(?:com|net|org|xxx|app|tv|co|io)\b|porn|tube|forum|database|foto|photo|video|site|page)/i;

export function normalizeText(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[_./|]+/g, ' ')
    .replace(/[^a-z0-9#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compactText(value) {
  return normalizeText(value).replace(/[^a-z0-9]+/g, '');
}

export function hostBrand(value) {
  try {
    const labels = new URL(String(value)).hostname.toLowerCase().replace(/^www\./, '').split('.');
    const label = labels.length >= 2 ? labels[labels.length - 2] : labels[0];
    return String(label || '').replace(/[^a-z0-9]+/g, '');
  } catch {
    return '';
  }
}

export function cleanResultTitle(value, url = '') {
  let text = String(value || '').split(/\r?\n/)[0].trim();
  const brand = hostBrand(url);

  const cleanPartMetadata = (s) => s
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
    .replace(/\b\d{3,4}p\b/gi, ' ')
    .replace(/[\s·•|:–—-]+/g, ' ')
    .trim();

  const isSiteLabel = (segment) => {
    const raw = segment.trim();
    if (!raw) return true;
    const stripped = cleanPartMetadata(raw);
    const compact = compactText(stripped);
    const words = stripped ? stripped.split(/\s+/) : [];
    if (words.length <= 3 && stripped.length <= 35) {
      if (SITE_WORD.test(stripped)) return true;
      if (brand && (compact === brand || compact.startsWith(brand) || compact.endsWith(brand))) return true;
      if (/^(?:pornone|porntasia|pornwhite|porn-w|forumophilia|eporner|xxdbx|jizzbunker|scrolller|upornia|gifsauce|reddit|pixhost)$/i.test(compact)) return true;
    }
    return false;
  };

  const parts = text.split(/\s+[-–—]\s+/);
  while (parts.length > 1 && isSiteLabel(parts[parts.length - 1])) {
    parts.pop();
  }
  while (parts.length > 1 && isSiteLabel(parts[0])) {
    parts.shift();
  }

  let res = parts.join(' - ');
  res = res
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
    .replace(/\b\d{3,4}p\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|:·•]+|[\s\-–—|:·•]+$/g, '')
    .trim();

  if (brand) {
    const trailingWords = res.split(/\s+/);
    const lastWord = trailingWords[trailingWords.length - 1];
    if (lastWord && compactText(lastWord) === brand) {
      trailingWords.pop();
      res = trailingWords.join(' ');
    }
  }
  return res.trim();
}

export function cleanLeadTitle(value, url = '') {
  let text = cleanResultTitle(value, url);
  text = text
    .replace(/\b\d+(?:\.\d+)?\s*(?:MB|GB|KB)\b/gi, ' ')
    .replace(/\.(?:mp4|mov|mkv|webm|avi|wmv|flv|ts)(?:\.\d+)?\b/gi, ' ')
    .replace(/\b(?:www\.)?[a-z0-9-]+\.(?:com|net|org|xxx|tv|app|co|io)\b/gi, ' ')
    .replace(/\b(?:eporner|beeg|spankbang|xvideos|xnxx|xhamster|toroporno|toro|coomer|fapello|thothub)\b/gi, ' ')
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b/gi, ' ')
    .replace(/\b\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
    .replace(/\b\d{3,4}p\b/gi, ' ')
    .replace(/\(\s*\)|\s*\[\s*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|:·•]+|[\s\-–—|:·•]+$/g, '')
    .trim();
  return text || String(value || '').trim();
}

const MONTHS = new Map(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
  .map((name, index) => [name, index + 1]));

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

export function parseResultDate(value) {
  const text = String(value || '');
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (iso) return iso[1];
  const monthFirst = /\b([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(text);
  if (monthFirst && MONTHS.has(monthFirst[1].slice(0, 3).toLowerCase())) {
    return isoDate(monthFirst[3], MONTHS.get(monthFirst[1].slice(0, 3).toLowerCase()), monthFirst[2]);
  }
  const dayFirst = /\b(\d{1,2})\s+([a-z]{3,9})\.?\s+(\d{4})\b/i.exec(text);
  if (dayFirst && MONTHS.has(dayFirst[2].slice(0, 3).toLowerCase())) {
    return isoDate(dayFirst[3], MONTHS.get(dayFirst[2].slice(0, 3).toLowerCase()), dayFirst[1]);
  }
  return null;
}

export function parseResolution(value) {
  const match = /\b(\d{3,4})\s*[x×]\s*(\d{3,4})\b/i.exec(String(value || ''));
  return match ? `${match[1]}x${match[2]}` : null;
}

export function parseSceneNumber(value) {
  const text = String(value || '');
  const match = /\b(?:scene|part)\s*#?\s*(\d{1,3})\b/i.exec(text) || /#\s*(\d{1,3})\b/.exec(text);
  if (!match) return null;
  const kind = /part/i.test(match[0]) ? 'part' : 'scene';
  return { kind, number: Number(match[1]), token: String(match[1]).padStart(2, '0') };
}

const GENERIC_PERFORMERS = new Set([
  'mike adriano', 'mick blue', 'manuel ferrara', 'james deen', 'johnny sins',
  'mark wood', 'toni ribas', 'ramon nomar', 'steve holmes', 'alex legend',
  'chris strokes', 'eric everhard', 'kieran lee', 'logan long', 'danny mountain',
]);

export function buildPerformerIndex(rows, { totalScenes = 0, genericRatio = 0.03 } = {}) {
  const byPhrase = new Map();
  const byCompact = new Map();
  for (const row of rows || []) {
    const name = String(row.name || '').trim();
    const phrase = normalizeText(name);
    if (!phrase) continue;
    const entry = {
      id: String(row.id || name),
      name,
      phrase,
      compact: compactText(name),
      sceneCount: Number(row.scene_count || row.sceneCount || 0),
      generic: Boolean(row.generic) || GENERIC_PERFORMERS.has(phrase)
        || (totalScenes > 0 && Number(row.scene_count || 0) / totalScenes > genericRatio),
    };
    if (!byPhrase.has(phrase)) byPhrase.set(phrase, entry);
    if (entry.compact.length >= 5) {
      if (!byCompact.has(entry.compact)) byCompact.set(entry.compact, []);
      byCompact.get(entry.compact).push(entry);
    }
  }
  return { byPhrase, byCompact, entries: [...byPhrase.values()] };
}

function prunePerformers(entries) {
  const unique = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    unique.push(entry);
  }
  return unique.filter(entry => !unique.some(other => other.id !== entry.id
    && other.phrase !== entry.phrase
    && other.phrase.split(' ').length > entry.phrase.split(' ').length
    && other.phrase.includes(entry.phrase)));
}

export function extractPerformers(value, index, url = '') {
  const normalized = normalizeText(value);
  const tokens = normalized ? normalized.split(' ') : [];
  const found = [];
  const add = (entry, via) => {
    if (!entry) return;
    const existing = found.find(item => item.id === entry.id);
    if (existing) {
      if (existing.via === 'compact' && via === 'phrase') existing.via = 'phrase';
      return;
    }
    found.push({ ...entry, via });
  };
  for (let start = 0; start < tokens.length; start++) {
    for (let size = 1; size <= 4 && start + size <= tokens.length; size++) {
      const phrase = tokens.slice(start, start + size).join(' ');
      add(index.byPhrase.get(phrase), 'phrase');
    }
  }
  const compactTokens = String(value || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  try {
    compactTokens.push(...new URL(String(url)).pathname.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  } catch { /* URL is optional. */ }
  for (const token of compactTokens) {
    if (token.length < 5) continue;
    for (const entry of index.byCompact.get(token) || []) add(entry, 'compact');
  }
  return prunePerformers(found).sort((left, right) => Number(left.generic) - Number(right.generic)
    || right.phrase.length - left.phrase.length);
}

export function extractHandlePerformers(value, index) {
  const handles = [...String(value || '').matchAll(/@([A-Za-z0-9_]{3,40})/g)].map(match => match[1]);
  const found = [];
  for (const handle of handles) {
    const compact = compactText(handle);
    if (!compact) continue;
    let entries = index.byCompact.get(compact) || [];
    if (!entries.length) {
      entries = index.entries.filter(entry => entry.compact.length >= 6
        && (compact.endsWith(entry.compact) || compact.startsWith(entry.compact))
        && Math.abs(compact.length - entry.compact.length) <= 3);
    }
    for (const entry of entries) found.push({ ...entry, via: 'handle' });
  }
  return prunePerformers(found);
}

export function extractContextPerformers(task, index) {
  const text = `${task?.metadata?.name || ''} ${task?.members?.[0]?.path || ''}`;
  return prunePerformers([...extractPerformers(text, index), ...extractHandlePerformers(text, index)]);
}

export function taskTokens(task) {
  const text = String(task?.metadata?.name || task?.members?.[0]?.path || '')
    .replace(/https?[_:/-].*$/i, ' ')
    .replace(/\.(?:mp4|mov|mkv|webm|avi)\b/gi, ' ');
  return titleTokens(text).filter(token => !/^(?:https?|www|com|co|mp4|mov|mkv|webm|avi)$/i.test(token)
    && !/\d/.test(token));
}

export function studioHints(value, url = '') {
  const text = normalizeText(`${value || ''} ${url || ''}`);
  const hits = [];
  for (const [studio, aliases] of STUDIO_ALIASES) {
    if (aliases.some(alias => text.includes(alias))) hits.push(studio);
  }
  return hits;
}

export function titleTokens(value, performers = []) {
  const performerTokens = new Set();
  for (const performer of performers) {
    for (const token of normalizeText(performer.name || performer.phrase || '').split(' ')) performerTokens.add(token);
  }
  return [...new Set(normalizeText(value).split(' ').filter(token =>
    (token.length >= 3 && !/^\d{4,}$/.test(token)) || /^\d{2,3}$/.test(token))
    .filter(token => !STOP.has(token) && !performerTokens.has(token)))];
}

export function parseResultMatch(match, performerIndex) {
  const raw = String(match?.result_text || match?.title || '');
  const title = String(match?.title || raw || '');
  const url = String(match?.url || '');
  const performers = extractPerformers(`${title} ${url}`, performerIndex, url);
  const cleanTitle = cleanResultTitle(title || raw, url);
  return {
    engine: match?.engine || null,
    url,
    raw_title: title,
    clean_title: cleanTitle,
    source_site: hostBrand(url) || null,
    date: parseResultDate(raw),
    resolution: parseResolution(raw),
    scene_number: parseSceneNumber(title || raw),
    performers,
    studio_hints: studioHints(`${title} ${raw}`, url),
    tokens: titleTokens(cleanTitle, performers),
    result_rank: Number.isFinite(Number(match?.result_rank)) ? Number(match.result_rank) : null,
    frame_sha256: match?.frame_sha256 || null,
    frame_path: match?.frame_path || null,
    thumbnail_path: match?.thumbnail?.path || null,
    thumbnail_sha256: match?.thumbnail?.sha256 || null,
    query_ready: match?.query_ready !== false,
    full_frame_verified: match?.full_frame_verified === true,
  };
}

function jaccard(left, right) {
  const a = new Set(left || []), b = new Set(right || []);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / (a.size + b.size - common);
}

function dateDeltaDays(left, right) {
  if (!left || !right) return null;
  const a = Date.parse(left), b = Date.parse(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round(Math.abs(a - b) / 86400000);
}

export function buildSceneIndex(sceneRows, { performerNameById = new Map() } = {}) {
  const byId = new Map();
  const idsByPerformer = new Map();
  const idsByToken = new Map();
  for (const row of sceneRows || []) {
    const models = Array.isArray(row.models) ? row.models : [];
    const allActors = Array.isArray(row.all_actors) ? row.all_actors : [];
    const performerIds = [...new Set([...(row.performer_ids || []), ...(row.performerIds || [])])].map(String);
    const scene = {
      id: String(row.id),
      studio_id: row.studio_id || row.studioId || null,
      url: row.url || null,
      title: row.title || null,
      date: row.date || null,
      runtime: row.runtime || null,
      runtime_seconds: Number.isFinite(Number(row.runtime_seconds)) ? Number(row.runtime_seconds) : null,
      models,
      all_actors: allActors,
      performer_ids: performerIds,
      performer_names: [...new Set([...models, ...allActors])],
      preview_images: Array.isArray(row.preview_images) ? row.preview_images : [],
      movie_title: row.movie_title || null,
      series: row.series || null,
      tokens: titleTokens(row.title || ''),
    };
    byId.set(scene.id, scene);
    for (const performerId of performerIds) {
      if (!idsByPerformer.has(performerId)) idsByPerformer.set(performerId, new Set());
      idsByPerformer.get(performerId).add(scene.id);
    }
    for (const token of scene.tokens) {
      if (token.length < 4) continue;
      if (!idsByToken.has(token)) idsByToken.set(token, new Set());
      idsByToken.get(token).add(scene.id);
    }
  }
  return { byId, idsByPerformer, idsByToken, performerNameById };
}

function candidateSceneIds(parsed, sceneIndex, performerIndex, limit = 800, taskWatermarks = []) {
  const ids = new Set();
  const prioritized = new Set();
  const watermarks = new Set((taskWatermarks || []).map(w => String(w).toLowerCase().replace(/[^a-z0-9]/g, '')));
  for (const performer of parsed.performers) {
    const entry = performerIndex.byPhrase.get(performer.phrase) || performerIndex.entries.find(item => item.id === performer.id);
    if (!entry) continue;
    for (const id of sceneIndex.idsByPerformer.get(entry.id) || []) {
      const scene = sceneIndex.byId.get(id);
      if (scene && watermarks.size && watermarks.has(String(scene.studio_id || '').toLowerCase())) {
        prioritized.add(id);
      } else {
        ids.add(id);
      }
      if (prioritized.size + ids.size >= limit * 2) break;
    }
  }
  const result = new Set([...prioritized, ...ids]);
  if (!result.size) {
    const counts = new Map();
    for (const token of parsed.tokens) {
      for (const id of sceneIndex.idsByToken.get(token) || []) counts.set(id, (counts.get(id) || 0) + 1);
    }
    for (const [id, count] of [...counts].sort((left, right) => right[1] - left[1])) {
      if (count < 2) break;
      result.add(id);
      if (result.size >= limit) break;
    }
  }
  return result;
}

export function scoreScene(parsed, scene, { contextPerformers = [], taskWatermarks = [] } = {}) {
  const scenePerformerIds = new Set(scene.performer_ids);
  const contextIds = new Set(contextPerformers.map(item => String(item.id)));
  const contextHits = contextPerformers.filter(item => scenePerformerIds.has(String(item.id)));
  if (contextIds.size && !contextHits.length) return null;
  const hits = parsed.performers.filter(performer => scenePerformerIds.has(String(performer.id)));
  const specific = hits.filter(performer => !performer.generic);
  const generic = hits.filter(performer => performer.generic);
  const titleSim = jaccard(parsed.tokens, scene.tokens);

  const watermarkMatch = (taskWatermarks || []).some(w => {
    const norm = String(w).toLowerCase().replace(/[^a-z0-9]/g, '');
    return norm === String(scene.studio_id || '').toLowerCase() || (scene.studio_id && norm.includes(scene.studio_id));
  });

  if (!specific.length && !generic.length && titleSim < 0.34 && !watermarkMatch) return null;
  if (generic.length && !specific.length && titleSim < 0.34 && !watermarkMatch) return null;

  let score = 0;
  const reasons = [];
  if (specific.length) {
    score += 30 + Math.min(3, specific.length - 1) * 12;
    reasons.push(`performer_specific:${specific.map(item => item.name).join('|')}`);
    if (specific.length >= 2) score += 10;
  } else if (generic.length) {
    score += 8;
    reasons.push(`performer_generic:${generic.map(item => item.name).join('|')}`);
  }
  if (contextHits.length) {
    score += 20;
    reasons.push(`context_performer:${contextHits.map(item => item.name).join('|')}`);
  }
  if (titleSim > 0) {
    score += Math.round(titleSim * 35);
    reasons.push(`title_jaccard:${titleSim.toFixed(2)}`);
  }
  const sceneNumbers = new Set(scene.tokens.filter(token => /^\d{2,3}$/.test(token)));
  const sceneNumberMatch = Boolean(parsed.scene_number
    && (sceneNumbers.has(parsed.scene_number.token) || sceneNumbers.has(String(parsed.scene_number.number))));
  if (sceneNumberMatch) { score += 12; reasons.push(`scene_number:${parsed.scene_number.token}`); }
  const siteMatch = parsed.studio_hints.includes(scene.studio_id) || watermarkMatch;
  if (parsed.studio_hints.includes(scene.studio_id)) { score += 8; reasons.push(`studio_hint:${scene.studio_id}`); }
  if (watermarkMatch) { score += 20; reasons.push(`studio_watermark:${scene.studio_id}`); }
  const delta = dateDeltaDays(parsed.date, scene.date);
  if (delta !== null && delta <= 60) { score += 6; reasons.push(`date_delta:${delta}d`); }
  const castSize = scene.models.length;
  if (castSize > 8) { score -= 20; reasons.push(`large_cast:${castSize}`); }
  else if (castSize > 4) { score -= 8; reasons.push(`cast_size:${castSize}`); }

  const strong = (specific.length >= 2 && score >= 60)
    || (specific.length >= 1 && (titleSim >= 0.34 || watermarkMatch) && score >= 50);
  const grounded = titleSim >= 0.34 || sceneNumberMatch || siteMatch || contextHits.length > 0;
  const tier = strong ? 'A' : (specific.length || contextHits.length) && grounded ? 'B' : 'C';
  return {
    scene,
    score,
    tier,
    reasons,
    context_hits: contextHits.map(item => item.name),
    metrics: {
      title_jaccard: Number(titleSim.toFixed(4)),
      performer_hits: hits.map(item => item.name),
      specific_performer_hits: specific.map(item => item.name),
      generic_performer_hits: generic.map(item => item.name),
      context_performer_hits: contextHits.map(item => item.name),
      scene_number_match: sceneNumberMatch,
      studio_match: siteMatch,
      watermark_match: watermarkMatch,
      date_delta_days: delta,
      cast_size: castSize,
    },
  };
}

export function matchScenes(parsedMatches, sceneIndex, performerIndex, { limit = 5, minScore = 30,
  contextPerformers = [], taskWatermarks = [] } = {}) {
  const best = new Map();
  for (const parsed of parsedMatches) {
    const ids = candidateSceneIds(parsed, sceneIndex, performerIndex, 800, taskWatermarks);
    for (const id of ids) {
      const scene = sceneIndex.byId.get(id);
      if (!scene) continue;
      const scored = scoreScene(parsed, scene, { contextPerformers, taskWatermarks });
      if (!scored || scored.score < minScore) continue;
      const previous = best.get(id);
      if (!previous || scored.score > previous.score) best.set(id, { ...scored, evidence: [parsed] });
      else if (scored.score === previous.score) previous.evidence.push(parsed);
    }
  }
  return [...best.values()].sort((left, right) => right.score - left.score
    || String(left.scene.url).localeCompare(String(right.scene.url))).slice(0, limit);
}

export function rankConsensusPerformers(parsedMatches, { minMatches = 1 } = {}) {
  const counts = new Map();
  const engines = new Map();
  const rawNames = new Map();
  for (const match of parsedMatches || []) {
    for (const performer of match.performers || []) {
      const name = performer.name;
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
      rawNames.set(name, performer);
      if (!engines.has(name)) engines.set(name, new Set());
      if (match.engine) engines.get(name).add(match.engine);
    }
  }
  const rows = [];
  for (const [name, count] of counts.entries()) {
    if (count >= minMatches) {
      rows.push({
        name,
        count,
        engines: [...(engines.get(name) || [])],
        score: count * 10 + (engines.get(name)?.size || 1) * 5,
        performer: rawNames.get(name),
      });
    }
  }
  return rows.sort((a, b) => b.score - a.score || b.count - a.count);
}



export function imageTextCandidateId(url) {
  return `image-text-${crypto.createHash('sha256').update(String(url || '')).digest('hex').slice(0, 16)}`;
}

export function toResearchCandidate(candidate, limit = 10) {
  const scene = candidate.scene;
  if (!scene?.url || !/^https?:\/\//i.test(scene.url)) return null;
  return {
    candidate_id: imageTextCandidateId(scene.url),
    tier: candidate.tier,
    official_url: scene.url,
    source_site: scene.studio_id,
    title: scene.title,
    movie_title: scene.movie_title || scene.title,
    series: scene.series || null,
    performers: Array.isArray(scene.models) ? scene.models : [],
    runtime: scene.runtime || null,
    runtime_seconds: scene.runtime_seconds,
    release_date: scene.date || null,
    preview_url: scene.preview_images[0] || null,
    preview_images: scene.preview_images.slice(0, limit),
    score: candidate.score,
    reasons: candidate.reasons,
    tier_reasons: candidate.reasons,
    metrics: candidate.metrics,
    conflicts: [],
    evidence: candidate.evidence.slice(0, 5).map(item => ({
      engine: item.engine,
      source_url: item.url,
      source_title: item.raw_title,
      clean_title: item.clean_title,
      source_site: item.source_site,
      date: item.date,
      resolution: item.resolution,
      performers: item.performers.map(performer => performer.name),
      frame_sha256: item.frame_sha256,
      frame_path: item.frame_path,
      thumbnail_path: item.thumbnail_path,
      thumbnail_sha256: item.thumbnail_sha256,
      full_frame_verified: item.full_frame_verified,
    })),
  };
}

export function buildExternalLeads(parsedMatches, { limit = 24, contextPerformers = [], taskTokens = [] } = {}) {
  const contextNames = new Set(contextPerformers.map(item => item.name));
  const support = new Map();
  const titlesByPerformer = new Map();
  for (const parsed of parsedMatches) {
    const key = normalizeText(parsed.clean_title);
    if (!key) continue;
    for (const performer of parsed.performers) {
      if (!titlesByPerformer.has(performer.name)) titlesByPerformer.set(performer.name, new Set());
      titlesByPerformer.get(performer.name).add(key);
    }
  }
  for (const [name, titles] of titlesByPerformer) support.set(name, titles.size);
  const taskTokenSet = new Set(taskTokens);
  const seen = new Map();
  for (const parsed of parsedMatches) {
    if (!parsed.clean_title || parsed.clean_title.length < 8) continue;
    const key = normalizeText(parsed.clean_title);
    if (seen.has(key)) {
      seen.get(key).sources.push({ engine: parsed.engine, url: parsed.url, frame_sha256: parsed.frame_sha256,
        thumbnail_path: parsed.thumbnail_path });
      continue;
    }
    if (!key) continue;
    const lead = {
      title: parsed.clean_title,
      source_site: parsed.source_site,
      date: parsed.date,
      resolution: parsed.resolution,
      scene_number: parsed.scene_number,
      performers: parsed.performers.map(performer => performer.name),
      performer_ids: parsed.performers.map(performer => performer.id),
      studio_hints: parsed.studio_hints,
      context_hits: parsed.performers.filter(performer => contextNames.has(performer.name)).map(performer => performer.name),
      task_token_hits: [...new Set(parsed.tokens.filter(token => taskTokenSet.has(token)))],
      sources: [{ engine: parsed.engine, url: parsed.url, frame_sha256: parsed.frame_sha256,
        thumbnail_path: parsed.thumbnail_path }],
    };
    const supportScore = Math.min(45, lead.performers.reduce((sum, name) => sum + Math.min(3, support.get(name) || 0) * 5, 0));
    lead.score = (lead.context_hits.length ? 100 : 0)
      + Math.min(50, lead.task_token_hits.length * 25)
      + Math.min(3, lead.performers.length) * 12
      + supportScore
      + (lead.studio_hints.length ? 8 : 0)
      + (lead.date ? 3 : 0);
    seen.set(key, lead);
  }
  return [...seen.values()].sort((left, right) => right.score - left.score
    || left.title.localeCompare(right.title)).slice(0, limit);
}
