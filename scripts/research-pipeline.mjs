#!/usr/bin/env node
/**
 * Source-discovery pipeline CLI.
 *
 * Phase 1 implements `profile`; later phases add candidates/plan/validate/
 * apply/progress/next. The command never writes to the cloud.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  NONTERMINAL_STATUSES,
  listTaskRecords,
  profileTasks,
  readPipelineRecord
} from './lib/research-pipeline.mjs';
import {
  applyCandidateRecord,
  buildCandidateIndex,
  buildCandidateRecord,
  summarizeCandidates
} from './lib/research-candidates.mjs';
import { planBatch, selectTasksForPlan } from './lib/research-packets.mjs';
import { applyResult, progressSummary, validateResult } from './lib/research-validation.mjs';
import { applyVisualResult, prepareVisualInput } from './lib/research-visual.mjs';

const USAGE = `Usage:
  node scripts/research-pipeline.mjs profile [options]
  node scripts/research-pipeline.mjs candidates [options]
  node scripts/research-pipeline.mjs plan [options]
  node scripts/research-pipeline.mjs validate --task <ID> --result <file>
  node scripts/research-pipeline.mjs apply --task <ID> --result <file> [--dry-run]
  node scripts/research-pipeline.mjs visual-prepare --task <ID> --run <runId> [--candidate <id>] [--worker <id>]
  node scripts/research-pipeline.mjs visual-apply --task <ID> --result <visual-result.json> [--dry-run]
  node scripts/research-pipeline.mjs progress [--summary <file>]
  node scripts/research-pipeline.mjs next [--stage <stage>] [--tiers B] [--limit 20]

Profile options:
  --root <dir>                 Project root (default: cwd)
  --task <ID>                  Profile one task (repeatable)
  --status <list>              Comma-separated task statuses (default: hold,blocked)
  --limit <n>                  Limit tasks after sorting
  --no-resolve-duration        Do not call the official pikpak CLI
  --duration-timeout-ms <n>    Per-command timeout (default: 30000)
  --no-catalog-keys            Skip local catalog vocabulary matching
  --dry-run                    Build records but do not write pipeline.json
  --summary <file>             Write the JSON summary to this path

Candidates options:
  --root <dir>                 Project root (default: cwd)
  --matches <file>             Offline catalog matches (default: research/catalogs/matches-all-20261023.json)
  --task <ID>                  Process one task (repeatable)
  --status <list>              Comma-separated task statuses (default: hold,blocked)
  --limit <n>                  Limit tasks after sorting
  --max-candidates <n>         Max A/B/C candidates per task (default: 3)
  --max-weak <n>               Max D/E weak leads per task (default: 5)
  --index <file>               Candidate index output (default: research/catalogs/candidate-index.json)
  --no-index                   Do not write the candidate index
  --dry-run                    Build records but do not write candidates.json or pipeline.json
  --summary <file>             Write the JSON summary to this path

Plan options:
  --run <runId>                Batch run id (default: research-batch-<date>)
  --stage <stage>              Stage to plan (default: S2_TEXT_VERIFY)
  --tiers <list>               Comma-separated candidate tiers (default: B)
  --limit <n>                  Max tasks (default: 20, max 100)
  --group-size <n>             Tasks per subagent group (5..10, default: 8)
  --dry-run                    Do not write packet.json or dispatch.json
  --summary <file>             Write the JSON summary to this path

Validate/apply options:
  --root <dir>                 Project root (default: cwd)
  --task <ID>                  Task id (must match result)
  --result <file>              Worker result.json
  --dry-run                    Validate/apply without writing pipeline, ledger, proposal
`;



function parseArgs(argv) {
  const opts = { root: process.cwd(), tasks: [], statuses: null, limit: null,
    concurrency: 1, resolveDuration: true, durationTimeoutMs: 30000,
    catalogKeys: true, dryRun: false, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--task') opts.tasks.push(value());
    else if (arg === '--status') opts.statuses = new Set(value().split(',').map(item => item.trim()).filter(Boolean));
    else if (arg === '--limit') opts.limit = Number(value());
    else if (arg === '--concurrency') opts.concurrency = Number(value());
    else if (arg === '--no-resolve-duration') opts.resolveDuration = false;
    else if (arg === '--duration-timeout-ms') opts.durationTimeoutMs = Number(value());
    else if (arg === '--no-catalog-keys') opts.catalogKeys = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(opts.limit) && opts.limit !== null) throw new Error('--limit must be an integer');
  if (opts.limit !== null && opts.limit <= 0) throw new Error('--limit must be positive');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer');
  if (!Number.isInteger(opts.durationTimeoutMs) || opts.durationTimeoutMs < 1000) throw new Error('--duration-timeout-ms must be >= 1000');
  return opts;
}

async function profileCommand(opts) {
  let tasks;
  if (opts.tasks.length) {
    tasks = await listTaskRecords(opts.root, { taskIds: opts.tasks });
    const found = new Set(tasks.map(task => task.task_id));
    const missing = opts.tasks.filter(id => !found.has(id));
    if (missing.length) throw new Error(`Task(s) not found: ${missing.join(', ')}`);
  } else {
    tasks = await listTaskRecords(opts.root, {
      statuses: opts.statuses || NONTERMINAL_STATUSES
    });
  }
  if (opts.limit !== null) tasks = tasks.slice(0, opts.limit);
  const summary = await profileTasks(opts.root, tasks, {
    resolveDuration: opts.resolveDuration,
    catalogKeys: opts.catalogKeys,
    dryRun: opts.dryRun,
    durationTimeoutMs: opts.durationTimeoutMs
  });
  const output = {
    command: 'profile',
    root: opts.root,
    statuses: opts.statuses ? [...opts.statuses] : [...NONTERMINAL_STATUSES],
    dry_run: opts.dryRun,
    resolve_duration: opts.resolveDuration,
    catalog_keys: opts.catalogKeys,
    ...summary
  };
  if (opts.summary) {
    await fs.mkdir(path.dirname(opts.summary), { recursive: true });
    await fs.writeFile(opts.summary, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
    output.summary_path = opts.summary;
  }
  return output;
}

async function candidatesCommand(opts) {
  const matchesPath = path.resolve(opts.root, opts.matches);
  let matches;
  try {
    matches = JSON.parse(await fs.readFile(matchesPath, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read matches ${matchesPath}: ${error.message}`);
  }
  const matchesRef = path.relative(opts.root, matchesPath).replace(/\\/g, '/');
  const byTask = new Map((matches.results || []).map(result => [result.task_id, result]));
  let tasks;
  if (opts.tasks.length) {
    tasks = await listTaskRecords(opts.root, { taskIds: opts.tasks });
    const found = new Set(tasks.map(task => task.task_id));
    const missing = opts.tasks.filter(id => !found.has(id));
    if (missing.length) throw new Error(`Task(s) not found: ${missing.join(', ')}`);
  } else {
    tasks = await listTaskRecords(opts.root, { statuses: opts.statuses || NONTERMINAL_STATUSES });
  }
  if (opts.limit !== null) tasks = tasks.slice(0, opts.limit);
  const results = [];
  for (const task of tasks) {
    const pipeline = await readPipelineRecord(opts.root, task.task_id);
    if (!pipeline) {
      results.push({ task_id: task.task_id, changed: false, written: false,
        error: 'missing_pipeline; run profile first', record: null });
      continue;
    }
    const match = byTask.get(task.task_id) || { task_id: task.task_id, candidates: [] };
    const record = buildCandidateRecord(task, match, {
      keys: pipeline.keys,
      matchesRef,
      maxCandidates: opts.maxCandidates,
      maxWeakLeads: opts.maxWeakLeads
    });
    if (!byTask.has(task.task_id)) record.negative_reason = 'matches_missing';
    try {
      const applied = await applyCandidateRecord(opts.root, task.task_id, record, { dryRun: opts.dryRun });
      results.push({ task_id: task.task_id, changed: applied.changed, written: applied.written,
        stage: applied.record.stage, record, error: null });
    } catch (error) {
      results.push({ task_id: task.task_id, changed: false, written: false,
        error: error.message, record });
    }
  }
  const valid = results.filter(result => result.record && !result.error);
  const summary = summarizeCandidates(valid);
  let index = null;
  if (!opts.noIndex && !opts.dryRun) {
    index = buildCandidateIndex(valid, { matchesRef });
    const indexPath = path.resolve(opts.root, opts.index);
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    await fs.writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  }
  const output = {
    command: 'candidates',
    root: opts.root,
    matches_ref: matchesRef,
    dry_run: opts.dryRun,
    statuses: opts.statuses ? [...opts.statuses] : [...NONTERMINAL_STATUSES],
    ...summary,
    index_ref: index ? path.relative(opts.root, path.resolve(opts.root, opts.index)).replace(/\\/g, '/') : null,
    index_candidates: index ? index.candidates.length : null,
    errors: results.filter(result => result.error).map(result => ({ task_id: result.task_id, error: result.error })),
    results: results.map(result => ({
      task_id: result.task_id,
      changed: result.changed,
      written: result.written,
      stage: result.stage || null,
      tier_counts: result.record?.tier_counts || null,
      candidate_count: result.record?.candidates?.length ?? null,
      weak_lead_count: result.record?.weak_leads?.length ?? null,
      error: result.error || null
    }))
  };
  if (opts.summary) {
    await fs.mkdir(path.dirname(opts.summary), { recursive: true });
    await fs.writeFile(opts.summary, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
    output.summary_path = opts.summary;
  }
  return output;
}

function parseCandidateArgs(argv) {
  const opts = { root: process.cwd(), tasks: [], statuses: null, limit: null,
    matches: 'research/catalogs/matches-all-20261023.json',
    maxCandidates: 3, maxWeakLeads: 5,
    index: 'research/catalogs/candidate-index.json',
    noIndex: false, dryRun: false, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--matches') opts.matches = value();
    else if (arg === '--task') opts.tasks.push(value());
    else if (arg === '--status') opts.statuses = new Set(value().split(',').map(item => item.trim()).filter(Boolean));
    else if (arg === '--limit') opts.limit = Number(value());
    else if (arg === '--max-candidates') opts.maxCandidates = Number(value());
    else if (arg === '--max-weak') opts.maxWeakLeads = Number(value());
    else if (arg === '--index') opts.index = value();
    else if (arg === '--no-index') opts.noIndex = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(opts.limit) && opts.limit !== null) throw new Error('--limit must be an integer');
  if (opts.limit !== null && opts.limit <= 0) throw new Error('--limit must be positive');
  if (!Number.isInteger(opts.maxCandidates) || opts.maxCandidates < 1) throw new Error('--max-candidates must be a positive integer');
  if (!Number.isInteger(opts.maxWeakLeads) || opts.maxWeakLeads < 0) throw new Error('--max-weak must be a non-negative integer');
  return opts;
}

function parsePlanArgs(argv) {
  const opts = { root: process.cwd(), runId: `research-batch-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`,
    stage: 'S2_TEXT_VERIFY', tiers: ['B'], limit: 20, groupSize: 8, exclude: [], excludeRun: null, dryRun: false, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--run') opts.runId = value();
    else if (arg === '--stage') opts.stage = value();
    else if (arg === '--tiers' || arg === '--tier') opts.tiers = value().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--limit') opts.limit = Number(value());
    else if (arg === '--group-size') opts.groupSize = Number(value());
    else if (arg === '--exclude') opts.exclude = value().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--exclude-run') opts.excludeRun = value();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error('--limit must be a positive integer');
  if (opts.limit > 100) throw new Error('A batch may contain at most 100 tasks');
  if (!Number.isInteger(opts.groupSize) || opts.groupSize < 5 || opts.groupSize > 10) {
    throw new Error('--group-size must be 5..10');
  }
  return opts;
}

function parseResultArgs(argv) {
  const opts = { root: process.cwd(), task: null, result: null, dryRun: false, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--task') opts.task = value();
    else if (arg === '--result') opts.result = path.resolve(value());
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.task) throw new Error('--task is required');
  if (!opts.result) throw new Error('--result is required');
  return opts;
}

function parseProgressArgs(argv) {
  const opts = { root: process.cwd(), summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--root') opts.root = path.resolve(argv[++index]);
    else if (arg === '--summary') opts.summary = path.resolve(argv[++index]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function parseNextArgs(argv) {
  const opts = { root: process.cwd(), stage: 'S2_TEXT_VERIFY', tiers: ['B'], limit: 20, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--stage') opts.stage = value();
    else if (arg === '--tiers' || arg === '--tier') opts.tiers = value().split(',').map(item => item.trim()).filter(Boolean);
    else if (arg === '--limit') opts.limit = Number(value());
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function writeSummaryIfNeeded(output, summaryPath) {
  if (!summaryPath) return;
  await fs.mkdir(path.dirname(summaryPath), { recursive: true });
  await fs.writeFile(summaryPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  output.summary_path = summaryPath;
}

async function planCommand(opts) {
  let exclude = [...(opts.exclude || [])];
  if (opts.excludeRun) {
    const runIds = opts.excludeRun.split(',').map(item => item.trim()).filter(Boolean);
    for (const rid of runIds) {
      try {
        const dispatchFile = path.join(opts.root, 'runs', rid, 'dispatch.json');
        const dispatch = JSON.parse(await fs.readFile(dispatchFile, 'utf8'));
        const runTasks = (dispatch.tasks || []).map(t => t.task_id || t);
        exclude.push(...runTasks);
      } catch {}
    }
  }
  const output = {
    command: 'plan',
    root: opts.root,
    dry_run: opts.dryRun,
    ...(await planBatch(opts.root, {
      runId: opts.runId, stage: opts.stage, tiers: opts.tiers,
      limit: opts.limit, groupSize: opts.groupSize, exclude, dryRun: opts.dryRun
    }))
  };
  await writeSummaryIfNeeded(output, opts.summary);
  return output;
}

async function validateCommand(opts) {
  const result = JSON.parse(await fs.readFile(opts.result, 'utf8'));
  if (result.task_id !== opts.task) throw new Error(`Result task_id ${result.task_id} does not match --task ${opts.task}`);
  const validation = await validateResult(opts.root, result);
  const output = {
    command: 'validate',
    root: opts.root,
    task_id: opts.task,
    result_ref: path.relative(opts.root, opts.result).replace(/\\/g, '/'),
    ok: validation.ok,
    failures: validation.failures
  };
  await writeSummaryIfNeeded(output, opts.summary);
  if (!validation.ok) process.exitCode = 1;
  return output;
}

async function applyCommand(opts) {
  const result = JSON.parse(await fs.readFile(opts.result, 'utf8'));
  if (result.task_id !== opts.task) throw new Error(`Result task_id ${result.task_id} does not match --task ${opts.task}`);
  const applied = await applyResult(opts.root, result, { dryRun: opts.dryRun });
  const output = {
    command: 'apply',
    root: opts.root,
    task_id: opts.task,
    dry_run: opts.dryRun,
    result_ref: path.relative(opts.root, opts.result).replace(/\\/g, '/'),
    ...applied
  };
  await writeSummaryIfNeeded(output, opts.summary);
  if (!applied.ok) process.exitCode = 1;
  return output;
}

function parseVisualArgs(argv) {
  const opts = { root: process.cwd(), task: null, runId: null, worker: null,
    candidate: null, all: false, result: null, dryRun: false, summary: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`Missing value for ${arg}`);
      return next;
    };
    if (arg === '--root') opts.root = path.resolve(value());
    else if (arg === '--task') opts.task = value();
    else if (arg === '--run') opts.runId = value();
    else if (arg === '--worker') opts.worker = value();
    else if (arg === '--candidate') opts.candidate = value();
    else if (arg === '--all') opts.all = true;
    else if (arg === '--result') opts.result = path.resolve(value());
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--summary') opts.summary = path.resolve(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.task) throw new Error('--task is required');
  return opts;
}

async function visualPrepareCommand(opts) {
  if (!opts.runId) throw new Error('--run is required');
  const task = JSON.parse(await fs.readFile(path.join(opts.root, 'state', 'tasks', `${opts.task}.json`), 'utf8'));
  const pipeline = await readPipelineRecord(opts.root, opts.task);
  if (!pipeline) throw new Error(`Missing pipeline.json for ${opts.task}`);
  const candidates = pipeline.candidates || [];
  if (!candidates.length) throw new Error(`No candidates for ${opts.task}`);
  const selected = opts.all ? candidates
    : [opts.candidate ? candidates.find(candidate => candidate.candidate_id === opts.candidate) : candidates[0]]
      .filter(Boolean);
  if (!selected.length) throw new Error(`Candidate not found: ${opts.candidate}`);
  const results = [];
  for (const candidate of selected) {
    const outputName = selected.length === 1 ? 'visual-input.json' : `visual-input-${candidate.candidate_id}.json`;
    results.push(await prepareVisualInput(opts.root, {
      runId: opts.runId, workerId: opts.worker, taskId: opts.task,
      pipeline, candidate, outputName
    }));
  }
  const output = {
    command: 'visual-prepare',
    root: opts.root,
    task_id: opts.task,
    run_id: opts.runId,
    workers: opts.worker,
    inputs: results.map(result => ({
      candidate_id: result.candidate_id,
      candidate_url: result.candidate_url,
      input_ref: result.input_ref,
      ready: result.ready,
      target_frames: result.target_frames.length,
      candidate_images: result.candidate_images.length,
      image_errors: result.image_errors
    }))
  };
  await writeSummaryIfNeeded(output, opts.summary);
  return output;
}

async function visualApplyCommand(opts) {
  if (!opts.result) throw new Error('--result is required');
  const result = JSON.parse(await fs.readFile(opts.result, 'utf8'));
  if (result.task_id !== opts.task) throw new Error(`Result task_id ${result.task_id} does not match --task ${opts.task}`);
  const applied = await applyVisualResult(opts.root, result, { dryRun: opts.dryRun });
  const output = {
    command: 'visual-apply',
    root: opts.root,
    task_id: opts.task,
    dry_run: opts.dryRun,
    result_ref: path.relative(opts.root, opts.result).replace(/\\/g, '/'),
    ...applied
  };
  await writeSummaryIfNeeded(output, opts.summary);
  if (!applied.ok) process.exitCode = 1;
  return output;
}

async function progressCommand(opts) {
  const output = { command: 'progress', root: opts.root, ...(await progressSummary(opts.root)) };
  await writeSummaryIfNeeded(output, opts.summary);
  return output;
}

async function nextCommand(opts) {
  const selected = await selectTasksForPlan(opts.root, {
    stage: opts.stage, tiers: opts.tiers, limit: opts.limit
  });
  const output = {
    command: 'next',
    root: opts.root,
    stage: opts.stage,
    tiers: opts.tiers,
    tasks: selected.map(({ task_id: taskId, pipeline }) => ({
      task_id: taskId,
      stage: pipeline.stage,
      tier: pipeline.candidates?.[0]?.tier || 'none',
      candidate_count: pipeline.candidates?.length || 0,
      weak_lead_count: pipeline.weak_leads?.length || 0,
      top_candidate: pipeline.candidates?.[0] ? {
        candidate_id: pipeline.candidates[0].candidate_id,
        title: pipeline.candidates[0].title,
        official_url: pipeline.candidates[0].official_url
      } : null
    }))
  };
  await writeSummaryIfNeeded(output, opts.summary);
  return output;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(USAGE);
    return;
  }
  let output;
  if (command === 'profile') output = await profileCommand(parseArgs(argv));
  else if (command === 'candidates') output = await candidatesCommand(parseCandidateArgs(argv));
  else if (command === 'plan') output = await planCommand(parsePlanArgs(argv));
  else if (command === 'validate') output = await validateCommand(parseResultArgs(argv));
  else if (command === 'apply') output = await applyCommand(parseResultArgs(argv));
  else if (command === 'visual-prepare') output = await visualPrepareCommand(parseVisualArgs(argv));
  else if (command === 'visual-apply') output = await visualApplyCommand(parseVisualArgs(argv));
  else if (command === 'progress') output = await progressCommand(parseProgressArgs(argv));
  else if (command === 'next') output = await nextCommand(parseNextArgs(argv));
  else throw new Error(`Unknown command: ${command}\n${USAGE}`);
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}


main().catch(error => {
  process.stderr.write(`${JSON.stringify({ error: error.message })}\n`);
  process.exitCode = 1;
});
