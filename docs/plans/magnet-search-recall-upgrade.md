# 磁力搜索召回与合集 Scene 映射优化（追踪）

> 状态：✅ 已完成（2026-11-17）
> 目标：修复 PervCity 等厂牌漏搜、跨 provider 召回截断、反爬空格标题、系列合集文件仅数字编号无法定位 Scene 的问题。
> 不包含 My Twitter；不改全局 `name-parse` 语义，只新增磁力搜索专用归一化。

## 诊断基线（2026-11-17）

- Provider：`searchMagnet` 第一源有结果即停止，cilidog 空结果也不继续；bitsearch/bt4g 中的合集源拿不到。
- AllAnal `A Big Dick For Isabel and Sophia`：原始 8 条、候选 0；标题被反爬插空格成 `Sophi a`，覆盖率 0.75 < 0.85。
- EvilAngel `Straight Up Anal #03, Scene #02`：合集 `Straight Up Anal 3` 的文件为 `50981_01..04_hd.mp4`，当前不解析种子详情文件列表，无法映射 Scene 2。
- 卷号未归一化：`Straight Up Anal #02 Scene 01` 会混入 `Straight Up Anal Scene 02` 的候选。
- 占位标题 `Our Scenes`：原始 20 条、候选 0；应改用演员+厂牌+日期。
- PervCity 近期样本 10 个仅 1 个有候选；Jillian Janson 2022 完整标题 0 条，演员+厂牌仅 2015 旧场景，日期门禁后 0 条。
- 厂牌样本：EvilAngel 3/3、BangBros 3/3、TrueAnal 3/3、Nympho 2/3、Swallowed 2/3、AllAnal 1/3、AnalOnly 0/1、PervCity 1/10。

## 阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 | provider 合并 + 查询计划 | 空源继续；bitsearch/bt4g 结果合并去重；slug/演员+厂牌+年份/系列+卷号查询生效 |
| P2 | 归一化与排序 | 反爬空格、01=1、卷号/Scene 号；日期/演员/厂牌/系列多维门禁，旧场景不误报 |
| P3 | 合集解析 | `Straight Up Anal 3` 定位 `50981_02_hd.mp4`；合集标记与置信度 |
| P4 | 云添加与 UI | 合集下载后定位目标文件并回填；UI 显示合集/目标文件 |
| P5 | 全厂牌审计 | `audit-magnet-search.mjs` 覆盖 9 厂牌；测试全绿 |

## 验收用例

1. `evilangel` `Straight Up Anal #03, Scene #02` → `Straight Up Anal 3` 合集，目标 `50981_02_hd.mp4`。
2. `allanal:ed7d8ee2a4c18014` → 至少 3 个候选，反爬空格不再阻断。
3. `Our Scenes` 占位标题 → 演员+厂牌+日期查询；无源时明确返回未找到，不误报。
4. `pervcity` Lorelai Suicide 保持命中；Jillian 2022 无源时不得误报 2015 场景。
5. 单片场景命中率不低于基线；合集场景必须给出目标文件；现有 532 测试全绿。

## 执行记录

- 2026-11-17：完成只读诊断，确认 P1–P5 范围，用户确认实施。
- P1：`searchMagnet` 空源继续、`mergeProviders` 合并去重；`buildSearchQueryPlan` 覆盖标题、官方 slug、演员+厂牌+年份、系列+卷号、系列+Scene、占位标题。
- P2：磁力专用反爬空格归一化（`Sophi a`、`A ll A n a l`）、数字/卷号/Scene 号解析、合集允许低标题覆盖但需系列+卷号、日期防误判。
- P3：`parseCilidogFiles` 解析 hash 详情文件列表；`mapCollectionTarget` 按数字编号/演员名/单文件映射；按 hash 缓存。
- P4：`cloud_tasks.collection_json`、服务端合集任务定位目标文件、前端显示合集/目标文件/置信度。
- P5：`scripts/audit-magnet-search.mjs` 全厂牌审计。

## 实测结果（2026-11-17）

- 审计：34 个样本，命中 26，未命中 8。
  - EvilAngel 3/3、Swallowed 3/3、BangBros 3/3、TrueAnal 3/3、Nympho 3/3、AllAnal 3/3
  - DirtyAuditions 2/3、AnalOnly 2/3、JulesJordan 1/3、PervCity 0/3（近期样本无公开源）
- 关键修复：
  - AllAnal `A Big Dick For Isabel and Sophia`：0 → 5 个候选（覆盖率 100%）。
  - EvilAngel 合集 fixture `Straight Up Anal #03, Scene #02`：识别 `Straight Up Anal 3 (Evil Angel) Split Scenes`，目标 `50981_02_hd.mp4`，`confidence=high`。
  - PervCity `Lorelai Suicide`：命中 1080p/480p；PervCity `Jillian Janson 2022`：无源，未误报 2015 旧场景。
  - 占位标题 `Our Scenes`：通过官方 slug/演员+厂牌+日期查到 AllAnal/Nympho 对应场次；仍有少数厂牌无源。
- 测试：**532 passed / 0 failed**（串行全量，排除真实 Edge E2E；`runs/magnet-search-recall-full-tests-final3.txt`）。
- 8791 最终健康检查：`ok:true`，云盘索引快照 `2026-11-16T19:46:08.676Z`，`scenes_matched: 1099`。
- 审计产物：`runs/magnet-search-audit-20261116T203206/audit.json`、`audit.md`。

## 合集实测（2026-11-17）

- 选择 `Straight Up Anal 3 [Evil Angel] Split Scenes`，添加到 `片库补全/_合集测试`，未覆盖任何场次现有 1080p 链接。
- PikPak 任务：`VP6a9kTPsV8nHIdKmWWyhu-uo2`；下载目录：
  - `_合集测试/Straight Up Anal 3 [Evil Angel] Split Scenes/Straight Up Anal 3 (540p)/`
- 实际文件：
  - `50981_01_hd.mp4` 730,377,270 B
  - `50981_02_hd.mp4` **923,073,971 B，544p** ← 目标 Scene 2
  - `50981_03_hd.mp4` 777,302,259 B
  - `50981_04_hd.mp4` 709,883,792 B
- `resolveCollectionFile` 已验证定位 `50981_02_hd.mp4`（ID `VP6a9kVFsV8nHIdKmWWyhu08o2`）。
- PikPak 任务状态停在 `Running (PHASE_TYPE_RUNNING) 99% Saving`，但四个视频文件已完整落盘；已为合集任务增加“99% Saving + 目标文件大小达标”完成判定，避免 PikPak 状态卡住导致永远无法回填。
- 该测试合集未关联任何 `scene_cloud`；现有 `Straight Up Anal #03` 四个 1080p 单场链接保持不变。

## 剩余限制

- PervCity 近期 2026 场次在公开索引中没有可用源；搜索会明确返回未找到，不使用旧场景凑数。
- AnalOnly `Our Scenes`、DirtyAuditions/JulesJordan 个别样本仍无源；不是排序误杀。
- 合集任务实际下载定位已由 `cloud-collection` 单测覆盖；`Straight Up Anal 3` 真实合集已下载到 `_合集测试` 并完成目标文件定位，但未关联场次（场次已有更高清 1080p 单场文件）。
- `99% Saving` 兜底已在服务端实现，且合集目标定位有单测覆盖；但本轮真实合集是直接经官方 CLI 添加，未走服务端 `/api/cloud/add` 合集任务路径复跑，该路径仍待一次真实任务验证。
- 2026-11-17 复核 `pervcity:a01f58a2e5f39a55`（Dakota Skye Gets An Anal Probe From Mike Adriano，2022-12-05）：计划内 3 条查询在 cilidog/bitsearch/bt4g 均为 **0 条原始结果**；放宽到 `Dakota Skye`（40 条）、`Dakota Skye anal`（38 条）、`PervCity`（39 条）以及 99.14 GB `PervCity-720p` 包（236 个文件）均无该片，日期变体（`PervCity 22.12.05` 等）同样为 0。确认是公开源缺失，不是质量闸门误杀。8791“找片源”提示已区分“0 条原始结果”与“有原始结果但未过闸门”。
