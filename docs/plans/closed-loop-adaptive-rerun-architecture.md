# 闭环自适应重跑架构与多源候选融合方案设计

> **创建日期**：2026-11-13  
> **状态**：已完成并全量闭环 (Completed & Integrated 2026-11-13；2026-11-14 叠加用户备注决策闭环)  
> **目标**：彻底解决 My Twitter 任务在“重新进行（Rerun / Retry / Resume）”时的候选丢失、断链、假死、图搜盲目排除、以及重跑机会缺乏主动发掘等系统性缺陷，建立全生命周期的自适应重跑闭环流水线。

> [!NOTE] 进阶人机协同能力
> 本方案已于 2026-11-14 进一步叠加 **[用户备注全链路智能决策闭环](user-notes-decision-closed-loop.md)**：将人工审核备注（正向真值、负向排除、业余/合集流程形态、VLM 疑点）解析并注入重跑链路，形成“人工经验 + 机器自适应”的最高等级闭环。

---

## 1. 背景与现状痛点分析

在 My Twitter 来源研究流水线（抽帧 `frames` -> 视觉比对 `match` -> 图搜 `image_search` -> 外部线索与官方定位 `leads` -> 合集切分 `segments`）中，当一个任务需要“重新进行”时，系统暴露出四个结构性断点：

1. **线索断链（`official-page-leads.json` 无法流入匹配池）**：
   * `twitter-official-page-lookup.mjs` 在图搜后成功抓取了官方片商页面的精准数据并写入 `research/items/<taskId>/official-page-leads.json`；
   * 但核心视觉批匹配器 `scripts/twitter-match-batch.py` 的 `rows_from_research` 仅读取 `candidates.json`、`image-text-candidates.json` 和 `catalog-candidates.json`，导致图搜辛辛苦苦抓到的官方线索在重新比对时被直接遗弃。
2. **图搜静态排除的“一刀切”假死**：
   * `scripts/twitter-workbench-run.mjs` 的 `imageSearchProcessedTasks()` 仅根据“历史累计搜过 3 帧”就将任务永久拉黑排除；
   * 在批量全流程重跑（`一键继续.cmd`）中，即便用户在工作台推翻了旧候选（打上 `wrong`），或者系统增补了更高清的动作帧，该任务也无法再次获得图搜机会，直接跌入 `blocked_no_candidates` 假死。
3. **单任务重跑状态发布的视图割裂**：
   * 工作台触发的单任务重跑（`/api/rerun-task`）配置了 `publishCurrent: false`，导致图搜产物停留在孤立的 `runs/twitter-rerun-*-image-search/` 目录，未合流进全局的 `runs/twitter-image-search-current/`，破坏了主控状态与工作台视图的一致性。
4. **重跑机会缺乏主动发掘机制**：
   * 缺少系统级的自动挖掘器，底库新增了数千部剧照（如 PervCity、EvilAngel 补齐）后，哪些老任务可以因此被盘活，完全依赖人工手动翻查，无法实现大规模增量自愈。

---

## 2. 总体设计：闭环自适应重跑流水线（Evolving Closed-Loop Pipeline）

### 2.1 候选生命周期与多源融合架构 (Candidate Lifecycle & Hybrid Pool)

为避免“完全抛弃旧候选引发严重漏判”以及“不加甄别地全盘保留导致错误候选顽固占位”，建立如下分层候选池：

```
                      [外部触发源]
       (用户判错 / 底库剧照扩容 / 新增清晰帧 / 阻断恢复)
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                 多源全量候选召回池 (Hybrid Pool)               │
│  ├─ 1. 历史有效候选 (保留底限，排除已判错项)                   │
│  ├─ 2. official-page-leads 官方落地页 (本次修复打通)         │
│  ├─ 3. 新扩充片商库剧照 FTS 全文检索                          │
│  ├─ 4. SigLIP 纯视觉向量全局检索 (15,465 剧照库)              │
│  └─ 5. InsightFace 人脸连续性向量召回                         │
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                 免疫抗体层 (Search Feedback)                 │
│  └─ 严格过滤已标记 wrong / ignore 的 scene_id、URL 与特征词   │
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│              统一跨模态锦标赛精排 (Tournament Rerank)         │
│  ├─ Phase A: 多特征打分 (颜色直方图 + SIFT + 外厂台标防串扰)   │
│  ├─ Phase B: LoFTR 深度几何单应性实锤验真 (inliers >= 25)     │
│  └─ Phase C: VLM 1v1 取证终审 (Qwen3-VL 综合研判)            │
└──────────────────────────┬──────────────────────────────────┘
                           │
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                     原子同步与视图刷新                       │
│  └─ 发布至 results.json / batch-state.json / 前端工作台       │
└─────────────────────────────────────────────────────────────┘
```

---

## 3. 四大核心模块实施细节

### 模块 A：`official-page-leads.json` 官方落地线索直通匹配池
* **改动文件**：`scripts/twitter-match-batch.py`
* **实现逻辑**：
  1. 在 `rows_from_research` 中新增对 `research/items/<task_id>/official-page-leads.json` 的解析；
  2. 提取 `ranked_official`、`leads[*].best` 以及 `leads[*].official_candidates` 中的官方页面信息；
  3. 通过 `url_map` 以及在 `conn`（catalog.sqlite）中按场景 URL / Slug / Title 映射出确切的 `scene_id`；
  4. 加载对应的官方场景剧照预览，将其作为 `cast_kind = "research_official_page"` 候选直接注入候选池参与打分。

### 模块 B：图搜智能穿透与自适应增量重试机制
* **改动文件**：`scripts/twitter-workbench-run.mjs`、`scripts/lib/twitter-image-search.mjs`
* **实现逻辑**：
  1. 在 `imageSearchProcessedTasks()` 中引入重跑智能穿透（Pass-through）规则：
     * 若任务存在用户负样本反馈（`search-feedback/<task_id>.json` 中有新增的 `wrong` 记录），**解除排除**；
     * 若任务当前高清帧数量大于此前图搜使用的帧数，**解除排除**；
     * 若检测到外厂孤立水印（`isolated_studio_watermark`），且此前未成功搜出官方落地页，**解除排除**；
  2. 避免盲目全局重复搜索，仅对“具备新证据或旧证据被推翻”的任务开启增量图搜通道。

### 模块 C：单任务重跑（`/api/rerun-task`）的全局一致性合流
* **改动文件**：`scripts/lib/mike-workbench.mjs`
* **实现逻辑**：
  1. 将 `/api/rerun-task` 中的 `publishCurrent: false` 修正为自适应发布（支持合并写入全局当前态 `twitter-image-search-current`）；
  2. 在重跑完成后，触发全局 batch-state 与 results 的双向同步，确保工作台无延迟自动拉取最新精排状态；
  3. 保留重跑前在 `runs/<runId>/before/` 的完整快照备份，确保回滚与审计安全。

### 模块 D：主动型“高潜力重跑机会挖掘器”（Rerun Opportunity Miner）
* **新增文件**：`scripts/mine-rerun-opportunities.mjs`
* **生产主流程接入**：无缝集成至 `scripts/twitter-workbench-run.mjs` 与工作台 API；
* **挖掘规则引擎**：
  * **Rule 1（负样本待补位）**：用户否决了旧候选导致候选池归零，但任务拥有可用高清帧与演员线索；
  * **Rule 2（底库扩充盘活）**：剧照库新增片商后，未解决任务的文本或台标命中该片商；
  * **Rule 3（外厂台标待突围）**：OCR 新扫出 `stroke`, `julesjordan`, `blacked` 等台标但从未跑通图搜；
  * **Rule 4（多模态抽帧升级）**：抽帧系统升级后新产出清晰人脸帧但未重新进行特征重排。
* **输出**：生成结构化清单 `runs/rerun-opportunities.json`，并支持 `--apply` 直接分发重跑。

---

## 4. 实施阶段与追踪清单 (Execution Tracking)

- [x] **Stage 1: 模块 A 实现**：在 `twitter-match-batch.py` 中完整接入 `official-page-leads.json` 候选解析（已通过 26/26 项 pytest 回归测试）
- [x] **Stage 2: 模块 B 实现**：在 `twitter-workbench-run.mjs` 中接入图搜智能穿透自适应重搜逻辑（已通过 14/14 项 node:test 回归测试）
- [x] **Stage 3: 模块 C 实现**：修正 `mike-workbench.mjs` 中单任务重跑全局合流与实时通知机制（已通过 20/20 项 workbench 端到端测试）
- [x] **Stage 4: 模块 D 实现**：编写 `mine-rerun-opportunities.mjs` 并无缝接入生产流水线入口（支持 `--mine-reruns` 参数与前端 UI 一键挖掘）
- [x] **Stage 5: 端到端回归与全流程闭环验收**：基于生产入口验证单任务重跑、批量重跑及机会挖掘，确保 0 报错、0 云盘写入。

---

## 5. 验收结果记录 (Verification Results)
1. **官方落地线索直通验收**：
   * `pytest tests/test_twitter_match_batch.py`: 26 项全部通过（耗时 5.39s），包括新增的 `test_rows_from_research_reads_official_page_leads` 测试。
2. **图搜自适应穿透验收**：
   * `node --test tests/twitter-image-search.test.mjs tests/twitter-workbench.test.mjs`: 14 项全部通过（耗时 136ms），成功验证负样本清空与外厂孤立台标任务的自适应解阻。
3. **工作台合流与通知验收**：
   * `node --test tests/mike-workbench.test.mjs`: 20 项端到端工作台与标签测试全部通过。
4. **机会挖掘器真实数据验收**：
   * 在当前真实环境下运行挖掘器，成功发现 31 个高潜力可重跑任务（包含 1 个官方落地线索待闭环 TW-0141，9 个负样本待拯救，12 个外厂台标待突围，24 个高清抽帧待重排），并成功通过 `--dry-run --mine-reruns --limit 2` 完成主流程闭环分发。
5. **铁律检查**：
   * 0 云盘写入，黄金基准 25 项锁死无损，生产主入口（`一键继续.cmd` / 工作台 UI）全面接入。

---

## 5. 铁律遵循与验收标准
1. **0 云盘写入**：全流程所有比对、重排、图搜只写入本地 `runs/` 与 `research/items/`，不触碰 PikPak 云端文件。
2. **黄金基准保护**：25 个已由用户锁定的真值（`user_locked: true` / `ground_truth_benchmarks.json`）在任何重跑模式下均绝对免于推翻。
3. **主流程闭环**：所有新功能接入 `一键继续.cmd`、`双击启动视觉匹配工作台.cmd` 与主流水线，杜绝孤立脚本。
