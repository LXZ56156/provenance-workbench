#!/usr/bin/env node
/**
 * Audit official-page precision from local lead documents.
 *
 * This is a sampling harness, not a new source of truth. It checks that an
 * `official_found` lead has scene-level evidence (or is explicitly only a
 * watermark profile) and reports false positives without touching the cloud.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanLeadTitle } from './lib/twitter-image-text.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STOP = new Set(['the', 'and', 'with', 'for', 'from', 'feat', 'featuring', 'video', 'videos',
  'com', 'www', 'only', 'hot', 'her', 'his', 'uses', 'use']);
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function flag(name) { return process.argv.includes(`--${name}`); }
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function words(value) {
  return String(value || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/).filter(word => word.length >= 3 && !STOP.has(word));
}
function performerWords(lead) {
  return new Set((lead?.performers || []).flatMap(name => words(name)));
}
function gateSupported(best) {
  if (!best) return { supported: false, reasons: ['no_best'] };
  if (best.watermark_profile) return { supported: true, profile: true, reasons: ['watermark_profile'] };
  const metrics = best.metrics || {};
  const reasons = [];
  if (best.catalog_scene) {
    if (best.catalog_tier === 'A') reasons.push('catalog_tier_a');
    if (best.catalog_tier === 'B' && ((best.catalog_metrics?.specific_performer_hits || []).length
      || Number(best.catalog_metrics?.title_jaccard || 0) >= 0.6)) reasons.push('catalog_tier_b_grounded');
    return { supported: reasons.length > 0, reasons };
  }
  if (metrics.exact_title_match && Number(metrics.performer_hits || 0) >= 1) reasons.push('exact_title_with_performer');
  if (Number(metrics.title_overlap || 0) >= 0.8 && Number(metrics.performer_hits || 0) >= 1) reasons.push('high_title_with_performer');
  if (Number(metrics.result_title_coverage || 0) >= 0.8 && Number(metrics.performer_hits || 0) >= 1
    && (metrics.title_tokens || []).length >= 2 && (metrics.result_title_tokens || []).length >= 2) {
    reasons.push('result_title_coverage_with_performer');
  }
  return { supported: reasons.length > 0, reasons };
}
function independentSupport(lead, best) {
  if (!best?.url) return { overlap: 0, coverage: 0, performer_hit: false };
  const title = cleanLeadTitle(String(lead?.title || ''), lead?.sources?.[0]?.url || '');
  const leadTokens = [...new Set(words(title).filter(token => !performerWords(lead).has(token)))];
  const resultTokens = [...new Set(words(`${best.title || ''} ${best.snippet || ''} ${best.url || ''}`))];
  const common = leadTokens.filter(token => resultTokens.includes(token)).length;
  const overlap = leadTokens.length ? common / leadTokens.length : 0;
  const coverage = resultTokens.length ? common / resultTokens.length : 0;
  const text = `${best.title || ''} ${best.snippet || ''} ${best.url || ''}`.toLowerCase();
  const performerHit = (lead?.performers || []).some(name => text.includes(String(name).toLowerCase()));
  return { overlap: Number(overlap.toFixed(3)), coverage: Number(coverage.toFixed(3)), performer_hit: performerHit };
}
function auditLead(taskId, lead) {
  const result = { task_id: taskId, title: lead.title || null, status: lead.status || null,
    best_url: lead.best?.url || null, provider: lead.provider || null,
    catalog_scene: Boolean(lead.best?.catalog_scene), profile: Boolean(lead.best?.watermark_profile) };
  if (lead.status !== 'official_found') return { ...result, outcome: 'not_found' };
  if (!lead.best) return { ...result, outcome: 'false_positive', reasons: ['missing_best'] };
  const gate = gateSupported(lead.best);
  const independent = independentSupport(lead, lead.best);
  result.gate = gate;
  result.independent = independent;
  if (gate.profile) return { ...result, outcome: 'profile' };
  if (gate.supported) return { ...result, outcome: 'supported', scene: true };
  return { ...result, outcome: 'false_positive', scene: true,
    reasons: [...gate.reasons, ...(independent.overlap < 0.4 ? ['low_title_overlap'] : [])] };
}
function stamp() { return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-'); }
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try { fs.renameSync(temporary, file); } catch { fs.rmSync(file, { force: true }); fs.renameSync(temporary, file); }
}

const limit = Number(arg('limit', '30'));
if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('--limit must be 1–200');
const onlyTasks = String(arg('tasks', '')).split(',').map(value => value.trim()).filter(Boolean);
const itemsDir = path.join(ROOT, 'research/items');
const taskIds = onlyTasks.length ? onlyTasks : fs.readdirSync(itemsDir).filter(name => /^TW-/.test(name));
const rows = [];
for (const taskId of taskIds.sort()) {
  const document = readJson(path.join(itemsDir, taskId, 'official-page-leads.json'), null);
  for (const lead of document?.leads || []) rows.push(auditLead(taskId, lead));
}
rows.sort((left, right) => left.task_id.localeCompare(right.task_id)
  || String(left.title || '').localeCompare(String(right.title || '')));
const sample = rows.slice(0, limit);
const summary = { schema_version: 1, generated_at_utc: new Date().toISOString(),
  tasks: taskIds.length, leads_available: rows.length, sampled: sample.length, limit,
  statuses: Object.fromEntries(['supported', 'profile', 'false_positive', 'not_found']
    .map(key => [key, sample.filter(row => row.outcome === key).length])),
  false_positives: sample.filter(row => row.outcome === 'false_positive'),
  sample, cloud_writes: 0 };
const sceneFound = summary.statuses.supported + summary.statuses.false_positive;
summary.precision_scene = sceneFound ? Number((summary.statuses.supported / sceneFound).toFixed(4)) : null;
summary.acceptance = { sample_ok: sample.length >= 30, precision_ok: summary.precision_scene == null || summary.precision_scene >= 0.9 };
const runId = arg('run-id', `official-precision-audit-${stamp()}`);
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(runId) || runId.includes('..')) throw new Error('INVALID_RUN_ID');
const summaryPath = path.join(ROOT, 'runs', runId, 'summary.json');
if (flag('write')) writeJsonAtomic(summaryPath, summary);
console.log(JSON.stringify({ run_id: runId, summary_ref: flag('write') ? path.relative(ROOT, summaryPath).replaceAll('\\', '/') : null,
  sampled: summary.sampled, statuses: summary.statuses, precision_scene: summary.precision_scene,
  acceptance: summary.acceptance, false_positives: summary.false_positives.slice(0, 10), cloud_writes: 0 }, null, 2));
if (!summary.acceptance.sample_ok || !summary.acceptance.precision_ok) process.exitCode = 1;
