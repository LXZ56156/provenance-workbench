import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rankFrameRecords, readQualityFrames } from '../scripts/lib/frame-quality.mjs';

test('ranks frames by quality score and keeps a bounded top three', () => {
  const ranked = rankFrameRecords([
    { path: 'a.png', score: 1.2 }, { path: 'b.png', score: 3.4 }, { path: 'c.png', score: 2.1 },
    { path: 'd.png', score: 0.4 },
  ], 3);
  assert.deepEqual(ranked.map(row => row.path), ['b.png', 'c.png', 'a.png']);
});

test('reads only existing quality-index paths and ignores malformed entries', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-quality-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'state/auto'), { recursive: true });
  fs.writeFileSync(path.join(root, 'one.png'), 'x');
  fs.writeFileSync(path.join(root, 'state/auto/frame-quality.json'), JSON.stringify({
    schema_version: 1, tasks: { 'TW-1': [{ path: 'one.png', score: 2 }, { path: 'missing.png', score: 1 }, 'bad'],
      'TW-2': 'not-an-array' },
  }));
  assert.deepEqual(readQualityFrames(root, 'TW-1'), [path.join(root, 'one.png')]);
  assert.deepEqual(readQualityFrames(root, 'TW-2'), []);
  assert.deepEqual(readQualityFrames(root, 'TW-3'), []);
});
