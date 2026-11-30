import test from 'node:test';
import assert from 'node:assert/strict';
import { rankFramesByScore } from '../scripts/lib/frame-quality-select.mjs';

test('quality ranking selects the highest-scoring frames and keeps a stable fallback order', () => {
  const ranked = rankFramesByScore([
    { path: 'a.png', score: 1.2 },
    { path: 'b.png', score: 3.1 },
    { path: 'c.png', score: 2.0 },
    { path: 'd.png', score: -1 },
  ], { limit: 3 });
  assert.deepEqual(ranked.map(row => row.path), ['b.png', 'c.png', 'a.png']);
  assert.deepEqual(rankFramesByScore([{ path: 'x', score: 0 }, { path: 'y', score: 0 }], { limit: 2 })
    .map(row => row.path), ['x', 'y']);
});
