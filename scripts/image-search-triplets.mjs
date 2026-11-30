import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImageSearchTriplets } from './lib/image-search-triplets.mjs';
import { tripletTimes } from './lib/image-search-triplet-policy.mjs';

export async function main(args = process.argv.slice(2)) {
  const [action, filename] = args;
  if (!['plan', 'prepare', 'status', 'request-second-round'].includes(action) || !filename) {
    console.error('Usage: node scripts/image-search-triplets.mjs plan|prepare|status|request-second-round <config.json> [--decision FILE] [--root DIR]'); return 1;
  }
  try {
    const config = JSON.parse(await fs.readFile(path.resolve(filename), 'utf8'));
    if (action === 'plan') {
      const maxRounds = config.max_rounds ?? 2;
      if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > 2) throw new Error('Invalid triplet max_rounds');
      console.log(JSON.stringify({ groups: config.groups.map(group => ({ task_id: group.task_id,
        rounds: Array.from({ length: maxRounds }, (_, round) => group.timestamps_by_round?.[round]
          ?? tripletTimes(group.duration_seconds, round)) })), cloud_requests: 0 })); return 0;
    }
    const index = args.indexOf('--root');
    const decisionIndex = args.indexOf('--decision');
    const decisionRef = decisionIndex < 0 ? null : args[decisionIndex + 1];
    const controller = await ImageSearchTriplets.open({ root: index < 0 ? process.cwd() : args[index + 1], config });
    if (action === 'request-second-round' && !decisionRef) throw new Error('--decision FILE is required');
    const result = action === 'prepare' ? await controller.prepare()
      : action === 'request-second-round' ? await controller.requestSecondRound(decisionRef) : controller.status();
    console.log(JSON.stringify(result));
    return Object.values(result.groups).some(group => group.outcome === 'preparation_blocked') ? 2 : 0;
  } catch (error) { console.error(error.message); return 2; }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
