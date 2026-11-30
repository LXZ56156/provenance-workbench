#!/usr/bin/env python3
"""Hierarchical Spatio-Temporal Graph Cluster Merger for Video Shots.

Solves the core challenge of distinguishing "Intra-scene Camera Cuts (same scene)"
from "Inter-scene Compilations (real multi-scene mashup)".

Implements 4 rigorous physical & mathematical criteria:
1. Face Identity Continuity (InsightFace cosine >= 0.65 -> hard lock as same scene)
2. Environmental & Palette DNA (Background DINO >= 0.72 & Bhattacharyya <= 0.25 -> intra-room camera switch)
3. Sliding-Window RRF Consensus (Reciprocal Rank Fusion; >70% window agreement -> single scene)
4. Min-Duration Snapping (<6s cuts snapped into adjacent shots; compilation requires >=8s each & orthogonal transition)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from lib.visual_identity import face_vectors, dino_vector


def extract_palette_histogram(img_path: str | Path, bins: int = 16) -> np.ndarray | None:
    """Extract normalized 3D RGB color histogram for palette DNA comparison."""
    p = str(ROOT / img_path if not Path(img_path).is_absolute() else img_path)
    img = cv2.imread(p)
    if img is None:
        return None
    # Resize for efficiency
    img_small = cv2.resize(img, (160, 160))
    hist = cv2.calcHist([img_small], [0, 1, 2], None, [bins, bins, bins], [0, 256, 0, 256, 0, 256])
    cv2.normalize(hist, hist)
    return hist.flatten()


def bhattacharyya_distance(hist1: np.ndarray, hist2: np.ndarray) -> float:
    """Compute Bhattacharyya distance between two normalized histograms [0, 1]."""
    if hist1 is None or hist2 is None or len(hist1) != len(hist2):
        return 1.0
    # D_B = sqrt( 1 - sum(sqrt(p * q)) )
    overlap = np.sum(np.sqrt(np.clip(hist1 * hist2, 0.0, None)))
    return float(np.sqrt(max(0.0, 1.0 - overlap)))


class HierarchicalShotClusterMerger:
    def __init__(
        self,
        min_shot_duration: float = 6.0,
        min_compilation_segment_duration: float = 8.0,
        face_continuity_threshold: float = 0.65,
        bg_dino_continuity_threshold: float = 0.72,
        palette_distance_threshold: float = 0.25,
        candidate_consensus_threshold: float = 0.70,
    ):
        self.min_shot_duration = min_shot_duration
        self.min_compilation_segment_duration = min_compilation_segment_duration
        self.face_continuity_threshold = face_continuity_threshold
        self.bg_dino_threshold = bg_dino_continuity_threshold
        self.palette_distance_threshold = palette_distance_threshold
        self.consensus_threshold = candidate_consensus_threshold

    def compute_shot_features(self, shot: dict) -> dict:
        """Extract multi-modal DNA for a shot: faces, background DINO, color palette."""
        frames = shot.get("frames", [])
        face_list = []
        dino_list = []
        hist_list = []

        for f in frames:
            p = ROOT / f if not Path(f).is_absolute() else Path(f)
            if not p.exists():
                continue
            # 1. Face vectors
            f_vecs = face_vectors(p)
            face_list.extend(f_vecs)

            # 2. DINO vector (scene/room background context)
            d_vec = dino_vector(p)
            if d_vec is not None:
                dino_list.append(d_vec)

            # 3. Palette histogram
            hist = extract_palette_histogram(p)
            if hist is not None:
                hist_list.append(hist)

        # Average DINO vector
        avg_dino = None
        if dino_list:
            avg_dino = np.mean(dino_list, axis=0)
            avg_dino /= (np.linalg.norm(avg_dino) + 1e-7)

        # Average Palette hist
        avg_hist = None
        if hist_list:
            avg_hist = np.mean(hist_list, axis=0)
            avg_hist /= (np.sum(avg_hist) + 1e-7)

        return {
            "faces": face_list,
            "dino": avg_dino,
            "palette": avg_hist,
        }

    def evaluate_boundary(self, shot_a: dict, feat_a: dict, shot_b: dict, feat_b: dict) -> dict:
        """Evaluate physical continuity across a potential cut between Shot A and Shot B."""
        # 1. Face Identity Consistency
        max_face_sim = 0.0
        face_detected = False
        if feat_a["faces"] and feat_b["faces"]:
            face_detected = True
            for fa in feat_a["faces"]:
                for fb in feat_b["faces"]:
                    sim = float(np.dot(fa, fb))
                    if sim > max_face_sim:
                        max_face_sim = sim

        face_locked = face_detected and (max_face_sim >= self.face_continuity_threshold)

        # 2. Environmental & Palette DNA
        dino_sim = 0.0
        if feat_a["dino"] is not None and feat_b["dino"] is not None:
            dino_sim = float(np.dot(feat_a["dino"], feat_b["dino"]))

        bhatt_dist = 1.0
        if feat_a["palette"] is not None and feat_b["palette"] is not None:
            bhatt_dist = bhattacharyya_distance(feat_a["palette"], feat_b["palette"])

        env_dna_locked = (dino_sim >= self.bg_dino_threshold) and (bhatt_dist <= self.palette_distance_threshold)

        # 3. Duration check
        dur_a = float(shot_a.get("duration", 0.0))
        dur_b = float(shot_b.get("duration", 0.0))
        short_snapped = (dur_a < self.min_shot_duration) or (dur_b < self.min_shot_duration)

        # Merge decision
        # If face is identical -> MUST merge (hard lock)
        # If env DNA is identical -> MUST merge (camera switch within same room)
        # If either shot < 6s -> MUST snap
        should_merge = face_locked or env_dna_locked or short_snapped
        
        reasons = []
        if face_locked:
            reasons.append(f"face_identity_lock(sim={max_face_sim:.3f}>={self.face_continuity_threshold})")
        if env_dna_locked:
            reasons.append(f"env_palette_lock(dino={dino_sim:.3f},bhatt={bhatt_dist:.3f})")
        if short_snapped:
            reasons.append(f"min_duration_snap(dur_a={dur_a:.1f}s,dur_b={dur_b:.1f}s<{self.min_shot_duration}s)")

        return {
            "should_merge": should_merge,
            "face_sim": max_face_sim,
            "face_locked": face_locked,
            "dino_sim": dino_sim,
            "bhatt_dist": bhatt_dist,
            "env_locked": env_dna_locked,
            "short_snapped": short_snapped,
            "reasons": reasons,
        }

    def sliding_window_consensus(self, shots: list[dict]) -> tuple[str | None, float, dict]:
        """Perform Reciprocal Rank Fusion (RRF) across all shots' candidate pools."""
        rrf_scores = defaultdict(float)
        shot_top_cands = []

        for shot in shots:
            cands = shot.get("candidates") or []
            if not cands:
                continue
            shot_cand_ids = []
            for rank, c in enumerate(cands[:5]):
                sid = c.get("scene_id")
                if not sid:
                    continue
                shot_cand_ids.append(sid)
                # RRF formula: 1 / (60 + rank)
                rrf_scores[sid] += 1.0 / (60.0 + rank)
            if shot_cand_ids:
                shot_top_cands.append(shot_cand_ids)

        if not rrf_scores or not shot_top_cands:
            return None, 0.0, {}

        # Best overall candidate scene
        best_scene = max(rrf_scores.keys(), key=lambda s: rrf_scores[s])
        
        # Calculate consensus ratio: fraction of shots that have best_scene in their top-3
        matching_shots = 0
        for top_ids in shot_top_cands:
            if best_scene in top_ids[:3]:
                matching_shots += 1

        consensus_ratio = matching_shots / len(shot_top_cands) if shot_top_cands else 0.0

        return best_scene, consensus_ratio, dict(rrf_scores)

    def merge_video_shots(self, shots: list[dict]) -> dict:
        """Merge a sequence of temporal shots into cohesive scene segments.
        
        Returns structured analysis including single-scene consensus vs compilation conclusion.
        """
        if not shots:
            return {
                "is_compilation": False,
                "decision": "single_scene",
                "consensus_scene_id": None,
                "consensus_ratio": 0.0,
                "segment_count": 0,
                "segments": [],
                "reason": "no_shots",
            }

        # 0. Global Sliding-Window Consensus check first
        best_scene, consensus_ratio, rrf_scores = self.sliding_window_consensus(shots)
        if consensus_ratio >= self.consensus_threshold and best_scene:
            # Overwhelming majority of shots point to the same scene
            # Merge all shots into a single unified scene!
            all_frames = []
            min_sec = float(shots[0].get("start_seconds", 0.0))
            max_sec = float(shots[-1].get("end_seconds", shots[-1].get("start_seconds", 0.0) + shots[-1].get("duration", 0.0)))
            for s in shots:
                all_frames.extend(s.get("frames", []))
            
            return {
                "is_compilation": False,
                "decision": "single_scene",
                "consensus_scene_id": best_scene,
                "consensus_ratio": round(consensus_ratio, 4),
                "segment_count": 1,
                "segments": [{
                    "segment_id": 1,
                    "start_seconds": min_sec,
                    "end_seconds": max_sec,
                    "duration": round(max_sec - min_sec, 2),
                    "frames": sorted(set(all_frames)),
                    "recommended_scene_id": best_scene,
                    "consensus_ratio": round(consensus_ratio, 4),
                    "shot_count": len(shots),
                    "merge_reason": f"sliding_window_consensus({consensus_ratio*100:.1f}%>={self.consensus_threshold*100:.0f}%)",
                }],
                "reason": f"overwhelming_consensus_single_scene({best_scene}, ratio={consensus_ratio:.2f})",
            }

        # 1. Feature extraction for each shot
        shot_features = [self.compute_shot_features(s) for s in shots]

        # 2. Sequential Spatio-Temporal Graph clustering
        clusters = [[0]]  # List of lists of shot indices
        
        for i in range(len(shots) - 1):
            curr_idx = i
            next_idx = i + 1
            boundary = self.evaluate_boundary(
                shots[curr_idx], shot_features[curr_idx],
                shots[next_idx], shot_features[next_idx]
            )

            if boundary["should_merge"]:
                # Append to current cluster
                clusters[-1].append(next_idx)
            else:
                # Orthogonal transition detected -> new cluster
                clusters.append([next_idx])

        # 3. Min-duration filtering and snapping of clusters
        # Clusters with total duration < min_compilation_segment_duration must be merged into adjacent
        merged_clusters = []
        for cluster in clusters:
            c_dur = sum(float(shots[idx].get("duration", 0.0)) for idx in cluster)
            if not merged_clusters:
                merged_clusters.append(cluster)
            elif c_dur < self.min_compilation_segment_duration:
                # Snap short cluster to previous cluster
                merged_clusters[-1].extend(cluster)
            else:
                merged_clusters.append(cluster)

        # 4. Formulate output segments
        segments = []
        for seg_idx, cluster in enumerate(merged_clusters, 1):
            cluster_shots = [shots[idx] for idx in cluster]
            seg_frames = []
            for s in cluster_shots:
                seg_frames.extend(s.get("frames", []))
            
            s_start = float(cluster_shots[0].get("start_seconds", 0.0))
            s_end = float(cluster_shots[-1].get("end_seconds", cluster_shots[-1].get("start_seconds", 0.0) + cluster_shots[-1].get("duration", 0.0)))
            
            # Segment-level candidate consensus
            seg_best, seg_ratio, _ = self.sliding_window_consensus(cluster_shots)

            segments.append({
                "segment_id": seg_idx,
                "start_seconds": s_start,
                "end_seconds": s_end,
                "duration": round(s_end - s_start, 2),
                "frames": sorted(set(seg_frames)),
                "recommended_scene_id": seg_best,
                "consensus_ratio": round(seg_ratio, 4),
                "shot_count": len(cluster),
            })

        is_comp = len(segments) > 1
        decision = "compilation" if is_comp else "single_scene"

        return {
            "is_compilation": is_comp,
            "decision": decision,
            "consensus_scene_id": best_scene if not is_comp else None,
            "consensus_ratio": round(consensus_ratio, 4),
            "segment_count": len(segments),
            "segments": segments,
            "reason": f"graph_clustered_{len(segments)}_segments" if is_comp else "single_scene_merged",
        }


def main():
    parser = argparse.ArgumentParser(description="Test Spatio-Temporal Graph Shot Merger.")
    parser.add_argument("--json", help="Path to input shots JSON")
    args = parser.parse_args()

    merger = HierarchicalShotClusterMerger()
    if args.json:
        with open(args.json, "r", encoding="utf-8") as f:
            shots = json.load(f)
        result = merger.merge_video_shots(shots)
        print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
