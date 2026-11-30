#!/usr/bin/env node
/**
 * One-click local automation coordinator.
 *
 *   node scripts/auto.mjs run --scope mike --until review --limit 20
 *   node scripts/auto.mjs run --apply --folder-id <id>
 *   node scripts/auto.mjs status|pause|resume|report
 *
 * Default is dry-run. A cloud write requires --apply, an approved
 * research/items/<ID>/archive-approval.json and an explicit folder id.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquireLock, releaseLock, loadState, saveState } from './lib/auto-state.mjs';
import { buildFrameIndex, runAuto } from './lib/auto-pipeline.mjs';
import { compareCandidates, resolveCandidatePreview } from './lib/auto-visual.mjs';
import { openCatalogDb } from './lib/catalog-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MATCHES = path.join(ROOT, 'research/catalogs/matches-all.json');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
function has(name) { return process.argv.includes(`--${name}`); }
function list(name) {
  const values = [];
  for (let index = 0; index < process.argv.length; index++) {
    if (process.argv[index] === `--${name}` && index + 1 < process.argv.length) {
      values.push(...process.argv[index + 1].split(',').map(value => value.trim()).filter(Boolean));
    }
  }
  return values;
}

function summarise(state) {
  if (!state) return { found: false };
  const exceptions = state.tasks.filter(task => !['applied', 'ready_for_apply'].includes(task.status))
    .map(task => ({ task_id: task.task_id, status: task.status, reason: task.reason, next_action: task.next_action,
      resume_condition: task.resume_condition }));
  return { run_id: state.run_id, status: state.status, paused: state.paused, cursor: state.cursor,
    selected: state.selected_tasks?.length || 0, counts: state.counts, cloud_writes: state.cloud_writes,
    exceptions: exceptions.slice(0, 50), exception_count: exceptions.length, updated_at_utc: state.updated_at_utc };
}

function spawnJson(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`${command} exited ${code}: ${stderr.slice(0, 800)}`));
      try { resolve(JSON.parse(stdout)); } catch (error) { reject(new Error(`invalid JSON from ${command}: ${stdout.slice(0, 500)}`)); }
    });
  });
}

async function visualQuery({ frames, candidate, candidates }) {
  const list = (Array.isArray(candidates) && candidates.length ? candidates : [candidate]).filter(item => item?.url);
  const db = openCatalogDb(path.join(ROOT, 'data/catalog.sqlite'));
  const results = [];
  const prepared = [];
  try {
    for (const item of list) {
      try {
        const resolved = await resolveCandidatePreview({ root: ROOT, candidateUrl: item.url, db, limit: 3 });
        if (!resolved.ok) {
          results.push({ scene: item, error: resolved.reason, auto_confirm_eligible: false, score: 0, signals: null });
          continue;
        }
        prepared.push({ scene: item, images: resolved.images,
          preview_images: resolved.images.map(image => path.relative(ROOT, image).replaceAll('\\', '/')) });
      } catch (error) {
        results.push({ scene: item, error: String(error?.message || error).slice(0, 300),
          auto_confirm_eligible: false, score: 0, signals: null });
      }
    }
    if (prepared.length) {
      try {
        const compared = await compareCandidates({ root: ROOT, frames, candidates: prepared.map(row => row.images) });
        prepared.forEach((row, index) => {
          const comparison = compared[index] || { error: 'comparison_missing', signals: null, score: 0,
            auto_confirm_eligible: false };
          results.push({ scene: row.scene, ...comparison, preview_images: row.preview_images });
        });
      } catch (error) {
        for (const row of prepared) results.push({ scene: row.scene, error: String(error?.message || error).slice(0, 300),
          auto_confirm_eligible: false, score: 0, signals: null, preview_images: row.preview_images });
      }
    }
  } finally { db.close(); }
  results.sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  return { results };
}

async function executeArchive({ taskId, folderId, name }) {
  const runId = path.basename(arg('run-id', 'auto')) || 'auto';
  return spawnJson(process.execPath, [path.join(ROOT, 'scripts/research-archive-review.mjs'),
    '--task', taskId, '--run', runId, '--execute', '--folder-id', folderId, '--name', name]);
}

async function commandRun({ resume = false } = {}) {
  const runId = arg('run-id', resume ? null : `auto-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  if (!runId) throw new Error('--run-id is required for resume');
  const lock = acquireLock(ROOT, runId);
  if (!lock.acquired) {
    console.error(JSON.stringify({ error: 'auto run is already active', owner: lock.owner }));
    process.exitCode = 2;
    return;
  }
  try {
    const matches = JSON.parse(fs.readFileSync(arg('matches', DEFAULT_MATCHES), 'utf8'));
    const mikeIndexFile = path.join(ROOT, 'data/mike/index.json');
    const mikeIndex = fs.existsSync(mikeIndexFile) ? JSON.parse(fs.readFileSync(mikeIndexFile, 'utf8')) : null;
    const mikeUrls = mikeIndex ? new Set([...mikeIndex.confirmed, ...mikeIndex.site_prior].map(scene => scene.url)) : null;
    const state = await runAuto({
      root: ROOT, runId, scope: arg('scope', 'mike'), limit: Number(arg('limit', '20')),
      explicitTasks: list('task').length ? list('task') : null, matches,
      candidateLimit: Number(arg('candidates', '5')),
      frameLimit: Number(arg('frame-limit', '3')),
      mikeOnly: has('mike-only'), mikeUrls,
      apply: has('apply'), folderId: arg('folder-id', null),
      visualQuery, execute: has('apply') ? executeArchive : null,
      frameIndex: buildFrameIndex(ROOT),
      simulateKillAfter: arg('simulate-kill-after', null) === null ? null : Number(arg('simulate-kill-after')),
    });
    console.log(JSON.stringify(summarise(state), null, 2));
  } finally { releaseLock(lock); }
}

async function main() {
  const command = process.argv[2] || 'status';
  const runId = arg('run-id', null);
  if (command === 'run') return commandRun();
  if (command === 'resume') {
    const state = loadState(ROOT, runId);
    if (!state) throw new Error(`auto run not found: ${runId}`);
    state.paused = false; state.status = 'running'; saveState(ROOT, state);
    return commandRun({ resume: true });
  }
  if (command === 'pause') {
    const state = loadState(ROOT, runId);
    if (!state) throw new Error(`auto run not found: ${runId}`);
    state.paused = true; state.status = 'paused'; saveState(ROOT, state);
    console.log(JSON.stringify(summarise(state), null, 2));
    return;
  }
  if (command === 'status' || command === 'report') {
    const state = loadState(ROOT, runId) || (() => {
      const dir = path.join(ROOT, 'state', 'auto');
      if (!fs.existsSync(dir)) return null;
      const files = fs.readdirSync(dir).filter(file => file.endsWith('.json')).sort();
      return files.length ? JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), 'utf8')) : null;
    })();
    console.log(JSON.stringify(summarise(state), null, 2));
    if (!state) process.exitCode = 1;
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

main().catch(error => {
  console.error(JSON.stringify({ error: String(error?.stack || error) }));
  process.exitCode = 1;
});
