# Visual review packet

For one task, read the target frame(s) and official candidate image(s), then write one visual decision.

## Inputs

- `research/items/<ID>/visual-input-<candidate_id>.json`
- `runs/<runId>/groups/<groupId>/visual-<task>.json`
- Target frame refs and candidate image refs in those files

Read only the images listed. Do not download full videos.

## Compare

Record every dimension as `match`, `conflict`, or `unknown`:

`face`, `hair`, `makeup`, `clothing`, `body`, `pose`, `scene`, `props`, `camera`.

## Decide

- `visual_confirmed`: at least two strong matches, no key conflict, and this candidate is uniquely supported.
- `visual_rejected`: at least one key conflict (face, hair/color, clothing, unique scene/prop).
- `visual_inconclusive`: one match or fewer, occlusion, low resolution, or candidates cannot be distinguished.
- `visual_capability_blocked`: images cannot be read.

Do not confirm from a single dimension or from appearance alone. Official text evidence must already exist.

## Output

Write `runs/<runId>/groups/<groupId>/visual-decisions/<task_id>.json`:

```json
{
  "schema_version": 1,
  "task_id": "TW-XXXX",
  "run_id": "<runId>",
  "worker_id": "<groupId>",
  "candidate_id": "<candidate_id>",
  "candidate_url": "<official_url>",
  "decision": "visual_confirmed",
  "dimensions": {
    "face": {"status": "match", "notes": ""},
    "hair": {"status": "match", "notes": ""},
    "makeup": {"status": "unknown", "notes": ""},
    "clothing": {"status": "unknown", "notes": ""},
    "body": {"status": "unknown", "notes": ""},
    "pose": {"status": "unknown", "notes": ""},
    "scene": {"status": "match", "notes": ""},
    "props": {"status": "unknown", "notes": ""},
    "camera": {"status": "unknown", "notes": ""}
  },
  "strong_matches": 2,
  "key_conflicts": 0,
  "target_frame_refs": ["runs/.../frame.png"],
  "candidate_image_refs": ["runs/<runId>/visual/<task>/<candidate>/candidate-1.jpg"],
  "evidence_refs": ["research/items/<ID>/visual-input-<candidate>.json"],
  "summary": "Face, hair and scene agree; no key conflict.",
  "decided_at_utc": "2026-10-23T00:00:00Z"
}
```

Then:

```powershell
node scripts/research-pipeline.mjs visual-apply --task <ID> --result <decision.json>
```

or apply the whole group:

```powershell
node scripts/research-group-worker.mjs --run <runId> --group <groupId> --phase finalize
```

## Boundaries

- Do not archive.
- Do not write `state/tasks/<ID>.json`.
- Do not write cloud state.
- Do not call the archive command.
- If uncertain, use `visual_inconclusive`; do not force confirmation.
