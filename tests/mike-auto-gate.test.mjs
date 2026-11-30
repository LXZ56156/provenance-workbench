import assert from 'node:assert/strict';
import test from 'node:test';
import { autoPick, candidateScore } from '../scripts/lib/mike-auto-gate.mjs';

const candidate = (scene_id, { exact = false, outfit = 0, dino = 0 } = {}) => ({
  scene_id,
  outfit_best: outfit,
  dino_best: dino,
  signals: { dimensions: { exact_local: exact } },
});

test('strict task gate refuses a candidate without exact geometry', () => {
  const picked = autoPick([candidate('a', { outfit: 0.9, dino: 0.9 })], { strict: true });
  assert.equal(picked.top, null);
  assert.equal(picked.auto, false);
});

test('strict task gate confirms an exact candidate with matching outfit and DINO', () => {
  const picked = autoPick([candidate('a', { exact: true, outfit: 0.62, dino: 0.60 })], { strict: true });
  assert.equal(picked.top?.scene_id, 'a');
  assert.equal(picked.auto, true);
});

test('strict task gate rejects an exact candidate whose outfit disagrees', () => {
  const picked = autoPick([candidate('a', { exact: true, outfit: 0.30, dino: 0.70 })], { strict: true });
  assert.equal(picked.auto, false);
});

test('strict task gate rejects the TW-0076 outfit level (0.521)', () => {
  const picked = autoPick([candidate('a', { exact: true, outfit: 0.521, dino: 0.58 })], { strict: true });
  assert.equal(picked.auto, false);
});

test('strict task gate rejects a weak margin between exact candidates', () => {
  const picked = autoPick([
    candidate('a', { exact: true, outfit: 0.60, dino: 0.60 }),
    candidate('b', { exact: true, outfit: 0.59, dino: 0.60 }),
  ], { strict: true });
  assert.equal(picked.auto, false);
});

test('segment gate prefers clothing colour over a SIFT-high wrong scene', () => {
  const picked = autoPick([
    candidate('sift-high-wrong', { exact: true, outfit: 0.50, dino: 0.63 }),
    candidate('outfit-right', { outfit: 0.71, dino: 0.77 }),
  ]);
  assert.equal(picked.top?.scene_id, 'outfit-right');
  assert.equal(picked.auto, true);
});

test('segment gate uses exact geometry only when DINO also improves', () => {
  const withBetterDino = autoPick([
    candidate('colour-top', { outfit: 0.70, dino: 0.60 }),
    candidate('exact', { exact: true, outfit: 0.67, dino: 0.65 }),
  ]);
  assert.equal(withBetterDino.top?.scene_id, 'exact');

  const withWorseDino = autoPick([
    candidate('colour-top', { outfit: 0.70, dino: 0.70 }),
    candidate('exact', { exact: true, outfit: 0.67, dino: 0.60 }),
  ]);
  assert.equal(withWorseDino.top?.scene_id, 'colour-top');
});

test('segment gate rejects a colour-only pick with a tiny margin', () => {
  const picked = autoPick([
    candidate('a', { outfit: 0.70, dino: 0.60 }),
    candidate('b', { outfit: 0.69, dino: 0.60 }),
  ]);
  assert.equal(picked.auto, false);
});

test('segment gate trusts a single exact candidate with a matching DINO scene', () => {
  const picked = autoPick([candidate('only', { exact: true, outfit: 0.42, dino: 0.76 })]);
  assert.equal(picked.auto, true);
  assert.equal(picked.top?.scene_id, 'only');
});

test('candidate score weights outfit above DINO', () => {
  assert.ok(candidateScore({ outfit_best: 0.7, dino_best: 0.5 })
    > candidateScore({ outfit_best: 0.5, dino_best: 0.7 }));
});

test('candidate score rewards outfit agreement across frames', () => {
  assert.ok(candidateScore({ outfit_best: 0.6, dino_best: 0.6, outfit_frames_hit_50: 4 })
    > candidateScore({ outfit_best: 0.6, dino_best: 0.6, outfit_frames_hit_50: 1 }));
});
