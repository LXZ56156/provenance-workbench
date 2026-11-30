#!/usr/bin/env node
/**
 * One-click image search through the existing Edge session.
 *
 * Usage:
 *   node scripts/image-search-bridge.mjs --metadata <metadata.json> --run <runId> --worker <workerId> \
 *     [--engines google_lens] [--upload-base <dir>] [--bridge-bin <path>] [--out <file>]
 *
 * The bridge controls the user's existing Edge through the ChatGPT extension.
 * It does not launch a second browser and does not bypass captcha or policy gates.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CodexBridgeClient } from './lib/codex-bridge-client.mjs';
import { CodexBridgeCua } from './lib/cua-bridge-adapter.mjs';
import { ImageSearchRunner, summarizeImageSearch } from './image-search-runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

const metadataPath = arg('metadata');
if (!metadataPath) fail('--metadata is required');
const run = arg('run', 'image-search-bridge');
const worker = arg('worker', 'coordinator');
const engines = arg('engines', 'google_lens').split(',').map(value => value.trim()).filter(Boolean);
const maxCollects = Number(arg('max-collects', '8'));
const retryDelayMs = Number(arg('retry-delay', '750'));
const uploadBase = path.resolve(arg('upload-base', path.join(ROOT, 'runs', 'image-search-bridge-uploads')));
const bridgeBin = arg('bridge-bin', null);
const outPath = path.resolve(arg('out', path.join(ROOT, 'runs', run, 'workers', worker, 'bridge-result.json')));

if (!engines.every(engine => ['google_lens', 'yandex'].includes(engine))) fail(`Unsupported --engines: ${engines.join(',')}`);
if (!Number.isSafeInteger(maxCollects) || maxCollects < 1 || maxCollects > 8) fail('--max-collects must be 1–8');
if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 10000) fail('--retry-delay must be 0–10000');

let metadata;
try {
  metadata = JSON.parse(fs.readFileSync(path.resolve(metadataPath), 'utf8'));
} catch (error) {
  fail(`cannot read metadata: ${error.message}`);
}
if (!metadata?.path || !metadata?.sha256 || !metadata?.bytes) fail('metadata requires path, sha256, bytes');

const absoluteImage = path.resolve(ROOT, metadata.path);
if (!fs.existsSync(absoluteImage)) fail(`image does not exist: ${absoluteImage}`);
const actualBytes = fs.statSync(absoluteImage).size;
if (actualBytes !== Number(metadata.bytes)) fail(`metadata bytes ${metadata.bytes} != actual ${actualBytes}`);
const crypto = await import('node:crypto');
const actualSha = crypto.createHash('sha256').update(fs.readFileSync(absoluteImage)).digest('hex');
if (actualSha !== String(metadata.sha256).toLowerCase()) fail(`metadata sha256 ${metadata.sha256} != actual ${actualSha}`);
if (!absoluteImage.startsWith(ROOT + path.sep)) fail(`image is outside the project root: ${absoluteImage}`);

const normalized = {
  ...metadata,
  path: path.relative(ROOT, absoluteImage).replaceAll('\\', '/'),
  sha256: actualSha,
  bytes: actualBytes,
};

const client = new CodexBridgeClient({ bin: bridgeBin, uploadBase, profile: 'full' });
let cua = null;
let result;
try {
  await client.init();
  cua = new CodexBridgeCua({ client, root: ROOT, uploadBase });
  const runner = await ImageSearchRunner.fromExistingEdge({ root: ROOT, cua, run, worker });
  const skipEngines = ['google_lens', 'yandex'].filter(engine => !engines.includes(engine));
  result = await runner.runImage(normalized, { maxCollects, retryDelayMs, skipEngines });
  const summary = summarizeImageSearch(result);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ metadata: normalized, run, worker, summary, result }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  console.error(`result written to ${outPath}`);
} catch (error) {
  console.error(`ERROR: ${error?.stack || error}`);
  process.exitCode = 1;
} finally {
  if (cua) { try { await cua.closeAllTabs(); } catch {} }
  await client.close();
}
