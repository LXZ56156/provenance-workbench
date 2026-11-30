/**
 * Research packet planning. Packets are static instructions for one task and
 * one run; they do not perform queries or change task/cloud state.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { STAGES, normalizeText, readPipelineRecord } from './research-pipeline.mjs';

export const MAX_PACKET_CANDIDATES = 3;
export const MAX_PACKET_QUERIES = 6;

const RULES = [
  'Read only this packet; do not select or change other tasks.',
  'At most 3 candidates and 6 queries; use only allowed_routes.',
  'Check state/search-ledger/<task_id>.jsonl before every query; never repeat a provider/query.',
  'Static public text only; no player, download, image search, visual comparison, or cloud write.',
  'Record login/payment/captcha/policy blocks and stop; do not bypass.',
  'Do not confirm from filenames, captions, snippets, avatars, or appearance.',
  'Write result.json even when empty or blocked.',
  'Report old route, actual queries, and at least one new concrete untried route.'
];

function routeId(prefix, value) {
  return `${prefix}-${String(value).replace(/[^A-Za-z0-9]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '')}`;
}

function addRoute(routes, route) {
  if (routes.length >= MAX_PACKET_QUERIES) return;
  if (routes.some(existing => existing.route_id === route.route_id)) return;
  routes.push(route);
}

export function buildAllowedRoutes(task, pipeline, candidates = [], { maxQueries = MAX_PACKET_QUERIES } = {}) {
  const routes = [];
  const meaningful = value => normalizeText(value).length >= 2;

  if (pipeline?.next_routes?.length) {
    for (const nextRoute of pipeline.next_routes) {
      addRoute(routes, nextRoute);
      if (routes.length >= maxQueries) return routes;
    }
  }

  const addStatusRoute = () => {
    const statusUrl = pipeline?.keys?.status_url;
    if (statusUrl) {
      addRoute(routes, {
        route_id: 'status-public-text',
        provider: 'x_public_text',
        query: statusUrl,
        url: statusUrl,
        expected_evidence: 'public post caption, quoted text, account identity, or visible scene text'
      });
    } else if (pipeline?.keys?.tco_token) {
      addRoute(routes, {
        route_id: 'status-tco-text',
        provider: 'x_public_text',
        query: pipeline.keys.tco_token,
        url: null,
        expected_evidence: 'public post destination text or visible scene text'
      });
    }
  };
  const lead = candidates[0];
  if (!lead) addStatusRoute();
  for (const candidate of candidates.slice(0, MAX_PACKET_CANDIDATES)) {
    if (!candidate.official_url) continue;
    addRoute(routes, {
      route_id: routeId('cand', `${candidate.candidate_id}-official`),
      provider: 'official_scene',
      query: candidate.official_url,
      url: candidate.official_url,
      candidate_id: candidate.candidate_id,
      expected_evidence: 'official scene title, performers, release date, runtime, description, product/asset key'
    });
    if (routes.length >= maxQueries) break;
  }
  if (!lead) {
    const title = pipeline?.keys?.titles?.[0];
    const code = pipeline?.keys?.product_codes?.[0];
    const performer = pipeline?.keys?.performers?.[0];
    if (meaningful(title) || meaningful(code)) {
      addRoute(routes, {
        route_id: 'official-site-search',
        provider: 'official_site_search',
        query: [code, title, performer].filter(Boolean).join(' ').trim(),
        url: null,
        expected_evidence: 'official site search result for the exact title/product code/performer'
      });
    }
    if (meaningful(performer)) {
      addRoute(routes, {
        route_id: 'official-performer',
        provider: 'official_performer',
        query: `${performer} official performer filmography`,
        url: null,
        expected_evidence: 'official performer page listing a scene title/date/runtime'
      });
    }
    if (meaningful(title) || meaningful(performer)) {
      addRoute(routes, {
        route_id: 'industry-directory',
        provider: 'industry_directory',
        query: [performer, title, code].filter(Boolean).join(' ').trim(),
        url: null,
        expected_evidence: 'secondary text directory entry; use only as cross-check'
      });
    }
  }
  if (lead?.performers?.length) {
    addRoute(routes, {
      route_id: routeId('perf', lead.candidate_id),
      provider: 'official_performer',
      query: `${lead.performers.slice(0, 3).join(' ')} official performer filmography`,
      url: null,
      candidate_id: lead.candidate_id,
      expected_evidence: 'official performer page listing the scene title/date/runtime'
    });
  }
  if (lead) {
    addRoute(routes, {
      route_id: routeId('dir', lead.candidate_id),
      provider: 'industry_directory',
      query: `${(lead.performers || []).slice(0, 2).join(' ')} ${lead.movie_title || lead.title || ''}`.trim(),
      url: null,
      candidate_id: lead.candidate_id,
      expected_evidence: 'secondary text directory entry; use only as cross-check'
    });
    addStatusRoute();
  }
  return routes.slice(0, maxQueries);
}

export function buildPacket(task, pipeline, candidatesRecord, {
  runId,
  workerId = null,
  stage = null,
  now = new Date().toISOString()
} = {}) {
  const candidates = (candidatesRecord?.candidates || pipeline.candidates || []).slice(0, MAX_PACKET_CANDIDATES);
  const maxQueries = stage === STAGES.KEY_EXPANSION ? 2 : MAX_PACKET_QUERIES;
  const routes = buildAllowedRoutes(task, pipeline, candidates, { maxQueries });
  return {
    schema_version: 1,
    packet_id: `packet-${task.task_id}-${runId}-r${pipeline.revision || 0}`,
    task_id: task.task_id,
    run_id: runId,
    worker_id: workerId,
    created_at_utc: now,
    task: {
      revision: task.revision ?? null,
      status: task.status ?? null,
      sha1: task.sha1 || null,
      file_ids: (task.members || []).map(member => member.file_id),
      name: task.metadata?.name || null,
      status_url: task.metadata?.status_url || null,
      duration_seconds: pipeline?.keys?.duration_seconds ?? null,
      resolution: pipeline?.keys?.resolution ?? null
    },
    pipeline: {
      revision: pipeline.revision || 0,
      stage: pipeline.stage,
      stage_reason: pipeline.stage_reason,
      keys: pipeline.keys,
      old_next_routes: pipeline.next_routes || []
    },
    candidates,
    allowed_routes: routes,
    limits: {
      max_candidates: MAX_PACKET_CANDIDATES,
      max_queries: maxQueries
    },
    result_path: `research/items/${task.task_id}/result.json`,
    schema_ref: 'docs/templates/research-result.schema.json',
    instructions_ref: 'docs/templates/research-worker-packet.md',
    rules: RULES
  };
}

export async function selectTasksForPlan(root, { stage = STAGES.TEXT_VERIFY, tiers = ['B'], limit = 20, exclude = [] } = {}) {
  const itemsDir = path.join(root, 'research', 'items');
  const ids = (await fs.readdir(itemsDir)).sort();
  const selected = [];
  const excludeSet = new Set(exclude);
  for (const id of ids) {
    if (selected.length >= limit) break;
    if (excludeSet.has(id)) continue;
    const pipeline = await readPipelineRecord(root, id);
    if (!pipeline || pipeline.stage !== stage) continue;
    const tier = pipeline.candidates?.[0]?.tier || 'none';
    if (tiers.length && !tiers.includes(tier)) continue;
    selected.push({ task_id: id, pipeline });
  }
  return selected;
}

export async function planBatch(root, {
  runId,
  stage = STAGES.TEXT_VERIFY,
  tiers = ['B'],
  limit = 20,
  groupSize = 8,
  exclude = [],
  dryRun = false,
  now = new Date().toISOString()
} = {}) {
  if (!runId || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId)) throw new Error('Invalid run id');
  if (!Number.isInteger(groupSize) || groupSize < 1 || groupSize > 20) throw new Error('groupSize must be 1..20');
  const selected = await selectTasksForPlan(root, { stage, tiers, limit, exclude });
  const tasks = [];
  const skipped = [];
  let written = 0;
  let unchanged = 0;
  for (const { task_id: taskId, pipeline } of selected) {
    const taskFile = path.join(root, 'state', 'tasks', `${taskId}.json`);
    const task = JSON.parse(await fs.readFile(taskFile, 'utf8'));
    let candidatesRecord = null;
    try {
      candidatesRecord = JSON.parse(await fs.readFile(path.join(root, 'research', 'items', taskId, 'candidates.json'), 'utf8'));
    } catch {}
    const packet = buildPacket(task, pipeline, candidatesRecord, { runId, stage, now });
    if (!packet.allowed_routes.length) {
      skipped.push({ task_id: taskId, reason: 'no_allowed_route' });
      continue;
    }
    const packetPath = path.join(root, 'research', 'items', taskId, 'packet.json');
    let existing = null;
    try { existing = JSON.parse(await fs.readFile(packetPath, 'utf8')); } catch {}
    const comparable = value => JSON.stringify({ ...value, created_at_utc: undefined, packet_id: undefined });
    const changed = !existing || comparable(existing) !== comparable(packet);
    if (changed && !dryRun) {
      await fs.writeFile(packetPath, `${JSON.stringify(packet, null, 2)}\n`, 'utf8');
      written++;
    } else if (!changed) unchanged++;
    tasks.push({
      task_id: taskId,
      tier: pipeline.candidates?.[0]?.tier || 'none',
      packet_ref: `research/items/${taskId}/packet.json`,
      packet_id: packet.packet_id,
      routes: packet.allowed_routes.length,
      changed: changed && !dryRun
    });
  }
  const groups = [];
  for (let start = 0; start < tasks.length; start += groupSize) {
    const groupIndex = groups.length + 1;
    const groupTasks = tasks.slice(start, start + groupSize);
    const groupId = `group-${String(groupIndex).padStart(2, '0')}`;
    const workerId = `worker-${String(groupIndex).padStart(2, '0')}`;
    for (const task of groupTasks) {
      task.group_id = groupId;
      task.worker_id = workerId;
    }
    groups.push({
      group_id: groupId,
      worker_id: workerId,
      tasks: groupTasks.map(task => task.task_id),
      packet_refs: groupTasks.map(task => task.packet_ref)
    });
  }
  const dispatch = {
    schema_version: 1,
    run_id: runId,
    batch_type: 'source_discovery',
    created_at_utc: now,
    stage,
    tiers,
    group_size: groupSize,
    limits: { max_tasks: limit, max_candidates: MAX_PACKET_CANDIDATES, max_queries: MAX_PACKET_QUERIES },
    groups,
    tasks,
    skipped
  };
  const dispatchPath = path.join(root, 'runs', runId, 'dispatch.json');
  if (!dryRun) {
    await fs.mkdir(path.dirname(dispatchPath), { recursive: true });
    await fs.writeFile(dispatchPath, `${JSON.stringify(dispatch, null, 2)}\n`, 'utf8');
  }
  return {
    run_id: runId,
    stage,
    tiers,
    group_size: groupSize,
    groups,
    selected: selected.length,
    packets_written: written,
    packets_unchanged: unchanged,
    skipped,
    dispatch_ref: path.relative(root, dispatchPath).replace(/\\/g, '/'),
    tasks
  };
}
