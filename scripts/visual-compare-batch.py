#!/usr/bin/env python3
"""Batch frame-to-candidate comparison over stdin.

Input:  {"frames": ["..."], "candidates": [{"id": "...", "images": ["..."]}]}
Output: {"results": [{"id": "...", "signals": ..., "score": ..., ...}]}

Local only. The process keeps SIFT/global caches warm across all candidates.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lib.visual_compare import compare


def main():
    try:
        payload = json.load(sys.stdin)
        frames = [Path(path).resolve() for path in payload.get("frames", [])]
        candidates = payload.get("candidates", [])
        if not frames or not isinstance(candidates, list):
            raise ValueError("frames and candidates are required")
        for frame in frames:
            if not frame.exists():
                raise ValueError(f"missing frame: {frame}")
        results = []
        for candidate in candidates:
            images = [Path(path).resolve() for path in candidate.get("images", [])]
            candidate_id = candidate.get("id")
            try:
                if not images:
                    raise ValueError("no candidate images")
                for image in images:
                    if not image.exists():
                        raise ValueError(f"missing candidate image: {image}")
                results.append({"id": candidate_id, **compare(frames, images)})
            except Exception as error:
                results.append({"id": candidate_id, "error": str(error)[:300],
                                "signals": None, "score": 0, "auto_confirm_eligible": False, "gate": None})
        print(json.dumps({"results": results}, ensure_ascii=False))
        return 0
    except Exception as error:
        print(json.dumps({"error": str(error)[:500], "results": []}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
