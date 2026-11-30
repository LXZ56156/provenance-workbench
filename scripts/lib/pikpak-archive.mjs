import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { readCli, cliPath } from './pikpak-cli.mjs';

const json = x => `${JSON.stringify(x, null, 2)}\n`;
const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
const digest = x => crypto.createHash('sha256').update(JSON.stringify(canonical(x))).digest('hex');
const fail = code => { const e = new Error(code); e.code = code; throw e; };
const safeCodes = new Set(['TIMEOUT', 'CLI_FAILED', 'INVALID_JSON', 'ACCESS_DENIED', 'UNAUTHENTICATED', 'UNAUTHORIZED', 'TOKEN_EXPIRED', 'NETWORK_ERROR', 'REQUEST_FAILED', 'FILE_NOT_FOUND', 'INVALID_ARGUMENT']);
const errorCode = e => safeCodes.has(e?.code) ? e.code : 'BACKEND_FAILED';
const ident = (x, empty = false) => typeof x === 'string' && ((empty && x === '') || /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(x)) ? x : fail('INVALID_IDENTIFIER');
const runIdent = x => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(x) && !x.includes('..') ? x : fail('INVALID_IDENTIFIER');
const hash = x => typeof x === 'string' && /^[A-Fa-f0-9]{40}$/.test(x) ? x.toUpperCase() : fail('INVALID_SHA1');
const bytes = x => /^(0|[1-9][0-9]*)$/.test(String(x)) ? String(x) : fail('INVALID_BYTE_SIZE');
const filename = (x, target = false) => typeof x === 'string' && x.length > 0 && !/[\x00-\x1f]/.test(x) && (!target || (!/[<>:"/\\|?*]/.test(x) && !/[. ]$/.test(x))) ? x : fail('INVALID_NAME');

// Whitelist every persisted field; raw CLI responses/errors remain in memory.
export function archiveMetadata(raw) {
  const f = raw?.file || raw;
  const value = { id: ident(f?.id), parent_id: ident(f?.parent_id, true), name: filename(f?.name), sha1: hash(f?.sha1 || f?.hash), size: bytes(f?.size) };
  for (const key of ['duration', 'width', 'height']) {
    const n = f?.params?.[key] ?? f?.[key];
    if (n !== undefined && /^\d+(\.\d+)?$/.test(String(n))) value[key] = String(n);
  }
  return value;
}

export function normalizeArchiveManifest(input) {
  if (input?.version !== 1 || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0) fail('INVALID_MANIFEST');
  const lease = input.lease;
  let normalizedLease;
  if (lease?.mode === 'claim') normalizedLease = { mode: 'claim', worker_id: runIdent(lease.worker_id), claim_token: runIdent(lease.claim_token) };
  else if (lease?.mode === 'unclaimed' && lease.reason === 'archive_finalization') normalizedLease = { mode: 'unclaimed', reason: 'archive_finalization' };
  else fail('EXPLICIT_LEASE_MODE_REQUIRED');
  if (!Array.isArray(input.files) || !input.files.length) fail('EMPTY_MANIFEST');
  const files = input.files.map(f => ({ original: archiveMetadata(f.original), target: { parent_id: ident(f.target?.parent_id, true), name: filename(f.target?.name, true) } }));
  if (new Set(files.map(f => f.original.id)).size !== files.length) fail('DUPLICATE_FILE_ID');
  if (new Set(files.map(f => f.original.sha1)).size !== 1) fail('MULTIPLE_SHA_GROUPS');
  return { version: 1, task_id: runIdent(input.task_id), expected_revision: input.expected_revision, run_id: runIdent(input.run_id), idempotency_key: runIdent(input.idempotency_key), lease: normalizedLease, files };
}

export function archiveActions(manifest) {
  const actions = [];
  for (const f of manifest.files) {
    let before = { ...f.original };
    if (before.name !== f.target.name) {
      const after = { ...before, name: f.target.name };
      actions.push({ kind: 'rename', id: before.id, before, after, inverse: { kind: 'rename', id: before.id, name: before.name } });
      before = after;
    }
    if (before.parent_id !== f.target.parent_id) {
      const after = { ...before, parent_id: f.target.parent_id };
      actions.push({ kind: 'move', id: before.id, before, after, inverse: { kind: 'move', id: before.id, parent_id: before.parent_id } });
    }
  }
  return actions;
}

// This narrow write transport has no delete/copy/mkdir/media/auth commands.
// Merely constructing the backend never invokes it or changes authorization.
export function writeArchiveCli(args, { executable = cliPath, timeout = 30000 } = {}) {
  if (!Array.isArray(args) || !['rename', 'mv'].includes(args[0]) || args.length !== 5 || args[3] !== '-F' || args[4] !== 'json') fail('UNSUPPORTED_WRITE_COMMAND');
  ident(args[1]);
  if (args[0] === 'mv') {
    ident(args[2], true);
  } else filename(args[2], true);
  return new Promise((resolve, reject) => {
    execFile(executable, args, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' } }, (error, stdout, stderr) => {
      if (error) {
        let code = error.killed ? 'TIMEOUT' : 'CLI_FAILED';
        try { const candidate = JSON.parse(stderr).error?.code; if (safeCodes.has(candidate)) code = candidate; } catch {}
        const failure = new Error(code); failure.code = code; reject(failure); return;
      }
      // A mutation may have succeeded despite missing/invalid stdout. Verification,
      // rather than response parsing, decides whether the action completed.
      resolve();
    });
  });
}

export function createArchiveBackend({ cliRead = readCli, cliWrite = writeArchiveCli } = {}) {
  return {
    capabilities: { move_to_root: true },
    get: id => cliRead(['get', id, '--raw', '-F', 'json']),
    list: (parent, token = '') => cliRead(['ls', '--raw', '-F', 'json', '-l', '500', ...(parent ? ['-p', parent] : []), ...(token ? ['-t', token] : [])]),
    rename: (id, name) => cliWrite(['rename', id, name, '-F', 'json']),
    move: (id, parent) => cliWrite(['mv', id, parent, '-F', 'json'])
  };
}

const same = (a, b) => ['id', 'parent_id', 'name', 'sha1', 'size', 'duration', 'width', 'height'].every(k => b[k] === undefined || a[k] === b[k]);
const sameContent = (a, b) => ['id', 'sha1', 'size', 'duration', 'width', 'height'].every(k => b[k] === undefined || a[k] === b[k]);

async function listing(backend, parent) {
  const files = [], tokens = new Set(), ids = new Set();
  let token = '';
  do {
    const result = await backend.list(parent, token);
    if (!Array.isArray(result?.files)) fail('INVALID_LIST_RESPONSE');
    for (const raw of result.files) {
      // Directory entries often have no SHA; only ID/name/parent are needed for conflicts.
      const f = { id: ident(raw.id), parent_id: ident(raw.parent_id, true), name: filename(raw.name) };
      if (f.parent_id !== parent || ids.has(f.id)) fail('LISTING_INCONSISTENT');
      ids.add(f.id); files.push(f);
    }
    token = result.next_page_token ?? '';
    if (typeof token !== 'string' || (token && tokens.has(token))) fail('PAGINATION_INVALID');
    if (token) tokens.add(token);
  } while (token);
  return { parent_id: parent, files, read_at_utc: new Date().toISOString(), pagination_complete: true };
}

async function guard(store, manifest) {
  await store.refreshPhase();
  const task = await store.task(manifest.task_id);
  if (!store.phaseAllows(task)) fail('ARCHIVE_PHASE_BLOCKED');
  if (task.revision !== manifest.expected_revision) fail('ARCHIVE_REVISION_CONFLICT');
  if (hash(task.sha1) !== manifest.files[0].original.sha1) fail('TASK_SHA_MISMATCH');
  const memberIds = new Set((task.members || []).map(m => m.file_id));
  if (manifest.files.some(f => !memberIds.has(f.original.id))) fail('TASK_MEMBER_MISMATCH');
  if (['complete', 'done', 'archived', 'cancelled'].includes(task.status)) fail('TASK_TERMINAL');
  if (manifest.lease.mode === 'unclaimed') {
    // Expired leases still require explicit release/reassignment via workflow,
    // rather than silently converting them into an unclaimed archive transaction.
    if (task.claim) fail('UNCLAIMED_MODE_HAS_LEASE');
  } else {
    const claim = task.claim;
    if (!claim || claim.worker_id !== manifest.lease.worker_id || claim.token !== manifest.lease.claim_token || claim.run_id !== manifest.run_id) fail('ARCHIVE_LEASE_MISMATCH');
    if (!Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) fail('ARCHIVE_LEASE_EXPIRED');
  }
  return task;
}

async function guardedWrite(store, manifest, backend) {
  const task = await guard(store, manifest);
  if (/^(TW|TWITTER)$/.test(String(task.source_group || '').toUpperCase())) {
    for (const parent of new Set(manifest.files.map(f => f.target.parent_id))) {
      if (!parent) fail('TWITTER_TARGET_SCOPE_MISMATCH');
      const result = await backend.get(parent), folder = result?.file || result;
      if (folder.name !== 'found' || !folder.parent_id) fail('TWITTER_TARGET_SCOPE_MISMATCH');
      const ancestorResult = await backend.get(folder.parent_id), ancestor = ancestorResult?.file || ancestorResult;
      if (ancestor.name !== 'My Twitter' || ancestor.parent_id !== '') fail('TWITTER_TARGET_SCOPE_MISMATCH');
    }
  }
}

async function observe(backend, manifest, actions) {
  const current = new Map(), directories = new Map();
  for (const f of manifest.files) {
    const value = archiveMetadata(await backend.get(f.original.id));
    if (!sameContent(value, f.original)) fail('FILE_CONTENT_CONFLICT');
    current.set(value.id, value);
  }
  for (const parent of new Set(manifest.files.flatMap(f => [f.original.parent_id, f.target.parent_id]))) {
    if (parent) {
      const folder = (await backend.get(parent));
      const raw = folder?.file || folder;
      if (raw?.id !== parent || !['drive#folder', 'folder'].includes(raw.kind ?? raw.type)) fail('TARGET_OR_SOURCE_NOT_FOLDER');
    }
    directories.set(parent, await listing(backend, parent));
  }
  for (const f of manifest.files) {
    const actual = current.get(f.original.id);
    const own = actions.filter(a => a.id === actual.id);
    const states = [f.original, ...own.map(a => a.after)];
    const position = states.findLastIndex(s => same(actual, s));
    if (position < 0) fail('FILE_LOCATION_CONFLICT');
    const ownDirectory = directories.get(actual.parent_id);
    if (!ownDirectory || ownDirectory.files.filter(x => x.id === actual.id && x.name === actual.name).length !== 1) fail('GET_LIST_MISMATCH');
    for (const dir of directories.values()) if (dir.parent_id !== actual.parent_id && dir.files.some(x => x.id === actual.id)) fail('SOURCE_ID_STILL_PRESENT');
    const slots = [f.target, ...own.map(a => a.after)];
    for (const slot of slots) if (directories.get(slot.parent_id).files.some(x => x.id !== actual.id && x.name === slot.name)) fail('TARGET_NAME_CONFLICT');
    // Reject collisions within the manifest even if both slots are currently empty.
    for (const other of manifest.files) if (other.original.id !== actual.id && slots.some(s => s.parent_id === other.target.parent_id && s.name === other.target.name)) fail('MANIFEST_TARGET_CONFLICT');
  }
  return { current, directories };
}

// All writes (including run journals) share the existing coordinator lock.
// This module deliberately never commits central task/index/CSV changes.
export async function executeArchive(store, input, { backend = createArchiveBackend(), coordinator = false, afterIntent, afterVerified } = {}) {
  if (coordinator !== true) fail('COORDINATOR_REQUIRED');
  const manifest = normalizeArchiveManifest(input), manifestHash = digest(manifest), planned = archiveActions(manifest);
  if (backend.capabilities?.move_to_root === false && planned.some(a => a.kind === 'move' && (a.after.parent_id === '' || a.before.parent_id === ''))) fail('CLI_ROOT_MOVE_UNSUPPORTED');
  const file = await store.safe(path.join(store.paths.runs, manifest.run_id, 'cloud-archive', `${manifest.idempotency_key}.json`));
  return store.locked(async () => {
    const existing = await store.bytes(file);
    let txn = existing ? JSON.parse(existing) : null;
    if (txn && (txn.manifest_hash !== manifestHash || digest(txn.manifest) !== manifestHash || digest(txn.actions.map(({ state, intent_at_utc, verified_at_utc, result, error_code, ...a }) => a)) !== digest(planned))) fail('ARCHIVE_IDEMPOTENCY_CONFLICT');
    const save = async () => { txn.updated_at_utc = new Date().toISOString(); await store.atomic(file, json(txn)); };
    const freshTransaction = !txn;
    if (!txn) {
      await guardedWrite(store, manifest, backend);
      txn = { version: 1, manifest_hash: manifestHash, manifest, state: 'prepared', created_at_utc: new Date().toISOString(), actions: planned.map(a => ({ ...a, state: 'pending' })) };
      await save();
    }
    let lastObservation;
    let firstObservation = true;
    const reconcile = async () => {
      const observation = await observe(backend, manifest, planned);
      if (freshTransaction && firstObservation && manifest.files.some(f => !same(observation.current.get(f.original.id), f.original))) fail('NEW_TRANSACTION_SOURCE_CHANGED');
      firstObservation = false;
      for (const f of manifest.files) {
        const steps = txn.actions.filter(a => a.id === f.original.id);
        const value = observation.current.get(f.original.id);
        const position = [f.original, ...steps.map(a => a.after)].findLastIndex(s => same(value, s));
        for (let i = 0; i < steps.length; i++) {
          if (i < position) {
            // A prior failed preflight is not evidence that this coordinator
            // submitted anything. Never promote untouched pending actions just
            // because an external change happens to match their desired state.
            if (steps[i].state === 'pending') fail('NEW_TRANSACTION_SOURCE_CHANGED');
            steps[i].state = 'verified'; steps[i].result = value; steps[i].verified_at_utc ||= new Date().toISOString();
          } else if (steps[i].state === 'verified') fail('VERIFIED_ACTION_REGRESSED');
        }
      }
      txn.preflight = { checked_at_utc: new Date().toISOString(), files: [...observation.current.values()], directories: [...observation.directories.values()].map(d => ({ parent_id: d.parent_id, read_at_utc: d.read_at_utc, pagination_complete: true, count: d.files.length })) };
      lastObservation = observation;
      await save();
    };
    try {
      // Recovery can settle already completed cloud actions while the research
      // phase is paused, but every remaining mutation passes fresh guard checks.
      await reconcile();
      for (const action of txn.actions) {
        if (action.state === 'verified') continue;
        await guardedWrite(store, manifest, backend);
        await reconcile();
        if (action.state === 'verified') continue;
        if (!same(lastObservation.current.get(action.id), action.before)) fail('ACTION_PRECONDITION_FAILED');
        // An earlier uncertain write still at its old location requires diagnosis;
        // there is no automatic replay while an asynchronous mutation may settle.
        if (action.state === 'intent' || action.state === 'uncertain') fail('UNCERTAIN_WRITE_PENDING');
        // Full pagination can take longer than the lease; recheck after reads.
        await guardedWrite(store, manifest, backend);
        action.state = 'intent'; action.intent_at_utc = new Date().toISOString(); txn.state = 'writing'; await save();
        if (afterIntent) await afterIntent(action, file);
        try { await guardedWrite(store, manifest, backend); }
        catch (e) { action.state = 'pending'; delete action.intent_at_utc; await save(); throw e; }
        let writeError;
        try {
          if (action.kind === 'rename') await backend.rename(action.id, action.after.name);
          else await backend.move(action.id, action.after.parent_id);
        } catch (e) { writeError = errorCode(e); }
        // Get the current ID before any directory checks on an uncertain result.
        let current;
        try { current = archiveMetadata(await backend.get(action.id)); }
        catch (e) { action.state = 'uncertain'; action.error_code = errorCode(e); txn.state = 'cloud_result_uncertain'; await save(); fail('POSTFLIGHT_READ_FAILED'); }
        if (!same(current, action.after)) {
          action.state = 'uncertain'; action.error_code = writeError || 'POSTFLIGHT_MISMATCH'; txn.state = 'cloud_result_uncertain'; await save(); fail('UNCERTAIN_WRITE_PENDING');
        }
        await reconcile();
        if (action.state !== 'verified') fail('POSTFLIGHT_MISMATCH');
        if (writeError) action.error_code = writeError;
        await save();
        if (afterVerified) await afterVerified(action, file);
      }
      await reconcile();
      txn.state = 'cloud_changed_ledger_pending'; txn.cloud_verified_at_utc = new Date().toISOString(); await save();
      return { transaction_path: file, manifest_hash: manifestHash, state: txn.state, actions: txn.actions.map(a => ({ kind: a.kind, id: a.id, state: a.state })), postflight: txn.preflight };
    } catch (e) {
      // Never save raw stderr, messages, causes, URLs, or error objects.
      const ownCodes = new Set(['ARCHIVE_PHASE_BLOCKED', 'ARCHIVE_REVISION_CONFLICT', 'TASK_SHA_MISMATCH', 'TASK_TERMINAL', 'UNCLAIMED_MODE_HAS_LEASE', 'ARCHIVE_LEASE_MISMATCH', 'ARCHIVE_LEASE_EXPIRED', 'FILE_CONTENT_CONFLICT', 'FILE_LOCATION_CONFLICT', 'NEW_TRANSACTION_SOURCE_CHANGED', 'TARGET_NAME_CONFLICT', 'MANIFEST_TARGET_CONFLICT', 'SOURCE_ID_STILL_PRESENT', 'GET_LIST_MISMATCH', 'LISTING_INCONSISTENT', 'PAGINATION_INVALID', 'INVALID_LIST_RESPONSE', 'TARGET_OR_SOURCE_NOT_FOLDER', 'ACTION_PRECONDITION_FAILED', 'VERIFIED_ACTION_REGRESSED', 'UNCERTAIN_WRITE_PENDING', 'POSTFLIGHT_READ_FAILED', 'POSTFLIGHT_MISMATCH']);
      txn.failure_code = ownCodes.has(e?.code) || ['TASK_MEMBER_MISMATCH','TWITTER_TARGET_SCOPE_MISMATCH'].includes(e?.code) ? e.code : errorCode(e);
      if (txn.state !== 'cloud_result_uncertain') txn.state = txn.actions.some(a => ['intent', 'uncertain'].includes(a.state)) ? 'cloud_result_uncertain' : txn.actions.some(a => a.state === 'verified') ? 'cloud_changed_recovery_pending' : 'blocked';
      await save(); fail(txn.failure_code);
    }
  });
}
