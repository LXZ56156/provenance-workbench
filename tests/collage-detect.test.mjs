import test from 'node:test';
import assert from 'node:assert/strict';
import { isCollageSignals } from '../scripts/lib/collage-detect.mjs';

test('collage detector uses both center-line ratios', () => {
  assert.equal(isCollageSignals({ sx: 5.2, sy: 6.1 }), true);
  assert.equal(isCollageSignals({ sx: 5.2, sy: 2.9 }), false);
  assert.equal(isCollageSignals({ sx: 1.0, sy: 1.0 }), false);
  assert.equal(isCollageSignals({ is_collage: true }), true);
});
