# 统一持久 journal

本模块以 core-handoff 的固定 source `1fb87582802b7bdf6a3782b9f8808810f3eba47d` 为原始输入。修复 base 已包含独立 IM、Host security 与 Host primitives 的实现/固定证据；本次原生回归使用安装的官方 DSH `0.2.2-rc.5`，不以单独层的证据宣称 Hostcombined 组合验收，也不引入其他 worktree 的 P2 GUI live head。代码更新沿用 drain 后真实 Host 重启，不恢复 ABI 原位升级。

## 当前格式

当前记录显式携带 `format: mbot-journal`、`schemaVersion: 1`、`journalContract` 和 `journalProof`。格式版本表示存储契约；能力由固定 `lifecycle`、`policy` 与该策略的完整 `proofs` 集合决定。未知组合、缺少证明集合或私自增加策略均拒绝。当前 reader 不把新记录转换为历史 wire。

| lifecycle | policy | 证明边界 |
|---|---|---|
| data-turn | private-data | 原始输入、身份、双数据锁/Git inode、出生身份、Git 意图、outcome |
| agent-turn | private-foreground | 数据证明、原生回合、已捕获 context/摘要、原生 flush |
| agent-turn | private-workers | 前台证明及派生许可、连续子事件、原生 join/close、父回合单次提交 |
| agent-turn | domain-readonly | 固定域 scope、知识内容版本、原生来源与域工具声明 |
| agent-turn | domain-candidates | 域证明及本回合候选调用/脱敏/Git blob |
| agent-turn | domain-compaction | 域候选证明及 policy 2 的已审计摘要来源/replacement |
| maintenance | private-compact | 私人 Session、知识版本、原生 baseline、维护屏障与 flush |
| maintenance | bot-sleep | 全域权限/cohort、原生/Git cutoff、Dreaming/可选 compact/checkpoint、sleeping |
| maintenance | domain-dream | 域身份、阶段快照、候选消费、写集/报告/Git/原生完成证明 |
| maintenance | domain-compact | 域知识与原生范围、阶段意图、replacement/报告/Git/flush |

`runtimeOwnership` 保留精确的工具声明 ABI，用于校验已经捕获的原生执行范围；它不再选择当前 journal 存储版本。当前恢复使用 `current-lifecycle-v1` 和明确的 `captured-owner` / `recorded-writers` 权威来源，再按策略复核对应原生证明。没有 ownership 的 Agent 桥不能取得未知写者的冷恢复许可。

## 生命周期与防降级

turn 保留 `active → abandoned/committing → committed → 单次结算`。完整 header hash、不可变 ledger 身份 hash 和策略 hash 在 active-turn 发布之前写入私有 `journal-contract.json` 并 fsync。phase 和 actors 由各自阶段/Worker 证明核验，不能用重算身份 hash 代替原生闭合。当前私有现场位于 `<stateRoot>/journal-turns/<workspaceHash>/<runId>`；历史现场仍在 `turns/` 或旧 `/tmp/mbot-turn.*`，删除新字段无法通过历史目录校验。

Host 取得当前 lease 后，使用官方 `appendPluginRecord` 先记录 `plugin:mbot/journal-contract`，然后捕获 context。该原生标记也覆盖 context 捕获失败的真实 blocked/cancelled 回合。Git runtime、原生标记和已捕获 snapshot 必须保持同一契约/证明；回复查询、checkpoint 与恢复均沿实际原生事件核验。标记是绑定证据之一，不能单独替代原生来源、Git、锁或 flush。纯数据桥没有原生 Agent，不伪造该标记。

维护 journal 位于工作树外的 `maintenance/<workspaceHash>/current.json`。独立 `current.contract.json` 保存完整阶段记录 `record` 与明确认证的上次记录 `previousRecord`：先 fsync 锚点，再发布 current。reader 比较全部字段，仅接受 current 精确等于 record 或 previousRecord；后者及初次发布缺 current 时都返回最新 record，不返回旧阶段。旧锚点没有 previousRecord 时只能精确匹配 record。重算 current 自带 hash、改 phase/body、丢字段或换历史版本不能代替锚点认证。再次推进阶段前先完成落后的 current 发布，避免跨两次中断遗留未被新锚点认证的内容。

清理先 fsync `cleared` 锚点，保留完整 record/previousRecord，再删除 current 并 fsync，最后删除锚点并 fsync。删除前中断时，reader 仍先核验 current 的完整内容，再返回已清除；current 已删除时也不会复活旧维护。重复 clear 继续完成删除；新维护准入先完成这份已认证清除，再发布新锚点，避免新锚点落盘时混入上次已结算的 current。clear 的授权仍来自既有维护生命周期；此锚点不替代原生/Git/helper 完成证明。各阶段保留原有私有快照、工作树 marker、持锁 Git、原生 flush 与已提交只补闭合的规则。

已有未结算 journal 始终阻止新 turn/维护准入。旧维护只能由 `writeHistoricalMaintenanceRecovery` 在原版本上收尾，不升级旧现场。未知改动、证明缺失或写者未静止均保留现场并拒绝；Bash SDK 缺口和全进程扫描规则继续保留。

## 冻结兼容对照

| 历史格式 | 原能力 | 明确历史 reader |
|---|---|---|
| turn v1 | 早期私人/data outcome | core/history/turn-journal-v1-v6、turn-outcome-v1-v6 |
| turn v2 | 前台完整 outcome | plugin/history/turn-recovery-v1-v6、turn-audit-v1-v6、turn-receipt-v1-v6 |
| turn v3 | scoped Worker | 上述 reader 及 plugin/history/worker-journal-v3 |
| turn v4 | 固定域只读 | 上述 reader，保留原 scope/context 来源 |
| turn v5 | 域候选 | 上述 reader，保留 candidateVersion 与原始调用 |
| turn v6 | 域活动摘要 | 上述 reader，保留 policy 2 和 replacement 来源 |
| maintenance v1 | 私人 compact/早期 sleep | core/history/maintenance-journal-v1-v3 |
| maintenance v2 | 独立域 Dreaming/compact | 同上，保留阶段快照和 Host 证明 |
| maintenance v3 | 多域 sleep cohort | 同上，保留全部 cutoff/权限证明 |

历史路径拒绝 current 标记，当前策略 selector 只在显式历史读取时解释旧版本。测试用固定 Git source 的真实旧 writer 产生历史记录，不删除当前 proof 来制造旧夹具。旧 v1 writer 固定于 `f82ad4ad6cedd495643f9f5739ebc75d8f0e0511`，v2–v6 固定于输入 source。对照测试包括原生/Git 恢复、域候选/摘要、维护及 drain/restart。

## 验证记录

原实施阶段的类型/核心检查与 source 定向日志保留在 `/tmp/mbot-unified-focus3.log`。这些早期专项记录不代表 source 完整 stage PASS：新增 context capture failure 断言在正式 QA 中因缺 import 失败，原 full3 也确实失败；安装未完成。原日志/版本不改写，以下修复验收单独记录。

定向回归仍发现历史域 reader 的版本选择错误（runtime.schemaVersion 与 journal_schema_version 混淆），已修正并等待最终回归。新增维护锚点/当前 proof 删除测试也待完整回归确认。最终 `npm test` 与 `npm run test:install` 正在 IssueQ validation.lock 排队；尚未宣称当前任务整体验收完成，也未取得当前 source/tarball 联合交付证据。所有 Host/Runtime、恢复 /proc、安装与浏览器验收均使用 IssueQ validation.lock 串行执行；类型检查可独立运行。不以合成模型夹具替代真实 SDK 或 source/tarball 的进程重启证据。


## 原实施阶段验收计划（修复实测已完成 1–4）

1. 收集最终 `flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock npm test` 的退出码与全部失败详情；修复后只针对新失败补回归，最终重新取得完整通过结果。
2. 在同一串行锁下完成 `npm run test:install` 的 tarball/source/git/web-tarball 四入口，检查打包清单包含当前契约、原生 discriminator、历史 reader 与模块文档。
3. 用这次 npm pack 的确切 tarball 解包目录（仅临时链接同一套受忽略 SDK 依赖），设置 `MBOT_DRAIN_PACKAGE_ROOT` 运行 `tests/runtime.test.js` 的 `graceful Host drain` 测试；记录旧 PID 退出、新 PID、原 Session、Inbox 字节 hash、原生前缀/Git/checkpoint/reply/摘要、重放模型数与审计提交数。
4. 核对冻结 turn v1–v6 / maintenance v1–v3 的实际旧 source 读取与未结算恢复矩阵，确认旧记录不改版、不补新 proof，已提交仅补闭合且再次恢复无新提交。遇缺失原生事件或未知写者保留现场，不修改 scanner/Bash 边界。
5. 收集以上证据后更新本模块验证记录并提交；依赖 core-handoff 的 Integration delivery 完成之后再由本任务自己的 Integration 验证，不宣称 source commit 等于 target 交付。


## 超时后的实现候选保全（2026-12-07）

原 Run `RUN-30f2188a` 在一小时期限内提交了实现和阶段文档。原完整回归/安装是否完成以原日志与 Run 终态为准；本次保全不提升旧结果，不把排队或中断记成通过。该实现候选须重新进行确切来源的独立 QA。主审预审已发现维护 current 与完整持久锚点之间的阶段认证问题，将由正式 QA/Repair 复现并修复；统一 journal 与依赖它的公开准入仍未交付。

## QA 修复（2026-12-07）

修复输入为 `RUN-9af7730e` / `unified-journal`，target `53d218a9f1f8f9089c5b73990fe4e3ede81f86e3`，独立 QA `QA-8a2df625` 为 FAILED。exact source 与 byte-verified package 的篡改探针都确认 committed current 可被改为 prepared 并重算 hash，完整锚点没有变化却被 reader 接受。新增 context capture failure 测试也因缺少 `verifyRecoveryAudit` import 真实失败；原 full3 不是 PASS，安装未完成，早期源码专项不代表整体验收。

本次 reader 认证完整阶段并处理 initial publication、anchor 已 fsync/current 落后、连续发布中断、clear 两个删除窗口及清除后新准入。回归用隔离子进程调用生产 write/clear，在真实 fsync 后的 rename/rm 边界 SIGKILL 并确认 PID 退出；生产无测试放行入口。覆盖重算 phase/body/hash、丢字段/降版拒绝以及旧无 predecessor 锚点。原生 context 失败测试导入并调用生产 `plugin/recovery-audit.js`，保留全部原断言。私人 compact 与 sleep 的旧合成死 PID/phase 修改不再作为成功恢复夹具：改用真实退出的 publisher 与已 fsync 的精确阶段；sleeping 降为 checkpointing 明确断言拒绝，再以新的维护身份验证原 cutoff/Inbox/历史及普通 human HEAD 不能充当 Dreaming 证明。

修复 Worker 实测已完成，全部必要命令退出码为 0，日志与 SHA-256 见 `/tmp/mbot-unified-repair-RUN-9af7730e/manifest.json`：

- Node 24.9.0 锁内原生/维护专项 55/55（`/tmp/mbot-unified-repair-focus.log`），包括 production verifier 的 context capture failure 防降级断言及原生 compact/sleep 的真实 publisher 退出恢复。
- 完整串行 `npm test`：429 项 Node，428 通过、1 真实 API 用例跳过、0 失败；Bash 64/64（`full.log`）。冻结私人 v1–v3、域 v4–v6、维护历史、Worker/候选/compaction、锁与恢复边界均走原生产调用链。
- exact source 与 byte-verified pack 的原维护锚点探针均拒绝 rehashed prepared 阶段；包内真实 publication/clear 中断专项 10/10。pack SHA-256 `2c1a08ead5b925c22706f332c39d7f7a74cfa15590e478aa43ef8807a85114ec`，166 个 core/plugin/bin/lib 源文件与测试 source `416acd6bc1266bff3954105da2648a8c64497b02` 字节一致。本段是实测后的文档补录，不宣称该包已包含本段。
- source drain：旧 PID 1969151 真实退出，新 PID 1969279 保留原 Session/2 条 Inbox/原生前缀/checkpoint/reply/1 个摘要；tarball drain：旧 PID 1978763 真实退出，新 PID 1978908 同样保持原身份和全部证明。两者重启模型重放均为 0，drain 单次审计 1、显式继续后审计 3；完整 hash/ID 在 manifest。
- tarball/source/git/web-tarball 四类实际安装、原生运行/工具/恢复/卸载均通过（`install.log`，安装产物 `/tmp/mbot-plugin-install.SUoAHI`）。类型、语法、模块链接及 `git diff --check` 通过。

全部 Host/Runtime、恢复、包内进程与安装实测共用主仓库 validation.lock；未运行 Chromium、真实 API 或 R5。未改真实 profile/service、未发外部消息、未建 tag/推送/发布。Hostcombined 与 P2 GUI 为其他任务，本次不结算它们。

剩余步骤仅为 Supervisor 对最终修复提交独立 re-QA，并按 IssueQ 的审查/合入流程验证交付；Worker 实测不替代独立 QA，原 FAILED QA 与 full3 失败证据保持原样。
