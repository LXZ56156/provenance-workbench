/**
 * Visual confirmation for official catalog results.
 *
 * The comparison uses existing local previews and target frames; it never
 * downloads complete media. A failed/unavailable comparison stays a review
 * signal and never becomes an automatic archive decision.
 */
import fs from 'node:fs';
import path from 'node:path';
import { compareCandidate, resolveCandidatePreview } from './auto-visual.mjs';
import { autoConfirmEligible } from './visual-gate.mjs';

export function officialVisualStatus(result, { gate = undefined } = {}) {
  if (!result) return { status: 'unavailable', reason: 'no_visual_result' };
  const signals = result.signals || {};
  const checked = autoConfirmEligible({
    siftInliers: signals.sift_inliers,
    siftGood: signals.sift_good,
    edge: signals.edge,
  }, gate);
  return {
    status: checked.eligible ? 'verified' : 'needs_review',
    score: Number(result.score || 0),
    signals,
    checks: checked.checks,
    auto_confirm_eligible: checked.eligible,
  };
}

export async function verifyOfficialCatalogResult({ root, candidateUrl, frames = [], maxImages = 2, download = true } = {}) {
  if (!candidateUrl) return { status: 'unavailable', reason: 'missing_candidate_url' };
  const existingFrames = [...new Set((frames || []).filter(Boolean))]
    .map(frame => path.resolve(root, frame)).filter(file => fs.existsSync(file)).slice(0, 3);
  if (!existingFrames.length) return { status: 'unavailable', reason: 'no_target_frames' };
  let preview;
  try {
    preview = await resolveCandidatePreview({ root, candidateUrl, limit: maxImages, download });
  } catch (error) {
    return { status: 'error', reason: 'preview_resolution_failed', error: String(error?.message || error).slice(0, 300) };
  }
  if (!preview?.ok || !preview.images?.length) {
    return { status: 'unavailable', reason: preview?.reason || 'preview_missing', scene_id: preview?.scene?.id || null };
  }
  try {
    const compared = await compareCandidate({ root, frames: existingFrames, images: preview.images });
    const status = officialVisualStatus(compared);
    return { ...status, scene_id: preview.scene?.id || null, preview_images: preview.images.length,
      compared };
  } catch (error) {
    return { status: 'error', reason: 'visual_compare_failed', scene_id: preview.scene?.id || null,
      error: String(error?.message || error).slice(0, 300) };
  }
}
