# Project-wide execution rules

## 本地应用命名（2026-11-16）

- `127.0.0.1:8790` / `双击启动视觉匹配工作台.cmd` = **My Twitter 视觉匹配工作台**，口语简称“工作台”或“匹配工作台”。
- `127.0.0.1:8791` / `双击启动片库检索.cmd` = **Mike 片库检索**，口语简称“片库检索”或“片库页面”；技术副标题为“官方目录检索 / catalog explorer”。
- “片库”指共享数据底座 (`data/catalog.sqlite`、`data/previews/`、`explorer.sqlite`)，不是某个页面。
- “画廊”只指 UI 组件：8790 的“候选作品画廊（Card Gallery）”和 8791 详情里的“剧照画廊”；不要用“画廊”指代整个应用。
- `一键继续.cmd` 是 My Twitter 流水线入口，不是工作台页面。

- PikPak 云盘读取与操作统一使用官方 `pikpak` CLI；不切回 PikPak 连接器。来源文字查询和 Lens/Yandex 浏览器核验仍走各自工具。CLI 故障先集中诊断，权限缺口明确记录，不静默改用其他云盘通道。

- The user has given standing consent for **this PikPak provenance-research task** to accept age gates, Terms/Conditions, Terms of Use, Privacy Policy, and similar entry terms on public pages, plus age, permitted-use, and no-redistribution declarations shown within static previews or source-material title cards, when needed to follow a lead. This consent covers only public pages used for this task and is valid through **2026-12-31**; after that, re-confirm. Do not ask again per site/page/item/click within that scope. Record the site/page or source item, exact text shown, acceptance/entry action, and resulting state.
- This consent does not authorize account creation, membership, subscriptions, purchases, paid-media access, downloading/playing complete media, redistribution, or other separate transactions or agreements. It also does not authorize bypassing access controls, captchas, or paywalls.
- 从 `README.md`、`docs/INDEX.md` 和 `state/project.json` 定位当前阶段；只读取指定 `state/tasks/` 条目、证据引用及对应短流程。不要全文加载 legacy 历史进度、交接、报告或旧工作流；历史争议按 ID、哈希和关键词检索 `archive/`。
- 当前云盘事实以带时间戳的完整分页/单项回读为准；本地索引、旧计划和数量仅是缓存。文件 ID 区分大小写；队列直接读取结构化 `status/next_action/blocker/resume_condition`。
- 执行顺序为工作流优化、My Pack/云盘根目录实查整理、My Twitter。当前阶段从 `state/project.json` 读取，不根据旧日志推断。
- 并行上限：图搜运行时用项目共享槽位注册表把活跃 job 硬限制为 20；来源发现的文本/视觉任务组不设固定子代理上限，按 5–10 个任务/组、合理并发分配。每组按任务/SHA-1 领取，只写各自 `runs/<runId>/workers/<workerId>/` 或 `runs/<runId>/groups/<groupId>/` 结果；同一 SHA 同时只能有一个有效 owner。脚本自动操作各自持有的查询标签，不由主控串行排队健康的搜图请求。主控负责共享任务状态、来源结论和云盘写入，提交前仍检查锁、版本、租期和幂等键；不要并发运行旧 finalizer。运行时验收见 `tests/image-search-integration.test.mjs` 与 `tests/image-search-slots.test.mjs`。
- Codex worker 只在分配的 run 结果目录记录进度与结果；不得调用 send_message_to_thread 或向用户、主控、其他任务发送可见进度消息。跨任务协调和用户进度由主控完成；worker 需要输入时在自己的报告中标记阻断与问题，等待主控按授权处理。

- 来源发现组 worker 可在自己拥有的 5–10 个任务上写 `research/items/<ID>/result.json`、`visual-result.json`、`pipeline.json`、`state/search-ledger/<ID>.jsonl` 及 `runs/<runId>/groups/<groupId>/`；不得写 `state/tasks/<ID>.json`、`archive-approval.json`、云盘或归档。视觉比对只读目标帧和官方候选预览图，不下载/播放完整视频。归档只能由主控复核后执行。
- 任务批次从 `state/project.json#/active_codex_dispatch` 分配，按 next_action/SHA 分组，避免一条视频一个 Codex 任务，也避免不同 worker 重复处理同 SHA。主控为分配项建立匹配的 worker/run 租期；worker 只读自己的分配并写独立结果包，不 claim/commit 或写云盘。当前批次清单写在对应 `runs/<dispatchId>/dispatch.json`。
- `queue` 的 0 actionable 只表示当前任务状态不能直接提交，不表示没有研究工作或根目录已搜完。继续为未归档线索寻找新的公开候选来源并积累证据；单项硬阻断只限制对应查询/动作，不终止对其他独立文字线索的研究。每轮交付必须包含下一条候选来源/搜索路线，不以“没有可推进项目”结束。
- Twitter 后续批次的路线增量是提交门：逐项对照上一轮的 next route 与本轮实际查询，记录本轮实际尝试的来源、查询、URL/观察结果、支持/冲突及一条新的具体未试路线。仅复制或改写旧 next route 不算推进；更换搜索提供方只有在该提供方/查询确实未尝试且做了实际查询时才算。旧路线不可用或已穷尽时，选择不违反单项 blocker 的其他独立公开文字来源。主控在路线差异、覆盖、revision 与 claim 核对通过前，不提交该组证据引用或释放租期；不通过时要求 worker 补充。有限 miss 不证明来源不存在，也不放宽归档门槛。
- 保留用户既有改动。过时快照只有在已被有效状态覆盖、无独有证据、无有效引用且无恢复用途时按删留清单删除。云盘操作遵循短整理/恢复流程，写后先回读再更新本地。

- **新功能主流程闭环接入铁律（2026-11-08 用户要求）**：所有新开发或优化的算法模块、修复逻辑与流程功能，在代码实现完成后**必须立即无缝接入到生产主流水线与真实使用场景中**（包括但不限于一键运行 `一键继续.cmd`、`双击启动视觉匹配工作台.cmd`、`scripts/twitter-workbench-run.mjs` 以及重新运行命令）。**严禁将新功能停留在孤立测试脚本、离线修补脚本或未接入的独立模块中**；任何优化必须在生产入口命令下完成端到端回归验收，确保用户在工作台与日常重跑时直接生效。

## My Twitter 归档命名与授权（2026-10-23 用户确认）

- My Twitter 归档文件名不写 x 出处：省略 `@账号`/作者 handle 字段；其余字段仍按 `docs/workflows/organization.md` 的"目标与命名"规则（片商-场次标题-演员-TwitterClip-日期-分辨率）。
- 归档授权：主控按 `docs/plans/parallel-group-execution.md` 完成视觉/文字复核、`archive-approval.json` 为 `approved` 后，可直接串行执行 `research-archive-review.mjs --execute`，不再逐项征求用户确认。仍保持同一时间只允许一个归档事务、改名与移动分别回读、失败即停。

## Policy index
- 来源研究方法（公开文字与视觉核验、Lens/Yandex 预检、候选判定）→ [docs/policies/source-review.md](docs/policies/source-review.md)
- 浏览器标签页生命周期与公开来源页清理 → [docs/policies/browser-lifecycle.md](docs/policies/browser-lifecycle.md)
