#!/usr/bin/env node
import fs from 'node:fs/promises';
import { WorkflowStore, parseCsv } from './lib/workflow-store.mjs';
const brief = t => ({ task_id: t.task_id || t.id, status: t.status, next_action: t.next_action ?? null, blocker: t.blocker ?? null, resume_condition: t.resume_condition ?? null, revision: t.revision });
const terminal = new Set(['complete', 'done', 'archived', 'cancelled']);

const usage = `Usage: node scripts/workflow.mjs <command> [arguments] [--root PROJECT]
status [ID] [--limit 20] | queue [--limit 20] | blockers [--limit 20] | history ID [--limit 8]
query --id ID | --path TEXT | --hash HASH [--limit 20]
claim ID --worker WORKER --run RUN [--ttl 900]
result INPUT.json --worker WORKER --run RUN
commit RESULT.json | recover [TXN_ID]
Result: {version:1,task_id,expected_revision,run_id,worker_id,claim_token,idempotency_key,patch}
Patch fields: status,next_action,blocker,resume_condition,evidence_refs.
Only the coordinator should claim/commit/recover; workers write independent result packages.`;

async function main() {
  const args = process.argv.slice(2), positional = [], options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      if (key === 'help') { console.log(usage); return; }
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Missing --${key} value`);
      options[key] = args[++i];
    } else positional.push(args[i]);
  }
  const [cmd, arg] = positional;
  if (!cmd || cmd === 'help') { console.log(usage); return; }
  const supported = new Set(['root', 'limit', 'id', 'path', 'hash', 'worker', 'run', 'ttl']);
  for (const key of Object.keys(options)) if (!supported.has(key)) throw new Error(`Unknown option: --${key}`);
  const limit = Number(options.limit || 20);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be 1..100');
  const store = await new WorkflowStore(options.root || process.cwd()).init();
  let output;
  if (cmd === 'status') {
    if (arg) output = await store.task(arg);
    else {
      const tasks = await store.list();
      const counts = tasks.reduce((out, task) => { out[task.status] = (out[task.status] || 0) + 1; return out; }, {});
      output = { phase: store.config.phase || null, twitter_paused: store.config.twitter_paused === true, total: tasks.length, counts, tasks: tasks.slice(0, limit).map(brief) };
    }
  } else if (cmd === 'queue') {
    const tasks = (await store.list()).filter(t => !terminal.has(t.status) && (!t.claim || Date.parse(t.claim.expires_at) <= Date.now()));
    const buckets = Object.fromEntries(['actionable', 'phase_paused', 'waiting_evidence', 'blocked', 'manual_review', 'needs_review'].map(k => [k, []]));
    for (const task of tasks) buckets[store.executionState(task)].push(task);
    const summarized = key => buckets[key].slice(0, limit).map(t => ({ ...brief(t), execution: key }));
    output = { phase: store.config.phase || null, twitter_paused: store.config.twitter_paused === true, total: tasks.length,
      ...Object.fromEntries(Object.entries(buckets).map(([key, values]) => [key, values.length])),
      tasks: summarized('actionable'), paused_tasks: summarized('phase_paused'),
      waiting_tasks: summarized('waiting_evidence'), blocked_tasks: summarized('blocked'),
      manual_tasks: summarized('manual_review'), review_tasks: summarized('needs_review') };
  } else if (cmd === 'blockers') {
    const tasks = (await store.list()).filter(t => !terminal.has(t.status));
    const groups = new Map();
    for (const task of tasks) {
      const method = task.next_action || 'missing_next_action';
      const key = `${store.workState(task)}:${method}`;
      if (!groups.has(key)) groups.set(key, {method,work_state:store.workState(task),count:0,phase_paused:0,active_leases:0,tasks:[]});
      const group = groups.get(key); group.count++;
      if (!store.phaseAllows(task)) group.phase_paused++;
      if (task.claim && Date.parse(task.claim.expires_at) > Date.now()) group.active_leases++;
      if (group.tasks.length < limit) group.tasks.push(brief(task));
    }
    output = { phase: store.config.phase || null, twitter_paused: store.config.twitter_paused === true,
      total:tasks.length, groups:[...groups.values()].sort((a,b)=>b.count-a.count||a.method.localeCompare(b.method)),
      note:'Diagnostic grouping only; phase gates, evidence waits and active leases remain in force.' };
  } else if (cmd === 'history') {
    if (!arg || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(arg) || arg.includes('..')) throw new Error('Invalid task ID');
    const index = await store.read(await store.safe(`research/items/${arg}/index.json`));
    const entries = Array.isArray(index) ? index : index.entries || index.evidence || [];
    const waveNumber = value => typeof value === 'number' ? value : Number(String(value || '').match(/\d+/)?.[0] || 0);
    entries.sort((a, b) => waveNumber(b.wave) - waveNumber(a.wave) || String(a.path || '').localeCompare(String(b.path || '')));
    output = { task_id: arg, total: entries.length, entries: entries.slice(0, options.limit ? limit : 8) };
  } else if (cmd === 'query') {
    if (!options.id && !options.path && !options.hash) throw new Error('query requires --id, --path or --hash');
    const rows = parseCsv(await fs.readFile(store.paths.drive_index, 'utf8')).filter(r => (!options.id || r.id === options.id) && (!options.path || r.path.toLowerCase().includes(options.path.toLowerCase())) && (!options.hash || r.hash.toLowerCase() === options.hash.toLowerCase()));
    output = { total: rows.length, rows: rows.slice(0, limit) };
  } else if (cmd === 'claim') output = await store.claim(arg, options.worker, options.run, Number(options.ttl || 900));
  else if (cmd === 'result' || cmd === 'commit') {
    if (!arg) throw new Error('Missing result JSON path');
    const result = JSON.parse(await fs.readFile(await store.safe(arg), 'utf8'));
    output = cmd === 'result' ? { path: await store.writeResult(result, options.worker, options.run) } : await store.commit(result);
  } else if (cmd === 'recover') output = { recovered: await store.recover(arg) };
  else throw new Error(`Unknown command: ${cmd}`);
  console.log(JSON.stringify(output, null, 2));
}
main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
