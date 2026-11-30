# 浏览器搜图与任务恢复

使用正常 Lens/Yandex 网页及已有 Edge Cua 连接，不安装或测试新搜图扩展。遵循 `browser-router` 实查 Edge 浏览器 ID；任何历史数字 ID 都不能作为固定配置。

## 先查任务

```text
node scripts/image-jobs.mjs list
node scripts/image-jobs.mjs find <SHA256>
node scripts/image-jobs.mjs status <jobId>
node scripts/image-jobs.mjs plan <jobId>
node scripts/image-jobs.mjs create <metadata.json> --run <runId> --worker <workerId>
node scripts/image-jobs.mjs --help
```

`find` 按 SHA 精确查找；`list` 默认只返回 20 项，不能以列表缺席判定新图。`state/image-search/jobs/` 按 SHA-256 去重，有有效候选时复用。worker 只写自己的结果包，协调者使用锁、租期与 revision 提交共享状态。

读取本地输入身份不会搜索或上传：

```powershell
.\.venv-image-search\Scripts\python.exe scripts/image_search.py IMAGE.jpg --inspect
```

记录原路径、SHA-256、字节数、尺寸与格式。使用完整原图；用途和内容边界见 [搜图流程](../workflows/image-search.md)。

## Runner 自动入口与两阶段接口

单张图片可调用一次 `runImage`；视频批量使用 [三帧控制器](image-search-batch.md) 复用下面的提交与收集两阶段接口。当前实现与真实验收从 [状态与证据入口](../status/image-search.md) 定位：

```javascript
// fromExistingEdge 读取本轮可用 Edge 扩展，不沿用上一会话数字 ID。
// 若有多个 Edge 配置，先实查并显式传 browserId；runId、workerId 使用本轮实际值。
// metadata 的各字段替换为 --inspect 输出，示例数字不是待测图片的身份。
const { ImageSearchRunner, summarizeImageSearch } = await import("file:///D:/projects/PikPak/scripts/image-search-runner.mjs");
const runner = await ImageSearchRunner.fromExistingEdge({
  root: "D:/projects/PikPak", cua,
  worker: workerId, run: runId,
});
const metadata = {
  path: "runs/<runId>/input-original.jpg", // 相对项目根目录的完整原图
  sha256: "<64 位本地文件 SHA-256>",
  bytes: 123456,
  width: 2048,
  height: 2048,
};
const result = await runner.runImage(metadata);
const summary = summarizeImageSearch(result);
// 如页面仍在加载，稍后以相同 metadata 再调用 runImage；不会重复上传已提交的引擎。
// 需要拆开阶段时：
// const submitted = await runner.submit(metadata);
// const collected = await runner.collect(submitted.job_id);
```

`collect(id,{verifyScope:false,refreshEmpty:false}={})` 默认跳过 `needs_scope_verification` 和已完成的空结果。出现新范围证据时用 `runner.collect(jobId,{verifyScope:true})`；若先前空结果的同一页面后来出现链接，用 `runner.collect(jobId,{refreshEmpty:true})`。这两种复核都使用原标签页，不重新上传。

批量可传 `skipEngines` 只收集一个引擎，`timeoutMs` 为 100–12000 的整数（默认 12000）；`submit(metadata,{skipEngines})` 可跳过已有平台维护证据的端点。项目目标是最多 20 个不同 SHA/job 由各自 runner 并行操作独立标签；正常提交、采集和自动关页不经主控串行排队。每个 worker 必须持有自己的任务 lease、tab ID 和 job 身份，不能操作其他任务的页面。

并发运行时已按以下硬规则执行：单批 `maxInFlight` 为 1–20，项目内 `runs/image-search-browser-coordination/browser-slots.json` 在不同 batch/worker 间共享，最多 20 个持有查询标签的 job。满载时批次只记延后重试，不创建额外查询页。每个 tab 的页面交互独立排队；不同 tab 的提交、采集和关页并发运行。Yandex 走页面内 `image-download` API 并直接打开 `crop=0;0;1;1`，不再需要裁剪拖动；浏览器门仍保护其它会改变共用窗口大小的只读测量。job 槽位仅在所有引擎到达安全终态且精确 tab 清单确认页面已消失后释放；验证码、未知提交、未核验输入/范围等状态保留槽位和页面以待恢复。若清理掉了遗留终态标签，后续新提交会先核对并回收已确认空闲的槽位。

验收由 `tests/image-search-integration.test.mjs`（20 个合成 job 同一轮提交）及 `tests/image-search-slots.test.mjs`（多个 worker 对共享注册表竞争）覆盖。`maxInFlight` 是每个批次的提交窗口；项目共享注册表才是跨批次的 20-job 总上限。每 job 可有 Lens/Yandex 两个标签，因此最坏情况下 20 个活跃 job 对应 40 个查询标签。

`runImage` 默认最多执行 8 轮收集、轮间 750 ms，完成即停止；返回 `timings_ms` 分解阶段开销。上传前记录 tab ID、attempt ID 与 `submitting`，chooser 等待最多 8 秒。恢复要求原记录确认未选文件，当前仍为同一入口页、上传弹窗存在且查询图未加载。文件输入须为空；若输入不存在，则还须有原 chooser 从未收到的记录。符合这些证据时才重试同一 tab/attempt；chooser 从未收到时可重载该入口页并使用真实指针点击。选择状态未知则不自动重传。单端浏览器异常或站点阻塞会被隔离，另一端继续收集；共享状态校验失败仍停止当前调用。

候选只从 Google `#search` 和 Yandex `Sites` 标题链接读取，空结果文案只读结果区。Runner.collect 的 resultLimit 默认50，低层适配器直接调用默认5；少于当次上限的正结果需重复稳定观察，Google 明确空结果也须连续两次全图 Exact 观察。图片、范围或结果未 ready 时返回 `awaiting_query`。JSON 保存页面身份，恢复仍使用原 tab ID。

`Runner.collect` 对每个引擎分别处理：结果与缩略图写入 job 后，立即关闭本项目 job 所属且已完成、已过期或已记录为 `blocked_policy` 的精确查询标签页，再继续下一个引擎。关闭失败会短暂等待、重试一次并核对该 tab ID 已从 Edge 清单消失；`tab_cleanup` 和独立清理回执记录结果。实时 Runner 以完全相同的 `created_by.run`、`created_by.worker` 和保存的 tab ID 核实所有权，因此可关闭由该 Runner 打开的页面，即使原帧保存在 `reports/`。加载中、提交状态未知、验证码等待和上传恢复页保持打开。runner 中断遗留的页面用 `scripts/image-search-tab-cleanup.mjs` 的 `cleanupCompletedImageSearchTabs({ root, cua })` 补清：默认只关闭至少 10 分钟前终结、job 路径位于本项目 `runs/`、无有效租期且实时 Edge 标签与查询身份吻合的页面。这个 10 分钟是遗留页保护阈值，常规完成页由 runner 立即关闭。优先核对 tab ID；ID 已变化时，Google Lens 必须具有相同 `vsrid`，并确认没有活跃、未定或不归属本项目的 job 共用该查询。每轮最多关闭 20 页，关闭后轮询标签清单确认页面消失。清理器只从已连接的 Edge 扩展运行；浏览器缺失、URL 已变化或归属不明确时跳过并记录。

缩略图、卡片文字、结果上限和离线结果页的保存规则统一见 [批量工具](image-search-batch.md)；远程 IMG 使用 pageAssets 导出，保持查询页面。

低层适配器 `scripts/image_search_browser.mjs` 提供提交、现有页收集及边界核验；不直接绕过 runner 的任务去重和恢复保护。便利 `searchImage` 初始加载未稳定，不用于默认工作流。

## 结果解释

| 状态/字段 | 含义 |
|---|---|
| `file_selected` | 文件选择器收到输入，不等于图已加载 |
| `awaiting_query` | 稍后观察同页，不重新提交 |
| `query_ready` / `full_frame_verified` | 页面就绪及全图范围分别核验 |
| 任务 `ready` | 页面就绪、范围通过且有候选；该引擎直接复用 |
| `needs_scope_verification` | 范围未通过，候选降级为线索 |
| `needs_input_verification` | 人工核验既有页面输入身份，不直接绑定结果 |
| `query_complete_no_links` | 新流程中表示页面明确显示无结果且全图已核验；旧记录出现新链接时可按证据复核，不表示来源不存在 |
| `submission_uncertain` / `tab_unavailable` | 恢复调查；只有未选择文件的双重证据允许同 attempt 自动重试 |

文字/Logo ROI 和完整图片查询范围仍需核验；有链接不能替代范围证据。候选页面、发布者命中与精确输入出处分别表述。空链接不证明没有来源，`negative_search_claimed` 保持 false。

DOM 正文只在模块内消费；角点使用只读 DOM 测量，Lens 自动拖动后回读，不需要逐次截图。Yandex 竖图裁剪角贴近视口底部时，Lens 路径临时扩展视口并在本次收集结束恢复；Yandex 自身由 API 整图 URL 建立范围，不做裁剪拖动。Yandex 全图需可见裁剪框与 URL `crop=0;0;1;1` 同时通过；Lens 需四个具名角点分别对应 `(0%,0%)`、`(100%,0%)`、`(0%,100%)`、`(100%,100%)`。上传的视频帧另须经 `ImageSearchBatch.verifyReview` 按 SHA 与 `view_image` 记录确认是未裁切的单帧。任一范围校验失败时不读取候选链接，也不会把局部范围标成全图。进度回调由协调者更新共享任务，阶段结果保存到自己的 worker 目录，不生成逐点击日志。耗时采用外层 Cua 工具 wall time，不将内部 `Date.now` 计时当作用户耗时。

Lens 当前角点滑块有时把坐标放在 `aria-valuetext`、`aria-description` 或 `aria-describedby` / `aria-labelledby` 引用的文字中，而不是 `aria-label`。低层适配器会合并这些只读标签再核验四角，避免页面已显示全幅而旧解析器仍报 `corner_geometry_not_ready`。适配器修复及实际全幅查询/同 job 恢复记录见 [TW-0068 运行 30](../../runs/tw0068-triplets-20261020-30/workers/coordinator/SUMMARY.md)；这项兼容性验证只说明查询范围就绪，不说明候选来源已确认。

实例内缓存标签页句柄，应复用同一 Runner，减少重复获取整页 AX 输出；恢复新实例时仍须核对页面身份。

`summarizeImageSearch` 用于生成短摘要。既有页身份缺失时先执行人工 `verify_existing_query_identity`；未知输入的结果不得挂到当前 SHA 任务。浏览器运行时可能没有 `process` 全局，不能据此绕过锁、猜 PID 或删除未知活跃锁；协调者确认 owner 后恢复。

## 验收

当前 Lens 三视频验收、抽帧实测、回归和未覆盖分支从 [状态与证据入口](../status/image-search.md) 读取，按对应 verification 的范围判断。2026-10-13 的双站报告保留为历史对照，不能覆盖当前用户指定的平台范围。
