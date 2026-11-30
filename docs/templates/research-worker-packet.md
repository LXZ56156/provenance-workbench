# Research worker packet

You are one worker for a single task packet. Read only your `packet.json`; do not select other tasks or change scope.

## Hard limits

- At most 3 candidates and 6 queries. Top-level `limits` in the packet is authoritative.
- Only use `allowed_routes`. One query = one provider + one exact query string.
- Check the task ledger before querying; never repeat the same provider/query.
- Static text only: no player, no download, no image search, no visual comparison, no cloud write.
- If a page asks for login, payment, captcha, or denies access, record `blocked` with an error code and stop. Do not bypass.
- Do not infer a scene from a filename, caption, search snippet, avatar, or appearance.
- Write `research/items/<ID>/result.json` even when blocked or empty; a verbal summary alone is not a result.

## Required sequence

1. Read `packet.json`, then `pipeline.json` and `candidates.json` for the same task.
2. Record `old_next_route` from `packet.old_next_routes[0]` (or `null` for the first round).
3. For each allowed route, append an entry to `state/search-ledger/<task_id>.jsonl` immediately after the query:
   `node scripts/search-ledger.mjs append --task <ID> --run <runId> --worker <workerId> --input <entry.json>`
   The entry needs `provider`, `query`, `observed_at`, `result_state`, candidates/links, supports/conflicts, and `next_route`.
4. Fill one `candidate_results` entry for every packet candidate you examined. Keep unknown fields as `null`, not guessed.
5. Set one `overall_verdict`:
   - `confirmed_text`: one official page has scene-level performer credit and at least two matching fields, with no conflict.
   - `needs_visual`: candidate exists but text cannot distinguish between scenes.
   - `reject`: candidate conflicts on performer/title/movie/runtime.
   - `need_new_key`: no A/B/C candidate survives; propose a new key route.
   - `blocked`: access control or policy; include `error_code` and `resume_condition`.
6. Write at least one concrete `next_routes` entry (provider + exact query + expected evidence), or a hard blocked condition. Do not copy the old route or a route already tried.
7. Write `result.json` matching `docs/templates/research-result.schema.json`.

## Result checklist

- `task_id`, `packet_id`, `run_id`, `worker_id`, `started_at_utc`, `completed_at_utc`.
- `attempts`: one per actual query, with route_id allowed by the packet.
- `candidate_results`: `candidate_id` must exist in the packet; include all seven check fields.
- `evidence_refs`: existing local paths (or direct official URLs for page evidence).
- `summary`: one short factual paragraph; no confirmation beyond the evidence.
