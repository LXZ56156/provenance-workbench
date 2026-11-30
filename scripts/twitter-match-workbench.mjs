#!/usr/bin/env node
/** Loopback-only My Twitter visual-match review workbench. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from './lib/mike-workbench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const runId = arg('run-id', 'twitter-match-current');
const outDir = path.join(ROOT, 'runs', runId);
const results = path.resolve(arg('results', path.join(outDir, 'results.json')));
const batchState = path.resolve(arg('batch-state', path.join(outDir, 'batch-state.json')));
const labelsDir = arg('labels-dir', 'data/twitter-match/labels');
const port = Number(arg('port', '8790'));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port');
const host = arg('host', '127.0.0.1');
if (host !== '127.0.0.1') throw new Error('workbench must bind to 127.0.0.1');
const server = await createMikeWorkbenchServer({
  root: ROOT, resultsFile: results, labelsDir, batchStateFile: batchState,
  pageTitle: 'My Twitter 视觉匹配', port, host,
  enableRunControls: true,
});
console.log(JSON.stringify({
  workbench: mikeWorkbenchAddress(server),
  results,
  batch_state: batchState,
  labels_dir: labelsDir,
  cloud_writes: 0,
}, null, 2));
