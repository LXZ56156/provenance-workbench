# 来源核验工作台 (Provenance Workbench)

从平台片段到官方目录与云盘归档：视觉匹配、来源确证与片库管理的一体化本地工作台。

- **本地运行**：1 个统一保活壳层（8789）+ 4 个本地 Web 应用（8790–8793）与命令行流水线全部跑在本机（`127.0.0.1`）。
- **默认零云盘写入**：复核页面只读；归档由主控在审批通过后串行执行。
- **证据可追溯**：每个结论都落盘为结构化结果、视觉证据与检索账本。

## 它做什么

| 职责 | 说明 |
|---|---|
| **来源核验流水线** | My Twitter 未匹配视频 → 按时长抽前/中/后三帧 → Lens/Yandex 图搜 → 候选来源 → 官方目录比对 → 视觉复核 → 归档；每轮记录来源、查询、支持/冲突与下一条路线。 |
| **官方片库检索** | 本地「片库」目录浏览器：厂牌、演员、场次、剧照、官方链接、磁力补源与云盘匹配状态。 |
| **云盘整理去重** | PikPak 云盘实查、L1–L4 去重审计、批量命名归档与 `_trash/` 安全隔离；所有写入后回读。 |

## 数据流

```text
My Twitter 片段 ──► 抽帧（前/中/后） ──► Lens / Yandex 图搜
                                              │
                                              ▼
                                    候选来源（视觉 + 文字）
                                              │
                                              ▼
                          官方片库（catalog.sqlite）候选场次/剧照
                                              │
                                              ▼
                        视觉复核（8790 工作台，模型 + 人工）
                                              │ approved
                                              ▼
                      PikPak 云盘归档（官方 CLI，写后回读）
```

## 统一壳层与四个本地应用

| 正式名称 | 口语简称 | 端口 | 启动 | 主要职责 |
|---|---|---|---|---|
| **Provenance Studio 统一保活工作台** | 统一工作台、壳层 | `8789` | [一键启动全部功能.cmd](一键启动全部功能.cmd) / [双击启动统一工作台.cmd](双击启动统一工作台.cmd) | 一键拉起并托管四端服务（8790–8793）与 8789 反向代理壳层，**仅打开 1 个浏览器标签页**，四端无刷新原地切换与主题/深链同步 |
| **My Twitter 视觉匹配工作台** | 工作台、匹配工作台 | `8790` | [双击启动视觉匹配工作台.cmd](双击启动视觉匹配工作台.cmd) | 候选复核（Precision-Max + 三维来源分类 + 水印/低清防呆）、候选画廊、原片多线程播放核验（PotPlayer / mpv）；默认 0 云盘写入 |
| **Mike 片库检索** | 片库检索、片库页面 | `8791` | [双击启动片库检索.cmd](双击启动片库检索.cmd) | 官方目录浏览、厂牌增量拉新、磁力优选、追新订阅、自动归档与多线程加速播放（PotPlayer / mpv） |
| **PikPak 网盘管家** | 网盘管家 | `8792` | [双击启动网盘管家.cmd](双击启动网盘管家.cmd) | 全盘检索、L1–L4 去重并排审计、`_trash/` 批量安全隔离、批量命名归档、实时同步（含自动认证引导）、多线程加速播放与回收站结算 |
| **任务与资源监视工作台** | 任务监视器 | `8793` | [双击启动任务监视器.cmd](双击启动任务监视器.cmd) | CPU / dGPU / VRAM / RAM 实时遥测曲线、运行档位热切换、实时日志流、待完成任务队列与安全暂停/续跑 |

- 「片库」指共享数据底座（`data/catalog.sqlite`、`data/previews/`、`explorer.sqlite`），不是某个页面。
- 「画廊」只指界面组件：8790 的候选作品画廊与 8791 详情里的剧照画廊。
- 「一键继续」是 My Twitter 流水线入口（[一键继续.cmd](一键继续.cmd)），不是工作台页面。

## 快速开始

环境：

- Windows（本机 Windows 11 实测）；Node.js 本机 v24.18.0 实测，脚本依赖内置 `node:sqlite`，无 npm 依赖。
- Python 虚拟环境：`.venv-vision`（[requirements-vision.txt](requirements-vision.txt)）与 `.venv-image-search`（[requirements-image-search.txt](requirements-image-search.txt)）。
- PikPak 云盘操作使用官方 CLI，登录与命令见 [PikPak CLI](docs/tools/pikpak-cli.md)。
- Lens/Yandex 图搜复用真实 Edge 会话，见 [图搜浏览器接口](docs/tools/image-search-browser.md)。

启动与常用命令：

```powershell
# 一键全开（8789 统一壳层 + 8790 / 8791 / 8792 / 8793；仅开 1 个浏览器标签页，关窗口优雅停全套）
.\一键启动全部功能.cmd
# 等价：.\双击启动统一工作台.cmd 或 node scripts/workspace-launch.mjs

# 状态与队列
node scripts/workflow.mjs status
node scripts/workflow.mjs queue

# 搜图任务（先查再跑，不要重复提交）
node scripts/image-jobs.mjs list
node scripts/image-jobs.mjs plan <ID>
```

> `data/`、`models/`、`runs/`、`research/`、`state/`（除 `project.json`）等目录不入库。新克隆需要按 [片库检索手册](docs/tools/catalog-explorer.md) 生成本地片库与索引后再启动 8791。

## 常用操作

| 场景 | 命令 / 文档 |
|---|---|
| 推特文件夹新增视频入库 | 8790 左侧栏点「一键运行 / 刷新」；或增量执行 `node scripts/twitter-workbench-run.mjs --stages scan,ingest,frames` → `--stages match,segments --tasks TW-xxxx` |
| 云盘批量整理 | `node scripts/cloud-organize.mjs plan --scope mypack` → 审阅 `data/cloud-organize/*.md` → `apply --plan ... --yes` → `verify --plan ...` |
| 片库低清批量升级 | `node scripts/cloud-upgrade.mjs plan --max-height 720` → 审阅 `runs/cloud-upgrade-*/plan.md` → `apply --plan ... --yes --limit 1` |
| 云盘清理盘点（只读） | `node scripts/cloud-cleanup.mjs` → `runs/cloud-cleanup-*/plan.md`；`apply --plan ... --dry-run` 预演 |
| 网盘自动守护 | `node scripts/cloud-autopilot.mjs --delta --dry-run` |
| 工作区磁盘清理（默认预览） | `node scripts/workspace-gc.mjs` → 确认可回收项后执行 `node scripts/workspace-gc.mjs --apply` |
| 任务查询 | `node scripts/workflow.mjs status` / `queue` / `blockers --limit 5` / `status <ID>` / `query --id <ID>` |

## 目录结构

| 目录 | 用途 |
|---|---|
| `apps/` | 统一壳层（8789）+ 四个本地 Web 应用（8790–8793）与共享 UI Kit |
| `scripts/` | 流水线、抓取、视觉匹配与维护脚本 |
| `docs/` | 流程、政策、工具手册与索引 |
| `config/` | 厂牌、官方域名、屏蔽名单等静态配置 |
| `tests/` | Node/Python 单元与集成测试 |
| `state/project.json` | 当前阶段、覆盖范围、阻断与下一步 |
| `state/`（其余） | 任务队列、账本与缓存（本地，不入库） |
| `research/` | 单项证据与来源（本地，不入库） |
| `runs/` | 每轮结果包与恢复记录（本地，不入库） |
| `archive/` | 历史材料，按 ID/哈希检索（本地，不入库） |
| `data/` | 片库数据底座与预览图（本地，不入库） |
| `models/` | 本地模型权重（本地，不入库） |

## 文档导航

| 内容 | 入口 |
|---|---|
| 全量文档索引 | [docs/INDEX.md](docs/INDEX.md) |
| 多线程播放代理与双引擎 | [stream-proxy-playback.md](docs/tools/stream-proxy-playback.md)（PotPlayer / mpv + uosc + thumbfast） |
| 来源研究方法与政策 | [source-review.md](docs/policies/source-review.md) · [browser-lifecycle.md](docs/policies/browser-lifecycle.md) |
| 整理与归档流程 | [organization.md](docs/workflows/organization.md) |
| 来源发现流程 | [research.md](docs/workflows/research.md) · [research-pipeline CLI](docs/tools/research-pipeline.md) |
| 搜图流程 | [image-search.md](docs/workflows/image-search.md) · [批量搜图](docs/workflows/image-search-batch.md) |
| 并行与恢复 | [parallel.md](docs/workflows/parallel.md) · [recovery.md](docs/workflows/recovery.md) |
| 当前状态 | [My Twitter 状态](docs/status/my-twitter.md) · [图搜状态](docs/status/image-search.md) |

## 运行原则

- 云盘事实以带时间戳的当前回读为准；本地索引与计数只是缓存。
- 归档只在审批通过后由主控串行执行，同一时间只允许一个归档事务。
- 来源发现 worker 的自动视觉比对只读目标帧与官方候选预览图，不下载或播放完整视频。
- 历史争议按任务 ID、文件哈希或关键词检索 `archive/`，不全文加载旧进度。

## 自动化会话入口

1. 读本页、[文档索引](docs/INDEX.md) 与 [state/project.json](state/project.json)。
2. 按任务 ID 只读 `state/tasks/<ID>.json` 及对应证据引用。
3. 遇到历史争议再检索 `archive/`。

## 历史与规划

最新架构总览见 [V13.0 / V13.1 架构重构与性能优化总览](docs/plans/v13-workbench-overhaul-summary.md)；历史方案（V3–V12）见 [docs/INDEX.md](docs/INDEX.md) 第 2–3 节与 [docs/plans/](docs/plans/)。
