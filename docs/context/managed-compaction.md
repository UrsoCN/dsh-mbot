# 受管理对话摘要

当前 journal 存储契约见 [统一 journal](../runtime/unified-journal.md)。下文旧 v1–v6 / 维护 v1–v3 描述保留为冻结兼容依据；新写入以 lifecycle/policy/proofs 判别，旧未结算现场须先由原恢复路径收尾。

当前基线 `0.2.0-rc.1`。本模块接管 DSH 原生自动/手动 compaction 的摘要策略，与 [turn checkpoint](context-checkpoints.md) 一起审计和恢复；普通 turn 旧摘要退役、手动维护与 [sleep/wake](sleep-wake.md) 已交付。目标契约见 [Session Runtime](../sessions/session-runtime.md)。

## 接口与归属

DSH 0.2.2-rc.5 的普通 Agent 模型请求来自原生日志重放，不能在 `llm/stream` 中间件中改写消息。辅助请求允许生产方在 `@deepseek-ai/dsh-llm/types` 扩展用途；MBot 声明 `mbot-compaction`，通过 Agent 范围的闸门生成独立摘要请求。

DSH 继续决定压力、overflow、压缩范围、工具配对、缩小检查以及 start/summary/replacement/end。MBot 核实原生 `compaction` 请求与当前 surface 的对应范围，发起只带摘要协议和结构化来源的辅助请求，向原 compactor 返回摘要文本。其他 Session 的 compaction 不受此闸门影响；普通模型请求不改写。

Web profile 可能关闭根层 compaction 后端。受管理 Agent 没有继承后端、但具有原生 tokenMeter 时，Runtime 在它自己的 scope 显式 isolate compaction 并安装官方 BasicCompaction；既有后端复用，Agent scope 释放时清理。原生 `/compact` 命令也在该 Agent scope 注册，通过下文的统一维护屏障执行；裸 `compactNow` 仍受闸门限制。共享 cell 保存后端/命令 fiber，代码交接不重复注册；不同 Bot 的后端和命令各自绑定，根 scope 不获得这些实例。自定义精简 profile 缺少 tokenMeter 时保留原配置，不虚构自动压缩能力。

辅助请求不携带 SOUL、协议、MEMORY、runtime-context、工具定义或 toolHistory。`botctl boot` 的结果包含人格/记忆，因此不作为对话摘要材料；其他文本工具结果保留来源。非文本附件只保存类型/hash，模型 reasoning 与工具调用参数不当作事实正文。

每条摘要 item 都有 `sourceEventSeqs`。Runtime 依据原事件标注 user-input、external-data、model-report 或 tool-result，固定 owner-private 可见域。模型只允许生成有合法引用的有限文本 items，空数组是有效摘要；来源不存在、格式错误、工具输出、截断、超限与取消均不能落成有效 replacement。来源/用途证明提供追溯能力，不能保证模型归纳的每一句话都正确。

## 取材、复用和预算

每次辅助请求绑定本轮 run、Session、Git memoryCommit、知识内容版本、原生 compaction ID/startSeq 与输入日志 cut。按 surface 顺序取材，不能把 seq 排序后推断范围。

已核验、同知识版本的旧摘要可以复用其 items 和原始引用。未核验的旧摘要或知识版本变化后的旧摘要，沿原生 shadowedSeqs 展开到原始资料，再生成新摘要，不直接沿用旧摘要断言。递归深度、来源数量和模型输出项数有上限。

正文在传输前使用本轮数据许可脱敏，审计保存原事件引用/hash、脱敏位置及实际辅助请求 hash，不把全文历史再复制进 Git。Runtime 的 `compactMaxBytes` 默认 262144，允许 4096–4194304 UTF-8 字节；超限在调用摘要模型前拒绝，不静默截断来源。摘要 provider/model/maxTokens 继续服从原生 compactor 的已选值。

## 审计和恢复

原生追加 `plugin:mbot/compact-input` 与 `plugin:mbot/compact-output`。输入记录策略 hash、请求 hash、范围候选和原始来源；输出记录响应 blocks hash、已验证 items、带来源的渲染文本、用量及完成/失败状态。原生 summary 和 replacement 必须与该输出及 range 一致。

数据桥通过 `compactionPolicyVersion=1` 握手确认能力，header、journal、context-snapshot 与 Git 审计中的 `compaction_policy_version` 保持一致。每轮 `runtime.compactions` 封存唯一的原生括号、输入/输出与 replacement 位置；摘要用量纳入同一次顶层审计。已经捕获的新契约不能丢掉证明而降级为旧契约。

`ctx.mbotRuntime.checkpoint(agent)` 的 `compactions` 返回该 checkpoint 回合的摘要证明，不表示该回合又生成了一份摘要；所有历史已审计摘要另由 Runtime 校验后建立复用索引。有效值仍只在数据结算与 Session flush 后发布。

恢复先核对原生日志、来源与此前已审计摘要，随后用现有前台 Runtime 协调恢复完成 Git/journal/flush。Git 成功但结算或回执中断时，只补缺失阶段，不重复模型、原生 replacement 或 Git 提交。缺失输入/输出、摘要与 native replacement 不一致或来源冲突时保留证据并拒绝继续业务。

已注销 Bot 没有活动 Runtime 状态；其恢复从原生日志和可达 Git 审计重建摘要索引，仍核对原生 surface fold 与知识/Worker 证明，不把它重新加入业务路由。重复摘要的来源不会因注销丢失，也不借恢复重开旧 Session。

Agent 的共享 gate ABI 为 2。开发分支在真实源码/tarball 重启交接验收后删除 ABI 1→2 原位升级；ABI、driver 或 LLM 闸门不匹配时保留原闸门并拒绝接管，须由原 Runtime 恢复/drain 后重启 Host。首次注册失败仍只回滚自己的 effects；同 ABI 关闭/重装保留单次注册与拒绝准入，见 [代码更新与重启](../runtime/runtime-recovery.md#代码更新与重启)。

## 手动维护闭环与旧摘要退役

- **普通 turn 边界旧摘要退役**：在 `reconcileContext` 中比对当前 surface 上已存在的 `compact-checkpoint` 摘要与本轮 Git `knowledgeVersion`；一旦人格/记忆更新，即使未达到压力阈值也会在普通 turn 边界通过日志记录的 `surfaceOp: replace` 退役旧摘要并声明以当前 SOUL/MEMORY 为准。退役替换事件使用 `{ kind: 'runtime-context', form: 'mbot-summary-retired', compactionId }`（绝不在 `compaction/start..end` 区间外复用 `compact-checkpoint`，确保 DSH `dsh-session-format-v3-to-v4` 冷重载校验通过）。`core/conversation/compaction.js`（`isRetiredSummaryEvent` / `parseManagedSummaryMessage` / `summarySources` / `validateDomainSummary`）、`plugin/dsh-adapter/prompt.js`（`validateDomainSurface`）与 `core/conversation/surface-budget.js`（继续将退役摘要计入 `folded` 桶）同时兼容历史已记录的旧 `compact-checkpoint` 退役事件，禁止非退役摘要伪造 `mbot-summary-retired`，遇到已退役摘要时按 `shadowedSeqs` 展开原始来源重派生，不会复用过期结论。
- **手动 `/compact`、`/mbot compact` 与 `botctl compact`**：均收口至 `ctx.mbotRuntime.compact(agent)`，串行经过 `BotCoordinator.acquireBarrier(botId, 'compact')`、Bot 数据锁（`.mbot/lock`）与持久维护 journal（`<stateRoot>/maintenance/<workspaceHash>/current.json`，原子写+`fsync`+`bootId`）。未走维护屏障的裸 `compactNow` 仍被闸门拒绝；模型失败、摘要未缩小或取消通过维护生命周期的 `abort` 端口在完成原生括号校验、flush 与来源审计后推进清理 journal 并继续向上报错（`standaloneCompactionSlice` 过滤进入摘要前即报错的空 `start+end(error)` 对），避免残留过时维护记录阻塞后续 `/mbot dream` / `maintain`。
- **部分替换/中断恢复**：`core/maintenance/journal.js` 提供跨 ESM 重载保留的进程内活动维护注册表（`registerActiveMaintenance` / `isMaintenanceOwnerCurrentProcess` / `isMaintenanceActiveInProcess`），在最外层 `finally`（屏障释放后）注销。`recoverMaintenanceCompaction` 在 `/mbot recover` 路径上检查未结算的 `compact` 维护 journal：若原属主为其他仍存活进程，拒绝并提示对应 PID 及重启/等待指引；若属主为当前进程且活动注册表 / `coordinator.maintenance` / `cell.activeMaintenanceCompaction` 已无该活动任务（陈旧 journal），同样走屏障/数据锁与原生括号核验恢复，无需重启 Host（任务仍在运行时继续拒绝）。若发现未闭合的 `compaction/start` 且无 `summary` 残缺，自动补齐错误 `compaction/end`、重新核验来源并清理 journal；若发现有 `summary` 却缺失原生 replacement，保守拒绝并保留现场供人工复核。

## 尚未完成

- Worker 自动摘要、原生日志丢失及其他 Writer 契约未接齐；不能凭展示记录推定它们已静止或已完成。
- 单私人主 Session 的 sleep/wake 已交付，见 [睡眠维护](sleep-wake.md)；额外域的 sleep/wake、所有者命令和公开激活仍按 [DESIGN](../../DESIGN.md#后续路线) 扩展。

## 活动域回合摘要

开发分支在内部原生域流程中支持活动回合摘要，包括 DSH 自动压力触发。它使用 journal v6/runtimeOwnership v5（`domain-compaction`）、`compactionPolicyVersion:2` 和摘要 envelope/proof schema 2；私人摘要仍使用 policy 1/schema 1。域 context snapshot 仍为 schema 2，必须同时声明 candidateVersion 1 与 compactionPolicyVersion 2。旧 v4 只读、v5 候选历史与恢复保留。

原生范围内的实际素材必须在已验证 Git/context 回合或当前活动回合中有精确事件 hash。每条 user 输入重新校验域信封；工具限于 scoped botctl，关联原生 tool/call。`boot` 与 `view` 的文档正文排除，防止旧知识经摘要重新进入模型；私人/其他域、未审计历史和无证明旧摘要均拒绝。辅助请求只带摘要协议与 `{conversation, sources}`，其中 conversation 为完整固定 scope；来源和渲染摘要保留 adapter、senderId、requestId 与原事件位置；这些精确身份若包含现行凭据，整次摘要拒绝，不把脱敏后的身份当作原身份发布。

同域同知识版本的已审计摘要可以复用；知识更新后，普通回合先通过原生 replacement 退役旧摘要，后续摘要沿原始来源重建。退役 envelope 和原 replacement 的位置关系也须核验，不能借伪造摘要扩大历史可见域。来源预算包含域包装后的完整 user JSON；模型流最多 2 MiB，输出格式、引用、项数和字数继续受校验。空 items 合法；无效输出不生成 replacement。若原生 pre-step 在领取消息前失败，消息仍留在 Inbox 等待重试，失败审计不等于该消息已经派发。

原生输入/输出、策略/请求 hash、范围、replacement、知识版本和候选随本次 Git 审计封存，只有 journal 结算和 flush 后才发布 checkpoint。v6 恢复使用 `recorded-domain-compaction-v1`，不能沿用候选或只读证明；提交失败、提交后结算中断或 flush 失败仅补缺失阶段，不重复模型/summary/Git。域回复查询重新读取可达历史审计，使用官方 `foldSurface` 验证来源 cut/Inbox，再发布终态；独立 helper 复用已验证的 DSH SDK 定位器，不读取用户 profile。

原生 pre-step 可在 `step/start` 前闭合摘要；进入 `agent/request` 时先用 `verifyManagedCompactions` 核验本轮完整原生括号、输出/replacement 与来源 authority，再校验域 surface。系统提示 replacement 只在已经打开的 step 内追加，最终 LLM 边界再次验证摘要和普通请求。当前回合的这份证明不替代提交/结算/flush 后才发布的 checkpoint。该顺序修复了合法新摘要在请求闸门被提前判为未审计的问题；18 项原生专项和真实 Chromium/冷日志复验见 [0.2 阶段验收](../verification/0.2-acceptance.md#2-issueq-独立-qa-与确切候选-ci-交付汇总2026-12-07)，摘要 shrink、来源及敏感身份拒绝规则保持。

公开 registry 仍为 reserved，公开 beginTurn 仍拒绝域执行。目前真实 Agent/安装测试只在夹具内接通该 v6 许可；安装夹具显式关闭全局 agent-instructions，默认 profile 的私人目录指令注入仍被域闸门拒绝，需要在公开激活阶段提供每域原生配置；sleep/wake、域维护命令和公开实体准入不属于此阶段交付。

## 独立域手动维护

开发分支提供可信 Host `ctx.mbotRuntime.compact(agent, { signal?, sourceCommandId?, timeoutMs? })`，对已经附着且有已审计历史的域执行手动摘要。registry 仍为 `reserved`；域 `/compact`、`/mbot compact`、实体激活与 sleep/wake 尚未开放。私人主 Session 继续使用原有维护路径。

原生 `compactNow` 通过公开 `ManualCompactAgentContext` 接口委托真正的 `agent.runMaintenance`。同一原生维护回调内完成来源捕获、模型/原生 replacement、Git 审计、result flush 和 helper 退出；没有替换 Agent 或增加队列。整个操作持有 BotCoordinator 屏障，helper 持有 `.mbot/lock` 与 `.mbot/botctl.lock`，Git 子进程继承两个锁。晚到消息留在原生 Inbox；Runtime 关闭先取消模型并等待退出，未结算现场交由恢复。

与域 Dreaming 共用 `core/maintenance/domain-transaction.js` 的原子快照、完整工作树基线、私有 index、明确 commit intent 与阶段恢复。维护 journal schema 2 使用 `kind: domain-compact`，工作树外快照固定完整 scope、原生 seq/hash cut、已验证 turn checkpoint 和当时知识版本；工作树 marker 阻止 CLI/run/其他写者绕过。摘要只取已审计域历史，复用活动回合的 policy 2 过滤、预算、发送者与凭据校验。

每次维护将来源与原生 input/output/start/summary/replacement/end 证明写入 `memory/conversations/<conversationId>/compact-<uuid>.compact.json`，单独 Git 提交，只写该审计文件。无有效压缩范围返回 `compacted: false`；失败/取消仍审计真实原生失败，不伪造成功。原生 result 是展示回执，独立的可达 Git 报告与完整原生证明才授权摘要。后续上下文、回复和 Dreaming 读取共同重验报告原始提交、父 HEAD、写集、知识、来源 cut 与摘要依赖；未提交的替换不能进入可信 catalog。手动与活动回合摘要可互相复用，知识更新后按原有规则退役并展开来源。

`/mbot recover` 解析同一原生 Session，不重启模型。原 helper 必须退出，旧 Host 存活时需要共享 cell 中已 drain 的捕获证明；冷 Host 通过原生 writer resolve 和双锁接管。无原生尝试的准备阶段可中止；已有原生尝试则重验并封存审计，已保存计划复用，已提交只补 flush/结算。未闭合 start 只有在来源、基线与结果证明通过后才补 end；存在 summary 而缺 replacement 时拒绝。修改审计、伪造 scope/来源、未知工作树变动和仍活的写者保留现场，不通过删 journal 放行。

验收涵盖真实 Host 在模型流/计划阶段被 SIGKILL 后同 Session 冷恢复、Git 引用更新前后 SIGKILL、模块替换、取消/晚到 Inbox、失败摘要、flush 修复和篡改拒绝。模型均为本地 scripted adapter；当前没有新增公开 GUI 流程。具体结果见 [发布说明](../../RELEASE_NOTE.md)。

## 验证

以下数量与临时路径保留首次专项验收时的历史记录；当前复跑入口见根 [PLUGIN](../../PLUGIN.md)。

真实 Agent/Session、本地 adapter 验证原生压力触发、工具配对、来源/可见域、重复摘要、知识变化时展开、空摘要、非法引用、预算、取消/多窗口待办、持久 resume、SIGKILL 后单次恢复、提交后 flush 失败及缺失输出拒绝。`npm run test:real-compaction` 单独调用真实 DeepSeek 生成摘要，普通对话使用本地 adapter；凭据只由环境提供，数据与日志在 /tmp，默认测试不调用 API。

类型、188 项本地 Host/Runtime 和 64 组 Bash 检查通过；真实摘要单独验收通过。`npm run test:gui-compaction` 以实际安装包和 Chromium 验证主 Session 的原生摘要、Git checkpoint、刷新与原生 standalone 命令拒绝，暴露并验收 Web scope 缺后端的补装路径。证据与安装记录见 [发布说明](../../RELEASE_NOTE.md)。
