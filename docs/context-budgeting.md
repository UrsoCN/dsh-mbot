# 预算化主 Session 上下文构造（规划）

> **状态：规划中（尚未实现）**。本设计综合实际生产实测（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)，2026-12-08）与主 Session 架构边界，作为后续迭代契约；未完成前不代表已交付能力，可执行任务见 [TODO](../TODO.md)。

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

针对 [Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3) 提出的三个架构抉择：

1. **是否作为默认策略**：先以 **opt-in 可配置策略**（带显式回滚开关与读数探针）落地，经实测验证 `cache_read` 命中率、任务连续性与恢复等价性后再评估设为默认。
2. **放在 MBot 还是 DSH**：策略与编排放在 **MBot 层**（`core/conversation/` + `plugin/dsh-adapter/prompt.js` + `plugin/compaction.js`），复用 DSH 原生 `surfaceOp: { op: 'replace', startSeq, endSeq }`；DSH 保持通用 append-only 事件存储、`surfaceOp` 投影与 `dsh-compaction-basic` 兜底压缩。
3. **真相源不变**：所有裁剪/折叠**只通过已记录的原生 `surfaceOp` 改变模型可见表面**，绝不在 LLM 中间件改写普通请求消息，也不修改原始 append-only Session JSONL；Web UI 聊天记录、工具卡片、审计提交、回执查询与崩溃恢复均保持无损。

## 五层预算化上下文结构

目标将主 Session 每次模型请求的常驻 `surface` 软预算控制在可配置区间（候选基线：低水位 ~80k tokens / 高水位 ~120k tokens，或对应回合水位），按五个可观测桶拆解：

| 桶 | 组成 | 更新节奏与约束 |
|---|---|---|
| `cards`（稳定卡片层） | `SOUL.md`（角色卡）、`AGENTS.md`（协议边界）、`MEMORY.md` + `bots/<role>/MEMORY.md`（长期记忆）、可选声明式扩展卡（如世界观 `WORLD.md`、关系卡 `RELATIONS.md`、事件卡 `EVENTS.md`）、活跃 `BOARD.md`（doing/todo 精简摘要） | 位于 prefix-stable 的 System Prompt，仅在 turn 边界且 `knowledge.version` 变化时刷新；**回合内绝不改前缀**以保 KV Cache |
| `task-state`（工作集任务状态卡） | 当前目标、改动文件、已定决策及依据、未决问题、最近错误、关键证据路径与原生 `seq` 锚点 | 回合结束维护的薄工作卡，与长期记忆 `Dreaming` 严格分离；在裁掉旧 `reasoning` 前保留“为什么这样决定”的结论依据 |
| `recent-full`（近端完整工作窗） | 最近 1–2 个完整回合（含完整或入站限长后的工具调用与结果） | 保障连续追问与多步调试（例如追问上一轮报错细节）不“瞬间失忆” |
| `recent-qa`（薄对话层） | 较早已完成回合的 `User Q -> Assistant A` 问答对 + 1 行动作注记（如 `[tools: read x.js, botctl board_add 012]`） | 剥离 51.7% 旧 `reasoning` 与 43.9% 旧工具原始 IO 后，20–30 对薄 Q&A 仅占极小比例，既保留语感与人设连续性又不抢注意力 |
| `folded`（已折叠/未 Dream 过渡层） | 超过薄对话窗口的高龄回合：已被 Dream 消费的区段直接折叠/退役；尚未 Dream 的溢出区段压为 1 条薄 `compact-checkpoint` | 下次 Dreaming 更新 `knowledge.version` 后，复用 `reconcile.js` 现有机制自动退役旧摘要 |

## 核心机制与硬约束

### 1. 高低水位批量折叠（保护 KV Cache）
- **禁止每轮淘汰最老 1 对 Q&A**：每轮改动历史前缀会使整段对话 KV Cache 逐轮失效，反而推高延迟与成本。
- **采用高低水位批量裁剪**：平时严格 append-only；仅当 `surface` 超过高水位（例如 120k tokens 或 36 轮）时，在 turn 边界一次性将最老区段折叠回低水位（例如 80k tokens 或 20 轮），确保绝大多数回合稳定命中前缀缓存。

### 2. 分优先级裁剪与工具 IO 入站治理
1. **入站工具输出治理**：在单条 `tool_result` 进入模型表面前设限长；超长输出落盘至受管临时/运行产物路径，仅返回精简摘要与路径指针，避免单次 `cat` 把 50k+ 原文直接灌入请求。
2. **第一优先级——清理已完成旧回合的 `reasoning`（51.7%）**：对超过 `recent-full` 窗口的已完成回合移除历史 `thinking` 块；在此之前通过 `task-state` 卡沉淀关键决策与依据，解决“去推理膨胀”与“保留判断理由”的张力。
3. **第二优先级——折叠已完成旧回合的工具调用链（43.9%）**：将跨步的 `assistant(tool-call) + tool/result` 序列折叠为极薄的动作注记与 `seq`/文件路径指针，**严格保持 DSH 原生工具调用与结果配对合法**（只按完整工具子区间或整回合边界替换，不破坏 `deriveEventMessage` 或 `dsh-llm-deepseek` 的 replay/signature 校验）。
4. **第三优先级——按 Dream 游标裁剪高龄薄 Q&A**：优先淘汰已被成功 Dreaming 消费的旧回合；尚未 Dream 的溢出区间先生成 1 条受审计 `compact-checkpoint`，避免 Dream 空窗期丢信息。

### 3. 深回忆按需召回
- 主 Session 的 `foregroundTools` 已放行 `session_search`、`session_event_search`、`session_event_read`、`session_trace`（`plugin/gate-driver.js`）。
- 优先接入已有原生检索能力（如评估在 profile 启用 `@deepseek-ai/dsh-experimental-session-search`，或提供只读的原生 Session/Git 历史召回工具），让模型在需要旧细节时凭折叠注记中的 `seq`/路径按需回查，再基于 50–100 条私有评测决定是否需要全文索引/向量检索。

### 4. 可观测性与安全/恢复边界
- **先有读数再调策略**：在 `runtime.overview()` / 诊断探针中暴露五桶 token 分解（`cards` / `task-state` / `recent-full` / `recent-qa` / `folded`）、最近折叠事件与折叠前后 `cache_read` 命中变化。
- **审计与恢复等价**：折叠操作作为已记录的原生 `surfaceOp` 纳入同一次 turn checkpoint / Git 审计证明与 `reconcileContext` 重放校验，不改变 `verifyContextCut` 的有序来源核验，也不放宽 `domainScope`（隔离域）与 Worker 的既有边界。
- **与 P1 Worker 能力的协同**：本机制先在主 Session 侧止血；待 P1 补齐原生 Worker 的 Bash/文件/PTC 写工具与目录 grants 后，重型编码与长调研可直接外置到 fresh Worker 子 Session，主 Session 只接收精简结果卡，从源头减少主 Session 工具 IO。

## 分阶段落地路线

1. **阶段 0 · 观测与 SDK 契约核验**：在 `overview()`/探针补齐五桶 token 分解与 `cache_read` 读数；用真实 `dsh-session` + `dsh-llm-deepseek` 序列化回归验证 `surfaceOp` 折叠 `reasoning` 与完整工具区间时的配对、signature、checkpoint 和冷恢复等价性。
2. **阶段 1 · 窄原型（opt-in + 回滚开关）**：在 `core/conversation/reconcile.js` 与 `plugin/dsh-adapter/prompt.js` 实现可配置的高低水位批量折叠（剥离旧回合 `reasoning`、折叠旧回合工具 IO 为一行注记、保留 `recent-full` 1–2 轮与薄 Q&A 窗口），默认关闭，配探针读数与一键关闭回退。
3. **阶段 2 · 工作集任务卡 + 工具入站治理 + Dream 对齐**：引入与 Dreaming 分离的回合末 `task-state` 薄卡、超长 `tool_result` 入站落盘摘要，以及按 Dream checkpoint 游标对齐的溢出裁剪与 `compact-checkpoint` 过渡退役。
4. **阶段 3 · 声明式卡片层与深回忆接线**：将 `core/conversation/context.js` 扩展为受预算与 `knowledge.version` 约束的声明式卡片组（角色卡、世界观、关系卡、事件卡、活跃看板摘要），接通原生深回忆检索，并与 P1 原生 Worker 写工具协同减负。
