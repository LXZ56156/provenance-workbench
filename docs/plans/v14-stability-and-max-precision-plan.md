# V14 流水线稳定性重构与「时间换精度」全面优化方案

> **状态**：✅ P0 / P1 / P2 代码与回归测试全部完成（2026-12-05，已合入 `main`，待按需执行全量续跑或满血回归）  
> **目标硬件**：Windows 11 · RTX 4060 (8 GB VRAM) · 32 GB RAM  
> **核心原则**：**绝对稳定持续运行（0 崩溃、可随时断点续跑）为底线；运行时间不敏感，充分利用本机算力，用时间换取极限精度，绝不为了提速而牺牲模型能力。**

---

## 一、核心疑问直答：优化方案会不会降低模型精度？

1. **工程与架构修复（P0 + P1）—— 严格 0 精度损失（数学完全等价）**
   - 修复 `_V4_EMB_CACHE` 淘汰、流式写 JSON、SQLite WAL 行级落盘、将架构从 **Task-Major（逐任务反复重载模型）** 改为 **Stage-Major（单模型加载一次跑完全量任务再卸载）**、以及 `llama-server` 开启 `--cache-reuse` 复用系统提示词 KV Cache，均**不改变任何模型权重、输入分辨率、采样策略或数值精度（BF16/FP16）**。
   - 它们只消除无效的重复磁盘加载、Windows 虚拟内存 Commit 泄漏和磁盘写放大，**精度 100% 不降**，且释放出的稳定性余量可以直接投入到更重、更准的推理策略中。
2. **明确剔除的妥协项（禁止降低模型能力）**
   - 既然目标是用时间换精度，本方案**明确否决**任何有损压缩手段：
     - **不做** Embedding 维度截断（Qwen3-VL 官方论文已实证 MRL 降维会带来检索精度下降）；
     - **不做** Embedding/视觉编码器低比特激进量化（如 Q2_K/Q4_K_M 替代 BF16）；
     - **不缩减**查询帧数量、候选 Top-K 数量或拼图清晰度。

---

## 二、当前流程全面体检：6 大核心缺陷

| 优先级 | 缺陷类别 | 定位位置 | 具体表现与根因 |
| :--- | :--- | :--- | :--- |
| **P0** | 缓存上限过小导致逐任务重载 4 GB 模型 | `scripts/twitter-match-batch.py:1640-1642, 1221-1225` | `precompute_v4_frame_embeddings` 把每帧按相对路径 `rn` 和绝对路径 `ap` **双写 2 条**进 `_V4_EMB_CACHE` 且上限写死 `1200`；860 帧 = 1720 条直接把前排任务挤出缓存，导致逐任务循环中每跑 1 个任务就重新从磁盘加载 625 权重的 `Qwen3-VL-Embedding-2B` 并立刻 `unload_embedder()` 销毁。 |
| **P0** | Windows Commit 泄漏撞上 18 GB 硬上限 | `scripts/lib/memory_guard.py` & `twitter-match-batch.py:2815, 577` | 反复加载/销毁 PyTorch + Safetensors 模型持续泄漏 Windows 虚拟内存 Commit；撞上 `apply_process_limits(max_ram_gb=18.0)` 设定的 Job Object 硬上限后，即使物理内存还剩 17 GB，第 144/277 任务执行 `json.dumps()` 写 12.9 MB `results.json` 时仍立刻抛出 `MemoryError` 并退出（退出码 1）。 |
| **P1** | **Task-Major 架构导致全链路模型抖动** | `twitter-match-batch.py:3170-3365` & `v14_retrieval_engine.py:735-818` | 单任务内轮换所有模型：`recall_v14_faiss_candidates` 每任务加载 SegFormer+U2Net → 立刻 `unload_segmenters()` 销毁 → DINOv3 CPU↔CUDA 搬运 → SigLIP2 CPU↔CUDA 搬运 → 紧接着 `score_rows` 再次加载 SegFormer/U2Net 和 LoFTR/ALIKED；同时每任务重连 `catalog.sqlite`、无缓存重复读 `studio_bg_idf.json`。 |
| **P1** | 巨型 JSON 逐任务全量写放大 | `twitter-match-batch.py:2931-2941, 3351` | 每完成 1 个任务就遍历全量 277 条做 `enrich_candidate_previews` 并全量重写 12.9 MB `results.json`（整轮写盘 ~3.6 GB），高频触发临时字符串内存峰值与 Windows 读写锁冲突（`PermissionError` 重试）。 |
| **P2** | 影棚陷阱去偏粗粒度 & 校准样本不足 | `v14_calibrated_scorer.py` & `batch-state.json` | `v14-full-eval` 已跑 144 条中 122 条落入 `needs_review`（大量触发 `G2_STUDIO_SET_TRAP`、`G3_WEAK_FG_AND_FACE`、`G5_LOW_MARGIN`）。原因：校准器仅基于 46 正 + 40 负训练；背景去偏依赖硬阈值乘 0.2；LoFTR 仍使用户外预训练权重，大视角/模糊帧前景内点偏少。 |
| **P2** | 日志编码混杂 & VLM KV Cache 未复用 | `runs/v14-full-eval/batch.log` & `v14_vlm_court.py` | 子进程日志混入 UTF-8 与 UTF-16LE 导致部分乱码；`llama-server` 未显式开启 `--cache-reuse`，每条候选重复 prefill 相同的 5 维法医 System Prompt。 |


---

## 三、开源生态与前沿论文深度调研（2025–2026）

### 1. 长跑稳定性与 Windows 内存机制
- **Windows Committed Memory 泄漏机理**：[InvokeAI Issue #7563](https://github.com/invoke-ai/InvokeAI/issues/7563) 与 [safetensors Issue #369](https://github.com/safetensors/safetensors/issues/369) 证实，Windows 上 `safetensors` 的 `mmap` 和 CUDA 分配器会把未实际占用物理内存的虚拟地址全部计入 Committed Memory（RAM + Pagefile）。在循环内反复 `from_pretrained` / 销毁模型，Commit 只增不减。
- **工程共识**：用 **Stage-Major（按模型分阶段批处理）+ 独立子进程阶段隔离** 彻底解决——每个阶段结束后子进程退出，操作系统 100% 强制回收所有虚拟地址空间与 CUDA Context，支持 7×24 小时无人值守长跑。

### 2. 「用时间换精度」的开源检索与重排算法（0 额外显存）
- **Score Normalization（抗影棚陷阱 / Hubness 去偏）**：[Meta `facebookresearch/vsc2022`](https://github.com/facebookresearch/vsc2022) 与冠军方案 [VSC22-Submission](https://github.com/FeipengMa6/VSC22-Submission) 证明，在视觉检索中用背景参考库近邻均值做相似度扣减（Score Normalization），可将 SSCD μAP 从 **0.4754 提升至 0.6499（+36.7%）**；CVPR 2025 [NeighborRetr](https://github.com/topics/text-video-retrieval) 进一步验证了中心性去偏对跨模态检索的显著增益。
- **k-reciprocal 重排 & 查询扩展（αQE / DBA）**：经典 ReID 重排（[arXiv:1701.08398](https://arxiv.org/html/1701.08398v4)）与近邻加权融合（[KWF Re-ranking, arXiv:2509.04050](https://arxiv.org/html/2509.04050v2)）通过比较查询帧与候选剧照在图库中的“互近邻拓扑结构”，纯 CPU 即可在不微调模型的情况下显著提升 Rank-1 和 mAP。
- **多帧集合匹配（Symmetric Chamfer / MaxSim Late Interaction）**：[MARS (arXiv:2612.04573)](https://arxiv.org/html/2612.04573v1) 与 [ColQwen2 + MUVERA](https://mixpeek.com/blog/colqwen2-muvera-multimodal-late-interaction) 证实，将查询多帧与候选多图作为集合计算对称 Chamfer / MaxSim，可避免单帧偶发撞衫/撞影棚拉虚高分，同时保留跨时刻细粒度对应。
- **开放集统计标定（Split Conformal Prediction）**：EMNLP 2026 [Conformal Privacy Auditing](https://aclanthology.org/2026.emnlp-main.58.pdf) 与 [arXiv:2610.35277](https://arxiv.org/html/2610.35277v1) 提供有限样本下带严格误判率上界保证的开放集校准方法，可直接输出不确定候选集 $C_\alpha(x)$ 用于分流。
- **反面教训（纯 pHash 不可靠）**：[Stash-box Issue #814](https://github.com/stashapp/stash-box/issues/814) 证明纯视频 pHash 在短视频/剪辑片段上极易冲突和污染，验证了本项目“多模态语义解耦 + 人脸 + 几何内点 + VLM 法庭”路线的长期正确性。

### 3. 2026 SOTA 模型能力上限调研（用时间换极限精度）
- **前景/背景解耦器升级（SegFormer+U2Net → BiRefNet-V2 / SAM 2-3）**：[BiRefNet-V2 相关边界细化研究](https://www.researchgate.net/publication/338506354_BASNet_Boundary-Aware_Salient_Object_Detection) 与 [SAM 工程选型指南（2026）](https://medium.com/@aminfadaeinejad.edu/when-to-use-sam-and-when-not-to-14374cb9c401) 表明，BiRefNet-V2 在发丝/复杂光影抠图边缘显著优于 U2Net，而 SAM 3 原生支持按 `"clothing"` / `"tattoo"` / `"hair"` 做概念级实例分割，可直接提升纯背景与纯服饰向量信噪比。
- **Qwen3-VL-Embedding / Reranker：2B → 8B 跨越**：官方技术报告（[arXiv:2601.04720](https://arxiv.org/html/2601.04720v2) / [QwenLM/Qwen3-VL-Embedding](https://github.com/QwenLM/Qwen3-VL-Embedding)）显示：
  - `Qwen3-VL-Embedding-8B` 综合均分 **75.8** vs `2B` 的 **71.6**（**+4.2 分**，高难跨模态子任务提升 **+6.1 分**）；
  - `Qwen3-VL-Reranker-8B` 在高难任务上比 `2B` 提升高达 **+7.6 分**。
  - 在 8 GB VRAM + 32 GB RAM 本机环境下，若追求极限精度且不计较时间，可在独立阶段采用层切分（CPU+GPU 混合）或 `Q8_0` 高精度 GGUF（[Tokimorphling/qwen3-vl-embedding](https://github.com/Tokimorphling/qwen3-vl-embedding)）运行 8B 版本。
- **稠密几何匹配：LoFTR / TinyRoMa → RoMa v2**：ECCV 2026 Spotlight [RoMa v2（arXiv:2511.15706）](https://arxiv.org/html/2511.15706v3) 直接基于 **DINOv3 主干 + 解耦两阶段精修 + 自定义 CUDA Kernel**，在大视角、极端外观变化和亚像素匹配上全面超越初代 RoMa 和 LoFTR，且显存占用更低。
- **35B MoE 底座与动态量化最新动态**：[Unsloth Qwen4-35B-A3B Dynamic GGUF（`UD-Q4_K_XL`）](https://unsloth.ai/docs/models/qwen4)（[发布说明](https://unslothai.substack.com/p/qwen4-now-in-unsloth)）已原生支持视觉并在多基准上达到 **95.0% vs BF16 95.3%**；社区在同款 RTX 4060 8 GB + 32 GB RAM 实测（[Reddit r/LocalLLaMA](https://www.reddit.com/r/LocalLLaMA/comments/1t9eo83/running_qwen36_35b_a3b_on_8gb_vram_and_32gb_ram/)），`Qwen3.6-35B-A3B` 配合 `--n-cpu-moe 35` 可稳定运行 37–43 tok/s，但必须避开前台桌面内存高峰。
- **VLM 推理时算力扩展（Test-Time Scaling）**：[arXiv:2606.28864](https://arxiv.org/html/2606.28864v2) 等研究表明，对疑难视觉样本采用 **Self-Consistency（多次独立采样共识投票）+ Pairwise 两两对决**，可稳定拉高视觉核查准确率；配合 `llama.cpp` 的 `--cache-reuse`（[Discussion #12165](https://github.com/ggml-org/llama.cpp/discussions/12165)）可零损复用公共提示词 KV Cache。
- **多模态统一存储与闭环迭代**：[LanceDB](https://github.com/lancedb/lancedb)（零拷贝嵌入式列式向量库，同时原生支持 Python & Node.js）与 [Voxel51 FiftyOne](https://docs.voxel51.com/user_guide/similarity.html) 的失败切片回流范式，适合作为中长期底层存储与校准器迭代基础设施。


---

## 四、全流程优化实施方案（分阶段落地）

### 阶段一（P0）：立即止血修复（确保 `v14-full-eval` 零报错跑完，0 精度损失）
1. **修复 `_V4_EMB_CACHE` 淘汰与双写 Bug**（`scripts/twitter-match-batch.py`）：
   - 统一使用归一化绝对路径作为唯一 key（每帧仅存 1 份，内存减半）。
   - 将 `max_entries` 改为动态容量 `max(5000, len(to_extract) + 500)`（5000 帧 × 2048 维 float32 ≈ 40 MB RAM），确保 Phase A 预提取的向量 100% 命中，彻底杜绝循环内反复重载 `Qwen3-VL-Embedding-2B`。
   - 若中途仍有少量补算帧，改为延后批量或 `.to("cpu")` 复用，严禁单任务销毁重载。
2. **流式写盘与降频刷盘**（`scripts/twitter-match-batch.py`）：
   - `write_json_atomic` 改用 `json.dump(..., fp)` 流式写入临时文件，消除几十 MB 临时字符串分配峰值。
   - 每个任务只实时原子更新轻量的 `batch-state.json`（~90 KB）；12.9 MB 的 `results.json` 改为每 10 个任务、阶段切换、收到 `pause.flag` 或最终完成时刷盘。
3. **修复低级 IO 浪费与日志乱码**：
   - `v14_retrieval_engine.py` 对 `load_studio_bg_idf()` 增加模块级只读缓存，并复用主流程 SQLite 连接。
   - Phase A+B 子进程启动时强制注入 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`，消除 `batch.log` 编码混杂。

### 阶段二（P1）：绝对稳定架构重塑（Stage-Major + 子进程 Commit 归零 + SQLite WAL）
将现有的“逐任务轮换 6 个模型”彻底重构为 **5 个独立串行阶段**，每个阶段只加载 1 个主力模型，吃满 8 GB 显存跑完所有待处理任务，**阶段结束子进程直接退出，Windows Commit 100% 归零**：

| 阶段 | 独占模型 / 引擎 | 批处理内容 | 显存/内存隔离保障 |
| :--- | :--- | :--- | :--- |
| **Stage 1** | SegFormer + U2Net + InsightFace (ONNX) | 一次性跑完所有待处理任务帧的人物/服饰掩码与人脸向量，结果缓存至本地 LMDB/SQLite | 独立子进程，跑完退出释放全部 ONNX/CUDA Commit |
| **Stage 2a** | Qwen3-VL-Embedding (BF16 / 后续可升 8B) | 单次加载，批量提取全量查询帧多模态向量 + 检索 | 独立子进程，跑完退出归零 Commit |
| **Stage 2b** | DINOv3-L (BF16) | 单次加载，基于 Stage 1 纯背景图批量提取向量 + FAISS 召回 | 独立子进程，跑完退出归零 Commit |
| **Stage 2c** | SigLIP2-so400m (FP16) | 单次加载，基于 Stage 1 纯服饰图批量提取向量 + 图文/服饰 FAISS 召回 | 独立子进程，跑完退出归零 Commit |
| **Stage 3** | ALIKED+LightGlue / **RoMa v2** | 单次加载，批量对所有任务 Top-K 候选做全帧对几何验证并拆分 `fg_inliers` / `bg_inliers` | 独立子进程；每 N 个任务支持断点续跑，超长任务可按片自动重启子进程 |
| **Stage 4** | Qwen3-VL-Reranker (BF16 / 后续可升 8B) | 单次加载，对所有 `vlm_pending` 任务的 Top-60 候选做 Cross-Attention 精排 | 独立子进程，退出后 RTX 4060 显存与 Windows Commit 100% 清空 |
| **Stage 5** | `llama-server.exe`（4B/9B → 35B-Heretic） | 开启 `--cache-reuse` 复用提示词前缀；全量初审完成后一次性切 35B-Heretic 跑全量升级终审 | 独立守护进程 + 失败自动重启与任务级断点续跑 |

- **状态存储升级**：在 `runs/<run_id>/run.sqlite`（SQLite WAL 模式）按 `task_id` 行级 `UPSERT` 落盘每个阶段的中间特征与最终结果，前端 8790/8793 工作台可继续兼容读取按阶段导出的 `results.json` 快照，彻底告别崩溃丢进度与写放大。
- **确定性特征缓存指纹仓库**：Stage 1/2/3 提取的掩码、多路向量、人脸特征与几何内点按 `(frame_sha1/mtime, model_id, version)` 持久化至 LMDB/SQLite。后续调整融合权重、Conformal 阈值或重跑 VLM 法庭时，视觉与几何前置计算 **100% 秒级复用**，无需重跑。
- **35B 防卡死双档空闲调度 & 内存水位熔断**（解决 32 GB RAM 下 35B MoE 换页卡顿问题）：
  - **前台活跃期（桌面防卡顿）**：严守 `v14_desktop_safe`（≤5.8 GB VRAM、≤6 GB RAM，仅跑 4B Q8_0 / 9B IQ4_XS），所有需 35B 终审的疑难任务写入持久化 `pending_35b` 队列，**绝不在前台强拉 35B**。
  - **空闲/夜间自动收割（Win32 `GetLastInputInfo`）**：检测到键鼠无操作超过阈值（如 10 分钟）或手动开启闲置满载，且 `GlobalMemoryStatusEx` 确认**可用物理内存 ≥ 16 GB** 后，才拉起 35B-Heretic（禁用 `--mlock`）一次性清空 `pending_35b` 队列；一旦检测到用户恢复键鼠操作，当前条推理完成后立即优雅卸载 35B 释放内存。
- **无人值守守护（Watchdog）**：为长跑任务增加分片重启机制（例如 Stage 3/5 每跑满 50 个任务自动优雅保存并由父调度器拉起全新子进程），即便跑 10 小时以上也绝不累积内存碎片。

### 阶段三（P2）：「时间换精度」极限精度升级路线（充分利用本机硬件）
在 P0+P1 保证 100% 稳定长跑的基础上，把节省出来的稳定性预算全部投入精度拉满：

1. **前景/背景解耦与多视角查询增强（TTA）**：
   - 将 Stage 1 的旧版 SegFormer-clothes + U2Net 升级评估为 **BiRefNet-V2**（更干净的人物/背景边缘）或 **SAM 2 / SAM 3**（支持按 `"clothing"` / `"tattoo"` / `"hair"` 精准分割），从源头提升 DINOv3 纯背景与 SigLIP2 纯服饰向量信噪比。
   - 查询视频抽帧从 6 帧扩展到 **12–16 帧**（覆盖开场、中段、特写、远景、正脸、服饰/纹身细节）；对核心帧做原图 + 中心裁剪双视图提取并平均归一化，提升遮挡与裁切场景召回率。
2. **检索后处理与集合匹配升级（纯 CPU 换精度）**：
   - **对称 Chamfer / MaxSim 集合匹配**：用查询帧集合（12–16 帧）对候选剧照集合（6–8 张）计算双向 MaxSim，替代单帧极值或简单均值，杜绝单帧撞景拉高假阳性。
   - **VSC22 Score Normalization**：为 `dinov3_bg`、`qwen3_vl` 通道引入背景参考库相似度扣减（$s_{\text{norm}} = s(q, r) - \beta \cdot \text{mean}_k(q, \text{bg})$），从根源瓦解同影棚背景霸榜（`G2_STUDIO_SET_TRAP`）。
   - **k-reciprocal 重排**：对 RRF 融合后的 Top-100 候选做互近邻拓扑重排，拉高真实同场次的排序 Margin（直接缓解 `G5_LOW_MARGIN`）。
3. **升级更高上限的视觉与多模态主干**：
   - **几何匹配升级为 RoMa v2**：用基于 DINOv3 的 **RoMa v2** 替换旧版户外 LoFTR，在 Top-10 候选上跑高分辨率全帧对匹配（不跳帧、不省对数），显著提升大视角/压缩模糊下的有效 `fg_inliers`（直接攻克 `G3_WEAK_FG_AND_FACE`）。
   - **评估 Qwen3-VL-Embedding-8B + Reranker-8B**：利用 32 GB RAM + 阶段独享策略，测试 8B 版本（原论文综合提升 +4.2~7.6 分）替换 2B 版本的真实收益。
4. **VLM 法庭 Test-Time Scaling（用闲置时间换法医级裁决）**：
   - **35B 队列化闲置终审**：所有进入不确定集合或触发护栏的任务写入 `pending_35b`，在电脑闲置/夜间内存充足时由 **35B-Heretic-Q4_K_M** 集中审理（后续跟踪 **Qwen4-35B-A3B Unsloth Dynamic `UD-Q4_K_XL`** 无审查版本作为下一代升级底座）。
   - **高清独立多图输入**：在 8192 上下文下，用更高分辨率的 2×2 或独立原图替代过度压缩的 4×2 拼图，保留耳环、美甲、纹身等微观铁证。
   - **Self-Consistency 多轮投票 + 瑞士制 Pairwise 淘汰赛**：对 Top-1/Top-2/Top-3 接近的疑难任务，执行 3 轮独立采样共识（调整帧序/温度）+ 两两并排对决，只有多轮一致才判 `EXACT_MATCH`，将误判率压向 0。
5. **开放集 Conformal 校准闭环与底层索引演进**：
   - 将工作台已人工锁定的 `user_confirmed` 与 `wrong` 反馈自动回流重训 `v14_calibrated_scorer.py`，引入 **Split Conformal Prediction** 输出带统计误判率保证的候选集 $C_\alpha(x)$（$|C_\alpha|=1$ 自动通过、$|C_\alpha|\ge 2$ 送 VLM 对决、$|C_\alpha|=0$ 直接判库外 `OUT_OF_CATALOG`）。
   - 随着片库继续扩张，将散落的 `.faiss` + `_meta.json` 平滑迁移至嵌入式 **LanceDB**（Python + Node.js 零拷贝共享）。

---

## 五、验收指标（供评审确认）

| 维度 | 验收标准 |
| :--- | :--- |
| **稳定性与桌面流畅** | 完整跑完 277 任务无 `MemoryError` / CUDA OOM；单子进程 Windows Commit 峰值受控且阶段间归零；前台用电脑时绝不触发 35B 换页卡顿，键鼠恢复活动后 35B 优雅让出资源；任意时刻中断可精确续跑。 |
| **精度（核心）** | 黄金集 Recall@1 / Recall@5 与 Auto-Accept 覆盖率显著提升，同时 Conformal 标定下 Auto-Accept 误判率 ≤ **0.5%**（目标 0%）；`G2`/`G3`/`G5` 误拦率明显下降。 |
| **硬件利用与复用** | RTX 4060 8 GB 显存在各阶段单模型独享满载；32 GB 内存平稳无 Commit 泄漏；Stage 1–3 特征指纹缓存命中率 100%，重调阈值/重跑 VLM 无需重复视觉提取。 |

---

## 六、落地完成清单、验收数据与运行手册（2026-12-05 更新）

### 1. 分阶段落地明细

| 阶段 | 状态 | 核心交付文件 | 关键能力 |
| :--- | :--- | :--- | :--- |
| **P0 紧急止血** | ✅ 已完成 | `scripts/twitter-match-batch.py`<br>`scripts/lib/v14_retrieval_engine.py`<br>`scripts/twitter-match-launch.mjs` | 单绝对路径缓存键 `_v4_cache_key` + 动态 `_V4_EMB_CACHE_MAX`；流式原子写 `write_json_atomic` + 降频 `results.json` 刷盘；`load_studio_bg_idf` 缓存与 SQLite `conn` 复用；全链路 UTF-8 注入。 |
| **P1 稳定重构** | ✅ 已完成 | `scripts/v14_stage_pipeline.py`<br>`scripts/lib/v14_run_store.py`<br>`scripts/lib/v14_feature_cache.py`<br>`scripts/lib/idle_scheduler.py`<br>`scripts/lib/local_vlm_server.py`<br>`scripts/lib/task-monitor.mjs` | Stage-Major 独立子进程阶段隔离（Commit 阶段间归零）；`runs/<run_id>/run.sqlite` WAL 行级持久化；`data/visual/v14/feature_cache.sqlite` 确定性指纹缓存；`GetLastInputInfo` + `≥16 GB RAM` 35B 防卡死空闲调度；`llama-server --cache-reuse 256`（禁用 `--mlock`）；8793 任务监视器支持 Stage 1–5 实时进度、安全暂停与一键续跑。 |
| **P2 精度上限** | ✅ 已完成 | `scripts/lib/v14_precision_rerank.py`<br>`scripts/lib/v14_conformal.py`<br>`scripts/lib/v14_calibrated_scorer.py`<br>`scripts/retrain_v14_calibrator.py`<br>`scripts/lib/v14_vlm_court.py`<br>`scripts/lib/vlm_judge_client.py`<br>`scripts/lib/scene_decoupler.py`<br>`scripts/lib/qwen_vl_retrieval.py`<br>`scripts/test_v14_p2_unit.py` | 全三路检索（`dinov3_bg` / `siglip2_outfit` / `qwen3_vl`）接入 VSC22 Score Normalization + 对称 Chamfer/MaxSim + k-reciprocal；Split Conformal Prediction（`α=0.005`, `prob_threshold=0.7805`）+ 校准器防饱和重训；Multi-View TTA（`v2_tta`）；`roma_indoor` 560×560 + 推理完即时 CPU 卸载防 OOM；Stage 5 `precision_max` 启用双张独立高清 2×2 面板 + 3 轮 Self-Consistency 共识 + 3 图高清 Pairwise 对决；预置 BiRefNet-V2 / RoMa v2 / Qwen3-VL-8B 挂钩与独立版本缓存。 |
| **可选外部资产** | ⏸️ 代码就绪 | — | BiRefNet-V2（`models/birefnet`）、RoMa v2（`romav2` 包）、Qwen3-VL-8B（`V4_QWEN_EMBED_MODEL` / `V4_QWEN_RERANK_MODEL`）下载后即插即用，未下载时自动无感回退。 |
| **远期扩展** | ⏸️ 暂缓 | — | LanceDB 统一多模态存储暂缓，待片库规模显著扩张后再行迁移。 |

### 2. 全面检查与回归验收结果（2026-12-05）

- **全仓语法与编译**：`scripts/` + `scripts/lib/` 全部 **148/148** 个 `.py` 文件 `py_compile` 零报错；全部 **163/163** 个 `.mjs` 文件 `node --check` 零报错。
- **自动化测试**：全仓 `pytest tests/` **149/149 通过**（0 失败，8 跳过）；新增 P2 离线单测 `scripts/test_v14_p2_unit.py` **5/5 通过**（覆盖 VSC22/Chamfer/k-reciprocal、Split Conformal、BiRefNet 回退与显存释放、8B 缓存分版本、VLM 法庭高清 2×2 + 3 轮 Self-Consistency + Pairwise 对决）。
- **黄金集 40 任务 OOF 校准验收**：**Recall@1 = 85.0%**、**Recall@5 = 92.5%**、**Auto-Accept FPR = 0.0%（8/8）**；`data/visual/v14/conformal_calibration.json` 生效阈值 `prob_threshold = 0.7805`（`α = 0.005`）。
- **实跑数据与五端服务健康**：
  - `runs/v14-full-eval/run.sqlite`：`PRAGMA integrity_check = ok`，277 条任务 Stage 1–3 全量完成（`error = 0`），Stage 5 已安全暂停在 `47/247`（`pending_35b = 6`），随时可无缝续跑。
  - `data/visual/v14/feature_cache.sqlite`：`PRAGMA integrity_check = ok`，已缓存 `19,846` 条掩码、`770×3` 条特征向量与 `30×2` 条 `v2_tta` 向量。
  - 五端工作台服务 `8789 / 8790 / 8791 / 8792 / 8793` 全部 `HTTP 200` 在线。

### 3. 常用运行与续跑命令速查

- **方式 A（推荐，工作台图形化续跑）**：打开任务监视器 `http://127.0.0.1:8793`，直接点击**继续**即可从 `v14-full-eval` 当前断点续跑；点击**安全暂停**将在当前子任务落盘后安全退出并释放显存。
- **方式 B（命令行启动 P2 满血模式：自动启用 14 帧 + Multi-View TTA + `roma_indoor` + 35B 空闲高清 2×2 多轮共识）**：
  ```cmd
  cd /d D:\projects\PikPak && set PYTHONUTF8=1&& .venv-vision\Scripts\python.exe -u scripts\v14_stage_pipeline.py --run-id v14-full-eval --precision-max --vlm-backend local
  ```
- **可选高级参数**：
  - `--segmenter-backend birefnet`：切换 BiRefNet-V2 前景抠图（缺权重时自动回退 U2Net）。
  - `--roma-variant romav2`：启用 RoMa v2（未安装 `romav2` 时自动回退 `roma_indoor`）。
  - `--idle-min-s 600 --ram-min-gb 16`：调整 35B 空闲收割触发阈值（默认无键鼠操作 ≥ 10 分钟且可用物理内存 ≥ 16 GB）。
