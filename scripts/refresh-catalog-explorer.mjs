#!/usr/bin/env node
/** Refresh the catalog explorer index from the current catalog and Mike set. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePythonExecutable } from './lib/workspace-services.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const python = resolvePythonExecutable();
const visionPython = process.env.VISION_PYTHON || path.join(
  ROOT, '.venv-vision', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const commands = [
  [python, ['-I', 'scripts/export-mike-scene-set.py']],
];
if (fs.existsSync(visionPython)) {
  commands.push([visionPython, ['-I', 'scripts/audit-preview-images.py', '--incremental']]);
} else {
  console.error(`warning: ${visionPython} not found; reusing existing black-previews.json`);
}
const stageMode = process.argv.includes('--stage') || process.env.EXPLORER_STAGE === '1';
const stageFlags = stageMode ? ['--stage'] : [];
commands.push(
  [python, ['-I', 'scripts/build-scene-equivalents.py']],
  [process.execPath, ['scripts/build-explorer-index.mjs', ...stageFlags]],
  [process.execPath, ['scripts/build-source-registry.mjs', ...stageFlags]],
);
for (let idx = 0; idx < commands.length; idx += 1) {
  const [command, args] = commands[idx];
  console.log(`[STAGE ${idx + 1}/${commands.length}] ${path.basename(args[args.length - 1] || args[0] || command)}`);
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', shell: false });
  if (result.error) {
    console.error(`failed to start ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} exited with ${result.status}`);
    process.exit(result.status || 1);
  }
}
const targetRel = stageMode ? 'data/catalog-explorer/explorer.sqlite.next' : 'data/catalog-explorer/explorer.sqlite';
if (!fs.existsSync(path.join(ROOT, targetRel)) && !fs.existsSync(path.join(ROOT, 'data/catalog-explorer/explorer.sqlite.next'))) {
  console.error(`${targetRel} was not created`);
  process.exit(1);
}
console.log(JSON.stringify({ refreshed: true, explorer: targetRel, staged: stageMode, cloud_writes: 0, cloud_writes_note: 'build_time_zero_runtime_recorded' }, null, 2));
