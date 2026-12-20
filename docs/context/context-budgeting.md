# 预算化主 Session 上下文构造

> **状态：已实现（opt-in，默认 `contextBudget.mode: 'off'`）**。本设计综合实际生产实测（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)，2026-12-08）与后续评审意见落地；生产实测水位校准、实验性深回忆插件评估与 P1 Worker 写工具外置继续保留在 [TODO](../../TODO.md)。

## 已交付模块与配置

- `core/conversation/surface-budget.js`：五桶 `surface` 分析器（`analyzeSurfaceBudget`，从原生 `assistant/message.data.usage` 采集缓存用量，汇总受保护原因 `protection.reasons`）、一阶段单回合/多段子区间折叠（对回合中途插入的 `next-step` 用户/审批/调度通知按各自自洽工具配对的子区间原子折叠，逐字保留中途消息）与二阶段高龄历史收束规划器（`planSurfaceBudget`，超出 `lowTurns` 薄 Q&A 窗口的高龄已折叠回合按连续区间收束为 `mbot-dream-folded` / `mbot-overflow-rollup`，旧 rollup 可再次合并）、`decision:` 依据提取（经 `core/conversation/decisions.js`）与地板感知批次门槛（`minBatchTokens`）、自动回本闸门（`maxPaybackTurns`，默认 8）及缓存回本经济学计算（`plannedSavedTokens`、`oneTimeReprefillTokens`、`estimatedPaybackTurns`）。
- `core/conversation/task-state.js` + `core/conversation/insights.js`：工作集 `task-state` 薄卡持久化（位于 Bot 工作树外 `<stateRoot>/working-set/<workspaceHash>/task-state.json`，`0700`/`0600` 脱敏原子写；仅对未正常完成或末尾工具结果仍为错误未恢复的回合加 pin，已恢复的中间报错不锁定）、活跃 `BOARD.md` 尾部摘要与基于当前请求/目标从 `wiki/insights.md` 按 `salience × recency` + 关键词命中召回的 top-3 `relevantInsights`（`formatTailWorkingContext`，仅注入尾部 `mbot:turn` 不污染静态前缀）、跨回合超长工具输出脱敏落盘（`spillToolArtifact`）与基于可达 Git `dream:` 提交并严格排除 `checkpoint.pending` 的 Dream 消费游标核验（`readDreamConsumedTurns` / `readDreamConsumedBeforeSeq`，原生事件读取 `event.time`）。
- `core/conversation/cards.js` + `core/conversation/knowledge.js` + `core/conversation/context.js` + `core/workspace/lint.js`：可选声明式前缀稳定卡片组（`WORLD.md`、`RELATIONS.md`、`EVENTS.md` 及角色同名卡），纳入 `knowledge.version` 哈希、`mbot:memory` 内 `<mbot-card>` 渲染与预算 `lint`；仓库未配置时保持原有 4 文档哈希与提示完全不变。
- `core/conversation/compaction.js` + `core/conversation/legacy-decisions.js`：`summarySources` 迭代展开 `mbot-folded-turn` / `mbot-dream-folded` / `mbot-overflow-rollup` 的 `sourceEventSeqs`，保留所有中间节点的审计 hash、环路/缺失来源拒绝与 10000 条引用上限；反复收束不占用 compact 摘要的递归深度预算。新 compaction input 写入 `foldSourceVersion: 2`，不再将 `reasoning` 提升为摘要来源且禁止降级；冻结的 `legacy-decisions.js` 仅用于只读校验未带版本戳的历史 v1 compaction proof。
- `plugin/runtime.js` + `plugin/dsh-adapter/prompt.js` + `plugin/gate-driver.js` + `plugin/conversation-session.js` + `plugin/sleep.js` + `plugin/commands.js`：提供 `MBotRuntime.Config.contextBudget`（`mode: 'off' | 'shadow' | 'active'`、`highTokens`/`lowTokens`、`highTurns`/`lowTurns`、`keepRecentFullTurns`、`minSavedTokens`、`minBatchTokens`、`missHitRatio`、`maxPaybackTurns`、`maxSpillToolResultChars`）、只读探针 `runtime.contextBudgetStatus(agent)` 及 `/mbot overview` 读数输出（含计划状态与受保护原因分解）。

## 问题背景与实测基线

当前受管主 Session 依赖 DSH 被动压缩（`dsh-compaction-basic` 默认 `thresholdRatio: 0.8`，在 1M 上下文窗口下需涨至约 800k tokens 才触发），而 `core/conversation/reconcile.js:planContextReplacements` 仅负责替换首条 `system/message`、清理旧 `runtime-context` 快照与退役知识版本变化后的旧摘要，**不折叠历史回合**。

2026-12-08 同一运行实例两个已绑定 Bot 主会话的实测数据显示：

| Bot | surface tokens | system | tools | messages | 轮数 | 累计 `cache_read` |
|---|---:|---:|---:|---:|---:|---:|
| u | 256,013 | 3,177 | 12,813 | 252,914 | 20 | 41.6M |
| 源 | 473,269 | 3,517 | 12,813 | 470,761 | — | 96.0M |

按事件日志字符构成（1.88M 字符）分解：

- **assistant `reasoning`（思考块）：51.7%**（已核对 `@deepseek-ai/dsh-llm-deepseek` 序列化实现：Messages 协议会按 `surface` 将历史 `assistant/message` 中的 `reasoning` 作为 `thinking` 块原样重放上行，并非仅限当前回合）
- **`tool_result` 输出：34.4%**
- **`tool_call` 参数：9.5%**
- `runtime/system` 上下文：2.8%
- assistant 最终答复：1.1%
- user 原话：0.2%
- `SOUL.md` / `AGENTS.md` 等卡片合计：**不足 0.3%**

历史 `reasoning` 与工具 IO 合计占去约 **95.6%** 的模型上下文，导致主 Session 在触及 80% 压缩线之前长期膨胀、KV Cache 反复重读巨量历史，且模型注意力被近期事务日志吞没，偏离 Bot 设定、记忆与长期角色目标。

## 设计决策与归属

针对 [Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3) 提出的架构抉择与后续评审补充：

1. **三态模式（`off` / `shadow` / `active`）**：默认 `off`（一键回滚开关）；先跑 `shadow`（影子模式：只计算折叠计划、五桶分解、`cache_read` 与回本估算，不改动真实 `surface`）取得基线读数，再切 `active` 启用真实折叠，经实测验证后再评估设为默认。
2. **放在 MBot 还是 DSH**：策略与编排放在 **MBot 层**（`core/conversation/` + `plugin/dsh-adapter/prompt.js` + `plugin/compaction.js`），复用 DSH 原生 `surfaceOp: { op: 'replace', startSeq, endSeq }`；DSH 保持通用 append-only 事件存储、`surfaceOp` 投影与 `dsh-compaction-basic` 兜底压缩。
3. **真相源不变与作用范围**：所有裁剪/折叠**只通过已记录的原生 `surfaceOp` 改变模型可见表面**，绝不在 LLM 中间件改写普通请求消息，也不修改原始 append-only Session JSONL；Web UI 聊天记录、工具卡片、审计提交、回执查询与崩溃恢复均保持无损。**仅作用于所有者私人主 Session**，Worker 与隔离域（`domainScope`）维持现状。

## 五层预算化上下文结构

目标将主 Session 每次模型请求的常驻 `surface` 软预算控制在可配置区间（候选基线：低水位 ~80k tokens / 高水位 ~120k tokens，或对应回合水位），按五个可观测桶拆解：

| 桶 | 组成 | 更新节奏与约束 |
|---|---|---|
| `cards`（稳定卡片层） | `SOUL.md`（角色卡）、`AGENTS.md`（协议边界）、`MEMORY.md` + `bots/<role>/MEMORY.md`（长期记忆）、可选声明式扩展卡（`WORLD.md` 世界观、`RELATIONS.md` 关系卡、`EVENTS.md` 事件卡） | 位于 prefix-stable 的 System Prompt，仅在 turn 边界且 `knowledge.version` 变化时刷新；**易变字段（时间、turn、requestId、活跃看板、task-state）绝不进入前缀**，确保 KV Cache 字节稳定 |
| `task-state`（工作集任务状态卡 + 活跃看板尾部） | 当前目标、改动文件、已定决策及依据、未决问题、最近错误、关键证据路径与原生 `seq` 锚点，以及活跃 `BOARD.md`（doing/todo）精简摘要 | 置于 surface 尾部的 `runtime-context`（不污染静态前缀），与长期记忆 `Dreaming` 严格分离；在裁掉旧 `reasoning` 前先沉淀工作集依据 |
| `recent-full`（近端完整工作窗） | 当前活动回合 + 最近 1–2 个已闭合完整回合（保留完整工具调用与结果） | 保障连续追问与多步调试（例如追问上一轮报错细节）不“瞬间失忆”；**同一回合内的 `tool_result` 不做入站截断/落盘** |
| `recent-qa`（薄对话层） | 窗口内**逐字保留 `user` 原话**（仅占 ~0.2%、信息密度最高），搭配精简后的 assistant 结论 | 保留最新 `lowTurns` 个已折叠回合的薄 Q&A；更旧的原话可进入二阶段 rollup，原始事件始终保留供回查 |
| `folded`（已折叠历史层） | 已折叠旧回合的动作注记（`tools:`）、决策依据（单回合 `decision:` / 合并 `decisions:`）与原始 `seq`/落盘路径锚点；高龄已 Dream 区段收束为 `mbot-dream-folded`，未 Dream 溢出收束为 `mbot-overflow-rollup` | 保留原始回合/seq 范围、全部替换来源与有限长度的决策/工具注记；旧 rollup 可随新历史再次合并，完整事实通过 `session_event_read` 按需回查 |

## 核心机制与硬约束

### 1. 高低水位批量折叠与缓存经济学（保护 KV Cache）
- **禁止每轮淘汰最老 1 对 Q&A**：每轮改动历史前缀会使整段对话 KV Cache 逐轮失效，反而推高延迟与成本。
- **采用高低水位批量裁剪**：平时严格 append-only；仅当 `surface` 超过高水位（例如 120k tokens 或 36 轮）且预计节省量达到最小门槛时，在 turn 边界一次性将最老已闭合区段折叠回低水位（例如 80k tokens 或 20 轮）。
- **缓存回本度量**：DSH 的缓存 miss/hit 价差约 **50×**（例如 `deepseek-flash` 谷时 $0.003 vs $0.15 /M）。一次折叠打掉折叠点后剩余窗口 `W` 的前缀缓存，一次性重付约 `W × miss`，后续每轮每步节省 `D × steps × hit`（`D` 为折叠节省 tokens），回本回合数约 `50·W / (D·steps)`。探针与 `overview()` 直接输出 `plannedSavedTokens`、`oneTimeReprefillTokens`、`estimatedPaybackTurns` 与真实 `cache_read` 命中率，用真实数据调参。
- **低水位是软目标与地板感知批处理**：总量到高水位后，计划只应用有正节省且整体达到 `minSavedTokens` 的安全替换。全部可折区间用尽后，近端完整窗、未闭合/被 pin 的回合、不完整工具配对、打断工具调用对的插入消息，以及卡片和 user 原话仍可能让总量高于低水位。当受保护下界高于低水位（`floorLimited`）时，启用批次滞回门槛 `minBatchTokens`（默认 `highTokens - lowTokens`，回合触发对应 `highTurns - lowTurns`）：单次可节省量未攒够一批时返回 `status: 'batch-pending'`，不每轮折单回合打穿前缀缓存。`economics.lowWatermarkReached`、`remainingExcessTokens`、`floorLimited`、`batchTokens`、`meetsBatch`、`maxPaybackTurns`、`paybackOk` 和 `status` 明确报告这一情况；`protection.protectedTokens` 是当前不可替换内容的 token 下界，`protection.turns` 与 `protection.reasons` 列出各回合与按原因聚合的阻挡量。已折叠区间可在后续边界进入高龄 rollup，但不能在同一边界循环改写以强求 80k；没有新的可折量时计划为空。`/mbot overview` 展示节省量、折后总量、重预填、回本、计划状态与受保护原因分解。
- **按会话经济学自动闸门**：Issue 的 shadow 回报中 u 估计 1.35 轮回本，源估计 4.06 轮；而高地板会话在刚折完后再积攒少量回合时回本可能升至数十轮。`active` 模式引入 `maxPaybackTurns`（默认 `8`，设为 `0` 关闭）：当 `estimatedPaybackTurns > maxPaybackTurns` 时仅记录 `status: 'payback-exceeded'` 而不改写 surface，避免在高地板/低步数会话上做负收益折叠。`recentQa` 桶包含尚未折叠的旧 reasoning/tool IO，不代表已经精简成薄问答。

### 2. 已闭合边界、幂等性与工具 IO 治理
1. **只折叠严格已闭合回合与自洽子区间**：必须已记录 `turn/end`（严格 `< currentTurn`）、工具调用与结果完整配对、无未完成 Worker 或 `ask_user_question`、且不在当前 `task-state` 的 open items 中（仅未完成回合或末尾工具仍报错未恢复的回合被 pin；中途报错后经后续工具成功恢复的已闭合回合不再误锁）。若回合中途在步边界插入了 `user/message`（如 `[SCHEDULE CHANGE]` 或审批通知），将两侧各自工具配对自洽的连续 `assistant/message` + `tool/result` 切片拆分为多段原子折叠（`part i/n`，仅最终段携带全回合 `decision:`），中途用户/通知消息逐字保留；仅当插入消息拆开了一对未闭合的 `tool-call`/`tool/result` 时整回合保护为 `interleaved`，绝不破坏 DSH `deriveEventMessage` 与 `dsh-llm-deepseek` 工具配对。
2. **崩溃重放幂等**：折叠节点携带唯一结构化标识（`source: { kind: 'runtime-context', form: 'mbot-folded-turn', version: 1, turn, seqRange }`）；即使 `surfaceOp` 已 flush 但 checkpoint/Git 提交前进程崩溃，重启不会重复单回合折叠。后续再次超过高水位时，已有薄节点或 rollup 可进入二阶段合并。
3. **同一回合内不做入站截断/落盘**：多步调试过程中保留本轮完整 `tool_result`；仅在跨回合后对超过 `recent-full` 窗口的旧回合执行折叠，将超长旧工具输出脱敏落盘至工作树外 `<stateRoot>/working-set/<workspaceHash>/tool-artifacts/` 并在折叠注记中保留精确文件路径与原始 `seq`。
4. **分优先级裁剪与决策保留**：第一优先级剥离已完成旧回合的 `reasoning`（51.7%），但折叠注记固定保留 `decision:` 决策依据行与 `seq`；第二优先级将旧工具调用链（43.9%）折为 `tools:` 单行注记，一阶段逐字保留 `user` 原话；第三优先级按成功 Dreaming 消费集合收束高龄已消费回合，未 Dream 溢出压成 `mbot-overflow-rollup`。再次合并会保留旧 `decisions:` 注记和原始回合/seq 范围；范围内任意 pinned 回合或近期完整窗口都会保护整个节点，不跨越无关上下文或工具节点。保护窗口及碎片化区间可能使软预算暂时无法回落到低水位。
5. **精确 Dream 消费集合**：执行与只读探针均以 `readDreamConsumedTurns` 返回的精确集合为准；只有合并范围内全部回合已消费才标记为已 Dream。`dreamedBeforeSeq` 仅展示最大已消费结束位置，不能推断前面所有回合均已消费；核心仅对未传精确集合的旧调用者保留 seq 截止兼容。

### 任务目标与决策质量（2026-12-10）

- `goal` 仅从原生 `user` / `retry` 消息取人类意图；跳过 `schedule`、运行上下文、reminder、Bot/peer 通知信封与无动作短问句（如「所以你升级好了吗？」），不回落到 `reminders_json`。非任务回合保留先前有效的人类目标；连续超过 `goalMaxStaleTurns`（默认 8）个干净完成回合无新人类任务后自动过期清空。
- `core/conversation/decisions.js` 是 `task-state.decisions` 与单回合 `decision:` 的共同抽取源：只读最后一条无工具调用的 assistant 最终答复中的 text，reasoning 完全不参与。优先显式 `DECISION:` / `决定:` / `决策:` / `结论:`，否则接受含选择、改用、保留、回退等动作的完整结论句（并过滤状态/进度旁白，如「当前 turn … goal 仍是…」「更新了工作卡」「还有…决定在你手里」）。跳过问句、自问自答、猜测、`Hmm/Wait/Actually` 和代码块；过长句整句跳过，绝不硬切决策或 `[seq]`。
- 每轮最多抽取两条，保留最终答复的精确原生 `seq`。取不到时 task-state 不追加决策，折叠注记写 `decision: (none recorded)`，`assistant:` 继续保存精简最终答复，完整证据按 seq 回查。Chief 可在答复末显式记录一条决策及依据；不要求为无决策的回合凑数。
- 派生 `task-state` 当前为 `extractionVersion: 3`：仅统计写文件工具（`write`/`edit`/`apply_patch` 等，支持 `Delete File` 移除）与变更类 `botctl` 动作，在提取与尾部渲染时剔除已删除文件，并收紧尾部上限（`touchedFiles` ≤ 8、`decisions` ≤ 6、`evidence` ≤ 6、`openQuestions` ≤ 4）。旧 v1/v2 卡的提醒目标、只读 `touchedFiles` 和未经新规则抽取的决策在只读投影中立即过滤，下一次完成审计的回合正常刷新。再次 rollup 时从原始最终答复重取决策，不复制旧注记中的 reasoning 过程句；后续原生 compact 也不将 reasoning 重引为决策。原始 Session 与既有审计保留。

### 3. 深回忆按需召回
- 主 Session 的 `foregroundTools` 已放行 `session_event_read`、`session_event_search`、`session_search`、`session_trace`（`plugin/gate-driver.js`）。
- 以 **`session_event_read` 按折叠注记中的精确 `seq` 读原生日志** 与 **读取落盘工具产物路径** 为最稳的主兜底召回路径；`dsh-experimental-session-search` 属实验包（且部分 profile 未安装），按需评估其检索质量与原生 `seq` 可信度后再决定是否启用。

### 4. 可观测性、固定探针与安全/恢复边界
- **先有读数再调策略**：在 `runtime.overview()` / 诊断探针中暴露五桶 token 分解（`cards` / `task-state` / `recent-full` / `recent-qa` / `folded`）、子构成（`reasoning`/`toolCall`/`toolResult`/`user`/`assistantText`）、`plannedSavedTokens`、`oneTimeReprefillTokens`、`estimatedPaybackTurns` 与真实 `cache_read` 命中率。
- **固定客观验收探针**：以 8–10 条客观题验证折叠后的连续追问质量（上一轮报错行、改动文件、选 A 不选 B 的决策依据、原样复跑命令、多轮前决策依据等），按是否精确引用对应 `seq`/路径判分，并专项覆盖“`surfaceOp` 已应用但 checkpoint 未落盘”的崩溃重放幂等用例。
- **审计与恢复等价**：折叠操作作为已记录的原生 `surfaceOp` 纳入同一次 turn checkpoint / Git 审计证明与 `reconcileContext` 重放校验；`core/conversation/compaction.js` 在对包含折叠节点的区间做摘要时沿 `sourceEventSeqs` 展开原始原生事件，不二次摘要；隔离域与 Worker 边界零放宽。
- **与 P1 Worker 能力的协同**：本机制先在主 Session 侧止血；待 P1 补齐原生 Worker 的 Bash/文件/PTC 写工具与目录 grants 后，重型编码与长调研可直接外置到 fresh Worker 子 Session，主 Session 只接收精简结果卡，从源头减少主 Session 工具 IO。

## 已完成阶段（Stages 0–3）与后续校准

1. **阶段 0（已交付）· 读数、影子模式与原生 `surfaceOp` 契约**：`off`/`shadow`/`active` 三态配置、`overview()` 五桶与缓存经济学探针，以及真实 `dsh-session` + `dsh-llm-deepseek` 序列化与 `sourceEventSeqs` 展开回归。
2. **阶段 1（已交付）· opt-in 高低水位批量折叠**：高低水位批量与步边界多段原子折叠、地板攒批门槛（`minBatchTokens`）、自动回本闸门（`maxPaybackTurns`）、`decision:` 最终答复抽取与崩溃重放幂等。
3. **阶段 2（已交付）· 工作集 `task-state` 卡 + 跨回合工具落盘 + Dream 游标对齐**：尾部回合末 `task-state`（`extractionVersion: 3`，写工具跟踪、存在性过滤、目标过期、状态旁白过滤与收紧上限，窄化错误 pin）、超长旧 `tool_result` 脱敏落盘、以及精确 Dream 消费集合驱动的二阶段高龄收束（`mbot-dream-folded` / `mbot-overflow-rollup`）。
4. **阶段 3（已交付）· 声明式卡片层、insight 召回与深回忆锚点**：prefix-stable 可选卡片（`WORLD.md` / `RELATIONS.md` / `EVENTS.md`）、尾部活跃 `BOARD.md` 与 `wiki/insights.md` top-3 召回（仅所有者私人主 Session 可见，隔离域不可引用；8 场景确定性对照测试见 `tests/core.test.js`），以及精确 `seq` 配合 `session_event_read` 兜底。

当前保持 `contextBudget.mode: 'off'` 默认关闭；后续在真实隔离/u·源基线上完成 `shadow → active` 水位与回本校准，见 [TODO](../../TODO.md)，各阶段验证记录见 [0.2 阶段验收](../verification/0.2-acceptance.md#1-近期功能与稳定性修复)。
