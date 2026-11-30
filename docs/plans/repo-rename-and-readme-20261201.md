# 仓库命名与 README 重构（2026-12-01）

- **目标**：GitHub 仓库由 `PikPak` 改名为 `provenance-workbench`；`README.md` 从「工作入口索引」改为「项目定位 + 快速开始」；长入口表并入 `docs/INDEX.md`。
- **约束**：本地目录 `D:\projects\PikPak` 不改名（11 个文件引用该绝对路径）；项目内「PikPak」仍指云盘服务与「PikPak 网盘管家」应用名，不重命名术语。
- **范围**：仅文档与 GitHub 仓库元数据；不改脚本、配置、启动器。

## 固定步骤

1. `gh repo edit LXZ56156/PikPak --name provenance-workbench --description "..."`，并把本地 remote 更新为 `git@github.com:LXZ56156/provenance-workbench.git`。
2. 重写 `README.md`：定位 / 职责 / 三应用 / 数据流 / 快速开始 / 目录 / 常用命令 / 文档导航 / 运行原则 / 历史规划。
3. 把 README 原「按工作选择入口」长表并入 `docs/INDEX.md`（云盘批量整理、升级、清理命令补进「云盘实查与整理归档」行）。
4. 校验 README/INDEX 相对链接全部存在；提交并推送。

## 验收标准

- README 首屏 30 秒内能回答：项目是什么、有哪三个应用、怎么启动。
- README 与 `docs/INDEX.md` 的相对链接 0 失效。
- 所有启动脚本与命令不变；`node scripts/workflow.mjs status` 正常运行。
- GitHub 新 URL 可访问，旧 URL 自动 301 重定向。

## 进度

- [x] 步骤 1：GitHub 改名 + remote —— `github.com/LXZ56156/provenance-workbench`（PRIVATE），description 已设置；`gh repo edit --name` 不支持，改用 `gh repo rename`。
- [x] 步骤 2：重写 README —— 十节结构完成。
- [x] 步骤 3：入口表并入 INDEX —— README 长表并入 Section 1/2，云盘批量命令补入「云盘实查、整理与批量操作」行。
- [x] 步骤 4：链接校验 + 提交推送 —— README/INDEX 共 79 条相对链接全部有效；`node scripts/workflow.mjs status` 正常。

## 未完成项

无

## 下一步

无。后续维护 README/INDEX 时保持相对链接校验。
