#!/usr/bin/env node
/**
 * Static-text pilot worker.
 *
 * Reads one dispatch.json, follows only official_scene routes from each
 * packet, fetches the public HTML shell, and writes a result.json plus ledger
 * entries. It never plays/downloads media, writes cloud state, or confirms
 * from a filename or search snippet.
 *
 * Usage:
 *   node scripts/research-worker-static.mjs --run research-pilot-20261023 --worker worker-1 [--limit 10]
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appendResultLedger } from './lib/research-validation.mjs';

const ROOT = path.resolve('.');
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';
const FETCH_TIMEOUT_MS = 30000;

function normalize(value) {
  return String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

function words(value) {
  const text = normalize(value);
  return text ? text.split(' ') : [];
}

function jaccard(left, right) {
  const a = new Set(words(left));
  const b = new Set(words(right));
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const value of a) if (b.has(value)) common++;
  return common / (a.size + b.size - common);
}

function parseHtml(html) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '';
  const ogTitle = (/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)/i.exec(html) || [])[1] || '';
  const description = (/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i.exec(html) || [])[1] || '';
  const canonical = (/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)/i.exec(html) || [])[1] || '';
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
  return {
    title: title.trim(), og_title: ogTitle.trim(), description: description.trim(),
    canonical: canonical.trim(), text,
    shell: text.length < 400 && !/performer|pornstar|models|runtime|release/i.test(text)
  };
}

function performerOnlyTitle(title, models) {
  const titleTokens = words(title);
  if (!titleTokens.length) return false;
  const modelTokens = new Set(models.flatMap(model => words(model)));
  if (!modelTokens.size) return false;
  return titleTokens.every(token => modelTokens.has(token));
}

function fieldMatches(task, candidate, page, packet) {
  const taskText = [packet.task?.name, packet.pipeline?.keys?.account_display,
    ...(packet.pipeline?.keys?.titles || [])].filter(Boolean).join(' ');
  const models = candidate.performers || [];
  const performerMatch = models.some(model => {
    const key = normalize(model);
    return key.length >= 4 && normalize(taskText).includes(key);
  });
  const taskTitle = packet.pipeline?.keys?.titles?.[0] || taskText;
  const titleScore = jaccard(taskTitle, candidate.title);
  const performerOnly = performerOnlyTitle(taskTitle, models);
  const pageText = normalize(`${page.title} ${page.og_title} ${page.description} ${page.text}`);
  const pageHasTitle = titleScore > 0 && pageText.includes(normalize(candidate.title));
  const pageHasModel = models.some(model => normalize(model).length >= 4 && pageText.includes(normalize(model)));
  const runtime = Number(candidate.runtime_seconds);
  const taskDuration = Number(packet.task?.duration_seconds);
  const runtimeMatch = Number.isFinite(runtime) && Number.isFinite(taskDuration)
    ? Math.abs(runtime - taskDuration) <= 30 : null;
  return {
    title_match: !performerOnly && titleScore >= 0.34,
    movie_match: null,
    performer_match: performerMatch || pageHasModel,
    release_date_match: null,
    runtime_match: runtimeMatch,
    scene_specific_credit: pageHasModel,
    direct_status_bridge: false,
    title_score: Number(titleScore.toFixed(4)),
    page_has_title: pageHasTitle,
    page_has_model: pageHasModel
  };
}

async function fetchOfficial(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml' }
    });
    const html = await response.text();
    return { status: response.status, url: response.url, html, error: null };
  } catch (error) {
    return { status: null, url, html: '', error: String(error?.message || error).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

function nextRoutesFor(packet, attemptedRoutes, verdict) {
  if (['confirmed_text', 'needs_visual', 'blocked'].includes(verdict)) return [];
  const tried = new Set(attemptedRoutes.map(route => route.route_id));
  return (packet.allowed_routes || []).filter(route => !tried.has(route.route_id)).slice(0, 2).map(route => ({
    route_id: route.route_id,
    provider: route.provider,
    query: route.query,
    expected_evidence: route.expected_evidence,
    url: route.url || null
  }));
}

async function processPacket({ packet, workerId, runId }) {
  const taskId = packet.task_id;
  const startedAt = new Date().toISOString();
  const attempts = [];
  const candidateResults = [];
  const evidenceRefs = [];
  const attemptedRoutes = [];
  let blockedAttempt = null;
  for (const route of (packet.allowed_routes || []).filter(item => item.provider === 'official_scene').slice(0, 3)) {
    const candidate = (packet.candidates || []).find(item => item.candidate_id === route.candidate_id);
    if (!candidate) continue;
    attemptedRoutes.push(route);
    const fetched = await fetchOfficial(route.query);
    const observedAt = new Date().toISOString();
    const evidenceName = `${taskId}-${candidate.candidate_id}-${crypto.createHash('sha1').update(route.query).digest('hex').slice(0, 8)}.json`;
    const evidencePath = path.join(ROOT, 'runs', runId, 'workers', workerId, evidenceName);
    const page = fetched.status === 200 ? parseHtml(fetched.html) : null;
    const evidence = {
      schema_version: 1,
      task_id: taskId,
      candidate_id: candidate.candidate_id,
      route_id: route.route_id,
      url: route.query,
      final_url: fetched.url,
      http_status: fetched.status,
      fetched_at_utc: observedAt,
      error: fetched.error,
      page: page ? {
        title: page.title,
        og_title: page.og_title,
        description: page.description,
        canonical: page.canonical,
        shell_detected: page.shell,
        visible_text_excerpt: page.text.slice(0, 800)
      } : null
    };
    await fs.mkdir(path.dirname(evidencePath), { recursive: true });
    await fs.writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    evidenceRefs.push(path.relative(ROOT, evidencePath).replace(/\\/g, '/'));
    if (!fetched.status || fetched.status >= 400) {
      const errorCode = fetched.error ? 'network_error' : `http_${fetched.status}`;
      attempts.push({
        attempt_id: `${taskId}-${candidate.candidate_id}-attempt`,
        route_id: route.route_id,
        provider: route.provider,
        query: route.query,
        url: route.query,
        observed_at: observedAt,
        result_state: 'blocked',
        candidates: [candidate.official_url],
        supports: [],
        conflicts: [`official page ${errorCode}`],
        evidence_ref: path.relative(ROOT, evidencePath).replace(/\\/g, '/'),
        next_route: null,
        error_code: errorCode,
        resume_condition: 'retry only if the public official page becomes readable without bypassing access control'
      });
      blockedAttempt = blockedAttempt || { error_code: errorCode, resume_condition: 'public official page becomes readable' };
      candidateResults.push({
        candidate_id: candidate.candidate_id,
        verdict: 'blocked',
        fields: {
          title_match: null, movie_match: null, performer_match: null, release_date_match: null,
          runtime_match: null, scene_specific_credit: null, direct_status_bridge: null
        },
        official_url: candidate.official_url,
        supporting_evidence_refs: [path.relative(ROOT, evidencePath).replace(/\\/g, '/')],
        conflicts: [`official page ${errorCode}`],
        notes: 'Official page could not be read as static text.',
        error_code: errorCode,
        resume_condition: 'public official page becomes readable'
      });
      break;
    }
    const fields = fieldMatches(packet.task, candidate, page, packet);
    const matchedFields = ['title_match', 'movie_match', 'performer_match', 'release_date_match', 'runtime_match']
      .filter(field => fields[field] === true).length;
    const strong = fields.scene_specific_credit === true && matchedFields >= 2;
    const verdict = strong ? 'confirmed_text' : (fields.performer_match === true ? 'needs_visual' : 'reject');
    attempts.push({
      attempt_id: `${taskId}-${candidate.candidate_id}-attempt`,
      route_id: route.route_id,
      provider: route.provider,
      query: route.query,
      url: route.query,
      observed_at: observedAt,
      result_state: 'empty',
      candidates: [candidate.official_url],
      supports: Object.entries(fields).filter(([key, value]) => value === true && !['title_score', 'page_has_title', 'page_has_model'].includes(key)).map(([key]) => key),
      conflicts: verdict === 'reject' ? ['candidate performer not present in task text/page'] : (page.shell ? ['page_shell_no_scene_text'] : []),
      evidence_ref: path.relative(ROOT, evidencePath).replace(/\\/g, '/'),
      next_route: null
    });
    candidateResults.push({
      candidate_id: candidate.candidate_id,
      verdict,
      fields: {
        title_match: fields.title_match,
        movie_match: fields.movie_match,
        performer_match: fields.performer_match,
        release_date_match: fields.release_date_match,
        runtime_match: fields.runtime_match,
        scene_specific_credit: fields.scene_specific_credit,
        direct_status_bridge: fields.direct_status_bridge
      },
      official_url: candidate.official_url,
      supporting_evidence_refs: [path.relative(ROOT, evidencePath).replace(/\\/g, '/')],
      conflicts: verdict === 'reject' ? ['candidate performer not present in task text/page'] : [],
      notes: verdict === 'needs_visual'
        ? (page.shell ? 'Official page is a static shell; candidate needs visual confirmation.' : 'Text cannot distinguish this candidate.')
        : (verdict === 'confirmed_text' ? 'Official static text has at least two matching fields.' : '')
    });
  }
  let overall;
  const confirmedResults = candidateResults.filter(item => item.verdict === 'confirmed_text');
  if (confirmedResults.length > 1) {
    for (const item of confirmedResults) {
      item.verdict = 'needs_visual';
      item.notes = 'Multiple candidates had matching static text; visual confirmation required.';
    }
  }
  if (candidateResults.some(item => item.verdict === 'confirmed_text')) overall = 'confirmed_text';
  else if (candidateResults.some(item => item.verdict === 'needs_visual')) overall = 'needs_visual';
  else if (candidateResults.some(item => item.verdict === 'blocked')) overall = 'blocked';
  else if (candidateResults.length && candidateResults.every(item => item.verdict === 'reject')) overall = 'reject';
  else overall = 'need_new_key';
  const nextRoutes = nextRoutesFor(packet, attemptedRoutes, overall);
  if (overall === 'reject' && !nextRoutes.length && candidateResults.length) {
    candidateResults[0].verdict = 'blocked';
    candidateResults[0].error_code = 'no_remaining_route';
    candidateResults[0].resume_condition = 'a new public text route becomes available';
    overall = 'blocked';
  }
  if (overall === 'blocked' && !blockedAttempt) blockedAttempt = {
    error_code: 'no_remaining_route', resume_condition: 'a new public text route becomes available'
  };
  const result = {
    schema_version: 1,
    task_id: taskId,
    packet_id: packet.packet_id,
    run_id: runId,
    worker_id: workerId,
    started_at_utc: startedAt,
    completed_at_utc: new Date().toISOString(),
    old_next_route: (packet.pipeline?.old_next_routes || [])[0] || null,
    attempts,
    candidate_results: candidateResults,
    overall_verdict: overall,
    next_routes: nextRoutes,
    evidence_refs: evidenceRefs,
    summary: candidateResults.length
      ? `${candidateResults.length} official candidate page(s) checked; ${overall}; ${candidateResults.map(item => item.verdict).join('/')}.`
      : `No readable official candidate route; ${overall}.`
  };
  if (overall === 'blocked' && blockedAttempt) {
    result.blocked = blockedAttempt;
  }
  const resultPath = path.join(ROOT, 'research', 'items', taskId, 'result.json');
  await fs.mkdir(path.dirname(resultPath), { recursive: true });
  await appendResultLedger(ROOT, result);
  await fs.writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : null;
  const runId = opt('run');
  const workerId = opt('worker') || 'worker-static-1';
  const limit = Number(opt('limit') || 10);
  const taskFilter = opt('tasks') ? new Set(opt('tasks').split(',').map(id => id.trim()).filter(Boolean))
    : (opt('task') ? new Set([opt('task')]) : null);
  if (!runId) throw new Error('--run is required');
  const dispatchPath = path.join(ROOT, 'runs', runId, 'dispatch.json');
  const dispatch = JSON.parse(await fs.readFile(dispatchPath, 'utf8'));
  if (taskFilter) {
    const available = new Set(dispatch.tasks.map(entry => entry.task_id));
    const missing = [...taskFilter].filter(id => !available.has(id));
    if (missing.length) throw new Error(`Task(s) not in dispatch: ${missing.join(', ')}`);
  }
  const tasks = (taskFilter
    ? dispatch.tasks.filter(entry => taskFilter.has(entry.task_id))
    : dispatch.tasks).slice(0, limit);
  const results = [];
  for (const entry of tasks) {
    const packet = JSON.parse(await fs.readFile(path.join(ROOT, entry.packet_ref), 'utf8'));
    const result = await processPacket({ packet, workerId, runId });
    results.push({ task_id: entry.task_id, overall_verdict: result.overall_verdict,
      attempts: result.attempts.length, candidates: result.candidate_results.length });
  }
  process.stdout.write(`${JSON.stringify({ run_id: runId, worker_id: workerId, tasks: results.length, results }, null, 2)}\n`);
}

main().catch(error => {
  process.stderr.write(`${JSON.stringify({ error: String(error?.stack || error) })}\n`);
  process.exitCode = 1;
});
