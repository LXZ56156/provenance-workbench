# 视觉精确匹配 v2 — 运行手册

所有命令在项目根目录运行，使用 `.venv-vision`；默认 0 云盘写入。

## 0. 一键全链路

```bash
# 固定门 → face → precision → site 回收 → OCR 名称 → catalog hint → 读图 sheet
.venv-vision/Scripts/python.exe scripts/visual-match-auto-chain.py \
  --run-id 20261026 --threshold 2.0 --margin 0.02
```

产物统一写入 `runs/visual-chain-<runId>/`，最后生成 `chain-summary.json`。任一步失败即停止；`--dry-run` 只打印命令。

## 1. 评测基准

```bash
.venv-vision/Scripts/python.exe scripts/visual-match-benchmark.py \
  --out data/eval/visual-match-benchmark-v1.1.json

# 冻结候选集，只刷新图库（推荐用于对比扩展前后）
.venv-vision/Scripts/python.exe scripts/visual-match-benchmark.py \
  --reuse-candidates data/eval/visual-match-benchmark-v1.1.json \
  --out data/eval/visual-match-benchmark-v1.2-frozen.json
```

## 2. 端到端自动流水线（固定 scorer）

```bash
# 在 100 个 Mike 任务上跑固定 outfit + 近 tie 几何
# 评测用 1.2/0.02；open-world 生产建议 2.0/0.02（更保守）
.venv-vision/Scripts/python.exe scripts/visual-match-auto.py \
  --scorer fixed --threshold 1.2 --margin 0.02 \
  --out runs/visual-auto-20261026/decisions-all-fixed.json

# 生产保守门（最终 100 任务运行）
.venv-vision/Scripts/python.exe scripts/visual-match-auto.py \
  --scorer fixed --threshold 2.0 --margin 0.02 \
  --out runs/visual-auto-20261026/decisions-all-final.json

# 直接对自动接受项做精度 veto（watermark 品牌组、人脸、演员、outfit）
.venv-vision/Scripts/python.exe scripts/auto-face-veto.py \
  --decisions runs/visual-auto-20261026/decisions-all-fixed.json \
  --out runs/visual-auto-20261026/face-cosines-81.json

.venv-vision/Scripts/python.exe scripts/auto-precision-filter.py \
  --decisions runs/visual-auto-20261026/decisions-all-fixed.json \
  --face-cosines runs/visual-auto-20261026/face-cosines-81.json \
  --out runs/visual-auto-20261026/decisions-all-precision81.json
```

## 2b. 站点感知回收（生产建议）

固定门 + face 余弦之后运行；硬 site/brand veto 会把分发商水印和站群复用误判为错配，这一步做同站点全池校正并回收。

```bash
# 先对 fixed-gate 的 auto_accept 计算 face cosine
.venv-vision/Scripts/python.exe scripts/auto-face-veto.py \
  --decisions runs/visual-auto-20261026/decisions-all-final.json \
  --out runs/visual-auto-20261026/face-cosines-final.json

# precision filter 提供 target watermark / expected studios
.venv-vision/Scripts/python.exe scripts/auto-precision-filter.py \
  --decisions runs/visual-auto-20261026/decisions-all-final.json \
  --face-cosines runs/visual-auto-20261026/face-cosines-final.json \
  --out runs/visual-auto-20261026/decisions-all-final-precision2.json \
  --report runs/visual-auto-20261026/precision-filter-final2.json

# 站点感知回收（默认 threshold 2.0 / outfit 0.5 / site face 0.35 / correction face 0.4）
.venv-vision/Scripts/python.exe scripts/auto-site-fallback.py \
  --decisions runs/visual-auto-20261026/decisions-all-final.json \
  --precision-report runs/visual-auto-20261026/precision-filter-final2.json \
  --face-cosines runs/visual-auto-20261026/face-cosines-final.json \
  --out runs/visual-auto-20261026/decisions-all-recovered.json \
  --report runs/visual-auto-20261026/site-recovery.json
```

读图材料：

```bash
.venv-vision/Scripts/python.exe scripts/auto-decision-sheets.py \
  --decisions runs/visual-auto-20261026/decisions-all-recovered.json \
  --out-dir runs/visual-auto-20261026/sheets-recovered
```

## 2c. OCR 名称回收

目标帧上的演员名 overlay 比 Twitter 文本可靠；仅对非 accept 任务运行。

```bash
.venv-vision/Scripts/python.exe scripts/auto-ocr-name-recovery.py \
  --decisions runs/visual-auto-20261026/decisions-all-recovered.json \
  --precision-report runs/visual-auto-20261026/precision-filter-final2.json \
  --out runs/visual-auto-20261026/decisions-all-ocr-recovered.json \
  --report runs/visual-auto-20261026/ocr-name-recovery.json
```

默认门槛：OCR score ≥0.65、`fixed_score ≥2.0`、`max_outfit ≥0.5`、face cosine ≥0.4、与第二名 margin ≥0.02。输出读图：

```bash
.venv-vision/Scripts/python.exe scripts/auto-decision-sheets.py \
  --decisions runs/visual-auto-20261026/decisions-all-ocr-recovered.json \
  --out-dir runs/visual-auto-20261026/sheets-ocr
```

## 2d. Catalog hint 召回

对剩余任务用目标水印 studio + actor hints 直接查 catalog，不局限原 50 候选池；默认要求 `fixed_score ≥2.0`、`max_outfit ≥0.5`、face ≥0.4、与第二名 margin ≥0.02。

```bash
.venv-vision/Scripts/python.exe scripts/auto-catalog-hint-recovery.py \
  --decisions runs/visual-auto-20261026/decisions-all-ocr-recovered.json \
  --precision-report runs/visual-auto-20261026/precision-filter-final2.json \
  --out runs/visual-auto-20261026/decisions-all-final-recovered.json \
  --report runs/visual-auto-20261026/catalog-hint-recovery.json
```

## 2e. 视觉演员识别回收

先建各 studio 的人脸索引，再用目标帧人脸识别演员并检索其场次（对错误的 Twitter 文本 hints 免疫）。

```bash
# 建索引（可重复运行；已存在的 studio 会跳过）
.venv-vision/Scripts/python.exe scripts/build-face-actor-index.py

# 识别 + 检索 + outfit/face/margin 校验
.venv-vision/Scripts/python.exe scripts/auto-face-actor-recovery.py \
  --decisions runs/visual-auto-20261026/decisions-all-lead-recovered.json \
  --out runs/visual-auto-20261026/decisions-all-face-recovered2.json \
  --report runs/visual-auto-20261026/face-actor-recovery2.json \
  --skip-reasons visual_review_rejected
```

默认门槛：识别 cosine ≥0.45、`fixed_score ≥2.0`、`max_outfit ≥0.5`、候选 face ≥0.45、与第二名 margin ≥0.03；强 lead 不匹配则 abstain。索引重建时用 `--min-preview-width 160` 跳过 100×56 storyboard 格。

## 2f. 已验证 lead 回收

只接受 `data/mike/lead-verification-2026-10-25.json` 中 `exact_visual_confirmed` / `exact_visual_confirmed_public_mirror` 的 lead；official scene 需 score ≥2.0、outfit ≥0.5、SIFT ≥8 或 face ≥0.4；public mirror 需 SIFT ≥20、dino ≥0.44、outfit ≥0.57。

```bash
.venv-vision/Scripts/python.exe scripts/auto-lead-scene-recovery.py \
  --decisions runs/visual-auto-20261026/decisions-all-face-reviewed.json \
  --out runs/visual-auto-20261026/decisions-all-lead-recovered.json \
  --report runs/visual-auto-20261026/lead-scene-recovery.json
```

## 2g. 高清官方预览扩展

sprite storyboard 只有 100×56，无法做人脸；对候选场景补一张最高分辨率公开官方预览，再重建对应 studio 的人脸索引：

```bash
# 场景 ID 清单（每行一个）
node scripts/expand-official-previews.mjs \
  --scene-ids-file scratch/official-preview-highvalue-ids.txt \
  --concurrency 4 \
  --out runs/visual-auto-20261026/official-preview-expand.json

# 先备份旧索引，再重建（脚本遇到已有 npz 会跳过）
mv data/face-index/evilangel.npz scratch/face-index-evilangel-before-20261026.npz
.venv-vision/Scripts/python.exe scripts/build-face-actor-index.py \
  --studios evilangel --min-preview-width 160
```

## 2h. 最终自动证据收敛（0 干预）

对 `visual_review_accepted` 的 6 项逐项检查是否已有确定性规则携带同一 scene：上游 OCR 名称、站点 fallback、高置信人脸（face ≥0.65 + 高置信演员 hint + score/outfit 门槛）、无帧内人脸的 hint-scene（score ≥3.0、outfit ≥0.7、DINO max ≥0.55、≥9 previews、scene 演员命中高置信 hint）。通过者改为自动原因；不通过者降为 abstain，并保留 `verified_scene` 供审计。

```bash
.venv-vision/Scripts/python.exe scripts/auto-visual-evidence-consolidate.py \
  --decisions runs/visual-auto-20261026/decisions-all-visual-reviewed.json \
  --features scratch/six-full-features.json \
  --out runs/visual-auto-20261026/decisions-all-auto-final.json \
  --report runs/visual-auto-20261026/auto-evidence-consolidate.json
```

无帧内人脸的 hint-scene 规则可独立盲跑：

```bash
.venv-vision/Scripts/python.exe scratch/recover-no-face-hints.py \
  --out scratch/no-face-hint-all.json \
  --report scratch/no-face-hint-all-report.json
```

剩余 abstain 的演员 hint 场景排序（只产出 lead，不自动接受）：

```bash
.venv-vision/Scripts/python.exe scratch/rank-performer-scenes.py \
  --tasks TW-0455,TW-0468,TW-0415,TW-0263,TW-0209 \
  --out scratch/performer-ranking-batch1.json
```

2026-10-26 结果：67 auto / 32 abstain / 1 pool_incomplete / 0 blocked；覆盖率 67%，67/67 读图核验，0 逐项干预。TW-0007/TW-0406 由 `reports/` 旧帧恢复；TW-0455/0468/0415/0263/0209 由高置信演员 hint + catalog 场景 + 视觉精确匹配恢复（score 2.44–3.35、outfit 0.53–0.76、DINO 0.56–0.68）；TW-0297 因无安全自动证据降为 abstain。

## 3. 人工读图复核材料

```bash
.venv-vision/Scripts/python.exe scripts/auto-decision-sheets.py \
  --decisions runs/visual-auto-20261026/decisions-all-precision81.json \
  --out-dir runs/visual-auto-20261026/sheets-precision81
```

每张 sheet 上排为目标帧、下排为候选场景预览；文件名即任务 ID。对指定 task→scene 做候选复核可用 `scratch/build-candidate-sheets.py --pairs <json>`。

## 4. 图库扩展

```bash
# TrueAnal 家族
.venv-vision/Scripts/python.exe scripts/expand-mj-galleries.py \
  --studio pervcity --candidates data/mike/candidates.json --per-scene 10

# EvilAngel 官方 trailer scrubber（公开 Algolia 场景记录）
.venv-vision/Scripts/python.exe scripts/expand-evilangel-scrubbers.py
```

## 5. 测试

```bash
.venv-vision/Scripts/python.exe -m pytest tests -q
```

## 6. My Twitter 未匹配批量 + 工作台（双击）

双击桌面 `My Twitter 视觉匹配工作台.lnk`（目标为仓库根目录 `双击启动视觉匹配工作台.cmd`），或在项目根目录运行：

```bash
node scripts/twitter-match-launch.mjs --run-id twitter-match-current --port 8790
```

启动器会：

- 发现所有 `status` 不是 `complete`/`archived`、且成员路径不含 `-TwitterClip-` 的 `TW-*` 任务（当前 268 个）。
- 100 任务批次直接复用 `decisions-all-auto-final.json`，不重新评分；批次外任务按 `research/items/<ID>/candidates.json` → catalog URL 映射，并合并 `pipeline.json` 的 `performers` 查 catalog 生成候选。
- 批次外任务只产生待复核候选，固定 outfit 分数不会单独触发 `auto_accept`；无帧/无候选直接写入阻断原因。
- 工作台左侧逐项显示阶段：排队、检查帧、加载候选、视觉评分、自动通过、待复核、无安全结论、缺帧、无可用候选、错误。
- 复核结论写 `data/twitter-match/labels/<ID>.json`（`correct`=确认，`wrong`=否决），0 云盘写入、0 归档审批。

当前 `twitter-match-current` 结果：268 个未匹配任务 → **67 auto_accept / 43 needs_review / 4 abstain / 145 blocked_no_frames / 9 blocked_no_candidates / 0 error**。批次外任务只到待复核，不自动接受。

仅启动工作台、不跑批次：

```bash
node scripts/twitter-match-workbench.mjs --run-id twitter-match-current --port 8790
```

批次可断点续跑；重跑会跳过已完成项，只处理新增任务或上次失败项。强制重算：

```bash
node scripts/twitter-match-launch.mjs --run-id twitter-match-current --force
```

## 6b. 自适应重跑与主动机会挖掘 (2026-11-13)

```bash
# 扫描未归档任务库，输出具备突破机会的高潜力可重跑任务清单（0 云盘写入）
node scripts/mine-rerun-opportunities.mjs

# 自动扫描并直接分发前 N 个高潜力任务执行定向重跑
node scripts/mine-rerun-opportunities.mjs --limit 5 --apply

# 在全流程主流水线入口中直接开启机会自动挖掘定向重跑
node scripts/twitter-workbench-run.mjs --mine-reruns --limit 5
```

排障：

- 双击后无窗口：在项目根目录运行 `node scripts/twitter-match-launch.mjs` 查看控制台错误；`.cmd` 必须是 CRLF 换行。
- 8790 已被占用：如果占用者已经是本工作台，启动器只打开现有页面；若是其他程序，改用其他临时端口（不要用 8791，它保留给 **Mike 片库检索**）。
- 浏览器优先使用 Edge；找不到 Edge 时回退到系统默认浏览器。
- 关闭启动器命令行窗口会停止工作台服务；批次可下次续跑。

产物统一列在第 7 节。

## 7. 产物定位

| 产物 | 路径 |
|---|---|
| benchmark v1.1 / frozen v1.2 | `data/eval/visual-match-benchmark-v1.1.json`、`-v1.2-frozen.json` |
| 固定 scorer 端到端评测 | `runs/visual-auto-20261026/benchmark-v12-frozen-geo.json` |
| 100 任务决策 | `runs/visual-auto-20261026/decisions-all-fixed.json` |
| 精度过滤后决策 | `runs/visual-auto-20261026/decisions-all-precision81.json` |
| 站点感知回收决策 / 报告 | `runs/visual-auto-20261026/decisions-all-recovered.json`、`site-recovery.json` |
| 回收读图 sheet | `runs/visual-auto-20261026/sheets-recovered/` |
| OCR 名称回收决策 / 报告 / sheet | `runs/visual-auto-20261026/decisions-all-ocr-recovered.json`、`ocr-name-recovery.json`、`sheets-ocr/` |
| Catalog hint 召回决策 / 报告 / sheet | `runs/visual-auto-20261026/decisions-all-final-recovered.json`、`catalog-hint-recovery.json`、`sheets-catalog/` |
| 人脸演员识别决策 / 报告 | `runs/visual-auto-20261026/decisions-all-face-recovered2.json`、`face-actor-recovery2.json` |
| Lead 回收决策 / 报告 | `runs/visual-auto-20261026/decisions-all-lead-recovered.json`、`lead-scene-recovery.json` |
| 官方高清预览扩展报告 | `runs/visual-auto-20261026/official-preview-expand.json` |
| 场次级复核决策 / 复核清单 | `runs/visual-auto-20261026/decisions-all-visual-reviewed.json`、`visual-review-20261026.json` |
| 最终 0 干预决策 / 证据报告 | `runs/visual-auto-20261026/decisions-all-auto-final.json`、`auto-evidence-consolidate.json` |
| 新正样本 / contact sheets | `runs/visual-auto-20261026/new-label-verified.json`、`new-label-sheets/` |
| no-face hint 全量审计 | `scratch/no-face-hint-all.json`、`scratch/no-face-hint-all-report.json` |
| 演员 hint 场景排序 / sheets | `scratch/performer-ranking-batch1.json`、`sheets-tw0455-0415/`、`sheets-tw0468b/`、`sheets-tw0263/`、`sheets-tw0209/` |
| reports 旧帧恢复 | `runs/visual-auto-20261026/extra-frames/frames/`、`sheets-extra/` |
| 一键链路产物 | `runs/visual-chain-<runId>/`（`chain-summary.json` + 各阶段决策/报告/sheet） |
| My Twitter 批次状态 / 进度 | `runs/twitter-match-current/batch-state.json` |
| 工作台结果（目标帧/候选/阶段） | `runs/twitter-match-current/results.json` |
| 批次日志 | `runs/twitter-match-current/batch.log` |
| 本地复核标签 | `data/twitter-match/labels/<ID>.json` |
| 双击启动器 / 桌面快捷方式 | `双击启动视觉匹配工作台.cmd`、桌面 `My Twitter 视觉匹配工作台.lnk` |
| 人脸索引 / 演员识别回收 | `data/face-index/<studio>.npz`、`decisions-all-face-recovered.json`、`face-actor-recovery.json` |
| 增量重跑机会挖掘报告 | `runs/rerun-opportunities.json` |
| 读图 sheet | `runs/visual-auto-20261026/sheets-precision81/` |
| 当前状态与指标 | [status/my-twitter.md](../status/my-twitter.md) |
