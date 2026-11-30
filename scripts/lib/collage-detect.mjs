import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function isCollageSignals(signals, { minScore = 3.0 } = {}) {
  return Boolean(signals?.is_collage || signals?.layout
    || (Number(signals?.sx) >= minScore && Number(signals?.sy) >= minScore));
}

export function detectCollages({ root, paths, python = null, outDir = null } = {}) {
  const executable = python || path.join(root, '.venv-vision', 'Scripts', 'python.exe');
  if (!fs.existsSync(executable)) return Promise.reject(new Error('VISION_PYTHON_MISSING'));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-I', path.join(root, 'scripts/collage-detect.py')],
      { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`collage-detect exited ${code}: ${stderr.slice(0, 300)}`));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(`invalid collage JSON: ${stdout.slice(0, 200)}`)); }
    });
    child.stdin.end(JSON.stringify({ paths: paths.map(file => path.resolve(file)),
      ...(outDir ? { out_dir: path.resolve(outDir) } : {}) }));
  });
}
