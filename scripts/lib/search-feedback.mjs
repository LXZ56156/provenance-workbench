/**
 * Local negative/positive candidate feedback for one task.
 *
 * A workbench label is the source event. The append-only event log lets a
 * later rerun exclude URLs/scenes the user already rejected and surface terms
 * from accepted candidates, without changing the task's cloud state.
 */
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_LABELS = 'data/twitter-match/labels';
const GENERIC = new Set(['the', 'and', 'with', 'for', 'from', 'feat', 'featuring', 'video', 'videos',
  'scene', 'scenes', 'clip', 'clips', 'porn', 'xxx', 'only', 'uses', 'her', 'his', 'hot']);

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try { fs.renameSync(temporary, file); } catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}
export function normalizeFeedbackUrl(value) {
  try {
    const url = new URL(String(value));
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_.+|fbclid|gclid|yclid|ref|referrer)$/i.test(key)) url.searchParams.delete(key);
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.href;
  } catch { return String(value || '').trim(); }
}
export function normalizeFeedbackTitle(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
function titleTerms(value) {
  return [...new Set(normalizeFeedbackTitle(value).split(' ')
    .filter(token => token.length >= 4 && !GENERIC.has(token)))];
}
function eventKey(event) {
  if (event.url) return `url:${normalizeFeedbackUrl(event.url)}`;
  if (event.scene_id) return `scene:${event.scene_id}`;
  if (event.title) return `title:${normalizeFeedbackTitle(event.title)}`;
  return null;
}
function unique(values) { return [...new Set(values.filter(Boolean))]; }
export function emptyFeedback(taskId) {
  return summarizeFeedback({ schema_version: 1, task_id: taskId, events: [] });
}
export function summarizeFeedback(feedback) {
  const events = Array.isArray(feedback?.events) ? feedback.events : [];
  const latest = new Map();
  for (const event of events) {
    const key = eventKey(event);
    if (key) latest.set(key, event);
  }
  const active = [...latest.values()];
  const wrong = active.filter(event => event.label === 'wrong');
  const correct = active.filter(event => event.label === 'correct');
  const partial = active.filter(event => event.label === 'partial');
  return {
    schema_version: 1,
    task_id: feedback?.task_id || null,
    updated_at_utc: feedback?.updated_at_utc || null,
    events,
    wrong,
    correct,
    partial,
    counts: { wrong: wrong.length, correct: correct.length, partial: partial.length },
    wrong_by_segment: wrong.filter(event => event.segment_start_seconds != null),
    excluded_urls: unique(wrong.map(event => normalizeFeedbackUrl(event.url))),
    excluded_scene_ids: unique(wrong.map(event => event.scene_id).map(String)),
    excluded_titles: unique(wrong.map(event => normalizeFeedbackTitle(event.title))),
    excluded_terms: unique(wrong.flatMap(event => titleTerms(event.title))),
    preferred_urls: unique(correct.map(event => normalizeFeedbackUrl(event.url))),
    preferred_scene_ids: unique(correct.map(event => event.scene_id).map(String)),
    preferred_terms: unique(correct.flatMap(event => titleTerms(event.title))),
    wrong_providers: unique(wrong.map(event => event.provider)),
  };
}
export function feedbackFile(root, taskId) {
  return path.join(root, 'state/search-feedback', `${taskId}.json`);
}
export function loadTaskFeedback(root, taskId) {
  const saved = readJson(feedbackFile(root, taskId), null);
  if (saved?.schema_version === 1 && Array.isArray(saved.events)) return summarizeFeedback(saved);
  return emptyFeedback(taskId);
}
function labelEvent(taskId, label, { sceneId = null, url = null, title = null, notes = '', provider = null, scope = 'task', segmentStartSeconds = null } = {}) {
  return { task_id: taskId, label, scene_id: sceneId ? String(sceneId) : null, url: url || null,
    title: title || null, notes: String(notes || '').slice(0, 1000), provider: provider || null,
    scope, segment_start_seconds: segmentStartSeconds == null ? null : Number(segmentStartSeconds),
    at_utc: new Date().toISOString() };
}
export function feedbackFromLabel(taskId, label) {
  if (!label || !['correct', 'wrong', 'partial', 'unsure'].includes(label.label)) return emptyFeedback(taskId);
  const event = labelEvent(taskId, label.label, { sceneId: label.scene_id, url: label.candidate_url,
    title: label.candidate_title, notes: label.notes, scope: 'task' });
  return summarizeFeedback({ schema_version: 1, task_id: taskId, events: [event], updated_at_utc: event.at_utc });
}
export function recordLabelFeedback(root, taskId, label, { scope = 'task', title = null, provider = null, segmentStartSeconds = null } = {}) {
  if (!label || !['correct', 'wrong', 'partial', 'unsure'].includes(label.label)) return loadTaskFeedback(root, taskId);
  const existing = loadTaskFeedback(root, taskId);
  const event = labelEvent(taskId, label.label, { sceneId: label.scene_id, url: label.candidate_url,
    title: label.candidate_title || title, notes: label.notes, provider, scope, segmentStartSeconds });
  const events = [...(existing.events || []), event].slice(-200);
  const document = { schema_version: 1, task_id: taskId, updated_at_utc: event.at_utc, events };
  writeJsonAtomic(feedbackFile(root, taskId), document);
  return summarizeFeedback(document);
}
export function feedbackForTask(root, taskId, { labelsDir = DEFAULT_LABELS } = {}) {
  const saved = loadTaskFeedback(root, taskId);
  if (saved.events.length) return saved;
  const label = readJson(path.join(root, labelsDir, `${taskId}.json`), null);
  if (label?.label) return feedbackFromLabel(taskId, label);
  const segments = readJson(path.join(root, labelsDir, `${taskId}.segments.json`), null);
  const events = [];
  for (const [start, value] of Object.entries(segments?.segments || {})) {
    if (!value || !['correct', 'wrong', 'partial', 'unsure'].includes(value.label)) continue;
    const event = labelEvent(taskId, value.label, {
      sceneId: value.scene_id || value.auto_scene_id,
      url: value.candidate_url,
      title: value.audit_title,
      notes: value.notes,
      scope: 'segment',
      segmentStartSeconds: Number(start),
    });
    events.push(event);
  }
  return summarizeFeedback({ schema_version: 1, task_id: taskId, events });
}
export function feedbackExcludesResult(feedback, result) {
  if (!feedback || !result) return false;
  const url = normalizeFeedbackUrl(result.url);
  if (url && (feedback.excluded_urls || []).includes(url)) return true;
  if (result.scene_id && (feedback.excluded_scene_ids || []).includes(String(result.scene_id))) return true;
  const title = normalizeFeedbackTitle(result.title);
  return Boolean(title && (feedback.excluded_titles || []).includes(title));
}
export function filterResultsByFeedback(results, feedback) {
  return (results || []).filter(result => !feedbackExcludesResult(feedback, result));
}
export function clearSceneFeedback(root, taskId, sceneId) {
  const existing = loadTaskFeedback(root, taskId);
  const targetId = sceneId ? String(sceneId) : null;
  const events = (existing.events || []).filter(e => {
    if (!targetId) return false;
    return String(e.scene_id) !== targetId;
  });
  const document = { schema_version: 1, task_id: taskId, updated_at_utc: new Date().toISOString(), events };
  writeJsonAtomic(feedbackFile(root, taskId), document);
  return summarizeFeedback(document);
}
