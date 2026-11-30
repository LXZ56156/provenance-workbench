#!/usr/bin/env node
import fs from 'node:fs/promises';
import { ImageSearchJobs } from './lib/image-search-jobs.mjs';

const usage = `node scripts/image-jobs.mjs COMMAND [ARGS] [--root PROJECT]
create META.json --run RUN --worker WORKER
status ID | list [--limit 20] | find SHA256 | plan ID
claim ID --worker WORKER --run RUN [--ttl 900]
progress ID ENGINE PATCH.json --revision N --token TOKEN --worker WORKER
result ID RESULTS.json --revision N --token TOKEN --worker WORKER
release ID --revision N --token TOKEN --worker WORKER
import META.json RESULTS.json [--run RUN --worker WORKER]
All input/output paths remain inside PROJECT. No command performs a search.`;

async function main() {
  const options = {}, args = [];
  const input = process.argv.slice(2);
  for (let i = 0; i < input.length; i++) {
    if (input[i] === '--help') { console.log(usage); return; }
    if (input[i].startsWith('--')) {
      const key = input[i].slice(2);
      if (!['root', 'worker', 'run', 'ttl', 'limit', 'revision', 'token'].includes(key)) throw new Error(`Unknown option ${key}`);
      if (!input[i + 1] || input[i + 1].startsWith('--')) throw new Error(`Missing ${key}`);
      options[key] = input[++i];
    } else args.push(input[i]);
  }
  const [command, id, second, third] = args;
  if (!command || command === 'help') { console.log(usage); return; }
  const jobs = await new ImageSearchJobs(options.root || process.cwd()).init();
  const read = async file => JSON.parse(await fs.readFile(await jobs.store.safe(file), 'utf8'));
  const credentials = { revision: Number(options.revision), token: options.token, worker: options.worker };
  let output;
  if (command === 'create') output = await jobs.create(await read(id), options);
  else if (command === 'status') output = await jobs.get(id);
  else if (command === 'list') output = await jobs.list({ limit: Number(options.limit || 20) });
  else if (command === 'find') output = await jobs.findBySha(id);
  else if (command === 'plan') output = await jobs.plan(id);
  else if (command === 'claim') output = await jobs.claim(id, { ...options, ttl: Number(options.ttl || 900) });
  else if (command === 'progress') output = await jobs.progress(id, second, await read(third), credentials);
  else if (command === 'result') output = await jobs.commitResults(id, await read(second), credentials);
  else if (command === 'release') output = await jobs.release(id, credentials);
  else if (command === 'import') output = await jobs.importReady(await read(id), await read(second), options);
  else throw new Error(`Unknown command ${command}`);
  console.log(JSON.stringify(output, null, 2));
}
main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
