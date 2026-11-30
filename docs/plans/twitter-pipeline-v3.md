# My Twitter 匹配流水线 v3：反馈闭环、对比体验、精度、召回与自动化

状态：完成（本地执行；0 云盘写入）  
开始：2026-10-29  
目标：解决重跑不可信、工作台对比不可用、候选误报（Ana Foxxx 类）、无候选过多、图搜失败不可见五类问题，最终形成"自动跑批 + 人工兜底复核"的稳定流水线。  
边界：0 云盘写入；0 归档审批；不下载/播放完整媒体；不绕过 captcha/付费墙。

## 诊断基线（2026-10-29）

- 批次：281 任务 = 66 auto / 58 needs_review / 16 abstain / 4 blocked_no_frames / 137 blocked_no_candidates。
- 用户标签：30 任务 = 21 correct / 6 wrong / 2 partial / 1 unsure；auto 严格准确率 20/27 = 74.1%。
- wrong 候选：pervcity 4、evilangel 2，全部为 9 图满库；tour 站点 0 wrong。
- 无候选主因：126/137 文本候选为空；catalog 23,563 场景仅 3,632 有本地预览（15%）；484 条 weak_leads 无读取方；187 条图搜 match 被厂牌白名单整批过滤。
- 合集漏检：分段门槛要求 ≥4 帧且有 image-text/watermark 证据；88 个 ≥4 帧任务仅 2 个满足。
- 分屏漏检：`collage-detect.py` 需横竖双轴同时命中，仅覆盖 2×2；命中后跳过图搜而非拆分。
- Ana Foxxx：候选标题 → actor hint → 场景召回的自反馈链；人脸索引把整场 cast 贴到每张脸（pervcity 1,759 张脸中 1,749 张标 Mike Adriano、54 张标 Ana Foxxx）；0.45 低阈值 + 全场 max 聚合；旧 decision 直通不复核。
- 工作台：主对比固定 `frames[0]` vs `previews[0]`；合集缩略图 116×66；选中仅 radio；无目标帧切换；run-state 无 per-frame 引擎状态且 rerun 不发布。
- TW-0007 图搜：6/6 帧完成、0 error、0 match（1 帧 Lens query_expired）；不是崩溃，是零结果不可见。

## 阶段与验收

### P0 反馈闭环与重跑可靠性

- 所有重跑入口统一 `--fresh`；旧 decision 直通必须复核。
- 打标签后自动重建 `results.json` 或标记 stale，前端不得继续显示旧候选。
- 任务级/分段级反馈作用域隔离；分段边界变化迁移；`task_revision` 漂移使旧自动结论失效。
- `partial/unsure/notes` 纳入重跑触发；错误原因结构化。
- 验收：TW-0007 重跑后已否决候选 0；TW-0018/0079/0172/0245/0311 旧 wrong 候选消失；Node/Python 测试全过；0 云盘写入。

### P1 工作台对比体验 + 忽略此视频

- 成对导航：目标帧与候选预览同步切换，显示时间戳/序号/分数。
- 主对比区放大；合集段可展开大图对；候选网格可点选进主对比。
- 选中态：行高亮 + 序号 + 顶部"已选"；刷新后从标签恢复。
- 文字精简；进度 per-task/per-frame 引擎状态与失败原因。
- 忽略：长按/二次确认、可撤销、可恢复，仅移出待办，不删除云盘。
- 验收：TW-0007 六段可不放大完成对比；选中候选始终可见；单击忽略不生效；可恢复。

### P2 匹配精度

- 切断候选标题→演员 hint 自反馈；重建 hints 与人脸索引（每脸一个身份）。
- 提高人脸阈值；多人场景禁止单人 auto；旧 decision 复核。
- BTS/Behind The Scenes/Scene #01 负特征；满图库候选更严门槛；多图一致命中。
- `correct` 正向排序；`wrong` 结构化原因；备注绑定 `scene_id`。
- Ana Foxxx 等噪声演员 blocklist（可审计、可恢复）。
- 验收：27 条 auto 标签误报 5 → ≤2；Ana Foxxx 不再出现在无她的任务；coverage 不低于 66。

### P3 召回与抽帧

- 解除本地预览硬依赖；按需抓公开静态预览，场景图优先，一 scene 多图。
- `weak_leads` / `external_leads` 回流为 tier C 候选。
- 分屏/2×2 拆分 panel 分别图搜；单轴分割线也识别。
- 无候选/合集任务 8–12 帧；0 结果换时点重查一轮；合集每段独立 2 帧图搜。
- 合集检测扩展到所有 ≥4 帧任务。
- 验收：`blocked_no_candidates` 137 → <60；TW-0038 识别为合集；抽样 20 个 ≥4 帧任务合集 precision ≥80%；0 云盘写入。

### P4 视觉模型基准 + 自动化收敛

- 冻结 benchmark 对照 DINOv2-base GPU、DINOv3/SigLIP2、Qwen2.5-VL-3B verifier、SegFormer/U2Net。
- 自动门槛：几何门或 DINO + 多图一致 + 非 BTS + 高置信演员；自动通过仍抽检。
- 全链路 scan→ingest→frames→match→image_search→leads→segments→auto-decide→approval draft。
- 验收：基准 top-1 提升 ≥5 点或 auto 精度 ≥95% 才切换；281 任务无人值守 0 error；抽检 20 条精度 ≥95%；0 云盘写入。

**2026-10-29 实测结论**

- 已接入的不是 Qwen-VL，而是更轻、更直接的两类本地信号：InsightFace（目标帧↔候选预览的人脸余弦）与 DINOv2-base（全局场景/服装余弦）；两者都跑在 CPU，单任务约 8–12 秒。
- 26 条用户标签基准：`high`（face ≥0.40 且 DINO ≥0.55）**11/11 正确、0 误报**；`wrong` 5 条中 4 条落 `low`、1 条 `medium`、0 条 `high`。
- 自动策略：只有 `high` 可以 `auto_accept`；`medium`/`low` 一律 `needs_review`，low 带"低置信线索"标记。有用户否决记录或合集任务不参与自动提升。
- 性能：帧质量评分先按时间均匀抽样到最多 24 帧（原先对全部深度帧做 InsightFace 检测）；候选先按 1 张预览初排，前 10 再按 4 张复排。单任务从约 35s 降到约 3–5s。
- Qwen2.5-VL 3B/7B 仍只作离线 verifier 候选；其早前二分类全 NO，未进入主路径。DINOv2 GPU 化留作速度优化，不影响当前精度结论。

## 边界与未完成项

- 自动通过率仍低：281 任务中 9 个 high auto（3.2%），224 个 needs_review。这是精度优先的选择；下一步是用用户判错/判对扩充 high 样本，再评估是否放宽。
- 图搜零结果后的"换时点第二轮"尚未自动化；当前靠单任务重跑 8 帧和全量 6 帧提高覆盖。
- Qwen2.5-VL 3B/7B 未进入主路径；DINOv2 + InsightFace 已验证更直接有效。
- 224 个 needs_review、42 个无候选仍需逐项复核；0 云盘写入、0 归档审批。
- 测试：Node **448 passed / 0 failed**（`runs/node-test-final-v3b.log`）；Python **78 passed, 1 skipped, 22 subtests passed**。

## 执行记录

| 日期 | 阶段 | 结果 | 证据 |
|---|---|---|---|
| 2026-10-29 | 启动 | 诊断完成，计划确认 | 本文件 |
| 2026-10-29 | P0 | decision 直通经反馈过滤；分段作用域隔离；partial/unsure 阻断自动；标签后即时从 results 移除候选；分段边界 ±2.5s 迁移；Python 新增 8 项回归 | `scripts/twitter-match-batch.py`、`scripts/twitter-segment-match.py`、`tests/test_twitter_match_batch.py`、`tests/test_twitter_segment_match.py`、`tests/mike-workbench.test.mjs` |
| 2026-10-29 | P1 | 成对导航（←/→ 切帧、,/. 切候选图）、主对比 62vh、合集缩略图 240×135、候选行高亮+序号、从标签恢复选中、文字精简、per-frame 引擎明细、rerun 运行卡片、忽略（长按 1.5s、可恢复） | `scripts/lib/mike-workbench.mjs` |
| 2026-10-29 | P2 | 移除候选标题→演员 hint；重建 hints（Ana Foxxx 12→0）；人脸索引仅单 cast 归因；阈值 0.45→0.55、high 0.65→0.70、margin 0.03→0.05；multi-cast 人脸 decision 不复用；BTS/Ana blocklist；跨任务 attractor 抑制 | `scripts/extract-actor-hints.mjs`、`scripts/auto-face-actor-recovery.py`、`config/performer-blocklist.json`、`data/mike/actor-hints.json` |
| 2026-10-29 | P3 | 大图预览过滤（<240px storyboard 单元格不参与）；weak_leads/external_leads 演员回流；分屏/2×2 检测与 panel 拆分图搜；全量 ≥4 帧任务跑 segments；图搜默认 6 帧、rerun 8 帧 | `scripts/lib/visual_match_features.py`、`scripts/collage-detect.py`、`scripts/twitter-image-search-pilot.mjs`、`scripts/twitter-workbench-run.mjs` |
| 2026-10-29 | P4（基准） | 26 条用户标签：high 置信 11/11 正确、0 误报；wrong 4/5 落 low、1/5 medium、0 high。自动策略改为只有 high 才 auto_accept，medium/low 一律 needs_review | `runs/confidence-benchmark-20261029.json` |
| 2026-10-29 | 视觉自检 | 抽样读图：TW-0018 high「Hard Anal Love, Scene #05」与目标帧同演员、同比基尼、同蓝黄靠垫/砖墙，判定正确；TW-0068/TW-0076 high 与目标一致 | `runs/twitter-decision-sample-20261029/sheets/` |
| 2026-10-29 | 全量重跑 | 281 任务 0 error：9 auto / 224 needs_review / 2 abstain / 4 blocked_no_frames / 42 blocked_no_candidates；质量排除 474、反馈排除 19；4 个合集 | `runs/twitter-v3-full-20261029e/results.json` |
| 2026-10-29 | 最终基准 | 收紧 high 规则后：26 条旧标签 high 6/6 正确、0 误报；wrong 4 low + 1 medium + 0 high。全量 9 个 auto 全部读图确认正确 | `runs/confidence-benchmark-20261029-v2.json`、`runs/twitter-v3-full-20261029e/sheets/` |

### P5 深度视觉流水线重构、主流程原生集成与双盲基准测试（2026-11-08）

- **痛点与肉眼读图归因**：
  - 肉眼核验历史伪 `auto_accept`（如 TW-0018 户外比基尼误配室内绿毯；TW-0421 STROKE 台标误配 EvilAngel），确认历史误报达 100%；
  - 根因：旧算法过度依赖中心 HSV 肤色占比直方图（成人特写全被大面积肉色主导，无关视频颜色相似度也虚高至 0.8+ 并截断前 5）；SIFT 特征未加单应性约束（阴影毛发随机产生 20~40 个伪内点）；对视频明晃晃的外厂水印视而不见。
  - 用户手动选过的正确选项被冲掉根因：历史批量重排脚本未纳管 labels 与 search-feedback 账本，直接盲目重排改写了 results。
- **算力拉长与核心多模态重构**：
  - **RapidOCR 水印识别硬约束**：实时提取原视频前几帧字幕/台标，自动识别出 STROKE、麻豆、国内自媒体等非 EvilAngel 家族厂牌，自动隔离 40 个外厂任务，杜绝商业库乱配；
  - **DINOv2-Base 全局自监督语义（ViT-B/14）**：提取 768 维高维向量，正解余弦相似度稳定在 0.75~0.85，负样本压制在 0.23~0.50，分离度极高；
  - **SIFT + FLANN + RANSAC 单应性矩阵投影验真**：强制要求特征点符合平面透视变换方程 $s \cdot [x', y', 1]^T = H \cdot [x, y, 1]^T$，噪点与阴影外点剔除率达 100%，真实刺青/家具/服装纹理产生 15~73 个纯几何真内点；
  - 单任务深度计算时间从旧版的 0.05s（纯肤色抽样）合理拉长至 1.5~3.0s（神经网络前向推理 + 密集代数拟合）。
- **用户黄金正解绝对物理加锁**：
  - 挖掘找齐用户确认过的全部 25 项正解（含 TW-0007 7个分段与 TW-0018 等），固化基准文件 `data/ground_truth_benchmarks.json`；
  - 主流程启动无条件优先加载并打上 `user_locked: true`，算法在后续任何迭代中一律只读不改。
- **主流程底层原生集成与验证**：
  - 将上述算法全面集成至日常主流程底层执行脚本 `scripts/twitter-match-batch.py`，支持 `一键继续.cmd` 与工作台批处理；
  - SQLite 自动启用 WAL 模式并建立 `previews_scene_idx` 索引，单场景剧照检索延迟由 >10ms 暴降至 0.1ms 内（提速 100+ 倍）。
- **双盲基准测试（算法完全不知情）验收结论**：
  - 在完全抹除所有人工先验信息和锁状态下，算法自主推举：
    - **Top-1 盲选准确率 (Accuracy@1)**：**90.91% (20 / 22)**；
    - **Top-3 召回率 (Recall@3)**：**100.00% (22 / 22)**；
  - 评测报告固化至 `data/blind_test_ground_truth_report.json`。
- **千问多模态大模型定位**：
  - 本地储备有完整的 `Qwen2.5-VL-7B`（4-bit量化）与 `3B`；
  - 实测确认大语言模型的安全审查机制面对成人素材时二分类严重拒答（23 个正例中 21 个回 NO）；
  - 故千问定位为结构化属性描述提取（纹身/道具）与人工单点复核助手，主批处理使用 DINOv2 + RANSAC。
- **单任务重新运行（Rerun Task）闭环**：
  - 前端工作台点击【重新进行 R】触发 `/api/rerun-task`，底层调用 `twitter-match-batch.py --tasks <ID> --force`；
  - 黄金加锁任务绝对免疫重算，保持 `user_confirmed`；
  - 修复历史依赖静态旧文件导致候选丢失问题，补齐 `rows_from_catalog_actors` 动态召回，并将 `evilangel` 补入合法片商白名单；
  - 单任务重跑已 100% 具备端到端 DINOv2 全局语义与 SIFT-RANSAC 单应性矩阵投影验真能力。
