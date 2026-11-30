/**
 * Pure helpers for the My Twitter image-search last mile.
 *
 * Selection is deliberately conservative: no file-level policy/captcha/scope
 * blocker, no complete media, no cloud writes. Only official studio hosts can
 * become scene candidates; third-party matches are recorded but never mapped.
 */
import crypto from 'node:crypto';
import { imageFileInfo } from './image-file-meta.mjs';

export const STUDIO_HOSTS = new Set([
  'evilangel.com', 'www.evilangel.com',
  'allanal.com', 'www.allanal.com', 'tour.allanal.com',
  'trueanal.com', 'www.trueanal.com', 'tour.trueanal.com',
  'analonly.com', 'www.analonly.com', 'tour.analonly.com',
  'nympho.com', 'www.nympho.com', 'tour.nympho.com',
  'pervcity.com', 'www.pervcity.com', 'tour.pervcity.com',
  'swallowed.com', 'www.swallowed.com', 'tour.swallowed.com',
]);

const BLOCKED_ACTION = /^blocked_(policy|captcha|google_lens|image_search_policy|image_scope|query_expired|browser_tab)/i;
const BLOCKED_TEXT = /google lens|captcha|content policy|query_expired|image search policy|scope verification|policy refusal/i;

export function normalizeUrl(value) {
  const text = String(value || '').trim().toLowerCase();
  try {
    const url = new URL(text);
    return `${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return text.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  }
}

export function studioHostsFromConfig(studios, base = STUDIO_HOSTS) {
  const hosts = new Set(base);
  for (const studio of studios || []) {
    if (!studio?.source_url) continue;
    try {
      const host = new URL(studio.source_url).hostname.toLowerCase();
      hosts.add(host);
      const bare = host.replace(/^(?:www|tour|members)\./, '');
      hosts.add(bare);
      hosts.add(`www.${bare}`);
      hosts.add(`tour.${bare}`);
    } catch { /* ignore malformed config entries */ }
  }
  return hosts;
}

export function isStudioUrl(value, studioHosts = STUDIO_HOSTS) {
  try {
    return studioHosts.has(new URL(String(value)).hostname.toLowerCase());
  } catch {
    return false;
  }
}

const ROUTE_SEGMENTS = new Set([
  'en', 'scenes', 'scene', 'tube', 'tubes', 'video', 'videos', 'movie', 'movies',
  'watch', 'view', 'track', 'access', 'porn', 'porno', 'clips', 'clip',
  // Studio ids appear in some official URLs as a path segment.
  'analonly', 'allanal', 'trueanal', 'nympho', 'swallowed', 'pervcity', 'evilangel',
]);

function decodedSegment(value) {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

/**
 * Return the scene slug from an official URL. Catalog URLs use
 * `/scenes/<slug>` while image-search matches often use `/tube/<slug>` or a
 * numeric video id followed by the slug. The longest hyphenated segment wins,
 * so tracking ids and studio path segments never become the key.
 */
export function sceneSlugFromUrl(value) {
  let url;
  try { url = new URL(String(value)); }
  catch { return null; }
  const segments = url.pathname.split('/').map(decodedSegment).filter(Boolean)
    .map(segment => segment.toLowerCase().replace(/\.[a-z0-9]+$/, ''))
    .filter(segment => !/^\d+$/.test(segment) && !ROUTE_SEGMENTS.has(segment))
    .map(segment => segment.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(segment => segment.length >= 3 && /[a-z]/.test(segment));
  if (!segments.length) return null;
  return segments.sort((left, right) => {
    const hyphenScore = Number(right.includes('-')) - Number(left.includes('-'));
    return hyphenScore || right.length - left.length || left.localeCompare(right);
  })[0];
}

function sceneHost(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase()
      .replace(/^(?:www|tour|members)\./, '');
  } catch { return ''; }
}

export function sceneSlugKey(value) {
  const host = sceneHost(value);
  const slug = sceneSlugFromUrl(value);
  return host && slug ? `${host}|${slug}` : null;
}

/**
 * Index both exact normalized URLs and host-scoped slugs. A slug key is only
 * added when it is unique in the catalog, so two same-named scenes can never
 * silently map to the wrong one.
 */
export function buildSceneUrlIndex(rows) {
  const index = new Map();
  const slugIds = new Map();
  const slugCounts = new Map();
  for (const row of rows || []) {
    if (!row?.id || !row?.url) continue;
    const exact = normalizeUrl(row.url);
    if (exact && !index.has(exact)) index.set(exact, row.id);
    const key = sceneSlugKey(row.url);
    if (!key) continue;
    slugCounts.set(key, (slugCounts.get(key) || 0) + 1);
    if (!slugIds.has(key)) slugIds.set(key, row.id);
  }
  for (const [key, count] of slugCounts) {
    if (count === 1) index.set(`slug:${key}`, slugIds.get(key));
  }
  return index;
}

export function lookupSceneUrl(urlMap, value) {
  const exact = normalizeUrl(value);
  if (exact && urlMap.has(exact)) return urlMap.get(exact);
  const key = sceneSlugKey(value);
  return key ? urlMap.get(`slug:${key}`) || null : null;
}

export function buildFrameMetadata(buffer, relativePath) {
  const info = imageFileInfo(buffer);
  if (!info.valid || !info.width || !info.height) throw new Error(`INVALID_FRAME_IMAGE:${info.reason || 'unknown'}`);
  return {
    path: String(relativePath).replaceAll('\\', '/'),
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.length,
    width: info.width,
    height: info.height,
  };
}

export function classifyEngineBlocks(result) {
  const engines = result?.plan?.engines || [];
  const statuses = engines.map(engine => engine.status);
  const stop = statuses.includes('blocked_captcha') ? 'blocked_captcha'
    : statuses.includes('blocked_policy') ? 'blocked_policy' : null;
  return {
    stop,
    blocked: engines
      .filter(engine => ['blocked_upload', 'query_expired', 'tab_unavailable', 'blocked_policy', 'blocked_captcha'].includes(engine.status))
      .map(engine => ({ engine: engine.engine, status: engine.status })),
  };
}

export function recordsFromResult(result) {
  if (result?.job?.engines) {
    return Object.entries(result.job.engines).map(([engine, saved]) => ({
      engine, status: saved.status, query_ready: saved.query_ready,
      full_frame_verified: saved.full_frame_verified, matches: saved.matches || [],
    }));
  }
  return result?.record?.results || [];
}

export function mapOfficialMatches(records, urlMap, { studioHosts = STUDIO_HOSTS } = {}) {
  const seen = new Map();
  for (const record of records || []) {
    for (const match of record?.matches || []) {
      if (!isStudioUrl(match?.url, studioHosts)) continue;
      const key = normalizeUrl(match.url);
      const sceneId = lookupSceneUrl(urlMap, match.url);
      const row = {
        engine: record.engine || null,
        url: match.url,
        title: match.title || null,
        scene_id: sceneId,
        mapped: Boolean(sceneId),
      };
      const previous = seen.get(key);
      if (!previous || (!previous.mapped && row.mapped)) seen.set(key, row);
    }
  }
  const official = [...seen.values()];
  return {
    official,
    mapped: official.filter(row => row.mapped),
    unmapped: official.filter(row => !row.mapped),
  };
}

export function selectPilotTasks({ results, taskById, limit = 3, stages = ['blocked_no_candidates', 'abstain'], excludeTaskIds = new Set(), frameLimit = 3 }) {
  const selected = [];
  const skipped = [];
  const allowed = new Set(stages);
  const maxFrames = Math.max(1, Math.min(Number(frameLimit) || 3, 6));
  for (const result of results?.tasks || []) {
    const isEligibleStage = allowed.has(result.stage)
      || result.blocker === 'isolated_studio_watermark'
      || (Number(result.feedback_excluded || 0) > 0 && (!result.candidates || result.candidates.length === 0));
    if (!isEligibleStage) continue;
    const task = taskById.get(result.task_id);
    const frames = Array.isArray(result.frames) ? result.frames : [];
    let reason = null;
    if (!task) reason = 'task_missing';
    else if (['archived', 'complete'].includes(task.status)) reason = 'task_terminal';
    else if (frames.length < 1) reason = 'no_frames';
    else if (BLOCKED_ACTION.test(String(task.next_action || ''))) reason = 'blocked_action';
    else if (BLOCKED_TEXT.test(String(task.blocker || ''))) reason = 'blocked_text';
    if (!reason && excludeTaskIds.has(result.task_id)) reason = 'already_searched';
    if (reason) { skipped.push({ task_id: result.task_id, reason }); continue; }
    selected.push({ task_id: result.task_id, stage: result.stage, frames: frames.slice(0, maxFrames),
      frame_count: frames.length, task_status: task.status, next_action: task.next_action || null });
    if (selected.length >= limit) break;
  }
  return { selected, skipped };
}
