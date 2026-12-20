# 文档索引

当前版本为 `0.2.0`（2026-12-12）。根目录 [README](../README.md) 面向日常操作，[DESIGN](../DESIGN.md) 维护架构与规划大纲，[TODO](../TODO.md) 只列未完成事项与近期主线，[PLUGIN](../PLUGIN.md) 维护集成与验证入口，[RELEASE_NOTE](../RELEASE_NOTE.md) 按版本归并交付摘要。

本目录按稳定职责分层组织：**现行模块契约**分置于 `workspace/`、`sessions/`、`context/`、`runtime/`、`messaging/`、`patches/`，**验证记录与机器可读证据**独立存于 `verification/`，**历史验收与已完成方案**独立存于 `archive/`。

## 1. 数据仓库、记忆与运维（`docs/workspace/`）

| 文档 | 范围 |
|---|---|
| [长期记忆与 Dreaming](workspace/memory.md) | 记忆归属、预算、`remember`（含 `--kind insight`）候选、增量续读、按需召回与 `git revert` 回滚 |
| [独立 headless 工作流](workspace/headless.md) | 纯 Node `run/tick/archive`、数据工具、Chief/Worker 调度、`.credentials.yaml`、失败诊断与 `MBOT_GRANTS` |
| [运维与持续运行](workspace/operations.md) | cron、headless 沙箱降级诊断、备份、`maintain` 月归档/恢复/GC、clone 冷启动与长期观察 |
| [Hermes 私人参考导入](workspace/hermes-import.md) | 离线来源计划、SQLite/工作区 Git 私有归档、`credentialPolicyVersion: 3` 脱敏与原文/权限评测 |

## 2. Bot 实例、主会话与对话域（`docs/sessions/`）

| 文档 | 范围 |
|---|---|
| [Bot 实例](sessions/bot-instances.md) | profile 登记（registry v3）、稳定身份/revision、目录路由与导入 |
| [原生工作区与主 Session](sessions/main-session.md) | 官方实体、预留、创建/修复、陈旧 `workspaceRegistry` 成员自愈、导航及多窗口 |
| [Bot 管理面板](sessions/management.md) | Plugins 实例管理、只读实体诊断、数据/Runtime/原主 Session 模型 CAS 编辑与凭据引用 |
| [Bot 注销与旧 Session 退役](sessions/bot-removal.md) | 活动登记/不可变退役快照、旧 Session 闸门与数据保留 |
| [Session Runtime 设计](sessions/session-runtime.md) | 多对话域、可见域与统一入口的目标契约，区分现状与规划 |
| [Conversation 身份与来源权限](sessions/conversations.md) | registry v3 域预留、显式 `VIEW.json`、内部 v4 只读/v5 候选/v6 摘要事务、域 mailbox 与执行拒绝边界 |
| [独立域 Dreaming](sessions/domain-dreaming.md) | 候选取材、无工具辅助模型、持久逐行写集/消费审计与中断恢复；域仍 `reserved` |

## 3. 上下文、预算、摘要与睡眠（`docs/context/`）

| 文档 | 范围 |
|---|---|
| [上下文 checkpoint](context/context-checkpoints.md) | 知识版本/epoch、原生有序来源 cut、封存与发布 |
| [预算化主 Session 上下文](context/context-budgeting.md) | opt-in（默认 `off`）五桶预算、高低水位批量/多段折叠、地板攒批与回本闸门、`task-state`、声明式卡片层与深回忆 |
| [受管理对话摘要](context/managed-compaction.md) | 私人自动/手动 compaction、`mbot-summary-retired` 旧摘要退役、陈旧同进程 journal 恢复、活动域摘要与独立域手动维护 |
| [睡眠、唤醒与只读视图](context/sleep-wake.md) | cutoff/Dreaming/compact/sleeping、同 Session 唤醒、多对话 cohort 基础与 `overview`/`effectiveConfig` |

## 4. Runtime、事务、Worker 与恢复（`docs/runtime/`）

| 文档 | 范围 |
|---|---|
| [Runtime 架构与性能基线](runtime/runtime-architecture.md) | 纯 Node `core/`、`plugin/dsh-adapter/`、四层 Runtime 模块与 R2/R5 合成基准 |
| [原生 Agent Runtime](runtime/native-runtime.md) | Agent 组装、前台工具分类（含只读 `skill`、`schedule_*`）、准入/结束边界与 Bash SDK 已知缺陷 |
| [受管理 turn 事务桥](runtime/turn-transactions.md) | `core/transaction/turn-engine.js`、`HostWriteProxy`、基准/锁、lease/permit、guard 与数据恢复 |
| [停止与故障计数](runtime/turn-outcomes.md) | `completed`/`cancelled`/`failed` 判定、干净用户停止保计数与版本化 outcome |
| [Runtime 审计反馈与停止](runtime/runtime-feedback.md) | 聊天区控制/审计卡片、捕获回合停止与原生队列保留 |
| [统一持久 journal](runtime/unified-journal.md) | `mbot-journal` v1 生命周期/策略/证明、私有锚点与冻结历史 reader（turn v1–v6 / maintenance v1–v3） |
| [Worker 数据许可](runtime/worker-leases.md) | 角色/任务/子 Session 派生许可与共享父事务约束 |
| [原生 Worker 执行](runtime/native-workers.md) | scoped `botctl` fresh 子 Agent、并发/取消、结果证明与父审计 |
| [Worker 回合恢复](runtime/worker-recovery.md) | 原生独占写句柄、`interruptedTurnClosers`、子事件证明与派生恢复 ledger |
| [持久恢复证据](runtime/durable-recovery.md) | 工作树外持久私有快照位置/权限/fsync、PID 出生身份与内核 `boot_id` |
| [前台 Runtime 恢复与重启交接](runtime/runtime-recovery.md) | 协调恢复、历史 reader 隔离、drain+Host 重启交接、`/proc` 退出证据与联合验收 |

## 5. 消息、IPC 与 Outbox（`docs/messaging/`）

| 文档 | 范围 |
|---|---|
| [所有者消息准入与收据](messaging/message-admission.md) | `ownerMailbox`、`user-approval` / `schedule` 准入、受限 `schedule_*` 工具、原生 Inbox 去重与收据 |
| [本地宿主 IPC](messaging/host-ipc.md) | 终端 `botctl --profile`、profile 私有 Unix 端点、归属校验与断连/drain |
| [已审计回答查询](messaging/request-replies.md) | 原生事件 + 可达 Git 审计 + journal/flush 联合核验与不可变回复信封 |
| [可信 Host outbox / ack](messaging/outbox.md) | 绑定已验证路线的持久 `replyOutbox`、阶段/不确定恢复与实际进程崩溃边界 |
| [异步 Peer 通信](messaging/peer.md) | 独立 Bot `visibility: 'peer'` 信封协议、跳数/TTL/限流/脱敏与无死锁 Host `peerBridge`（Issue #5） |

## 6. 受维护的 Host 与平台补丁（`docs/patches/`）

以下补丁由本仓库维护并与上游官方版本明确区分，不冒充上游已发布能力：

| 文档 | 范围 |
|---|---|
| [受维护 Host 原语补丁](patches/host-primitives.md) | rc.5 固定来源补丁：原生持久暂停、无消息 cold wake 与每 Session `agent-instructions` 排除 |
| [受维护 Host 安全安装层](patches/host-security-install.md) | rc.5 固定锁与加载前 `undici@8.14.1` Web APIs 安装；与原语补丁组合及 ARM64 待验收 |
| [Telegram / QQ 外部消费补丁](patches/im-platform-contracts.md) | `dsh-im@5.12.0-mbot.2` 与 `qqbot-nodejs@1.0.4-mbot.1` 持久外部消费、SDK drain 与校验回复边界 |

## 7. 验证记录与证据清单（`docs/verification/`）

集中保存阶段验收记录、兼容核验、发布清单及全部 6 份机器可读证据 JSON，详见 [验证索引](verification/README.md)：

- [0.2 开发周期与 IssueQ 阶段验收](verification/0.2-acceptance.md)
- [DSH SDK、原生生命周期与 undici 核验](verification/sdk-compatibility.md)（[证据 JSON](verification/sdk-compatibility-evidence.json)）
- [插件发布与兼容检查](verification/plugin-standard-review.md)
- 机器可读证据：[host-primitives](verification/host-primitives-evidence.json)、[host-security](verification/host-security-evidence.json)、[im-platform](verification/im-platform-evidence.json)、[outbox](verification/outbox-evidence.json)、[p2-gui](verification/p2-gui-validation.json)

## 8. 历史归档（`docs/archive/`）

- [0.1 / 0.1.1 历史验收档案](archive/0.1-acceptance.md)：早期 M0–M5、P0 与 `0.1`/`0.1.1` 插件验收记录。
- [旧只读回合迁移](archive/legacy-migration.md)：无 `runtimeOwnership` 旧 Host 只读回合迁移入口（独立兼容工具，不再扩展）。
- [Runtime 模块交接（跨 ABI HMR）](archive/runtime-handoff.md)：早期 ABI 1→2 原位模块替换记录（现行代码更新改为 drain + Host 重启，不再扩展）。
- [核心架构重构实施方案](archive/core-refactor-plan.md)：Phase 0–4 核心迁移方案归档（调用链已合流，Bash 写者扫描器清理暂缓）。
- [IssueQ 执行队列历史快照](archive/issueq-execution.md)：2026-12-07 批次任务划分与依赖记录。

---

文档维护原则：细致的许可、恢复、来源与维护契约保持分文档独立维护，不以笼统说明替代明确的版本与拒绝边界；阶段性实测日志和机器可读证据统一收口至 `docs/verification/`，已完成方案与退役机制归入 `docs/archive/`。
