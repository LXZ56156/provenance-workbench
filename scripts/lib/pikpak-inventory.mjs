import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_ROOT_EXCLUSIONS = ['iPhone', '种子', 'Pack From Shared', 'Hegre', 'Hegre-Art.com', "⚪'s games"];
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const fail = code => Object.assign(new Error(code), { code });
const errorCodes = new Set(['UNAUTHENTICATED', 'UNAUTHORIZED', 'TOKEN_EXPIRED', 'TOKEN_REFRESH_FAILED', 'ACCESS_DENIED', 'FILE_NOT_FOUND', 'INVALID_FILE_ID', 'INVALID_PARENT_ID', 'CREDENTIALS_ERROR', 'TIMEOUT', 'REQUEST_FAILED', 'NETWORK_ERROR', 'SERVICE_UNAVAILABLE', 'COMMAND_FAILED', 'FILESYSTEM_ERROR']);
const internalCodes = new Set(['INVALID_RESPONSE', 'INVALID_FILE', 'DUPLICATE_ID', 'PARENT_MISMATCH', 'CURSOR_CYCLE', 'INVALID_CACHED_PAGE']);
const safeError = error => {
  const code = typeof error?.code === 'string' ? error.code.toUpperCase() : '';
  return errorCodes.has(code) || internalCodes.has(code) ? code : 'LIST_FAILED';
};
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const scalar = x => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x));

// Raw --raw metadata only. Never copy arbitrary keys, URLs, error text or nested objects.
export function sanitizeFile(file, parentId = file?.parent_id) {
  if (!object(file) || typeof file.id !== 'string' || !file.id || typeof file.name !== 'string' || !['drive#file', 'drive#folder'].includes(file.kind)) throw fail('INVALID_FILE');
  if (typeof parentId !== 'string' || file.parent_id !== parentId) throw fail('PARENT_MISMATCH');
  const out = { id: file.id, parent_id: file.parent_id, name: file.name, kind: file.kind };
  if (file.size !== undefined) {
    if (!(typeof file.size === 'string' && /^\d+$/.test(file.size)) && !(Number.isSafeInteger(file.size) && file.size >= 0)) throw fail('INVALID_FILE');
    out.size = String(file.size); // Preserve exact raw bytes; never parse formatted size.
  }
  if (file.hash !== undefined) {
    if (typeof file.hash !== 'string' || (file.hash !== '' && !/^[a-fA-F0-9]{40}$/.test(file.hash))) throw fail('INVALID_FILE');
    out.hash = file.hash;
  }
  for (const key of ['created_time', 'modified_time', 'user_modified_time']) {
    if (file[key] !== undefined) {
      if (typeof file[key] !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(file[key])) throw fail('INVALID_FILE');
      out[key] = file[key];
    }
  }
  if (file.mime_type !== undefined) {
    if (typeof file.mime_type !== 'string' || (file.mime_type !== '' && !/^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w.-]+=(?:[\w.+-]+|"[^"\r\n]*"))*$/.test(file.mime_type))) throw fail('INVALID_FILE');
    out.mime_type = file.mime_type;
  }
  for (const key of ['phase']) {
    if (file[key] !== undefined) {
      if (typeof file[key] !== 'string' || !/^[\w.+/#-]*$/.test(file[key])) throw fail('INVALID_FILE');
      out[key] = file[key];
    }
  }
  if (object(file.params)) {
    const params = {};
    for (const key of ['duration', 'width', 'height']) {
      if (file.params[key] !== undefined) {
        if (!scalar(file.params[key]) || !/^\d+(?:\.\d+)?$/.test(String(file.params[key]))) throw fail('INVALID_FILE');
        params[key] = file.params[key];
      }
    }
    if (file.params.task_id !== undefined) {
      if (typeof file.params.task_id !== 'string' || !/^[\w-]*$/.test(file.params.task_id)) throw fail('INVALID_FILE');
      params.task_id = file.params.task_id;
    }
    if (Object.keys(params).length) out.params = params;
  }
  if (object(file.audit) && file.audit.status !== undefined) {
    if (typeof file.audit.status !== 'string' || !/^[\w-]*$/.test(file.audit.status)) throw fail('INVALID_FILE');
    out.audit = { status: file.audit.status };
  }
  return out;
}

async function read(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw fail('INVALID_CHECKPOINT'); }
}
async function atomic(file, value) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx');
  try { await handle.writeFile(json(value)); await handle.sync(); } finally { await handle.close(); }
  try { await fs.rename(temp, file); } finally { await fs.rm(temp, { force: true }); }
}
const pageRef = (parentId, token) => `pages/${sha(JSON.stringify([parentId, token]))}.json`;
const directory = (parentId, name = '', excluded = false) => ({ parent_id: parentId, name, cursor: '', started_at_utc: null, ended_at_utc: null, page_refs: [], seen_tokens: [], complete: false, excluded, failure_code: null });

function validatePage(page, parentId, token, seenIds, seenTokens) {
  if (!object(page) || !Array.isArray(page.files) || !(page.next_page_token === undefined || page.next_page_token === null || typeof page.next_page_token === 'string')) throw fail('INVALID_RESPONSE');
  const next = page.next_page_token || '';
  if (next && (next === token || seenTokens.has(next))) throw fail('CURSOR_CYCLE');
  const files = page.files.map(file => sanitizeFile(file, parentId));
  const current = new Set();
  for (const file of files) {
    if (seenIds.has(file.id) || current.has(file.id)) throw fail('DUPLICATE_ID');
    current.add(file.id);
  }
  return { files, next_page_token: next };
}

function summarize(cp, scanDir, pagesProcessed, apiCalls, pageAttempts, startedMs) {
  const directories = Object.values(cp.directories);
  const pending = directories.filter(d => !d.complete && !d.excluded);
  return { scan_dir: scanDir, checkpoint_ref: 'checkpoint.json', complete: pending.length === 0,
    scope: cp.options.recursive ? 'recursive_nonexcluded' : 'single_directory',
    started_at_utc: cp.started_at_utc, updated_at_utc: cp.updated_at_utc,
    counts: { pages: cp.page_count, objects: cp.object_count, files: cp.file_count, folders: cp.folder_count,
      directories: directories.length, completed_directories: directories.filter(d => d.complete).length,
      excluded_directories: directories.filter(d => d.excluded).length, pending_directories: pending.length },
    pages_processed_this_call: pagesProcessed, page_attempts_this_call: pageAttempts, api_calls_this_call: apiCalls,
    elapsed_ms_this_call: Date.now() - startedMs,
    directories: directories.map(d => ({ parent_id: d.parent_id, complete: d.complete, excluded: d.excluded,
      pages: d.page_refs.length, cursor: d.cursor, started_at_utc: d.started_at_utc, ended_at_utc: d.ended_at_utc,
      failure_code: d.failure_code })),
    failures: pending.filter(d => d.failure_code).map(d => ({ parent_id: d.parent_id, code: d.failure_code })) };
}

/**
 * listPage(parentId, token, limit) must return one parsed raw `ls` response.
 * A scanDir describes one fixed listing scope; use a NEW scanDir for a fresh live inventory.
 * maxPages limits page processing in this call (including replay of an uncheckpointed page).
 * onPageSaved is an optional observer, called with only a safe page ref before checkpointing.
 * Active or unknown abandoned locks are never deleted automatically.
 */
export async function scanInventory({ scanDir, listPage, rootId = '', recursive = false, limit = 500, maxPages = Infinity, excludedRootNames = DEFAULT_ROOT_EXCLUSIONS, onPageSaved } = {}) {
  const startedMs = Date.now();
  if (typeof scanDir !== 'string' || !scanDir || typeof listPage !== 'function' || typeof rootId !== 'string' || typeof recursive !== 'boolean' || !Number.isSafeInteger(limit) || limit < 10 || limit > 1000 || !(maxPages === Infinity || Number.isSafeInteger(maxPages) && maxPages >= 0) || !Array.isArray(excludedRootNames) || !excludedRootNames.every(x => typeof x === 'string')) throw fail('INVALID_OPTIONS');
  scanDir = path.resolve(scanDir);
  await fs.mkdir(scanDir, { recursive: true });
  const lock = path.join(scanDir, '.scan-lock');
  try { await fs.mkdir(lock); } catch (error) { if (error.code === 'EEXIST') throw fail('SCAN_LOCK_BUSY'); throw fail('FILESYSTEM_ERROR'); }
  try {
    await fs.writeFile(path.join(lock, 'owner.json'), json({ pid: process.pid, token: crypto.randomUUID(), created_at_utc: now() }), { flag: 'wx' });
    const options = { rootId, recursive, limit, excludedRootNames: [...new Set(excludedRootNames)].sort() };
    const checkpoint = path.join(scanDir, 'checkpoint.json');
    let cp = await read(checkpoint);
    if (cp && (cp.version !== 1 || JSON.stringify(cp.options) !== JSON.stringify(options) || !object(cp.directories))) throw fail('SCAN_OPTIONS_MISMATCH');
    if (!cp) {
      // Never attach old orphan pages from an unrecognized scan to a new inventory.
      const entries = (await fs.readdir(scanDir)).filter(name => name !== '.scan-lock');
      if (entries.length) throw fail('SCAN_DIR_NOT_EMPTY');
      await fs.mkdir(path.join(scanDir, 'pages'));
      cp = { version: 1, options, started_at_utc: now(), updated_at_utc: now(), page_count: 0, object_count: 0, file_count: 0, folder_count: 0, directories: { [rootId]: directory(rootId) } };
      await atomic(checkpoint, cp);
    }
    const seenIds = new Set(rootId ? [rootId] : []);
    // IDs/metadata remain in immutable pages, not repeated in every checkpoint.
    for (const dir of Object.values(cp.directories)) {
      if (!Array.isArray(dir.page_refs) || !Array.isArray(dir.seen_tokens) || dir.page_refs.length !== dir.seen_tokens.length) throw fail('INVALID_CHECKPOINT');
      let expectedToken = '';
      for (let i = 0; i < dir.page_refs.length; i++) {
        const token = dir.seen_tokens[i];
        if (token !== expectedToken || dir.page_refs[i] !== pageRef(dir.parent_id, token)) throw fail('INVALID_CHECKPOINT');
        const page = await read(path.join(scanDir, dir.page_refs[i]));
        if (!page || page.parent_id !== dir.parent_id || page.request_token !== token || !Array.isArray(page.files) || typeof page.next_page_token !== 'string') throw fail('INVALID_CHECKPOINT');
        expectedToken = page.next_page_token;
        if (expectedToken && dir.seen_tokens.slice(0, i + 1).includes(expectedToken)) throw fail('INVALID_CHECKPOINT');
        for (const file of page.files) {
          sanitizeFile(file, dir.parent_id);
          if (seenIds.has(file.id)) throw fail('INVALID_CHECKPOINT');
          seenIds.add(file.id);
        }
      }
      if (dir.cursor !== expectedToken || dir.complete !== (dir.page_refs.length > 0 && expectedToken === '')) throw fail('INVALID_CHECKPOINT');
    }
    let pagesProcessed = 0, apiCalls = 0, pageAttempts = 0;
    const attemptedDirectories = new Set();
    while (pageAttempts < maxPages) {
      const dir = Object.values(cp.directories).find(d => !d.complete && !d.excluded && !attemptedDirectories.has(d.parent_id));
      if (!dir) break;
      if (!dir.started_at_utc) { dir.started_at_utc = now(); cp.updated_at_utc = now(); await atomic(checkpoint, cp); }
      pageAttempts++;
      const token = dir.cursor;
      const ref = pageRef(dir.parent_id, token);
      let saved;
      try {
        const existing = await read(path.join(scanDir, ref));
        if (existing) {
          if (existing.version !== 1 || existing.parent_id !== dir.parent_id || existing.request_token !== token || typeof existing.read_at_utc !== 'string') throw fail('INVALID_CACHED_PAGE');
          saved = { ...existing, ...validatePage(existing, dir.parent_id, token, seenIds, new Set(dir.seen_tokens)) };
        } else {
          apiCalls++;
          const fetchStartedMs = Date.now();
          const raw = await listPage(dir.parent_id, token, limit);
          saved = { version: 1, parent_id: dir.parent_id, request_token: token, read_at_utc: now(), fetch_wall_time_ms: Date.now() - fetchStartedMs, ...validatePage(raw, dir.parent_id, token, seenIds, new Set(dir.seen_tokens)) };
          await atomic(path.join(scanDir, ref), saved);
        }
      } catch (error) {
        dir.failure_code = safeError(error);
        attemptedDirectories.add(dir.parent_id); // One failed request per directory per invocation.
        cp.updated_at_utc = now();
        await atomic(checkpoint, cp);
        continue;
      }
      if (onPageSaved) await onPageSaved({ ref });
      for (const file of saved.files) {
        seenIds.add(file.id);
        if (file.kind === 'drive#folder') {
          cp.folder_count++;
          if (recursive) {
            const excluded = dir.parent_id === '' && options.excludedRootNames.includes(file.name);
            Object.defineProperty(cp.directories, file.id, { value: directory(file.id, file.name, excluded), enumerable: true, writable: true, configurable: true });
          }
        } else cp.file_count++;
      }
      dir.page_refs.push(ref);
      dir.seen_tokens.push(token);
      dir.cursor = saved.next_page_token;
      dir.failure_code = null;
      dir.complete = !dir.cursor;
      if (dir.complete) dir.ended_at_utc = now();
      cp.page_count++;
      cp.object_count += saved.files.length;
      cp.updated_at_utc = now();
      await atomic(checkpoint, cp); // Page refs, cursor and child frontier advance together.
      pagesProcessed++;
    }
    return summarize(cp, scanDir, pagesProcessed, apiCalls, pageAttempts, startedMs);
  } finally {
    await fs.rm(path.join(lock, 'owner.json'), { force: true });
    await fs.rmdir(lock); // Only this invocation's exclusively acquired lock.
  }
}
