# 批量搜图工具

本页维护配置、接口和参数；操作顺序见 [批量流程](../workflows/image-search-batch.md)，当前验收和恢复指针见 [状态与证据](../status/image-search.md)。示例中的路径、哈希及任务凭据须替换为当前真实值。下列工具不自动确认来源，不解除任务门禁。

## 覆盖盘点

```powershell
node scripts/image-search-coverage.mjs --output runs/<run>/workers/coordinator/coverage.json --summary --limit 10
```

完整读取本地任务和 job，不受 `list` 的默认 20 项限制。输出标注为本地缓存下界，不是新的云盘事实。`--frames <JSON>` 接受明确 SHA 绑定的备帧索引；`--constraints <JSON>` 接受已核实的历史源文件/引擎限制。约束记录为 `{task_id,file_sha1,engine,kind,evidence_ref}`，engine 可为 `google_lens`、`yandex` 或 `all`，kind 为 `blocked_policy` 或 `blocked_age_verification`。

默认同时读取 `state/image-search/coverage-index.json` 中已提交的 frame_refs/constraint_refs，并与显式参数合并，避免后续会话遗忘历史限制。指针可带文件 SHA-256；已存在索引损坏、引用丢失或哈希不符时报告盘点不完整并停止自动分派，不能退回“未搜”。

`--evidence <JSON>` 接受显式新增信号数组，字段为 task_id、type（new_frame/new_candidate/new_official_page/external_state_change）、evidence_ref、purpose、observed_at，以及可选 sha256。新帧或新证据不能解除已知策略限制。缺失历史 job 和冲突先对账，未知覆盖不直接进入上传队列。

输出的 priority_queue 是有门禁的步骤建议；reconciliation_queue 用于先对账。task_revision、job_ids、frame_sha256、missing_engines、required_action 均保留，调用者不得只按任务数推断首次覆盖。旧代表帧模式先选 selected_for_search；视频三帧模式使用下列轮次控制器，每轮三张均须独立检查。

## 视频三帧模式（当前）

`ImageSearchTriplets` 把备帧与浏览器时间片串成可恢复轮次；不领取或唤醒 hold 任务。配置示例（使用适合通用图像检索的非露骨视频）：

```json
{
  "schema_version": 1,
  "run_id": "triplet-run",
  "worker_id": "coordinator",
  "required_engines": ["google_lens"],
  "max_rounds": 2,
  "groups": [{
    "task_id": "TW-XXXX", "task_revision": 1,
    "file_id": "current-file-id", "parent_id": "verified-parent-id",
    "file_sha1": "40-hex-digits", "duration_seconds": 100,
    "claim_token": "current-token", "history_refs": ["verified-history-audit.json"]
  }]
}
```

`max_rounds` 默认是 2，只允许 1 或 2；运行时拒绝大于 2 的值。每视频最多两组三帧，首轮全空或候选完全没有可识别作品键、公开署名、片商或标题编号时自动准备第二轮。结果含可识别线索但没有唯一官方场次时，仍须候选审核并记录 `no_unique_official_scene` 决策。六帧后继续拓展公开文字候选，不把图片搜索结束当作研究无后续。

`frame_concurrency` 可选，范围为 1–3，默认 3。若某个源在并行抽帧时失败，可在该任务配置中设为 1，并在新 run 中重试；旧 run 的抽帧记录保持不变。

`reuse_frames` 仅用于首轮；后续轮次默认按新的采样时间重新抽帧。确需复用后续轮次的已核验帧时，可按轮次提供 `reuse_frames_by_round`。

```powershell
node scripts/image-search-triplets.mjs plan config.json
node scripts/image-search-triplets.mjs prepare config.json
node scripts/image-search-triplets.mjs status config.json
node scripts/image-search-triplets.mjs request-second-round config.json --decision no-unique-scene-decisions.json
```

plan 只输出两轮时点，不请求云盘、不写文件。prepare 复用官方 CLI 的受限抽帧器并返回 reviews_required；逐张实际 view_image 后，把下文检查记录写到每项 review_ref。检查记录不能由采样脚本自动生成。

随后在已初始化的 Edge/Cua 运行时创建并复用 runner；runId 必须等于 config.run_id，worker 与 config.worker_id 一致，root 使用原项目台账目录：

```javascript
const { ImageSearchTriplets } = await import('file:///D:/projects/PikPak/scripts/lib/image-search-triplets.mjs');
const { ImageSearchRunner } = await import('file:///D:/projects/PikPak/scripts/image-search-runner.mjs');
const runner = await ImageSearchRunner.fromExistingEdge({
  root: 'D:/projects/PikPak', cua, run: runId, worker: 'coordinator'
});
const flow = await ImageSearchTriplets.open({
  root: 'D:/projects/PikPak', config: configPath, runner
});
const step = await flow.runAutomatic({ maxDurationMs: 30000,
  onProgress: event => nodeRepl.write(event)
});
// next_action=continue：同一 flow 再调用，不重传已选文件。
// all_empty 会自动准备第二轮；results_captured 经候选核查仍没有唯一官方/授权场次时，
// 写 no-unique-scene-decisions.json，再用 CLI request-second-round 准备第二轮。
```

`no-unique-scene-decisions.json` 示例：

```json
{
  "schema_version": 1,
  "kind": "video_triplet_round_decisions",
  "run_id": "triplet-run",
  "worker_id": "coordinator",
  "decisions": [{
    "task_id": "TW-XXXX",
    "file_sha1": "40-hex-digits",
    "round_index": 0,
    "prior_round_ref": "runs/triplet-run/workers/coordinator/TW-XXXX-triplet-round-0.json",
    "decision": "no_unique_official_scene",
    "unique_official_match_found": false,
    "review_ref": "runs/triplet-run/workers/coordinator/TW-XXXX-round-0-candidate-review.json",
    "evidence_refs": ["runs/triplet-run/workers/coordinator/TW-XXXX-triplet-round-0.json", "runs/triplet-run/workers/coordinator/TW-XXXX-round-0-candidate-review.json"],
    "rationale": "三帧已完成；候选仅为第三方/多个场次，未能唯一映射到官方或授权场次。",
    "reviewed_at_utc": "<UTC>"
  }]
}
```

`request-second-round` 只接受已完成的 `results_captured` 首轮及对应候选审核记录；空结果仍要求每个必需引擎、三帧全部 query-ready、全图验证且稳定无链接。第二轮仍须逐槽核回前轮源文件、时间、抽帧证据和真实 job。技术/年龄/策略阻断不得用换帧绕过。原配置不变时从 `triplet-checkpoint.json` 恢复；各轮备帧清单、三槽 batch manifest、batch 检查点和逐视频证明独立保存。仅同一时间片结束不需要新 run。

状态 results_captured 表示三张均完成且有候选；partial_results/blocked 表示有未解决异常；empty_after_retry 表示两轮六槽全空。均不确认来源或人物，线索判断统一 deferred。required_engines 外的站点不提交或收集，停用不计空。

恢复边界：抽帧失败保留 immutable 报告并明确 phase=blocked（done=false）；修复后使用新 run。claim 过期重领导致 revision/token 变化时也用新配置及新 run，不篡改旧 manifest 或门禁。同一项目 root 下的新 run 通过 SHA/job 索引复用已完成或原页待收集查询；不同 root 的台账独立，不会自动跨 root 去重。旧证据保留，未知提交先恢复原查询。

## 通用备帧

```powershell
node scripts/prepare-image-frames.mjs plan runs/<run>/workers/coordinator/frame-request.json
node scripts/prepare-image-frames.mjs prepare runs/<run>/workers/coordinator/frame-request.json
```

plan/--dry-run 只读本地，不发 CLI、网络或写入。新抽帧要求当前阶段可执行、任务 revision 与有效 claim 匹配；工具不领取任务或唤醒 hold。请求示例：

```json
{
  "schema_version": 1,
  "run_id": "<run>",
  "worker_id": "coordinator",
  "concurrency": 2,
  "frame_concurrency": 3,
  "items": [{
    "task_id": "TW-XXXX",
    "expected_revision": 1,
    "file_id": "<current-file-id>",
    "expected_parent_id": "<verified-parent-id>",
    "claim_token": "<current-claim-token>",
    "timestamps_seconds": [2, 30, 60]
  }]
}
```

时间必须在实际时长内，最多 3 点；省略时取约 15%/50%/85%。成功输出 `runs/<run>/workers/<worker>/frames-manifest.json`，原帧只有 pending_view_image，不能直接上传。reuse_frames 必须引用实际抽帧证据并核对来源 SHA-1/ID、时间、图像 SHA、PNG 尺寸；仅声明已有图不算验证。

备帧默认 `frame_concurrency: 3`：同源三个独立 input-seek 并行，单次批处理最多3个FFmpeg进程。为避免与来源并发相乘，三帧任务使用1个来源worker；单帧任务仍可按 concurrency 跨来源重叠。设置 frame_concurrency=1 可用旧串行方式；调度参数不改变源/时点缓存身份，不会因此重抽同图。Python底层直接调用保留默认1以兼容原调用方，生产JS入口明确传入额度。

每视频仍只做一次HTTPS和精确单字节206预检，随后每个进程独立输入seek，只输出一张原尺寸PNG。结果按请求时点回排；任一帧失败或租期到期须等待已启动进程结束并清理本次UUID输出，不能留下后台写图或误标prepared。timings_ms 分开保存CLI/helper/总计，helper_timings_ms 区分HTTPS、Range及三帧提取墙钟时间；直接helper结果另含逐帧FFmpeg和PNG校验计时。并行帧时间不能相加当作墙钟时间。新输出仍须实看，不自动生成检查记录。

## 检查与历史审计

新上传前由协调者实际调用 view_image，再保存独立执行记录和以下检查 JSON。此记录由实看结果填写，不能由抽帧脚本或程序自动声称已看过：

```json
{
  "schema_version": 1,
  "task_id": "TW-XXXX",
  "task_revision": 1,
  "input_sha256": "<frame-sha256>",
  "image_path": "runs/<run>/workers/coordinator/frames/TW-XXXX/frame.png",
  "tool": "view_image",
  "review_ref": "runs/<run>/workers/coordinator/view-image-receipt.json",
  "full_frame": true,
  "uncropped": true,
  "panel_count": 1,
  "composite": false,
  "multi_scene": false,
  "visible_marks": [],
  "selection_reason": "实际可见的新增信息和选取理由",
  "reviewed_at": "<UTC>"
}
```

历史审计须绑定 task_id 和 file_sha1，记录已读的证据、覆盖是否已对账、已知帧/job 和逐端约束。旧报告里的拒绝不会因为没有新式 job 或换一个新帧而失效。缺失/未知历史先对账，不把换帧当修复。

## 底层 Batch 与旧模式兼容

视频默认使用上文 ImageSearchTriplets；以下为直接调度已有 batch manifest 的接口，也兼容旧代表帧 manifest。浏览器控制先按 browser-router 发现并选择当前 Edge，读取上传与视口能力文档。每个 runner 只操作自己 job 的 tab；同一 SHA 的 job lease 防止重复上传，批次 checkpoint 只保护短暂的计划与写回，不串行包住浏览器等待。

```javascript
const { ImageSearchRunner } = await import('file:///D:/projects/PikPak/scripts/image-search-runner.mjs');
const { ImageSearchBatch } = await import('file:///D:/projects/PikPak/scripts/lib/image-search-batch.mjs');
const runner = await ImageSearchRunner.fromExistingEdge({
  root: 'D:/projects/PikPak', cua, run: runId, worker: 'coordinator'
});
const batch = await ImageSearchBatch.open({
  root: 'D:/projects/PikPak', runner,
  run: runId, worker: 'coordinator', manifest: manifestPath,
  maxInFlight: 20, collectTimeoutMs: 12000
});
const observation = await batch.runAutomatic({ maxDurationMs: 45000,
  onProgress: event => nodeRepl.write(event)
});
// 自动连续完成 submit、加载、全图范围、Exact 复查和结果采集。
// time_slice 表示本次工具时间片结束；继续调用同一实例的 runAutomatic()。
// 使用相同 manifest/options/checkpoint 恢复，不创建同 SHA 的新查询。
```

旧代表帧 manifest 为 `{schema_version:1,batch_id,history_refs:[...],items:[...]}`。每项含 task_id、task_revision、file_sha1、可选 file_id、claim_token、frame（path/sha256/bytes/width/height/time_seconds）、review_ref、supplemental_index（0..2）、information_goal、wake_evidence_refs。video_triplets manifest 由上文控制器生成，另有 mode、required_engines、round_index、frame_slot、抽帧 evidence_ref 和第二轮 prior_round_ref。新浏览器动作的 claim token/run/worker 必须匹配；只读复用正结果不要求重新领取研究任务。

每个新 submit_once 还需 history_refs 审计通过。文件级限制跨帧、别名和批次继承，不能靠 index=0 或新批次重置。调用 status() 读取短结果，dispose() 结束本实例；恢复使用相同 manifest/options/checkpoint，并以实际 job 为准。运行时默认最多 20 个 job 在整个项目中持有查询标签，跨 batch/worker 共享 `runs/image-search-browser-coordination/browser-slots.json`。满载时记录延迟重试，不打开额外标签。槽位在结果持久化、job 引擎到达安全终态、精确标签确认消失后释放；安全状态不确定时保留槽位。

平台维护由 `blockPlatform(engine,{reason,evidence_ref})` 集中记录，所有批次跳过该端，健康端继续；恢复须以 `clearPlatform` 提供新证据，不能解除文件级策略或未知提交限制。单引擎收集默认保留经过验证的 12 秒操作预算；原生拖动可能超过 4 秒，不把过短预算误当网站无结果。一个 tick 可以并行处理多个不同 job；同一 job 每次只选择一个到期引擎，之后继续公平轮询。

批量默认最多 16 次逐端观察、提交完成后每端 120 秒收集预算；上传耗时不计入收集窗口。无进展的加载/范围/切页观察逐步退避至 2 秒，避免快速耗完轮数。每个角点的累计自动拖动上限仍为 3。角点几何重叠时先等待；右下角被图片工具按钮实际遮挡时，使用实测右上/左下角恢复全图，不清空历史次数。裁切若导致 Exact 返回 All，自动重新选择并复核 Exact，不能把 All 页面误标为 Exact 完成。

结果默认采集当前渲染页最多 50 个目标 URL，保存标题、来源链接、完整可见卡片文字、排名及缩略图信息；limit_reached 明示达到上限，不宣称抓完无限滚动结果。缩略图只取结果 IMG，不访问视频资源；每图最多 512 KiB，DOM 回传前还有单图与总量限制。已渲染 inline 图片直接保存；远程缩略图在 query_ready 后通过 pageAssets 对实际 IMG 绑定的已观察图像资源一次批量导出，禁止使用会导航原查询页的 IMG downloadMedia。失败保留 URL/capture_error。图片按 SHA 内容寻址保存到 worker 的 thumbnails/，job 不保存 base64。

对已保存的结果缩略图，可用 `scripts/image-thumb-triage.py` 做本地 pHash 相似度和 Laplacian 清晰度初筛；它不联网、不标注来源。输入清单的每项含 `task_id`、`engine`、`rank`、`candidate_url`、`frame_path` 和 `thumbnail_path`：

```json
{"schema_version":1,"items":[{"task_id":"TW-XXXX","engine":"google_lens","rank":1,"candidate_url":"https://example.invalid/scene","frame_path":"frames/query.png","thumbnail_path":"thumbnails/result.png"}]}
```

```powershell
python scripts/image-thumb-triage.py runs/<run>/workers/<worker>/thumbnail-triage-input.json --output runs/<run>/workers/<worker>/thumbnail-triage.json
```

`phash_similarity`、清晰度和比例差只用于筛选缩略图；尺寸缩放、裁切、压缩或相似镜头会影响分数。高分候选仍须查看静态预览，并按流程核对面部整体呈现、其他人物特征、场景线索及官方/授权文字；分数不能确认来源、人物或年龄。

Google 明确空结果也须连续两次观察到同一全图 Exact 结果状态后才完成；返回 All 或出现加载、范围不确定时清除稳定观察键，不能把先前一次空页面当最终空结果。真实修复与三组验收见 implementation.json.triplets 的当前证据指针。

每轮保留独立 `image-…-collected-r<revision>.json`，最新指针为 `…-collected.json`，离线查看页为 `…-results.html`。后续稳定结果集可以不同，但先前观察不会被覆盖；当前 ready matches 仍只代表该次全图核验结果，历史 ROI/加载观察不能混作确认结果。离线页只显示已保存缩略图，转义网页文字，不自动抓取远端媒体。

提交报告的 timings_ms 分开列 job_prepare、lease、browser_submit；浏览器记录 opening/file_selected 等阶段。不得用整个提交动作或人工调度间隔推断 Google 的网络上传耗时。共享事务目录的 `.committed-index` 是可重建的已提交 ID 缓存；原始事务、锁和崩溃恢复保留，首次迁移在显式预热中完成，后续恢复只读未索引事务。

Yandex 等平台跳过仍保留 engine_blockers；至少一个健康端已全图完成时，首轮可 settled 并继续候选分流。有明确新信息目的的补帧可沿用该结果；文件级策略/年龄限制和未知提交仍不可绕过。

底层 Batch 的槽位结束状态为 settled/waiting/blocked；控制器的视频 outcome 则使用上文的 results_captured、partial_results、blocked、empty_after_retry，不能混读。预算用完进入等待，不自动无限重试。候选分类仅作后续提示，source_confirmed 和 performer_confirmed 保持 false。
