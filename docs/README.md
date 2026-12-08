# 模块文档索引

当前基线为 `0.2.0-rc.1`。根目录 [README](../README.md) 面向操作，[DESIGN](../DESIGN.md) 维护架构与规划大纲，[TODO](../TODO.md) 只列执行事务，[PLUGIN](../PLUGIN.md) 维护集成/验证，[RELEASE_NOTE](../RELEASE_NOTE.md) 按版本记录交付。

## 数据、记忆与运维

| 文档 | 范围 |
|---|---|
| [headless 工作流](headless.md) | 独立 run、数据工具、Chief/Worker 调度、tick/归档与 grants |
| [记忆与 Dreaming](memory.md) | 长期记忆归属、预算、候选、增量续读与回滚 |
| [Hermes 私人参考导入](hermes-import.md) | 离线来源计划、SQLite/工作区 Git 私有归档和原文/权限评测；不导入原生恢复证明 |
| [独立域 Dreaming](domain-dreaming.md) | 候选取材、隔离模型、持久写集/消费审计与中断恢复；域仍 reserved |
| [运维](operations.md) | cron、备份、clone 恢复、人工观察及长期验收 |
| [插件发布检查](plugin-standard-review.md) | 包、版本/标签、兼容矩阵和 CI |

## Bot 与主 Session

| 文档 | 范围 |
|---|---|
| [Bot 实例](bot-instances.md) | profile 登记、身份/revision、目录选择与导入 |
| [管理面板](management.md) | Plugins 实例创建/导入/选择/修复/注销、只读实体诊断、owner Remote 与并发 revision |
| [主 Session](main-session.md) | 官方实体、预留、创建/修复、导航及多窗口 |
| [conversation 身份与来源权限](conversations.md) | 开发分支 registry v3、域预留、显式资料视图、内部 v4 只读/v5 候选/v6 摘要事务、域 mailbox、原生上下文与执行拒绝边界 |
| [注销与退役](bot-removal.md) | 活动登记/退役快照、旧 Session 闸门与数据保留 |
| [Session Runtime 设计](session-runtime.md) | conversation、可见域和统一入口的详细目标契约，区分现状与规划 |
| [Runtime 架构与基准](runtime-architecture.md) | 四层模块、维护屏障及 R2/R5 性能记录 |
| [核心架构重构方案](core-refactor-plan.md) | 进行中的核心迁移：共享 Node 核心、Host 代理写、统一 Conversation 与 DSH 行为适配；范围以根 DESIGN 为准 |
| [原生 Runtime](native-runtime.md) | Agent 组装、前台工具、准入和结束边界 |
| [DSH SDK 兼容核验](sdk-compatibility.md) | rc.5/alpha 候选的 undici、Node、公开域原生前置能力与隔离 Host 证据 |
| [受维护 Host 原语](host-primitives.md) | 固定来源补丁、公开暂停/无消息 wake/每 Session 贡献者隔离与真实进程恢复 |
| [受维护 Host 安全安装](host-security-install.md) | undici 8.14.1 固定锁、加载前 Web APIs 安装及真实 HTTP/SDK 验收；组合/ARM64 待完成 |

## 消息、事务与维护

| 文档 | 范围 |
|---|---|
| [消息准入](message-admission.md) | 所有者身份/来源、原生 Inbox、去重与投递收据 |
| [本地 IPC](host-ipc.md) | 终端 botctl、profile 私有端点、断连/归属与 drain |
| [请求结果](request-replies.md) | 原生/Git/journal 联合核验及固定回复信封 |
| [可信 Host outbox](outbox.md) | 固定回复路线、持久 attempt/uncertain/delivery/ack 与实际进程恢复；真实 IM 接入待办 |
| [统一 journal](unified-journal.md) | 当前生命周期/策略/证明、旧 turn v1–v6 与维护 v1–v3 冻结兼容 |
| [turn 事务](turn-transactions.md) | 基准/锁、lease/permit、guard 与数据恢复范围 |
| [反馈与停止](runtime-feedback.md)、[outcome](turn-outcomes.md) | 控制/审计卡片、捕获回合停止、故障计数 |
| [context checkpoint](context-checkpoints.md) | 知识版本/epoch、来源 cut、封存和发布 |
| [预算化主 Session 上下文](context-budgeting.md) | 规划：五桶预算、prefix-stable 卡片层、任务状态卡、高低水位批量折叠（去旧 reasoning/工具 IO）与深回忆 |
| [自动与手动摘要](managed-compaction.md) | 私人原生 compaction、活动域回合摘要、旧摘要退役与维护恢复 |
| [sleep/wake 与最小面板](sleep-wake.md) | cutoff/Dreaming/睡眠、同 Session 唤醒、overview/effectiveConfig |

## Worker 与恢复

| 文档 | 范围 |
|---|---|
| [Worker 许可](worker-leases.md) | 角色/任务/子 Session 派生数据许可与 journal v3 |
| [原生 Worker](native-workers.md) | scoped botctl 执行、fresh 上下文、并发/取消及父审计 |
| [Worker 恢复](worker-recovery.md) | 原生 closers、子事件证明、恢复 ledger 与模块交接 |
| [持久恢复证据](durable-recovery.md) | 私有状态位置/权限/fsync、PID 与 boot_id |
| [Runtime 恢复](runtime-recovery.md) | 前台协调、单次结算、准确退出证据和两 Host/Inbox/实体/GUI 联合验收；未知写者拒绝 |

## 历史记录与归档

原 M0、M2–M5、P0 和 `0.1` 插件验收已合并为 [0.1/0.1.1 历史档案](archive/0.1-acceptance.md)；已停止扩展的旧机制文档已归档至 `docs/archive/`：

- [旧只读回合迁移](archive/legacy-migration.md)：早期无 `runtimeOwnership` 旧 Host 只读回合迁移入口（独立兼容工具，不再扩展）。
- [Runtime 模块交接（跨 ABI HMR）](archive/runtime-handoff.md)：早期 ABI 1→2 原位模块替换记录（核心重构后代码更新路径改为 drain + Host 重启，不再扩展跨 ABI HMR）。

旧开发阶段的逐次发布草稿由 Git 历史保留，当前交付摘要统一在根 RELEASE_NOTE。

后续文档按稳定职责命名，避免再以 M/R/P 阶段编号新建实现说明。细致的许可、恢复、来源与维护契约仍分文档保留；它们有不同的版本和拒绝条件，不能用一个笼统“支持恢复”替代。模块文档维护当前行为/限制，并将早期测试数量标明为历史证据；规划大纲只在 DESIGN 维护，事务清单只在 TODO 维护。

- [Telegram / QQ 外部消费补丁](im-platform-contracts.md)：固定官方来源、平台证据、持久消费及校验回复边界。
