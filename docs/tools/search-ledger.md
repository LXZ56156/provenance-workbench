# 查询账本与批次提交

账本用于机械检查“本轮查询是否真的没试过”，不替代证据、候选核验或来源结论。按任务分文件保存，单个任务同一时间只有一个 owner，避免并发写同一文件。

## 账本

路径：`state/search-ledger/<task_id>.jsonl`，每行一条尝试。

```powershell
node scripts/search-ledger.mjs append --task TW-XXXX --run <runId> --worker <workerId> --input attempt.json
node scripts/search-ledger.mjs list --task TW-XXXX [--limit 50]
node scripts/search-ledger.mjs check --task TW-XXXX --provider google --query "site:example.com \"Title\""
node scripts/search-ledger.mjs summary --run <runId>
node scripts/search-ledger.mjs validate --review runs/<runId>/coordinator/review/<group>.json
```

`attempt.json` 最少包含：

```json
{
  "provider": "google",
  "query": "site:example.com \"Title\"",
  "observed_at": "2026-10-22T00:00:00Z",
  "result_state": "candidate",
  "url": "https://example.com/result",
  "candidates": [{"url": "https://example.com/scene", "title": "Scene", "kind": "official"}],
  "supports": ["title"],
  "conflicts": ["runtime"],
  "next_route": "specific untried route",
  "evidence_ref": "runs/<runId>/workers/<worker>/report.json"
}
```

`result_state` 只接受 `candidate`、`empty`、`blocked`、`error`、`reused`。`query_hash` 由 provider 加规范化 query 生成，仅用于去重。

## 校验

`validate` 对每个 `approve` 任务检查：报告引用存在、本轮至少一条账本记录、记录了 `next_route`、组内没有重复查询、并非所有本轮查询都重复历史账本。失败返回非零退出码，不修改任务状态。

## 批次提交

```powershell
node scripts/build-review-manifest.mjs --run <runId>
node scripts/apply-review-batch.mjs --manifest runs/<runId>/coordinator/review/apply-manifest.json
node scripts/apply-review-batch.mjs --manifest runs/<runId>/coordinator/review/apply-manifest.json --apply
```

默认 dry-run；`--apply` 会为每个任务短租期领取、生成 result、写回证据引用并提交，已包含的引用幂等跳过。提交前仍须确认路线增量、覆盖、revision 与租期。工具只追加 `evidence_refs`，不改状态、下一步、blocker 或云盘。
