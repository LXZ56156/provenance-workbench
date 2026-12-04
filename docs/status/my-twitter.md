# My Twitter 与全链路系统状态基线（2026-12-04）

> 本页汇总当前活跃流水线、共享数据底座与五端本地套件（`8789` 统一保活壳层 + `8790 / 8791 / 8792 / 8793`）的**最新实测基线**。  
> 历史轮次调试详情请按任务 ID 读取 [archive/](../../archive/) 或使用 `node scripts/workflow.mjs history <ID> --limit 8`；不要将 V1–V4 的旧统计数字视为当前现状。

## 1. 一键入口与五端本地套件

- **全套一键启动**：双击 [双击启动统一工作台.cmd](../../双击启动统一工作台.cmd) 或 [一键启动全部功能.cmd](../../一键启动全部功能.cmd)（等价 `node scripts/workspace-launch.mjs`），全部 `.cmd` 均为纯 ASCII + CRLF。V13 Supervisor 并行拉起 5 端服务（冷启动 **`~0.62s`**），**仅打开 1 个 Edge 标签页**指向 `http://127.0.0.1:8789/`；内置父进程心跳看门狗（关闭终端窗口或 `Ctrl+C` 即优雅停全套，零孤儿进程）与 5 MB 自动日志轮转（`runs/workspace-logs/*.log`）。
- **8789 Provenance Studio 统一保活壳层**：`apps/studio-shell/` · 反向代理四端并维持常驻状态，PostMessage Protocol v2 同步主题、深链队列、返回面包屑、后台任务胶囊与服务在线态。
- **8790 My Twitter 视觉匹配工作台**：[双击启动视觉匹配工作台.cmd](../../双击启动视觉匹配工作台.cmd) · 手册：[mike-workbench.md](../tools/mike-workbench.md)
- **8791 Mike 片库检索**：[双击启动片库检索.cmd](../../双击启动片库检索.cmd) · 手册：[catalog-explorer.md](../tools/catalog-explorer.md)
- **8792 PikPak 网盘管家**：[双击启动网盘管家.cmd](../../双击启动网盘管家.cmd) · 手册：[drive-manager.md](../tools/drive-manager.md)
- **8793 任务与资源监视工作台**：[双击启动任务监视器.cmd](../../双击启动任务监视器.cmd) · `apps/task-monitor/`
- **My Twitter 离线批跑入口**：[一键继续.cmd](../../一键继续.cmd) → `node scripts/twitter-workbench-run.mjs`（默认 `--precision-max`）。
- **工作区磁盘清理**：`node scripts/workspace-gc.mjs`（默认 `--dry-run` 只读预览，`--apply` 清理过期 `runs/`/`reports/`/`scratch/`；2026-12-02 实机已安全释放 `9,110.16 MB`）。

## 2. 最新全量基线实测

### 2.1 My Twitter 批处理与三维来源分类（275 项）

数据来源：`runs/twitter-match-current/batch-state.json` & `runs/twitter-match-current/results.json`

| 维度 | 类别 | 数量 | 说明 |
|---|---|---:|---|
| **批次裁决** | 总任务 (`done`) | **275** | `queued: 0 / running: 0 / abstain: 0 / error: 0` |
| | `auto_accept` | **90** | 高置信自动建议（非自动归档；含低清缩略图与域名水印双重护栏） |
| | `needs_review` | **181** | 待人工复核（含 `TW-0180` 等域名水印冲突与 `<240px` 缩略图降级项） |
| | `blocked_no_frames` | **4** | 无有效抽帧（`TW-0495, TW-0496, TW-0497, TW-0516`） |
| | `blocked_no_candidates` | **0** | 0 项完全无候选 |
| **三维来源分类** | 本库命中 (`in_catalog_matched`) | **126** | 命中官方目录且来源自洽 |
| | 疑似本地厂牌漏录 (`suspected_local_studio`) | **93** | 高度疑似 Mike/签约厂牌但未在本地精确闭合，可直达 8791 查库 |
| | 外部商业厂牌 (`external_commercial_studio`) | **3** | 识别到外厂商业片商或独立个人收费域名水印（如 `RoxyRaye.com` 等） |
| | 业余或零碎片段 (`amateur_or_miscellaneous`) | **20** | 非商业厂牌自拍、剪辑碎片或合集未归因 |
| | 未分类 (`unclassified`) | **29** | 历史已锁定或待重新归因条目 |
| | 缺失 (`blocked_no_frames`) | **4** | 无帧未能进入分类 |

### 2.2 共享数据底座与核心接口实测性能（V13.2）

| 数据源 / 接口 | 实测规模 / 响应 | 说明 |
|---|---|---|
| `data/catalog.sqlite` | **109.75 MB**（10 厂牌 / **24,332** 场） | 官方目录唯一事实源（已修复 DirtyAuditions 同名 slug 误杀，补齐至 279 场） |
| `data/catalog-explorer/explorer.sqlite` | **86.52 MB**（Mike 生态圈 **5,267** 场） | 8791 原子热重载检索索引；FTS5 转义 + `LIKE` 演员兜底 + 未编目网盘 Mike/ManyVids 影片融合 |
| `data/drive-state.sqlite` | **35.78 MB**（46,563+ 对象） | 8792 网盘管家与 `cloud-autopilot` 实时写穿镜像；`/api/dedup` 启用 `gzip` |
| `state/vlm-cache/vlm_cache.sqlite` | **10.90 MB** | 8793 通过原生 Node 24 `node:sqlite` 直接查询（已清理 0 字节残留 `state/vlm_cache.sqlite`） |
| `8790 /api/results` | 预热后 **`62 ms`** / `304` **`2.4 ms`** | 启动监听异步预热 + `mtime` 缓存 + `gzip` + `ETag`，所有 POST 自动失效 |
| `8792 /api/browse` | 热响应 **`30.7 ms`** | SQLite `data_version:total_changes` 零脏读缓存；`1920/1280/960` 三视口零右边界溢出 |
| `8793 /api/pending` / `/api/telemetry` | `7.9 ms` / `16.0 ms`（`gzip`） | 扫描 `labels/*.json` 内容签名 + 5s TTL；支持 `?since=` 增量拉取与独立批跑实时追踪 |
| 自动化测试门禁 | Node **`573/573`** · Pytest **`148 passed`** | E2E 动态端口隔离（不中断在线 8789–8793）；24 组合真实 Edge CDP 零报错/零破图/零溢出 |

## 3. 当前主架构核心能力（V13.0 / V13.1）

1. **8789 统一保活壳层与共享体验**：静态前端 + PostMessage Protocol v2 + 零 404 `innerHTML` 代理改写；三档视口（`1920 / 1280 / 960`）零溢出单行顶栏、双主题实时同步、统一后台任务进度抽屉与双模式 PikPak 登录弹窗（浏览器 OAuth + 设备码）。
2. **8790 Precision-Max 视觉复核工作台**：镜头切变密集抽帧 + LoFTR + Qwen3-VL-Reranker-2B + 9B/35B-Heretic 级联仲裁 + 三维来源分类与域名水印/低清图双门禁；SHA-1 原片 PotPlayer 核验与全量 POST CSRF 防护；默认 0 云盘写入。
3. **8791 Mike 片库检索全厂牌闭环**：10 厂牌增量拉新（含转播去重与 0 变更跳过重建）、`--stage` 原子热切换、多源磁力优选、追新订阅与后台归档。
4. **8792 PikPak 网盘管家**：全景浏览、L1–L4 去重并排审计与 `safe_auto` 批量安全隔离、异步目录同步（带进度与取消）、常驻 CLI 认证胶囊（30s 缓存）与 `_trash/` 结算。
5. **8793 任务与资源监视工作台**：前后端分离模块化（`apps/task-monitor/`）、CPU/dGPU/VRAM/RAM 实时遥测曲线、运行档位热切换、流水线与五服务自身日志查看、单服务重启与待办队列原地跳 8790。

## 4. 关键规范与边界

- **云盘操作铁律**：所有云盘读写统一走官方 `pikpak` CLI；任何清理优先隔离至 `_trash/` 并回读验证；本地服务仅监听 `127.0.0.1`，写请求校验同源/环回防护；PotPlayer 签名 URL 与 OAuth 凭证只驻留内存，不落盘、不写日志、不回传前端。
- **My Twitter 归档命名**：不写 `@账号`/推特出处，按 `片商-场次标题-演员-TwitterClip-日期-分辨率`；复核与 `archive-approval.json` 确认由主控串行执行并回读验证。
- **人工备注与黄金基准**：人工标签（`data/twitter-match/labels/*.json`、`data/ground_truth_benchmarks.json`）在各轮重跑与 `--refresh-provenance` 中受 `user_locked` 物理锁定保护。

## 5. 架构演进里程碑索引

| 代际 | 时间 | 核心变化 | 主方案 / 台账 |
|---|---|---|---|
| **V14 (推进中)** | 2026-12-04 | Stage 0 全量 6 路解耦索引 + 4,754 影棚 IDF 降权 + 5 折校准融合器与刚性护栏 + VLM 4×2 法医法庭（`v14_desktop_safe` 4B ≤5.8GB / `v14_idle_max` 35B）+ TransNetV2 6 维分段；8791 单场文件夹自动下钻与未编目网盘 Mike/ManyVids 影片联动；V14 模型 CPU offload 根治 mmap `MemoryError`，8790/8793 独立批跑暂停/恢复与 PID 真实存活校验（`v14-full-eval` 当前 128/277 已暂停，可断点续跑） | [v14-cross-moment-scene-reid-blueprint.md](../plans/v14-cross-moment-scene-reid-blueprint.md) |
| **V13.0 / V13.1** | 2026-12-02 | 五端并行 0.62s 冷启动与零孤儿看门狗；8789 静态化 + Protocol v2 + 零 404 改写；8793 模块化；8791 零变更跳过重建 + 8792 异步同步；8790 `gzip+ETag/304`（58ms）+ 全量 POST CSRF 守卫；安全磁盘 GC 与真实 Edge CDP 门禁 | [v13-workbench-overhaul-summary.md](../plans/v13-workbench-overhaul-summary.md) |
| **V12.0** | 2026-12-01 | 8789 统一保活壳层上线、8793 任务监视器接入、Studio Carbon / Ceramic Porcelain 双主题与 PikPak 自动认证引导 | [task-monitor-workbench.md](../plans/task-monitor-workbench.md) |
| **V8** | 2026-11-30 | 三端视觉 UI 与跨端体验升级：单行 56px 顶栏、`/api/ui-prefs` 跨端口主题同步、`Ctrl+K` 全局命令面板与 `8791 → 8790` 反向关联 | [ui-ux-v8-optimization-plan.md](../plans/ui-ux-v8-optimization-plan.md) |
| **V7** | 2026-11-29 | 共享 UI Kit、明暗主题、Styled Modal、8790 抽屉闭环、8791 灯箱与语法助手、8792 全向排序/面包屑/Shift 连选 | [ui-ux-v7-optimization-plan.md](../plans/ui-ux-v7-optimization-plan.md) · [追踪台账](../plans/ui-ux-v7-tracking.md) |
| **V6** | 2026-11-29 | 三端效率与防呆重构、SHA-1 原片 PotPlayer 核验、三端双向直达、一键全套启动器 + 域名水印/低清图门禁 | [ui-ux-v6-optimization-plan.md](../plans/ui-ux-v6-optimization-plan.md) · [追踪台账](../plans/ui-ux-v6-tracking.md) |
| **V5** | 2026-11-28 | `drive-state.sqlite`、`Precision-Max` + 35B-Heretic 级联、三维来源分类、L1–L4 去重、`cloud-autopilot`、`8792` 网盘管家 | [system-architecture-v5-optimization-plan.md](../plans/system-architecture-v5-optimization-plan.md) · [追踪台账](../plans/system-architecture-v5-tracking.md) |
| **V4 & 前期** | 2026-10-25 ~ 11-17 | 本地混合卸载 VLM、前后景解耦、人工备注闭环、10 厂牌剧照补齐与合集切分 | [v4-local-multimodal-pipeline-upgrade.md](../plans/v4-local-multimodal-pipeline-upgrade.md) · [visual-matching-v2-runbook.md](../plans/visual-matching-v2-runbook.md) |
