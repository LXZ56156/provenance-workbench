/**
 * Map catalog-match leads into the research-candidate shape consumed by
 * `twitter-match-batch.py` (as a fallback when `candidates.json` is empty).
 *
 * Leads only: no scene is confirmed and nothing is written to the cloud.
 */
import crypto from 'node:crypto';

function parseRuntime(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const match = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!match) return null;
  return match[3]
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : Number(match[1]) * 60 + Number(match[2]);
}

export function catalogCandidateId(url) {
  return `catalog-${crypto.createHash('sha256').update(String(url || '')).digest('hex').slice(0, 16)}`;
}

export function toResearchCandidate(candidate, limit = 20) {
  if (!candidate || typeof candidate.url !== 'string' || !/^https?:\/\//i.test(candidate.url)) return null;
  return {
    candidate_id: catalogCandidateId(candidate.url),
    tier: 'catalog',
    official_url: candidate.url,
    source_site: candidate.site || null,
    title: candidate.title || null,
    movie_title: candidate.movie_title || candidate.title || null,
    series: candidate.series || null,
    performers: Array.isArray(candidate.models) ? candidate.models : [],
    runtime: candidate.runtime || null,
    runtime_seconds: Number.isFinite(Number(candidate.runtime_seconds))
      ? Number(candidate.runtime_seconds)
      : parseRuntime(candidate.runtime),
    release_date: candidate.date || null,
    preview_url: Array.isArray(candidate.preview_images) ? candidate.preview_images[0] || null : null,
    preview_images: Array.isArray(candidate.preview_images) ? candidate.preview_images.slice(0, limit) : [],
    score: Number.isFinite(Number(candidate.score)) ? Number(candidate.score) : null,
    reasons: Array.isArray(candidate.reasons) ? candidate.reasons : [],
    tier_reasons: Array.isArray(candidate.reasons) ? candidate.reasons : [],
    metrics: {},
    conflicts: [],
  };
}

export function buildCatalogCandidatePayload({ taskId, candidates, matchesRef, now = new Date().toISOString(), limit = 20 }) {
  const mapped = (candidates || [])
    .slice(0, limit)
    .map(candidate => toResearchCandidate(candidate, limit))
    .filter(Boolean);
  return {
    schema_version: 1,
    task_id: taskId,
    generated_at_utc: now,
    source: 'catalog-match',
    matches_ref: matchesRef || null,
    candidates: mapped,
    caveat: 'Catalog leads only; not a confirmed scene. Verify official page/preview and age/credit before archiving.',
    cloud_writes: 0,
  };
}
