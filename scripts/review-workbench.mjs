#!/usr/bin/env node
/** Loopback-only human review workbench for a review queue. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReviewServer, reviewAddress } from './lib/review-workbench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const queue = path.resolve(arg('queue', path.join(ROOT, 'runs/phase4-scale-20261025/review-queue.json')));
const port = Number(arg('port', '8788'));
if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('invalid --port');
const host = arg('host', '127.0.0.1');
if (host !== '127.0.0.1') throw new Error('review workbench must bind to 127.0.0.1');
const server = await createReviewServer({ root: ROOT, queueFile: queue, port, host });
console.log(JSON.stringify({ workbench: reviewAddress(server), queue, cloud_writes: 0 }, null, 2));
