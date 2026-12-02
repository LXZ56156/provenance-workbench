import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
// Restricted browser runtimes omit process; keep locking but never guess PID liveness there.
const runtimeProcess = typeof process === 'undefined' ? null : process;
const IN_PROCESS_LOCK_QUEUES = new Map();

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const committedNames = entries => JSON.stringify([...entries].sort());
const validJournalName = name => typeof name === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json$/i.test(name);
const canonicalValue = value => Array.isArray(value) ? value.map(canonicalValue) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key])])) : value;
const identifier = (value, name = 'ID') => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) || value.includes('..')) throw new Error(`Invalid ${name}`);
  return value;
};
const allowed = new Set(['status', 'next_action', 'blocker', 'resume_condition', 'evidence_refs']);
const statuses = new Set(['hold', 'complete', 'queued', 'source_review', 'researching', 'blocked', 'ready', 'done', 'archived', 'cancelled']);
const terminal = new Set(['complete', 'done', 'archived', 'cancelled']);

export function validateResult(r) {
  if (!r || r.version !== 1) throw new Error('Result version must be 1');
  for (const k of ['task_id', 'run_id', 'worker_id', 'claim_token', 'idempotency_key']) identifier(r[k], k);
  if (!Number.isSafeInteger(r.expected_revision) || r.expected_revision < 0) throw new Error('Invalid expected_revision');
  if (!r.patch || Array.isArray(r.patch) || typeof r.patch !== 'object' || !Object.keys(r.patch).length) throw new Error('Empty patch');
  for (const [k, v] of Object.entries(r.patch)) {
    if (!allowed.has(k)) throw new Error(`Unsupported patch field: ${k}`);
    if (k === 'evidence_refs') {
      if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) throw new Error('evidence_refs must contain strings');
    } else if (typeof v !== 'string' && !(v === null && k !== 'status')) throw new Error(`Invalid ${k}`);
    if (k === 'status' && !statuses.has(v)) throw new Error('Unsupported status');
  }
  return r;
}

export class WorkflowStore {
  constructor(root) { this.root = path.resolve(root); this.committedTransactions = new Set(); }
  async safe(relative) {
    if (typeof relative !== 'string' || !relative) throw new Error('Invalid path');
    const target = path.resolve(this.root, relative);
    const rel = path.relative(this.root, target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Path escapes project');
    let current = this.root;
    for (const segment of rel.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try { if ((await fs.lstat(current)).isSymbolicLink()) throw new Error(`Symlink path rejected: ${current}`); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return target;
  }
  async init() {
    const configPath = await this.safe('state/project.json');
    let config = {};
    try { config = JSON.parse(await fs.readFile(configPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const p = config.paths || {};
    this.config = config;
    this.paths = {};
    for (const [k, fallback] of Object.entries({ tasks: 'state/tasks', runs: 'runs', transactions: 'state/transactions', events: 'state/events', drive_index: 'reports/drive-index.csv' })) {
      this.paths[k] = await this.safe(p[k] || fallback);
    }
    for (const [key, value] of Object.entries(p)) if (!(key in this.paths)) this.paths[key] = await this.safe(value);
    this.lockPath = await this.safe('state/.workflow-lock');
    return this;
  }
  async read(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
  async bytes(file) { try { return await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  committedIndexPath() { return path.join(this.paths.transactions, '.committed-index'); }
  async loadCommittedIndex() {
    const raw = await this.bytes(await this.safe(this.committedIndexPath()));
    if (raw === null) return false;
    let index;
    try { index = JSON.parse(raw); } catch { return false; }
    if (index?.schema_version !== 1 || !Array.isArray(index.entries)
      || !index.entries.every(validJournalName) || new Set(index.entries).size !== index.entries.length
      || index.entries_sha256 !== digest(committedNames(index.entries))) return false;
    for (const name of index.entries) this.committedTransactions.add(name);
    return true;
  }
  async persistCommittedIndex() {
    // Called under the workflow lock, after committed journals are durable.
    // Merge other instances' monotonic committed IDs; a missing/corrupt cache
    // only costs a full scan and can never authorize a prepared transaction.
    await this.loadCommittedIndex();
    const entries = [...this.committedTransactions].filter(validJournalName).sort();
    const content = json({ schema_version: 1, entries_sha256: digest(committedNames(entries)), entries });
    const file = this.committedIndexPath();
    if (await this.bytes(file) !== content) await this.atomic(file, content);
  }
  async atomic(file, content) {
    await this.safe(file);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    const handle = await fs.open(temp, 'wx');
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
    try { await fs.rename(temp, file); } catch (e) { await fs.rm(temp, { force: true }); throw e; }
  }
  async locked(fn) {
    const key = this.lockPath;
    const prev = IN_PROCESS_LOCK_QUEUES.get(key) || Promise.resolve();
    let releaseQueue;
    const tail = new Promise(resolve => { releaseQueue = resolve; });
    const nextQueue = prev.catch(() => {}).then(() => tail);
    IN_PROCESS_LOCK_QUEUES.set(key, nextQueue);
    await prev.catch(() => {});
    try {
      await fs.mkdir(path.dirname(this.lockPath), { recursive: true });
      const deadline = Date.now() + 20000;
      while (true) {
        try {
          await fs.mkdir(this.lockPath);
          await fs.writeFile(path.join(this.lockPath, 'owner.json'), json({ pid: runtimeProcess?.pid ?? null, created_at: new Date().toISOString() }));
          break;
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          let owner;
          try { owner = await this.read(path.join(this.lockPath, 'owner.json')); } catch {}
          if (owner?.pid && runtimeProcess) {
            let dead = false;
            try { runtimeProcess.kill(owner.pid, 0); } catch (err) { dead = err.code === 'ESRCH'; }
            if (dead) {
              // Serialize stale-lock reclaimers and re-read ownership: a second
              // contender must never remove a newly acquired live lock.
              let reclaim;
              const reclaimPath = `${this.lockPath}.reclaim`;
              try {
                reclaim = await fs.open(reclaimPath, 'wx');
                const current = await this.read(path.join(this.lockPath, 'owner.json'));
                let stillDead = false;
                try { runtimeProcess.kill(current.pid, 0); } catch (err) { stillDead = err.code === 'ESRCH'; }
                if (stillDead) {
                  const abandoned = `${this.lockPath}.abandoned.${crypto.randomUUID()}`;
                  await fs.rename(this.lockPath, abandoned);
                  await fs.rm(abandoned, { recursive: true });
                }
              } catch {} finally {
                if (reclaim) { await reclaim.close(); await fs.rm(reclaimPath, { force: true }); }
              }
            }
          }
          if (Date.now() > deadline) throw new Error('Workflow lock busy; retry later (do not delete a live lock)');
          await new Promise(resolve => setTimeout(resolve, 40));
        }
      }
      try { return await fn(); } finally { await fs.rm(this.lockPath, { recursive: true }); }
    } finally {
      releaseQueue();
      if (IN_PROCESS_LOCK_QUEUES.get(key) === nextQueue) IN_PROCESS_LOCK_QUEUES.delete(key);
    }
  }
  taskPath(id) { return path.join(this.paths.tasks, `${identifier(id)}.json`); }
  async task(id) {
    const task = await this.read(this.taskPath(id));
    if ((task.task_id || task.id) !== id || !Number.isSafeInteger(task.revision) || task.revision < 0) throw new Error('Invalid task identity/revision');
    return task;
  }
  async list() {
    let names;
    try { names = await fs.readdir(this.paths.tasks); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    return Promise.all(names.filter(n => n.endsWith('.json')).sort().map(n => this.task(n.slice(0, -5))));
  }
  async prepare(kind, writes, metadata = {}) {
    const txn = { version: 1, id: crypto.randomUUID(), kind, state: 'prepared', created_at: new Date().toISOString(), ...metadata, writes: [] };
    for (const [file, content] of writes) {
      const before = await this.bytes(file);
      txn.writes.push({ path: path.relative(this.root, file), before_hash: before === null ? null : digest(before), after_hash: digest(content), bytes: Buffer.byteLength(content, 'utf8'), content });
    }
    await this.atomic(path.join(this.paths.transactions, `${txn.id}.json`), json(txn));
    return txn;
  }
  async apply(txn, crashAfter = 0) {
    // Check every target before changing any; recovery never overwrites a newer revision.
    for (const w of txn.writes) {
      const current = await this.bytes(await this.safe(w.path));
      const hash = current === null ? null : digest(current);
      if (digest(w.content) !== w.after_hash || (hash !== w.before_hash && hash !== w.after_hash)) throw new Error(`Recovery conflict: ${w.path}`);
    }
    let count = 0;
    for (const w of txn.writes) {
      await this.atomic(await this.safe(w.path), w.content);
      if (crashAfter && ++count === crashAfter) throw new Error('Simulated interruption');
    }
    txn.state = 'committed'; txn.committed_at = new Date().toISOString();
    txn.writes = txn.writes.map(({ content, ...metadata }) => ({ ...metadata, bytes: metadata.bytes ?? Buffer.byteLength(content, 'utf8') }));
    await this.atomic(path.join(this.paths.transactions, `${txn.id}.json`), json(txn));
    this.committedTransactions.add(`${txn.id}.json`);
    await this.persistCommittedIndex();
    return txn;
  }
  async recoverUnlocked(id) {
    const startedAt = Date.now();
    const indexLoaded = await this.loadCommittedIndex();
    let names;
    try { names = await fs.readdir(this.paths.transactions); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    if (id) { identifier(id); names = [`${id}.json`]; }
    const recovered = []; let scanned = 0, skipped = 0;
    for (const n of names.filter(x => x.endsWith('.json')).sort()) {
      // Transaction state only moves prepared -> committed. New files from other
      // processes remain visible in readdir, while settled journals need no reread.
      if (!id && this.committedTransactions.has(n)) { skipped++; continue; }
      scanned++;
      const txn = await this.read(path.join(this.paths.transactions, n));
      if (txn.state === 'prepared') { await this.apply(txn); recovered.push(txn.id); }
      else if (txn.state === 'committed') this.committedTransactions.add(n);
    }
    await this.persistCommittedIndex();
    this.lastRecoveryStats = { index_loaded: indexLoaded, journals_listed: names.filter(n => n.endsWith('.json')).length,
      journals_scanned: scanned, committed_skipped: skipped, recovered: recovered.length, elapsed_ms: Date.now() - startedAt };
    return recovered;
  }
  async recover(id) { return this.locked(() => this.recoverUnlocked(id)); }
  phaseAllows(task) {
    const group = String(task.source_group || '').toUpperCase();
    if (this.config.phase === 'twitter') return this.config.twitter_paused !== true && (group === 'TW' || /TWITTER/.test(group));
    if (this.config.phase === 'organization') return ['ROOT', 'PACK', 'MP'].includes(group);
    return false;
  }
  async refreshPhase() {
    const configFile = await this.safe('state/project.json');
    let current = {};
    try { current = await this.read(configFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    this.config.phase = current.phase;
    this.config.twitter_paused = current.twitter_paused;
  }
  executionState(task) {
    if (!this.phaseAllows(task)) return 'phase_paused';
    return this.workState(task);
  }
  workState(task) {
    const action = String(task.next_action || '');
    if (action.startsWith('await_')) return 'waiting_evidence';
    if (task.status === 'blocked' || action.startsWith('blocked_') || task.blocker) return 'blocked';
    if (action.startsWith('manual_')) return 'manual_review';
    if (!action) return 'needs_review';
    return 'actionable';
  }
  async claim(id, worker, run, ttl = 900) {
    identifier(id); identifier(worker, 'worker'); identifier(run, 'run');
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 86400) throw new Error('ttl must be 1..86400 seconds');
    return this.locked(async () => {
      await this.recoverUnlocked();
      const task = await this.task(id);
      if (task.claim && Date.parse(task.claim.expires_at) > Date.now()) throw new Error(`Task already claimed by ${task.claim.worker_id}`);
      if (terminal.has(task.status)) throw new Error('Task is terminal');
      await this.refreshPhase();
      const phase = this.config.phase;
      if (!this.phaseAllows(task)) throw new Error(`Task claim blocked by project phase: ${phase || 'unset'}`);
      task.claim = { worker_id: worker, run_id: run, token: crypto.randomUUID(), expires_at: new Date(Date.now() + ttl * 1000).toISOString() };
      task.revision++; task.updated_at = new Date().toISOString();
      await this.apply(await this.prepare('claim', [[this.taskPath(id), json(task)]], { task_id: id }));
      return task;
    });
  }
  async commit(input, { crashAfter = 0 } = {}) {
    const result = validateResult(input);
    const canonical = json(canonicalValue(result));
    const resultHash = digest(canonical);
    const receiptPath = path.join(this.paths.transactions, 'receipts', `${result.idempotency_key}.json`);
    return this.locked(async () => {
      await this.recoverUnlocked();
      const existing = await this.bytes(receiptPath);
      if (existing) {
        const receipt = JSON.parse(existing);
        if (receipt.result_hash !== resultHash) throw new Error('Idempotency key reused with different result');
        return { ...receipt, duplicate: true };
      }
      const task = await this.task(result.task_id);
      await this.refreshPhase();
      if (!this.phaseAllows(task)) throw new Error(`Task commit blocked by project phase: ${this.config.phase || 'unset'}`);
      if (task.revision !== result.expected_revision) throw new Error(`Revision conflict: current ${task.revision}, expected ${result.expected_revision}`);
      const claim = task.claim;
      if (!claim || claim.token !== result.claim_token || claim.worker_id !== result.worker_id || claim.run_id !== result.run_id) throw new Error('Claim mismatch');
      if (!Number.isFinite(Date.parse(claim.expires_at)) || Date.parse(claim.expires_at) <= Date.now()) throw new Error('Claim expired; claim again before committing');
      const updated = { ...task, ...result.patch, revision: task.revision + 1, updated_at: new Date().toISOString() };
      delete updated.claim;
      const taskId = task.task_id || task.id;
      const receipt = { idempotency_key: result.idempotency_key, result_hash: resultHash, task_id: taskId, revision: updated.revision };
      const event = { ...receipt, type: 'result_committed', run_id: result.run_id, worker_id: result.worker_id, at: updated.updated_at, patch: result.patch };
      const txn = await this.prepare('commit', [[this.taskPath(taskId), json(updated)], [path.join(this.paths.events, `${result.idempotency_key}.json`), json(event)], [receiptPath, json(receipt)]], { task_id: taskId });
      await this.apply(txn, crashAfter);
      return { ...receipt, duplicate: false };
    });
  }
  async writeResult(input, worker, run) {
    validateResult(input);
    if (input.worker_id !== worker || input.run_id !== run) throw new Error('Result worker/run mismatch');
    const file = path.join(this.paths.runs, identifier(run), 'workers', identifier(worker), `${input.idempotency_key}.result.json`);
    await this.safe(file);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, json(input), { flag: 'wx' });
    return file;
  }
}

export function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (c === ',' && !quoted) { row.push(cell); cell = ''; }
    else if (c === '\n' && !quoted) { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (quoted) throw new Error('Malformed CSV');
  if (cell || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  const headers = rows.shift() || [];
  return rows.filter(r => r.length > 1).map(r => Object.fromEntries(headers.map((h, i) => [h.replace(/^\uFEFF/, ''), r[i] || ''])));
}
