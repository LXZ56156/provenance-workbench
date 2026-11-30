# 并行任务组与视觉决定执行计划

- 状态：`in_progress`（2026-10-25；S4 首轮 28/28 完成并归档 8 个，S3 Batch-17 已收官，Batch-18 部分执行：group-03/04 完成，其余 8 组待配额恢复）
- 创建日期：2026-10-23
- 最后更新：2026-10-24
- 关联CLI手册：[研究流水线 CLI](../tools/research-pipeline.md)
- 范围：来源发现 + 子代理视觉决定；归档只由主控执行
- 非目标：子代理不归档、不写云盘、不改 `state/tasks/<ID>.json`

## 1. 目标

把执行单元从“一个子代理一个任务”改为：

> 一个子代理负责 5–10 个任务，组内从 S0/S2/S3 一直推进到 S4 视觉决定或 S5；主控复核视觉决定，能明确确定时归档。

## 2. 阶段定义

| 阶段 | 执行者 | 内容 | 终点 |
|---|---|---|---|
| S0 Intake | 子代理/脚本 | 读取任务、建立 pipeline、提取 keys | 有 `pipeline.json` |
| S1 Candidates | 子代理/脚本 | 本地官方目录匹配、A/B/C/D/E 分层 | `candidates.json` |
| S1.5 Reuse | 协调者/脚本 | 同 SHA / 同 `candidate_id` 复用候选和文字结论 | `candidate-index.json` |
| S2 Text verify | 子代理 | 最多 3 候选、6 查询的官方静态文字核验 | `result.json` |
| S3 Key expansion | 子代理 | 每轮最多 2 条新路线；新 key 回 S1 | 新 keys 或 S5 |
| S4 Visual | 子代理 | 目标帧 vs 官方候选预览图，多维比对 | `visual-result.json` |
| S5 Wait/blocked | 子代理 | 路线耗尽、访问阻断、视觉无法判断 | `resume_condition` |
| 主控复核 | 主控 | 重新核对视觉决定、文字证据、候选唯一性 | `archive-approval.json` |
| 归档 | 主控 | 通过官方 CLI 移动文件；子代理禁止 | 归档记录 |

### S4 视觉决定

子代理必须输出以下之一：

- `visual_confirmed`
- `visual_rejected`
- `visual_inconclusive`
- `visual_capability_blocked`

判定规则：

- `visual_confirmed`：官方文字候选存在，至少两个强维度吻合，无关键冲突，其他候选无法同样吻合。
- `visual_rejected`：关键维度明确冲突。
- `visual_inconclusive`：只有单一维度吻合、关键区域遮挡、图片不足，或候选之间无法区分。
- 不允许只凭“长得像”确认，也不允许只凭单一维度确认。

### 主控复核与归档

- 子代理完成视觉决定后，主控必须再次核对：
  1. 官方文字候选和 URL 未变。
  2. 目标帧、候选预览图、图片哈希可读。
  3. 视觉维度记录与决定一致。
  4. 候选唯一，没有其他候选同样吻合。
  5. 任务 SHA/文件 ID/时长与证据一致。
- 复核通过后写 `research/items/<ID>/archive-approval.json`。
- 只有 `archive-approval.json` 为 `approved` 时，主控才执行归档。
- 归档是串行/受控操作；同一时间只允许一个归档事务，避免并行写入冲突。
- 子代理不得调用归档命令，不得写云盘。

## 3. 执行组

- 每组默认 8 个任务，可在 5–10 之间调整。
- 不设固定子代理数量上限；组数 = `ceil(任务数 / 组大小)`。
- 一个任务只能有一个 owner；同一 SHA/`candidate_id` 不得跨组同时处理。
- 组内逐任务执行；任务之间可以顺序，组间并行。
- 文本路线不设固定并发上限；图搜仍受项目 20 个活跃 job 硬限制。

## 4. 单任务循环

```text
读取 pipeline / task
  → 无 pipeline：S0
  → 无 A/B/C：S1/S3
  → 有 A/B/C：S2
  → needs_visual / confirmed_text：S4 视觉
  → visual_confirmed：停止，等主控复核
  → visual_rejected：回 S3 或 S5
  → visual_inconclusive / blocked / 预算耗尽：S5
```

预算：

| 项目 | 上限 |
|---|---:|
| S2 单轮查询 | 6 |
| S3 单轮新路线 | 2 |
| 总轮次 | 3 |
| 总查询 | 18 |
| 每候选预览图 | 2–3 |
| 每任务视觉候选 | 3 |
| 每候选视觉轮次 | 2 |

超过预算写 `route_budget_exhausted` 或 `visual_budget_exhausted`，不得写成“来源不存在”。

## 5. 文件与写入边界

子代理可写：

- `research/items/<ID>/result.json`
- `research/items/<ID>/visual-result.json`
- `research/items/<ID>/pipeline.json`（只限本组任务）
- `state/search-ledger/<ID>.jsonl`
- `runs/<runId>/groups/<groupId>/...`
- `runs/<runId>/workers/<workerId>/...`

子代理禁止写：

- `state/tasks/<ID>.json`
- `research/items/<ID>/archive-approval.json`
- 云盘
- 其他组任务文件
- 归档目录

主控负责：

- 批次审计
- `validate` / `apply`
- 视觉复核
- `archive-approval.json`
- 归档事务
- `state/tasks` 提交

## 6. 实施步骤与进度

| 步骤 | 内容 | 状态 | 证据 |
|---|---|---|---|
| 1 | 建立本追踪文档与规则 | 完成 | 本文件 |
| 2 | 候选记录保留 `preview_images`，目标帧解析 | 完成 | 候选已重跑；`research-visual.mjs` 支持 job/帧目录索引 |
| 3 | 新增视觉输入准备与 `visual-result` schema | 完成 | `scripts/lib/research-visual.mjs`、`docs/templates/research-visual-result.schema.json` |
| 4 | 新增组 worker：S2/S3 循环 + S4 视觉准备/落盘 | 完成 | `scripts/research-group-worker.mjs`：S2/S4 已实现；S3 队列已在 `research-s3-batch-20261023-01` 实跑 78 个 |
| 5 | `plan --group-size` 与分组 dispatch | 完成 | 5–10 任务/组；`tests/research-group.test.mjs` |
| 6 | 视觉/组/预算 validator 与 apply | 部分完成 | 视觉 schema/validate/apply 完成；31/31 研究测试；组预算 validator 待补 |
| 7 | 主控视觉复核与归档审批 | 完成并已运行 | `scripts/research-archive-review.mjs`；6 个 approved → 归档 → `archive-record.json` |
| 8 | 测试：组隔离、预算、S3→S1、视觉决定 | 部分完成 | 36/36 研究测试；S3 回环和组预算测试待补 |
| 9 | 2 组 × 5 任务试点 | 完成 | 10/10 有视觉决定：8 capability_blocked→S5、2 visual_rejected→S3；0 confirmed；0 归档；见下方试点结果 |
| 10 | 扩到 40–80 个/批 | 进行中 | S4 28/28 完成；S3 首轮 78 个完成，见 10.3.1 |

## 7. 验收标准

1. 10 个试点任务全部到达 `visual_confirmed` / `visual_rejected` / `visual_inconclusive` / S5，不允许无说明停在 S2/S3。
2. 10/10 有结构化结果；0 schema 失败；0 任务内重复查询。
3. 组间无文件冲突；同一任务只有一个 owner。
4. 0 云盘写入、0 `state/tasks` 写入由子代理完成。
5. 每个 `visual_confirmed` 至少两个强维度吻合、无关键冲突；主控复核通过后才能归档。
6. 每个 S5 有明确 `resume_condition` 或硬阻断原因。
7. 现有测试 23/23、58/58、36/36 继续通过；新增测试通过。

## 8. 变更记录

- 2026-10-23：用户确认子代理执行视觉比对；归档留给主控；建立本计划。
- 2026-10-23：S4 首轮 28/28 决定、6 个归档；S3 首轮 78 个完成；用户授权审批通过后直接归档，My Twitter 文件名不再写 x 出处。

## 9. 2 组 × 5 任务试点结果（2026-10-23）

运行：`research-group-pilot-20261023`

| 组 | 任务 | 视觉结果 | 最终阶段 |
|---|---|---|---|
| group-01 | TW-0046 | visual_rejected（场景/服装/发型/脸型冲突） | S3 |
| group-01 | TW-0059/0061/0091/0119 | visual_capability_blocked（无候选预览图） | S5 |
| group-02 | TW-0166 | visual_rejected（服装/场景冲突） | S3 |
| group-02 | TW-0180/0185/0249 | visual_capability_blocked（无候选预览图） | S5 |
| group-02 | TW-0253 | visual_rejected（场景/服装冲突） | S3 |

小结：

- 10/10 都有 `visual-result.json` 并通过校验；0 schema 失败。
- 8 个 S5 是候选预览图缺失，不是来源不存在；目标帧已保留，恢复条件已写入。
- 2 个 visual_rejected 已回 S3，并生成 2 条允许路线的 `s3-<task>.json` 队列。
- 0 个 visual_confirmed，因此没有触发主控归档审批。
- 子代理未写 `state/tasks`、未写云盘、未归档；任务 revision 未变。

证据：`runs/research-group-pilot-20261023/SUMMARY.md`、`runs/research-group-pilot-20261023/groups/group-01/group-summary.json`、`group-finalize.json`、`groups/group-02/group-finalize.json` 及各自 `visual-decisions/*.json`。

## 10. 下一步启动步骤（2026-10-23 更新）

### 10.1 处理 S4 视觉任务

2026-10-23 首轮已把 S4 清到 0（结果见 10.3.1）。新进入 S4 的任务按每组 7 个执行：

```powershell
node scripts/research-pipeline.mjs plan `
  --run research-visual-batch-20261023-01 `
  --stage S4_READY_VISUAL `
  --tiers A,B `
  --limit 28 `
  --group-size 7
```

每组子代理：

```powershell
node scripts/research-group-worker.mjs --run research-visual-batch-20261023-01 --group group-01 --phase prepare
# 阅读 visual-*.json 的图片，写 visual-decisions/<ID>.json
node scripts/research-group-worker.mjs --run research-visual-batch-20261023-01 --group group-01 --phase finalize
```

注意：Evilangel 候选常没有 `preview_images`；这类任务会进入 S5 `visual_capability_blocked`，不要伪造视觉确认。

### 10.2 处理 S3（首轮后剩余 214 个）

先做 80 个/批，每组 8 个：

```powershell
node scripts/research-pipeline.mjs plan `
  --run research-s3-batch-20261023-02 `
  --stage S3_KEY_EXPANSION `
  --tiers none `
  --limit 80 `
  --group-size 8
```

组 worker 生成 `runs/<runId>/groups/<groupId>/s3-<task>.json`，包含 packet、允许路线、keys、evidence refs。子代理按 `allowed_routes` 执行公开文字查询：

1. 先查 `state/search-ledger/<ID>.jsonl`，避免重复 provider/query。
2. 每次查询后写账本。
3. 写 `research/items/<ID>/result.json`，可带 `new_keys`（titles/performers/series/product_codes）。
4. `validate` → `apply`；新 key 合并到 `pipeline.keys` 和 `key_expansion`。
5. 运行 `node scripts/research-pipeline.mjs candidates --task <ID>` 回 S1；有新 A/B/C 就继续 S2/视觉，没有就保留 S3 或按路线耗尽进 S5。

### 10.3 主控复核与归档

只有 `visual_confirmed` 才进入：

```powershell
node scripts/research-archive-review.mjs --task <ID> --run <runId>
```

主控必须重新打开 `target_frame_refs` 与 `candidate_image_refs` 目视复核；`archive-approval.json` 为 `approved` 后即可执行（2026-10-23 用户授权，不再逐项询问）：

```powershell
node scripts/research-archive-review.mjs --task <ID> --run <runId> `
  --execute --folder-id <targetFolderId> --name <finalName>
```

同一时间只允许一个归档事务；子代理禁止执行该命令。

### 10.3.1 2026-10-23 第一轮实际结果

S4 批次 `research-visual-batch-20261023-01`（4 组 × 7）：

| 决定 | 数量 | 后续 |
|---|---:|---|
| visual_confirmed | 8 | 主控复核后归档到 `My Twitter/found`，任务状态 `archived` |
| visual_rejected | 11 | 回 S3，已生成新一轮允许路线 |
| visual_capability_blocked | 15 | S5（候选预览图缺失） |
| visual_inconclusive | 8 | S5 |

- 归档（共 8 项）：TW-0077、TW-0369、TW-0374、TW-0397、TW-0476、TW-0554、TW-0565、TW-0570；每条均有 `archive-record.json` 与云盘回读记录。
- TW-0554/0565/0570 原本已在 `found`，`pikpak mv` 返回 `FILE_MOVE_OR_COPY_TO_CUR`，改名成功；记录中注明未执行移动。
- 抽帧修复：`research-frames.mjs` 在任务无时长时改用 `ffprobe` 只读探测（记录 `duration_source`），解决了 14 个 S4 任务的 `LIVE_METADATA_CONFLICT`。
- 决定对齐：TW-0369/0374/0565 的文字 `decision.candidate_id` 与视觉确认候选不一致，主控重排已通过 `validate`/`apply` 的结果并保留 `result.pre-visual-alignment.json`；TW-0397 的官方页由主控实测恢复可读，补记 `coordinator-text-recheck.json`。
- 归档审批：`research-archive-review.mjs` 全部 `approved`；按 2026-10-23 用户授权，主控不再逐项询问。

S3 批次执行汇总（Batch-01 ~ Batch-17，2026-10-24 最新）：

| 指标 | 数值 |
|---|---:|
| 完成批次 | 17 批完整收官 + Batch-18 部分（16/80 任务） |
| 有效执行任务次 | 约 1,360 项次 |
| 全局账本总条目 | **2,367 条**（0 格式错误） |
| 累计证据文件 | **2,000+** 份 |
| 机械校验通过率 | **100%**（含所有批次） |
| 当前 S3 任务数 | 174 |
| 当前 S5 任务数 | 96 |
| 当前 S6 归档数 | 8 |

Batch-18（`runs/research-s3-batch-20261023-18/`）于 2026-10-24 部分执行后因 API 配额耗尽中断：group-03/04 已完成并 apply（16 任务、32 条账本），group-01/06 仅有未执行的脚本，其余 6 组为空。约 2026-10-29 恢复后直接唤起剩余 8 组 Worker；恢复步骤见 `runs/research-s3-batch-20261023-18/RESUME.md`。

### 10.4 并发建议

- 文本/视觉组：不设固定子代理上限；默认每组 8 个任务，用户授权并发 10 组。
- 图搜：仍硬限制 20 个活跃 job。
- 同一 SHA / `candidate_id` 只有一个 owner。
