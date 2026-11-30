/**
 * Precision-first auto gate for Mike scene candidates.
 *
 * SIFT top-1 is not trustworthy on close-up adult frames: same-performer skin
 * and pose can produce 70+ valid inliers for a different scene. Rank on
 * clothing colour + DINO, then use exact geometry only as a tie-break when it
 * agrees semantically.
 */

export function candidateScore(candidate) {
  // A candidate whose outfit agrees with several target frames is more
  // trustworthy than one inflated by a single lucky frame/preview pair.
  return (candidate?.outfit_best || 0)
    + 0.1 * (candidate?.dino_best || 0)
    + 0.02 * (candidate?.outfit_frames_hit_50 || 0);
}

export function autoPick(candidates, { strict = false } = {}) {
  const scored = [...(candidates || [])].sort((left, right) => candidateScore(right) - candidateScore(left));
  if (strict) {
    // Broad task-level candidate sets contain many unrelated scenes whose
    // colour can look similar. Restrict the decision to candidates with valid
    // exact geometry, then require semantic/colour agreement.
    const exact = scored.filter(candidate => candidate.signals?.dimensions?.exact_local);
    if (!exact.length) return { top: null, score: 0, margin: 0, auto: false };
    const top = exact[0];
    const second = exact[1] || null;
    const score = candidateScore(top);
    const margin = score - (second ? candidateScore(second) : 0);
    // TW-0076 was user-confirmed wrong at outfit 0.521 (tattoos differed):
    // 0.50 is too low for a task-level auto confirmation.
    const auto = Boolean((top.outfit_best || 0) >= 0.60
      && (top.dino_best || 0) >= 0.55
      && margin >= 0.10);
    return { top, score, margin, auto };
  }
  let top = scored[0] || null;
  if (top && !top.signals?.dimensions?.exact_local) {
    const exact = scored.find(candidate => candidate.signals?.dimensions?.exact_local
      && (candidate.outfit_best || 0) >= 0.60
      && (top.outfit_best || 0) - (candidate.outfit_best || 0) <= 0.05
      && (candidate.dino_best || 0) > (top.dino_best || 0));
    if (exact) top = exact;
  }
  const second = scored.find(candidate => candidate.scene_id !== top?.scene_id) || null;
  const score = candidateScore(top);
  const margin = top ? score - (second ? candidateScore(second) : 0) : 0;
  // A single candidate with exact geometry and a matching DINO scene is safe
  // even when its outfit colour is less saturated (e.g. a gold outfit).
  if (scored.length === 1 && top?.signals?.dimensions?.exact_local
      && (top.dino_best || 0) >= 0.55) {
    return { top, score, margin, auto: true };
  }
  // Segment-level sets are already constrained by performer+studio, so a
  // colour/DINO pick with a clear margin is reviewable without exact geometry.
  const auto = Boolean(top
    && margin >= 0.10
    && (top.outfit_best || 0) >= 0.45
    && (top.dino_best || 0) >= 0.55
    && (top.signals?.dimensions?.exact_local || (top.outfit_best || 0) >= 0.65));
  return { top, score, margin, auto };
}
