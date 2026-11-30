# 来源发现流水线 CLI

`scripts/research-pipeline.mjs` 只做来源发现，不做视觉确认、不归档、不写云盘。

## 命令

```powershell
# Phase 1：建立/刷新 278 个 pipeline.json
node scripts/research-pipeline.mjs profile --no-resolve-duration

# Phase 2：用离线目录匹配重分层
node scripts/research-pipeline.mjs candidates

# Phase 3：生成 20 个以内 task packet
node scripts/research-pipeline.mjs plan --run <runId> --stage S2_TEXT_VERIFY --tiers B --limit 20

# 校验/应用 worker 结果
node scripts/research-pipeline.mjs validate --task <ID> --result research/items/<ID>/result.json
node scripts/research-pipeline.mjs apply --task <ID> --result research/items/<ID>/result.json

# 视觉素材与视觉决定
node scripts/research-pipeline.mjs visual-prepare --task <ID> --run <runId> --worker <groupId> --all
node scripts/research-pipeline.mjs visual-apply --task <ID> --result runs/<runId>/groups/<groupId>/visual-decisions/<ID>.json

# 组 worker：S2 文本 + S4 视觉准备；finalize 应用视觉决定
node scripts/research-group-worker.mjs --run <runId> --group group-01 --phase prepare
node scripts/research-group-worker.mjs --run <runId> --group group-01 --phase finalize

# 主控视觉复核；默认只写 archive-approval.json，不写云盘
node scripts/research-archive-review.mjs --task <ID> --run <runId>
```

`plan --group-size 8` 会把每 8 个任务分成一个 `group-01`、`group-02`…，写入 `runs/<runId>/dispatch.json`。子代理只处理自己的 group；视觉决定模板见 `docs/templates/visual-review.md`。

S3 任务由组 worker 写成 `runs/<runId>/groups/<groupId>/s3-<task>.json`，包含 packet、允许路线、keys 和 evidence refs。子代理执行路线后写 `result.json`（可带 `new_keys`），先 `validate` 再 `apply`；新 key 会合并进 `pipeline.keys` 和 `key_expansion`，再重跑 `candidates --task` 回 S1/S2。

# 进度与下一批
node scripts/research-pipeline.mjs progress
node scripts/research-pipeline.mjs next --stage S2_TEXT_VERIFY --tiers B --limit 20
```

阶段枚举：S0_INTAKE / S1_CANDIDATES / S2_TEXT_VERIFY / S3_KEY_EXPANSION / S4_READY_VISUAL / S5_WAIT_BLOCKED / S6_ARCHIVED。`S6_ARCHIVED` 由主控在归档成功后写入（`progress` 会单独计数），不参与 `plan` 选取。

Phase 4 的静态试点 worker：`scripts/research-worker-static.mjs --run <runId> --worker <workerId> --limit 10`。它只读取 packet 的 `official_scene` 路由、抓公开 HTML shell，不播放/下载媒体。

批次应用（协调者）：

```powershell
node scripts/research-apply-batch.mjs --run <runId>
```

它逐个 `validate`，应用通过的 result，写 `runs/<runId>/batch-final.json` 和任务 `commit-proposal.json`；不直接改任务 JSON。

## 文件

- `research/items/<ID>/pipeline.json`：当前阶段、keys、attempts、next_routes、decision。
- `research/items/<ID>/candidates.json`：A/B/C 候选、D/E weak leads、负记录。
- `research/items/<ID>/packet.json`：worker 唯一输入；最多 3 候选、6 路由。
- `research/items/<ID>/result.json`：worker 结构化输出，schema 见 `docs/templates/research-result.schema.json`。
- `research/items/<ID>/commit-proposal.json`：给协调者通过 `workflow.mjs` claim/commit 的任务 patch，不直接改任务状态。
- `runs/<runId>/dispatch.json`：批次清单。
- `state/search-ledger/<ID>.jsonl`：逐任务查询账本。

## 校验规则

`validate` 拒绝：缺字段、未知候选、未授权路由、无本轮账本、重复查询、复制旧 next route、坏 evidence ref、`confirmed_text` 无官方 URL/场次署名/两项匹配、`reject` 无冲突、`blocked` 无错误码与恢复条件。

## 边界

- 任务原来的 image-search/scope/policy blocker 只限制对应图搜动作；文字路线可独立继续，但不得提交新帧、恢复旧 Lens/Yandex 查询或绕过访问控制。
- `apply` 只写 pipeline、ledger 和 commit proposal；任务 JSON 的 patch 由协调者领取/提交。
- 视觉比对只读取目标帧和候选预览图；不下载/播放完整视频，不自动归档。
- 归档只能由主控执行：`research-archive-review.mjs` 默认只写 `archive-approval.json`；主控还必须亲自重新查看 `target_frame_refs` 与 `candidate_image_refs`，确认视觉结论一致；只有 `--execute --folder-id ... --name ...` 才会执行 `pikpak rename/mv`。
- 试点证据：`runs/research-profile-20261023/summary.json`、`runs/research-candidates-20261023/summary.json`、`runs/research-pilot-20261023/SUMMARY.md`。
