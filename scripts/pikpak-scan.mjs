#!/usr/bin/env node
import path from 'node:path';
import { WorkflowStore } from './lib/workflow-store.mjs';
import { listPage } from './lib/pikpak-cli.mjs';
import { scanInventory } from './lib/pikpak-inventory.mjs';

const usage = 'node scripts/pikpak-scan.mjs --run runs/<runId>/<scan> [--parent ID] [--recursive] [--compact] [--limit 500] [--max-pages 20]';
async function main() {
  const options = { recursive: false };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--help') { console.log(usage); return; }
    if (key === '--recursive') { options.recursive = true; continue; }
    if (key === '--compact') { options.compact = true; continue; }
    if (!['--run', '--parent', '--limit', '--max-pages'].includes(key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('INVALID_OPTIONS');
    options[key.slice(2)] = args[++i];
  }
  if (!options.run) throw new Error('MISSING_RUN');
  const rootId = options.parent || '';
  if (rootId && !/^[A-Za-z0-9_-]+$/.test(rootId)) throw new Error('INVALID_PARENT_ID');
  const store = new WorkflowStore(process.cwd());
  const scanDir = await store.safe(options.run);
  if (path.relative(store.root, scanDir).split(path.sep)[0] !== 'runs') throw new Error('RUN_MUST_BE_UNDER_RUNS');
  const limit = Number(options.limit || 500), maxPages = Number(options['max-pages'] || 20);
  if (!Number.isSafeInteger(limit) || limit < 10 || limit > 1000 || !Number.isSafeInteger(maxPages) || maxPages < 1) throw new Error('INVALID_OPTIONS');
  const result = await scanInventory({ scanDir, listPage, rootId, recursive: options.recursive, limit, maxPages });
  const {directories, ...compact} = result;
  console.log(JSON.stringify(options.compact ? compact : result, null, 2));
  if (result.failures.length) process.exitCode = 1;
}
main().catch(error => { console.error(JSON.stringify({error: /^[A-Z_]+$/.test(error.message) ? error.message : 'SCAN_FAILED'})); process.exitCode = 1; });
