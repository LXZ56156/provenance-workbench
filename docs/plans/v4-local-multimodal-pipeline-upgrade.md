# V4 本地无审查多模态架构与特征关联全链路升级方案

> **文档定位**：本文档记录 2026-11-11 起全面抛弃外网 API 方案、转向**“本地低显存混合卸载无审查大 VLM + 前后景特征硬解耦 + CV×VLM 双向约束仲裁”**的完整 V4 技术架构、硬件配置规范与分阶段实施追踪台账。
> **核心目标**：以本机算力时间为代价（0 API 成本、0 审查拦截），彻底解决此前准确率不够（未精排诱饵反超、特征不关联、同布景误杀/错放、5 选 1 拼版位置幻觉）的问题，并按 [`AGENTS.md`](../../AGENTS.md) 铁律无缝闭环接入全部生产入口。

---

## 一、现状审计结论（为什么必须推翻原 API 方案并重构）

基于 2026-11-11 对 [`runs/twitter-match-current/results.json`](../../runs/twitter-match-current/results.json)（272 项）、[`state/vlm-cache/vlm_cache.sqlite`](../../state/vlm-cache/vlm_cache.sqlite)（367 条缓存）及主代码的全量审计，原方案存在四类结构性失灵：

1. **打分代码不对称 Bug 导致 182/272 任务 Top-5 混入“未精排诱饵”**
   - [`score_rows`](../../scripts/twitter-match-batch.py#L1340-L1430) 仅对 SigLIP 粗排前 12 名（`do_refine = True`）计算 `InsightFace`、`LoFTR/SIFT` 与 `pair_outfit_hsv`（不达 `0.90` 即打 0.65 折、`face < 0.25` 打 0.40 折）；但对 `idx >= 12` 的候选，`max_outfit` 维持默认 `1.0`、人脸为空、DINO 按 `max_sig * 0.85` 估值，完美绕过惩罚！
   - 导致 **182/272** 项 Top-5 混入未精排诱饵、**97/272** 项当前 `best` 为未精排诱饵；如 `TW-0427` 在人脸库匹配度高达 **`0.9026`** 且演员提示命中 `Jessie Rogers`，仍被挤出 Top-5。
2. **特征关联断裂：CV 硬信号与 VLM 彼此孤立**
   - `vlm_judge_client.py` 未将人脸相似度、几何内点、人脸库归属传给 VLM，也未建立双向约束：
     - **VLM 推翻铁证**：`TW-0322`（候选 `trueanal:c385c3533d71188c` 拥有 **53 SIFT / 269 LoFTR 内点** + 全预览人脸 **0.58** + 提示命中 `Tommy King`）与 `TW-0525`（`Juniper's Anal Tryout` 拥有 **0.7699 人脸 / 0.8103 DINO / 18 内点**）均被 VLM 以 `0.98` 推翻并错判其他场次；
     - **异脸幻觉放行**：89 项 `auto_accept` 中有 **24 项**在 `best` 低/无人脸分的情况下，全库 `face-index` 在另一场次命中 `>= 0.45`；如 `TW-0293`（`face=0.0586`）、`TW-0310`（`0.1225`）、`TW-0480`（`0.1096`）、`TW-0584`（`0.094`）均被 VLM 幻觉“五官一致”后自动通过。
   - **既有本地模型/索引闲置或过期**：`data/face-index/*.npz` 建于 `2026-10-26`，缺 11 月新补 1,734 张剧照且未接入 `twitter-match-batch.py`；`models/segformer-clothes/` 与 `models/u2net/` 下载后零调用；`InsightFace` 仍在 CPU 跑；`score_rows` 截断 `previews[:3]`（如 `TW-0211` 真正 `0.731` 正脸在第 4/5 张剧照被漏掉）。
3. **全局特征未解耦前景/背景，同布景极易干扰**
   - 现行向量索引 [`build_siglip_index.py`](../../scripts/build_siglip_index.py) 采用电商服装模型 `Marqo/marqo-fashionSigLIP`（`224×224`，实测 Pair AUC 仅 `0.6027`），`DINOv3` 全局向量 Pair AUC 仅 `0.5234`；同厂牌固定房间墙画仅靠背景就能产生 **70 个 SIFT 内点**（`TW-0070`），必须拆分前景人物几何与背景房间几何。
4. **6 拼版 5 选 1 喂法导致 65.5% 换序翻转与极高 API 成本**
   - 一次把 Target + 5 个候选（最多 42 个低清图块）塞入单次请求，导致触发 `Swap-Order` 的 **29 次校验中 19 次（65.5%）结论翻转**；同时单轮消耗 **305.2 万 tokens**，平均耗时 35.2 秒/任务，成本高昂且不可控。
   - 原 [`blind_test_ground_truth.py`](../../scripts/blind_test_ground_truth.py#L153) 手动注入 `true_scene_id` 且跳过 `score_rows` 截断，未能反映全池真实分布。

---

## 二、本机硬件规格与本地推理架构选型

### 2.1 本机环境约束（2026-11-11 实测）
- **GPU**：NVIDIA GeForce RTX 4060 Laptop（**8188 MiB / 8 GB VRAM**，驱动 610.47，CUDA 13.3）
- **CPU / RAM**：AMD Ryzen 7 7840H / **31.19 GB 内存**
- **磁盘约束**：**`C:` 盘仅余 `11.96 GB`**，`D:` 盘余 **`147.62 GB`**，`E:` 盘余 **`165.40 GB`**。
  > ⚠️ **存储铁律**：所有开源大模型权重（GGUF / `mmproj` / HF 权重）及运行目录统一落盘至 **`D:\models\vlm\`**（并在 `D:\models\hf-cache` 配置 `HF_HOME`），严禁写入 C 盘导致系统盘爆满。

### 2.2 本地推理框架与模型选型
- **核心推理引擎**：**`llama.cpp` Windows CUDA 预编译版（`llama-b12282-bin-win-cuda-12.4-x64.zip` + `cudart-llama-bin-win-cuda-12.4-x64.zip`）**，安装至 `D:\tools\llama-cpp\`，通过 `llama-server.exe` 提供本地 OpenAI 兼容 `/v1/chat/completions` 接口与 GBNF JSON 约束。
- **低显存跑 30B+ 强无审查 VLM 的关键机制**：
  - **`--n-cpu-moe` / `-ot` 异构混合卸载**：将 MoE 模型的 **视觉编码器（`mmproj` 必须用 F16/BF16，禁止降成 Q4）+ Attention 层 + KV Cache (`q8_0`)** 全部常驻 8 GB VRAM，仅将体积庞大的稀疏路由专家（Routed Experts）放在 32 GB 系统内存中计算。
  - **主力模型**：**`Qwen3.6-35B-A3B-Abliterated-Heretic`**（仓库 `Youssofal/Qwen3.6-35B-A3B-Abliterated-Heretic-GGUF`，`Q4_K_M` 19.71 GB + `mmproj` 0.84 GB；备选同级 `Qwen3.5-35B-A3B-Uncensored-HauhauCS-Aggressive` / `Huihui-Qwen3-VL-30B-A3B-Instruct-abliterated`）。每次激活仅 3B，兼顾 30B 级多模态理解力与可接受延迟。
  - **终极高精度二审仲裁（可选/冲突复核）**：**`Huihui-Qwen3-VL-32B-Instruct-abliterated`**（`mradermacher` GGUF，`Q4_K_M` 18.40 GB + `mmproj-f16` 1.11 GB，`-ngl 12~16` 混合卸载到 32GB RAM，仅对冲突/边界样本开启）。
- **本地 CV 召回与精排升级底座（全在 8GB 显存运行）**：
  - `onnxruntime-gpu` 替换 CPU 版 `onnxruntime`，全面加速 `InsightFace`（`CUDAExecutionProvider`）；
  - 启用 `models/segformer-clothes` + `models/u2net` 构建人体前景/背景硬掩模；
  - 升级全库纯视觉索引为通用语义特征 **`Qwen/Qwen3-VL-Embedding-2B`**（3.96 GB，替换电商模型 `marqo-fashionSigLIP`），配合 **`Qwen/Qwen3-VL-Reranker-2B`**（3.96 GB）做 Top-30 → Top-5 跨注意力精排。

---

## 三、V4 四阶段全链路实施方案

### Phase 1：底层 Bug 清零 + GPU 加速 + 全库人脸召回重建（立竿见影修复召回污染）
1. **修复 [`scripts/twitter-match-batch.py`](../../scripts/twitter-match-batch.py) 打分与截断缺陷**：
   - 修复 `score_rows` 中 `do_refine=False` 免除服装/人脸惩罚的反超 Bug：要么统一先做全量轻量化人脸/全局初筛，要么对未精排候选不予免罚或直接扩大精排面（在本地不在意耗时前提下，对有效候选全部提取完整人脸与全预览特征）；
   - 取消 `previews[:3]`、`frames[:3]` 与 `frames[:4]` 的硬截断，全量参与人脸与几何比对；
   - 修复 [`scripts/twitter-segment-match.py`](../../scripts/twitter-segment-match.py#L1376) `pair_outfit_hsv(p_f, s_f) < 1.60` 恒真阈值 bug。
2. **开启本机 RTX 4060 CUDA 加速**：
   - 在 `.venv-vision` 安装 `onnxruntime-gpu`（对齐 CUDA 12.x），重构 [`scripts/lib/visual_identity.py`](../../scripts/lib/visual_identity.py)、[`scripts/face-evidence.py`](../../scripts/face-evidence.py) 与 `twitter-match-batch.py` 优先使用 `CUDAExecutionProvider`（带安全回退）。
3. **全量重建人脸库并正式接入主召回通道**：
   - 升级 [`scripts/build-face-actor-index.py`](../../scripts/build-face-actor-index.py) 支持全 8 个厂牌（含 `julesjordan` 及 11 月新增的 Evil Angel / PervCity 剧照），结合 `genderage` 属性 + 扩充男优黑名单过滤；
   - 在 `twitter-match-batch.py` 中新增 **`rows_from_face_index`** 召回通道，通过目标女演员人脸向量直接召回 Top-20 场景并入候选池，彻底避免依赖错乱文字提示或同布景假高分。

### Phase 2：前景/背景解耦 + 106 点人脸对齐 + 跨模态向量/精排升级
1. **新建前景/背景分割与几何解耦模块 [`scripts/lib/scene_decoupler.py`](../../scripts/lib/scene_decoupler.py)**：
   - 调用本地 `models/segformer-clothes` 与 `models/u2net` 生成前景人物/服饰掩模 `M_fg` 与背景布景掩模 `M_bg`；
   - 计算分离式特征：**`fg_outfit_sim`（纯人体衣着色彩/纹理匹配）**、**`fg_inliers`（落在人体与衣服掩模内的 LoFTR/SIFT 单应内点）** 与 **`bg_inliers`（落在墙/沙发背景的几何内点）**；
   - 新增 **106 关键点人脸仿射对齐对照拼图**，把目标帧最清晰女演员正脸与候选最清晰女演员正脸摆正、等尺度并排放置。
2. **升级全库纯视觉索引与 Cross-Encoder 精排**：
   - 新建/升级向量索引构建脚本，基于 **`Qwen3-VL-Embedding-2B`**（+ DINOv3 patch / 全图兜底）重建 15,609+ 张官方剧照的通用语义向量索引（取代电商服饰模型 `marqo-fashionSigLIP`）；
   - 接入 **`Qwen3-VL-Reranker-2B`** 对召回的 Top-25~30 候选做精细跨模态交叉重排，输出高质量 Top-3~5 进入 VLM 终审（并在重构后的无注入盲测脚本上实测召回率）。

### Phase 3：本地 `llama.cpp` 无审查大 VLM 1v1 Pairwise 仲裁引擎
1. **自动化本地推理服务部署与管理**：
   - 下载 `llama-b12282-bin-win-cuda-12.4-x64` 到 `D:\tools\llama-cpp\`，下载 `Qwen3.6-35B-A3B-Abliterated-Heretic`（`Q4_K_M` + `mmproj`）及可选二审 `Huihui-Qwen3-VL-32B-Instruct-abliterated` 到 `D:\models\vlm\`；
   - 编写本地服务启动/管理封装（支持主流水线按需自动检测/拉起 `127.0.0.1:8080` `llama-server.exe` 并验证 `/health` 与 CUDA+MoE 卸载状态，无外网 API Key 依赖）。
2. **彻底重构 [`evidence_collage.py`](../../scripts/lib/evidence_collage.py) 与 [`vlm_judge_client.py`](../../scripts/lib/vlm_judge_client.py)**：
   - **废弃“6 拼版 5 选 1”**：改为 **1 对 1（Pairwise）原生高分辨率多图比对**，每对输入包含：① 目标与候选 106 点仿射对齐人脸并排特写；② 目标最佳原帧（带 `[T-Face]`/`[T-Body]` 视觉锚框）；③ 候选最匹配原帧（最多 2~3 张高清剧照原图而非 4 合 1 低清压缩图）。
   - **前置 CV 客观证据注入 Prompt**：明确告诉模型已测得的女演员人脸余弦、男女角色、前景内点 `fg_inliers`、背景内点 `bg_inliers`、前景服饰相似度与片库演员名；
   - **对称 A/B 二次验证**：对初判 `MATCH` 候选交换 `(Target, Cand)` 顺序或换备用帧复问一次；
   - **CV × VLM 双向否决硬门禁**：
     - **异脸一票否决**：双方均检出高置信正脸且女演员人脸余弦 `< 0.25` 时，硬阻断 `auto_accept`；
     - **同布景陷阱硬拦截**：`bg_inliers >= 15` 但 `fg_inliers < 5` 且人脸不匹配时，强制标记 `studio_set_only` 降级待复核；
     - **强铁证防误杀**：当 `fg_inliers >= 20` 或 (`face_sim >= 0.55` 且 `fg_inliers >= 8`) 时，禁止 VLM 静默丢入 `NONE_MATCH`，强制保留排序并触发二审或高亮待复核。

### Phase 4：全链路主流程闭环接入与无注入全量验收
1. **全量接入生产主入口**：
   - [`scripts/twitter-match-batch.py`](../../scripts/twitter-match-batch.py)（默认启用本地 VLM 1v1 引擎，彻底取消外网 API 强制依赖；保留 `--vlm-backend` 可切换）；
   - [`scripts/twitter-segment-match.py`](../../scripts/twitter-segment-match.py)（使用同一套本地 Pairwise 引擎与修复后的服饰/人脸连续性切分）；
   - [`scripts/twitter-workbench-run.mjs`](../../scripts/twitter-workbench-run.mjs)（`一键继续.cmd`）与 [`scripts/lib/mike-workbench.mjs`](../../scripts/lib/mike-workbench.mjs)（`双击启动视觉匹配工作台.cmd`，前端卡片展示 `fg_inliers`/`bg_inliers`/人脸余弦/1v1 仲裁依据与双向否决警示）；
   - 修正 [`scripts/blind_test_ground_truth.py`](../../scripts/blind_test_ground_truth.py) 增加**严格零注入真实端到端评测模式**（不手动塞入真值）。
2. **全量回归与生产验收**：
   - 运行全部 `pytest`（含新增单测）与 `node --test`；
   - 针对真实失败案例集（`TW-0211`、`TW-0322`、`TW-0525`、`TW-0293`、`TW-0310`、`TW-0480`、`TW-0427`、`TW-0447` 等）先验证准确率跃升；
   - 执行全库 272 项生产重算，完成与 80 份人工标签、25 项锁定黄金基准（100% 完好）以及全库 `face-index` 交叉验证，保持 `cloud_writes: 0`。

---

## 四、分阶段实施进度追踪台账（实时更新）

| 阶段 | 子任务 | 状态 | 关键输出 / 实测验证结果 |
|---|---|---|---|
| **Phase 0** | 方案文档固化与索引更新 | ✅ 已完成 | 创建本文档并更新 `docs/INDEX.md`、`docs/status/my-twitter.md` |
| **Phase 1.1** | 修复 `score_rows` 未精排诱饵反超、截断与分段 `<1.60` Bug | ✅ 已完成 | `score_rows` `refine_limit=36` + unrefined `×0.30` 降权 + 取消 `previews[:3]` 截断 + `twitter-segment-match.py` 阈值修复；`16 passed` |
| **Phase 1.2** | 安装 `onnxruntime-gpu` 并切全库 InsightFace 至 CUDA | ✅ 已完成 | `.venv-vision` 已切换 `onnxruntime-gpu==1.23.2`，新增 `scripts/lib/onnx_runtime.py`，全视觉模块优先走 `CUDAExecutionProvider` |
| **Phase 1.3** | 全量重扫 12,222+ 剧照重建 `face-index` 并接入主召回 | ✅ 已完成 | 8 厂牌 CUDA 全量重建完毕（`12,222` 图、`10,967` 张人脸 / `9,589` 女演员人脸 + 性别掩码），已接入 `rows_from_face_index` |
| **Phase 2.1** | 启用 `segformer-clothes` + `u2net` 前后景解耦与 5 点人脸对齐 | ✅ 已完成 | `scripts/lib/scene_decoupler.py`；`TW-0322` 纯服饰相似度 `0.7068` vs 诱饵 `0.2288`，背景/前景内点分离 `263 / 269` |
| **Phase 2.2** | `Qwen3-VL-Embedding-2B` 索引重建 + `Qwen3-VL-Reranker-2B` 精排 | ✅ 已完成 | 15,609 张全库剧照 2048 维索引构建完毕 (`2332.75s`)；`Qwen3-VL-Reranker-2B` 精排验证通过 |
| **Phase 3.1** | `D:\tools\llama-cpp` + `D:\models\vlm` 下载与低内存实机压测 | ✅ 已完成 | 实测 `35B-Q4_K_M` 需 ~20GB 内存易挤占 32GB 主机桌面、`IQ2_S` 存在 2-bit 误放行幻觉；最终默认采用 **`Qwen3.5-9B-Uncensored-HauhauCS-Aggressive-Q4_K_M`**（`dense_ngl=24`、`--cache-ram 384`、`--reasoning on --reasoning-budget 128`、Win32 Job 硬限 `9.5 GB`、`--prio -1`），保留 `>=1.7 GB` 空闲显存与 `>=9.5–13 GB` 可用系统内存（重型 35B 保留在 `LOCAL_VLM_ALLOW_HEAVY=1` 可选） |
| **Phase 3.2** | 重构 `evidence_collage.py` + `vlm_judge_client.py` (1v1 + 双向门禁 + 伪人脸校验) | ✅ 已完成 | 高清 1v1 Pairwise + CV遥测注入 + 对称A/B + Gate1/1b/2/2b/3 双向硬门禁；[onnx_runtime.py](../../scripts/lib/onnx_runtime.py) 新增 `is_plausible_face_detection` 关键点几何过滤清除皮肤误检；Gate 1b 收紧至无 CV 人脸需 `fg_inliers >= 30`；[qwen_vl_retrieval.py](../../scripts/lib/qwen_vl_retrieval.py) 修复 `rr * 7.5` 与 `compute_pre_rerank_score` 量纲 |
| **Phase 4** | 主流程全闭环接入、无注入黄金盲测验收与全量 275 项生产推进 | ✅ 已完成 | 已通过阶段进程隔离 (`--phase-ab-only`) + 内存限额接入全入口；严格零注入盲测（22 项）达 **全库召回 22/22 (100%) / Top-5 21/22 (95.45%) / Pre-VLM Top-1 15/22 (68.18%) / Final Top-1 17/22 (77.27%) / Auto-Accept 16/18 (88.9%)**；10 例错案复测 `0` 误放行；全量 275 任务完成 Phase A/B/C 与 `segments` 分段全闭环（`auto_accept: 95`、`needs_review: 173` 含 `14` 项合集 `57` 段、`blocked_no_frames: 7`、`vlm_errors: 0`、`cloud_writes: 0`），`25/25` 黄金锁完好；人工标签已知错案 0 命中（26/26+78/78 全部避让）；`pytest tests/` **109 passed, 1 skipped, 22 subtests passed**，`node --test --test-concurrency=1` **453 passed, 0 failed** |

---

## 五、断点恢复指引（已于 2026-11-12/13 执行完毕归档）

（本节命令已执行收官：Phase C 240/240 终审与 `segments` 148 项扫描/13 项新合集 50 段落盘均已完成，下表同步更新为最终验收记录。）

1. **直接续跑 Phase C 终审**（已完成 `240/240`，`vlm_errors=0`）：
   ```powershell
   $env:PYTHONUNBUFFERED='1'
   .venv-vision\Scripts\python.exe -u scripts/twitter-match-batch.py --run-id twitter-match-current --vlm-backend local --phase-c-only
   ```
2. **执行分段匹配落盘 (`segments`)**（已完成 `run_id: twitter-prod-v4-20261111-segments`，`tasks_considered=148`, `tasks_compilation=13`, `segments=50`, `auto_segments=25`, `review_segments=25`, `blocked_segments=0`, `cloud_writes=0`）：
   ```powershell
   .venv-vision\Scripts\python.exe -u scripts/twitter-segment-match.py --run-id twitter-prod-v4-20261111-segments --results runs/twitter-match-current/results.json --catalog data/catalog.sqlite --vlm-backend local --write --all
   ```
3. **收尾验收**（已完成：`cloud_writes: 0`，`25/25` `user_locked` 完整，82 人工标签与 78 负反馈 0 错判，全量 `pytest tests/` 与 `node --test` 全通，看板与状态同步更新）。

---

## 六、C 盘空间异常占用排查结论、D/E 盘迁移改造方案与未完成清单（2026-11-12 排查记录）

### 6.1 C 盘空间实测诊断结果

暂停运行后对本机磁盘与目录实测（`2026-11-12 02:05–02:23`）：
- **各卷容量现状**：`C:` 总 `200.00 GB`（**仅余 `9.85 GB`**）；`D:` 总 `751.64 GB`（余 `97.88 GB`，`D:\models` 已放 `50.03 GB`）；`E:` 总 `1863.00 GB`（余 `162.63 GB`）。
- **导致运行期间 C 盘急剧被吃的三大核心原因**：
  1. **动态扩充的 `C:\pagefile.sys` 占用高达 `13.46 GB`（主因）**：`Win32_PageFileUsage` 实测 `AllocatedBaseSize = 13,783 MB`（`PeakUsage = 7,678 MB`，最后写入 `2026/11/12 02:02:35`），且仅配置在 `C:\`。在 `31.19 GB` 物理内存下，桌面软件 + PyTorch CUDA / `llama-server` mmap 一旦把系统 `CommitTotal` 推向高位，Windows 会动态将 `C:\pagefile.sys` 扩至 `13.46–18+ GB`，瞬间挤干本就紧张的 C 盘余量。
  2. **代码尚未在运行时强制重定向各类缓存与临时环境变量到 D/E 盘**：
     - 全仓检索确认除文档口头要求外，启动入口（`一键继续.cmd`、`双击启动视觉匹配工作台.cmd`、`twitter-workbench-run.mjs`、`twitter-match-batch.py`、`twitter-segment-match.py`、`blind_test_ground_truth.py`）均**未**在进程级显式注入 `HF_HOME`、`TORCH_HOME`、`INSIGHTFACE_HOME`、`XDG_CACHE_HOME`、`CUDA_CACHE_PATH`、`TMP`/`TEMP`；
     - 因此 InsightFace 默认写入 `C:\Users\LIZIXUAN\.insightface`（`0.59 GB`）、`.cache`（`0.23 GB`）、`AppData\Local\Temp`（`0.47 GB`）以及 PikPak 客户端缓存 `AppData\Roaming\PikPak`（`3.52 GB`，最后修改 `2026/11/12 00:03:02`）与曾安装/运行过的 Ollama（`.ollama 4.31 GB + AppData\Local\Ollama 1.57 GB = 5.88 GB`）全落在 C 盘。
  3. **历史存量挤压导致 C 盘可用余量底座过薄**：`C:\Users\LIZIXUAN\.codex` 历史留存达 **`43.14 GB`**（`sessions 22.19 GB`、`thread_history_1.sqlite 7.86 GB`、`backups 4.86 GB`、`generated_images 3.29 GB`），叠加系统盘基础占用（`Windows 49.50 GB`、`Program Files 18.90 GB`、`Program Files (x86) 14.14 GB`、`ProgramData 13.29 GB`；`Local Settings`/`Application Data` 为指向 `AppData` 的 NTFS 联接点），平时 C 盘可用空间就仅余 ~20 GB，无法承受页面文件扩容。

### 6.2 免占 C 盘（全面迁移至 D/E 盘）待实施改造清单（暂未执行）

下次恢复前或改造阶段按以下顺序执行（当前按要求暂停未动）：
1. **系统虚拟内存迁出 C 盘至 E 盘（`162.63 GB` 空闲）或 D 盘**：
   - 将页面文件改设在 `E:\pagefile.sys`（例如初始 `8192 MB`–上限 `32768 MB`），在 `C:\` 设为较小固定转储页或关闭自动托管（重启生效），预计立省 **`~13 GB`** C 盘空间且后续跑大模型再也不会触发 C 盘扩容。
2. **代码与一键脚本强制注入 D 盘缓存/临时目录环境变量**：
   - 在 `scripts/lib/memory_guard.py` 增加统一环境配置助手 `redirect_caches_to_d_drive()`（或读取配置指向 `D:` / `E:`），并在所有主入口（`一键继续.cmd`、`双击启动视觉匹配工作台.cmd`、`twitter-workbench-run.mjs`、`twitter-match-batch.py`、`twitter-segment-match.py`、`blind_test_ground_truth.py`）最顶部在 `import torch/transformers/insightface` 之前生效：
     - `HF_HOME=D:\models\hf-cache`、`HUGGINGFACE_HUB_CACHE=D:\models\hf-cache\hub`
     - `TORCH_HOME=D:\cache\torch`
     - `INSIGHTFACE_HOME=D:\models\insightface`
     - `XDG_CACHE_HOME=D:\cache`、`CUDA_CACHE_PATH=D:\cache\nvidia`
     - `TMP=D:\temp`、`TEMP=D:\temp`
3. **清理/迁移已有 C 盘大模型与客户端冗余**：
   - 将 `C:\Users\LIZIXUAN\.insightface`（`0.59 GB`）迁往 `D:\models\insightface`；
   - 经用户确认后清理不再使用的 Ollama 模型与程序缓存（`5.88 GB`，V4 已完全使用 `D:\tools\llama-cpp`）、迁出/精简 `AppData\Roaming\PikPak`（`3.52 GB`）以及历史 `.codex` 留存（`43.14 GB`）。

### 6.3 全量待办事项收口台账（2026-11-13 全部完成）

| 序号 | 事项 | 当前状态 | 实测验收记录 |
|---|---|---|---|
| **TODO-1** | 彻底免占 C 盘（环境变量注入 + 页面文件迁至 E 盘 + 缓存路径重定向） | ✅ 已完成 | 页面文件已切至 `E:\pagefile.sys`（8192–32768 MB，`C:\pagefile.sys` 固定 2048 MB）；已落地 `scripts/lib/cache_paths.py` 与 `scripts/lib/cache-paths.mjs` 并在全主入口生效（`test_cache_paths.py` 2/2 通过），`C:` 可用空间稳定保持 `25.51 GB`（`D:` `96.04 GB`、`E:` `155.11 GB`） |
| **TODO-2** | 续跑全量 `240` 项 Phase C 本地 VLM 终审 | ✅ 已完成 | `--phase-c-only` 全量跑通 `240/240`（`vlm_errors: 0`）；`state/vlm-cache/vlm_cache.sqlite` 累计落盘 `vlm_judge_v2_pairwise_20261111f` 缓存（`pairwise_single: 1217`、`candidate_judge_pairwise: 345`、`boundary_split: 122`） |
| **TODO-3** | 执行 `segments` 合集分段匹配落盘 | ✅ 已完成 | `twitter-segment-match.py --write --all` 完成（扫描 `148` 项，新检出 `13` 项合集 `50` 段，含 `25` 段 `auto_accept`；全量共 `14` 项合集 `57` 段 / `32` 段 `auto_accept`）；全量 275 项收敛为 `auto_accept: 95` / `needs_review: 173` / `blocked_no_frames: 7` / `cloud_writes: 0` |
| **TODO-4** | 全量端到端验收、交叉核对与全套单测回归 | ✅ 已完成 | `cloud_writes: 0`；`25/25` `user_locked` 完整；82 人工标签中 `wrong` `26/26`（及 `search-feedback` `78/78`）0 命中、0 误放行，`correct` Top-5 `26/26`；已修复 `test_twitter_match_batch.py`（4 项旧夹具）、`test_shot_cluster_merger.py`（512 维噪声尺度与固定种子）与 `real-edge-e2e.test.mjs`（`TW-0010` 动态帧数对齐）；`pytest tests/` **109 passed, 1 skipped, 22 subtests passed**，`node --test --test-concurrency=1` **453 passed, 0 failed** |
