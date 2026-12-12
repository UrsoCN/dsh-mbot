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

## 验证与交付状态

本契约已通过独立 QA（`QA-6926fdce`）与确切候选完整 CI（`INT-198f9f4d` / `CI-8a6a938e`）交付至开发分支，覆盖：
- `mbot-journal` v1 全部 turn/Worker/域/维护 lifecycle 写入、防降级、`plugin:mbot/journal-contract` 原生标记与 `current.contract.json` 锚点发布/清理真实 SIGKILL 恢复；
- 冻结 turn v1–v6 与 maintenance v1–v3 真实旧 writer 对照读取与单次恢复；
- source 与 byte-verified tarball 真实进程 drain → PID 退出 → 新 Host 同 Session/Inbox/checkpoint/reply/摘要零重放恢复，以及四类实际安装。

详细 QA 修复历程、SHA-256 与日志清单见 [0.2 阶段验收](../verification/0.2-acceptance.md#2-issueq-独立-qa-与确切候选-ci-交付汇总2026-12-07)。
