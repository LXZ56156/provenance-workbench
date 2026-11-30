#!/usr/bin/env python3
"""Run the full visual-match pipeline end to end (local only).

Steps:
1. fixed-gate auto match
2. face cosine computation for auto-accepted decisions
3. precision filter
4. site-aware recovery
5. OCR-name recovery
6. catalog actor-hint recovery
7. verified lead scene recovery
8. review contact sheets

Every step writes into one run directory; the script stops on the first
non-zero exit code. No network, no cloud writes.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PY = sys.executable


def run_step(name: str, command: list[str], dry_run: bool) -> int:
    printable = " ".join(str(part) for part in command)
    print(f"[{name}] {printable}", flush=True)
    if dry_run:
        return 0
    started = time.time()
    result = subprocess.run(command, cwd=ROOT)
    print(f"[{name}] exit={result.returncode} seconds={round(time.time() - started, 1)}", flush=True)
    return result.returncode


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-id", default=time.strftime("%Y%m%d-%H%M%S"))
    parser.add_argument("--candidates", default=str(ROOT / "data/mike/candidates.json"))
    parser.add_argument("--threshold", type=float, default=2.0)
    parser.add_argument("--margin", type=float, default=0.02)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--skip-sheets", action="store_true")
    args = parser.parse_args()
    out = ROOT / "runs" / f"visual-chain-{args.run_id}"
    out.mkdir(parents=True, exist_ok=True)
    paths = {
        "fixed": out / "decisions-fixed.json",
        "face": out / "face-cosines.json",
        "precision": out / "decisions-precision.json",
        "precision_report": out / "precision-report.json",
        "site": out / "decisions-site.json",
        "site_report": out / "site-recovery.json",
        "ocr": out / "decisions-ocr.json",
        "ocr_report": out / "ocr-recovery.json",
        "catalog": out / "decisions-final.json",
        "catalog_report": out / "catalog-hint-recovery.json",
        "lead": out / "decisions-lead.json",
        "lead_report": out / "lead-scene-recovery.json",
        "sheets": out / "sheets",
    }
    python = PY
    steps = [
        ("fixed-gate", [
            python, "-X", "utf8", "scripts/visual-match-auto.py",
            "--scorer", "fixed", "--threshold", str(args.threshold),
            "--margin", str(args.margin),
            "--out", str(paths["fixed"]),
        ]),
        ("face-cosines", [
            python, "-X", "utf8", "scripts/auto-face-veto.py",
            "--decisions", str(paths["fixed"]),
            "--out", str(paths["face"]),
        ]),
        ("precision-filter", [
            python, "-X", "utf8", "scripts/auto-precision-filter.py",
            "--decisions", str(paths["fixed"]),
            "--face-cosines", str(paths["face"]),
            "--out", str(paths["precision"]),
            "--report", str(paths["precision_report"]),
        ]),
        ("site-recovery", [
            python, "-X", "utf8", "scripts/auto-site-fallback.py",
            "--decisions", str(paths["fixed"]),
            "--precision-report", str(paths["precision_report"]),
            "--face-cosines", str(paths["face"]),
            "--out", str(paths["site"]),
            "--report", str(paths["site_report"]),
        ]),
        ("ocr-name-recovery", [
            python, "-X", "utf8", "scripts/auto-ocr-name-recovery.py",
            "--decisions", str(paths["site"]),
            "--precision-report", str(paths["precision_report"]),
            "--out", str(paths["ocr"]),
            "--report", str(paths["ocr_report"]),
        ]),
        ("catalog-hint-recovery", [
            python, "-X", "utf8", "scripts/auto-catalog-hint-recovery.py",
            "--decisions", str(paths["ocr"]),
            "--precision-report", str(paths["precision_report"]),
            "--out", str(paths["catalog"]),
            "--report", str(paths["catalog_report"]),
        ]),
        ("lead-scene-recovery", [
            python, "-X", "utf8", "scripts/auto-lead-scene-recovery.py",
            "--decisions", str(paths["catalog"]),
            "--out", str(paths["lead"]),
            "--report", str(paths["lead_report"]),
        ]),
    ]
    if not args.skip_sheets:
        steps.append(("sheets", [
            python, "-X", "utf8", "scripts/auto-decision-sheets.py",
            "--decisions", str(paths["lead"]),
            "--out-dir", str(paths["sheets"]),
        ]))
    for name, command in steps:
        code = run_step(name, command, args.dry_run)
        if code != 0:
            raise SystemExit(f"step failed: {name} (exit {code})")
    if not args.dry_run:
        decisions = json.loads(paths["lead"].read_text(encoding="utf-8"))["decisions"]
        counts = {}
        for decision in decisions:
            counts[decision["decision"]] = counts.get(decision["decision"], 0) + 1
        report = {"run_dir": str(out.relative_to(ROOT)), "threshold": args.threshold,
                  "counts": counts, "cloud_writes": 0}
        (out / "chain-summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=1),
                                                encoding="utf-8")
        print(json.dumps(report, ensure_ascii=False, indent=1))
    print(f"run dir: {out}")


if __name__ == "__main__":
    main()
