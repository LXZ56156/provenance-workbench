/**
 * Deterministic drive-file name parsing for cloud matching and archive naming.
 *
 * Pure functions with no I/O. Callers may pass catalog-derived dictionaries so
 * performer/studio names match the same aliases the rest of the pipeline uses.
 * Unknown fields stay null; nothing is guessed from weak evidence.
 */
import { buildArchiveName as composeArchiveName } from './auto-naming.mjs';

const MEDIA_EXT = /\.(?:mp4|m4v|mkv|avi|mov|wmv|mpg|mpeg|ts|webm|flv|wav|mp3|jpg|jpeg|png|webp|gif|txt|nfo|torrent|zip|iso|scr|srt|ass|sfx|xml)$/i;
const FIELD_SPLIT = /[^\-._|/\\–—]+/g;
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}'’]*/gu;

const NOISE_WORDS = new Set([
  'twitterclip', 'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'aac', 'ac3', 'dts',
  'webdl', 'web', 'dl', 'bluray', 'brrip', 'hdtv', 'remux', 'xxx', 'rarbg', 'ktr',
  'xc', 'nf', 'uhd', 'fhd', 'com', 'www', 'http', 'https', 'video', 'videos',
]);

const GENERIC_TITLE_WORDS = new Set([
  'scene', 'scenes', 'part', 'parts', 'episode', 'episodes', 'ep', 'vol', 'volume',
  'movie', 'clip', 'full', 'uncut', 'remastered', 'hd',
]);

/** Words that carry no matching signal in titles or file names. */
export const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'with', 'for', 'of', 'in', 'on', 'at', 'to', 'by',
  'from', 'that', 'this', 'she', 'he', 'it', 'her', 'his', 'my', 'me', 'is',
  'are', 'was', 'were', 'be', 'been', 'as', 'or', 'but', 'not', 'no', 'new',
  'hot', 'sexy', 'free', 'full', 'watch', 'video', 'videos', 'porn', 'porno',
  'xxx', 'hd', 'tube', 'site', 'page', 'scene', 'clip', 'movie', 'part',
  'foto', 'photo', 'photos', 'pic', 'pics', 'forum', 'database', 'complete',
  'latest', 'best', 'top', 'more', 'get', 'gets', 'got', 'episode', 'episodes',
  'vol', 'volume', 'uncut', 'remastered',
]);

function stripExtension(value) {
  return String(value || '').replace(MEDIA_EXT, '');
}

function fold(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
}

/** Normalize a name for phrase comparison: accents, case, separators, extension. */
export function normalizeName(value) {
  return fold(stripExtension(value))
    .replace(/['’]/g, '')
    .replace(/[._&/\-\\|]+/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Remove handles, platform markers, codecs, resolutions and site noise while
 * preserving the remaining words and their order.
 */
export function stripNoise(value) {
  return String(value || '')
    .replace(/https?[:_/]+\S+/gi, ' ')
    .replace(/\bt\.co[_:/-]\S+/gi, ' ')
    .replace(/@[A-Za-z0-9_]+/g, ' ')
    .replace(/\bTwitterClip\b/gi, ' ')
    .replace(/(?<![A-Za-z0-9])(?:2160|1080|720|544|480|360|240)\s*[pр](?![A-Za-z0-9])/gi, ' ')
    .replace(/(?<![A-Za-z0-9])[48]\s*k\b/gi, ' ')
    .replace(/(?<![A-Za-z0-9])\d{3,4}\s*[x×]\s*\d{3,4}\b/gi, ' ')
    .replace(/\b(?:x264|x265|h264|h265|hevc|avc|aac|ac3|dts|web[- ]?dl|bluray|brrip|hdtv|remux)\b/gi, ' ')
    .replace(/\b(?:rarbg|ktr|xc|uhd|fhd)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isoDate(year, month, day) {
  let y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (y < 100) y += y >= 70 ? 1900 : 2000;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

function dateKind(label) {
  if (!label) return 2;
  return /release/i.test(label) ? 3 : 1;
}

/** Find every date occurrence, with its evidence kind and character span. */
export function findDates(value) {
  const text = String(value || '');
  const found = [];
  const labeled = /\b(release[sd]?|post(?:ed)?|upload(?:ed)?|added|published)[\s._-]*(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})\b/gi;
  const yearFirst = /(?<![A-Za-z0-9])(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})\b/g;
  const shortYear = /(?<![A-Za-z0-9])(\d{2})[.\-/](\d{1,2})[.\-/](\d{1,2})\b/g;
  const dayFirst = /(?<![A-Za-z0-9])(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{4})\b/g;
  const add = (match, year, month, day, label = '') => {
    const iso = isoDate(year, month, day);
    if (!iso) return;
    found.push({ iso, kind: dateKind(label), label: label.toLowerCase(), start: match.index, end: match.index + match[0].length });
  };
  for (const match of text.matchAll(labeled)) add(match, match[2], match[3], match[4], match[1]);
  for (const match of text.matchAll(yearFirst)) add(match, match[1], match[2], match[3]);
  for (const match of text.matchAll(shortYear)) add(match, match[1], match[2], match[3]);
  for (const match of text.matchAll(dayFirst)) add(match, match[3], match[2], match[1]);
  found.sort((left, right) => right.kind - left.kind || left.start - right.start);
  return found;
}

/** Parse the strongest date in a string (release > unlabeled > post/upload). */
export function parseDate(value) {
  const dates = findDates(value);
  return dates.length ? dates[0].iso : null;
}

/** Find resolution tokens; returns spans and numeric heights. */
export function findResolutions(value) {
  const text = String(value || '');
  const found = [];
  const add = (match, height) => found.push({ height, start: match.index, end: match.index + match[0].length });
  for (const match of text.matchAll(/(?<![A-Za-z0-9])8\s*k\b/gi)) add(match, 4320);
  for (const match of text.matchAll(/(?<![A-Za-z0-9])4\s*k\b/gi)) add(match, 2160);
  for (const match of text.matchAll(/(?<![A-Za-z0-9])(\d{3,4})\s*[pр](?![A-Za-z0-9])/gi)) add(match, Number(match[1]));
  for (const match of text.matchAll(/(?<![A-Za-z0-9])(\d{3,4})\s*[x×]\s*(\d{3,4})\b/gi)) add(match, Number(match[2]));
  return found;
}

/** Numeric video height from common resolution tokens (2160p / 4K / WxH). */
export function parseResolution(value) {
  const found = findResolutions(value);
  return found.length ? Math.max(...found.map(item => item.height)) : null;
}

/** Tokenize text, keeping original spans and raw case for title reconstruction. */
export function tokenize(value) {
  const text = String(value || '');
  const tokens = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const raw = match[0];
    const norm = fold(raw).replace(/[^a-z0-9]+/g, '');
    if (norm) tokens.push({ raw, norm, start: match.index, end: match.index + raw.length });
  }
  return tokens;
}

/** Lowercased, noise-free, non-stopword tokens used for matching. */
export function stopTokens(value) {
  const text = stripNoise(value).replace(/\s+['’]s(?![A-Za-z0-9])/gi, 's');
  const tokens = [];
  const seen = new Set();
  for (const token of tokenize(text)) {
    const norm = /^\d+$/.test(token.norm) ? String(Number(token.norm)) : token.norm;
    if (!norm || STOP_WORDS.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    tokens.push(norm);
  }
  return tokens;
}

function normalizePhrase(value) {
  return fold(value)
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compact(value) {
  return normalizePhrase(value).replace(/ /g, '');
}

function buildMatcher(entries) {
  const phraseMap = new Map();
  const compactMap = new Map();
  let maxTokens = 1;
  let maxCompact = 3;
  const add = (raw, canonical, { allowCompact = true } = {}) => {
    const phrase = normalizePhrase(raw);
    if (!phrase) return;
    const words = phrase.split(' ');
    const joined = words.join('');
    // Single short words (Mia, Lena, Mary) are too ambiguous for name matching.
    if (joined.length < 5) return;
    maxTokens = Math.max(maxTokens, words.length);
    if (!phraseMap.has(phrase)) phraseMap.set(phrase, canonical);
    if (allowCompact) {
      maxCompact = Math.max(maxCompact, words.length);
      if (!compactMap.has(joined)) compactMap.set(joined, canonical);
    }
  };
  for (const entry of entries || []) {
    if (!entry?.name) continue;
    add(entry.name, entry.name);
    for (const alias of entry.aliases || []) add(alias, entry.name);
  }
  return {
    entries: [...phraseMap.entries()],
    find(tokens, removed = null) {
      const matches = [];
      let i = 0;
      while (i < tokens.length) {
        if (removed?.has(i) || !tokens[i].norm) { i += 1; continue; }
        let best = null;
        const limit = Math.min(Math.max(maxTokens, maxCompact), tokens.length - i);
        for (let length = limit; length >= 1; length -= 1) {
          let blocked = false;
          for (let offset = 0; offset < length; offset += 1) {
            if (removed?.has(i + offset) || !tokens[i + offset].norm) { blocked = true; break; }
          }
          if (blocked) continue;
          const slice = tokens.slice(i, i + length);
          const phrase = slice.map(token => token.norm).join(' ');
          const joined = slice.map(token => token.norm).join('');
          const canonical = phraseMap.get(phrase)
            || (joined.length >= 5 ? compactMap.get(joined) : undefined);
          if (canonical) {
            best = { name: canonical, start: i, end: i + length - 1, length };
            break;
          }
        }
        if (best) {
          matches.push(best);
          i = best.end + 1;
        } else {
          i += 1;
        }
      }
      return matches;
    },
  };
}

const emptyMatcher = buildMatcher([]);

/**
 * Build a parser bound to catalog dictionaries.
 * performers: [{ name, aliases?: string[] }]
 * studios: [{ name, aliases?: string[] }]
 */
export function createNameParser({ performers = [], studios = [] } = {}) {
  const performerMatcher = buildMatcher(performers);
  const studioMatcher = buildMatcher(studios);
  return {
    performerMatcher,
    studioMatcher,
    parseName: (name, options = {}) => parseCore(name, { ...options, performerMatcher, studioMatcher }),
  };
}

function overlaps(token, span) {
  return token.start < span.end && token.end > span.start;
}

function markSpan(removed, tokens, span) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (overlaps(tokens[i], span)) removed.add(i);
  }
}

function splitFields(text) {
  const fields = [];
  for (const match of text.matchAll(FIELD_SPLIT)) {
    fields.push({ start: match.index, end: match.index + match[0].length });
  }
  return fields;
}

function fieldOfToken(token, fields) {
  return fields.find(field => token.start >= field.start && token.end <= field.end) || null;
}

function parseOne(text, { performerMatcher, studioMatcher }) {
  const original = stripExtension(text);
  const extension = (MEDIA_EXT.exec(String(text || '')) || [''])[0].toLowerCase() || null;
  const tokens = tokenize(original);
  const removed = new Set();
  const fields = splitFields(original);
  const result = {
    studio: null, title: null, actors: [], date: null, resolution: null,
    isClip: false, extension, date_kind: null,
  };

  const dates = findDates(original);
  for (const date of dates) markSpan(removed, tokens, date);
  const bestDate = dates[0] || null;
  result.date = bestDate?.iso ?? null;
  result.date_kind = bestDate?.kind ?? null;

  const resolutions = findResolutions(original);
  for (const resolution of resolutions) markSpan(removed, tokens, resolution);
  if (resolutions.length) result.resolution = Math.max(...resolutions.map(item => item.height));

  if (/twitterclip/i.test(original)) result.isClip = true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (NOISE_WORDS.has(tokens[i].norm)) removed.add(i);
  }
  for (const match of original.matchAll(/@[A-Za-z0-9_]+/g)) {
    markSpan(removed, tokens, { start: match.index, end: match.index + match[0].length });
  }

  // Studio: only at the start, so a studio word inside a title is not stripped.
  const live = tokens.map((token, index) => (removed.has(index) ? null : index)).filter(index => index !== null);
  if (live.length) {
    for (const match of studioMatcher.find(tokens, removed)) {
      if (match.start !== live[0] && match.start !== live[1]) continue;
      result.studio = match.name;
      for (let i = match.start; i <= match.end; i += 1) removed.add(i);
      break;
    }
  }

  // Actors: fields made only of performer names, then adjacent performer runs.
  const matches = performerMatcher.find(tokens, removed);
  const matchedTokens = new Set();
  for (const match of matches) for (let i = match.start; i <= match.end; i += 1) matchedTokens.add(i);

  const fieldMatches = new Map();
  for (const match of matches) {
    const field = fieldOfToken(tokens[match.start], fields);
    if (!field) continue;
    // Only whole matches inside one field can make that field an actor field.
    if (tokens[match.end].end > field.end) continue;
    const key = `${field.start}:${field.end}`;
    if (!fieldMatches.has(key)) fieldMatches.set(key, []);
    fieldMatches.get(key).push(match);
  }
  const absorbed = new Set();
  for (const group of fieldMatches.values()) {
    const field = fieldOfToken(tokens[group[0].start], fields);
    if (!field) continue;
    const inside = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].start >= field.start && tokens[i].end <= field.end && !removed.has(i)) inside.push(i);
    }
    if (!inside.length) continue;
    const covered = inside.every(index => matchedTokens.has(index) || tokens[index].norm === 'and');
    if (!covered) continue;
    for (const index of inside) absorbed.add(index);
    for (const match of group) result.actors.push(match.name);
  }

  const unabsorbed = matches.filter(match => !absorbed.has(match.start) && !removed.has(match.start));
  let cursor = 0;
  while (cursor < unabsorbed.length) {
    const run = [unabsorbed[cursor]];
    let next = cursor + 1;
    while (next < unabsorbed.length) {
      const previous = run[run.length - 1];
      let onlyGlue = true;
      for (let i = previous.end + 1; i < unabsorbed[next].start; i += 1) {
        if (tokens[i].norm !== 'and') { onlyGlue = false; break; }
      }
      if (!onlyGlue) break;
      run.push(unabsorbed[next]);
      next += 1;
    }
    if (run.length >= 2) {
      for (const match of run) {
        for (let i = match.start; i <= match.end; i += 1) absorbed.add(i);
      }
      for (let i = run[0].end + 1; i < run[run.length - 1].start; i += 1) {
        if (tokens[i].norm === 'and') absorbed.add(i);
      }
    }
    for (const match of run) result.actors.push(match.name);
    cursor = next;
  }
  for (const index of absorbed) removed.add(index);

  result.actors = [...new Set(result.actors)];

  // Title: blank out every removed span, then normalize separators.
  const cut = [];
  for (const index of removed) cut.push([tokens[index].start, tokens[index].end]);
  cut.sort((left, right) => left[0] - right[0]);
  let title = '';
  let position = 0;
  for (const [start, end] of cut) {
    if (start > position) title += original.slice(position, start);
    position = Math.max(position, end);
  }
  title += original.slice(position);
  title = title
    .replace(/@/g, ' ')
    .replace(/[._|/\\–—]+/g, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/-{2,}/g, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s&,;:.\-]+|[\s&,;:.\-]+$/g, '')
    .trim();
  result.title = title || null;
  return result;
}

function meaningfulTitle(title) {
  if (!title) return false;
  const words = normalizePhrase(title).split(' ').filter(Boolean);
  return words.some(word => !GENERIC_TITLE_WORDS.has(word) && !/^\d+$/.test(word));
}

function confidenceOf(parsed) {
  if (!parsed.title) return 'none';
  const evidence = [Boolean(parsed.studio), parsed.actors.length > 0, Boolean(parsed.date), Boolean(parsed.resolution)];
  const count = evidence.filter(Boolean).length;
  if (parsed.studio && count >= 3) return 'high';
  if ((parsed.studio && count >= 2) || count >= 3) return 'medium';
  return 'low';
}

function parseCore(name, { parentName = '', performerMatcher = emptyMatcher, studioMatcher = emptyMatcher } = {}) {
  const own = parseOne(name, { performerMatcher, studioMatcher });
  const parent = parentName ? parseOne(parentName, { performerMatcher, studioMatcher }) : null;
  const merged = {
    studio: own.studio || parent?.studio || null,
    title: meaningfulTitle(own.title) ? own.title : (parent?.title || own.title),
    actors: [...new Set([...(own.actors || []), ...(parent?.actors || [])])],
    date: own.date || parent?.date || null,
    date_kind: own.date_kind ?? parent?.date_kind ?? null,
    resolution: own.resolution || parent?.resolution || null,
    isClip: own.isClip || Boolean(parent?.isClip),
    extension: own.extension || parent?.extension || null,
  };
  if (parent?.date && (merged.date_kind == null || (merged.date_kind === 1 && parent.date_kind === 3))) {
    merged.date = parent.date;
    merged.date_kind = parent.date_kind;
  }
  // A post date is not a release date; Twitter clips without a release date stay dateless.
  if (merged.date_kind === 1 && merged.isClip) merged.date = null;
  merged.confidence = confidenceOf(merged);
  return merged;
}

/** Parse a drive file name with optional parent-directory context. */
export function parseName(name, { parentName = '' } = {}) {
  return parseCore(name, { parentName });
}

/**
 * Compose the archive name from parsed fields:
 * Studio-Title-Actors[-TwitterClip]-Date-Resolution.ext
 */
export function buildArchiveName(parsed = {}) {
  return composeArchiveName({
    studio: parsed.studio,
    title: parsed.title,
    performers: parsed.actors || [],
    date: parsed.date || null,
    resolution: parsed.resolution ? `${parsed.resolution}p` : null,
    extension: parsed.extension || '.mp4',
    twitterClip: Boolean(parsed.isClip),
  });
}

/** Convenience for callers comparing names: letters+digits only. */
export function compactName(value) {
  return compact(value);
}
