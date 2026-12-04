# Provenance Workbench V14 架构蓝图：跨时刻同场次重识别（Cross-Moment Scene ReID）与合集精准分段方案

> **版本状态**：Phase 1–3 代码、Stage 0 全量底库与 8793 双档热切换已就绪（待堵住 1 处后置晋升漏洞后启动 277 项全量回归） | **更新日期**：2026-12-03 | **适用项目**：`D:\projects\PikPak` (`provenance-workbench`)  
> **核心策略**：**时间充裕、严守桌面显存余量（峰值 VRAM ≤ 5.8 GB，留出 2.2+ GB 给 Windows 桌面）、以时间换极限准确率、全维度解耦应对“视频中间段 ↔ 精选封面/标志图”匹配难题。**

---

## 0. 兼容性与安全红线（新对话推进必读）

任何阶段的代码改造都必须严格满足以下向后兼容契约：

1. **零生产数据破坏**：
   - 严禁修改或清空 `data/twitter-match/labels/*.json`（现有 105 项人工标注，含 46 `correct` / 40 `wrong` / 13 `unsure` / 2 `partial`）。
   - 严禁破坏 `data/catalog.sqlite` 现有表结构与数据；严禁覆盖现有 V4 索引 `data/visual/mike_v4_qwen_index.{bin,json}`。
   - **0 云盘写入**（8790 视觉匹配与离线评测全程只读本地与云端只读元数据，绝不触发 PikPak 写入）。
2. **五端工作台与既有契约 100% 兼容**：
   - 保持 `8789` 壳层 + `8790 / 8791 / 8792 / 8793` 端口与 API 协议完全兼容；`runs/twitter-match-current/results.json` 新增字段仅做**向后兼容扩展**（不删除/改名现有 UI 依赖字段如 `stage`、`candidates`、`segments`、`provenance`、`auto`、`best`）。
   - 复用现有持久化抽帧目录 `data/twitter-match/frames/<TW-xxxx>/`，不与 `runs/` 耦合。
   - 完整接入 `state/runtime-profile.json` 档位热切换（`low` / `desktop` / `idle`）与 `runs/<run_id>/pause.flag` 安全暂停/断点续跑机制（8793 任务监视器可直接控制暂停与续跑）。
3. **独立索引与灰度开关**：
   - V14 所有新特征索引、ALIKED 稀疏缓存、影棚 IDF 统计均独立落盘于 `data/visual/v14/`。
   - 命令行与运行时通过 `--engine v13|v14`、`--segmenter legacy|v14`、`VLM_PROFILE=v13|v14` 实现一键切换与秒级回滚。
4. **回归测试门禁**：
   - 每次代码合入前必须通过既有 Node 测试（`node --test tests/*.test.mjs`，基线 573/573）与 Python 测试（`.\.venv-vision\Scripts\python.exe -m pytest tests/ -q`，基线 130/130），以及 V14 离线 Benchmark 验收门槛。

---

## 1. 现状实证基线（2026-12-03 只读核查快照）

对 `runs/twitter-match-current/results.json`、`data/twitter-match/labels/*.json`、`runs/local-vlm-server.log` 与 `data/catalog.sqlite` 的实测盘点暴露了 5 个结构性根因：

### 1.1 任务与黄金集实测数据
- **总任务数**：`277`（`auto_accept: 165`, `needs_review: 108`, `blocked_no_frames: 4`）。
- **人工标注黄金集**（`data/twitter-match/labels/*.json`，共 `105` 项）：`correct: 46`, `wrong: 40`, `unsure: 13`, `partial: 2`, `None: 4`。
- **46 条 `correct` 黄金样本表现**：`R@1 = 33`（其中 `auto_accept: 10`, `needs_review: 23`）、`R@5 = 6`（`auto_accept 判错: 4`, `needs_review: 2`）、`MISS = 6`（`auto_accept 判错: 3`, `needs_review: 3`）。即 **Auto-Accept 在黄金集上存在 7 条直接误判**。

### 1.2 五大实证痛点
1. **排序与自动通过规则严重倒挂（`TW-0010`、`TW-0155`）**：
   - `TW-0010`：系统自动通过的假答案 #1（`dino=0.6906, face=0.2344, outfit=0.327, ransac=19, rerank=0.7762`），而排在 #2 的真答案（`dino=0.8626, face=0.4962, outfit=0.8202, ransac=385 (fg=224, bg=129), rerank=0.8377`）各项视觉证据全面碾压却落败。
   - `TW-0155` 同样出现真答案全面领先却被 `research_candidates_high_confidence_auto` 错判。说明旧版启发式线索加分覆盖了强视觉证据。
2. **“视频中间段 ↔ 精选封面”导致 2D RANSAC 失效，而固定摄影棚触发假内点（`TW-0177`、`TW-0249`、`TW-0076`）**：
   - `TW-0177`：真答案因视频处于中间段、与封面机位不同，`ransac` 仅 `9` 但 `face=0.5673`；假答案 `analonly` 人脸明显不符（`face=0.3013`），却靠同厂牌摄影棚/打光拿到 `ransac=42` 触发 `loftr_geometric_inliers_auto` 误通过。
   - `TW-0249`：同一演员在不同厂牌（`pervcity` vs `allanal`）中 `face=0.53`、`dino=0.62`、`ransac=5~6` 完全粘连，全局向量与 2D 几何均无区分力。
   - `TW-0076`：外部片源因带 `trueanal` 水印/相似床景拿到 `false_ransac=58`。
3. **开放集拒识缺失导致库外视频被“吸引子场次”误吸（`TW-0437`、`TW-0441`）**：
   - 两项库外样本均被误自动归入同一部 `trueanal:d6fa3e9a63919104`（仅因同演员人脸与全局向量较高）。
4. **底库预览图结构严重不均（`data/catalog.sqlite`：24,328 场 / 42,571 张有效图）**：
   - `evilangel`：`20,305` 场中仅 `2,622` 场（**12.9%**）有本地图，其余 `17,683` 场 **0 图**（但全库 `14,880` 场有 `description`，且有完整 `all_actors_json` / `title` / `date`）；
   - `bangbros`：`442` 场共 `444` 张图（几乎**每场仅 1 张封面**）；
   - `pervcity (1594/1595)`、`swallowed (519/519)`、`trueanal (393/393)`、`nympho (338/338)`、`allanal (229/229)`、`analonly (209/209)`：多图覆盖率近 100%（每场 6–14 张），但共享固定摄影棚背景。
5. **合集检测与分段大面积失效 + VLM 显存溢出慢 10 倍**：
   - `results.json` 仅识别出 10 个合集，其中 **9 个 `segments: 0`**（未切出分段，5 个被当单场 `auto_accept`）。
   - `runs/local-vlm-server.log` 实测：`prompt = 3,162 tokens`，`eval = 531 tokens @ 5.41 t/s`（耗时 106.7s），根因是 8 GB VRAM 下 `Qwen3.5-9B Q4_K_M + mmproj` 溢入 WDDM 共享显存导致 10 倍解码悬崖，且输入图片过多、思考链过长。

---

## 2. 核心范式转换：Cross-Moment Same-Scene ReID

本地目录库图片多为**精选封面或标志性剧照**，而推特视频多为**中间段**，绝大多数场景不存在像素级同帧拷贝。因此 V14 将匹配问题从“拷贝检测”升级为**跨时刻同场次重识别（Cross-Moment Same-Scene ReID）**，把证据严格解耦为 **6 个跨时刻不变量**：

1. **双人/多人演员共现（Cast Co-occurrence）**：同时识别女主与对手戏男主/搭档（人脸 + 体型 + 标志性纹身），利用 `catalog.sqlite` 的 `all_actors_json` 联合反查，直接把候选池从 24,000 场压到 1–3 场（并打通 EvilAngel 无图场次）。
2. **体表永久标志（Tattoo / Piercing / Nails / Hair）**：发色/发型、纹身位置与图案、穿孔、美甲色——同场 100% 不变，跨场常变。
3. **服饰与残留配饰（Outfit & Residual Accessories）**：即使中间段主衣物已脱，内衣肩带、丝袜/长袜、高跟鞋、项链/项圈、耳环、手链及散落衣物仍与封面一致。
4. **去人纯背景与 3D 场景道具（Background & Props + 影棚 IDF 降权）**：先抠除前景人物再比对床品/床头板/沙发/墙面/色温，并对厂牌内高频重复的固定摄影棚背景做 IDF 降权。
5. **跨视角前景局部几何（仅作加分与定位，严禁单独一票通过）**：屏蔽四角水印区后，用抗大视角形变的稀疏+稠密匹配验证纹身/饰品/特殊道具局部对应。
6. **元数据与视觉语义交叉核验**：水印厂牌、`title` / `description` 图文对齐、发行日期与画质年代感。

---

## 3. V14 目标端到端架构（显存红线 ≤ 5.8 GB × 极限精度）

### 3.1 硬件与桌面友好铁律
- **硬件**：RTX 4060 Laptop 8 GB VRAM（140W）、16 核 CPU、32 GB RAM、Windows 11。
- **桌面显存红线**：Windows DWM + 浏览器/工作台常驻 ~1.2–1.5 GB。V14 严格采用 **Batch-by-Stage（分阶段批处理串行流转）**，任一时刻 GPU 峰值显存 **≤ 5.8 GB**（留出 **2.2+ GB 桌面余量**），绝不触发 WDDM 共享显存溢出；每阶段跑完释放显存并原子落盘断点。

### 3.2 六阶段端到端流水线

#### Stage 0：离线底库多维解耦索引（增量构建，独立存 `data/visual/v14/`）
对 `catalog.sqlite` 的 42,571 张有效剧照与 24,328 场元数据构建独立索引（峰值 VRAM ~2.8 GB，一次性 ~25–35 分钟，后续增量秒级）：
- **语义分割解耦**：复用本地 `models/segformer-clothes` 与 `models/u2net`（ONNX GPU），为每张剧照生成 `前景衣物/人体掩码` 与 `去人纯背景图`。
- **多路视觉向量（FAISS `IndexFlatIP`，FP16 落盘）**：
  1. `dinov3_bg.faiss`：**`DINOv3-ViT-L/16` (FP16)**（[arXiv:2508.10104](https://arxiv.org/html/2508.10104v1)）提取去人纯背景与局部 Patch 特征；
  2. `siglip2_outfit.faiss` + `siglip2_text.faiss`：**`SigLIP 2 so400m-patch14-384` (FP16)**（[Hugging Face](https://huggingface.co/google/siglip2-so400m-patch14-384)）提取前景服饰/整体语义向量，同时编码全库 24,328 场的 `studio + title + description + cast` 文本向量（打通 17,683 场无图 EvilAngel 召回）；
  3. `sscd_copy.faiss`：**`SSCD-Large`**（[facebookresearch/sscd-copy-detection](https://github.com/facebookresearch/sscd-copy-detection)）+ Score Normalization，用于兜底直接撞中封面/预告片的画面；
  4. `face_cast` 索引：升级复用现有 `InsightFace`（ONNX GPU），同时记录**所有检出人脸（主/配角）**并与 `scene_performers` 关联。
- **影棚陷阱 IDF 表（`studio_bg_idf.json`）**：按厂牌统计每张剧照纯背景向量在同厂牌内的近邻密度（若某背景在同厂牌内与 $\ge 15$ 场余弦相似度 $> 0.82$，标记为 `shared_studio_set`，在线打分时将该背景与背景内点权重衰减 80%）。
- **稀疏几何缓存（`aliked_cache/`）**：离线提取 42,571 张剧照的 **ALIKED (1024 keypoints, FP16)**（[cvg/LightGlue](https://github.com/cvg/lightglue)），分片 memmap/LMDB 存储（约 10–12 GB），并预标记四角水印边界框以便匹配时自动剔除。

#### Stage 1：全量合集两阶段精准分段 + 多视角精选抽帧（峰值 VRAM ~1.2 GB）
详见第 4 节专项规格。普通单场视频也升级抽帧策略：从 6–8 帧扩至 **12–16 帧**（按时间轴覆盖前/中/后段 + 质量与视角多样性 FPS 去重，尽量保留开场穿衣态、清晰正侧脸、全景背景与搭档画面）。

#### Stage 2：6 路解耦高召回（Top-40，宁宽勿漏，峰值 VRAM ~2.5 GB）
单任务（或单分段）的 12–16 帧提取 4 路视觉特征 + 水印 OCR，执行 6 路并行检索与加权 RRF 融合输出 Top-40 候选：
1. **演员/搭档共现查库路**：检出的全部人脸映射演员表，反查 `catalog.sqlite` 共现场次（含无图场次）；
2. **去人纯背景 `DINOv3-L` 路**（乘以 `studio_bg_idf` 权重）；
3. **服饰/头发 `SigLIP 2` 路**；
4. **拷贝指纹 `SSCD-Large` 路**（带 VSC22 Score Normalization）；
5. **元数据/图文对齐路**：水印厂牌过滤 + `SigLIP 2` 图像→简介/标题跨模态检索；
6. **既有外部线索路**：保留 `research` 外部搜索候选作为低权补充（**严禁直接覆盖视觉排序**）。

#### Stage 3：跨视角几何与局部细节精验证（Top-25 → Top-8，峰值 VRAM ~3.5 GB）
1. **Top-25 极速稀疏初筛**：在线提取查询帧 ALIKED 特征，与 Stage 0 缓存的底库特征跑 **`LightGlue` (FP16 + FlashAttention) + `USAC_MAGSAC`**。匹配前强制**剔除四角水印区关键点**，分别统计 `fg_inliers`（人物/纹身/服饰内点）与 `bg_inliers`（纯背景内点，乘以影棚 IDF 权重）。
2. **Top-8 跨大视角稠密流场验证**：时间充裕下，对 Top-8 候选运行 **[RoMa](https://github.com/Parskatt/RoMa) (`560×560 FP16`) 或 `Tiny RoMa`**，捕捉跨机位、大幅旋转/缩放下的衣物蕾丝纹理、纹身图案与场景道具对应，按多帧最大池化聚合得分。

#### Stage 4：可校准融合评分器 + 刚性护栏（纯 CPU）
彻底废除旧版易倒挂的硬编码启发式加分：
- 基于 46 `correct` + 40 `wrong` 黄金集（5 折交叉验证）训练可解释的 **Calibrated Meta-Scorer（Logistic Regression / 浅层 GBDT）**，输入 6 维解耦分、有效前景/背景内点、演员共现标志、水印对齐、`Top1 - Top2 Margin`，输出校准后的后验概率 $P(\text{same\_scene})$。
- **刚性一票否决护栏（Hard Guardrails）**：
  - 双方均有清晰人脸且 `face_sim < 0.38` → **严禁 `auto_accept`**（根治 `TW-0177`）；
  - 仅靠 `bg_inliers` 高但 `fg_inliers < 10` 且无演员共现 → **严禁 `auto_accept`**（根治影棚陷阱）；
  - `Top1 - Top2 Margin` 不足或 `studio_set_trap_risk = True` → 强制送入 Stage 5 VLM 法庭；
  - 仅当多维证据高度一致、零冲突且 Margin 充裕时直接 `auto_accept`（预计直接闭合 35%–45%，其余 45%–60% 全部交给 Stage 5 深度复核，以时间换极限精度）。

#### Stage 5：桌面友好型深度 VLM 证据法庭（峰值 VRAM 严格 ≤ 5.5–5.8 GB）
所有 PyTorch 模型彻底卸载释放显存后，一次性拉起常驻 `llama-server` 批量处理全部灰区任务（0 反复启停、0 显存溢出、桌面全程流畅）：
- **模型选型与参数锁**：
  - **主力模型**：`Qwen3-VL-4B-Instruct-Abliterated (Q8_0)`（权重 ~4.0 GB + `mmproj` ~0.8 GB + 8K KV Cache ≈ **~5.2 GB VRAM**，[HF 模型源](https://huggingface.co/prithivMLmods/Qwen3-VL-4B-Instruct-Unredacted-MAX)）；
  - **疑难升级模型**：`Qwen3-VL-8B-Instruct-Abliterated (IQ4_XS)`（[HF 模型源](https://huggingface.co/wangkanai/qwen3-vl-8b-instruct)）或 `Qwen3.5-9B-Uncensored (IQ4_XS)`（总占 **~5.5–5.8 GB VRAM**，严禁使用会溢出的 `Q4_K_M`）；
  - **强制启动参数**：`-ngl 99 -fa on -c 8192 --cache-type-k q8_0 --cache-type-v q8_0`（关闭冗长 `<think>` 模式，强制 JSON Grammar 输出，解码稳定 **35–60 t/s**）。
- **三步法医级取证协议**：
  1. **高清 4×2 证据拼图（1280×960）**：左 4 帧（最清晰人脸 + 全景背景 + 服饰特写 + 搭档/纹身帧），右 4 帧（候选封面/剧照 + 元数据条 `studio / title / cast / date`）。
  2. **5 维结构化核查表（强制先列证据再判分）**：逐项判定 `performer_face_hair`、`partner_consistency`、`outfit_accessories`、`body_marks`（明确纹身冲突一票否决）、`set_and_lighting`。
  3. **Pairwise 淘汰赛 + 开放集反事实审讯**：Top-1 与 Top-2 咬死时做 A vs B 并排对决；对胜出者执行反事实审讯（明确提示有 30% 概率不在本地片库，主动寻找物理反证），将 `TW-0437`/`TW-0441` 类库外视频精准拦截并归入三维非本库分类。

---

## 4. 合集分段与切割专项改造规格

解决当前 9/10 合集 `segments: 0` 及过切/粘连问题，重构 `scripts/twitter-segment-match.py`：

1. **入口全量镜头扫描（消灭漏检）**：凡时长 $> 20\text{s}$ 的视频，均通过 FFmpeg 解码 `48×27` RGB 帧流送入 **`TransNetV2 (PyTorch CUDA)`**（[transnetv2-pytorch](https://pypi.org/project/transnetv2-pytorch/)，VRAM < 0.5 GB，1 分钟视频 ~1.5s）。检出 $\ge 3$ 个镜头切变即自动进入跨镜头聚类判定是否为合集。
2. **两阶段切分算法**：
   - **Step 1 高召回切变**：`single_frame_pred >= 0.35`（硬切）或 `all_frame_pred >= 0.25`（渐隐/叠化），吸收 $< 0.6\text{s}$ 闪切黑屏，产出原子镜头 $S = \{s_1, \dots, s_m\}$。
   - **Step 2 跨镜头 6 维图聚类合并**：对每镜头取 3 个清晰锚帧的平均特征（去人背景 `DINOv3-L` + `SSCD` + `InsightFace` 人脸集 + 水印 OCR）。允许跨 1–2 个镜头连接（应对 A-B-A 正反打切机位）：
     - **防粘连硬断开（Must-Not-Link）**：水印厂牌不同，或双方清晰人脸最大相似度 `< 0.25` 且纯背景相似度 `< 0.55` → 强制断开。
     - **防过切合并（Must-Link）**：无否决且融合相似度 $\ge 0.66$ → 合并为同一逻辑分段。
3. **分段代表帧精选**：按 $Q(f) = 0.30\cdot\text{Sharpness} + 0.25\cdot\text{FaceScore} + 0.25\cdot\text{ContextEntropy} + 0.20\cdot\text{Lighting}$ 过滤模糊/纯特写帧，再用 `DINOv3` 做 FPS 多样性采样选出 4–6 帧/段。
4. **匹配后验回修**：相邻两段高置信命中同一 `scene_id` → 自动合并；单段内多帧高置信命中两个不同 `scene_id` → 按得分跳变点触发二次回切。

---

## 5. 显存安全预算与预期耗时（桌面全程流畅）

| 阶段 | 峰值 VRAM（桌面余量） | 277 项全量耗时 | 10 项增量耗时 |
| :--- | :--- | :--- | :--- |
| Stage 0（一次性底库索引） | ~2.8 GB（余量 > 5.0 GB） | *一次性 ~25–35 min* | 0 s |
| Stage 1（全量 TransNetV2 + 多视角抽帧） | ~1.2 GB（余量 > 6.5 GB） | ~12–15 min | ~30 s |
| Stage 2 + 3（6 路召回 + LightGlue + Top-8 RoMa） | ~3.5 GB（余量 > 4.5 GB） | ~35–50 min | ~2 min |
| Stage 4（校准评分 + 刚性护栏） | 0 GB（纯 CPU） | < 1 min | < 5 s |
| Stage 5（深度 VLM 证据法庭，覆盖 ~50% 任务） | **5.2–5.8 GB（余量 2.2–2.8 GB）** | ~2–3 h（后台挂机） | ~4–6 min |
| **合计（不含一次性 Stage 0）** | **全程严守 ≤ 5.8 GB** | **~3–4 小时**（仍比 V13.2 快 3–4×） | **~6–9 分钟** |

---

## 6. 新对话分阶段推进跟踪清单（Phase 1 → Phase 3）

建议每次新开对话专注完成 1 个 Phase 或 1–2 个 Ticket，每步均以离线 Benchmark 数据验收：

### Phase 1：离线评测基座 + 止血修复排序倒挂与假自动通过（最高 ROI）
- [x] **P1-T1**：编写只读评测脚本 `scripts/eval_v14_benchmark.py`，加载 `data/twitter-match/labels/*.json`（46 `correct` + 40 `wrong` + 13 `unsure`）与 10 个手工标定的合集边界集 `data/eval/compilations_gt.json`，输出基线报告（`Recall@1/5/20`、`Auto-Accept Precision / Coverage`、`FPR`、合集 `Boundary F1`）。
- [x] **P1-T2**：定位并修复 `TW-0010` / `TW-0155` 排序倒挂根因；引入刚性否决护栏（人脸冲突禁 `auto_accept`、四角水印区屏蔽、纯背景无前景佐证禁 `auto_accept`）。
- [x] **P1-T3**：用 46 正 + 40 负黄金集实现 5 折校准融合器 `scripts/lib/v14_calibrated_scorer.py`。
- **Phase 1 验收门槛（已达标）**：46 条黄金集 `Auto-Accept 误判数` 从 **4/7 条降至 0 条（Precision 100.00% ≥ 98%）**，`Recall@1` 从 **85.00% 升至 90.00%**，`TW-0010`/`TW-0155`/`TW-0177` 恢复 Rank #1；Pytest 135/135 & Node 全量测试门禁验证。

### Phase 2：6 路解耦特征 + 影棚 IDF + 跨视角 LightGlue/RoMa
- [x] **P2-T1**：在 `.venv-vision` 安装兼容依赖（`faiss-cpu`、`lightglue`、`romatch`、`timm`、`lmdb`），验证 Windows CUDA 12 零冲突与峰值 VRAM `< 4.0 GB`（实测 `DINOv3-L` 1.13 GB、`ALIKED+LightGlue` 1.18 GB、`TinyRoMa` 0.20 GB）。
- [x] **P2-T2**：实现 `scripts/build_v14_index.py`（支持 `--resume` 增量、复用 `segformer-clothes`/`u2net` 抠图、提取 `DINOv3-L` / `SigLIP 2` / `ALIKED` LMDB 与 `studio_bg_idf.json`），独立写入 `data/visual/v14/`。
- [x] **P2-T3**：实现 `scripts/lib/v14_retrieval_engine.py` 并接入 `--engine v14`：打通 `catalog.sqlite` 演员共现（含 EvilAngel 无图场次）、影棚 IDF 降权、`ALIKED+LightGlue+MAGSAC` 与 Top-8 `TinyRoMa` 跨视角精验证。
- **Phase 2 验收门槛（代码与实测已达标，待全量底库后台建库）**：黄金集 `Recall@5 = 95.00%`、`Recall@1 = 90.00%`，实测峰值 VRAM **≤ 1.18 GB (< 4.0 GB)**，Pytest 138/138 全绿。

### Phase 3：合集两阶段分段改造 + 桌面友好 VLM 证据法庭 + 8793 闭环接入
- [x] **P3-T1**：在 `.venv-vision` 安装 `transnetv2-pytorch`，实现 `scripts/lib/v14_segmenter.py` 并在 `scripts/twitter-segment-match.py` 接入 `--segmenter legacy|v14` 灰度开关，落地“TransNetV2 切变 → 6 维图聚类 → 质量代表帧 → 匹配后验回修”。
- [x] **P3-T2**：新增 `scripts/lib/v14_vlm_court.py` 并升级 `scripts/lib/local_vlm_server.py`（`VLM_PROFILE=v14`）：强制 ≤ 5.5–5.8 GB VRAM（支持 `Qwen3-VL-4B Q8_0` + `Qwen3-VL-8B/Qwen3.5-9B IQ4_XS`，`-ngl 99 -fa on -c 8192 --cache-type-k q8_0 --cache-type-v q8_0 --reasoning off`），实现 4×2 证据拼图（1280×960）、5 维 Checklist（纹身冲突一票否决）、Pairwise 淘汰与开放集反事实审讯。
- [x] **P3-T3**：双端同步接入 `state/runtime-profile.json` 的 `v14_desktop_safe` 预设（`runtime_profile.py` + `runtime-profile.mjs`）与 8793 任务监视器兼容（待 Stage 0 建库完成后跑通 277 项全量回归与 E2E 门禁）。
- **Phase 3 验收门槛**：21 个合集全量正确识别分段（`Boundary F1 ≥ 0.85`，`segs: 0` 清零）；全量运行期间 `pynvml` 采样峰值 VRAM **≤ 5.8 GB**（桌面档），桌面零卡顿；`needs_review` 显著收敛且 Auto-Accept Precision ≥ 98%。

---

## 7. 2026-12-03 实盘落地现状与新对话交接清单

### 7.1 已完成资产与基线快照（均已合入 `main`，0 云盘写入）
1. **核心代码与提交记录**：
   - `bc428e1`（Phase 1）：`scripts/eval_v14_benchmark.py`、`scripts/lib/v14_calibrated_scorer.py`、`data/eval/compilations_gt.json`、`tests/test_v14_phase1.py`；四角水印硬过滤 + `loftr_auto` 低脸护栏 + `--engine v13|v14` 灰度开关。离线 5 折 OOF 黄金集：**Auto-Accept Precision 71.43% → 100.00%（误判 4 → 0）**、**Recall@1 85.00% → 90.00%**。
   - `4d42745` / `487f6e0` / `8ac15c1` / `a9449bc` / `fe359b1`（Phase 2 + Stage 0 + 显存优化）：`scripts/build_v14_index.py`、`scripts/lib/v14_retrieval_engine.py`、`tests/test_v14_phase2.py`；DINOv3-L 改用 RTX 4060 原生 `torch.bfloat16` 根治 FP16 NaN；多路 FAISS + LMDB 缓存接入 `--engine v14`；抠图/DINOv3/SigLIP2 串行即用即卸，跳过旧版高内存 CPU SIFT。
   - `4984888` / `5dd7ef3` / `44d8e4d` / `12ddc68`（Phase 3 + 8793 双档热切换）：`scripts/lib/v14_segmenter.py`（`--segmenter legacy|v14`）、`scripts/lib/v14_vlm_court.py`、`scripts/lib/local_vlm_server.py`、`scripts/lib/runtime_profile.py`、`scripts/lib/runtime-profile.mjs`、`apps/task-monitor/public/{index.html,app.js}`、`tests/test_v14_phase3.py`。
2. **Stage 0 全量底库（`data/visual/v14/`，100% 完好、零 NaN）**：
   - `dinov3_bg.faiss` / `.fp16.npy` / `_meta.json`：42,571 × 1024（`vit_large_patch16_dinov3.lvd1689m`, BF16, 0 NaN, 峰值 1,161.7 MB）
   - `studio_bg_idf.json`：6,628 个有图场次，检出 **4,754 个固定共享摄影棚**（自动施加 80% 权重衰减）
   - `siglip2_outfit.faiss` / `.fp16.npy` / `_meta.json`：42,571 × 1152（0 NaN, 峰值 2,508.7 MB）
   - `siglip2_text.faiss` / `.fp16.npy` / `_meta.json`：24,328 × 1152（0 NaN，打通 17,683 场无图 EvilAngel 跨模态召回）
   - `aliked_cache/` LMDB：41,967 张预提取 ALIKED 稀疏关键点（峰值 1,581.0 MB）
   - `calibrated_scorer.json`：5 折 GroupKFold 校准融合权重
3. **本机 VLM 模型资产与 8793 双档热切换（已实盘验真）**：
   - `D:\models\vlm\qwen3-vl-4b-abliterated\` 已下载 `Qwen3-VL-4B-Instruct-Unredacted-MAX.Q8_0.gguf` + `mmproj-q8_0.gguf`（432.9 MB）+ `mmproj-f16.gguf`。
   - 8793 工具栏已移除旧 3 档，保留双档一键热切换（当前激活 `v14_desktop_safe`）：
     - **`桌面安全 4B (≤5.8GB)`** (`v14_desktop_safe`)：`Qwen3-VL-4B Q8_0 + mmproj-q8_0`，`-ngl 99 -c 4096 --reasoning off --reasoning-budget 0`，实测全机显存 **5,738 / 8,188 MiB（空闲 2,219 MiB）**。
     - **`闲置满载 35B`** (`v14_idle_max`)：本机已有 `D:\models\vlm\qwen3.6-35b-a3b-heretic`（35B-A3B Q4_K_M），`-c 8192 --reasoning on --reasoning-budget 256`，MoE 专家层走 32 GB RAM，Attention/mmproj 满载 ~7.0–7.5 GB VRAM，以时间换极限精度。
4. **环境与测试基线**：
   - `.venv-vision` 已零冲突安装 `faiss-cpu 1.16.0`、`lmdb 3.0.0`、`lightglue`、`romatch 0.1.2`、`transnetv2-pytorch 1.0.5`。
   - 批处理 `runs/audit-wave3-b1-20261202` 安全暂停状态保持不变；Python（144+）与 Node（573/573）回归测试全绿。

### 7.2 新对话下一步执行顺序（必读）
1. [x] **【首步 5 分钟修复】堵住 `twitter-match-batch.py` 尾部旧版后置晋升漏洞**（已合入 `f0090db`）：
   - 在 `scripts/twitter-match-batch.py` 禁用 `args.engine == "v14"` 下的 `reclassify_confidence` 与 `promote_high_confidence`（`loftr_geometric_inliers_promoted` / `high_confidence_promoted`），并补 `tests/test_v14_phase1.py::test_promote_high_confidence_disabled_under_v14` 验真。
2. [x] **【第二步】接入 `v14_vlm_court.py` 到 `vlm_judge_client.py` 与 `v14_segmenter.py` 到 `twitter-segment-match.py` 主干调用**（已合入 `f0090db`）：
   - `VLM_PROFILE=v14` 自动路由 `_judge_candidates_v14_court`（4×2 证据拼图 + 5 维 Checklist + Pairwise + 30% 开放集反事实审讯）；
   - `--segmenter v14` 驱动 `build_segments_v14`（TransNetV2 切变 + 6 维图聚类 + $Q(f)$/FPS 代表帧精选 + `post_match_repair_segments` 匹配后验回修）；并已补 `tests/test_v14_phase3.py` 集成单测。
   - 8793（`3d1b64d`）与 8790（`0fb8400`、`ccf8d25`）均已同步支持自动感知独立运行中的 `runs/*/batch-state.json`（如 `v14-full-eval`）。
   - 独立批跑暂停/恢复与稳定性加固（`aa60979`、`969aa47`）：修复 `check_pause_flag(run_id=args.run_id)` 与 8790/8793 独立批跑暂停/续跑；`_unload_dino_only()`/`_unload_siglip2_only()` 改用 CPU offload（`.to("cpu")` + `torch.cuda.empty_cache()`）根治逐任务重映射 safetensors 触发 18 GB `MemoryError`；`twitter-match-batch.py` 写入 `.batch.lock` 与 `pid` 且异常处理降级写轻量 `batch-state.json`；8790/8793 对独立 `batch-state.json` 强制做 PID/mtime 存活校验，杜绝进程异常退出后界面误报“运行中”。
3. [ ] **【第三步】277 项全量 V14 回归与最终 E2E 门禁**（`runs/v14-full-eval` 当前 `paused`，已完成 **128/277**，可直接点「继续运行」断点续跑）：
   - 待 `runs/v14-full-eval`（`--engine v14 --out-dir runs/v14-full-eval`）跑完剩余 149 项后，执行合集分段（`scripts/twitter-segment-match.py --run-id v14-full-eval --results runs/v14-full-eval/results.json --segmenter v14 --write`）与 `scripts/eval_v14_benchmark.py --results runs/v14-full-eval/results.json` 验收全量指标达标，再原子发布至 `runs/twitter-match-current/results.json`。
   - 最终跑通全量 `node --test tests/*.test.mjs` 与 `.\.venv-vision\Scripts\python.exe -m pytest tests/ -q`（当前 Pytest 148 passed）。

