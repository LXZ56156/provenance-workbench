#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildImageSearchCoverage } from './lib/image-search-coverage.mjs';

const usage = `node scripts/image-search-coverage.mjs [--root PROJECT] [--output REPORT.json] [--summary] [--limit 10]
  [--frames MANIFEST.json] [--constraints CONSTRAINTS.json] [--evidence NEW-EVIDENCE.json]
Default: read the complete local task/job cache and print full JSON. No cloud or browser access.
The optional state/image-search/coverage-index.json is loaded automatically and merged with explicit inputs.
--output writes the full report only to that explicit path; --summary prints a compact summary and queues.
--frames supplies explicit SHA-bound known frames. --evidence supplies new evidence signals, never implied by missing jobs.
--constraints preserves historical file/engine policy or age restrictions even when no modern job exists.
Research state, project summaries, jobs, leases and transactions are never modified.`;

async function main() {
  const input = process.argv.slice(2), options = {};
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '--help') { console.log(usage); return; }
    if (input[i] === '--summary') { options.summary = true; continue; }
    const key = input[i].replace(/^--/, '');
    if (!input[i].startsWith('--') || !['root', 'output', 'limit', 'frames', 'constraints', 'evidence'].includes(key)) throw new Error(`Unknown option: ${input[i]}`);
    if (!input[i + 1] || input[i + 1].startsWith('--')) throw new Error(`Missing --${key} value`);
    options[key] = input[++i];
  }
  const root = path.resolve(options.root || process.cwd()), limit = Number(options.limit || 10);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('limit must be 1..1000');
  const load = async file => JSON.parse(await fs.readFile(path.resolve(root, file), 'utf8'));
  const knownFrames = options.frames ? await load(options.frames) : [];
  const knownConstraints = options.constraints ? await load(options.constraints) : [];
  const newEvidence = options.evidence ? await load(options.evidence) : [];
  if (!Array.isArray(newEvidence)) throw new Error('New evidence must be an explicit array');
  const report = await buildImageSearchCoverage({ root, knownFrames, knownConstraints, newEvidence });
  if (options.output) {
    const output = path.resolve(root, options.output);
    // Avoid accidentally overwriting project state with a report.
    const relative = path.relative(root, output).replaceAll('\\', '/').toLowerCase();
    if (relative === 'state' || relative.startsWith('state/')) throw new Error('Coverage output cannot overwrite state/');
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify(options.summary ? { ...report.summary, report_path: options.output ? path.resolve(root, options.output) : null,
    priority_queue_items: report.priority_queue.slice(0, limit), reconciliation_queue_items: report.reconciliation_queue.slice(0, limit) } : report, null, 2));
}
main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
