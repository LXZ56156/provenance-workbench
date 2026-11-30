# 并行任务与异步提交

并行上限为 20 个独立任务组（`state/project.json` 的 `parallel_workers`），整个项目同时最多 20 个持有搜图标签的 job。每个任务组按任务和 SHA-1 分配，研究代理只写自己的结果目录。主控负责冲突复核、共享任务状态和云盘提交；不得用主控的人工排队串行化正常搜图。

当前 Codex 任务分派以 `state/project.json#/active_codex_dispatch` 和其 `manifest_ref` 为准。按 next_action 类别组织 Twitter 批次，每组处理多条不重复任务；My Pack 由独立 worker 只读盘点并提交处置清单。主控建立有效租期并保留唯一共享状态/云盘提交权；worker 不自行 claim/commit，不直接移动或删除云盘对象。

Worker 只在自己分配的 run 结果目录记录进度；不得调用 `send_message_to_thread` 向用户、主控或其他任务发送可见消息。跨任务协调与用户进度由主控处理，避免并行 worker 产生无授权的通知。

## 领取与执行

1. 从结构化任务状态查询可执行项，按 SHA-1 主任务领取。
2. 领取记录保存 `owner`、租期、任务 `revision` 和本轮 `runId`；未到期任务不能由其他代理再次领取。
3. 任务包只包含本项字段、必要流程和证据引用。代理不要全读历史或中央 CSV。
4. 代理写 `runs/<runId>/workers/<workerId>/` 的独立结果包，列出 base revision、尝试、证据、建议状态与下一步；每次实际查询同时追加到 `state/search-ledger/<task_id>.jsonl`，格式与去重规则见[研究流程](research.md#查询账本与机械核验)。
5. 搜图脚本为每个 job 创建并持有独立标签，按独立 SHA/job 并行提交和采集，最多 20 个在途图搜 job。不要让主控逐个点击、切换或收集正常查询。每个 runner 只能操作自己记录的 tab ID；完成结果和缩略图后自动关页。失败的 job 保留其准确状态和恢复条件，其他 worker 继续。

浏览器并发以“独立 tab + 独立 job lease”为隔离边界。同 SHA 不得重复上传或由两个 worker 同时恢复；项目级持久槽位注册表把活跃 job 总数硬限制为 20。普通操作在独立 tab 并发，Yandex 窗口尺寸调整才独占共享浏览器门。Edge 可见标签总数因此最多为 40（每个 job 最多 Lens/Yandex 各一页）；终态标签确认消失后释放对应 job 槽位。

运行时验收见 `tests/image-search-integration.test.mjs` 与 `tests/image-search-slots.test.mjs`：批次同时派发 20 个 job，项目共享槽位不会超过 20；job 重新领取复用现有槽位，结果终结且精确标签确认关闭后释放。实现细节见[浏览器搜图工具](../tools/image-search-browser.md)。

## 提交

- 唯一提交者持有跨进程独占锁，检查租约和 base revision；过期结果或版本冲突先复核，不覆盖更新后的任务。
- 每个结果有稳定幂等键，同一个包重复提交不再次产生状态或云盘动作。
- 共享任务更新使用原子替换；事件按幂等键保存独立文件，代理不能并发改写总交接、进度或索引。
- 失败状态、云端操作和本地同步分别记录。云端完成、本地未完成标为 `cloud_changed_ledger_pending`。
- 一批提交完成后统一生成摘要和导出。队列由 `status/next_action/blocker/resume_condition` 读取，不解析旧 Wave 长文。
- 协调者可用 `node scripts/build-review-manifest.mjs --run <runId>` 汇总各组复核 JSON，再用 `node scripts/apply-review-batch.mjs --manifest <file> --apply` 批量重新领取并提交证据引用；默认 dry-run，已包含的引用会幂等跳过。

## 中断

租期到期只代表任务可以重新分配，不代表前一代理结果已提交，也不代表云端未变更。协调者先查提交记录，再按 [恢复流程](recovery.md) 回读；代理恢复前检查任务版本。

## 任务命令

```text
node scripts/workflow.mjs status [ID]
node scripts/workflow.mjs queue
node scripts/workflow.mjs query --id <ID>
node scripts/workflow.mjs query --path <路径>
node scripts/workflow.mjs query --hash <SHA-1>
node scripts/workflow.mjs claim <ID> --worker <W> --run <R> --ttl <秒>
node scripts/workflow.mjs result <input.json> --worker <W> --run <R>
node scripts/workflow.mjs commit <result.json>
node scripts/workflow.mjs recover [txnId]
```

`query` 定向筛选缓存；`claim` 领取任务；`commit` 由唯一提交者执行。结果包包含 `version:1`、`task_id`、`expected_revision`、`run_id`、`worker_id`、`claim_token`、`idempotency_key` 和 `patch`。`patch` 只允许状态、下一步、阻断、恢复条件和证据引用五类字段。领取返回 token 和递增后的 revision；结果必须使用该版本。旧脚本位于 `archive/legacy/scripts/`，只作历史依据，不可直接复跑；三个保留的通用兼容脚本也共用锁和阶段门禁。

`twitter_paused=true` 即使 `phase=twitter` 也禁止新领取与提交；已有本地事务仍按 recovery 收尾。`queue` 将阶段暂停、`await_` 等待证据、`blocked_`/显式 blocker 受阻、`manual_` 人工复核和缺失动作分别列出，并保留 `resume_condition`。这些分类约束状态变更，不表示线索已穷尽。**0 actionable 不等于 0 工作**：继续推进未归档项，沿现有标题、片商、演员、产品键和邻近发行记录寻找新候选；把新线索及其出处追加到对应任务或独立 worker 结果，直到唯一场次得到核实并归档，或遇到明确的单项硬阻断。`blocked_policy`、未知提交、年龄或范围限制不能用换帧、换引擎或换任务绕过；仍可继续不触碰该受限查询的独立公开文字线索。汇报队列数量时同时说明覆盖状态和下一条具体候选路线，不以“没有可推进项目”结束。

`node scripts/workflow.mjs blockers --limit 5` 在暂停期间也能按结构化方法统计阻塞、阶段暂停数与活跃租约。它是集中诊断清单，不授权执行任务；共享方法修复后，只按单项证据和恢复条件重新排入，不一次重跑整个分组。
