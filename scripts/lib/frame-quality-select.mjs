/**
 * Rank candidate frames by the existing local quality scorer.
 * Selection only changes which already-prepared frames are searched; it never
 * downloads more media or writes task/cloud state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function rankFramesByScore(records, { limit = 3 } = {}) {
  return (records || [])
    .map((record, index) => ({ ...record, index }))
    .sort((left, right) => Number(right.score || 0) - Number(left.score || 0) || left.index - right.index)
    .slice(0, Math.max(1, limit));
}

export function scoreFramePaths({ root, paths, python = null } = {}) {
  const executable = python || path.join(root, '.venv-vision', 'Scripts', 'python.exe');
  if (!fs.existsSync(executable)) return Promise.reject(new Error('VISION_PYTHON_MISSING'));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-I', path.join(root, 'scripts/frame-quality.py')],
      { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`frame-quality exited ${code}: ${stderr.slice(0, 300)}`));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(`invalid frame-quality JSON: ${stdout.slice(0, 200)}`)); }
    });
    child.stdin.end(JSON.stringify({ paths: paths.map(file => path.resolve(file)) }));
  });
}
