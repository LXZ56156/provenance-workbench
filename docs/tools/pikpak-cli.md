# PikPak CLI 接入

官方入口：[PikPak CLI](https://pikpakdrive.com/en-US/cli)。本机 v0.5.3，安装路径 `C:\Users\LIZIXUAN\.pikpak\pikpak.exe`，用户 PATH 已加入此目录；既有终端可能需要重开。官方发布 SHA-256 校验通过。官方操作 skill 安装在 `D:\Relocated\LIZIXUAN\Codex\skills\pikpak-cli\SKILL.md`。

用户已选择后续云盘操作统一使用官方 CLI，并主动开启 `files:manage`、`cloud_download`、`share`、`invite`、`account` 权限。当前返回权限没有 `files:purge`。凭据由 CLI 保存到用户目录，不导入项目；CLI 诊断日志与自动更新提示在本地适配器进程中禁用。来源研究沿用公开文字与 Lens/Yandex 流程，不播放或保存完整媒体。

## 已验证与边界

| 能力 | 状态与用途 |
|---|---|
| 版本、结构化输出、OAuth 登录 | 本机通过；当前授权范围见上文 |
| `ls --raw` 完整分页 | 真实分页与断点复用证据见本轮 summary |
| `get ID --raw` | 一项与现有连接器交叉核对，ID/父目录/SHA-1/大小/时长/尺寸一致 |
| mkdir、rename、目录间 mv、可恢复 rm | 三个空测试目录真实验收，11 次成功变更及逐步回读，测试目录均进回收站，原根目录 29 项恢复 |
| 归档事务 | rename/move 接入当前元数据预检、任务成员/SHA、版本/租约/阶段、intent、幂等和恢复；合同测试通过，真实既有媒体归档未执行 |
| 移回云盘根目录 | v0.5.3 `pikpak mv --help` 明确支持空目标 ID 返回根目录。归档适配器现允许此目标及根目录逆操作；尚未对用户媒体执行根目录往返测试，真实归档仍须通过当前事务预检、写后回读和恢复记录 |
| 上传 | 2026-10-18 自生成无人物两秒测试片已上传并核对云端身份/大小；测试目录已可恢复删除且根目录完整回读确认移除。用户文件未用于写测试 |
| 批量复制、任务监视、本地 MCP | CLI help/官方 skill 提供；未执行 |
| 搜索、回收站恢复 | 本版本没有入口；查文件须遍历目录，恢复按既有恢复流程 |
| 来源研究、Lens/Yandex | 沿用文字证据与 Edge 流程；CLI 不替代这些环节 |

v0.5.2 的根移动失败曾定位到内嵌 `pikpak-sdk v0.2.5` 的目标 ID 校验（见 [只读二进制定位证据](../../runs/pikpak-root-move-diagnosis-20261014/SUMMARY.md)）。本机已升级到 v0.5.3，当前 CLI 帮助支持空目标 ID；本次更新后尚未进行单独的根目录往返写测试。

CLI 与连接器的核心元数据能力重叠。新增价值是本地批处理与结果落盘：减少一页一轮对话，不把原始大 JSON 送入模型。递归读取的小样本性能已实测，整个来源研究流程的提速仍未验证；双方没有减少列表请求次数。

两轮顺序交叉对照读取同一个四层子树，均为 6 目录、6 页、29 项，ID/父目录/名称/SHA/字节数/视频元数据一致。CLI 递归读取平均 3.41 秒，MCP 平均 16.82 秒；计入 CLI 启动及终端工具调度后平均 4.80 秒，仍快约 3.5 倍。按内部读取耗时约快 4.9 倍。MCP 也在单次工具调用内完成递归，不插入逐目录模型回合。该结果只代表小样本，不能直接外推全盘；两种计时边界见 [原始对照记录](../../runs/pikpak-cli-benchmark-20261014/summary.json)。日常仍用 CLI，MCP 仅在用户明确要求的这次性能测试中作为对照。

## 原始数据合同

根目录 ID 是空字符串。`ls --raw -l 500` 仍只读一页，直到 `next_page_token` 为空才完整。ID 区分大小写。原始 `size` 是字节数字字符串，时间是 RFC3339，kind 为 `drive#file`/`drive#folder`。视频时长和尺寸在 `params` 中，默认展示值不能替代这些字段。

2026-10-18 自生成上传夹具实测：云端 `hash` 与本地字节 SHA-1 不同，二者须分别保存；当前任务身份仍核对 CLI 返回的云端 hash，不把本地摘要直接代入。该新上传视频的 `params` 尚未提供时长/尺寸，生产备帧入口正确停止；独立受限通路用夹具已知参数通过精确单字节 206 并生成三张 PNG。该测试不证明未知用户文件可跳过元数据检查，详见 [受控实测](../../runs/image-search-batch-20261018/coordinator/cloud-frame-validation.json)。

原始返回还包括签名媒体和缩略图 URL，不能直接写日志或落盘。本地盘点器仅保存白名单元数据，丢弃 `medias`、所有链接及 `params.url`；需要公开来源链接时另行在内存解析，核对其性质后保存为单项证据。读取覆盖仅包含服务返回的非回收站、已处理条目，不代表垃圾箱或处理中任务。

## 可恢复盘点

```powershell
node scripts/pikpak-scan.mjs --run runs/<新runId>/root --limit 500 --max-pages 20
node scripts/pikpak-scan.mjs --run runs/<新runId>/scope --parent <folderID> --recursive --max-pages 20
node scripts/pikpak-scan.mjs --run runs/<新runId>/root --recursive --compact --max-pages 2000
node scripts/pikpak-reconcile.mjs --scan runs/<新runId>/root
node scripts/pikpak-reconcile.mjs --scan runs/<新runId>/root --apply
```

同参数、同 run 续跑未完成前沿；已保存目录不会自动重新查云盘。要取得新的当前事实，使用新 run。每目录记录读取起止 UTC、游标、页引用和 complete；预算耗尽返回未完成，失败不伪称覆盖完成。页文件先保存，checkpoint 再原子替换；两步间中断时复用相同 parent/token 的已保存页。扫描独占 run 锁，未知或活跃锁需核实，不能直接删锁。

递归默认跳过 `iPhone`、`种子`、`Pack From Shared`、`Hegre`、`Hegre-Art.com`、`⚪'s games`。结果完整只针对所选范围与排除规则。扫描器不更新中央索引；reconcile 默认生成方案，`--apply` 仅允许完整范围并持共享锁，使用现有本地 journal 同步索引/项目及回读。仅已完整列到的父目录可标旧直接子项 `no_longer_listed`，不推断删除；排除区、未覆盖缓存及其子树保留。跨分页云端内容变化仍可能造成缺漏，API 没有快照隔离；遇到 ID 重复、父目录不符或游标循环即停止，新 run 重查。正式云盘写入前仍需当前源/目标预检。

## 归档与恢复入口

```powershell
node scripts/pikpak-archive.mjs --manifest runs/<runId>/manifest.json
node scripts/pikpak-archive.mjs --manifest runs/<runId>/manifest.json --apply
```

默认是静态动作计划，不表示当前云端预检已完成。`--apply` 使用 `scripts/lib/pikpak-archive.mjs`，取得现有共享锁，核对任务成员 ID/SHA、阶段/暂停、revision/显式租约模式，完整分页源/目标，写前保存 intent、写后 get/list 回读；Twitter 目标必须实际解析为根下 `My Twitter/found`。manifest 结构见 [事务合同](../../runs/pikpak-cli-optimization-20261014/archive-contract.md)。

同一 manifest/key 续跑已完成动作只回读不重放；不确定 intent 仍在原位置则停止诊断。云端完成返回 `cloud_changed_ledger_pending`，由协调者用已有本地 journal 同步台账，模块不自动写完成状态。当前 CLI 后端声明 move_to_root=true，适配器允许空字符串根目标并保留根目录逆操作；真实用户媒体的根目录往返仍未单独实测，不能将能力声明当作现场验收。后端若明确不支持根移动，适配器仍拒绝相关动作。`get` 对回收站条目可能返回明确 `FILE_IN_RECYCLE_BIN`，验收清理可用此代码确认入回收站，不能把泛化 FILE_NOT_FOUND 当同等证据。

常规归档只查当前主 ID、源与目标目录；全树扫描用来建立新覆盖，不在每个条目重复运行。扫描页记录 `fetch_wall_time_ms`，调用记录页数、CLI 列表次数、耗时及复用；Runner 已有阶段 timings。研究尝试按渠道保存耗时、实际提交次数与新输入，等待新证据与技术重试分开。集中诊断入口：`node scripts/workflow.mjs blockers --limit 5`。

完整证据：[后续优化](../../runs/pikpak-cli-optimization-20261014/SUMMARY.md)、[初次评估](../../runs/pikpak-cli-evaluation-20261014/SUMMARY.md)、[安装记录](../../runs/pikpak-cli-evaluation-20261014/installation.json)。
