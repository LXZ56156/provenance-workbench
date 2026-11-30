# 系统架构 V5 全链路优化实施追踪台账

> **主方案**：[system-architecture-v5-optimization-plan.md](system-architecture-v5-optimization-plan.md)  
> **开始时间**：2026-11-28  
> **完成时间**：2026-11-28  
> **当前状态**：✅ 全部完成（Phase 1 – Phase 4 全部实现并通过回归验证）

---

## 阶段总览与进度

| 阶段 | 名称 | 状态 | 任务项 | 验收情况 |
|---|---|---|---|---|
| Phase 1 | 统一云盘数据底座与 8791 闭环修复 | ✅ 已完成 | P1.1 `[x]` / P1.2 `[x]` / P1.3 `[x]` / P1.4 `[x]` | Node 70/70, Py 1/1 |
| Phase 2 | 8790 Precision-Max 与三维来源分类 | ✅ 已完成 | P2.1 `[x]` / P2.2 `[x]` / P2.3 `[x]` / P2.4 `[x]` | Node 48/48, Py 48/48 |
| Phase 3 | 网盘四级去重与自动守护 (`cloud-autopilot`) | ✅ 已完成 | P3.1 `[x]` / P3.2 `[x]` | Node 13/13 + Live Dry-Run 1,513 组 |
| Phase 4 | 8792 网盘管家与全系统联动收口 | ✅ 已完成 | P4.1 `[x]` / P4.2 `[x]` | 最终全量回归 Node 133/133、Python 49/49 全绿 |

---

## 详细执行记录与验证证据

### Phase 1：统一云盘数据底座与 8791 闭环修复（✅ 2026-11-28 完成）
- [x] **P1.1 建立 `data/drive-state.sqlite` 与迁移脚本**
  - 实现文件：[drive-state.mjs](file:///d:/projects/PikPak/scripts/lib/drive-state.mjs)、[migrate-drive-state.mjs](file:///d:/projects/PikPak/scripts/migrate-drive-state.mjs)、[drive-state.test.mjs](file:///d:/projects/PikPak/tests/drive-state.test.mjs)
  - 验证证据：实测迁移写入 `46,571` 条 `cloud_files`、`1,269` 条 `scene_cloud` 到 `data/drive-state.sqlite`；单测 2/2 通过。
- [x] **P1.2 补齐 8791 全厂牌增量拉新**
  - 实现文件：[fetch_latest_scenes.py](file:///d:/projects/PikPak/scripts/fetch_latest_scenes.py)、[test_fetch_latest_scenes.py](file:///d:/projects/PikPak/tests/test_fetch_latest_scenes.py)
  - 验证证据：扩展支持 10 厂牌统一适配器（含 `pervcity` 流式落盘、`evilangel` Algolia、`bangbros`、`dirtyauditions`、`julesjordan`）；Mock 10 厂牌单测通过，live `--dry-run` 解析正常。
- [x] **P1.3 修复 `server.mjs` 热更新与启动异步化**
  - 实现文件：[server.mjs](file:///d:/projects/PikPak/apps/catalog-explorer/server.mjs)、[catalog-explorer-launch.mjs](file:///d:/projects/PikPak/scripts/catalog-explorer-launch.mjs)、[index.html](file:///d:/projects/PikPak/apps/catalog-explorer/public/index.html)、[app.js](file:///d:/projects/PikPak/apps/catalog-explorer/public/app.js)
  - 验证证据：`POST /api/catalog/sync-latest` 串联拉新→`refresh-catalog-explorer.mjs`→`reloadExplorerDb()` 热重载→可选增量向量更新；`/api/catalog/sync-status` 状态胶囊与非阻塞 `--auto-sync` 启动落地。
- [x] **P1.4 8791 磁力优选 + 常驻 Poller + 自动归档闭环**
  - 实现文件：[magnet-search.mjs](file:///d:/projects/PikPak/scripts/lib/magnet-search.mjs)、[catalog-explorer.json](file:///d:/projects/PikPak/config/catalog-explorer.json)、[server.mjs](file:///d:/projects/PikPak/apps/catalog-explorer/server.mjs)、[catalog-explorer-v5.test.mjs](file:///d:/projects/PikPak/tests/catalog-explorer-v5.test.mjs)
  - 验证证据：接入 `knaben`、`apibay`、`torrents-csv` 与 `rankOptimalSource()`；后台常驻 Poller + 自动归档 `Actress/<主演员名>/` + 追新/洗版订阅 `/api/cloud/watch` + 卡片直达播放。Phase 1 回归测试 Node 70/70、Python 1/1 全绿。

### Phase 2：8790 `Precision-Max` 极致准确率与三维来源分类引擎（✅ 2026-11-28 完成）
- [x] **P2.1 增量视觉向量更新链路**
  - 实现文件：[gpu_lease.py](file:///d:/projects/PikPak/scripts/lib/gpu_lease.py)、[update_visual_index_incremental.py](file:///d:/projects/PikPak/scripts/update_visual_index_incremental.py)、[test_incremental_visual_index.py](file:///d:/projects/PikPak/tests/test_incremental_visual_index.py)
  - 验证证据：支持 Qwen3-VL-Embedding-2B 与 face-index `.npz` 原子增量追加；`runs/.gpu-lease.json` 8GB 显存互斥锁。
- [x] **P2.2 密集抽帧与无截断深度精排**
  - 实现文件：[smart_frame_extractor.py](file:///d:/projects/PikPak/scripts/lib/smart_frame_extractor.py)、[extract-frames-from-tasks.mjs](file:///d:/projects/PikPak/scripts/extract-frames-from-tasks.mjs)、[visual_identity.py](file:///d:/projects/PikPak/scripts/lib/visual_identity.py)、[scene_decoupler.py](file:///d:/projects/PikPak/scripts/lib/scene_decoupler.py)、[twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py)、[twitter-workbench-run.mjs](file:///d:/projects/PikPak/scripts/twitter-workbench-run.mjs)
  - 验证证据：镜头直方图切变 + 14/16 帧密集采样、正脸对称度跨帧同人聚类代理、取消 8/12/36 截断、`max_side=960` LoFTR 与 5x4 Top-30 Rerank，工作台默认开启 `--precision-max`。
- [x] **P2.3 `Qwen3.6-35B-Heretic` 重型 VLM 级联仲裁与显存互斥锁**
  - 实现文件：[local_vlm_server.py](file:///d:/projects/PikPak/scripts/lib/local_vlm_server.py)、[vlm_judge_client.py](file:///d:/projects/PikPak/scripts/lib/vlm_judge_client.py)、[twitter-match-batch.py](file:///d:/projects/PikPak/scripts/twitter-match-batch.py)
  - 验证证据：`standard` (9B) 初筛 + `should_escalate_to_heavy_vlm()` 自动切换 `precision_max` (`Qwen3.6-35B-A3B-Abliterated-Heretic-Q4_K_M`, `n_cpu_moe=36`, `reasoning_budget=512`, 原图 1280px q95 对称复核)。
- [x] **P2.4 来源属性三维分类引擎与工作台 UI 对接**
  - 实现文件：[provenance_classifier.py](file:///d:/projects/PikPak/scripts/lib/provenance_classifier.py)、[mike-workbench.mjs](file:///d:/projects/PikPak/scripts/lib/mike-workbench.mjs)、[test_precision_max_and_provenance.py](file:///d:/projects/PikPak/tests/test_precision_max_and_provenance.py)、[mike-workbench.test.mjs](file:///d:/projects/PikPak/tests/mike-workbench.test.mjs)
  - 验证证据：四态分类（本地命中 / 疑似本库漏录 / 外厂商业 / 业余零碎）+ 时序中值 OCR + 厂牌背景指纹库 + 8790 筛选下拉与 8791 补全深链接；`pytest` 48/48、Node 48/48 全绿。

### Phase 3：网盘四级去重引擎与自动守护工具 (`cloud-autopilot`)（✅ 2026-11-28 完成）
- [x] **P3.1 实现 L1–L4 四级去重规则引擎**
  - 实现文件：[drive-dedup.mjs](file:///d:/projects/PikPak/scripts/lib/drive-dedup.mjs)、[drive-dedup.test.mjs](file:///d:/projects/PikPak/tests/drive-dedup.test.mjs)
  - 验证证据：单遍 SQLite+Map 聚类识别 L1（`co-star-links` 白名单豁免 + 同目录/Staging 安全项）、L2（分辨率与语义版本）、L3（My Twitter 已覆盖片段）、L4（空目录/Sample/垃圾，严格保护 `Illustrations`/`Hegre-Art.com`/`iPhone`/`⚪'s games`）。
- [x] **P3.2 开发统一自动守护工具 `scripts/cloud-autopilot.mjs`**
  - 实现文件：[cloud-autopilot.mjs](file:///d:/projects/PikPak/scripts/cloud-autopilot.mjs)、[cloud-autopilot.test.mjs](file:///d:/projects/PikPak/tests/cloud-autopilot.test.mjs)
  - 验证证据：单测 13/13 全绿；实库离线 dry-run（`runs/cloud-autopilot-verify-dryrun/report.md`）识别 `1,513` 组可清理项目（L1 `1,484` 组 + 7 组多人合作白名单豁免、L2 `10` 组、L4 `19` 组，总估算可释放 `1.24 TB`），`cloud_writes: 0`。

### Phase 4：外部手动网盘管家 (`127.0.0.1:8792`) 与全系统联动收口（✅ 2026-11-28 完成）
- [x] **P4.1 开发 `apps/drive-manager/` (`127.0.0.1:8792`) 与启动入口**
  - 实现文件：[server.mjs](file:///d:/projects/PikPak/apps/drive-manager/server.mjs)、[index.html](file:///d:/projects/PikPak/apps/drive-manager/public/index.html)、[app.js](file:///d:/projects/PikPak/apps/drive-manager/public/app.js)、[style.css](file:///d:/projects/PikPak/apps/drive-manager/public/style.css)、[drive-manager-launch.mjs](file:///d:/projects/PikPak/scripts/drive-manager-launch.mjs)、[双击启动网盘管家.cmd](file:///d:/projects/PikPak/双击启动网盘管家.cmd)、[drive-manager.test.mjs](file:///d:/projects/PikPak/tests/drive-manager.test.mjs)
  - 验证证据：支持目录瞬时搜索、单目录实时同步、L1–L4 并排审计、PotPlayer 签名不落盘直连播放、批量规范命名归档、`_trash/` 还原与二次口令永久删除。
- [x] **P4.2 打通三端交叉导航与文档收口**
  - 实现文件：[mike-workbench.mjs](file:///d:/projects/PikPak/scripts/lib/mike-workbench.mjs)、[index.html](file:///d:/projects/PikPak/apps/catalog-explorer/public/index.html)、[README.md](file:///d:/projects/PikPak/README.md)、[INDEX.md](file:///d:/projects/PikPak/docs/INDEX.md)、[project.json](file:///d:/projects/PikPak/state/project.json)
  - 验证证据：`8790 ↔ 8791 ↔ 8792` 顶栏与场景级深链接全面贯通，全量回归验证执行中。

---

## 里程碑日志
- **2026-11-28 21:51**：建立追踪文档，启动 Phase 1 现状代码与数据结构调研。
- **2026-11-28 22:05**：Phase 1（`drive-state.sqlite`、10 厂牌拉新、8791 热更新、磁力优选与常驻 Poller）全部通过回归测试。
- **2026-11-28 22:15**：Phase 2（增量视觉向量、`Precision-Max` 流程、`35B-Heretic` 级联仲裁与三维来源分类）全部通过 `pytest` 48/48 与 Node 48/48 验证。
- **2026-11-28 22:19**：Phase 3（L1–L4 去重引擎与 `cloud-autopilot`）单测全绿并完成实库离线 dry-run（识别 1,513 组 / 7 组白名单豁免）。
- **2026-11-28 22:25**：Phase 4（`8792` 网盘管家、三端互跳与文档收口）全部完成并进入最终全量回归验证。
