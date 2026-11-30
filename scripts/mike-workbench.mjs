#!/usr/bin/env node
/** Loopback-only Mike strong-match workbench. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMikeWorkbenchServer, mikeWorkbenchAddress } from './lib/mike-workbench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const results = path.resolve(arg('results', path.join(ROOT, 'runs/mike-strong-match-20261025/results-sprites.json')));
const port = Number(arg('port', '8789'));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port');
const host = arg('host', '127.0.0.1');
if (host !== '127.0.0.1') throw new Error('Mike workbench must bind to 127.0.0.1');
const labelsDir = arg('labels-dir', 'data/mike/labels');
const batchState = arg('batch-state', null);
const pageTitle = arg('title', 'Mike 强匹配');
const server = await createMikeWorkbenchServer({
  root: ROOT, resultsFile: results, labelsDir, batchStateFile: batchState, pageTitle, port, host,
});
console.log(JSON.stringify({ workbench: mikeWorkbenchAddress(server), results, cloud_writes: 0 }, null, 2));
