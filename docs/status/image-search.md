# 图搜与抽帧：状态和证据入口

本页负责恢复导航和验收范围，不代替结构化状态。当前阶段以 [project.json](../../state/project.json) 为准，图搜实现入口为 [implementation.json](../../state/image-search/implementation.json)。先读其 status、next_action、resume_condition，再按下表选取相关进度；不要从旧报告日期或旧 milestones 推断当前阻断。

## 当前证据

| 范围 | 结构化入口 | 结果与证据 |
|---|---|---|
| 视频三帧采集 | implementation.triplets / triplets.live | [真实三视频验收](../../runs/image-search-triplets-live-20261018/verification.json)、[实测报告](../../runs/image-search-triplets-live-20261018/workers/coordinator/REPORT.md)、[结果与缩略图](../../runs/image-search-triplets-live-20261018/workers/coordinator/results.html) |
| 运行时并行与重试 | implementation.runtime_parallelism_retry | [当前 Node 回归：136 项通过；真实 Edge 20-job 尚未实测](../../runs/image-search-runtime-20261021-02/verification.json) |
| 当前多任务派发 | `state/project.json#/active_codex_dispatch` | [第六波 13 组/280 项运行清单](../../runs/twitter-followups-20261021-04/dispatch.json)、[第五波收尾](../../runs/twitter-followups-20261021-03/SUMMARY.md) |
| 抽帧并行加速 | implementation.frame_speed | [性能与回归验证](../../runs/frame-speed-20261018/verification.json)、[实测报告](../../runs/frame-speed-20261018/workers/coordinator/REPORT.md) |
| 采集进度恢复 | triplets.progress_ref | [三帧真实采集进度](../../runs/image-search-triplets-live-20261018/progress.json) |
| 抽帧优化恢复 | frame_speed.progress_ref | [抽帧优化进度](../../runs/frame-speed-20261018/progress.json) |
| TW-0068 当前归档研究 | `state/tasks/TW-0068.json` | [暂停时进度摘要](../../runs/tw0068-triplets-20261020-30/workers/coordinator/SUMMARY.md)、[结构化复核](../../runs/tw0068-triplets-20261020-30/workers/coordinator/TW-0068-run-30-review.json) |

Lens 三视频真实采集及抽帧加速均已完成对应验收，原帧、SHA、查询和缩略图证据保留。三帧真实测试的台账位于其 progress.validation_ledger 指定的独立 root；查看或恢复时沿用该 root，不把主项目索引的缺席当作未搜。当前完整回归计数和源文件哈希从 frame_speed.verification_ref 读取，避免把某个历史轮次的测试数量当作当前值。

## 已知范围与待办

- Yandex 按用户要求跳过，本轮成功范围为 Lens；旧维护观察不等于当前已重新检查，也不阻塞已完成的 Lens 范围。
- 三组实测都已采集完整结果，没有现场触发全空或无有效线索的第二轮。视频三帧流程支持两种自动第二轮路径：经全图核验的三槽全部空，或候选完全没有可识别作品键、署名、片商/标题编号；结果已有线索但仍无唯一官方/授权场次时，仍须协调者保存 `no_unique_official_scene` 决策记录。新加的无有效线索规则目前通过合成验证，尚未在真实网页上触发；首次实际使用须保留逐槽 job、决策记录和观察状态。
- 两条查询达到配置的50条结果上限，尚未扩展翻页。结果和缩略图按帧累计，不能当作独立来源数。新增的本地缩略图 triage 工具输出 pHash 相似度与相对清晰度；它只用于排序，不能替代候选静态预览和官方来源核验。
- 抽帧故障修复和 claim 过期重领后，当前恢复方式仍为新 run/config 加同 root 的 SHA/job 复用；不能覆盖旧不可变 manifest。
- Google Lens 角点兼容性修复已记录在[浏览器接口说明](../tools/image-search-browser.md)：解析器读取滑块值文本及关联标签，避免仅因 ARIA 坐标承载位置变化而误报角点未就绪。TW-0068 运行 30 有实际全幅查询及同 job 恢复证据；项目归档研究目前按用户要求暂停。
- 单次备帧调用的 FFmpeg 上限不约束其他独立调用。性能报告区分实际重抽、缓存和可能的并行负载，均不代表所有视频的速度保证。
- 工具验收不改变来源研究队列的等待、阻断或确认状态。

## 日常操作入口

| 需要做什么 | 文档 |
|---|---|
| 了解三帧、全空重试和采集后处理 | [批量流程](../workflows/image-search-batch.md) |
| 准备配置、备帧、实看记录和运行控制器 | [批量工具](../tools/image-search-batch.md) |
| 单图提交/收集、范围与原查询恢复 | [浏览器接口](../tools/image-search-browser.md) |
| 候选核验及结论范围 | [搜图流程](../workflows/image-search.md) |
| 云盘读写和事务恢复 | [CLI](../tools/pikpak-cli.md)、[恢复流程](../workflows/recovery.md) |

## 历史范围

implementation.milestones 属于 milestones_scope 指定的初始双站/约20项混合批次。旧 M6 保持原始未通过状态；现有三视频 Lens 验收不补写该旧范围。原始父级摘要见 implementation.historical_initial_scope，历史证据保持原路径。

| 历史材料 | 用途 |
|---|---|
| [整理前批量方案](../../archive/legacy/docs/image-search-batch-plan-20261018.md) | 历史实现目标及原验收范围 |
| [三帧实现计划](../../runs/image-search-triplets-20261018/PLAN.md) | 三帧分支的实施依据；后续真实验收见当前指针 |
| [延迟与自动采集优化](../../runs/image-search-latency-20261018/verification.json) | 早期延迟诊断及自动采集修复 |
| [2026-10-13 优化复测](../../runs/image-search-optimized-retest-2026-10-13/summary.json) | 当时的双站样本及测试结果，不能外推为当前平台状态 |
| [此前三轮](../../runs/image-search-three-rounds-2026-10-13/summary.json)、[受控恢复](../../runs/image-search-live-acceptance-2026-10-13/summary.json)、[稳定性报告](../../runs/image-search-stability-2026-10-13/SUMMARY.md) | 仅在具体问题追查时读取 |
