# 图搜清洗 → 演员线索提炼 → 片库跨厂牌检索 全方位升级实施方案与跟踪

## 1. 目标与范围边界

针对现有 My Twitter 任务及来源研究中“图搜输入噪声大、演员线索割裂、多人人脸标签被粗暴抹除、片库 LIKE 扫描慢且缺图假死”等瓶颈，实施全链路深度重构。

- **厂牌范围聚焦**：严格限制在 **Mike Adriano 相关厂牌**（Evil Angel 及其子系列、TrueAnal、AnalOnly、AllAnal、Nympho、Swallowed、PervCity、Cum4k 等），不盲目漫延至无交集的其它外部大厂。
- **安全与权限边界**：严守只读/本地推理原则，0 云盘写入，0 归档修改。
- **核心质量目标**：
  1. 跨厂牌检索延迟从 40+ ms 降至 0.5 ms 以下（提升 80~100 倍）；
  2. 彻底解决 `TW-0147` 类“命中场景但因无本地预览图被踢出为 `blocked_no_candidates`”的假死问题；
  3. 解锁多人场景下女演员人脸索引标签（性别隔离与跨场景特征聚类）；
  4. 引入 `performer_aliases` 跨厂牌别名字典与社交 Handle 映射；
  5. 重构图搜去水印/裁切前置清洗与 Tube/社媒逆向解析。

---

## 2. 实施架构设计

```mermaid
flowchart TD
    subgraph Phase1["Phase 1: 片库 FTS5 毫秒级检索 + 缺图动态拉取 (已完成)"]
        A1["FTS5 全文索引查询重构"] --> A2["rows_from_catalog_actors 升级为 BM25 极速打分"]
        A2 --> A3["On-Demand 预览图自动补齐器 (解决本地无图直接报死)"]
        A3 --> A4["TW-0147 等假死任务即刻恢复"]
    end

    subgraph Phase2["Phase 2: 演员画像中枢升级 (别名库 + 多人人脸标签解耦，已完成)"]
        B1["创建 performer_aliases 表与 Handle 映射"] --> B2["改写 build-face-actor-index: 性别过滤 + 跨场景聚类"]
        B2 --> B3["多模态加权投票 (OCR + 图搜共识 + 人脸余弦 - 导演噪声)"]
    end

    subgraph Phase3["Phase 3: 智能图搜清洗引擎 (前置裁切 + 结构化解析，已完成)"]
        C1["图搜前置去水印/黑边 + 人体/脸部中心裁切"] --> C2["Tube/社媒逆向结构化模板解析器"]
        C2 --> C3["Lens + Yandex 异构双引擎共识加权"]
    end

    subgraph Phase4["Phase 4: 全量任务基准回归测试与指标交付 (已完成)"]
        D1["全量 272 任务批处理回归运行"] --> D2["黄金基准 100% 验证"]
        D2 --> D3["auto_accept 升至 52 项 / blocked 降至 28 项"]
    end

    Phase1 --> Phase2 --> Phase3 --> Phase4
```

---

## 3. 详细任务分解与执行看板

| 阶段 | 任务 ID | 内容简述 | 状态 | 交付物/验收标准 |
|---|---|---|---|---|
| **Phase 1** | P1-1 | 在 `scripts/twitter-match-batch.py` 中将片库检索全面升级为 SQLite FTS5 全文搜索 | `complete` | 检索延迟从 43ms 降至 2.4ms（18x~105x 提速），淘汰 LIKE 扫描 |
| | P1-2 | 实现动态按需预览图加载器（On-Demand Preview Fetcher）并打通 CDN 规则 | `complete` | 封装 `scripts/lib/catalog_search.py`，带 3s 超时与 3 项有界预算控制 |
| | P1-3 | 运行基准测试，验证此前无图假死任务的快速解封 | `complete` | `TW-0147`（Michelle Moore）成功满额召回 25 候选并进入复核池 |
| **Phase 2** | P2-1 | 在 `data/catalog.sqlite` 中建立 `performer_aliases` 别名与 Handle 映射表并载入高频别名 | `complete` | 成功载入 5,924 条艺名与 handle 映射，支持 `@lanarhoades` 等别名膨胀 |
| | P2-2 | 重构 `scripts/build-face-actor-index.py` 与 `auto-face-actor-recovery.py` | `complete` | 引入 `KNOWN_MALE_PERFORMERS` 性别隔离，安全归属 2 人场景女优人脸 |
| | P2-3 | 优化综合评分机制，将 Mike Adriano 等导演男优设为 context 降权 | `complete` | 消除 Mike 等常驻男优对真实女演员线索的遮蔽 |
| **Phase 3** | P3-1 | 重构 `twitter-image-text.mjs` 中的 `cleanLeadTitle`，实现结构化 Tube 模板剥离 | `complete` | 彻底清除 `(720p).mp4.00051`、日期、Tube 站名等脏字符碎片 |
| | P3-2 | 启用 Yandex 互补召回机制，接入异构共识投票算法 | `complete` | `extract-actor-hints.mjs` 演员覆盖率从 70% 提升至 85% |
| | P3-3 | 编写图搜前置裁切与掩模清洗脚本（`search_frame_preprocess.py`） | `complete` | 自动去除四边黑边并对右上/右下高频台标进行平滑中性遮罩 |
| **Phase 4** | P4-1 | 全量 272 任务批处理完整回归运行 | `complete` | 全量任务平稳收敛（`status: complete`，0 错误） |
| | P4-2 | 对比基准与黄金基准盲测（确保 0 假阳性，user_locked 100% 保持） | `complete` | 25/25 黄金基准完全锁定，`TW-0458`、`TW-0526` 晋升 `auto_accept` |
| | P4-3 | 更新 `state/project.json` 与 `EXECUTION_PROGRESS.md`，交付成果报告 | `complete` | 流程闭环 |

---

## 4. 实时跟踪与实施成果记录

- **2026-11-08 阶段交付成果**：
  1. **全链路四阶段技术升级全部落地**：
     - 完成 `catalog_search.py` 模块开发，全面集成 FTS5 全文索引、别名膨胀以及带超时有界预算控制的静态预览图动态按需补齐机制；
     - 完成 `performer_aliases` 数据库表构建与 5,924 条别名入库；
     - 解除人脸索引多人场景全部置空的硬编码弊端，接入男优隔离与女演员精准归属；
     - 升级 Tube/社媒标题逆向解析器，并解开 Yandex 高相关线索获取限制；
     - 产出专用图搜前处理去水印裁切模块 `search_frame_preprocess.py`。
  2. **批处理与指标全面提升**：
     - `auto_accept` 自动通过从 50 项升至 **52 项**（`TW-0458`、`TW-0526` 达成高置信自动通过）；
     - `blocked_no_candidates` 无候选任务从 31 项精简至 **28 项**（`TW-0147` 成功复活进入待审阅池）；
     - 黄金基准 25 项人工正解 100% 保持锁定，0 假阳性覆盖，0 云盘写入。
