import test from 'node:test';
import assert from 'node:assert/strict';
import { autoConfirmEligible, rankVisualCandidates, visualScore, VISUAL_GATE } from '../scripts/lib/visual-gate.mjs';

test('auto-confirm requires both SIFT geometry and edge layout', () => {
  const pass = { siftInliers: 20, siftGood: 40, edge: 0.74 };
  assert.equal(autoConfirmEligible(pass).eligible, true);
  assert.equal(autoConfirmEligible({ ...pass, siftInliers: 19 }).eligible, false);
  assert.equal(autoConfirmEligible({ ...pass, siftGood: 39 }).eligible, false);
  assert.equal(autoConfirmEligible({ ...pass, edge: 0.7399 }).eligible, false);
  assert.deepEqual(autoConfirmEligible(pass).checks, { sift_inliers: true, sift_good: true, edge_layout: true });
  assert.equal(VISUAL_GATE.minSiftInliers, 20);
});

test('visual score is deterministic and ranks local geometry first', () => {
  assert.equal(visualScore({ siftInliers: 54, siftGood: 99 }), 315);
  const ranked = rankVisualCandidates([
    { id: 'weak', signals: { siftInliers: 8, siftGood: 30, edge: 0.9 } },
    { id: 'strong', signals: { siftInliers: 54, siftGood: 99, edge: 0.74 } },
    { id: 'middle', signals: { siftInliers: 20, siftGood: 40, edge: 0.74 } },
  ], { top: 3 });
  assert.deepEqual(ranked.map(item => item.id), ['strong', 'middle', 'weak']);
  assert.throws(() => visualScore({ siftInliers: 'x', siftGood: 1 }), /finite/);
});

test('adversarial fixture yields no false auto-confirm', () => {
  const pairs = [
    { task: 'A', same: true, signals: { siftInliers: 54, siftGood: 99, edge: 0.75 } },
    { task: 'A', same: false, signals: { siftInliers: 60, siftGood: 82, edge: 0.71 } },
    { task: 'B', same: true, signals: { siftInliers: 62, siftGood: 82, edge: 0.748 } },
    { task: 'B', same: false, signals: { siftInliers: 55, siftGood: 86, edge: 0.61 } },
    { task: 'C', same: false, signals: { siftInliers: 24, siftGood: 64, edge: 0.70 } },
    { task: 'C', same: false, signals: { siftInliers: 10, siftGood: 90, edge: 0.80 } },
  ];
  const wrong = pairs.filter(pair => !pair.same && autoConfirmEligible(pair.signals).eligible);
  const right = pairs.filter(pair => pair.same && autoConfirmEligible(pair.signals).eligible);
  assert.equal(wrong.length, 0);
  assert.equal(right.length, 2);
});
