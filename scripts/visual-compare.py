#!/usr/bin/env python3
"""Compare local frames directly against one candidate scene's preview images."""
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lib.visual_compare import compare


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--frame", action="append", required=True)
    parser.add_argument("--candidate", action="append", required=True)
    args = parser.parse_args()
    frames = [Path(path).resolve() for path in args.frame]
    candidates = [Path(path).resolve() for path in args.candidate]
    for path in frames + candidates:
        if not path.exists():
            raise SystemExit(f"missing image: {path}")
    print(json.dumps(compare(frames, candidates), indent=2))


if __name__ == "__main__":
    main()
