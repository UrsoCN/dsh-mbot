# 睡眠、唤醒与最小管理面板

当前 journal 存储契约见 [统一 journal](../runtime/unified-journal.md)。下文旧 v1–v6 / 维护 v1–v3 描述保留为冻结兼容依据；新写入以 lifecycle/policy/proofs 判别，旧未结算现场须先由原恢复路径收尾。

当前基线 `0.2.0`。本说明记录 R4 交付的受控 `sleep` / `wake` 维护闭环、只读 `overview` / `effectiveConfig` 视图与 DSH 最小管理面板。前置基础见 [持久恢复证据](../runtime/durable-recovery.md)、[Runtime 架构与基线](../runtime/runtime-architecture.md) 与 [自动与手动摘要](managed-compaction.md)。

## 1. 分阶段 Sleep 生命周期

调用 `runtime.sleep(botId, options)`、`/mbot sleep [botId]` 或 `botctl sleep --profile NAME --bot ID [--skip-dream] [--compact]` 时，Host 按固定阶段执行：

1. **Bot 级维护屏障**：通过 `BotCoordinator.acquireBarrier(botId, 'sleep', { waitForIdle })` 核实当前前台回合与受管写者已静止，再阻止新回合执行模型或打开事务；默认遇活动回合立即返回 busy。传入 `waitForIdle: true`（`/mbot sleep [botId] --wait` 或 IPC `waitForIdle: true`）时，会先登记 `pendingMaintenance` 阻断后续新回合抢占，公平等待当前活动回合正常完成并提交后直接进入睡眠，排队消息保留在原生 Inbox（取消 `signal` 仅退出等待，不中止当前回合）。若存在未结算 turn journal 或 `.mbot/PAUSED`，拒绝进入睡眠并要求先修复/恢复。
2. **固定历史 cutoff（不阻断原生收信）**：刷新（flush）主 Session 并在阶段 journal 中记录 `cutoffHead`（当前 Git `HEAD`）、`beforeKnowledgeVersion` 与各 conversation 的 `throughSeq`；在此期间与整个睡眠期间，DSH 原生 Inbox 继续接收外部与多窗口消息（不会丢失或伪造第二套队列）。
3. **持久阶段 journal**：写入 `<stateRoot>/maintenance/<workspaceHash>/current.json`（`0600`、原子替换 + `fsync`、绑定 `ownerPid`/`ownerStart`/`bootId`），统一 `mbot-journal` v1、`kind: 'sleep'`（保留历史 schema 1 reader），阶段依次推进 `dreaming` → `domain-dreaming` → `post-dream` → `checkpointing` → `sleeping`（嵌套的逐域 Dreaming 与逐域 compact 使用独立 `child.json` / `child.contract.json` 槽位，不覆盖主睡眠 journal）。
4. **独立 Dreaming**：除非显式传入 `skipDream: true`（测试/离线模式），否则在维护屏障下执行 `mbot dream`（由 `mbot dream` 持自身 Bot 数据锁完成候选整理与 Git 提交）。若 Dreaming 失败，不推进知识 epoch、不进入 `sleeping`，保留失败审计并清理阶段 journal。
5. **可选 compact 与 checkpoint 刷新**：若传入 `compact: true` 且该 Session 已装配原生 `compaction`，在 Bot 数据锁与维护许可下执行受管摘要并 flush；随后调用 `restoreContext` 对齐最新 `knowledgeVersion`。
6. **发布持久睡眠态**：将维护 journal 原子推进至 `phase: 'sleeping'` 并在 `BotCoordinator` 标记 `sleeping`。此时 `runtime.status(agent).state === 'sleeping'`；新到达的原生消息停留在 Inbox，不会被模型消费。Host 重启或 Runtime 重新附加该 Bot 时，会从持久 journal 恢复 `sleeping` 状态，不会意外唤醒。

## 2. Wake 与未闭合睡眠恢复

- **Wake（`runtime.wake(botId)` / `/mbot wake` / `botctl wake`）**：
  - 若存在未完成（`phase !== 'sleeping'`）的维护 journal，拒绝唤醒并要求先执行 `/mbot recover`。
  - 清除 `sleeping` 持久标记与内存阻断态，**严格沿用原 `mainSessionId`**（通过 `sessionController.resolveAgent` 解析已有 Agent，绝不新建替代 Session），刷新 context checkpoint 并返回当前 `head`、`knowledgeVersion` 与保留在原生 Inbox 中的 `queued` 数量。
  - 未打补丁的官方 SDK 中，wake 恢复准入并保留排队输入，后续真实输入驱动原生队列；睡眠 followup 仍可能产生闸门拒绝回合。本仓库的[显式 Host 原语补丁](../patches/host-primitives.md)经 SDK export/Agent ABI 核验后，sleep 原生暂停并 flush，重启按原 journal 重挂暂停，wake 在原生 maintenance fence 内完成全域验证、resume/flush 和屏障释放，再无追加消息驱动原 Inbox；PAUSED/活动 turn journal、取消或失败保留拒绝与现场。额外域仍 reserved，完整多域维护另行验收。
- **中断与冷恢复（`recoverSleepMaintenance`，集成于 `/mbot recover` / `coordinateRecovery`）**：
  - 当睡眠在 `dreaming` 或 `checkpointing` 阶段中断，且原属主已退出（通过 `bootId` + PID 出生身份核验）或属主为当前进程但进程内已无对应活动维护任务时，获取维护屏障与 Bot 数据锁恢复（其他存活进程或当前进程仍在执行时继续拒绝并提示 PID/操作）；
  - 检查已记录的 `dreamCommit` 是否可达（`dreamAlreadyCommitted`），普通 HEAD 前进不作为 Dreaming 已完成证明；**Git 提交已落地时绝不重复执行 Dreaming**，仅完成原生 Session flush 与 `restoreContext` 同步并清理维护 journal。

## 3. 只读 Overview 与 EffectiveConfig

- `runtime.overview()`、`/mbot overview` 与 `botctl overview --profile NAME` 返回所有已登记与退役 Bot 的聚合只读快照：
  - `botId`、`name`、`role`、`workspacePath`、`workspaceExists`、`mainSessionId`、`bindingState`、`bindingError`、`needsRepair`
  - `runtimeState`（含 `sleeping`/`maintaining`/`cold`）、`queued`（`nextTurn`/`nextStep`）、`paused`、`failures`、`head`、`knowledgeVersion`、`hasTurnJournal`、`maintenancePhase`
  - `board`（`todo`/`doing`/`blocked`/`done` 计数）、`memory`（行数/字符数）与 `budgets`（对照 `.mbot/config` 上限）
  - `effectiveConfig`：按来源标注（`env` / `workspace-config` / `cordis` / `default`）的配置视图；凭据仅以 `credentialRefs` 引用及 `[REDACTED]` 掩码返回，不暴露明文 key。

开发分支的配置解析与 CLI 共用 `core/workspace/config.js`：环境变量优先于文件，重复键取首次出现值，选中的空值使用默认值，无效配置拒绝。Runtime 的 `compactMaxBytes` 读取实际生效值（默认 262144 字节），不混用 Dreaming 的 64000 字节预算；`cordis` 来源表示 Host 传入的配置，可能已包含 schema 默认值。

## 4. 最小管理面板（`plugin/client.js`）

- 保留 lazy-CJS 工厂格式（无构建步骤、兼容 headless Host，Host 永不导入 `client.js`），通过官方 `plugins.bundle.config` 槽位（`key: 'dsh-mbot'`）与 `ctx.configForms.get('mbot')` / `ctx.configForms.get('mbot-runtime')` 挂载在 DSH Plugins 页面内。
- 展示：
  - 活跃 Bot 实例列表、选中标记、数据目录、默认角色、主 Session ID、绑定健康/错误状态及一键「打开主会话」按钮（经 `uiWorkspace.openSession` 导航）；
  - Runtime 当前配置（`workers`、`compactMaxBytes`）与控制命令提示（`/mbot overview`、`/mbot sleep`、`/mbot wake`、`/mbot repair`、`/mbot recover`）；
  - 独立的已退役 Bot 列表。
- 以上为 rc.1 最小面板基线。开发分支已增加实例创建/导入/选择/修复/注销、主动实体诊断和对应 GUI 生命周期验收，见 [管理面板](../sessions/management.md)。完整可编辑配置表单与跨层（Plugin Config / `.mbot/config` / DSH 实体）原子保存、并发编辑冲突仍归属 P2。

## 多对话 cutoff 与唤醒基础

开发分支的睡眠 journal schema 3 固定整个 Bot 的 conversation 成员、私人主 Session、每域 scope/访问权限、角色及同一 Git HEAD。每个已物化 Session 记录完整原生前缀的 seq/hash、已验证 context snapshot 和知识版本；域前缀重用原生/Git 严格核验，存在未审计回合时拒绝。hash 仅作一致性校验，wake/recover 会重新读取原生前缀与可达 Git，不凭 hash 本身信任来源。

尚未物化的 reserved 身份通过原生 persistence 确认不存在，记录 absent；不为睡眠创建 Session。已物化的冷 Session 通过原生 Controller resolve，缺失旧实体、私人身份不明确、归属/权限变化或睡眠后新物化的域均拒绝。所有 Session 校验与 checkpoint 恢复完成后，wake 才在 Bot 屏障和数据锁内清除持久睡眠状态，返回全部队列的合计数量。失败保留睡眠标记；Runtime 附着遇到损坏维护记录时也不继续开放。原有 schema 1 记录继续按其原恢复边界读取。

这一基础现已接通默认分阶段多域维护串联：在 `phase: 'dreaming'` 完成私人 Dreaming 后，依次进入 `phase: 'domain-dreaming'`（逐域调用 `runDomainDream` 并通过 `child.json` / `child.contract.json` 子槽位记录嵌套维护事务与 `domainDreamResults`）、`phase: 'checkpointing'`（按 `compact: true` 逐域执行 `runDomainCompact` 并记录 `domainCompactResults`）与 `phase: 'sleeping'`。中断恢复优先收敛 `child` 槽位的未完成域事务，再校验全员 cutoff 与已提交的私人/域 Dreaming 及 compact commit（绝不重复执行已提交 Dreaming），随后清理两层 journal。所有者另可通过 `/mbot domain list [botId]`、`/mbot domain dream <conversationId|sessionId>` 与 `/mbot domain compact <conversationId|sessionId>` 执行显式域维护（域 Session 本身拒绝执行，未物化域拒绝创建实体）。公开额外域的业务准入仍保持 `reserved`，须在组合 Host 原语补丁并验收后放开。

## 原生生命周期依赖

2026-12-07 已将 rc.5、alpha.2 与当前 alpha.4 的官方类型/源码、隔离 Host 和依赖核验归入 [SDK 兼容矩阵](../verification/sdk-compatibility.md)。三版都没有可持久暂停或无新增消息的 cold wake；alpha.4 的 session-auto-resume 会创建续跑消息，不能替代该契约。额外域继续 reserved。

2026-11-28 核对已安装 `@deepseek-ai/dsh-agent` / `dsh-agent-loop@0.2.2-rc.5` 源码及候选 `dsh-agent@0.2.3-alpha.2` 发布包：公开 `runMaintenance` 能从真正 idle 占用 Agent，期间新输入只进入原生 Inbox，并在维护结束后重放进程内的 wake 标记。该标记不持久化；冷 resume 只有原 Inbox，公开 API 尚无不插入新消息的独立 wake。`whenIdle()` 还会等待整个维护及随后唤起的回合，不能用它等待自己持有的长驻睡眠任务；publication 本身也持原生维护，附着回调不能嵌套占用。

完整多域睡眠需要与上游接齐可交接的原生暂停和已有 Inbox 唤醒能力，或核验具备同等公开契约的后续版本。验收应覆盖：不生成新消息/重复 rpcId，不删除或改写排队消息；冷重启与 Runtime 替换保留原 Session；唤醒前全部域校验完成；取消/销毁能闭合维护而不死锁。不能调用私有 `wakeDriver`、修改原生 phase 或伪造空白用户消息绕过依赖。已有 warm `runMaintenance` 能力不能单独证明 cold wake 已实现。

本仓库另提供固定 rc.5 官方 npm 来源/完整 hash 的[本地维护原语补丁与隔离安装验收](../patches/host-primitives.md)，实际扩展 Agent runtime/type/export 和非 ignorable Session schema catalog。它不是上游已发布能力，不升级旧契约/HMR 或 Bash 写者范围；部署仍须主代理审核，不修改真实 profile。
