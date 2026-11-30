/**
 * Deterministic visual ranking and auto-confirm gate.
 *
 * The gate is deliberately conservative: SIFT local geometry and edge layout
 * must both be strong. Passing it is necessary but not sufficient for archive;
 * Phase 3 still requires a unique official text candidate and age/authorization
 * evidence. The Python evaluator uses the same thresholds.
 */
export const VISUAL_GATE = Object.freeze({ minSiftInliers: 20, minSiftGood: 40, minEdge: 0.74 });

function finite(value, name) {
  if (!Number.isFinite(Number(value))) throw new Error(`${name} must be a finite number`);
  return Number(value);
}

export function visualScore({ siftInliers, siftGood } = {}) {
  return 4 * finite(siftInliers, 'siftInliers') + finite(siftGood, 'siftGood');
}

export function autoConfirmEligible(signals = {}, gate = VISUAL_GATE) {
  const inliers = finite(signals.siftInliers ?? 0, 'siftInliers');
  const good = finite(signals.siftGood ?? 0, 'siftGood');
  const edge = finite(signals.edge ?? 0, 'edge');
  const checks = {
    sift_inliers: inliers >= gate.minSiftInliers,
    sift_good: good >= gate.minSiftGood,
    edge_layout: edge >= gate.minEdge,
  };
  return { eligible: Object.values(checks).every(Boolean), checks, signals: { siftInliers: inliers, siftGood: good, edge } };
}

export function rankVisualCandidates(candidates, { top = 10, score = visualScore } = {}) {
  if (!Array.isArray(candidates)) throw new Error('candidates must be an array');
  if (!Number.isSafeInteger(top) || top < 1) throw new Error('top must be a positive integer');
  return candidates
    .map(candidate => ({ ...candidate, score: score(candidate.signals ?? {}) }))
    .sort((left, right) => right.score - left.score)
    .slice(0, top);
}
