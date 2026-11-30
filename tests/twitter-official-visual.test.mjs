import test from 'node:test';
import assert from 'node:assert/strict';
import { officialVisualStatus } from '../scripts/lib/official-visual-verify.mjs';

test('official visual status only verifies when the SIFT/edge gate passes', () => {
  const pass = officialVisualStatus({ signals: { sift_inliers: 20, sift_good: 40, edge: 0.74 }, score: 120 });
  assert.equal(pass.status, 'verified');
  assert.equal(pass.auto_confirm_eligible, true);
  const fail = officialVisualStatus({ signals: { sift_inliers: 19, sift_good: 40, edge: 0.74 }, score: 116 });
  assert.equal(fail.status, 'needs_review');
  assert.equal(fail.checks.sift_inliers, false);
  assert.equal(officialVisualStatus(null).status, 'unavailable');
});
