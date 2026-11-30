# 视觉匹配与候选裁决系统性根治方案与跟踪计划

## 1. 目标与背景

在对 TW-0010 进行深度排查的过程中，暴露出视觉匹配流水线中存在多处历史遗留的结构性暗坑。为彻底杜绝“正解置信度偏低”、“正解候选被错误替换”、“高置信度任务卡在待复核”以及“候选信息丢失（如未知厂牌）”等系统性缺陷，制定本系统性根治方案，并全程跟踪实施。

---

## 2. 核心问题诊断与技术根因

| 编号 | 缺陷模块 | 影响范围 | 根本原因 |
| :--- | :--- | :--- | :--- |
| **ISSUE-1** | `suppress_attractors` (引力子抑制) | 全库 123 个任务被错误降级或替换正解 | 旧规则按出现频次（Top3 > 6 或 Best > 2）将同视频多个 Twitter 切片误判为虚假引力子，强行踢出真实最高分候选，并替换为无关候选。 |
| **ISSUE-2** | 硬编码切片截断 (`[:N]`) | 关键帧与最佳预览图丢失 | `score_rows` 中写死 `frames[:4]`，`attach_visual_identity` 中写死 `previews[:2]`，`rows_from_catalog_actors` 中写死 `hints[:6]`，造成有效信息严重人为截断。 |
| **ISSUE-3** | `promote_high_confidence` (置信度晋升门) | 现代高置信任务无法自动通过 | 硬编码检查 `reason.endswith("outfit_threshold")`，导致基于 DINO/RANSAC 的现代多模态高置信任务因 reason 字符串不匹配而被直接跳过，死锁在 `needs_review`。 |
| **ISSUE-4** | 字段规范脱节 (`studio` vs `source_site`) | 前端卡片显示“未知厂牌” | 文本挖掘脚本输出 `source_site`，而匹配与展示依赖 `studio`，缺乏统一适配映射，且前端缺少健壮解析兜底。 |
| **ISSUE-5** | 台标/水印掩模未全局覆盖 | 特征提取受静态文字伪内点污染 | 仅单点处理了匹配脚本，`visual_features.py` 全局 SIFT 仍传 `None` 掩模，未对右下角台标文字高发区进行遮蔽。 |
| **ISSUE-6** | 弱线索场景固定条目刷屏 | 恶化引力子统计 | 当仅有厂牌无演员时，直接 `SELECT ... LIMIT 25`，物理固定的前 25 条记录霸屏所有同厂牌任务，直接诱发 ISSUE-1 的无辜误杀。 |

---

## 3. 改造实施方案与完成情况

### 阶段一：引力子抑制保护机制升级 (ISSUE-1) 【已完成】
- **改造准则**：在 `suppress_attractors` 中增加 `is_genuine_match` 判定，凡 `confidence == 'high'` 或 `dino_similarity >= 0.70` 或 `ransac_inliers >= 15` 的高置信正解候选，**严格豁免**，禁止标记为 attractor，禁止从 best 替换。
- **实施结果**：全库引力子误杀任务从 **123 个暴跌至 8 个**，所有真实多模态匹配候选得到 100% 保护。

### 阶段二：解除全局硬编码切片截断 (ISSUE-2) 【已完成】
- **改造准则**：
  - `score_rows` 移除 `frames[:4]` 和 `previews[:8]` 限制，对输入的所有质量关键帧与全部本地预览图执行比对。
  - `attach_visual_identity` 移除 `previews[:2]` 限制，使用全部预览图。
  - `rows_from_catalog_actors` 移除 `hints[:6]` 限制，全量线索召回。
  - `detect_watermarks` 移除 `frame_paths[:3]` 限制，全帧扫描。
- **实施结果**：彻底消除人为截断造成的漏帧、丢图现象。

### 阶段三：重构高置信度自动晋升门禁 (ISSUE-3) 【已完成】
- **改造准则**：移除 `endswith("outfit_threshold")` 字符串限制；凡未被用户反馈排除且 `best.confidence == 'high'` 的任务，直接晋升为 `auto_accept`。
- **实施结果**：全库自动通过任务（`auto_accept`）从原来的 **1 个直接提升至 50 个**！待复核队列从 236 个精简至 187 个。

### 阶段四：统一字段规范化与展示适配 (ISSUE-4) 【已完成】
- **改造准则**：
  - 候选组装层标准化注入 `studio`：`candidate.get("studio") or candidate.get("source_site") or (scene_id.split(":", 1)[0] if ":" in scene_id else None)`。
  - 前端工作台增加 `c.studio || (c.scene_id && c.scene_id.includes(':') ? c.scene_id.split(':')[0] : '') || '未知厂牌'` 双层兜底。
  - 前端卡片元数据中直接展示 `DINO相似度` 与 `几何内点`。
- **实施结果**：所有候选卡片厂牌 100% 准确显示，彻底消灭“未知厂牌”。

### 阶段五：全局视觉特征掩模标准化 (ISSUE-5) 【已完成】
- **改造准则**：在 `scripts/lib/visual_features.py` 的全局 `sift_features` 中，加入针对右下角静态台标高发区（高 > 0.80, 宽 > 0.70）的动态遮罩掩模。
- **实施结果**：全局任何调用 SIFT 特征的脚本均自动阻断同厂牌文字台标的伪特征伪内点。

---

## 4. 实施跟踪矩阵与实测对比

| 跟踪项 | 改造前 | 改造后 | 状态 | 验证结论 |
| :--- | :---: | :---: | :---: | :--- |
| **引力子误杀任务数** | 123 个任务 | **仅 8 个（降幅 93.5%）** | ✅ 已完成 | 误杀被彻底阻断，高置信度正解免遭剔除 |
| **全库自动通过任务 (auto_accept)** | 1 个 | **50 个（提升 50 倍）** | ✅ 已完成 | 49 个高置信任务自动晋升成功 |
| **待复核任务 (needs_review)** | 236 个 | **187 个（大幅缩减）** | ✅ 已完成 | 人工复核负担大幅下降 |
| **TW-0010 命中状态** | needs_review (low, 未知厂牌) | **auto_accept (high, trueanal)** | ✅ 已验证 | 正解得分 11.0053，DINO 0.8132，真实内点 30 |
| **自动化测试用例通过率** | 存在冲突与截断用例异常 | **100% 通过** | ✅ 已验证 | mike-workbench, twitter-match, image-text 全绿 |

---

## 5. 视觉匹配模型评估与未来升级指针

关于业界更强视觉模型（DINOv2-Large with registers、SuperPoint + LightGlue、VLM 多模态大模型）的评估、实测数据边界及未来升级实操指南，详见专门规划文档：
👉 **[V5 系统架构全链路实施方案](system-architecture-v5-optimization-plan.md)** · **[V4 本地多模态方案](v4-local-multimodal-pipeline-upgrade.md)**。

后续若在特定任务中发现“候选池已包含正解，但因大视角倾斜或局部光照噪点导致特征内点不足”时，可直接按照该指南的阶段 A/B/C 实操路线平滑接入升级。
