/**
 * Source-discovery pipeline data model and profile stage (S0/S1).
 *
 * The profile stage is read-only with respect to the cloud. It derives keys
 * from the task record, its research index, and optional catalog vocabulary;
 * it never confirms a scene or changes task status.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const PIPELINE_SCHEMA_VERSION = 1;
export const NONTERMINAL_STATUSES = new Set(['hold', 'blocked']);
export const STAGES = Object.freeze({
  INTAKE: 'S0_INTAKE',
  CANDIDATES: 'S1_CANDIDATES',
  TEXT_VERIFY: 'S2_TEXT_VERIFY',
  KEY_EXPANSION: 'S3_KEY_EXPANSION',
  READY_VISUAL: 'S4_READY_VISUAL',
  WAIT_BLOCKED: 'S5_WAIT_BLOCKED',
  ARCHIVED: 'S6_ARCHIVED'
});

const VIDEO_EXTENSION = /\.(?:mp4|mov|m4v|webm|mkv|avi|wmv)$/i;
const TCO_TOKEN = /t\.co[/_]([A-Za-z0-9]+)/i;
const STATUS_URL = /(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?:\/|$)/i;
const PRODUCT_PATTERNS = [
  /\bFC2[-_ ]?PPV[-_ ]?\d{4,8}\b/gi,
  /\b[A-Z]{2,6}[-_]\d{2,6}\b/g,
  /\b\d{6}[-_]\d{3}\b/g
];
const GENERIC_MODELS = new Set(['mike adriano']);
const MAX_VIDEO_BYTES = 32 * 1024 * 1024;
const FILE_ID = /^[A-Za-z0-9_-]{8,128}$/;

export function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseDuration(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
}

export function parseResolution(metadata = {}) {
  const width = Number(metadata.width);
  const height = Number(metadata.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return `${width}x${height}`;
}

export function parseStatusUrl(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url) return { status_url: null, handle: null };
  const match = STATUS_URL.exec(url);
  return { status_url: url, handle: match ? match[1].toLowerCase() : null };
}

export function extractTcoToken(value) {
  const match = TCO_TOKEN.exec(String(value ?? ''));
  return match ? match[1] : null;
}

export function extractProductCodes(value) {
  const text = String(value ?? '');
  const codes = [];
  for (const pattern of PRODUCT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const code = match[0].replace(/_/g, '-').replace(/\s+/g, '-').toUpperCase();
      if (!codes.includes(code)) codes.push(code);
    }
  }
  return codes;
}

/**
 * Split the common repost filename shape `Account - title.mp4` without
 * treating hyphens inside a title as separators.
 */
export function parseFilename(filename) {
  const original = String(filename ?? '').trim();
  const base = original.replace(VIDEO_EXTENSION, '').trim();
  let accountDisplay = null;
  let title = base;
  const separator = base.indexOf(' - ');
  if (separator > 0 && separator <= 80) {
    accountDisplay = base.slice(0, separator).trim() || null;
    title = base.slice(separator + 3).trim();
  }
  title = title
    .replace(/\s*https?_+t\.co_[A-Za-z0-9]+\s*$/i, '')
    .replace(/^(?:Fan\s+.+?\s+Feed|DailyGoonX|Ahole Fanatic)\s*[-:]\s*/i, '')
    .trim();
  if (!title) title = base;
  return { original, base, accountDisplay, title };
}

function tokensOf(text) {
  const normalized = normalizeText(text);
  return normalized ? normalized.split(' ') : [];
}

function matchVocabulary(text, index, { max = 8, minSize = 1, generic = null } = {}) {
  if (!index || !index.size) return [];
  const tokens = tokensOf(text);
  if (!tokens.length) return [];
  const hits = [];
  for (let size = 4; size >= minSize; size--) {
    for (let start = 0; start + size <= tokens.length; start++) {
      const key = tokens.slice(start, start + size).join(' ');
      if (generic?.has(key)) continue;
      const canonical = index.get(key);
      if (canonical) hits.push({ key, canonical, size, start });
    }
  }
  hits.sort((left, right) => right.size - left.size || left.start - right.start
    || left.canonical.localeCompare(right.canonical));
  const used = new Set();
  const selected = [];
  const seen = new Set();
  for (const hit of hits) {
    let overlaps = false;
    for (let offset = 0; offset < hit.size; offset++) {
      if (used.has(hit.start + offset)) { overlaps = true; break; }
    }
    if (overlaps) continue;
    for (let offset = 0; offset < hit.size; offset++) used.add(hit.start + offset);
    const canonicalKey = normalizeText(hit.canonical);
    if (seen.has(canonicalKey)) continue;
    seen.add(canonicalKey);
    selected.push(hit.canonical);
    if (selected.length >= max) break;
  }
  return selected;
}

function unique(values) {
  const result = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text && !result.includes(text)) result.push(text);
  }
  return result;
}

export function extractKeys(task, context = {}) {
  const metadata = task.metadata || {};
  const filename = metadata.name || task.members?.[0]?.path?.split(/[\\/]/).pop() || '';
  const parsed = parseFilename(filename);
  const status = parseStatusUrl(metadata.status_url || task.status_url);
  const text = [filename, parsed.title, task.blocker, task.resume_condition].filter(Boolean).join(' ');
  const vocabularyText = parsed.title || parsed.base;
  const performers = matchVocabulary(vocabularyText, context.modelIndex, {
    max: 8, minSize: 2, generic: context.genericModels
  });
  const series = matchVocabulary(vocabularyText, context.seriesIndex, { max: 4 });
  return {
    performers,
    titles: unique([parsed.title]),
    series,
    product_codes: extractProductCodes(text),
    accounts: unique([status.handle]),
    account_display: parsed.accountDisplay,
    status_url: status.status_url,
    tco_token: extractTcoToken(filename),
    duration_seconds: parseDuration(metadata.duration_seconds),
    resolution: parseResolution(metadata)
  };
}

export function missingFields(keys) {
  const missing = [];
  for (const field of ['performers', 'titles', 'series', 'product_codes', 'accounts',
    'status_url', 'tco_token', 'duration_seconds', 'resolution']) {
    const value = keys[field];
    if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) missing.push(field);
  }
  return missing;
}

function stageFor(keys) {
  return keys.titles.length || keys.product_codes.length || keys.status_url
    ? STAGES.CANDIDATES : STAGES.INTAKE;
}

function stageReason(keys, { durationSource, durationError } = {}) {
  const label = (count, singular) => `${count} ${singular}${count === 1 ? '' : 's'}`;
  const parts = [
    `profile complete`,
    label(keys.performers.length, 'performer'),
    label(keys.titles.length, 'title'),
    label(keys.series.length, 'series'),
    label(keys.product_codes.length, 'product code'),
    label(keys.accounts.length, 'account')
  ];
  if (durationSource === 'task.metadata') parts.push('duration from task metadata');
  else if (keys.duration_seconds) parts.push(`duration from ${durationSource}`);
  else parts.push(`duration unresolved${durationError ? ` (${durationError})` : ''}`);
  const missing = missingFields(keys);
  if (missing.length) parts.push(`missing: ${missing.join(', ')}`);
  return parts.join('; ');
}

export async function readPipelineRecord(root, taskId) {
  const file = path.join(root, 'research', 'items', taskId, 'pipeline.json');
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function writePipelineRecord(root, taskId, record) {
  const dir = path.join(root, 'research', 'items', taskId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'pipeline.json');
  const temp = path.join(dir, `.pipeline.json.${process.pid}.${Date.now()}.tmp`);
  await fs.writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await fs.rename(temp, file);
}

export async function loadResearchIndex(root, taskId) {
  const file = path.join(root, 'research', 'items', taskId, 'index.json');
  try {
    const index = JSON.parse(await fs.readFile(file, 'utf8'));
    const refs = [];
    for (const item of index.evidence || []) if (item?.path) refs.push(item.path);
    for (const item of index.summary_refs || []) if (typeof item === 'string') refs.push(item);
    return { index, refs: unique(refs), ref: path.relative(root, file).replace(/\\/g, '/') };
  } catch (error) {
    if (error.code === 'ENOENT') return { index: null, refs: [], ref: null };
    throw error;
  }
}

export function buildPipelineRecord(task, {
  keys,
  existing = null,
  index = null,
  indexRef = null,
  evidenceRefs = [],
  durationSource = 'unavailable',
  durationError = null,
  catalogScenes = null,
  now = new Date().toISOString()
}) {
  const stage = existing?.stage && existing.stage !== STAGES.INTAKE
    ? existing.stage : stageFor(keys);
  const reason = stageReason(keys, { durationSource, durationError });
  const profile = {
    status: stage === STAGES.INTAKE ? 'partial' : 'complete',
    duration_source: durationSource,
    duration_error: durationError,
    task_status: task.status ?? null,
    task_revision: task.revision ?? null,
    index_ref: indexRef,
    evidence_refs: unique([...(task.evidence_refs || []), ...evidenceRefs]),
    catalog_scenes: catalogScenes
  };
  const candidateRecord = existing ? {
    ...existing,
    schema_version: PIPELINE_SCHEMA_VERSION,
    task_id: task.task_id,
    stage,
    stage_reason: reason,
    keys,
    missing_fields: missingFields(keys),
    profile,
    source: {
      task_ref: `state/tasks/${task.task_id}.json`,
      filename: task.metadata?.name || null,
      status: task.status ?? null,
      updated_at: task.updated_at || null
    },
    updated_at_utc: existing.updated_at_utc
  } : {
    schema_version: PIPELINE_SCHEMA_VERSION,
    task_id: task.task_id,
    revision: 0,
    stage,
    stage_reason: reason,
    keys,
    missing_fields: missingFields(keys),
    profile,
    candidates: [],
    weak_leads: [],
    attempts: [],
    next_routes: [],
    decision: null,
    source: {
      task_ref: `state/tasks/${task.task_id}.json`,
      filename: task.metadata?.name || null,
      status: task.status ?? null,
      updated_at: task.updated_at || null
    },
    created_at_utc: now,
    updated_at_utc: now
  };

  const comparable = value => JSON.stringify({
    stage: value.stage,
    stage_reason: value.stage_reason,
    keys: value.keys,
    missing_fields: value.missing_fields,
    profile: { ...value.profile, task_revision: undefined },
    source: value.source
  });
  const changed = !existing || comparable(candidateRecord) !== comparable({
    ...existing,
    profile: existing.profile || {}
  });
  if (changed) {
    candidateRecord.revision = existing ? (existing.revision || 0) + 1 : 0;
    candidateRecord.updated_at_utc = now;
  }
  return { record: candidateRecord, changed };
}

export async function listTaskRecords(root, { statuses = NONTERMINAL_STATUSES, taskIds = null } = {}) {
  const dir = path.join(root, 'state', 'tasks');
  const names = await fs.readdir(dir);
  const wanted = taskIds ? new Set(taskIds) : null;
  const tasks = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const task = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
    if (wanted && !wanted.has(task.task_id)) continue;
    if (!wanted && !statuses.has(task.status)) continue;
    tasks.push(task);
  }
  tasks.sort((left, right) => left.task_id.localeCompare(right.task_id));
  return tasks;
}

/**
 * Build a lightweight vocabulary from local catalogs. Catalog files are
 * offline evidence; this function does not fetch anything.
 */
export async function loadCatalogKeyContext(root) {
  const dir = path.join(root, 'research', 'catalogs');
  let names = [];
  try { names = (await fs.readdir(dir)).filter(name => name.endsWith('.json')); }
  catch (error) { if (error.code === 'ENOENT') return emptyCatalogContext(); throw error; }
  const modelCounts = new Map();
  const modelNames = new Map();
  const seriesNames = new Map();
  let catalogScenes = 0;
  const catalogFiles = [];
  for (const name of names.sort()) {
    if (name.startsWith('matches-') || /^pervcity-\d+\.json$/i.test(name)) continue;
    let catalog;
    try { catalog = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')); }
    catch { continue; }
    const scenes = Array.isArray(catalog.scenes) ? catalog.scenes : [];
    catalogFiles.push(name);
    catalogScenes += scenes.length;
    for (const scene of scenes) {
      for (const model of [...(scene.models || []), ...(scene.all_actors || [])]) {
        const canonical = String(model || '').trim();
        const key = normalizeText(canonical);
        if (!key) continue;
        modelCounts.set(key, (modelCounts.get(key) || 0) + 1);
        if (!modelNames.has(key) || canonical.length < modelNames.get(key).length) modelNames.set(key, canonical);
      }
      for (const series of [scene.series]) {
        const canonical = String(series || '').trim();
        const key = normalizeText(canonical);
        if (key && !seriesNames.has(key)) seriesNames.set(key, canonical);
      }
    }
  }
  const genericModels = new Set(GENERIC_MODELS);
  for (const [key, count] of modelCounts) {
    if (catalogScenes && count / catalogScenes > 0.08) genericModels.add(key);
  }
  return { modelIndex: modelNames, seriesIndex: seriesNames, genericModels, modelCounts, catalogScenes, catalogFiles };
}

function emptyCatalogContext() {
  return { modelIndex: new Map(), seriesIndex: new Map(), genericModels: new Set(GENERIC_MODELS),
    modelCounts: new Map(), catalogScenes: 0, catalogFiles: [] };
}

export class CloudDurationResolver {
  constructor({ bin = process.env.PIKPAK_BIN || 'pikpak', timeoutMs = 30000, maxPages = 200 } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.maxPages = maxPages;
    this.folderCache = new Map();
    this.getCache = new Map();
  }

  async resolve(task) {
    const members = task.members || [];
    const errors = [];
    for (const member of members) {
      const fileId = member?.file_id;
      if (!fileId || !FILE_ID.test(fileId)) continue;
      const info = await this.getFile(fileId).catch(error => {
        errors.push(`${fileId}: ${error.message}`);
        return null;
      });
      if (!info) continue;
      if (info.duration) {
        return { duration: info.duration, source: 'pikpak_get', file_id: fileId,
          parent_id: info.parent_id || null, error: null };
      }
      if (info.parent_id) {
        const durations = await this.folderDurations(info.parent_id).catch(error => {
          errors.push(`${info.parent_id}: ${error.message}`);
          return new Map();
        });
        if (durations.has(fileId)) {
          return { duration: durations.get(fileId), source: 'pikpak_ls_parent', file_id: fileId,
            parent_id: info.parent_id, error: null };
        }
      }
    }
    return { duration: null, source: 'unavailable', file_id: null, parent_id: null,
      error: errors.length ? errors.join('; ').slice(0, 500) : 'no duration in pikpak get or parent listing' };
  }

  async getFile(fileId) {
    if (this.getCache.has(fileId)) return this.getCache.get(fileId);
    const promise = (async () => {
      const { stdout } = await this.run(['get', fileId, '--raw', '-F', 'json']);
      const data = JSON.parse(stdout);
      return {
        parent_id: data.parent_id || null,
        duration: parseDuration(data.params?.duration)
      };
    })();
    this.getCache.set(fileId, promise);
    return promise;
  }

  async folderDurations(parentId) {
    if (!FILE_ID.test(parentId)) throw new Error('invalid parent id');
    if (this.folderCache.has(parentId)) return this.folderCache.get(parentId);
    const promise = (async () => {
      const durations = new Map();
      let token = null;
      for (let page = 0; page < this.maxPages; page++) {
        const args = ['ls', parentId, '--raw', '-F', 'json', '-l', '100'];
        if (token) args.push('--token', token);
        const { stdout } = await this.run(args);
        const data = JSON.parse(stdout);
        for (const file of data.files || []) {
          const duration = parseDuration(file.params?.duration);
          if (duration) durations.set(file.id, duration);
        }
        token = data.next_page_token || null;
        if (!token) break;
      }
      return durations;
    })();
    this.folderCache.set(parentId, promise);
    return promise;
  }

  async run(args) {
    const options = { timeout: this.timeoutMs, maxBuffer: MAX_VIDEO_BYTES, windowsHide: true };
    try {
      return await execFileAsync(this.bin, args, options);
    } catch (error) {
      if (error.code === 'ENOENT' && process.platform === 'win32') {
        return execFileAsync(this.bin, args, { ...options, shell: true });
      }
      throw error;
    }
  }
}

export async function profileTasks(root, tasks, {
  resolveDuration = true,
  resolver = null,
  durationTimeoutMs = 30000,
  context = null,
  catalogKeys = true,
  dryRun = false,
  now = new Date().toISOString()
} = {}) {
  const keyContext = context || (catalogKeys ? await loadCatalogKeyContext(root) : emptyCatalogContext());
  const durationResolver = resolver || (resolveDuration ? new CloudDurationResolver({ timeoutMs: durationTimeoutMs }) : null);
  const results = [];
  for (const task of tasks) {
    const existing = await readPipelineRecord(root, task.task_id);
    const index = await loadResearchIndex(root, task.task_id);
    let duration = parseDuration(task.metadata?.duration_seconds);
    let durationSource = duration ? 'task.metadata' : null;
    let durationError = null;
    if (!duration && !durationResolver && existing?.keys?.duration_seconds
      && existing?.profile?.duration_source && existing.profile.duration_source !== 'unavailable') {
      duration = parseDuration(existing.keys.duration_seconds);
      durationSource = existing.profile.duration_source;
      durationError = existing.profile.duration_error || null;
    }
    if (!duration && !durationResolver && existing?.profile?.duration_source === 'unavailable'
      && existing?.profile?.duration_error) {
      durationError = existing.profile.duration_error;
    }
    if (!duration && durationResolver) {
      const resolved = await durationResolver.resolve(task);
      duration = resolved.duration || null;
      durationSource = resolved.source;
      durationError = resolved.error || null;
    }
    if (!duration) {
      durationSource = 'unavailable';
      durationError = durationError || (durationResolver ? 'unreadable' : 'not_queried');
    }
    const keys = extractKeys(task, keyContext);
    keys.duration_seconds = duration;
    const { record, changed } = buildPipelineRecord(task, {
      keys, existing, index: index.index, indexRef: index.ref,
      evidenceRefs: index.refs, durationSource, durationError,
      catalogScenes: keyContext.catalogScenes, now
    });
    if (changed && !dryRun) await writePipelineRecord(root, task.task_id, record);
    results.push({
      task_id: task.task_id,
      changed,
      written: changed && !dryRun,
      stage: record.stage,
      profile_status: record.profile.status,
      duration_source: record.profile.duration_source,
      duration_error: record.profile.duration_error,
      missing_fields: record.missing_fields,
      keys: {
        performers: record.keys.performers,
        titles: record.keys.titles,
        product_codes: record.keys.product_codes,
        accounts: record.keys.accounts
      }
    });
  }
  return summarizeProfile(results, keyContext);
}

export function summarizeProfile(results, context = {}) {
  const stages = {};
  const durationSources = {};
  const missing = {};
  for (const result of results) {
    stages[result.stage] = (stages[result.stage] || 0) + 1;
    durationSources[result.duration_source] = (durationSources[result.duration_source] || 0) + 1;
    for (const field of result.missing_fields) missing[field] = (missing[field] || 0) + 1;
  }
  return {
    tasks: results.length,
    written: results.filter(result => result.written).length,
    unchanged: results.filter(result => !result.changed).length,
    partial: results.filter(result => result.profile_status === 'partial').length,
    duration_resolved: results.filter(result => result.duration_source !== 'unavailable').length,
    duration_unavailable: results.filter(result => result.duration_source === 'unavailable').length,
    stages,
    duration_sources: durationSources,
    missing_fields: missing,
    catalog_scenes: context.catalogScenes ?? null,
    catalog_files: context.catalogFiles ?? null,
    results
  };
}
