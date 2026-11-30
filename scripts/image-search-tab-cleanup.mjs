/** Close only old, completed image-search tabs owned by project jobs.
 *
 * Run this from a connected CUA REPL: cleanupCompletedImageSearchTabs({ root, cua }).
 * It never closes user tabs, active/uncertain queries, CAPTCHA handoffs, or tabs
 * whose live URL no longer matches the job's recorded query.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const TERMINAL = new Set(['ready', 'query_complete_no_links', 'query_expired', 'blocked_policy']);
const GOOGLE_HOSTS = new Set(['google.com', 'www.google.com', 'lens.google.com']);
const YANDEX_HOSTS = new Set(['yandex.com', 'www.yandex.com', 'yandex.ru', 'www.yandex.ru']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes('..');
const asTime = value => {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
};

function inside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function sameQuery(engine, expectedValue, actualValue) {
  let expected, actual;
  try { expected = new URL(expectedValue); actual = new URL(actualValue); } catch { return false; }
  if (expected.protocol !== 'https:' || actual.protocol !== 'https:') return false;
  if (engine === 'google_lens') {
    if (!GOOGLE_HOSTS.has(expected.hostname.toLowerCase()) || !GOOGLE_HOSTS.has(actual.hostname.toLowerCase())
      || expected.pathname !== '/search' || actual.pathname !== '/search') return false;
    if (expected.href === actual.href) return true;
    const expectedVsrid = expected.searchParams.get('vsrid');
    const actualVsrid = actual.searchParams.get('vsrid');
    return Boolean(expectedVsrid && actualVsrid && expectedVsrid === actualVsrid);
  }
  if (engine === 'yandex') {
    return YANDEX_HOSTS.has(expected.hostname.toLowerCase()) && YANDEX_HOSTS.has(actual.hostname.toLowerCase())
      && expected.href === actual.href;
  }
  return false;
}

async function listCandidates(root, minAgeMs, now) {
  const jobsDirectory = path.join(root, 'state', 'image-search', 'jobs');
  const runsDirectory = path.join(root, 'runs');
  const jobs = [];
  for (const name of await fs.readdir(jobsDirectory)) {
    if (!name.endsWith('.json')) continue;
    try { jobs.push(JSON.parse(await fs.readFile(path.join(jobsDirectory, name), 'utf8'))); }
    catch { /* A malformed job is not safe to act on. */ }
  }

  const protectedTabs = new Set();
  const protectedQueries = [];
  const candidates = [];
  for (const job of jobs) {
    const updatedAt = asTime(job.updated_at);
    const leaseExpires = asTime(job.lease?.expires_at);
    const leased = leaseExpires !== null && leaseExpires > now;
    const run = job.created_by?.run;
    const worker = job.created_by?.worker;
    const inputPath = typeof job.input?.path === 'string' ? path.resolve(root, job.input.path) : '';
    const runDirectory = validId(run) ? path.resolve(runsDirectory, run) : '';
    const owned = validId(run) && validId(worker) && inputPath && inside(runsDirectory, inputPath)
      && runDirectory && inside(runsDirectory, runDirectory) && await fs.stat(runDirectory).then(() => true, () => false);

    for (const [engine, state] of Object.entries(job.engines || {})) {
      const tabId = typeof state.tab_id === 'string' ? state.tab_id : '';
      const eligible = owned && !leased && updatedAt !== null && now - updatedAt >= minAgeMs
        && TERMINAL.has(state.status) && typeof state.query_url === 'string' && state.query_url.length > 0;
      if (eligible) {
        candidates.push({ job_id: job.id, run_id: run, worker_id: worker, engine,
          tab_id: tabId, status: state.status, query_url: state.query_url, updated_at: job.updated_at });
      } else {
        if (tabId) protectedTabs.add(tabId);
        if (typeof state.query_url === 'string' && state.query_url.length > 0) {
          protectedQueries.push({ engine, query_url: state.query_url, status: state.status,
            job_id: job.id, lease_expires_at: job.lease?.expires_at ?? null });
        }
      }
    }
  }

  const unique = new Map();
  for (const candidate of candidates) {
    if (protectedTabs.has(candidate.tab_id)) continue;
    const key = `${candidate.tab_id}\0${candidate.engine}`;
    if (!unique.has(key)) unique.set(key, candidate);
  }
  return {
    candidates: [...unique.values()].sort((a, b) => asTime(a.updated_at) - asTime(b.updated_at)),
    protectedTabs,
    protectedQueries
  };
}

/** Close up to maxClose tabs after rechecking the current Edge tab ID and URL. */
export async function cleanupCompletedImageSearchTabs({ root, cua, browserId, minAgeMs = 10 * 60_000,
  maxClose = 20, onlyTabIds, now = Date.now() } = {}) {
  if (typeof root !== 'string' || !root || typeof cua?.listBrowsers !== 'function'
    || typeof cua?.listTabs !== 'function' || typeof cua?.getTab !== 'function') {
    throw new Error('Project root and connected CUA browser are required');
  }
  if (!Number.isSafeInteger(minAgeMs) || minAgeMs < 0 || !Number.isSafeInteger(maxClose) || maxClose < 1 || maxClose > 50) {
    throw new Error('Invalid cleanup bounds');
  }
  if (onlyTabIds !== undefined && (!Array.isArray(onlyTabIds)
    || !onlyTabIds.every(tabId => typeof tabId === 'string' && tabId.length > 0))) throw new Error('Invalid tab ID filter');
  const projectRoot = path.resolve(root);
  const browsers = await cua.listBrowsers({ emit: false });
  const edges = browsers.filter(browser => browser.family === 'edge' && browser.type === 'extension');
  const selected = browserId ? edges.filter(browser => String(browser.id) === String(browserId)) : edges;
  if (selected.length !== 1) return { status: selected.length ? 'ambiguous_edge_browser' : 'edge_browser_unavailable', closed: [], skipped: [] };
  const edgeId = selected[0].id;
  const allowedTabIds = onlyTabIds === undefined ? null : new Set(onlyTabIds);
  const { candidates, protectedTabs, protectedQueries } = await listCandidates(projectRoot, minAgeMs, now);
  // Most historical jobs have no live tab. Restrict browser work to jobs whose
  // exact query identity matches a currently open tab, and honor explicit tab
  // filters before making repeated live-tab calls inside the close loop.
  const initialTabs = await cua.listTabs({ browser: edgeId, emit: false });
  const eligibleCandidates = candidates.filter(candidate => initialTabs.some(tab =>
    (!allowedTabIds || allowedTabIds.has(String(tab.id)))
      && sameQuery(candidate.engine, candidate.query_url, tab.url || '')));
  const closed = [], skipped = [], skippedCounts = {};
  const noteSkip = (candidate, reason) => {
    skippedCounts[reason] = (skippedCounts[reason] || 0) + 1;
    if (skipped.length < 20) skipped.push({ job_id: candidate.job_id, tab_id: candidate.tab_id, reason });
  };

  for (const candidate of eligibleCandidates) {
    if (closed.length >= maxClose) break;
    const liveTabs = await cua.listTabs({ browser: edgeId, emit: false });
    const matchingTabs = liveTabs.filter(tab => sameQuery(candidate.engine, candidate.query_url, tab.url || '')
      && (!allowedTabIds || allowedTabIds.has(String(tab.id))));
    if (!matchingTabs.length) { noteSkip(candidate, 'matching_query_tab_not_open'); continue; }
    const actionableTabs = matchingTabs.filter(tab => !protectedTabs.has(String(tab.id))
      && !protectedQueries.some(protectedQuery => protectedQuery.engine === candidate.engine
        && sameQuery(candidate.engine, protectedQuery.query_url, tab.url || '')));
    if (!actionableTabs.length) { noteSkip(candidate, 'query_used_by_active_or_unowned_job'); continue; }

    for (const live of actionableTabs) {
      if (closed.length >= maxClose) break;
      try {
        const tab = await cua.getTab(String(live.id), { browser: edgeId });
        if (typeof tab.close !== 'function') throw new Error('tab_close_unavailable');
        await tab.close();
        let gone = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await new Promise(resolve => setTimeout(resolve, attempt * 125));
          const after = await cua.listTabs({ browser: edgeId, emit: false });
          if (!after.some(item => String(item.id) === String(live.id))) { gone = true; break; }
        }
        if (!gone) throw new Error('tab_still_open_after_close');
        closed.push({ job_id: candidate.job_id, run_id: candidate.run_id, engine: candidate.engine,
          tab_id: String(live.id), recorded_tab_id: candidate.tab_id || null,
          matched_by: String(live.id) === candidate.tab_id ? 'tab_id_and_query_url' : 'exact_query_vsrid',
          status: candidate.status, closed_at_utc: new Date().toISOString() });
      } catch (error) {
        noteSkip({ ...candidate, tab_id: String(live.id) }, String(error?.message ?? error).slice(0, 200));
      }
    }
  }
  return { status: 'complete', browser_id: edgeId, scanned_candidates: candidates.length,
    considered_candidates: eligibleCandidates.length,
    filtered_out_candidates: candidates.length - eligibleCandidates.length,
    requested_tab_ids: onlyTabIds ?? null,
    close_limit: maxClose, closed, skipped_counts: skippedCounts, skipped_sample: skipped };
}
