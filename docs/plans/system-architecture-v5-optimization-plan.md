# PikPak 系统架构 V5 全链路优化与三端协同实施方案

> **状态**：✅ 已完成（2026-11-28 Phase 1–4 全部实现并验证闭环，详见 [system-architecture-v5-tracking.md](system-architecture-v5-tracking.md)）  
> **适用范围**：`8790 My Twitter 视觉匹配工作台`、`8791 Mike 片库检索`、`8792 PikPak 网盘管家（规划新增）`、后台自动守护与共享数据底座  
> **关联文档**：[工作入口](../../README.md)、[文档索引](../INDEX.md)、[V4 本地多模态升级方案](v4-local-multimodal-pipeline-upgrade.md)、[片库检索与云盘整理方案](catalog-explorer-cloud-and-organization.md)、[片库检索后续优化](catalog-explorer-cloud-followups.md)、[整理流程](../workflows/organization.md)、[PikPak CLI](../tools/pikpak-cli.md)

---

## 一、核心目标与现状基线（2026-11-28 实测）

### 1.1 优化目标
1. **整体架构重构**：打破三套系统“静态快照 + 离散 JSON/CSV”的数据割裂，建立实时写穿（Write-Through）的云盘状态库与增量视觉向量库，打通从片库拉新、工作台识别到网盘整理/播放的端到端闭环。
2. **8790 工作台极致准确率与三维来源分类**：在**不限制本地推理时间**的前提下，最大化发挥本机硬件与重型无审查大模型潜力，并将未知视频精准分类为：**本地目录厂商（含命中场次或目录漏录预警） / 外部商业厂牌（识别出具体厂牌） / 个人业余或零碎作品**。
3. **8791 作品检索全自动体验**：打通“全厂牌自动拉新 → 多源磁力优选 → 云盘自动落盘与归档 → 一键 PotPlayer 播放”的完整无感链路。
4. **网盘四级去重与双工具管理**：构建 L1–L4 四级安全去重流程，配套**外部手动可视化网盘管家（8792）**与**自动管理守护引擎（`cloud-autopilot`）**。

### 1.2 当前现状基线与结构性瓶颈
- **硬件环境**：RTX 4060 Laptop（8 GB VRAM）、Ryzen 7 7840H、31.19 GB RAM；`D:\models\` 已部署 `qwen3.5-9b-uncensored`、`qwen3.6-35b-a3b-heretic`、`qwen3.6-35b-a3b-iq2s`、`qwen3-vl-embedding-2b`、`qwen3-vl-reranker-2b`、`insightface/buffalo_l`；项目内另有 `models/dinov2-base`、`models/segformer-clothes`、`models/u2net`、Kornia `LoFTR` 与 `RapidOCR`。
- **8790 匹配现状（`runs/twitter-match-current/results.json`，275 项）**：
  - 分布：`auto_accept: 95`、`needs_review: 172`、`blocked_no_frames: 7`、`blocked_no_candidates: 1`。
  - `needs_review` 前几大原因：`vlm_guardrail:insufficient_biometric_or_geom_for_auto` (**67**)、`user_confirmed_correct` (22)、`vlm_none_match_catalog_gap` (**16**)、`vlm_guardrail:cv_face_mismatch_veto` (**13**)、`vlm_guardrail:pairwise_has_contradictions` (**13**)、`compilation_segments` (10)。
  - **关键瓶颈**：`scripts/lib/local_vlm_server.py` 默认 `max_gguf_gb = 14.0` 屏蔽了 `Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M`；`score_rows` 与 `rerank_scene_candidates` 存在多处截断（Top-36/12/8 与 2帧×1图）；OCR 水印与 VLM 缺少外部厂牌与业余自拍的结构化三级分类流程；向量索引未随新片增量更新。
- **8791 检索现状**：
  - `scripts/fetch_latest_scenes.py` 仅覆盖 5 个 `mjedge` 厂牌，未覆盖 `pervcity`、`evilangel`、`bangbros`、`dirtyauditions`、`julesjordan`。
  - `apps/catalog-explorer/server.mjs` 的 `POST /api/catalog/sync-latest` 仅执行拉新脚本写入 `catalog.sqlite`，**未重建 `explorer.sqlite` 且未热重载内存中的 `db` 连接**。
  - 磁力任务轮询仅依赖前端详情弹窗开启期间触发，且下载完成后未自动归档到 `Actress/`。
- **网盘现状（`reports/drive-index-live.csv`，46,556 个活跃文件）**：
  - 存在 **1,623 组 SHA-1 重复**（共 1,885 份多余副本；扣除纯 `Actress/` 多人合作副本后，仍有 **194 组** 跨目录/未归档重复），以及大量低清/片段与完整片并存的语义重复。
  - `cloud-organize.mjs`、`cloud-cleanup.mjs`、`cloud-upgrade.mjs`、`refresh-cloud-links.mjs` 为独立 CLI 脚本，缺少统一的可视化手动工具与增量自动守护。

### 1.3 约束与安全铁律（全程保持）
- 所有新模块与优化必须接入生产主入口（`一键继续.cmd`、`双击启动视觉匹配工作台.cmd`、`双击启动片库检索.cmd`、新建 `双击启动网盘管家.cmd` 等），严禁停留在孤立脚本（见 [AGENTS.md](../../AGENTS.md)）。
- 所有云盘读写统一使用官方 `pikpak` CLI；云盘删除与重度变更严格遵循 **`plan` → `_trash/` 隔离 → 回读校验 → 人工二次确认清理**，禁止绕过隔离区直接硬删用户媒体。
- 本地服务仅监听 `127.0.0.1`，写操作校验 `Origin` 与 `Sec-Fetch-Site: same-origin`；签名播放链接只在内存中使用，不落盘、不回传前端、不写日志。

---

## 二、全局系统架构与共享数据底座

### 2.1 三端协同架构

```mermaid
flowchart TB
    subgraph DataHub["共享数据与特征底座"]
        CAT["data/catalog.sqlite\n官方目录事实源"]
        EXP["data/catalog-explorer/explorer.sqlite\n8791 物化检索库（支持原子热切换）"]
        DRV["data/drive-state.sqlite (新增)\n云盘实时镜像 + 去重簇 + scene_cloud + task 队列"]
        VEC["增量视觉特征索引\nQwen3-VL-2B / Face-Index / 背景布景库"]
        CAT --> EXP
        CAT --> VEC
    end

    subgraph WebApps["三大本地工作台 (127.0.0.1)"]
        W8790["8790 视觉匹配工作台\nPrecision-Max + 三维来源分类"]
        W8791["8791 Mike 片库检索\n全厂牌拉新 + 最优片源 + PotPlayer"]
        W8792["8792 PikPak 网盘管家 (新增)\n全景浏览 + 4级去重 + 手动整理/播放"]
    end

    subgraph Engine["后台执行与调度引擎"]
        LOCK["GPU / VLM 互斥调度锁\n(8GB VRAM 防争抢)"]
        AUTO["scripts/cloud-autopilot.mjs\n增量扫描 / 去重体检 / 安全自治归档"]
        POLL["8791 常驻 Task Poller\n脱离浏览器的云添加/重命名/归档闭环"]
    end

    DataHub <--> WebApps
    DataHub <--> Engine
    W8790 -- "发现缺失完整片 -> 一键跳至 8791 补源" --> W8791
    W8790 -- "审批通过 -> 生成归档意图" --> AUTO
    W8791 -- "下载/归档完成 -> Write-Through" --> DRV
    W8792 -- "人工计划/清理 -> CLI 串行回读" --> Cloud["PikPak 云盘"]
    AUTO -- "Official pikpak CLI" --> Cloud
```

### 2.2 统一云盘状态库：`data/drive-state.sqlite`
取代当前静态快照式的 `reports/drive-index.csv` + `data/catalog-explorer/cloud-links.sqlite`（初期保留 `cloud-links.sqlite` 兼容视图或双写过渡，稳定后统一切换），核心表结构设计如下：

| 表名 | 核心字段 | 用途 |
|---|---|---|
| `meta` | `key`, `value` | 记录 `last_full_scan_at`、`last_delta_scan_at`、目录游标、`snapshot_at` |
| `cloud_files` | `file_id (PK)`, `parent_id`, `name`, `path`, `kind`, `size`, `sha1`, `duration`, `width`, `height`, `parsed_json`, `trashed`, `updated_at`, `verified_at` | 云盘实时元数据镜像（增量扫描 + Write-Through 实时单行更新） |
| `dedup_groups` | `group_id (PK)`, `level (L1/L2/L3/L4)`, `key_hash`, `keep_file_id`, `status (open/whitelisted/isolated/resolved)`, `reclaimable_bytes`, `evidence_json`, `updated_at` | 持久化四级去重扫描结论与多人合作白名单状态 |
| `scene_cloud` | `scene_id (PK)`, `file_id`, `tier (complete/clip/likely)`, `score`, `evidence_json`, `source`, `updated_at` | 片库场景与云盘视频实时匹配关系（供 8791 与 8790 共享） |
| `cloud_tasks` | `scene_id (PK)`, `task_id`, `status`, `magnet`, `info_hash`, `file_id`, `file_name`, `expected_name`, `collection_json`, `auto_archive`, `error_code`, `created_at`, `updated_at` | 8791 补源任务队列（后台 Poller 持久化追踪） |
| `watch_subscriptions` | `sub_id (PK)`, `scene_id`, `min_height`, `mode (missing/upgrade)`, `status`, `last_checked_at` | 自动追新与洗版订阅队列 |
| `cloud_ops_log` | `op_id (PK)`, `source (autopilot/8791/8792/archive)`, `action`, `file_id`, `before_json`, `after_json`, `readback_ok`, `created_at` | 统一审计与可逆恢复流水账 |

### 2.3 本地 8 GB 显存互斥调度锁
- 引入轻量文件锁/本地状态文件 `runs/.gpu-lease.json`：当 `8790` 运行 `Precision-Max` 阶段（`Qwen3-VL-Embedding` / `LoFTR` / `Reranker` / `35B-Heretic llama-server`）时持有显存租期；`8791` 增量向量追加或 `8792` 操作在检测到活跃租期时自动排队等待，避免同时拉起 PyTorch 与 `llama-server.exe` 导致 8 GB VRAM 溢出。

---

## 三、子方案一：8790 视觉匹配工作台优化（极致精度 + 三维来源分类）

### 3.1 `Precision-Max` 无妥协高精度识别流水线
以“不计单任务耗时、最大化辨识准确率”为准则，对 [twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py)、[extract-frames-from-tasks.mjs](file:///d:/projects/PikPak/scripts/extract-frames-from-tasks.mjs)、[qwen_vl_retrieval.py](file:///d:/projects/PikPak/scripts/lib/qwen_vl_retrieval.py) 与 [local_vlm_server.py](file:///d:/projects/PikPak/scripts/lib/local_vlm_server.py) 实施以下升级（通过 `--precision-max` 或工作台默认模式启用）：

1. **镜头切变 + 密集全视角抽帧（突破 67 项 `insufficient_biometric_or_geom`）**：
   - 将默认采样由“6 点取 Top-3”升级为**基于直方图/场景切变与等距混合的 12–16 帧密集采样**（确保同时覆盖正脸特写、全身服饰、纹身/首饰局部、室内全景），解决只取 3 帧容易全落在背面/特写死角的问题。
   - **跨帧人脸聚类代理（解决 13 项侧脸低分误杀）**：先在同一视频的所有抽帧内对检测到的人脸向量做 DBSCAN/余弦聚类，选出每个独立女性角色检测质量（`det_score × 正脸对称度`）最高的 Top-2 帧作为该角色生物代理特征，再与剧照库比对，消除单张侧脸/运动模糊帧拉低 `face_similarity` 的问题。
2. **全面取消 Phase A/B 截断与降采样**：
   - `score_rows` 中取消 `refine_limit=36`、LoFTR `refined_rank < 8`、SegFormer `refined_rank <= 12` 限制，对粗排 Top-50 候选**全量**执行高分辨率 `LoFTR (max_side=960~1024)` + `SegFormer` 前景掩模 + 全量剧照人脸扫描。
   - `rerank_scene_candidates` 将交叉打分规模从 `max_query_frames=2, max_cand_previews=1` 扩展到 `max_query_frames=5, max_cand_previews=4`，覆盖全部 Top-30 候选。
3. **重型无审查 VLM 级联仲裁（`9B` + `35B-Heretic` 双模型委员会）**：
   - 在 `local_vlm_server.py` 增加 `precision_max` 档位，允许自动切换使用 `D:\models\vlm\qwen3.6-35b-a3b-heretic\Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M`（MoE `--n-cpu-moe` 异构卸载，将 `--reasoning-budget` 提高至 `512~1024`）。
   - **级联逻辑**：
     - 常规高置信通过候选先由 `9B` 初筛；
     - 凡遇 **置信度在 `0.65–0.92`、CV 与 9B 结论冲突、触发 Guardrail 降级、或全部候选判 `NONE_MATCH`** 的任务，自动唤醒 `35B-Heretic` 进行**原分辨率无拼版压缩多图 1v1 终审 + 对称 A/B 顺序互换复核 + 局部细节（纹身/配饰/背景画框）裁剪追问**。
4. **增量视觉向量索引联动**：
   - 改造向量索引构建脚本（新增 `scripts/update_visual_index_incremental.py`）：每次 `fetch_latest_scenes.py` 或补图工具写入新剧照后，仅对新增 `preview_id` 提取 `Qwen3-VL-Embedding-2B`（2048 维）与 `InsightFace`（512 维）向量并**原子追加**到现有 `.bin`/`.npz` 索引文件，无需每次花费近 40 分钟全量重算。

### 3.2 新增阶段：来源属性三维分类引擎（`Stage: Provenance Classification`）

针对未在本地目录获得高置信 `EXACT_MATCH`（或检测到隔离水印）的任务，新增独立的来源属性诊断模块 `scripts/lib/provenance_classifier.py`，将每个任务归入**四态结果之一**：

| 归属类别 (`provenance_class`) | 判定逻辑与证据来源 | 工作台处置建议 |
|---|---|---|
| **`in_catalog_matched`**（本地目录精确命中） | 本地 10 厂牌 1v1 + 双向硬门禁通过 | 确认后写入审批/归档至 `Actress/`（或提示云盘已有完整片） |
| **`suspected_local_studio`**（疑属本地目录厂商 / 目录漏录） | 命中本地 10 厂牌之一特征但无对应场次剧照：<br>1. 增强 OCR 命中本地厂牌名；<br>2. **背景布景指纹库**（基于 `SegFormer` 的 `bg_mask` 反向构建各厂牌固定房间库）高相似度命中；<br>3. VLM 制式探针识别出本地厂牌拍摄风格/Mike Adriano POV 特征/常驻合作女优 | 明确报告具体厂牌（如 `PervCity` / `TrueAnal`），自动触发对应厂牌增量拉新或标记“目录盲区待补图” |
| **`external_commercial_studio`**（外部商业厂牌） | 1. **多帧时序叠加增强 OCR**（对四角水印热区做多帧时间中值去背景+2×放大增强）识别出商业厂牌；<br>2. 视觉 Logo 匹配或 `official-page-leads` / 图搜命中外部商业站；<br>3. `35B-Heretic` 结合商业级多机位布光/制片质感识别出具体厂牌名（扩充字典：`Vixen / Blacked / Tushy / Deeper / Slayed / Brazzers / RealityKings / Mofos / Twistys / DigitalPlayground / TeamSkeet / NaughtyAmerica / Kink / Dorcel / LegalPorno / Private / Hustler` 等） | 明确输出 `external_studio` 名称与依据，路由至 `My Twitter/外部厂牌/<厂牌名>/`（不混入 Mike 本地库反复重跑） |
| **`amateur_or_miscellaneous`**（个人业余或零碎作品） | 既不符合本地 10 厂牌制式，也无外部商业厂牌证据时，由 VLM 专审进一步细分：<br>- `amateur_creator`：含 `OnlyFans / Fansly / ManyVids / LoyalFans / Fanvue` 水印或 `@handle`，或具有手机竖屏自拍、手持晃动、家居自然光、无专业收音特征；<br>- `miscellaneous_fragment`：多格拼图（Collage）、数秒循环无上下文 Clip、二次表情包/字幕混剪、极低清无源杂片 | 明确输出细分标签（个人自拍 / 零碎杂片）与视觉依据，路由至 `My Twitter/业余与零碎/`，彻底清出疑难待审队列 |

**工作台 UI 改造（`scripts/lib/mike-workbench.mjs`）**：
- 左侧任务列表新增**四态来源徽标**与筛选 Tab（`全部 / 本地命中 / 疑属本地盲区 / 外部商业厂牌 / 业余零碎`）。
- 卡片顶部清晰展示 `归属判断`、`识别到的厂商/平台` 与 `VLM+CV 判别依据`；若命中本地场次且 `drive-state.sqlite` 显示云盘无完整片，直接渲染 **`在 8791 中搜索并补全完整片`** 快捷按钮。

---

## 四、子方案二：8791 Mike 片库检索优化（拉新 → 优选 → 落盘 → 播放闭环）

针对 [apps/catalog-explorer/server.mjs](file:///d:/projects/PikPak/apps/catalog-explorer/server.mjs) 与 [fetch_latest_scenes.py](file:///d:/projects/PikPak/scripts/fetch_latest_scenes.py) 实施 4 项闭环改造：

1. **全厂牌增量拉新 + 原子热重载**：
   - **扩充 `fetch_latest_scenes.py`**：新增统一适配器架构，除现有 5 个 `mjedge` 站外，补齐 `pervcity`（流式抓取并立即落盘高清图防 CDN 签名过期）、`evilangel`（Algolia 最新 Mike 96 系列增量同步）、`bangbros`（Mike-only 最新页）、`dirtyauditions`、`julesjordan`。
   - **修复 `POST /api/catalog/sync-latest` 完整链路**：拉新完成后自动串行执行：增量黑图审计 → `refresh-catalog-explorer.mjs` 生成新 `explorer.sqlite.tmp` 原子替换 → **`server.mjs` 关闭旧只读句柄并热重载 `db` 与 `eqSummaryByScene`** → 触发 `update_visual_index_incremental.py` 更新向量索引。
   - **启动秒开非阻塞同步**：[catalog-explorer-launch.mjs](file:///d:/projects/PikPak/scripts/catalog-explorer-launch.mjs) 立即启动服务并打开 `127.0.0.1:8791`，拉新与重建改在后台异步运行，右上角通过状态胶囊实时显示同步进度与“本次新增 X 部新片”。
2. **全源聚合与“最优片源”智能评分器**：
   - 在 [magnet-search.mjs](file:///d:/projects/PikPak/scripts/lib/magnet-search.mjs) 中正式接入 `knaben`、`apibay`、`torrents-csv` 与现有 `cilidog` / `bitsearch` / `bt4g` 并发检索池，提高冷门场次与新片命中率。
   - 新增综合片源排序器 `rankOptimalSource()`：加权评估 **分辨率 (`2160p > 1080p > 720p`) + 做种健康度 (`seeders`) + 码率体积合理性（剔除过小伪高分或虚大单包）+ 单片直出优先于合集 + 时长一致性（±120s）**，在详情页自动标出唯一 **`★ 推荐最优片源`**，并支持一键“自动选优加入云盘”。
3. **后台常驻 Task Poller + 自动重命名与归档入库**：
   - 将原依赖前端打开期间才轮询的逻辑升级为 `server.mjs` 进程内**常驻后台 Poller**（开机/重启自动恢复 `drive-state.sqlite` 中未完成的 `cloud_tasks`）。
   - 云盘任务 `ready` 后：自动定位目标文件（含合集 Scene 映射）→ 规范重命名 → **按开关自动移动归档至 `Actress/<主演员名>/`**（多人片同步更新 `Actress/_index/co-star-links.json`）→ **实时 Write-Through 写入 `drive-state.sqlite` 的 `cloud_files` 与 `scene_cloud`**。
4. **自动追新/洗版订阅与无感播放**：
   - 对云盘缺失或仅为 ≤720p 的场次，详情页支持一键“加入追新/洗版订阅”(`watch_subscriptions`)，由后台低频巡检并在发现达标高清源后自动推入 PikPak `片库补全/`。
   - 卡片左上角与详情页头部统一提供 **`▶ PotPlayer 播放`** 快捷按钮（多版本支持下拉选择清晰度），点击即在内存拉取签名地址直启 PotPlayer。

---

## 五、子方案三：网盘四级去重与手动/自动双管理工具

### 5.1 完整四级去重与内容治理流程（L1 ~ L4）
基于 `drive-state.sqlite` 统一执行以下四级扫描与分级处置，**严守“先移入 `_trash/` 隔离，回读确认无误后再由人工二次确认永久删除”**：

1. **L1 物理完全重复（Exact SHA-1 Dedup）**：
   - 按 `sha1 + size` 聚类。
   - **白名单豁免**：若重复组全部位于不同 `Actress/<演员>/` 目录且登记在 `co-star-links.json`（历史有意多人副本），自动标为 `whitelisted_costar`。
   - **冗余治理**：同目录副本（`_2/_3`）、`My Pack / Pack From Shared / 根目录 / _trash` 与 `Actress/` 重复的，按路径优先级保留规范归档项，其余生成隔离计划移入 `_trash/去重隔离/L1-物理重复/`。
2. **L2 同场不同分辨率/编码重复（Quality & Semantic Dedup）**：
   - 通过 `name-parse.mjs` 与 `explorer.sqlite` 将文件映射至 `scene_id`；同一 `scene_id` 存在多个完整片版本时，按 `分辨率 → 码率/体积 → 规范命名` 保留最优 1 份，低清版移入 `_trash/去重隔离/L2-低清旧版/`。
3. **L3 完整片覆盖片段（Clip-Subsumed Dedup）**：
   - 将 8790 已确认 `scene_id` 的 `My Twitter` 片段与 `Actress/` 完整片比对；若完整片已存在，标为 `subsumed_by_complete`，提示移至 `My Twitter/已由完整片覆盖/` 或 `_trash/去重隔离/L3-已覆盖片段/`。
4. **L4 结构与垃圾文件治理（Structure Hygiene）**：
   - 扫描空文件夹、仅含预览图/txt 广告的目录（严格保护 `Illustrations`、`⚪'s games`、`Hegre-Art.com`、`iPhone` 等保留区）、`sample` 切片及散落根目录的未知文件夹，规划分类整理或隔离。

### 5.2 工具 A：外部手动可视化工具 — **PikPak 网盘管家 (`127.0.0.1:8792`)**
新建独立本地 Web 应用 `apps/drive-manager/`（配套 `scripts/drive-manager-launch.mjs` 与根目录 `双击启动网盘管家.cmd`），供人工直观掌控全盘 46,556+ 个对象：
- **全景目录浏览器 & 瞬时搜索**：基于 `drive-state.sqlite` 秒级展示任意目录结构、体积分布、未规范命名标红；支持按后缀、分辨率、大小、是否重复筛选；提供单目录“实时向 PikPak 同步校对”按钮。
- **去重审计中心**：按 L1 / L2 / L3 / L4 分类展示每组重复簇详情（路径、分辨率、大小、时长、SHA-1、白名单状态），支持**点击任意文件直接调用 PotPlayer 播放核验**、单选/全选保留推荐项并一键将多余项隔离进 `_trash/`。
- **批量整理与命名助手**：选中 `My Pack`、`Pack From Shared` 或根目录文件，自动调用 `catalog.sqlite` + `name-parse.mjs` 预览规范名与归档目录，人工微调确认后后台串行执行 `rename -> mv -> get 回读` 并实时更新 `drive-state.sqlite`。
- **回收站 (`_trash/`) 结算台**：按空间占用降序展示隔离区内容，支持一键还原至原路径，或明确勾选取“二次确认永久清空 (`pikpak rm`)”。

### 5.3 工具 B：自动管理守护工具 — **`scripts/cloud-autopilot.mjs`**
统一编排并升级现有的 [pikpak-scan.mjs](file:///d:/projects/PikPak/scripts/pikpak-scan.mjs)、[cloud-organize.mjs](file:///d:/projects/PikPak/scripts/cloud-organize.mjs)、[cloud-cleanup.mjs](file:///d:/projects/PikPak/scripts/cloud-cleanup.mjs)、[cloud-upgrade.mjs](file:///d:/projects/PikPak/scripts/cloud-upgrade.mjs)：
- **增量扫描模式（`--delta`）**：只高频扫描变动区（根目录、`片库补全`、`My Pack`、`Pack From Shared`、`My Twitter`）与新变更的 `Actress` 子目录，日常巡检控制在数十秒级；支持 `--full` 全盘校验。
- **安全分级自治策略**：
  - **全自动安全动作**：同步写入 `drive-state.sqlite`、清理完全空目录、执行 8790 已经审批通过的 `archive-approval.json` 归档、完成 8791 下载就绪影片的规范重命名与归档、隔离 100% 确定且非白名单的 L1 同目录冗余。
  - **只生成 Plan 待审动作**：L2 低清替换隔离、L3 片段清理、模糊命名移动及所有永久删除操作，统一写入计划表供 8792 界面一键审阅确认或命令行显式 `--apply --yes` 执行。
- **支持计划任务接入**：可按天/按周定时静默巡检并生成健康度与可释放空间日报（`runs/cloud-autopilot-*/report.md`）。

---

## 六、分阶段实施路线与新对话接续台账

> **新对话使用说明**：在新的对话中，只需指明要推进的阶段（例如：“按 [system-architecture-v5-optimization-plan.md](system-architecture-v5-optimization-plan.md) 开始执行 Phase 1”），即可直接对照下表逐项实施并验收，每完成一项在此勾选 `[x]` 并同步更新 `state/project.json` 与相关文档。

### Phase 1：统一云盘数据底座与 8791 闭环修复（✅ 2026-11-28 完成）
- [x] **P1.1 建立 `data/drive-state.sqlite` 与迁移脚本**：基于现有 `drive-index-live.csv`、`cloud-links.sqlite` 初始化统一数据底座，封装共享读写库 `scripts/lib/drive-state.mjs`（支持 Write-Through 单行更新与 `cloud_ops_log` 审计）。
- [x] **P1.2 补齐 8791 全厂牌增量拉新**：扩展 `scripts/fetch_latest_scenes.py` 支持 `pervcity`、`evilangel`、`bangbros`、`dirtyauditions`、`julesjordan` 增量抓取与剧照立即落盘。
- [x] **P1.3 修复 `server.mjs` 热更新与启动异步化**：`POST /api/catalog/sync-latest` 打通“拉新 → 增量黑图审计 → 重建 `explorer.sqlite` → 热重载 `db` 连接与等价映射”；[catalog-explorer-launch.mjs](file:///d:/projects/PikPak/scripts/catalog-explorer-launch.mjs) 改为秒开服务 + 后台异步拉新。
- [x] **P1.4 8791 磁力优选 + 常驻 Poller + 自动归档闭环**：在 `magnet-search.mjs` 接入 `knaben / apibay / torrents-csv` 并实现 `rankOptimalSource()`；`server.mjs` 增加常驻后台 Poller、支持下载完成自动规范归档入 `Actress/` 并写穿 `drive-state.sqlite`；卡片增加直达播放与追新订阅入口。
- **Phase 1 验收标准**：8791 点“同步最新”后无需重启即可搜到全部厂牌最新片并带高清剧照；关闭浏览器后云添加任务仍自动完成重命名/归档并写穿 `drive-state.sqlite`；`node --test` 全套通过。

### Phase 2：8790 `Precision-Max` 极致准确率与三维来源分类引擎（✅ 2026-11-28 完成）
- [x] **P2.1 增量视觉向量更新链路**：新增 `scripts/update_visual_index_incremental.py`（支持 `Qwen3-VL-Embedding-2B` 与 `face-index` 增量追加），接入 `fetch_latest_scenes.py` 与补图脚本闭环。
- [x] **P2.2 密集抽帧与无截断深度精排**：升级 `extract-frames-from-tasks.mjs`（镜头切换+12~16帧密集抽帧）与 `twitter-match-batch.py`（跨帧人脸聚类代理、取消 Top-36/12/8 截断、LoFTR 高分辨率、Reranker 扩帧、`--precision-max` 模式）。
- [x] **P2.3 `Qwen3.6-35B-Heretic` 重型 VLM 级联仲裁**：升级 `local_vlm_server.py` 与 `vlm_judge_client.py`，在 `--precision-max` 下启用 `35B-Heretic` 对疑难/冲突/临界项进行慢思考与多角度二次终审，引入显存互斥锁 `runs/.gpu-lease.json`。
- [x] **P2.4 来源属性三维分类引擎与工作台 UI 对接**：新增 `scripts/lib/provenance_classifier.py`（时序叠加增强 OCR + 本地厂牌背景布景指纹库 + 外部商业厂牌/业余零碎 VLM 专审），在 `mike-workbench.mjs` 接入四态来源标签、筛选 Tab 与“跳转 8791 补全完整片”联动按钮。
- **Phase 2 验收标准**：无注入双盲评测 Top-1 与 Auto-Accept 精度提升且 0 新增假阳性；当前 `insufficient_biometric_or_geom_for_auto` (67 项) 与 `vlm_none_match_catalog_gap` (16 项) 显著收敛；全部已知外部/业余样本能稳定给出明确厂牌或业余/零碎诊断报告；`pytest` 与 `node --test` 全绿。

### Phase 3：网盘四级去重引擎与自动守护工具 (`cloud-autopilot`)（✅ 2026-11-28 完成）
- [x] **P3.1 实现 L1–L4 四级去重规则引擎**：新建 `scripts/lib/drive-dedup.mjs`，接入 `co-star-links.json` 白名单、语义版本评分、8790 完整片覆盖片段关联及结构垃圾审计。
- [x] **P3.2 开发统一自动守护工具 `scripts/cloud-autopilot.mjs`**：整合增量扫描、L1–L4 去重体检、8790/8791 已审批自动归档执行、安全分级 Plan 生成与体检报告输出，并保持写操作串行 + 回读验证。
- **Phase 3 验收标准**：在 `--dry-run` 下完整识别出云盘 194+ 组非豁免重复与低清旧版，多人合作白名单 0 误判；实际试跑增量扫描、空目录清理与安全隔离回读 0 错误；单测全绿。

### Phase 4：外部手动网盘管家 (`127.0.0.1:8792`) 与全系统联动收口（✅ 2026-11-28 完成）
- [x] **P4.1 开发 `apps/drive-manager/` (`127.0.0.1:8792`) 与启动入口**：提供全景目录浏览器、L1–L4 去重并排对比工作台、PotPlayer 实时播查、批量规范整理助手、`cloud-autopilot` 计划审批执行及 `_trash/` 结算中心。
- [x] **P4.2 打通三端交叉导航与文档收口**：实现 `8790 ↔ 8791 ↔ 8792` 互跳深链接、更新 `README.md` / `docs/INDEX.md` 与各工具手册，完成端到端回归测试。
- **Phase 4 验收标准**：8792 可独立完成浏览、播查、去重隔离与批量归档；任意端变更云盘后三端状态实时一致；全量自动化测试绿灯。
