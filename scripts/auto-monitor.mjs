#!/usr/bin/env node
/**
 * Local monitoring snapshot for an auto run and the shared image-search state.
 * Read-only; writes one JSON report under runs/<runId>/monitor.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadState } from './lib/auto-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const runId = arg('run-id');
if (!runId) throw new Error('--run-id is required');
const state = loadState(ROOT, runId);
if (!state) throw new Error(`auto run not found: ${runId}`);

const byStatus = {}, byReason = {};
for (const task of state.tasks || []) {
  byStatus[task.status] = (byStatus[task.status] || 0) + 1;
  const key = task.reason || task.status;
  byReason[key] = (byReason[key] || 0) + 1;
}
let preview = null;
const previewFile = path.join(ROOT, 'data/preview-report.json');
if (fs.existsSync(previewFile)) {
  const report = JSON.parse(fs.readFileSync(previewFile, 'utf8'));
  preview = { totals: report.totals, blocked: report.result?.blocked, expired: report.result?.expired,
    failed: report.result?.failed, invalid: report.result?.invalid,
    blocked_studios: report.result?.blocked_studios || {} };
}
const jobsDir = path.join(ROOT, 'state', 'image-search', 'jobs');
const engineStatuses = {};
let captcha = 0, tabIds = 0, liveTabRecords = 0;
if (fs.existsSync(jobsDir)) {
  for (const file of fs.readdirSync(jobsDir)) {
    if (!file.endsWith('.json')) continue;
    let job;
    try { job = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8')); } catch { continue; }
    for (const [engine, record] of Object.entries(job.engines || {})) {
      const status = record?.status || 'unknown';
      engineStatuses[`${engine}:${status}`] = (engineStatuses[`${engine}:${status}`] || 0) + 1;
      if (status === 'blocked_captcha') captcha++;
      if (record?.tab_id) {
        tabIds++;
        if (!['ready', 'query_complete_no_links', 'query_expired', 'blocked_policy', 'blocked_captcha'].includes(status)) liveTabRecords++;
      }
    }
  }
}
const report = { schema_version: 1, generated_at_utc: new Date().toISOString(), run_id: runId,
  run_status: state.status, cursor: state.cursor, selected: state.selected_tasks?.length || 0,
  processed: state.counts?.processed || 0, cloud_writes: state.cloud_writes || 0,
  by_status: byStatus, by_reason: byReason,
  exception_rate: state.counts?.processed ? 1 - (state.counts.ready_for_apply + state.counts.applied) / state.counts.processed : null,
  preview, image_search: { engine_statuses: engineStatuses, blocked_captcha_records: captcha,
    records_with_tab_id: tabIds, nonterminal_records_with_tab_id: liveTabRecords } };
const output = arg('out', path.join(ROOT, 'runs', `auto-phase4-${new Date().toISOString().slice(0, 10)}`, 'monitor.json'));
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ output, run_status: report.run_status, processed: report.processed,
  exception_rate: report.exception_rate, cloud_writes: report.cloud_writes, by_reason: byReason,
  captcha: captcha, preview_blocked: preview?.blocked ?? null }, null, 2));
