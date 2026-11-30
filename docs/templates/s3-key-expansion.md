# S3 key expansion review packet

You are continuing a task that has no A/B/C candidate or whose visual comparison was rejected.

## Inputs

- `runs/<runId>/groups/<groupId>/s3-<task>.json`
- `research/items/<ID>/packet.json`
- `research/items/<ID>/pipeline.json`
- `research/items/<ID>/candidates.json`
- `state/search-ledger/<ID>.jsonl`

## Rules

- Use only `packet.allowed_routes`; S3 allows at most 2 routes per round.
- Check the ledger first; never repeat the same provider/query.
- Static public text only. No player, no download, no image search, no visual comparison, no cloud write.
- Stop on login/payment/captcha/policy; record `blocked` and `resume_condition`.
- Do not infer from filenames, captions, snippets, avatars, or appearance.

## Find new keys

From the route results, extract only evidence-backed values:

- scene title / movie title
- performer names
- series
- product code / SKU

Write them into `result.json`:

```json
{
  "new_keys": {
    "titles": ["..."],
    "performers": ["..."],
    "series": ["..."],
    "product_codes": ["..."]
  }
}
```

If no new key is found, write `overall_verdict: "need_new_key"` with at least one untried route in `next_routes`; if all routes are exhausted, use `blocked` with `route_budget_exhausted` and a recovery condition.

## After applying

```powershell
node scripts/research-pipeline.mjs validate --task <ID> --result research/items/<ID>/result.json
node scripts/research-pipeline.mjs apply --task <ID> --result research/items/<ID>/result.json
node scripts/research-pipeline.mjs candidates --task <ID>
```

- If `candidates --task` produces A/B/C, continue S2/visual.
- If still S3, run the group worker again to refresh `s3-<task>.json` and continue with the next round.
- Never archive; archive is coordinator-only.
