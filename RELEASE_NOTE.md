# 发布说明

按实际版本记录交付；规划以 [DESIGN](DESIGN.md) 为准，未完成事项见 [TODO](TODO.md)。`0.1.1` 之后原先标记为“dev/未发布”的已交付阶段均归并到 `0.2.0-rc.1`，具体契约由模块文档维护。

## 待发布：开发分支（2026-11-28 起）

### 修复：摘要退役写入区间外 `compact-checkpoint` 致重启无法加载、重启绑定误报与陈旧成员缓存恢复（Issues #7 / #8，2026-12-12）

- **Issue #7（严重）· 摘要退役事件改用合法 `runtime-context` 来源并保持下游全链与旧历史兼容**（`core/conversation/reconcile.js`、`core/conversation/compaction.js`、`plugin/dsh-adapter/prompt.js`、`core/conversation/surface-budget.js`）：
  - **根因**：知识版本更新后，`planContextReplacements` 在后续普通回合（位于原 `compaction/start..end` 区间之外）通过 `surfaceOp: replace` 退役旧摘要时沿用了 `source.kind === 'compact-checkpoint'`；DSH `dsh-session-format-v3-to-v4` 加载校验要求任何替换型 `compact-checkpoint` 必须落在对应 compaction 括号内，导致宿主重启后会话报 `SessionFormatError: compaction checkpoint has no matching compaction/start` 无法恢复。
  - **修复**：退役替换事件改用 `{ kind: 'runtime-context', form: 'mbot-summary-retired', compactionId }`；`core/conversation/compaction.js` 新增 `retiredSummaryForm` 与 `isRetiredSummaryEvent`，同步更新 `parseManagedSummaryMessage`、`summarySources`（避免 `runtime-context` 提前返回导致下次压缩丢弃被退役摘要的原始 `shadowedSeqs`）与 `validateDomainSummary`（禁止非退役摘要伪造 `mbot-summary-retired`，同时继续兼容历史已记录的旧 `compact-checkpoint` 退役事件）；`plugin/dsh-adapter/prompt.js` 的 `validateDomainSurface` 先验证退役摘要再进入通用 `runtime-context` 校验；`core/conversation/surface-budget.js` 的 `isCompactCheckpointEvent` 将 `mbot-summary-retired` 继续归入 `folded` 桶；`recentContextEvent` 保持不变以兼容已运行本地补丁的既有 `context-snapshot`。
- **Issue #8 · 细化 `resolveBinding` 诊断并恢复陈旧 `workspaceRegistry` 成员缓存**（`plugin/binding.js`）：
  - **根因**：`dsh-workspace` 的 `workspace.sessionIds` 会过滤启动时未进入 `sessionPaths` 缓存的会话（日志损坏导致启动列表跳过，或磁盘修复后未重扫）；此前 `resolveBinding` 将工作区缺失、目录冲突、会话损坏和成员缺失合并报成单一的 `Main Session workspace needs /mbot repair`，且 `dsh-workspace` 的 `attachSession` 在 `record.sessionIds` 已含该 ID 但 `sessionPaths` 缺失时首次调用会先裁剪而非重读 header。
  - **修复**：区分工作区缺失/被替换/目录不匹配、归档、存储不可读/缺失与成员分离；当工作区存在且目录匹配但 `workspace.sessionIds` 暂缺主 Session 时，先经 `statNativeSession` 与 `resolveNativeAgent` 透出真实存储错误或 `SessionFormatError`；若目标 Session 健康且身份/目录匹配，则经 `ensureWorkspaceMembership` 幂等补挂成员（`provisionBinding` 同步复用，单次 `/mbot repair` 即可完成）并恢复打开。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：`npm run check:types`、串行 `core`（73/73，含真实 `sessionFormatCatalog.createRestore(..., { validation: 'current' })` 复现旧 `SessionFormatError` 并验证新 `mbot-summary-retired` 通过）+ `outbox` + `plugin`（含 Issue #8 全分支单测）+ `release-package` + `im-platform`（共 195/195）、`bash tests/run.sh`（64/64）、`tests/runtime.test.js` 摘要/域摘要/退役后真实 `SessionPersistence` 冷重载与二次压缩/预算/调度/睡眠专项（71/71 通过、1 项真实 API 跳过）、`npm run test:install`（tarball/source/git/web-tarball 四类全部通过；首次 `source` 阶段受桌面 `msedge` 瞬时进程触发保守 `/proc` 扫描拒绝，重跑公开流程全绿）与 `git diff --check` 全部通过。

### 新增与优化：模型修正 `insight` 候选、只读 `skill` 放行与 Headless 沙箱降级诊断（Issues #4 / #5 / #6，2026-12-12）

- **Issue #6 · Headless 沙箱显式配置与降级可观测**（`core/workspace/config.js`、`lib/config.sh`、`lib/lint.sh`、`plugin/client.js`、`core/transaction/render.js`、`core/headless/run.js`、`core/maintenance/dream.js`）：
  - 新增 `MBOT_HEADLESS_SANDBOX` 工作区/环境/管理面板配置（枚举 `read-only` / `workspace-write` / `danger-full-access`，默认保持安全 `workspace-write`，不静默提权），同步透传给 headless DSH `--permission-mode`。
  - `renderAudit` 检测 `SANDBOX_UNAVAILABLE` 及 DSH 无可用沙箱后端报错，在 `meta.json` 记录 `sandbox_mode`、`sandbox_degraded: true` 与 `sandbox_degraded_calls`，并在 headless CLI/cron 输出与 dream 报告 `## 宿主验收` 段打印显式降级告警，不再静默失去 bash 核对能力。
- **Issue #5 · 前台工具分类与只读 `skill` 放行**（`plugin/gate-driver.js`、`docs/native-runtime.md`）：
  - 将所有者私人主 Session 的 `foregroundTools` 显式拆分为受控工作区/调度工具（`scopedControlTools`）、本地工作区工具（`localWorkspaceTools`）与只读 DSH 检查工具（`readonlyDshTools`），并在只读组中放行原生 `skill` 工具（经脱敏与前景调用跟踪，对齐已放行的 `skill-catalog` / `skill-invocation` 消息）。
  - Worker 继续仅限 scoped `botctl`，隔离域继续仅限 `domainToolSchema`；`botctl talk` 维持所有者独占、DSH Agent Teams 维持禁用，跨 Bot 通信继续按 [TODO](TODO.md) P1 异步 peer 信封推进。
- **Issue #4 · `insight` 一等候选、Dream 整理与尾部按需召回**（`core/board/index.js`、`bin/botctl`、`bin/botctl-core.mjs`、`core/transaction/botctl-exec.js`、`core/conversation/tools.js`、`plugin/tool-definitions.js`、`core/maintenance/dream.js`、`prompts/dream.md`、`core/conversation/insights.js`、`core/conversation/task-state.js`、`plugin/conversation-session.js`）：
  - 扩展 `botctl remember`（CLI 与私人主 Session/Worker 原生工具，不改隔离域 v5/v6 严格 `action,text` 契约）支持 `--kind insight`，强校验 `before` / `evidence` / `after` 与整数 `salience`（1–5），可选 `--topic`；结构化单行追加至 `inbox/YYYY-MM-DD.md`，沿用既有 Git 审计、脱敏、`git revert` 与增量游标。
  - `prepareDream` 在存在 `wiki/insights.md` 时自动纳入参考上下文；`prompts/dream.md` 明确将 `insight` 整理至 `wiki/insights.md`（受 `MBOT_WIKI_MAX_LINES` 预算约束）、`MEMORY.md` 仅放高显著性（≥4）指针、超限/衰减迁入 `wiki/insights-archive.md`。
  - 新增 `core/conversation/insights.js`，在 `formatTailWorkingContext` 按当前人类请求/工作集目标与 `salience × recency` 召回 top-3 `relevantInsights` 注入尾部 `mbot:turn`（不污染前缀稳定的 System Prompt，无 `wiki/insights.md` 时零变化）。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：`npm run check:types`、串行 `core`（72/72）+ `outbox` + `plugin` + `release-package` + `im-platform`（共 193/193）、`bash tests/run.sh`（64/64）、`tests/runtime.test.js`（Issue #3/#4/#5、预算、Worker、调度、overview、sleep/wake、SIGKILL 共 44/44）、`npm run test:install`（tarball/source/git/web-tarball 四类安装全部通过）、293 文件 `npm pack --dry-run` 与 `git diff --check` 全部通过。

### 优化：预算化上下文地板攒批、回本闸门、多段子区间折叠与历史 compact 兼容（Issue #3，2026-12-12）

- **历史 compaction 证明兼容与禁止降级**（`core/conversation/legacy-decisions.js`、`core/conversation/compaction.js`、`plugin/compaction.js`）：冻结旧 v1 `reasoning` 抽取逻辑仅供 `verifyCompactionSources` 校验未带版本戳的历史 compaction proof；新 compaction input 写入 `foldSourceVersion: 2`，不再提升 `reasoning` 为摘要来源且拒绝降级或未知版本。
- **窄化工作集错误 pin**（`core/conversation/task-state.js`、`plugin/conversation-session.js`）：`extractTaskStateUpdate` 仅在回合未正常结束、存在 guard 违规或末尾工具结果仍为未恢复错误时写入 `openTurns`；多步调试中早先报错但后续工具成功恢复且原生正常结束的回合不再误锁（不影响 MBot 审计 `execution_fault` 与故障计数规则）。
- **步边界插入消息多段原子折叠与阻挡分解**（`core/conversation/surface-budget.js`、`plugin/dsh-adapter/prompt.js`）：闭合回合中途若在步边界插入 `next-step` 用户/审批/`[SCHEDULE CHANGE]` 消息，按各自工具配对自洽的连续 `assistant/message` + `tool/result` 切片拆分为多段原子折叠（`part i/n`，仅最终段写入全回合 `decision:`），逐字保留中途消息并支持后续 Stage 2 rollup；仅当插入消息拆开未闭合工具调用对时整回合标为 `interleaved`。`protection.reasons` 按原因聚合受保护回合数与 token。
- **地板感知批处理与自动回本闸门**（`core/conversation/surface-budget.js`、`plugin/runtime.js`、`plugin/runtime.d.ts`、`plugin/commands.js`）：新增 `minBatchTokens`（默认 `highTokens - lowTokens`，`floorLimited` 时未攒够一批返回 `status: 'batch-pending'`，防止每轮折单回合打穿前缀缓存）与 `maxPaybackTurns`（默认 `8`，设为 `0` 关闭；超出时记录 `status: 'payback-exceeded'` 并跳过改写）。`/mbot overview` 的 `Fold plan` 与低水位提示同步展示 `status` 及受保护原因分解。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：`npm run check:types`、串行 `core`（70/70）+ `outbox` + `plugin` + `release-package` + `im-platform`（共 191/191）、`bash tests/run.sh`（64/64）、`tests/runtime.test.js` 摘要/调度/预算/SIGKILL 专项（64/64 通过、1 项真实 API 跳过；其中 Issue #3 与预算专项 8/8）、`npm run test:install`（tarball/source/git/web-tarball 四类安装全部通过）、292 文件 `npm pack --dry-run` 与 `git diff --check` 全部通过（本环境未安装 Playwright，未运行 `test:gui-runtime`）。

### 修复：上下文工作集与折叠决策质量、低水位诊断（Issue #3，2026-12-10）

- 完整读取 Issue 的 9 条讨论评论，按 u/源新增反馈修复目标与决策噪声。Host 以原生消息来源提取人类目标，跳过 schedule/reminder JSON；自动化回合保留已有有效目标，无人类目标时留空。
- `core/conversation/decisions.js` 为 task-state 和折叠注记提供统一抽取：只取最后一条无工具调用的最终 text，优先显式决策标记，每轮最多两条完整结论与准确 seq；过滤 reasoning、过程猜测、问句/自问自答、代码/引用块和截断句。取不到写 `(none recorded)`，保留 assistant 答复与原生日志。此修复替代 12-09 的 reasoning 决策补充策略。
- 旧 task-state 的噪声在只读投影中立即过滤，下次已审计回合刷新 `extractionVersion: 2`；再次 rollup 从原始最终答复重取决策，compact 不重新引入 reasoning，保留原有来源链、知识版本、配对和恢复校验。
- `contextBudgetStatus` 新增受保护 token 下界、逐回合阻挡原因、`lowWatermarkReached` / `remainingExcessTokens` / `floorLimited` 和计划状态；`/mbot overview` 展示节省量、折后总量、重预填、回本及低水位无法达到的提示。低水位仍为软目标，不放宽闭合条件或重复执行无收益替换；每 Bot 独立策略和生产 active 对照继续待办。
- Node v26.3.0 / DSH 0.2.2-rc.5：`npm test` 471 项 Node 通过、1 项真实 API 跳过、64 组 Bash 通过（`/tmp/dsh-mbot-issue3-full-test.log`）。最终句子过滤与旧 rollup 刷新后，7 项核心专项及 3 项真实 Host 专项通过，包含 schedule→工具链→task-state→折叠→overview、8 条连续追问探针、原生 compact 和真实 SIGKILL/公开冷恢复幂等（`/tmp/dsh-mbot-issue3-core-final.log`、`/tmp/dsh-mbot-issue3-runtime-final.log`）。源码/tarball/Git/Web tarball 四类安装全部通过（`/tmp/mbot-plugin-install.uRf1e7`、`/tmp/dsh-mbot-issue3-install.log`）。回归使用按反馈构造的隔离夹具，未读取生产私有日志或宣称真实生产收益。
- 真实 tarball Chromium `test:gui-runtime` 通过：展开 overview 卡片核验五桶、节省/重预填/回本和低水位提示，检查无人类决策时 task-state 为空，并回归原 Session/Inbox、CLI、原生停止、Worker、多窗口和崩溃恢复（`/tmp/mbot-gui-runtime.hFa4dR`、`/tmp/dsh-mbot-issue3-gui.log`）。已检查 `context-budget-overview.png`；291 文件打包资源、95 条相关本地文档链接、语法与 `git diff --check` 通过。默认开关仍为 off，生产 active 对照见 TODO。

### 新增：预算化主 Session 上下文构造、工作集任务卡与声明式卡片层（Issue #3，2026-12-09）

- **背景与实测动机**：实际运行实测（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）显示仅靠 DSH `dsh-compaction-basic` 默认 0.8× 窗口压缩时，主 Session 在 20 轮即可膨胀至 256k–473k tokens，其中 `dsh-llm-deepseek` 按 `surface` 上行重放的历史 `reasoning`（51.7%）与工具 IO（43.9%）合计占约 95.6%，`SOUL`/`AGENTS`/`MEMORY` 等设定卡片不足 0.3%。
- **交付内容**（默认 `contextBudget.mode: 'off'` opt-in，含一键回滚开关，详见 [预算化主 Session 上下文](docs/context-budgeting.md)）：
  - **阶段 0 · 五桶读数、影子模式与原生 `surfaceOp` 契约**（`core/conversation/surface-budget.js`、`plugin/runtime.js`、`plugin/sleep.js`、`plugin/commands.js`）：新增 `off` / `shadow` / `active` 三态配置、`runtime.contextBudgetStatus(agent)` 只读探针与 `/mbot overview` 的 `Surface` 读数行，输出五桶（`cards` / `taskState` / `recentFull` / `recentQa` / `folded`）、子构成（`reasoning`/`toolCall`/`toolResult`/`user`/`assistantText`）、真实 `cacheHitRatio` 及 50× 缓存回本经济学指标（`plannedSavedTokens`、`oneTimeReprefillTokens`、`estimatedPaybackTurns`）。`core/conversation/compaction.js` 同步支持沿 `mbot-folded-turn` 的 `sourceEventSeqs` 展开原始原生事件。
  - **阶段 1 · 高低水位批量折叠**（`core/conversation/surface-budget.js`、`plugin/dsh-adapter/prompt.js`、`plugin/gate-driver.js`）：仅在所有者私人主 Session 的新回合 `step === 1` 触发（绝不打断回合内前缀缓存，也不影响隔离域或 Worker）；只折叠严格已闭合且工具配对自洽、未被 `taskState.openTurns` 锁定的旧回合，保留 `keepRecentFullTurns` 完整近端窗与全部逐字 `user` 原话；剥离旧回合 `reasoning` 与原始工具 IO，通过原生 `surfaceOp: { op: 'replace' }` 替换为带精确 `seq` 锚点、`[tools: ...]` 与固定 `decision:` 决策依据行的薄节点；崩溃重放严格幂等。
  - **阶段 2 · 工作集 `task-state` 卡、跨回合工具落盘与 Dream 游标对齐**（`core/conversation/task-state.js`、`plugin/conversation-session.js`）：在 Bot 工作树外 `<stateRoot>/working-set/<workspaceHash>/` 维护与长期 `Dreaming` 分离的回合末 `task-state.json`（目标、改动文件、已定决策、最近错误、证据 `seq` 与未闭回合锁），并连同活跃 `BOARD.md`（doing/blocked/todo）摘要注入 `mbot:turn` 尾部（不污染静态 System Prompt 前缀）；同一回合内工具输出绝不截断/落盘，仅在跨回合折叠超长旧 `tool_result` 时脱敏落盘并保留路径指针；折叠优先按已提交 `dream-reports/*.meta.json` 游标对齐已消费旧回合。
  - **阶段 3 · 前缀稳定声明式卡片层与深回忆锚点**（`core/conversation/cards.js`、`core/conversation/knowledge.js`、`core/conversation/context.js`、`core/transaction/turn-engine.js`、`core/workspace/lint.js`、`plugin/context-state.js`）：支持仓库内可选的已提交卡片（`WORLD.md`、`RELATIONS.md`、`EVENTS.md` 及角色同名卡），纳入 `knowledge.version` 哈希、`mbot:memory` 内 `<mbot-card>` 渲染（保持 3 段式 prompt ABI 不变）与 `lint` 预算校验；未创建可选卡片的既有仓库哈希与提示完全不变。折叠注记保留精确 `seq` 与落盘路径供 `session_event_read` / `read` 按需回查。
- **审查修复补充（2026-12-09，针对 `5347504` 的审查、复查与真实 `SIGKILL` 补强）**：
  1. **真实 SDK 缓存用量采集**：`core/conversation/surface-budget.js` 改为从原生 `assistant/message.data.usage`（及 `assistant/attempt.data.usage`，保留 `step/end` 兼容）读取 `inputTokens`、`cacheReadTokens`、`cacheWriteTokens`，按 `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)` 计算真实 `cacheHitRatio`。
  2. **Git 游标核验的 Dream 消费判定**：`core/conversation/task-state.js` 新增 `readDreamConsumedTurns(workspace, sessionId)`，从 `HEAD` 可达的最新 `dream:` 提交校验 `dream-reports/*.meta.json` 并严格排除 `checkpoint.pending` 中 `offset < size` 的未完结 transcript，原生时间字段改读 `event.time`。
  3. **后续 `compact` 保留仅存在于 `reasoning` 的决策依据**：`core/conversation/compaction.js` 沿折叠节点（`mbot-folded-turn` / `mbot-dream-folded` / `mbot-overflow-rollup`）展开 `sourceEventSeqs` 后，对原文 `text` 未覆盖的 `reasoning` 决策行以对应原始 `assistant/message` `seq` 溯源补充 `decision:` 摘要来源。
  4. **高龄已折叠历史二阶段收束**：`core/conversation/surface-budget.js` 在超过 `highTokens` 且仍有超额高龄已折叠回合（超出 `lowTurns` 薄 Q&A 窗口）时，按连续区间优先将已 Dream 回合收束为 `mbot-dream-folded`、未 Dream 溢出收束为 `mbot-overflow-rollup`（保留合并后的 `decisions:` 与 `tools:`），防止 500+ 折叠节点无限累积；实测 500 轮 >160k 折叠表面单次收束回落至 `<= 80k`。
  5. **修复 `keepRecentFullTurns: 0` 越界异常**：`core/conversation/surface-budget.js` 显式处理 `keepRecentFullTurns === 0`（`recentFullCutoff = Infinity`），不再访问 `closedList[closedList.length]` 抛 `TypeError`。
  6. **真实进程 `SIGKILL` 崩溃幂等测试**：新增 `tests/budget-sigkill-host.mjs` 与 `tests/runtime.test.js` 用例，验证 Turn 5 折叠 `surfaceOp` 已 flush 至持久化 JSONL 但 Git checkpoint 未提交时真实 `SIGKILL` 杀进程、冷重启经公开 `recoverTurn` 恢复后，预崩折叠节点完整保留且 Turn 6 重放零二次折叠。
  7. **反复收束不累积旧 rollup**：旧 rollup 可再次合并，保留单数/复数决策行、原始回合/seq 范围和全部原生替换来源；按真实回合数保留薄 Q&A，范围内 pinned 回合与近期窗口阻止合并。compact 迭代展开来源链，保留中间节点 hash 与环路/缺失来源/引用上限校验，避免超过 32 次收束后无法摘要。
  8. **探针与执行使用相同 Dream 判定**：显式精确集合（含空集合）覆盖旧 seq 截止值；只读 `contextBudgetStatus` 不再把诊断用最大已消费 seq 作为规划前缀。非连续消费集合和部分已消费 rollup 保留 pending 标记，真实 Host 验证探针与下一回合均选择已消费的第 2 轮。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：
  - `npm run check:types`、`npm run test:core`（62/62）、`npm run test:outbox`（4/4）、`npm run test:release`（1/1）、`npm run test:im-contract`（9/9）、`npm run test:plugin`（107/107）、`bash tests/run.sh`（64/64）、`tests/runtime.test.js` 专项（22 组/32 项全通过，含真实 `SIGKILL`、`keepRecentFullTurns: 0`、`assistant/message.data.usage` 与 `reasoning` 决策 compact 保留）、`npm pack --dry-run` 与 `git diff --check` 全部通过；真实生产长跑 shadow/active 对照验收继续保留在 [TODO](TODO.md)。
- **本次复查验证（Node v26.3.0，DSH `0.2.2-rc.5`）**：类型检查通过；核心/独立 outbox/发布包/IM 契约串行测试 78/78（其中核心 64 项）；预算核心专项 5/5、真实 Host 预算与 `SIGKILL` 专项 2/2、Bash 64/64、290 文件的 `npm pack --dry-run` 资源与私有文件排除检查、文档本地链接与 `git diff --check` 通过。新增连续追加 200 回合测试，验证表面始终低于夹具高水位、超过 32 层 rollup 的官方原生重放及完整 compact 溯源。
  - 完整 `npm test` 未全量通过：历史 `0.2.0-rc.1` 夹具遇到瞬时 PID 的保守扫描拒绝，确认 PID 已退出后重新执行公开流程，三个历史版本均通过；现有真实 Telegram outbox 用例 30 秒超时并遗留测试 socket，测试进程结束后保留日志。该超时在隔离的原 HEAD `5347504` 上同样复现，未放宽生产恢复或投递校验。本次预算、compact 与恢复用例通过；全量日志 `/tmp/dsh-mbot-context-budget-fixes-test.log`，基线复现 `/tmp/dsh-mbot-context-budget-baseline-outbox.log`。

### 修复：手动 `compact` 失败残留陈旧维护 journal 且同进程 `/mbot recover` 误拒（Issue #2，2026-12-09）

- **缺陷现象与根因**：
  1. `plugin/compaction.js` 的 `runManualCompaction` 以 `failureSettlement: 'recover'` 调用 `runMaintenanceLifecycle` 且未提供 `abort` 端口：当 `compactNow` 执行失败（如摘要未缩小、模型返回非法 JSON、网络错误或用户取消）时，维护事务直接抛错退出，未进入 `plan` / `finish` 清理 `<stateRoot>/maintenance/<workspaceHash>/current.json`，导致磁盘留下 `kind: 'compact'`、`phase: 'running'` 且 `ownerPid` 为当前存活 Host（`dsh-web`）的陈旧 journal，阻塞后续 `/mbot dream`、`/mbot maintain` 等维护命令（`Bot transaction or maintenance needs recovery before repository maintenance`）。
  2. `recoverMaintenanceCompaction`（以及 `plugin/sleep.js` 的 `recoverSleepMaintenance`）仅通过 `isMaintenanceOwnerLive(record)` 判断属主进程是否存活，未区分“其他存活进程 / 当前进程仍有该维护任务在跑”与“同进程维护任务已结束但残留陈旧 journal”，导致 `/mbot recover` 永远报 `owner is still alive; wait for it to finish`，必须重启 `dsh-web` 才能恢复。
- **修复内容**：
  - **进程内活动维护注册表**（`core/maintenance/journal.js`）：新增跨 ESM 重载保留的进程级注册表 `registerActiveMaintenance`、`isMaintenanceOwnerCurrentProcess` 与 `isMaintenanceActiveInProcess`，按 `maintenanceId` / `workspace` / `botId` 精确跟踪当前进程内真正执行中的维护任务，并在最外层 `finally`（`barrier.release()` 之后）注销。
  - **手动 `compact` 失败/取消收口**（`plugin/compaction.js`）：移除 `runManualCompaction` 的 `failureSettlement: 'recover'` 并补充 `abort` 端口，使正常失败（模型错误、摘要未缩小、用户取消）在校验原生括号已闭合、刷新会话并完成来源审计后正常推进至 `flushed` 并清理维护 journal，同时继续向调用方抛出原错误；若原生 `compaction/start` 仍未闭合或 `flush` 失败则保留 journal 交由恢复。补充 `standaloneCompactionSlice` 过滤进入摘要前即报错的空 `start+end(error)` 对，与 `plugin/context-history.js` 一致。
  - **陈旧同进程 journal 恢复与明确错误指引**（`plugin/compaction.js`、`plugin/sleep.js`）：`recoverMaintenanceCompaction` 与 `recoverSleepMaintenance` 在 `isMaintenanceOwnerLive(record)` 为真时区分三类情形：（1）属主为其他存活进程 → 拒绝并提示对应 `PID` 与等待/重启该进程指引；（2）属主为当前进程且活动注册表 / `coordinator.maintenance` / `cell.activeMaintenanceCompaction` 仍在运行 → 继续拒绝；（3）属主为当前进程且已无活动维护任务 → 获取屏障、数据锁并二次核验 journal 一致性后按原原生括号/来源恢复路径安全结算清理，无需重启 Host。同步更新 [受管理对话摘要](docs/managed-compaction.md) 与 [睡眠维护](docs/sleep-wake.md)。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：
  - 新增 `tests/runtime.test.js` 回归覆盖：模型非法 JSON、摘要未缩小与取消均清理 journal 且不阻塞后续 `repositoryMaintenance`；`plan()` 阶段 `flush` 失败留下同进程 `phase: 'running'` journal 后可不重启 Host 通过 `/mbot recover` 清理；同进程 `compact` 真在跑时并发 recover 仍拒绝；同进程陈旧 `phase: 'running'` + 未闭合 `compaction/start` 可恢复补齐 `compaction/end`；异进程活属主继续拒绝并输出 PID 与重启提示，子进程退出后可恢复；同进程陈旧 `sleep` journal 可恢复而活动 `sleep` 仍拒绝。
  - `tests/runtime.test.js` 专项 `manual compact|sleep cohort|sleep/wake` 14/14（含子测试 24/24）、`npm run check:types`、`npm run test:core`（59/59）、`npm run test:outbox`（4/4）、`npm run test:release`（1/1）、`npm run test:im-contract`（9/9）、`npm run test:plugin`（107/107）、`bash tests/run.sh`（64/64）与 `git diff --check` 全部通过；未运行真实外部 API 模型或 Chromium GUI。

### 新增：所有者私人主 Session 接入 DSH 内置自动化任务（`schedule` 消息准入与受限 `schedule_*` 工具）（2026-12-08）

- **背景与问题**：DSH 内置的自动化任务（`@deepseek-ai/dsh-schedule` / `@deepseek-ai/dsh-tool-schedule`）在受管主 Session 上同时被两处拦住：（1）定时投递（`agent.followup` 进 `next-turn`）与外部变更通知 `[SCHEDULE CHANGE]`（`agent.inject` 进 `next-step`）使用 `source: { kind: 'schedule' }`，被 `plugin/messages.js` 拒绝；（2）`schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit` 不在 `foregroundTools` 白名单内，且原始 `dsh-tool-schedule` 具有全局 Host 作用域、`target: new_once / new` 会以 `bot.workspacePath` 为 cwd 创建绕过 MBot Runtime 闸门与审计的裸 Session。
- **变更内容**：
  - **消息准入与回退分流**（`plugin/messages.js`、`plugin/gate-driver.js`、`plugin/conversation-session.js`、`plugin/runtime.js`）：新增 `scheduleSource`、`scheduleNotice`、`nextStepSource`，仅在所有者私人主 Session 的 `validateSource` 放行精确形态 `{ kind: 'schedule' }`（拒绝额外字段/伪造来源，不并入 `operationalSources`），隔离域（`domainScope`）与 Worker 继续严格拒绝。阻塞/睡眠/准入失败回退时，将 `[SCHEDULE CHANGE]` 通知归还至 `next-step`，定时投递（`[SCHEDULE REMINDER]`）归还至 `next-turn`。
  - **受限 `schedule_*` 工具接入**（`plugin/gate-driver.js`）：将 `schedule_create`、`schedule_list`、`schedule_view`、`schedule_edit` 加入所有者主 Session `foregroundTools`，并通过 `tools/pre-execute`、单调 `guard` 与 `tools/post-execute` 强制约束：（1）仅限所有者私人主 Session（`agent.id === bot.mainSessionId`）；（2）`schedule_create` / `schedule_edit` 仅允许 `target: 'this_session'`，无条件拒绝 `new` / `new_once`；（3）`schedule_list`、`schedule_view`、`schedule_edit` 严格隔离为仅可见/可改目标为当前主 Session 的任务（`schedule_list` 按本 Session 过滤后精确分页）；（4）`schedule_create` / `schedule_edit` 在非 `danger-full-access` 模式下通过原生 `ask` 请求所有者审批。Worker 与隔离域保持零定时工具权限。同步更新 [消息准入](docs/message-admission.md)。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：
  - `tests/runtime.test.js` 专项 10/10 通过（含新增 2 项：`schedule` 投递/通知审计提交、睡眠回退分流至 `next-turn`/`next-step` 并在唤醒后单回合合并、伪造来源/隔离域/Worker 拒绝；`schedule_*` 工具 `new`/`new_once` 硬拒绝、非 Full access 审批拒绝/通过、Full access 放行、`schedule_list` 跨 Bot 隔离分页、`schedule_view`/`schedule_edit` 跨 Bot 拒绝及本 Session 更新；以及既有 `user-approval`、原生 Worker、ABI 重载、sleep/wake 与冷重启回归）。
  - `npm run check:types`、`npm run test:core`（59/59）、`npm run test:outbox`（4/4）、`npm run test:release`（1/1）、`npm run test:im-contract`（9/9）、`npm run test:plugin`（107/107）、`bash tests/run.sh`（64/64）与 `git diff --check` 全部通过；未运行真实外部 API 模型、Chromium GUI 或 `tests/runtime.test.js` 全量回归。

### 修复：headless Dreaming/tick/run 忽略 Web Models 页凭据导致 `MISSING_CREDENTIAL` 及静默失败（2026-12-08）

- **缺陷现象与根因**：DSH 的 `headless` profile（`@deepseek-ai/dsh-headless/cordis.patch.yml`）默认禁用 `@deepseek-ai/dsh-credentials-local`（`credentials.disabled: true`），只读启动环境与 `.env`。用户通过 Web Models 页将 API Key（如 `refs.DEEPSEEK_API_KEY`）存入 `$DSH_HOME/.credentials.yaml` 后，Web 主会话可正常调用模型，但 `/mbot dream`、`/mbot tick`、`/mbot run`、`/mbot sleep` 的 Dreaming 阶段及独立 `mbot dream|tick|run` 在 `core/headless/run.js` 中启动 `dsh --profile headless --patch patches/dream.yml|run.yml` 时因未启用 `credentials` 而报 `MISSING_CREDENTIAL`。同时，`core/headless/run.js` 仅输出 `final.text` 与摘要行；当模型在调用前失败且 `final.text` 为空时，实际错误原因只落在 `dream-reports/<run>.meta.json` 与 `.mbot/runs/<run>.stderr`，聊天区与 CLI 输出看不到具体错误码与诊断。
- **修复内容**：
  - 在 `patches/dream.yml` 与 `patches/run.yml` 中显式启用 `- id: credentials` / `disabled: false`（不写入 `config:` 字段，保留用户在 `$DSH_HOME/profiles/headless/cordis.patch.yml` 中对 `credentials.config` 的自定义覆盖，并保持 `authorization`/`deepseek-account` 禁用），使 headless 模式按 DSH 标准顺序（`$DSH_HOME/.credentials.yaml` > 启动环境 > `<cwd>/.env` > `$DSH_HOME/.env`）解析 API Key。
  - 在 `core/headless/run.js` 新增失败诊断摘要（`headlessFailureDetail`）：当 `failed` 为真时，依次提取已脱敏的 `final.reason.error`、runner `error` 事件、无正文时的 `stderr` 诊断/超时状态或 guard `violations`，直接输出至 CLI、`stdout`、`/mbot dream|tick|run` 错误卡片及 `/mbot sleep` 异常信息。
  - 在 `core/workspace/redact.js` 与 `core/transaction/render.js` 增加 `$DSH_HOME/.credentials.yaml` 凭据提取（覆盖 `refs:` 标量/块值及 `records:` 敏感字段，跳过非敏感元数据），确保通过 Web Models 页保存的非 `sk-` 密钥同样在 transcript、dream-reports、审计元数据与命令输出中脱敏；同步更新 [headless 工作流](docs/headless.md) 与 [README](README.md)。
- **验证（Node v22.23.2，DSH `0.2.2-rc.5`）**：
  - 新增核心测试验证 `patches/dream.yml` 与 `patches/run.yml` 在真实 `dsh --profile headless --dump-config` 中启用 `credentials` 且保留自定义 `credentials.config.path`，并通过本地回环 HTTP 桩验证仅存放在隔离 `$DSH_HOME/.credentials.yaml`（`0600`）中的 `DEEPSEEK_API_KEY` 被真实 headless `dsh` 解析并随请求发出（无外网请求、无 `MISSING_CREDENTIAL`）。
  - 新增 `runHeadless` 与 `/mbot dream` 命令测试覆盖 `MISSING_CREDENTIAL`、runner `error`、纯 `stderr` 失败、guard 违规透出以及 `.credentials.yaml` 密钥脱敏。
  - `npm run check:types`、`npm run test:core`（59/59）、`npm run test:outbox`（4/4）、`npm run test:release`（1/1）、`npm run test:im-contract`（9/9）、`npm run test:plugin`（107/107）、`bash tests/run.sh`（64/64）、`npm pack --dry-run`（含 `patches/dream.yml` 与 `patches/run.yml`）与 `git diff --check` 全部通过；未运行真实外部 API 模型、Chromium GUI 或 `tests/runtime.test.js` 全量回归。

### 修复：DSH 权限预设切换（`user-approval`）导致回合拒绝与重复排队执行（2026-12-07）

- **缺陷现象与根因**：在 DSH 中切换权限预设（如授予 Full access 执行 `/permission danger-full-access`）时，`@deepseek-ai/dsh-user-approval` 的 `ApprovalService.setPolicy(agent, policy)` 会通过 `agent.inject()` 向原生 `next-step` 队列注入一条 `source: { kind: 'user-approval' }` 策略切换通知（不立即唤醒回合）。当用户发送下一条 prompt（进入 `next-turn`）并触发回合时，DSH 同时 claim `next-step` 的 `user-approval` 与 `next-turn` 的用户输入；由于 `plugin/messages.js` 的 `operationalSources` 缺少 `user-approval`，准入阶段报错 `Message producer user-approval is not admitted to this managed conversation`，回合在 `step/start` 前失败且界面无回复。同时，`restoreAgentClaims` / `parkAgentMessages` 将全部未派发 claim 一并归还至 `next-turn`，导致原本属于 `next-step` 的 `user-approval` 通知与用户原 prompt 一同出现在待发送队列中；用户关闭第 1 条待发送通知后，原 prompt 仍留在 `next-turn`，再次发送同一 prompt 时触发连续两个回合重复执行。
- **修复内容**：
  - 将已核实原生生产者 `user-approval` 加入 `plugin/messages.js` 的 `operationalSources`（私人主 Session 与 Worker 准入，`domainScope` 隔离域保持严格拒绝），同步更新 [消息准入](docs/message-admission.md)。
  - 扩展 `plugin/dsh-adapter/agents.js` 的 `restoreAgentClaims` / `parkAgentMessages`，支持通过 `isNextStep` 区分归还目标；私人会话与 Worker 在阻塞/准入失败回退时将 `operationalSource` 通知归还至 `next-step`、其余输入归还至 `next-turn`，避免阻塞唤醒后把运行通知误展示为待发送用户消息或拆分为独立模型回合（非运行态未准入来源与隔离域行为不变）。
- **验证（Node 24.22.3）**：
  - 专项准入与回退测试 12/12 通过（覆盖空闲切换 Full access 后单回合执行与重载回执、回合中途切换、睡眠阻塞后回退至 `next-step`/`next-turn` 并在唤醒后单回合合并、非准入来源回退及隔离域继续拒绝 `user-approval`）。
  - `npm run check:types`、核心/outbox/发布包/IM 契约测试 71/71、Bash 回归 64/64 及 `git diff --check` 通过。
  - 注：同机全量 `npm test` 日志 `/tmp/mbot-user-approval-full.log` 中 `tests/runtime.test.js` 新旧准入等 371 项通过，另遇 4 项与本次改动无关的本地环境失败/超时（`tests/plugin.test.js` 3 项冻结 v1 `historicalJournalBridge` 的 `openTurn` 失败；`tests/runtime.test.js` 1 项 `outbox actual maintained Telegram Controller` 因本地未预置 `/tmp/mbot-im-repair-eb9e-final-artifact/result.json` 首次现编超过 30s 触发超时并滞留代理句柄）。未执行真实 GUI/安装矩阵或发布。

### IssueQ 当前事务、消息、配置和恢复交付（2026-12-07）

部署评估：polaris-debian 当前服务运行 Node 22.23.4，低于本包要求的 Node 24.9。已准备的 ARM64 组合 Host 在 RUN-81083562 的 HTTP 阶段达到 800 秒期限（exit 124，未产生 HTTP 完成报告）；新源/u转换 RUN-ba00139a 的 source apply 被 SQLITE_VIRTUAL_TABLE_UNSUPPORTED 拒绝。两者没有完整验收/交付证明，生产服务、原备份和现有 profile 保留，不部署失败或未完成的产物。设备上旁置的 Node 24 与安装准备不代表生产已升级。Worker 摘要与私有评测工具各自通过独立 QA，但尚未通过新候选 CI/交付；真实记忆模型质量评测、IM/peer 与公开域仍未完成。R5 继续暂缓。

- 统一 journal source `6254bf1f0f72320e0701cc48047568481efb960b`，独立 QA `QA-6926fdce`，集成 `INT-198f9f4d-b6a2-40a6-9553-213dd982c6fe` / CI `CI-8a6a938e-6ff4-4312-9e9b-d938cdae4430` 已正式交付。当前生命周期/策略/必需证明、原生 marker、工作树外私有 publication anchor 和冻结历史 reader；真实发布/清除崩溃与单次恢复通过。
- 可信 Host outbox source `51c5b9543b303e3666bb8a76dbd670d1429e588f`，独立 QA `QA-d36e3435`，集成 `INT-b6f76a74-9a0d-46fa-b50a-fe291ce5f133` / CI `CI-d9e886e9-a391-4579-ac46-f50c8f7fc4fb` 已正式交付。每次 enqueue/deliver/ack 联合重验原生/Git/journal，持久绑定目标、正文、attempt 与不确定阶段；源码/包及本地真实 SDK/进程崩溃恢复通过，未向真实 IM 账户发送。
- 完整配置编辑与 Chromium source `d040a1a24d147d655228c1ebc4731af02a8852e0`，独立 QA `QA-d60ab805`，集成 `INT-b03611c3-419f-496e-b780-6f98ae5c5248` / CI `CI-ac16adba-ec0a-4b1d-b35f-856c3c509e00` 已正式交付。官方 ConfigEditor CAS、Runtime 有效值与原主 Session 模型选择、凭据掩码和部分成功；新确切源码 280 个包文件字节、双窗口/重连/重启/A-B/开关/卸载的真实 Chromium 及四安装通过。
- 联合恢复 source `70e5185b8c746bc8e702413260c3554ee90da2c0`，独立 QA `QA-ba0056d4`，集成 `INT-f9853def-6d4a-4336-94a1-a075a950617f` / CI `CI-5f258444-603a-4f3f-9ce4-aacf51d7dc72` 已正式交付。测试仅在 PID/start/boot 确切退出且 Git/工作树/journal/私有 proof 未变后重试公开恢复；生产活/未知写者拒绝保持。两 Host、过期 Worker、并发 Inbox/配置、实体状态、实际 Web 重启及浏览器退出后的恢复联合验收通过。

各确切候选完整回归通过后才由 delivery receipt 合入本地开发分支。原失败/超时记录仍保留；开发包版本仍为 `0.2.0-rc.1`，未创建 tag 或 npm 发布；dev 远端同步由本轮最终 Git 核验确认。Host 两层组合 ARM64、完整真实来源新转换、域生命周期/公开准入、真实 IM/peer 与实际私有模型评测继续待办，R5/Bash SDK 缺口/生产扫描器清理继续暂缓。后面的早期阶段记录反映当时状态。

### IssueQ 已交付的 Host 与 IM 维护层（2026-12-07）

- 历史 reader 隔离与 drain/真实进程重启交接 source `1fb87582802b7bdf6a3782b9f8808810f3eba47d`，独立 QA `QA-bc3b21a1` 与集成 `INT-e44ce11c` 已交付；source/tarball 验证原 Session、Inbox、checkpoint、回复和摘要证明，跨 ABI 原位升级分支删除。统一 journal 仍待交付。
- Host 原语 source `bb0e40a215f19c034703b5b65528087d9684263a`，独立 QA `QA-ab4c2523`、集成 `INT-a182ff5c`；公开暂停/无消息 wake/每 Session contributor 隔离及实际 SIGKILL 恢复通过，见 [固定来源与证据](docs/host-primitives.md)。
- Host 安全层 source `6d7a499c5a3dca5d1a98ee0e5506174875c393d6`，独立 QA `QA-586cd7e0`、集成 `INT-176bff14`；全部 npm undici 固定 8.14.1，强制 exec launcher 在 Host 导入前调用公开 install() 替换 Node 内置 Web APIs。新 Node 24.9/24.22.3 HTTP forward、HTTPS CONNECT、SDK/Inbox 与完整安装字节通过；旧完整维护 Host 回归/四安装证据 hash 已复核，未冒称重新执行。公告刷新受 GitHub 403 限速，依据已验证的日期快照；见 [安全安装与证据](docs/host-security-install.md)。两层组合产物和 Polaris ARM64 仍待验收。
- IM source `9e2a7480d9cd45608b74c9c37e1bb04d77bd6f77`，独立 QA `QA-61178624`、集成 `INT-b1d99b78`；维护 IM `5.12.0-mbot.2` 与 QQ SDK `1.0.4-mbot.1` 保持持久 external 模式，只有 token/gateway、socket 与真实应用回调全部 drain 后才替换 Runtime。9 契约、13 生命周期、8 本地真实 SDK 专项和独立重建/rc.5 安装后 822 文件一致通过，见 [IM 契约](docs/im-platform-contracts.md) 及 [证据](docs/im-platform-evidence.json)。未执行真实账户投递或 Polaris 部署。
- 每个上述 source 均由确切候选的真实完整 npm test CI 验证，并经 IssueQ delivery receipt 更新本地集成分支。开发包版本仍为 rc.1，新 tag/推送/npm 发布尚未执行。完整 P2 GUI、真实安全数据转换、域维护/公开准入、outbox/peer 与私有实际模型评测仍在 TODO；R5、Bash SDK 缺口和扫描器清理继续暂缓。

### DSH 生命周期与 undici 修复兼容核验（2026-12-07）

- 独立 IssueQ QA 复核官方来源、公告及 rc.5/alpha.4 原生矩阵，并纠正 alpha.4 sessionAutoResume 的启用范围：它是默认关闭的可选项，此次默认 Host 未启用。修复提交 `e93a9da` 保留 SDK 实现/固定清单字节，重新 QA 的类型与核心 43/43 通过；确切候选完整 CI 为 Node 397 通过、1 真实模型跳过，Bash 64/64，通过后由 IssueQ delivery receipt 交付并快进本地 dev。未部署 polaris、未创建发布 tag 或发布。
- 核验 npm 当前 rc.5、已知 alpha.2 和当前 alpha.4 的官方发布包、公开类型/源码及独立 Host 实际依赖。rc.5 固定 undici 8.11.2，alpha.2/alpha.4 均固定 8.12.4；维护者最新公告要求 8.14.1，所列版本仍分别适用 24/13/13 条未修复公告。alpha 的 Node 要求为 `^24.22.3 || >=26.13.1`。固定 integrity、源码 hash、CVE/范围/修复版本见 [SDK 兼容核验](docs/sdk-compatibility.md) 和测试证据清单；没有用 override 或改上游结算宿主修复。
- 三版真实默认 Web Host 均验证官方 Controller/preset：minimal 可省略自身指令贡献者，但不能排除祖先全局 agent-instructions；warm maintenance 期间输入只入原 Inbox、whenIdle 等待、释放后单次执行；真实 flush → SIGKILL → 新 OS 进程 resolve 保持原 Session/完整 Inbox，但空维护仍是 0 turn/0 模型。公开暂停/无输入 cold wake 仍缺失；alpha.4 的 sessionAutoResume 会新增续跑消息，不替代该契约。能力探测拒绝把任意同名 wakeSession 视为官方能力，额外域保持 reserved，写者/日志/锁/Git/恢复边界未放宽。
- 新 `test:sdk-compat -- --dsh <独立 Host 绝对路径>` 使用指定 Host 的 SDK 和隔离无 key fixture，校验 engines/实际 undici/发布源码 hash，保存原生行为证据；rc.5 使用 Node 24.9.0，两个 alpha 使用官方 integrity 核验的 Node 24.22.3。三个原生矩阵均通过，类型、核心 42/42、语法/文档链接通过。rc.5 source/tarball 完整安装/运行/卸载通过；alpha.2/alpha.4 的 source 安装被官方 installer 按本包 engines.dsh 拒绝，tarball 未执行，不豁免、不宣称兼容。保留 rc.5 peers/engines/CI 支持范围，安全升级与 P1 原生依赖仍外部阻塞。
- 证据目录 `/tmp/mbot-sdk-compat-evidence`，安装产物 rc.5 `/tmp/mbot-plugin-install.mpZ78G`、候选拒绝 `/tmp/mbot-plugin-install.FBpFge` 与 `/tmp/mbot-plugin-install.ySvJZF`。首轮网络下载、Web preset 夹具和候选包边界拒绝的失败均保留，修正后才完成有效矩阵；未运行 GUI、R5 或重复全仓回归。未创建 tag、推送或发布。

### Bot 数据配置表单与并发保存（2026-12-04）

- Plugins → MBot 的每个实例新增“编辑配置”，覆盖全部 11 个数据配置项；显示保存值、有效值与来源，支持恢复默认。后台刷新保留草稿，显式重载才替换编辑；断线禁写，版本冲突保留输入。只提交改动字段，已脱敏字段仅可清除，返回值不暴露凭据。
- owner-only 配置请求必须携带登记 revision 与配置内容版本；核心在双锁内按原始文件字节复核版本，普通 Git HEAD 前进不造成配置冲突。无变化保存不新增提交；Git 提交失败恢复原始配置字节与目标索引，未结算 turn/维护仍拒绝保存。只读快照按 Bot 隔离错误，不激活 Agent。
- 按最新开发范围移除旧格式迁移、冻结 reader 和跨 ABI 升级的兼容收尾 TODO；既有事务与恢复保护保留，Bash SDK 缺口继续暂缓。Runtime 配置、多模型凭据引用与 DSH 实体编辑仍在 P2，本阶段只交付 Bot 数据配置。
- Node 24.22.3 完整 `npm test` 通过：397 项 Node（396 通过、1 真实模型跳过）、Bash 64/64，日志 `/tmp/mbot-config-full.log`。最后补齐目录检查、原始字节版本和提交失败回滚后，5 项专项通过（`/tmp/mbot-config-final-scope-5.log`）；类型、语法、文档链接、包资源与 `git diff --check` 通过。
- tarball/source/Git/Web tarball 四类安装通过（`/tmp/mbot-plugin-install.4VXQTY`、`/tmp/mbot-config-install.log`）。最终 agent-browser/Chromium tarball 流程覆盖创建 → 原主 Session → 编辑/保存/恢复默认、非法输入、双窗口过期拒绝/草稿保留、环境来源、A/B 隔离、断线重连、Host 重启、开关和卸载；确认无模型回合（`/tmp/mbot-gui-config.9ExugE`、`/tmp/mbot-config-gui-final.log`）。新脚本为 `test:gui-config`，浏览器/DSH 状态均在隔离临时目录。
- 新界面脚本的早期失败来自原生引导确认/关闭动画、列表加载、`tabId` 定位和开关状态未落定，最终改为真实控件及状态条件后通过；保留 `/tmp/mbot-config-gui-1.log` 至 `-9.log`。提交失败专项最初匹配英文 Git 文案，被中文环境拒绝，改验真实退出状态；失败日志 `/tmp/mbot-config-final-scope-2.log` 保留。未调用真实模型 API 或进行 R5 长期观察。

### P2 配置内容 CAS 与编辑接口（2026-12-07）

- 数据配置新增原文件字节/存在状态的 `config-v1` 版本和双锁内 CAS，管理 descriptor v2 强制携带版本与独立 registry revision。同 revision 的旧表单拒绝，不受无关业务 HEAD 前进影响；相同值不改写文件/注释。保存前单独验证仓库值，非法值不能借环境覆盖通过；Git 提交前失败恢复原配置并只复位其 index，已提交的回执失败不撤销配置。
- Plugins → MBot 增加数据配置草稿、默认/有效值/来源、显式载入/保存与失败草稿保留；Runtime 两字段通过官方 `configForms.mutate` 固定 namespace revision 保存。多个原生 provider 的模型和凭据只投影引用/状态/来源及固定掩码；key、连接及新增模型继续由 DSH Models 页管理，没有手改 profile YAML。三类保存各自结算，不提供跨插件原子事务。
- owner-only 数据/模型写入共用 BotCoordinator、原生 Agent 维护与双锁；原主 Session 模型通过官方 `Agent.model.select` / `SessionStore.flush` 持久化，旧模型 CAS、非法 catalog 与忙碌拒绝，flush 失败保留已记录选择。真实 Controller hook 的模型切换说明只按原生旧 header、本步选择、官方 source/正文精确校验，未增加外部输入、Worker 或域来源许可。核心可选 CAS 保持 CLI/headless 调用兼容，原写者/日志/锁/Git/恢复边界与 R5 暂缓范围不变。
- 模块契约和公开声明见 [管理面板](docs/management.md)。完整 Chromium 编辑、重启、A/B、多标签页、重连、开关和卸载留给后续 `p2-gui`；本任务不宣称 GUI 全流程完成。
- **Node 24.9.0 验证**：完整 `npm test` 通过（399 项 Node：398 通过、1 真实模型跳过、0 失败；Bash 64/64，`/tmp/mbot-p2-config-full.log`）。最终专项 5/5、类型、语法、模块链接、包资源与 `git diff --check` 通过（`/tmp/mbot-p2-config-final-verified.log`）。源码/tarball/Git/Web tarball 四类实际安装全部通过（`/tmp/mbot-plugin-install.6tidXu`、`/tmp/mbot-p2-config-install.log`），Web probe 直接验证真实 Credentials/Settings/LLM/Session 调用链、内容 CAS 与原主 Session 模型事件；未使用真实 API key、运行 Chromium 或 R5。
- 首轮原生测试误用 Session 对象上的 flush，按公开 SDK 改用 `SessionStore.flush`；原生维护公开状态仍为 idle，测试断言失败后的释放路径改为 finally，未改生产拒绝。真实 Controller 模型切换 hook 暴露续聊说明的兼容缺口，经精确校验修复并复验。初次失败/中断证据保留在 `/tmp/mbot-p2-config-target.log`、`/tmp/mbot-p2-config-target-final.log` 和 `/tmp/mbot-p2-config-official-notice.log`，不计为通过。

### Bash SDK 缺口登记为已知缺陷（2026-12-03）

- 将固定 DSH `0.2.2-rc.5` 的 Bash 受管范围生命周期、持久归属和后端能力接口缺口标为已知缺陷，链接上游 [Discussion #14809](https://github.com/deepseek-ai/deepseek-harness/discussions/14809)。接口跟进与依赖它的扫描器清理移出执行 TODO，暂缓；现有扫描、writer scope 与 journal 恢复边界保留。
- 同步架构与实施方案；统一 journal、历史 reader 隔离和 drain/重启交接仍记录为未完成。文档调整不代表缺陷修复或核心重构全部完成。
- 已核对上游 Discussion 正文，111 条本地文档链接、原章节锚点、`npm pack --dry-run` 与 `git diff --check` 通过；本阶段仅改文档，未重复业务或 GUI 回归。

### 写者范围确认与 Host drain 端点保留（2026-12-03）

- Host CLI 子进程通过核心 `requireManagedExit` 仅在公开 `waitForExit()` 返回 `true` 后释放 `active` 归属；未确认时拒绝成功回复，Host 卸载报告聚合 drain 失败。代理新增独立停止准入操作，Host 先停止入口，再等待核心操作/lease/初始化/已登记子进程，最后释放 listener；第二个代理不能在子进程观察尚未确认时接管端点。
- 真实 Bash 后代夹具确认直接命令结果为 0 时管理范围仍非空、后代存活，释放后代才确认范围退出；当前公开 ShellExecution 不提供范围观察/持久归属，Cordis 调用方隔离也不改变执行器定义处依赖。所需上游契约列于 [原生 Runtime](docs/native-runtime.md#bash-写者归属的-sdk-依赖)，不把夹具捕获的句柄冒充生产能力，扫描器与旧 journal 暂不删除。
- Host/原生 Bash 专项 5/5、类型检查通过。首轮夹具清理在 root dispose 后访问已移除的 subprocess 服务；早期完整回归又暴露同类 mbot 服务引用问题，最终改为持有原公开 provider/Host 引用并只 dispose 本插件，专项通过。失败日志 `/tmp/mbot-writer-port249.log`、`/tmp/mbot-writer-port-full249.log`，专项 `/tmp/mbot-writer-port-final249.log`、`/tmp/mbot-writer-port-drain249.log`。
- 最终 Node 24.9.0 完整 `npm test` 通过：395 项 Node（394 通过、1 真实模型跳过、0 失败），Bash 64/64；类型与 `git diff --check` 通过，日志 `/tmp/mbot-writer-port-final-full249.log`。未改 GUI、依赖或安装入口，未重复浏览器/安装验收。

### Actor 关闭期间的代理准入（2026-12-03）

- 修复 Actor `close()` 先等待进程内数据调用、后撤销代理导致的迟到 CLI 准入窗口：关闭立即撤销代理准入，共同 drain 已接受请求后才撤销 journal 权限、释放父 turn 结算。重复关闭共用同一完成 promise，已有写入继续保留原权限直至结束。
- 真实 CLI 专项覆盖锁内阻塞写入、关闭期间旧环境请求立即拒绝、父 turn 不提前结算、已接受写入完成后单次提交；未移除旧写者扫描或扩大 Worker 工具范围。
- Node 24.9.0 的 Actor/Worker/代理专项 40/40，通过完整 `npm test`（393 项 Node：392 通过、1 真实模型跳过；Bash 64/64），类型与 `git diff --check` 通过。日志 `/tmp/mbot-actor-admission249.log`、`/tmp/mbot-actor-admission-full249.log`；未更改 GUI/包入口，不重复安装与浏览器验收。

### 核心重构写代理字节所有权与端点关闭验收（2026-12-03）

- `HostWriteProxy` 在排队前独立捕获 argv，拒绝非文本 stdin，签发时 clone/freeze Actor snapshot，避免调用者在接收后修改实际操作却沿用旧幂等指纹。旧协议、scope、Host generation 与撤销规则不变；新增只读 `pendingRequests` 观察，不宣称零计数证明全部写者静止。
- listener 启动被单次 promise 拥有，关闭立即拒绝准入并等待尚未完成的启动，禁止关闭后迟到 bind；未发布 listener 不接收请求，同一对象不能改绑端点目录。启动不再 unlink 占用路径，第二个代理不能移走活 Host socket；并发关闭共用单一 completion。
- 关闭先断开客户端、drain 已接收写入与响应处理，再释放 listener，端点保留到最后交接；删除 Node 原生 Unix server close 后的重复 unlink，避免删除之后新建的端点。补实际 CLI 断连但已接收 mutation 仍完成、等待期间第二 Host EADDRINUSE、argv/Actor snapshot 后改不生效、启动/关闭竞态等测试；未删除或放宽旧全进程扫描，Bash/其他写者整体证明继续在 TODO。
- **Node 24.9.0 验证**：代理专项 7/7；最终完整 `npm test` 通过（393 项 Node：392 通过、1 真实模型跳过、0 失败；Bash 64/64，`/tmp/mbot-proxy-endpoint-final-full249.log`）。四类安装（`/tmp/mbot-plugin-install.TR1M4U`）、类型与 `git diff --check` 通过。真实 tarball Runtime GUI 完成 CLI/停用、崩溃重启、同 Session 恢复、原生 Worker 上下文/单次结算与多窗口（`/tmp/mbot-gui-runtime.Iqz5u5`、`/tmp/mbot-proxy-endpoint-gui249.log`），修正旧脚本双语 Continue 与真实 pointer focus，未改产品流程。
- 首次代理修补后完整回归也通过，进一步审阅发现 listener 仍早于数据 drain 关闭；补强端点保留断言并调整顺序后重新跑上述最终回归。受管端点的验证不扩展为同 UID 恶意外部代码的安全沙箱；原生 Bash、其他写者与旧 journal 的退出仍须各自完整证明。

### 核心重构维护来源/计划/报告收口与 Conversation 验收（2026-12-03）

- 域 Dreaming 的固定来源/增量候选、无工具请求、逐行编辑/预算/脱敏验证、知识版本重推、报告/checkpoint 全链认证，以及域 compact 的来源/原生 replacement 认证和派生恢复，均迁入 `core/maintenance/`；域共用持久事务与既有维护 journal v1–v3 存储迁核心，格式、提交意图、双锁/marker、未知修改拒绝和单次结算保持。Host/事务桥/CLI/睡眠与查询调用者已切换，删除八个旧实现文件。
- `dsh-adapter/maintenance-evidence.js` 只绑定当前受信任的 native/Git 历史读取和官方 source-cut 验证；核心必须取得该证据端口，不从展示收据或裸 hash 合成来源，且无 SDK/Host 导入。原生权限、Model/Agent/Session 生命周期仍由 Host 管理；这不是对抗同权限 Host 代码的沙箱。统一 Conversation 的上下文、工具、摘要来源/封存、维护 lifecycle 与来源策略实际链路已验收，对应 TODO 项结算；写者、统一 journal 及 HMR/drain 重启仍未完成，公开额外域保持 reserved。
- 冻结实际提交 `027551e3632b0ca7d3343418d49cb01e339a3392` 的 core/plugin/package 源码（225055 字节归档，源码版本 0.2.0-rc.1），只调用旧只读捕获/计划/报告恢复，不激活旧 Host。固定 commit/hash 与清单绑定；在同一真实原生/Git 候选上比较新旧 capture、辅助请求、编辑计划、知识版本和已提交 checkpoint，结果一致；原生持久常规文件 hash、Agent ID 集合和模型数量均不变。压缩归档只在 tests，生产 pack 不含参考代码。
- **Node 24.9.0 验证**：最终完整 `npm test` 通过（389 项 Node：388 通过、1 真实模型跳过、0 失败；Bash 64/64，`/tmp/mbot-maintenance-core-final-full249.log`）。迁移专项 14/14、冻结真实 reader 对照 1/1 通过；类型、源码链接、`git diff --check`、四类安装（`/tmp/mbot-plugin-install.L2juor`）与新资源/旧文件缺席/测试归档不入包通过。真实 tarball 摘要 GUI 验证来源、Git checkpoint、重载和独立维护（`/tmp/mbot-gui-compaction.ssJXjI`、`/tmp/mbot-maintenance-core-gui249.log`）。
- 初次全回归 389 项中 387 通过、1 跳过、1 因 PID 2544491 不可检查而拒绝；事后该 PID 不存在，不证明原现场恢复。发现上一阶段延长的是旧重复循环，插件主恢复 helper 仍只有 0.5 秒；合并重复逻辑并将实际观察改为最多 5 秒，仍只有退出/zombie 且 HEAD/工作树/journal 未变才重试公开 API，活/不明写者仍拒绝。最终全回归通过，初次失败日志 `/tmp/mbot-maintenance-core-evidence-full249.log` 保留。迁移生成时变量 authority 与局部授权 Map、方法签名被机械替换冲突，语法/import 检查发现并修正后才开始有效验收；未把生成失败计作通过。

### 核心重构共用维护控制流与私人原生维护闭合（2026-12-03）

- `core/maintenance/lifecycle.js` 接管准备 → 执行 → 封存 → 提交 → 发布/刷新 → 结算/关闭及无模型恢复；域 Dreaming、域 compact、私人 compact、headless Dreaming/事务均接入实际调用链。模型提案仅提交前可中止，域原生摘要失败也先审计结果再抛错，私人旧契约失败保留 journal 待恢复，headless 保留真实子进程 rc、guard、失败提交/计数与推送。核心不导入 Host/SDK，不新建 Session 或改旧持久格式。
- 私人 compact 使用官方 ManualCompactAgentContext，将真实 Agent.runMaintenance 保持到 journal flush、来源校验、上下文刷新和最终清理；冷恢复也在原生维护内补认证 closer 并结算，禁止重新执行模型或 native replacement。新增真实 Agent 流程验证 journal/native flush 在维护回调内、journal 清理后才释放，保留同 Session；域 source/plan/report 算法及统一 journal/写者迁移继续在 TODO。
- 测试中剩余直接恢复调用接入已有同现场重试辅助函数（Runtime/Plugin 各 19 处，AST 修改避免触及生成夹具字符串）；仅在报告 PID 明确退出或内核 zombie 后、HEAD/工作树/journal 不变时重走公开 API，观察窗口最多 5 秒，活着/不明写者仍拒绝，全部原有失败/单次结算断言保留。生产扫描与权限范围未放宽。
- **Node 24.9.0 验证**：完整回归 388 项 Node 中 386 通过、1 真实模型跳过、1 因 PID 2461831 不可检查拒绝；事后该 PID 已不存在，独立补跑恢复/私人维护专项 2/2 通过，不证明原清理现场已恢复。日志 `/tmp/mbot-maintenance-lifecycle-full249.log`、`/tmp/mbot-maintenance-lifecycle-recovery-final249.log`。此前域/compact/历史专项 55 项（54 通过、1 真实模型跳过）、私人/headless/历史入口补充专项 6/6 通过；初次新测试在 Context 释放后恢复 ctx.sessions 引用失败，改保存原服务引用后通过，未改产品行为。
- Bash 64/64、类型、四类安装（`/tmp/mbot-plugin-install.FmwtrQ`，要求新 lifecycle 入包）、文档源码链接与 `git diff --check` 通过。安装包真实摘要 GUI 验证原生来源、Git checkpoint、重载及维护闸门（`/tmp/mbot-gui-compaction.zKwvYr`、`/tmp/mbot-maintenance-lifecycle-gui249.log`）；完整回归的环境间歇拒绝待办继续保留，不宣称整体迁移完成或全回归全绿。

### 核心重构统一上下文规划与摘要证明算法（2026-12-03）

- `core/conversation/reconcile.js` 统一私人/Worker/域原生 surface 的系统提示更新、旧上下文快照替换和知识版本变化后的摘要退役；域 presentation 并入共享 context。旧私人 context 与 domain-context Host 桥合并为 `dsh-adapter/prompt.js`，仍持有最新原生 cut、scoped context masks、消息/工具来源校验与 append 操作；普通最终模型请求只校验、不改写，上游未提供完整来源语义的文案检查继续保留。
- 摘要来源范围/发送者归属/复用/渲染/退役/原生括号与 replacement 封存算法迁入 `core/conversation/compaction.js`，域消息信封与正文指纹算法迁入 `core/conversation/message.js`。所有 Host、事务桥与测试调用者直接使用核心；删除四个旧 context/domain-context/compaction-data/domain-message 实现文件。核心无 Host/SDK 反向依赖，安装检查要求新资源并拒绝旧文件入包；独立 Dreaming/compact 维护流程及统一 journal 仍在 TODO。
- **Node 24.9.0 验证**：最终插件完整 99/99 通过（`/tmp/mbot-context-prompt-plugin-final249.log`），最终原生/域/历史归档/checkpoint 专项 13/13（`/tmp/mbot-context-prompt-recovery-final249.log`），Bash 64/64、类型、四类安装（`/tmp/mbot-plugin-install.YA6nhY`）、文档源码链接及 `git diff --check` 通过。安装包真实 GUI 验证摘要来源、Git checkpoint、重载与 standalone 维护闸门（`/tmp/mbot-gui-compaction.jJfXBM`、`/tmp/mbot-context-prompt-gui249.log`）；沿用已验证的双语 Continue 与真实 composer focus，未改产品流程。
- 完整回归三次分别为 387 项中 385/385/384 通过、1/1/2 失败、每次 1 真实模型跳过；失败均为 `/proc` 保守拒绝 PID 2161360、2189544、2266589、2297534，未放宽生产检查。事后这些 PID 已不存在，不能证明已清理的原 fixture 恢复成功。最后将私人快照/outcome 与 checkpoint 测试的遗漏调用接入原场景重试：只在准确 PID 已退出/内核 zombie、HEAD/工作树/journal 保持不变时重走公开 API，原本期望的许可进程/缺失限额/单次结算断言保留。辅助函数首次假定二次查询仍有 journal，被测试发现并修正为记录明确 absent；最终相关文件/专项通过，但不把补跑作为前三次完整回归通过。日志 `/tmp/mbot-context-core-full249.log`、`/tmp/mbot-context-prompt-final-full249.log`、`/tmp/mbot-context-prompt-serial-full249.log` 保留，环境间歇拒绝待办继续保留。

### 核心重构历史归档/GC 联合验收（2026-12-03）

- 冻结实际版本 CLI 生成的 0.1/rc.1/dev Git bundle，当前 Host 直接 clone/import，不重新 init。每版私人原生 Inbox 回合、checkpoint/回复封存、手动 compact 后，通过真实 `mbot maintain` CLI 注入 SIGKILL（0.1/dev 部分 rename；rc.1 已提交未结算），GC 在未恢复时拒绝；Host `recover-archive` 补原计划，重复恢复无新提交。归档/GC 后可达旧 metadata blob、checkpoint、回复 ID/目标/正文保持一致，Runtime 重载不调用模型，同一 Session 继续回合且知识 epoch 不变；人类自定义文档与冻结 bundle hash 保留。
- 每版内部域 fixture 完成原生 remember → 域 Dreaming → 手动 compact → 正式归档/GC → Runtime 重载：发送者/域/replyRoute 原回复、上下文、Dreaming cursor 与摘要来源 catalog 可验证；再次 dream 为 empty 且零模型，新候选只消费一次并绑定旧 checkpoint，私人记忆不变。额外域公开 reserved 不开放；Runtime 模块重载证据不宣称真实 Host 冷交接，后者仍由后续迁移验收覆盖。
- 原历史私人 CLI 兼容场景增加正式 archive/GC 后实际 headless Dreaming 与 data-subprocesses 中断恢复，继续保留 PAUSED、单次提交和自定义文档；归档涵盖 daily 域记录，正文过滤保留原域归属，运维文档修正此前“只移动私人记录”的不准确表述。
- **Node 24.9.0 验证**：联合专项 12/12 通过（`/tmp/mbot-historical-archive-joint249.log`），私人 CLI 真 SIGKILL 专项 4/4、域专项 4/4 也分别通过。初次私人辅助模型 fixture 错把私人 sources 数组当域对象，summary 严格拒绝；修正测试模型请求解码后通过，未放宽生产校验。类型与 `git diff --check` 通过；本阶段仅测试/文档，未重复上一阶段已通过的完整回归、安装和 GUI。TODO 的正式归档/GC 联合验收项已结算，写者、上下文/维护算法和 journal/HMR 迁移继续待办。

### 核心重构正式仓库维护入口（2026-12-03）

- 归档/恢复/普通 GC 共用 `core/maintenance/control.js` 严格请求解析；离线 `mbot maintain`、稳定 Bot ID 的 `botctl maintain` Host IPC 与私人 `/mbot maintain` 接通。任务 archive 保持原语义，额外域所有者命令继续拒绝。Host 持有 BotCoordinator 与固定现有 Agent 的原生维护屏障，维护期间禁止新附着，复核 Bot 绑定；关闭取消并 drain，IPC 断连不取消已交付操作。
- GC 固定独立 canonical Git 仓库，屏蔽 ambient Git 路径重定向，Git 子进程继承双锁且前台完成；拒绝运行内许可/代理身份、非法选项和未结算事务。归档仍按原持久计划恢复，未知数据与证明拒绝保留；历史 checkpoint/reply/域维护归档与 GC 联合验收继续在 TODO，不宣称整体核心重构完成。
- **Node 24.9.0 验证**：完整 `npm test` 通过（378 项 Node：377 通过、1 真实模型跳过、0 失败；Bash 64/64，`/tmp/mbot-maintain-full249.log`）。最后的附着/IPC 断连/统一运行内拒绝补强后专项 4/4 通过（`/tmp/mbot-maintain-last249.log`），未重复完整回归。类型、四类安装（`/tmp/mbot-plugin-install.unZJib`）、pack 维护资源与 `git diff --check` 通过。
- 安装包真实 GUI 完成维护预览/GC 卡片、零辅助模型调用、同 Session 后续睡眠/Inbox/刷新/真实 Host SIGKILL 重启/唤醒续聊（`/tmp/mbot-gui-sleep.ZMqfqR`、`/tmp/mbot-maintain-gui249-focus.log`）。初次缺 Chromium，隔离下载到 `/tmp`；随后初始化超时暴露旧测试仅中文 onboarding 与未真实 pointer focus 的问题，修正双语 Continue 和 composer click 后全流程通过；失败日志保留，不计为验收成功。

### 核心重构持久 transcript 归档事务基础（2026-12-03）

- `core/maintenance/archive.js` 替代临时 rename/rollback 实现：在双数据锁内，以基准 HEAD/分支/锁与 Git inode、逐文件 mode/blob、ignored 指纹、固定报告及提交意图封存工作树外 0700/0600 journal。Git 子进程继承锁，私有 index 重推目标 tree；报告与逐文件移动同次提交，保留原 transcript/meta blob 和归属。
- 新 `recoverTranscriptArchive` 按实际 HEAD/index/文件状态重推写集、报告、目标 tree 与 commit 父关系，部分移动只补原计划，已提交只闭合 index/结算，未知写入、重签报告范围、换锁/分支及活 owner 拒绝。原过程关闭后的内存证明或真实进程退出/boot_id 证明与双锁共用，不能靠闲锁替代 owner 静止；目录创建/文件移动/控制发布均 fsync。
- 工作树 marker 与独立 journal 同时阻止新回合、resume、Dreaming 和其他仓库维护；即使 marker 被删除也不降级。当前仅内部核心接口，公开 CLI/Runtime Bot 屏障、正式 GC 和 checkpoint/reply/域维护联合验收仍在 TODO，不开放额外域。
- **Node 24.9.0 验证**：完整回归通过（374 项 Node：373 通过、1 真实模型跳过、0 失败；Bash 64/64）。最终目录 fsync/marker-cleared 补强后归档专项 11/11 通过，含真实 SIGKILL、重签写集拒绝、部分移动/已提交单次结算、域排除与消费 cursor；未重复刚通过的其他回归。日志 `/tmp/mbot-durable-archive-full249.log`、`/tmp/mbot-archive-final-fsync249.log`。四类安装全部通过（`/tmp/mbot-plugin-install.QVwSqz`），新核心资源入包、文档链接/语法与 `git diff --check` 通过。

### 核心重构退役旧 guard/域/维护兼容路径（2026-12-03）

- 删除无实际业务调用者的 `lib/guard.sh`、`bin/turn-domain.mjs` 与 `bin/domain-maintenance.mjs`；事务 guard 与域操作已有核心调用链，维护 NDJSON 已在 `bin/mbot-maintenance` 的同一 Node 进程执行，不再保留旧 fd 8/9 入口。
- 人工 observe 仅加载其使用的库；`lib/render.sh` 删除无调用者的旧模型 render 算法，只保留 ops 仍使用的 capture/scrub 脱敏。域测试保留 Host 与进程内核心的固定 cut 等价验证；包检查拒绝再次包含退役文件。`turn-writers` 扫描保留，未改变 writer/恢复契约。
- **Node 24.9.0 验证**：完整 Node 回归 366 项中 364 通过、1 真实模型跳过、1 因 Cannot inspect possible writer pid 1849106 拒绝；事后 PID 已不存在，独立新夹具退役 Bot 恢复专项 1/1 通过，不证明原现场已恢复，生产检查未放宽。Bash 64/64、四类安装（`/tmp/mbot-plugin-install.tblN7z`）、退役文件缺席及 `git diff --check` 通过。日志 `/tmp/mbot-guard-retirement-full249.log`、`/tmp/mbot-guard-retirement-recovery249.log`、`/tmp/mbot-guard-retirement-bash249.log` 保留；正式 transcript/GC 入口及持久归档恢复继续在 TODO。

### 核心重构实际历史仓库冻结与私人迁移验收（2026-12-03）

- `tests/generate-historical-repos.mjs` 从 `v0.1.0`、`v0.2.0-rc.1` 对应 commit 与固定开发提交 `6af582f` 导出完整框架，通过实际版本 CLI 初始化、创建/结果/完成/归档任务、boot、headless 对话和 Dreaming，冻结三个自包含 Git bundle。模型为已标注的本地脚本，不访问 API；业务 transcript/meta/报告/checkpoint 均由版本 Host 生成。
- manifest 绑定 source commit、生成时间、提交 DAG/HEAD、bundle/model/文档 hash 与成功 CLI 参数/stdin/stdout hash；旧两个版本各 8 个提交，开发版第 9 个为人类发布显式域资料/VIEW，并由该版本 readDomainView 验证。自定义协议/研究角色与域资料均纳入保留检查。生成器拒绝覆盖冻结或部分输出，失败保留隔离目录；初次 task stdin/报告目录与非法 Session ID 的生成错误已在冻结前修正。
- 当前公开 CLI 在各 bundle 克隆上完成读取 → headless 对话提交 → Dreaming，可信 Host 的 data-subprocesses 回合中断后经公开 recover 单次结算，保持 PAUSED、干净工作树、自定义文档和原 bundle；域 VIEW 固定范围与跨 Bot 读取拒绝同时验证。此基础不证明原生额外域准入、Worker/compaction 旧现场或正式归档联合验收，相关任务保留。
- **Node 24.9.0 验证**：基础历史 fixture 完整 `npm test` 通过（366 项 Node：365 通过、1 真实模型跳过、0 失败；Bash 64/64），最终含 VIEW 的升级专项 4/4 通过。日志 `/tmp/mbot-historical-full249.log`、`/tmp/mbot-historical-domain-upgrade249.log`；最终 VIEW 扩展后未重复全部回归，新增路径已独立验收。包 dry-run 确认测试 bundle/model/generator 均不入包，链接、冻结覆盖拒绝/bundle hash 不变与 `git diff --check` 通过。

### 核心重构独立只读 SDK adapter 收口（2026-12-03）

- `dsh-adapter/storage.js` 接管原 native-storage 的已安装 SDK 解析、只读 Session handle 与独立 Cordis context，并合流 native-context 的精确缺包回退解析；CLI migrate-readonly 和原生上下文 cut 核验直接调用该 adapter。旧 native-storage 文件删除，包验收检查不得入包。
- 原生 read 不创建/解析 Agent、不取得 writer、不 append/flush 或执行迁移；即使 read handle 的 close 报错，finally 仍释放独立 context。保留固定 SDK 验证与 zstd 后端，未猜测未知原生格式或改变旧证明。旧 GUI 迁移包 builder 改为复制当前 adapter 依赖路径，本阶段只检查其语法，没有宣称 GUI 迁移验收完成。
- 新增真实 zstd 原生 Session 检查：原 Agent writer 保持存活，独立 read 的事件/持久 header 与原始来源一致，Agent 与模型调用次数不变，读取/关闭前后持久目录常规文件 hash 不变。初次 fixture 的 none 压缩与默认后端不匹配、live header 未规范化 delegationDepth 被严格比较发现后，改用实际 Harness zstd 和持久 stat header；没有修改生产格式解释。
- 类型、旧契约/冷恢复专项 26/26、独立 native read 专项 1/1 与 `git diff --check` 通过；**Node 24.9.0 验证**：完整 `npm test` 通过（362 项 Node：361 通过、1 真实模型跳过、0 失败；Bash 64/64），四类安装全部通过（`/tmp/mbot-plugin-install.tnV6Pr`），日志 `/tmp/mbot-storage-adapter-full249.log`、`/tmp/mbot-storage-adapter-read249.log`。Session/Agent/Tool 与独立只读 SDK adapter 实际调用者迁移已结算；Host 入口声明和业务来源核验遵循既有归属，维护/Conversation/journal 合流仍继续推进。

### 核心重构测试调用者迁移与兼容 helper 清理（2026-12-03）

- 测试的域回复证明与 Worker 既有审计直接调用 proveTurnReceipt/runtimeRecoveryData；中文原生/Git 证明仍完整核验。删除仅旧 CLI wrapper 使用的 stdin 分片检查，当前原生输入/事务 UTF-8 边界仍由各生产通道验收；删除无生产调用者的 state/actor/receipt/runtime-recovery helper，保留持久格式/证明 reader。
- benchmark 直接调用 createDurableTurnDir、runActorControl 与核心 ignored 快照，在专用隔离进程环境中持有数据锁、逐 Actor 帧获取工具锁，快照持双锁。计时数据 helper 为 0，逐事件仍有真实 flock 子进程；父峰值内存改用 Linux maxRSS。历史 R2/R5 表格保留，不把新调用链与旧无锁 helper 计时直接比较。
- **Node 24.9.0 quick benchmark**：10/40 Actor 事件总耗时 40.91/151.11ms（数据 helper 0，锁子进程 10/40）；1/5 MiB ignored 快照 6.59/9.32ms；父峰值 RSS 74.2 MiB。报告 `/tmp/mbot-helper-bench249.json`。这是合成热点测量，不替代真实历史仓库或数万轮/数百 MiB 压力验收。
- 迁移后的域回复/中文 Worker 专项 2/2、类型与 `git diff --check` 通过；helper 清理最终快照/Actor/回复/恢复专项 104/104、四类安装（`/tmp/mbot-plugin-install.lwzS1J`）与退役文件缺席检查全部通过，日志 `/tmp/mbot-helper-retirement-target249.log`。本阶段不重复刚通过的完整回归；删除只读 CLI 测试包装与迁移 benchmark，原生/Git/journal 格式不变。首次生成 benchmark 将 shebang 放到 import 后，语法检查发现后已修复，再运行实际 benchmark；未把失败生成视作验收。

### 核心重构原生写句柄生命周期接线（2026-12-03）

- `dsh-adapter/sessions.js` 接管 Worker 冷恢复的原生独占 writer：核验角色/父 Session/目录/深度/继承来源，调用原 Host 的 workerRecoveryPrefix，再追加官方 interruptedTurnClosers；返回原句柄的持久 log 与 dispose，保持到父 Git/原生结算完成，失败关闭且保留原错误。
- 冷注销的全部 writer 由 NativeRetirementWriters 持有至原 ConfigEditor 操作释放；原 BotCoordinator 保持绑定核验、缺失类型/ID 判定、retiring 闸门与退役登记。生产原生 write handle 获取已集中到 adapter，未新增 Agent/Inbox、修改 journal 或放宽 writer 检查。
- 类型与原生写者/Worker 恢复/注销专项 31/31 通过；**Node 24.9.0 验证**：完整 `npm test` 通过（361 项 Node：360 通过、1 真实模型跳过、0 失败；Bash 64/64），四类安装全部通过（`/tmp/mbot-plugin-install.jLY5Fj`），`git diff --check` 通过。日志 `/tmp/mbot-native-writers-full249.log`、`/tmp/mbot-native-writers-target249.log`；没有放宽原生 writer 或 `/proc` 核验。

### 核心重构退役重复快照与回复 helper（2026-12-03）

- 删除无生产调用者的 `bin/turn-snapshot.mjs`、`bin/turn-reply.mjs`。快照完整性已由 Node turn-engine 核验；回复、outcome/context/candidate/compaction 审计由受锁事务直接调用核心与 Host 证明函数，未修改持久 reader 或恢复边界。
- 包验收检查退役文件不得再次入包。旧 GUI 迁移夹具的 node shim 未接入 PATH，无实际消费者，删除其生成代码；保留通过原生事务子进程 finish 帧执行的中断注入，没有改 UI 流程。
- 类型、夹具语法与 `git diff --check` 通过。快照/回复/旧契约/恢复专项 107 项中 106 通过、1 因 Cannot inspect possible writer pid 1481619 拒绝；事后 PID 已不存在，独立新夹具子历史篡改恢复 1/1 通过，不证明原现场已恢复，生产检查未放宽。日志 `/tmp/mbot-retired-helpers-target249.log`、`/tmp/mbot-retired-helpers-recovery249.log` 保留；四类安装全部通过（`/tmp/mbot-plugin-install.YhYf9f`），包内退役文件缺席检查通过。本阶段未运行 GUI 或重复全仓回归，夹具变化只删除未生效的 shim 生成。

### 核心重构辅助维护模型流合流（2026-12-03）

- `dsh-adapter/llm.js` 的 `AuxiliaryResponse` 合流受管私人/域 compaction 与独立域 Dreaming 的原生流收集：只消费原请求对象，以官方 BlockAssembler 组装所有 chunk，按原生 chunk JSON 的 UTF-8 字节累计预算，显式 finish + stop + text/reasoning 才能完成。
- 调用者继续持有 Agent scope、WeakSet 请求身份、维护屏障、原生/Git 审计及取消/drain；失败仍保留已收集块/usage，compaction 输出失败 hash 与 Dreaming 原始输出校验保持。普通 Agent 请求不经该收集器，不改写消息；这不代表维护来源/计划/提交算法已统一。
- **Node 24.9.0 验证**：类型检查、维护流专项 78 项（77 通过、1 真实模型跳过、0 失败）、新增流边界 2/2、四类安装（`/tmp/mbot-plugin-install.mlCXHM`）及 `git diff --check` 通过。日志 `/tmp/mbot-aux-stream-target249.log`、`/tmp/mbot-aux-stream-boundary249.log`。本阶段未重跑刚通过的全仓回归；安装覆盖真实原生 compaction/Dreaming 调用链。

### 核心重构原生实体与 Inbox adapter 接线（2026-12-03）

- 所有生产 `resolveAgent` 调用集中到 `dsh-adapter/sessions.js`；仅主绑定 provisioning 在明确 `session/not-found` 后调用原生 create，再解析同一预留 ID，未知错误不触发创建。主绑定锁、revision、目录/角色归属、部分失败登记和 flush 仍由 Host 保持。
- 管理诊断复用只读 stat；sleep cohort 的冷 header 检查使用原生 read handle，关闭后才返回独立 header，缺失判断仍使用原生错误类型与同一 Session ID。不会 resolve/create 缺失预留域；恢复、域维护、sleep/wake 和管理命令只 resolve。
- Agent adapter 合流 Conversation/Worker/注销期间的原 Inbox 回存，按 native queued/dispatched 集过滤，保持原对象、顺序与两类 Inbox；用户取消/Runtime 关闭策略仍由调用者决定。闸门初始化失败回存与 Runtime/sleep 计数接入同一 adapter；删除未使用的 read/flush/fold 转发、isIdle 与辅助流原型，未改 journal、reserved 或写者静止证明。
- 新增精确不存在才能创建、已存在不重复创建、未知错误保留身份、stat 不打开实体、冷 read 必须关闭且关闭错误传播的验收；**Node 24.9.0 验证**：完整 `npm test` 通过（359 项 Node：358 通过、1 真实模型跳过、0 失败；Bash 64/64），新增 adapter 边界专项 2/2、首批生命周期专项 94/94 和 `git diff --check` 通过。tarball 安装通过（`/tmp/mbot-plugin-install.jH7lnn`），首次 source 探针因无法检查 PID 1421825 而拒绝；事后该 PID 已不存在，独立新夹具 source/git/web-tarball 全部通过（`/tmp/mbot-plugin-install.b8X4DE`），不证明原现场已恢复，生产检查未放宽。日志 `/tmp/mbot-adapter-full249.log` 与 `/tmp/mbot-adapter-install-rest249.log` 保留。

### 核心重构固定上下文投影迁移（2026-12-03）

- `core/conversation/context.js` 承接私人/域/Worker 的固定提示段与 turn 来源元数据投影；主回合提示提供者、域提示投影/校验、系统上下文退役均复用该实现，核心不导入 DSH/Cordis。
- 保持提示正文、域文档/知识逐项核验、内存标签转义和私人/域发送者字段语义；Host 继续持有原生消息生成、来源/工具声明/历史 surface 校验及普通请求不可改写边界。这里只完成固定投影迁移，原生上下文编排与维护算法合流仍待完成。
- **Node 24.9.0 验证**：类型检查、四类安装（`/tmp/mbot-plugin-install.MMHQZF`）和 `git diff --check` 通过；上下文/域/Worker 专项 149 项中 148 通过、1 因 Cannot inspect possible writer pid 1334143 拒绝。事后核验该 PID 已不存在，独立新夹具的竞争子写者恢复专项 1/1 通过；这不证明原失败现场已恢复，生产检查未放宽。日志 `/tmp/mbot-context-core-target249.log` 与 `/tmp/mbot-context-core-recovery249.log` 保留。

### 核心重构统一工具调用生命周期（2026-12-03）

- `plugin/conversation-tools.js` 合流私人、隔离域与 Worker 的原生注册、固定目标/参数捕获、审批、执行和结果处理；`core/conversation/tools.js` 提供固定 argv 投影与输出格式，`plugin/tool-definitions.js` 保留既有原生 schema 声明。旧 tools/domain-tools 为兼容导出入口，不再维护平行执行算法。
- Tool adapter 已接入定义/schema 与单次审批。域 scope、固定资料清单、候选版本、私人作者约束与 Worker 派生许可保持；Worker 数据调用不重复审批，委派审批仍独立。新增等待委派审批期间修改角色/任务/动作不能改写已捕获请求的测试。
- **Node 24.9.0 验证**：完整 `npm test` 通过（356 项 Node：355 通过、1 真实模型跳过、0 失败；Bash 64/64）；新增委派参数捕获专项 1/1 通过，工具/审批/Worker/域专项 76/76 通过，四类安装全部通过（`/tmp/mbot-plugin-install.LO1FkX`），`git diff --check` 通过。完整日志 `/tmp/mbot-tools-unified-full249.log`，新增专项日志 `/tmp/mbot-tools-capture249.log`。输入组装、维护算法、Session/Agent adapter、统一 journal 与历史仓库联合验收仍在 TODO，额外域保持 reserved。

### 核心重构 ConversationProfile 与知识读取接线（2026-12-03）

- `ConversationSession` 持有不可替换、深冻结的 Profile，绑定 Bot/原生 Session/角色/域 scope；上下文捕获由 Profile 选择既有 schema 1/2 和身份字段，拒绝身份矛盾、知识 schema 降级、隐藏 scope 或角色改变。工具注册按 Profile 模式投影，维护所有者复核 Profile/registry/scope/role。
- 新增 `core/conversation/knowledge.js` 共享私人/域 Git 知识读取与 batch/cache；旧 proof reader API 重导出同一实现，私人手动 compaction 直接使用 Profile 知识选择。journal v1–v6、上下文格式和域 reserved 闸门保持，输入组装、工具执行及维护算法进一步合流仍待完成。
- 新增 Profile 身份/知识/工具模式矛盾与降级拒绝验收。修正迁移时遗漏的本地知识 import，并让真实 ESM Runtime 替换夹具解析新增 `../core/` 引用，保留原 Session/Inbox/恢复验收。
- **Node 24.9.0 验证**：完整 `npm test` 通过（356 项 Node：355 通过、1 真实模型跳过、0 失败；Bash 64/64），四类安装全部通过（`/tmp/mbot-plugin-install.bbNCio`），`git diff --check` 通过。初次接线失败日志 `/tmp/mbot-profile-node249.log` 与修正后 `/tmp/mbot-profile-final-node249.log` 保留。

### 核心重构维护事务桥与 scoped 锁迁移（2026-12-03）

- `bin/mbot-maintenance` 改为 Node：取得同一数据/工具双锁，保留 begin/recover、暂停/回合/marker/lint 闸门，在本进程执行核心协议，不再 Bash→Node。协议在 `core/maintenance/protocol.js`，原生事务工厂由 Host 注入；`bin/domain-maintenance.mjs` 暂留旧 fd 8/9 调用者的兼容入口。
- 维护文件 inventory、baseline、写集/回滚和 marker 校验迁至 `core/maintenance/files.js`；Git 与 native 维护事务均使用 scoped 锁描述符，先核验双锁/原 inode 再调用 Git，Git 继承同一 open file description。共享 Git 封装支持 stdin，保留 private index/hash-object/commit-tree 输入和锁生命周期；旧 `lib/permit.sh` 无调用者并删除。
- 新增未持双锁及锁 inode 被替换时拒绝维护 Git、保持 HEAD 的验收。Node 24.9 类型与维护/Dreaming/域 compact 专项 60/60 通过，Bash 64/64、四类安装全部通过（`/tmp/mbot-plugin-install.GemJCk`），`git diff --check` 通过。
- 完整 Node 回归 355 项中 352 通过、2 失败、1 真实模型跳过；取消回合/Worker settlement 恢复分别被 PID 1018292/1051841 不可检查而拒绝。事后确认两个 PID 已不存在，独立新夹具专项 2/2 通过，不证明原失败现场已恢复，生产写者核验未放宽。日志 `/tmp/mbot-maintenance-node-full249.log`、`/tmp/mbot-maintenance-node-recovery249.log` 保留；全进程扫描的收敛仍须完成全部写者归属与旧现场 reader 边界后进行。

### 核心重构私人 Dreaming 与 Host 模型调用链迁移（2026-12-03）

- `core/maintenance/dream-inputs.js` 从固定 Git cut 选择私人来源，复用 transcript 原始/归档归属认证，保持 pending 前缀、UTF-8 整行预算、inbox 优先、失败不推进及域回合排除；`core/maintenance/dream.js` 提供提示、预算/删除依据验证、失败知识回滚和报告/checkpoint 发布。
- headless run/tick/dream 共用 Node 模型生命周期、guard/render 与提交。私人 Dreaming 可选 push 保留准备/复核 upstream、超时、凭据脱敏和本地成功语义；Git 子进程继承仓库锁。删除 `bin/mbot-headless.sh`、`bin/dream-source.mjs`、`lib/{run,dream,ops,shell-permit}.sh`，测试及观察入口不再依赖这些旧实现。
- Host 直调模型核心，按操作固定环境/数据身份，持有独立 AbortController 和 drain 记录，卸载等模型与审计收尾。sleep 的合法 Dreaming 只在 Runtime 捕获的精确 journal/权限及原 cutoff HEAD 匹配时通过；普通 CLI 不具备该检查函数，sleeping 状态仍拒绝 Dreaming，不放开额外域 reserved。
- **Node 24.9.0 验证**：完整 `npm test` 通过（354 项 Node：353 通过、1 真实模型跳过、0 失败；Bash 64/64），四类安装全部通过（`/tmp/mbot-plugin-install.2JkTia`）。最终环境快照/cutoff 检查后 Host 配置/卸载和 sleep Dreaming 专项 3/3 通过；Dreaming 11/11 与 ops 14/14 通过；`git diff --check` 通过。
- 初次 core/plugin 专项曾被 PID 874414 的全进程检查拒绝，事后确认该 PID 已不存在；变更后的完整回归通过，不将独立新夹具视作原失败现场恢复。日志 `/tmp/mbot-dream-core-plugin-test.log`、`/tmp/mbot-node-dream-full249.log`、`/tmp/mbot-node-dream-final-host249.log` 保留。域维护/手动 compact 的旧桥、统一 Conversation/journal 和真实历史仓库验收仍在 TODO。

### 核心重构 headless run/tick 调用链迁移（2026-12-03）

- 新增 `core/headless/run.js`，CLI run/tick 直接执行 Node 仓库锁、grants/任务选择、固定 boot、官方 DSH headless CLI、超时/进程组收尾、guard/render、原始日志保留、审计提交及故障计数；数据许可不得回退为独立 run。进程组只作生命周期清理，不代表未知写者或文件访问隔离。
- 删除旧 Shell run/tick 入口和 `lib/schedule.sh`；`lib/run.sh` 与 `bin/mbot-headless.sh` 仅供尚未迁移的 Dreaming。保持 CLI 参数、事务/回滚、外部目录 grants 与失败熔断语义，未改变公开域 reserved 边界。
- 修复原 Node render parser 对连续多行 JSON 事件的兼容，保留非法/不完整/非事件根拒绝；Node 24.9 的 `rmSync` 删除目录符号链接会报 ERR_FS_EISDIR，guardParent 改用 unlinkSync 删除链接本身，新增外部目标不变的回归。
- **Node 24.9.0 验证**：类型检查、最终核心 25/25、完整 Bash 64/64、最终 run Runtime 专项 15/15 与四类安装通过（`/tmp/mbot-plugin-install.lEjGgA`）。最终完整 Node 回归 352 项中 350 通过、1 失败、1 真实模型跳过；Worker 恢复因 PID 828758 不可检查而拒绝，事后该 PID 对应仍存活的 Edge，未按退出处理。独立新夹具复跑通过，但原 PID 退出/原现场未变化未获核验，不作为原现场恢复证明，生产写者检查未放宽。
- 前一次 Node 24.9 完整回归也被 PID 727202 的检查拒绝（349 通过、1 失败、1 跳过），事后确认 PID 不存在，独立专项通过；保留日志 `/tmp/mbot-node-run-node249.log`、`/tmp/mbot-node-run-final-node249.log` 与失败夹具。初次 Node 22 运行只作辅助检查，新增 parser 测试语法错误已修正，不用于支持版本验收；Node 24.9 安装在 `/tmp`，未修改用户 Node 配置。

### 核心重构初始化调用链迁移（2026-12-03）

- CLI 与 Host `MBotService.execute('mbot', ['init'])` 共用 `initWorkspaceLocked`，生产初始化直接调用 Node 核心；获锁后复核空目录、`.mbot` 内容、锁 inode、规范路径和 Git 归属，模板复制与 Git 初始化/提交继承同一 init.lock 描述符。
- 删除 `lib/ws.sh` 的旧 mbot_init 与 headless Shell 初始化分支；保留既有数据不覆盖、部分失败现场、ConfigEditor revision/选择并发复核与原生绑定修复。run/tick/dream 的 Shell 过渡桥继续待迁。
- 新增并发初始化仅一个成功、既有仓库不重写、残留初始化目录拒绝且保留原字节的验收。类型及完整串行 Node 回归通过（349 项：348 通过、1 真实模型跳过、0 失败）；新增测试后核心回归 23/23 通过。日志 `/tmp/mbot-init-node-test.log`、`/tmp/mbot-init-core-final.log`。Bash 64/64、tarball/source/git/web-tarball 四类安装全部通过（`/tmp/mbot-plugin-install.0xcrHu`），`git diff --check` 通过。

### 核心重构 headless 管理入口迁移（2026-12-02）

- `bin/mbot` 改为 Node 控制入口，status/pause/resume/archive 进程内调用 `core/headless/control.js`，recover 直达 Node 回合恢复桥。init/run/tick/dream 暂由显式 `bin/mbot-headless.sh` 承接，模型执行、Dreaming 与完整 headless 迁移尚未完成，未移除其 Shell 依赖。
- 删除 `lib/run.sh` 的旧 status/pause/resume 和 `lib/schedule.sh` 的旧 archive 实现；`ops/observe.sh` 改用新 CLI 取得状态。归档保留数据锁→工具锁顺序和 Git 双描述符继承、干净树、任务字节与单次定向提交/回滚；resume 复用未结算 turn/维护 marker/持久维护 journal 拒绝边界。
- 类型与完整串行 Node 回归通过（349 项：348 通过、1 真实模型跳过、0 失败）。初次 Bash 回归发现观察脚本仍调用旧 status 函数，已修正；日志 `/tmp/mbot-headless-control-node.log` 与 `/tmp/mbot-headless-control-bash.log` 保留。修正后完整 Bash 64/64 及 tarball/source/git/web-tarball 四类安装全部通过（`/tmp/mbot-plugin-install.ZKrpAi`）；`git diff --check` 通过。

### 核心重构 Runtime 恢复调用链进程内化（2026-12-02）

- 新增 `core/transaction/runtime-recovery.js`，统一 Runtime recovery 验证后的派生事件/finish/Worker ledger 封存与已提交审计编排；原生证明和旧契约解释由 `plugin/runtime-recovery-data.js` 注入，核心不导入 DSH/Cordis。
- `bin/mbot-turn` 的 validate/materialize/audit-existing 直接调用核心，`bin/turn-runtime-recovery.mjs` 暂留薄兼容 CLI（含 UTF-8 audit-input）。已提交回合的检查与恢复都显式等待审计完成，再允许结算/清理快照；原 journal、写者扫描和 proof 核验边界保持。
- 新增派生文件部分写入后重入、未验证证明拒绝写入、篡改派生文件拒绝并保留现场的验收。类型检查和完整串行 Node 回归通过（349 项：348 通过、1 真实模型跳过、0 失败），覆盖 SIGKILL-at-commit/settlement、Worker 修复及域恢复。日志 `/tmp/mbot-recovery-core-test.log`。Bash 回归 64/64、tarball/source/git/web-tarball 四类安装全部通过（`/tmp/mbot-plugin-install.nA9SLA`），`git diff --check` 通过。

### 核心重构域事务调用链进程内化（2026-12-02）

- 将域候选解析、预算、候选写入/审计核验迁至 `core/conversation/{candidates,budget}.js`，旧 plugin 模块仅重导出；新增 `core/transaction/domain.js` 统一固定快照、域数据命令和同步 guard。
- `bin/mbot-turn` 直接调用域快照、候选路径与 guard；HostWriteProxy 的域执行器复用核心 boot/view/remember。CLI 的域操作纳入 `executeBotctlInProcess`，在工具锁内核验 permit、持久 scratch、journal 和快照后执行，消除旧锁外 helper 分支；`bin/turn-domain.mjs` 暂留薄兼容 CLI。
- 新增 Host/核心/兼容 CLI 的固定 boot/view 输出逐字节一致及工作区身份拒绝验收。域专项 120/120 通过，类型与 `git diff --check` 通过。最终完整 Node 回归 348 项中 346 通过、1 失败、1 真实模型跳过：SIGKILL-at-commit 恢复被不可检查的 PID 258792 拒绝；事后确认该 PID 已不存在，独立新夹具专项 1/1 通过，未放宽生产写者检查，未证明原失败现场恢复。日志 `/tmp/mbot-domain-final-test.log`、`/tmp/mbot-domain-recovery-rerun.log` 保留。Bash 64/64 和四类安装矩阵全部通过（`/tmp/mbot-plugin-install.OJ2iT3`）。

### 核心重构 Actor 调用链进程内化（2026-12-02）

- 将 Actor 数据许可、固定任务快照、事件追加/fsync、原生完成 seal、撤销与最终 ledger 基线同步迁入 `core/transaction/actor.js`；Host 通过 `plugin/actor-control.js` 注入原生 ownership 与 Worker 事件证明，核心不导入 DSH/Cordis。
- `bin/mbot-turn` 的 Actor 控制与 finalization、`bin/botctl-core.mjs` 的委派 boot 直接调用核心，消除这些路径上的 Node helper 子进程。`bin/turn-actor.mjs` 保留为薄兼容 CLI，继续支持历史脚本与 benchmark；写者扫描、headless 许可及其他 helper 尚未下线。
- 验证：类型检查及串行 Node 回归通过（348 项，347 通过、1 项真实模型跳过）；最终错误脱敏调整后 Actor/Worker 专项 39/39 通过。Bash 回归 64/64 及 tarball/source/git/web-tarball 四类安装全部通过（`/tmp/mbot-plugin-install.MY8NLv`）；`git diff --check` 通过。

### 核心重构调用链迁移第二阶段（A）：HostWriteProxy 接入受管回合与纯 Node bin/botctl（2026-12-02）

- **`HostWriteProxy` 接入生产回合与委派 Actor**：
  - `MBotService`（`plugin/index.js`）在受管回合按需启动私有 Unix socket 端点（`/tmp/mbot-proxy-<pid>-<hex>/turn-proxy.sock`，目录 `0700` / 套接字 `0600`）并在卸载时清理；`openTurn` 与 `TurnLease.delegate`（`plugin/turn.js`）分别为回合和委派 Worker 签发绑定 `hostGeneration`、`runId`、token 与域范围的 `HostWriteProxy` lease（域回合使用进程内 `domainExecutor`），在 `complete` 与 `actor.close` 前完成撤销与 drain。
  - 统一通过 `MBotService.execute` 路由至 `HostWriteProxy.execute`（`core/transaction/write-proxy.js`），完整透传 `AbortSignal` 至队列等待、执行器与 `withRepoLock`，并在取消中断时清理未完成请求的幂等记录。
- **纯 Node `bin/botctl` 上线与代理/离线统一入口**：
  - 将 `bin/botctl` 重写为纯 Node 入口（`#!/usr/bin/env node`），托管 owner 命令（`botctl-host.mjs`）与 `migrate-readonly`（`botctl-migrate.mjs`）同时封禁 `DSH_MBOT_PROXY_SOCK` / `DSH_MBOT_HOST_GEN`；运行内 CLI 检测到代理环境变量时通过私有 Unix socket + `DSH_MBOT_REQUEST_ID` 向所属 Host 代理转发请求且禁止回退直接写盘，离线人类与独立 `MBOT_RUN_ID` headless CLI 共享 `core/transaction/botctl-exec.js` 与内核 `flock` 锁协议。
  - 更新 `tests/run.sh` 使用 `node --check` 检查 `bin/botctl`，并在 `tests/plugin.test.js` 新增两项端到端回归，覆盖 `requestId` 幂等重试、payload 冲突拒绝、stdin `task result`、`remember`、离线 CLI 锁互斥、两 Host 争用、Worker 作用域隔离、完成前撤销 drain 以及旧/重启 Host 代次拒绝。
- **验证（Node `v24.22.3`）**：
  - `npm run check:types`、`npm test`、`npm run test:install` 与 `git diff --check` 全部串行通过：Node 回归 347/348 通过（1 项真实模型用例跳过，0 失败）；`bash tests/run.sh` 全部 64 项检查通过（16 integration + 15 runtime + 11 dream + 8 schedule + 14 ops）；`test:install` 的 `tarball` / `source` / `git` / `web-tarball` 四类安装与卸载全部通过（产物 `/tmp/mbot-plugin-install.CwDfWU`）。

### 核心重构调用链迁移第一阶段：Node 事务核接管 bin/mbot-turn（2026-12-02）

- **纯 Node 回合事务引擎上线**：
  - 新增 `core/transaction/turn-engine.js`（零 DSH/Cordis 依赖），将 `bin/mbot-turn` 改写为纯 Node 入口并接管回合开启、快照校验、guard、render、审计封存、Git 提交、失败计数结算与中断恢复，正式将 `core/transaction/guard.js` 和 `core/transaction/render.js` 接入生产调用链，删除旧 `lib/turn.sh` 与 `lib/turn-recovery.sh`。
  - 消除原 Bash 桥中 `jq-1.6` 的 `contains("\u0000")` 误判导致的准入失败；修复 `core/transaction/guard.js` 对悬空忽略符号链接的快照/恢复与比对缺陷；修正 `core/transaction/render.js` `summary` 的 Unicode 码点截断与 `secrets.json` 委派 token 动态重读；确保 `writeLedgerPhase` / `writeLedgerPhaseSync` 始终从磁盘读取最新 `scratch/ledger.json`（保留委派 Worker `actors`）并在早期退出时销毁 `stdin` 读取器。
  - 将 `tests/plugin.test.js` 与 `tests/runtime.test.js` 中的 receipt/settlement SIGKILL 测试夹具由 `PATH` `rm` shim 迁移至 `fs.rmSync` preload 拦截，并同步 `tests/gui-migration.mjs`、`tests/gui-migration-fixture.mjs` 与 `tests/install-plugin.sh`，在 `tests/core.test.js` 新增事务引擎与悬空符号链接守卫单元测试。
- **验证（Node `v24.22.3`）**：
  - `npm run check:types` 通过；`npm test` 全部通过（Node 回归 345/346 通过，1 项真实模型用例跳过，0 失败；`bash tests/run.sh` 全部 64 项检查通过：16 integration + 15 runtime + 11 dream + 8 schedule + 14 ops）。
  - 文档同步后复验 `git diff --check`、`npm run check:types`、`tests/core.test.js`、`tests/release-package.test.js` 及 `npm run test:install`（`tarball` / `source` / `git` / `web-tarball` 四模式）全部通过。

### 发布前 review 修复（2026-11-29）

- 修复仓库锁生命周期：Node 持有被 `flock` 加锁的文件描述符，Git 继承同一锁；释放只关闭描述符，不主动解锁存活子进程。CLI 的 Bash → Node → Git 路径同步保留锁，GC 禁止自动后台脱离。
- 配置编辑、归档与 GC 在取得锁后拒绝未结算 turn、工作树维护 marker 及工作树外维护 journal，保留现场。真实中断回合的管理接口保存被拒绝，恢复后才允许配置提交；避免“保存成功后被恢复回滚”。
- 配置先独立验证持久值，再计算环境覆盖后的有效值；序列化遵循静态字面量规则，单/双引号、反斜杠和 shell 字面文本保持原值。管理请求在串行队列内复核 registry revision，并补齐配置动作类型声明；配置内容 CAS 与 UI 仍待交付。
- transcript 归档按 Git 中精确移动的正文/sidecar 追溯原路径与归属，私人 Dreaming 继续排除域回合；已消费内容不重读，pending 字节偏移迁移到归档路径。归档/GC 仍只有核心接口，正式入口与维护恢复验收保留在 TODO。
- 校正 README、DESIGN、PLUGIN、TODO 和实施方案：HostWriteProxy、统一 ConversationProfile、Node guard/render 与部分 adapter 尚未进入主调用链；现有 Golden builder 为合成布局，真实历史仓库全链路验收尚未完成。
- 验证（Node `24.9.0`）：类型检查通过；完整 Node 回归 345 项中 342 通过、2 失败、1 个真实模型用例跳过。两项失败分别为 cancelled commit 恢复和 legacy header Runtime 恢复，均报 `Cannot inspect possible writer pid`；事后确认两个 PID 已退出，原夹具已清理，无法追查完整现场。串行专项重跑 2/2 通过，未放宽生产写者检查；完整回归的间歇拒绝仍列入 TODO，不记作一次全绿。
- 单独运行 Bash 全量回归 64/64 通过；`test:install` 的 tarball/source/git/web-tarball 四模式均通过，包含实际打包资源、安装激活、原生工具/命令与卸载。文档 399 个本地文件链接无断链，`git diff --check` 通过。本轮未变更版本、tag 或远端发布状态。

### 核心重构第四至六批、文档整理与 0.2 发布前置交付（2026-11-29）

- **核心模块收口与热路径进程内化**：
  - 下沉 `core/repo/batch.js`（常驻 `git cat-file --batch` 与 blob hash 缓存）、`core/conversation/profile.js`（`ConversationProfile` 原型与已复用的纯 Node 域视图/策略/知识版本校验）、`core/transaction/{state,process,reply-proof,guard,render,botctl-exec}.js`（持久状态、进程出生/`boot_id`、回执脱敏跨度、纯 Node Guard/Render 与进程内 `botctl` 执行），以及 `core/maintenance/index.js`（transcript 月归档 `archiveTranscripts`、持锁 `runRepoGc` 与原子 `.mbot/config` 编辑 `updateWorkspaceConfig`）。
  - `plugin/dsh-adapter/` 扩展为 `{index,compat,sessions,agents,tools,turn-outcome}.js`，提供 DSH 能力探测（`probeHostCapabilities`/`resolveDshPackage`/`VERIFIED_DSH_VERSIONS`）与尚未接入主调用链的 Session/Agent/Tool 封装；`MBotService` 挂载 `HostWriteProxy` 生命周期并按进程内直调执行常规 `botctl` 数据命令；`inspectConversationView`、checkpoint 恢复（`plugin/context-checkpoint.js`）、回执证明（`plugin/receipt-proof.js`）与审计修复（`plugin/runtime-recovery.js`）均消除常规子进程 spawn。
  - `MBotManagement` 新增 revision 校验的 `config` 动作，支持通过 `core/maintenance/index.js` 原子更新 `.mbot/config` 并生成 `human: update config` 审计提交。
- **文档清理与归档**：
  - 将已停止扩展的 `docs/legacy-migration.md` 与 `docs/runtime-handoff.md` 归档至 `docs/archive/`，更新 `README.md`、`DESIGN.md`、`PLUGIN.md`、`TODO.md`、`AGENTS.md`、`docs/README.md` 与 `docs/core-refactor-plan.md`，核验全部 38 份 Markdown 文档 0 断链。
- **0.2 发布前置与配套交付（R5 暂缓）**：
  - 新增模拟 `0.1` / `rc.1` / `dev` 布局的 Golden 数据仓库夹具（`tests/fixtures/core-compat/golden-repo.js`），覆盖自定义角色/协议/记忆保留、已归档任务 ID 不复用、域 `VIEW.json` 隔离、transcript 月归档/`git gc`、以及无原生 Session 时的 `data-subprocesses` 独立恢复。
  - 随包交付 `skills/mbot/SKILL.md` 并在 `package.json`、`ops/release-package.mjs`、`tests/release-package.test.js`、`tests/install-plugin.sh` 中纳入打包校验。
- **验证结果（Node `v22.23.2`、DSH `0.2.2-rc.5`）**：
  - `npm run check:types` 通过；`tests/core.test.js` 14/14 通过；`tests/release-package.test.js` 通过。
  - 完整串行回归（`core` + `plugin` + `runtime` + `release-package`）337/338 通过（1 项真实 API 跳过）；1 项恢复测试首次遭遇短命进程 PID `2140935` `/proc` 保守写者拒绝，确认该 PID 退出后复跑通过（无放宽生产写者检查）。
  - `bash tests/run.sh` 全部 64 组 Bash 集成测试通过；`npm run test:install` 四类安装（`tarball` / `source` / `git` / `web-tarball`）全部通过（产物 `/tmp/mbot-plugin-install.enwrEy`）。本次未运行真实模型 API、Chromium GUI 或 R5 7 天观察，未创建或推送新 tag。

### 核心重构第三批：共享仓库锁、核心脱敏/哈希与 Host 写代理原型（2026-11-29）

- 新增 `core/repo/lock.js`（内核 `flock` 适配器，支持进程组清理、锁丢失检测与子进程 FD 继承参数构造），将 `plugin/sleep.js`、`plugin/compaction.js` 与 `plugin/removal.js` 三处重复 `flock` 子进程逻辑统一收口，并移除 `plugin/sleep.js`/`plugin/compaction.js` 中的冗余 `git` 直接调用。
- 将 `redact` 与 `context-hash` 下沉至 `core/workspace/redact.js` 与 `core/conversation/hash.js`，`plugin/redact.js` 与 `plugin/context-hash.js` 保持兼容薄重导出。
- 新增 Phase 2 故障原型 `core/transaction/write-proxy.js`（`HostWriteProxy` 与独立 `turn-proxy.sock` Unix 端点）：绑定 `hostGeneration` 防止重启后旧宿主写入、内存租约撤销立即拒绝新请求并 drain 已接受写入、`requestId` 幂等重试与冲突拒绝、按仓库串行执行 `core/` 数据操作。
- `tests/core.test.js` 扩充至 10 项：覆盖 Host/第二 Host/离线 CLI 互斥、父进程 SIGKILL 后子进程继承 `flock`、锁丢失检测，以及 `HostWriteProxy` 的代次/幂等/冲突/撤销 drain/重启验证。
- 验证结果（Node `v22.23.2`）：`npm run test:core`（10/10）、`npm run check:types`、`plugin.test.js`、sleep/compact/overview/removal 相关 `runtime.test.js` 专项以及 `tests/run.sh`（64 组 Bash 回归）全部通过。

### 核心重构第二批：repo / workspace / board / lint 迁入 core（2026-11-29）

- 新增纯 Node 无宿主依赖模块：`core/repo/index.js`（安全路径/防 symlink、`gitSync`、定向文件回滚事务）、`core/workspace/index.js`（路径校验/选择/加载/init/角色/boot）、`core/workspace/lint.js`（看板一致性、行/字符预算与 wikilink 校验）、`core/board/index.js`（`board show/add/set`、`task show/result`、`remember`）。
- 补强 `core/workspace/config.js` 的 `lstat` 软链拒绝与 `readWorkspaceConfigFile` 路径检查，显式规范化环境变量/配置值类型；`plugin/sleep.js` 的 `botOverview` 改为通过 `core/` 读取看板/记忆并捕获损坏配置输出 `configError` 与 `needsRepair: true`，避免损坏 `.mbot/config` 阻断只读诊断面板。
- 切换 `bin/botctl` 数据命令至 `bin/botctl-core.mjs` 统一执行，Host `importBot`、`botOverview` 与 `contextGit` 改为进程内直调 `core/`；`lib/lint.sh` 与 `lib/config.sh` 瘦身为薄桥，删除 `lib/board.sh`、`lib/ws.sh` 中的 `mbot_boot` 以及上批过渡桥 `bin/mbot-config.mjs`。
- 重写 `tests/install-plugin.sh` 中过长的单行 `jq` 包文件清单为可读 Node 校验脚本，并补充 `core` 端到端读写/软链拒绝及 `botOverview` 坏配置诊断测试。
- 验证结果（Node `v22.23.2`）：类型检查、`npm run test:core`（8/8）、`tests/run.sh`（64 组 Bash 回归）、串行 `plugin.test.js` + `runtime.test.js` + `release-package.test.js`（323 通过、1 项真实 API 跳过、0 失败）以及 `npm run test:install`（tarball/source/git/web-tarball 四类安装，产物 `/tmp/mbot-plugin-install.Eleuix`）全部通过。未运行真实 API、GUI 或 R5 观察。

### 核心重构首批（2026-11-29）

- 按最新授权立即启动重构，撤去等待 0.2 正式发布的前置条件；根 DESIGN 明确所有权、分阶段迁移、历史 reader 与重启支持策略，TODO 将核心迁移置于 P1/P2 扩展之前。
- 新增无 DSH/Cordis 依赖的 `core/workspace/config.js` 和 `core/transaction/outcome.js`，原生执行事实收口到 `plugin/dsh-adapter/turn-outcome.js`。提交、计数恢复、回复与 Worker 共用 Node outcome，删除 `lib/turn-outcome.jq`；保留旧 v1–v6 持久语义和原事务锁。
- CLI 与 Host overview 共用静态配置解析、环境优先级、首个重复键及空值默认语义；无效配置显式拒绝。overview 摘要预算读取实际 Runtime 值，修正此前未正确生效的默认展示修复。Bash 通过临时数据桥接核心，配置加载增加一次 Node 启动；Worker/恢复/回复的 Node→jq 判定已移除。尚未宣称完整性能提升、纯 Node CLI 或移除全部 jq/flock。
- 冻结迁移前 162 个 outcome 接受/拒绝样本和 12 个完整审计 meta 样本，新增核心/CLI 兼容与 Runtime 配置专项。7 项核心测试在 Node 24.9.0 / 24.22.3 通过，类型检查通过。
- Node 24.22.3 完整 Node 回归为 329 通过、1 项真实 API 跳过、1 项恢复测试被 `/proc` 写者检查拒绝。确认 PID 1169526 已消失，并核验原夹具 HEAD、暂存审计/提交意图及 abandoned journal 后，恢复/flush/overview 的 4 项专项复跑全部通过；保留原失败日志与现场，未修改生产写者检查或扩大测试重试。
- Node 24.9.0 的 64 组 Bash 回归和 source/tarball/Git/Web tarball 四类安装全部通过（`/tmp/mbot-plugin-install.v0iCpp`）。本地文档链接、包资源、Bash 语法及 `git diff --check` 通过；未运行真实 API、GUI 或长期观察。日志为 `/tmp/dsh-mbot-core-refactor-full-clean.log`、`/tmp/dsh-mbot-core-refactor-recovery-retry.log`、`/tmp/dsh-mbot-core-refactor-bash.log`、`/tmp/dsh-mbot-core-refactor-install.log`，拒绝现场核验摘要为 `/tmp/dsh-mbot-core-refactor-refusal-evidence.json`。

### CI 与兼容基线

- 配置仓库 workflow：Node 24.9.0 / 24 各运行类型、串行 Host/Runtime、Bash 回归，以及 source/tarball/Git/Web tarball 安装矩阵；固定 Action commit、只读权限、失败日志保留 14 天。随包 `ops/ci.yml.example` 与 workflow 同步，R5 性能验证按授权暂缓。
- 安装脚本支持按模式复跑；恢复夹具遇到短命进程的 `/proc` 竞态时，仅在确认原 PID 已退出/为 zombie、Git/工作树/journal 未变化后有限重试公开恢复入口，活跃或不可核实进程继续失败。
- `engines.node` 对齐官方 DSH 下限 `>=24.9.0`，`engines.dsh` 收窄到与固定 peers 一致的 `0.2.2-rc.5`，package/lock 同步；上游固定 undici 的已知漏洞进入发布核验待办。
- 本地验收：Node 24.9.0 完整回归通过（198 项 Host/Runtime 通过、1 项真实 API 跳过，64 组 Bash）；四类安装通过。Node 24.22.3 首次完整回归有 1 项 Worker 恢复被短命 `/proc` 进程拒绝，确认 PID 退出并检查原现场后专项复跑通过，随后 64 组 Bash 和四类安装全部通过（`/tmp/mbot-plugin-install.QY3dSJ`）。保留失败日志及原夹具，没有放宽生产写者核验。
- `actionlint`、Bash 语法、测试失败退出码、恢复夹具重试约束、package/lock/peers 一致性、322 条文档链接及包资源检查通过。日志分别为 `/tmp/dsh-mbot-node249-test.log`、`/tmp/dsh-mbot-node249-install-retry.log`、`/tmp/dsh-mbot-node2422-test.log`、`/tmp/dsh-mbot-node2422-worker-retry.log`、`/tmp/dsh-mbot-node2422-bash.log` 和 `/tmp/dsh-mbot-node2422-install.log`。本阶段不运行 R5/真实 API/浏览器，GitHub 远端结果留待推送后确认。

### 首次 CI 修复

- GitHub run `46121170070`（`bed565a`）的两个回归任务通过，8 个安装任务均返回 127，另有 10 条 Actions Node 20 弃用警告。详细日志未取得；隔离 PATH 重跑相同提交，复现 `spawn pnpm ENOENT`：原 workflow 安装了 DSH，但遗漏其插件安装命令需要的 pnpm，先前本地验收使用了开发机已有命令。
- 安装任务显式安装 `pnpm@12.23.0`；脚本在创建 profile 前检查依赖，安装/启动/卸载失败时输出日志末尾并保留退出码。checkout/setup-node/upload-artifact 更新为固定 commit 的 v6（Node 24 runtime），同步随包模板和安装说明。
- 本地在 `bed565a` 的独立副本中仅应用 CI 安装脚本修复，使用隔离 PATH、DSH `0.2.2-rc.5` 和新安装的 pnpm `12.23.0`，Node 24.9.0 / 24.22.3 各通过四类安装（`/tmp/mbot-plugin-install.ET5UGn`、`/tmp/mbot-plugin-install.0jSwgl`）。缺失依赖/失败退出码、`actionlint`、Bash 语法、324 条文档链接和包资源检查通过。未混入在途 P1 功能，也未重复完整业务回归；修复后的 GitHub 实际运行仍待推送验收。

- 后续远端核验（2026-11-28）：修复提交 `9b0824a` 的 run `46123034693`、开发提交 `31ee106` 的 run `46125306335` 均为 success；两个 run 各有 2 个回归与 8 个安装任务全部通过，各 check-run annotations 均为空，原 Node 20 弃用告警已消失。中间提交 `47a3100` 的 run `46124415704` 也成功。证据为 GitHub Actions API（本地摘要 `/tmp/dsh-mbot-ci-verified.json`），不代表尚未推送提交的远端验收。

### Conversation 身份与权限预留

- registry v3 兼容 v1/v2，持久保存不同用户/群/线程/peer 的来源、发送者许可、回复路线与稳定 Session ID；ConfigEditor 保存支持并发 revision、幂等和失败保留，既有归属不能重置、降级或改绑。预留记录随 Bot 退役保留，详见 [conversation 模块](docs/conversations.md)。
- 本阶段只提供 `reserved` 基础，不创建原生实体或开放额外域执行。已物化的预留 Session 自动取得 Runtime 闸门，拒绝模型、数据工具、摘要和所有者命令；拒绝时 Inbox 保留，Runtime 重载和 Host 崩溃恢复后仍受同一身份约束。记忆/工具可见域、实际激活与逐域消息仍在 P1。
- Node 24.9.0 完整回归通过：204 项 Host/Runtime、1 项真实 API 跳过、64 组 Bash。随后补充状态与 Unicode 边界校验，类型及 8 项相关测试通过。安装曾发现字符串长度约束不能导出为 DSH JSON Schema，改为字符正则后，源码/tarball/Git/Web tarball 四类安装全部通过（`/tmp/mbot-plugin-install.gzHj4d`）。
- tarball Web GUI 验收通过双窗口拒绝、所有者命令拒绝、刷新、SIGKILL 后同 ID/Inbox 恢复及私人主 Session 续聊，已检查实际渲染截图（`/tmp/mbot-gui-conversations.aUpXKJ`）。独立子进程测试同时核验持久 Inbox 字节和零模型调用；显式 Agent dispose 会由 DSH 取消队列，不作为崩溃替代。日志见 `/tmp/dsh-mbot-conversations-full.log`、`/tmp/dsh-mbot-conversations-test-final.log`、`/tmp/dsh-mbot-conversations-install-final.log`、`/tmp/dsh-mbot-conversations-gui.log`。

### 显式域资料视图

- 每域 `VIEW.json` 绑定 Bot/conversation/来源 key/角色，只选择人类已发布到共享或本域目录的 Markdown；按单一 Git commit 读取，核验常规 blob、UTF-8、文件数和字节限额，拒绝缺失/越界/符号链接，私人旧资料不自动公开。独立知识 v2 绑定权限、清单与文件 hash，不随其他域或普通 HEAD 变化而失效，详见 [域资料视图](docs/conversations.md#显式域资料视图)。
- 新增 Host `inspectConversationView` 与包内子进程 helper，返回文件身份/hash/大小，不返回正文、不创建会话或 lease。内部读取器冻结原始快照，并提供仅从清单取文档的函数。此阶段未接入模型提示、botctl、checkpoint、摘要或 Dreaming，域仍为 `reserved`，P1 保持未完成。
- Node 24.9.0 类型检查、全部 59 项 Host 插件测试通过，其中 4 项新测试覆盖资料隔离、权限/内容版本、固定历史快照、未提交草稿、越界与损坏输入。四类安装均通过实际 Host API 检查 helper（`/tmp/mbot-plugin-install.HCDYP8`）；日志 `/tmp/dsh-mbot-conversation-view-plugin.log`、`/tmp/dsh-mbot-conversation-view-install.log`。本阶段没有改动现行 Runtime/GUI/事务桥，未重复其完整回归或真实模型验收。
- 复核补充 Git replace、字面通配符路径和大 Unicode 许可列表测试，helper 输入上限调整为 2 MiB 以容纳登记格式的完整合法范围；4 项专项及类型复验通过（`/tmp/dsh-mbot-conversation-view-final.log`）。339 条文档链接、包资源及 `git diff --check` 通过。

### 内部域事务与 checkpoint

- 内部域桥新增 journal v4/runtimeOwnership v3：只从显式域清单捕获知识，boot/view 只读固定脱敏快照；检查合并记忆预算和 SOUL/参考预算，禁止私人任务/看板、候选及 Worker 调用，guard 回滚业务写入。公开 beginTurn 与 reserved Agent 继续拒绝域执行。
- context snapshot v2 绑定持久域身份、knowledge v2、原生来源和 Inbox；私有 context 字节 hash 先持久化再发布 journal，Git 审计封存同一证明。Host 恢复核对登记/原生/私有快照/Git，保留取消计数、PAUSED 与单次结算；拒绝降级、权限变化、快照篡改和已捕获证明丢失。纯 Node/Git helper 与 Host schema 分离，独立 Bash 入口保持可用。契约见 [域事务](docs/conversations.md#内部域事务与-checkpoint)。
- Node 24.9.0 完整回归通过（212 项 Host/Runtime、1 项真实 API 跳过、64 组 Bash，`/tmp/dsh-mbot-domain-turn-full.log`）。之后补充聚合预算/证明丢失校验，类型及 11 项域专项通过（`/tmp/dsh-mbot-domain-final-scope.log`）；新增原生 Agent 测试经公开 recoverTurn 验证 Runtime 重载、登记冲突拒绝、checkpoint 恢复及 Inbox 保留，零模型调用（`/tmp/dsh-mbot-domain-runtime-recovery.log`）。测试中的域回合从内部桥建立，尚不代表实际域模型流程交付。 公开 checkpoint/plugin-record 类型已区分私人 v1 与域 v2，新增分支收窄检查通过。
- source/tarball/Git/Web tarball 四类安装实际执行域 v4 helper、快照读取及 Git 封存，保留公开域拒绝与原有私人 Runtime 回归（`/tmp/mbot-plugin-install.a5VImi`、`/tmp/dsh-mbot-domain-turn-install.log`）。tarball Chromium 通过双窗口拒绝、刷新、SIGKILL 后同 ID/Inbox 恢复和私人主 Session 续聊，实际截图已检查（`/tmp/mbot-gui-conversations.5WhvAB`、`/tmp/dsh-mbot-domain-turn-gui.log`）。未调用真实 API或执行 R5；域消息、提示、候选/Dreaming、摘要/维护仍列 P1。

### 域收信与回复证明

- 新增可信 Host `conversationMailbox`，绑定已存在且已附着的域 Agent，每次操作重验持久来源、发送者许可和回复路线。域信封 v2 以 Bot/域/适配器/发送者/平台 requestId 区分请求，复用原生 Inbox、并发去重、flush 确认和查询；Runtime 重载、退出及注销撤销旧能力，原生队列篡改被拒绝。域仍为 reserved，不创建实体或调用模型。
- 内部 v4 事务封存原生域输入和回复目标，查询联合核验 context snapshot、原生结束、Git 审计、journal 结算与 flush；返回绑定域/发送者的回答 v2，所有者回答保持 v1。派生展示文本不能替换原 Inbox 证明，未执行的排队消息不会成为本轮回复目标。契约见 [域 mailbox](docs/conversations.md#域-mailbox-与回复证明)。
- 共用回复门面补充脱敏一致性检查：若查询时新增凭据规则改变已封存正文或路线/投递身份，返回 unverified，不在原 replyId 下发布被改写的信封。实际适配器、域模型提示/工具、候选/Dreaming、摘要/维护和外部投递仍列 P1。
- Node 24.9.0 完整回归通过：217 项 Host/Runtime、1 项真实 API 跳过、64 组 Bash（`/tmp/dsh-mbot-domain-messages-full-final.log`）；补充测试覆盖原生派生展示、未执行排队消息、未结算 journal、动态凭据规则及能力撤销。所有者路由错误提示保持兼容。
- 四类实际安装全部通过（`/tmp/mbot-plugin-install.rI4Fpd`、`/tmp/dsh-mbot-domain-messages-install-final.log`）；安装夹具现在分别用两个域验证内部事务和原生 mailbox，并同步修正登记数量断言。tarball Chromium 验收通过收信/去重、双窗口拒绝、刷新、SIGKILL 后同 ID/Inbox 恢复、原 MessageId 重试和私人主 Session 续聊；实际截图已检查（`/tmp/mbot-gui-conversations.CZ5FgN`、`/tmp/dsh-mbot-domain-messages-gui.log`）。346 条文档链接、包资源、Bash 语法及 `git diff --check` 通过。未运行 R5 或真实 API。

### 原生域上下文与只读工具接线

- 域提示仅使用显式发布的协议/SOUL/记忆和本轮域身份；通过官方 scoped context 空掩码覆盖 DSH required refresh，最终 LLM 边界验证原生消息、投影、历史与精确工具 schema。外来/迟到上下文、准备阶段改写、未审计历史和额外工具/PTC 拒绝，普通模型请求不在中间件中改写。详见 [域上下文](docs/conversations.md#原生提示读工具与历史隔离)。
- 原生 scoped botctl 只声明固定快照 boot/view，每次核对持久域权限、本轮 lease 与精确参数，并保留原生审批。域历史从 Git/context 验证的回合恢复；失败准入从原 Inbox cut 验证输入，提交中断使用公开恢复接口单次结算。修正同一私人 Agent 切换 Worker 开关时将 Cordis Fiber 误作函数释放的问题。
- 公开 registry/准入仍为 reserved，模型测试仅在内部夹具中接线，不代表域激活、候选/Dreaming、摘要/维护或真实适配器已经交付。18 项原生域边界与 Worker 开关专项通过（`/tmp/dsh-mbot-domain-context-boundaries2.log`）；包含迟到 required provider 零模型调用、原生审批拒绝、多轮知识更新、Runtime 重载和域提交失败恢复。
- Node 24.9.0 完整 Host/Runtime 回归 234 项通过、1 项真实 API 跳过、1 项精简 Host 冷启动失败：其没有全局 botctl，旧 restriction 却依赖该名称。修正为拒绝所有继承工具、保留 scoped 域工具后，22 项相关专项全部通过，随后 64 组 Bash 回归通过。日志 `/tmp/dsh-mbot-domain-context-full.log`、`/tmp/dsh-mbot-domain-context-final-scope.log`、`/tmp/dsh-mbot-domain-context-bash.log`；保留首轮失败证据，未重复不受影响的完整矩阵。
- 四类安装通过并核验实际域 schema 与私人工具不可见（`/tmp/mbot-plugin-install.8phoFy`、`/tmp/dsh-mbot-domain-context-install.log`）。tarball Chromium 的双窗口拒绝、收信重试、刷新、SIGKILL/同 ID 恢复及私人主 Session 续聊通过，实际截图已检查（`/tmp/mbot-gui-conversations.JZlx5s`、`/tmp/dsh-mbot-domain-context-gui-final.log`）。首轮 GUI 暴露 Controller 可在 agent/created 回调结束前返回 live Agent；夹具改为等待 Runtime 真实 attach，新增受控延迟测试证明未就绪 mailbox 拒绝、同一附着等待完成后收信（`/tmp/dsh-mbot-domain-attachment.log`）。348 条文档链接、包资源与 `git diff --check` 通过；未运行 R5 或真实 API。

### 域候选事务与私人 Dreaming 取材隔离

- 内部域桥新增 journal v5/runtimeOwnership v4，本域 remember 保存每回合 JSONL；原生请求/派发/成功回执、脱敏跨度、知识版本和 Git 文件 hash 联合核验。限定路径、字节/条数预算、callId 幂等、guard 回滚和失败/取消语义保留，候选不直接改长期记忆。契约见 [域候选事务](docs/conversations.md#域候选事务)。
- 原生 context 的 candidateVersion 绑定写者版本；checkpoint、reply 与恢复核验原提交的候选，专用恢复 proof 防止复用只读证明，保留旧 v4 历史/恢复。私人 Dreaming 按原始审计排除域 transcript（含旧 pending），防止通过工具日志重新摄入域候选。
- 公开域仍 reserved。独立域 Dreaming、摘要、sleep/wake、维护恢复及公开激活继续列入 P1，R5 暂缓；本次不变更包版本或既有标签。
- Node 24.9.0 完整回归通过：253 项 Host/Runtime、1 项真实 API 跳过、64 组 Bash（`/tmp/dsh-mbot-domain-candidates-full.log`）。之后补充成功回执与候选文件一致性，类型与 28 项专项全部通过（`/tmp/dsh-mbot-domain-candidates-final-scope2.log`），覆盖删除整文件/单行、旧证明拒绝、真实原生重载与提交中断恢复。首次专项因手工构造的 tool/result 缺少原生 surfaceOp 标记失败，修正夹具后复验，保留 `/tmp/dsh-mbot-domain-candidates-final-scope.log`。
- 四类实际安装全部通过，覆盖同一内部 Session 的 v4→v5 升级及候选 Git 证明（`/tmp/mbot-plugin-install.4zGtk1`、`/tmp/dsh-mbot-domain-candidates-install.log`）。tarball Chromium 通过预留拒绝、双窗口、收信重试、刷新、SIGKILL 后同 ID 恢复和私人主 Session 续聊，实际截图已检查（`/tmp/mbot-gui-conversations.1aVFqN`、`/tmp/dsh-mbot-domain-candidates-gui.log`）。351 条文档链接、包资源、Bash 语法及 `git diff --check` 通过；本阶段未运行真实 API 或 R5。

### 域 Dreaming 取材与计划校验

- 抽取共用的 `context-restore` 读取器，checkpoint 与域维护复用原生/Git/context/candidate 证明，Git history/batch 读取禁用 replace。域 Dreaming 仅接收已完成回合中有成功工具回执的候选，官方原生 fold 核验来源 cut/Inbox；未结算、缺日志、未审计回合及域身份冲突拒绝。固定 Git 视图、整条候选预算、增量 cursor、当前凭据脱敏均有验证。
- 新增独立辅助请求构造及结构化计划校验：只声明 system/user 两条消息和无工具的 `mbot-domain-dream` purpose；仅本域已发布且未脱敏的 memory/reference 可提出逐行编辑，共享/协议/SOUL 只读。每项取舍/删除保留来源与依据，检查链接、实际原文预算、Unicode 和凭据；输出冻结写集，不修改工作树或消费 checkpoint。域仍 reserved，模型执行、持久维护、回滚与恢复留在 TODO，详见 [独立域 Dreaming](docs/domain-dreaming.md)。
- Node 24.9.0 完整回归通过：263 项 Host/Runtime 通过、1 项真实 API 跳过、64 组 Bash（`/tmp/dsh-mbot-domain-dream-full.log`）。补充链接标签和脱敏原文预算检查后，类型与 8 项专项通过（`/tmp/dsh-mbot-domain-dream-final-scope.log`）。早期专项中将展示卡片缺失误判为必须拒绝，以及测试清单重复列入同一文档的问题均已修正；保留 `/tmp/dsh-mbot-domain-dream-scope.log` 和 `scope2.log`。
- 四类安装全部通过，实际包内执行取材/请求构造/计划校验，并确认没有写入工作树（`/tmp/mbot-plugin-install.LUBZve`、`/tmp/dsh-mbot-domain-dream-install2.log`）。首次 tarball 夹具因局部 `readFile` 遮蔽顶层导入失败，修正测试后重跑矩阵，保留 `/tmp/mbot-plugin-install.kgcsPh`。361 条本地文档链接、包资源、Node/Bash 语法及 `git diff --check` 通过。没有新增 GUI 流程，本阶段未运行 Chromium、真实 API 或 R5。

### 域 Dreaming 持久维护与恢复

- 新增可信 Host `runtime.dream(agent)`：原生维护生命周期与 BotCoordinator 屏障内执行隔离、无工具的辅助模型；输入/输出/用量在原生 Session 标记并 flush，模型正常结束后才接受逐行计划。域仍为 reserved，公开域命令、实体准入、摘要及 sleep/wake 联合流程保留在 TODO。
- 持锁 helper 保存工作树外维护 journal v2、完整阶段快照和明确 commit intent；工作树持久标记阻止 Host/CLI mutation/run/dream/resume 绕过。按原权限写入、fsync/rename，私有 Git index 同次提交本域记忆、报告和消费 checkpoint，记录知识版本前后值；Git 写子进程继承两把锁。
- 恢复重建原生/Git 来源、消费链、模型计划和完整派生写集；未持久计划只中止，已保存计划不重调模型，已提交只补原生回执/flush 与结算。支持真实部分写入、Runtime 卸载/模块交接、Git 引用更新前后 SIGKILL 和整个 Host 崩溃后同原生 Session 冷恢复。篡改、未知修改、未退出写者和缺失证明均拒绝并保留现场。契约见 [独立域 Dreaming](docs/domain-dreaming.md)。
- Node 24.9.0 完整 Host/Runtime 首轮为 279 项通过、1 项真实 API 跳过、1 项旧域恢复测试被短命 `/proc` 进程拒绝。确认 PID 已退出后专项复验通过，核对原失败现场 HEAD/工作树/journal 未变；64 组 Bash 另行全部通过。日志 `/tmp/dsh-mbot-domain-maintenance-full.log`、`/tmp/dsh-mbot-domain-maintenance-regression-retry.log`、`/tmp/dsh-mbot-domain-maintenance-bash.log`，现场摘要 `/tmp/dsh-mbot-domain-maintenance-refusal.json`。没有放宽生产写者核验。
- 实际安装暴露夹具原生消息缺 `stream`、独立 helper 无法按 Host loader 解析 DSH peer，以及探针缺 `sessionQuery` inject，均已修正。helper 通过既有固定版本 SDK 定位器加载官方 `foldSurface`，不执行用户 profile；四类安装已通过（`/tmp/mbot-plugin-install.IFg3pP`）。前三次失败产物 `/tmp/mbot-plugin-install.IqmaEs`、`/tmp/mbot-plugin-install.YDZAxd`、`/tmp/mbot-plugin-install.VJDDjd` 保留。
- 最后复核补齐基线 `write-tree/status` 子进程的双锁继承，恢复 helper 退出也纳入原生维护生命周期；类型与 22 项域专项通过（`/tmp/dsh-mbot-domain-maintenance-final-scope2.log`），覆盖孤立索引写入和引用更新期间恢复拒绝、退出后单次结算。最终源码/tarball/Git/Web tarball 四类安装复验通过（`/tmp/mbot-plugin-install.XGLNtM`、`/tmp/dsh-mbot-domain-maintenance-install-final.log`）。362 条文档链接、包资源、语法及 `git diff --check` 通过。本阶段没有新增命令/UI，未运行 Chromium、真实 API 或 R5。

### 活动域回合摘要与恢复

- 内部域事务新增 journal v6/runtimeOwnership v5、compactionPolicyVersion 2，兼容 v4 只读和 v5 候选历史。原生压力触发、范围、工具配对和 replacement 保留；辅助请求只取已审计域历史与本轮来源，携带完整 scope 和发送者，排除 boot/view 文档正文。摘要复用绑定知识版本，普通回合在知识更新后退役，下一次沿原始来源重建。契约见 [活动域回合摘要](docs/managed-compaction.md#活动域回合摘要)。
- 原生/Git/context 封存 policy/request/output hash、来源及候选；v6 恢复使用独立证明，不降为候选/只读契约。提交失败、Git 已提交但结算丢失、flush 失败和 Runtime 模块替换均单次恢复。回复查询对 v6 重验完整历史与官方原生 fold；独立 helper 共享 SDK 定位器。输入预算覆盖域包装，输出流限额 2 MiB，身份命中凭据（含模型期间新注册）时拒绝生成摘要。
- Node 24.9.0 完整 Host/Runtime 首轮 293 项通过、1 项真实 API 跳过、1 项旧前台恢复测试因不可检查的 `/proc` PID 3567500 拒绝。确认 PID 退出后，15 项专项全部通过，原现场 HEAD/工作树/journal 指纹未变；64 组 Bash 全部通过。最后新增身份凭据检查后，16 项域摘要专项及类型检查通过，覆盖 v5→v6 历史、空/非法输出、预算临界、跨域/无证明摘要拒绝、取消/晚到 Inbox、v6 候选 Dreaming 取材和恢复。日志 `/tmp/dsh-mbot-domain-compaction-full.log`、`/tmp/dsh-mbot-domain-compaction-final-scope.log`、`/tmp/dsh-mbot-domain-compaction-final-scope3.log`、`/tmp/dsh-mbot-domain-compaction-bash.log`；原现场摘要 `/tmp/dsh-mbot-domain-compaction-refusal.json`。
- 安装验收暴露夹具的 maxTokens、消息钩子及 Cordis scoped 服务注入问题，已修正。完整 profile 的 agent-instructions 会注入私人目录指令，生产域闸门正确拒绝；当前域模型安装夹具显式关闭该全局贡献者，默认 profile 的每域配置列入公开激活待办。此前失败产物和诊断日志保留在 `/tmp/mbot-plugin-install.Hl2XIE`、`On64SM`、`ibXfsK`、`OfQM2W`、`JbPJJd`、`ahbi74`、`lWPMp4`、`pjoQBo`、`G4nEZ1`、`MfvTfR`；Web 单模式最终通过 `/tmp/mbot-plugin-install.vy1LGf`。
- 最终 tarball/source/Git/Web tarball 四类安装全部通过，实际执行 v6 原生摘要、来源审计与独立回复 helper（`/tmp/mbot-plugin-install.zpcnCf`、`/tmp/dsh-mbot-domain-compaction-install-verified.log`）。368 条本地文档链接、包资源、类型、Node/Bash 语法与 `git diff --check` 通过。
- 公开 registry/准入继续 reserved；独立手动域 compact、sleep/wake、所有者域命令与公开实体激活仍未完成。未更改包版本/标签，未运行 Chromium、真实 API 或 R5。

### 独立域手动摘要维护

- 可信 Host `runtime.compact(agent)` 已支持附着域的独立手动摘要。公开 `ManualCompactAgentContext` 将原生维护覆盖到 Git 审计、回执 flush 和 helper 退出；BotCoordinator 与双数据锁贯穿操作，普通域命令/业务准入仍 reserved。私人 compact 保留原路径。
- 域 Dreaming 与 compact 共用持久写集事务，后者采用 journal v2/domain-compact、固定来源 cut/知识版本及域内不可变 Git 报告。上下文、回复与 Dreaming 共同重验原生范围、Git 父 HEAD/写集和来源依赖；失败摘要也封存真实结果，未提交摘要不进入可信 catalog。跨 Runtime/Host 恢复不重调模型或重复提交，未知写者/工作树变化与缺失证明拒绝。
- Node 24.9.0 完整 Host/Runtime 首轮 312 项通过、3 项失败、1 项真实 API 跳过（`/tmp/dsh-mbot-domain-manual-full.log`）。两项暴露 scoped 原生后端不可见及错误文案兼容问题，已修复；另一项旧恢复测试被不可检查的 `/proc` PID 3961910 拒绝。已确认该 PID 退出，但原插件夹具由清理钩子删除，无法复核原现场；新隔离夹具的专项复验通过，不将其记作原现场恢复证明。
- 相关 41 项串行专项全部通过（`/tmp/dsh-mbot-domain-manual-final-scope.log`），涵盖 Dreaming 共用事务回归、原生压力摘要、取消/晚到 Inbox、Git 写者 SIGKILL、真实 Host 崩溃、同 Session 冷恢复、模块交接及审计篡改拒绝。后端初始化最终调整后另有 3 项相关复验通过（`/tmp/dsh-mbot-domain-manual-backend-final.log`）。
- 安装首轮因复用曾被 reserved 闸门拒绝的 Session，触发未审计历史拒绝（`/tmp/mbot-plugin-install.HC8QES`）。夹具改用独立的干净域，保留原拒绝回合与生产校验；源码/tarball/Git/Web tarball 四类实际安装全部通过，包含活动回合摘要、独立手动摘要及 checkpoint 读取（`/tmp/mbot-plugin-install.wwWbqk`、`/tmp/dsh-mbot-domain-manual-install-final.log`）。
- 64 组 Bash 回归全部通过（`/tmp/dsh-mbot-domain-manual-bash.log`）；公开类型、374 条本地文档链接、包资源、Node/Bash 语法和 `git diff --check` 通过。本阶段没有新增公开 GUI 流程，未运行 Chromium、真实 API 或 R5；域 sleep/wake、所有者域维护命令及公开激活继续列入 TODO。
- 新验证覆盖多轮复用、知识更新退役、无效模型输出/取消、晚到 Inbox、Runtime 替换、计划/提交/回执丢失、Git SIGKILL、整个 Host 在模型/计划阶段 SIGKILL，以及原生/审计篡改。详细契约见 [独立域手动维护](docs/managed-compaction.md#独立域手动维护)。域 sleep/wake、公开命令及实体准入仍在 TODO；R5 暂缓。

### 全 Bot 睡眠 cutoff 与唤醒基础

- 新睡眠 journal schema 3 固定私人主 Session、所有域成员/权限、角色、原生前缀与 Git 知识版本。冷实体只 resolve，原生确认未物化的 reserved 身份保持 absent；wake 在 Bot 屏障/数据锁内重新验证全部参与者后才清除睡眠状态，失败保留。恢复不再把普通 Git HEAD 前进作为 Dreaming 完成证明，旧 schema 1 保留读取。
- 多域默认 Dreaming/compact 串联及各阶段联合恢复继续待办；当前多域仅提供显式 skipDream 且不 compact 的睡眠/唤醒基础，域仍 reserved。契约见 [睡眠模块](docs/sleep-wake.md#多对话-cutoff-与唤醒基础)。
- Node 24.9.0 完整回归通过：317 项 Host/Runtime、1 项真实 API 跳过、64 组 Bash（`/tmp/dsh-mbot-sleep-cohort-full.log`）。最后补齐损坏记录拒绝后，4 项睡眠专项通过（`/tmp/dsh-mbot-sleep-cohort-final-scope.log`），覆盖私人/域/absent 成员、原生前缀篡改、降级/权限变化拒绝、Runtime 替换、真实 Host SIGKILL/冷唤醒及普通 human 提交不冒充 Dreaming。早期篡改测试直接调用了严格 journal reader 而未重算 hash，修正测试后复验；保留 `scope2.log` 失败证据。
- 最终源码/tarball/Git/Web tarball 四类安装全部通过，实际核验预留域保持 absent 的睡眠 cutoff 与原主 Session 唤醒（`/tmp/mbot-plugin-install.uaArq2`、`/tmp/dsh-mbot-sleep-cohort-install-final.log`）。
- 新增 `test:gui-sleep`，tarball Chromium 验证睡眠/唤醒控制卡片、原 Inbox 字节与 MessageId、刷新、Host SIGKILL 后同 Session 恢复、零睡眠模型调用和醒后单次消费/审计（`/tmp/mbot-gui-sleep.dNEKDs`、`/tmp/dsh-mbot-sleep-cohort-gui3.log`）；实际截图已检查。前两轮修正夹具对 Controller 附着时序及原生逐条取信的假设，失败证据保留 `/tmp/mbot-gui-sleep.TXrbSe`、`/tmp/mbot-gui-sleep.UN64kD`。现阶段 wake 仅恢复准入，后续真实输入驱动原队列，睡眠 Web 输入会产生被闸门拒绝的回合；原生暂停/自动唤醒与完整多域维护仍列待办。
- 共用 GUI 模型夹具的原生摘要回归通过（`/tmp/mbot-gui-compaction.T7DZzl`、`/tmp/dsh-mbot-sleep-cohort-gui-compaction.log`）。类型、377 条本地文档链接、包资源、语法与 `git diff --check` 通过；未运行真实 API 或 R5，不更改版本/标签。

### Tag 候选包与校验和

- CI 新增依赖全部回归/安装任务成功的 `release-artifact`，只对完整版本 tag 生成 tgz、SHA256SUMS 与绑定 tag/commit 的 release.json，保留为 Actions artifact 30 天；不创建 GitHub Release 或发布 npm。同步随包 CI 模板的 tag push 触发和说明，保留 PR/手动触发。
- `ops/release-package.mjs` 拒绝版本/lock/tag/HEAD 不一致、脏工作树、缺失入口、无执行权限、私有/生成文件与已有输出目录，使用实际包字节生成并验证 hash。`test:release` 纳入串行 `npm test`，真实 npm pack 的正反向验收通过（`/tmp/dsh-mbot-release-artifact-test-final.log`）；当前完整包在独立 Git/tag 夹具打包并通过 `sha256sum -c`（`/tmp/mbot-release-smoke.1xmcf83v`），夹具 tag/commit 不是本仓库发布证明。
- 另核对睡眠的 SDK 依赖：rc.5 及候选 alpha.2 的公开 Agent API 尚无独立唤醒已有 Inbox 的入口；完整冷唤醒仍保留待办与 reserved 边界，见 [原生生命周期依赖](docs/sleep-wake.md#原生生命周期依赖)。
- 四类实际安装全部通过（`/tmp/mbot-plugin-install.RyQ3nJ`、`/tmp/dsh-mbot-release-artifact-install.log`）；类型、actionlint、工作流/随包模板一致性、文档与包链接、Node 语法和 `git diff --check` 通过。此阶段未修改 Runtime/GUI，不重复完整业务或浏览器回归；新产物 job 的远端验收需等待获授权的新 tag，R5 继续暂缓。

### 实例管理面板（2026-11-29）

- Plugins → MBot 接通创建/导入/选择/打开/修复/注销和退役列表；独立 owner-only Typert Remote 复用 MBotService、ConfigEditor 与既有绑定/退役流程，空 profile 或损坏主 Session 不需要额外管理会话。严格请求携带稳定 Bot ID/revision，创建在初始化前和登记保存时双重核验；部分成功保留数据与身份供导入/修复。
- 主动诊断规范数据路径、原生工作区/成员、归档/缺失 Session 与格式/身份冲突，仅调用官方 stat，不激活 Agent。前端先 mount 再 inject Remote namespace，打开仅导航发起窗口；修正摘要预算默认展示值为实际 262144 字节。完整跨层配置编辑仍在 P2，详见 [管理面板](docs/management.md)。
- 真实 tarball Chromium 已通过创建/导入去重、A/B 选择与绑定导航、修复保留主 Session、双窗口同步、刷新/Host 重启、缺失数据诊断与失败后新建、注销、开关和卸载，且无模型回合。实际实例/缺失数据截图已检查。Node 24.9.0 完整回归通过：322 项 Node 测试、1 项真实 API 跳过、64 组 Bash（`/tmp/dsh-mbot-management-full.log`）；source/tarball/Git/Web tarball 四类安装通过（`/tmp/mbot-plugin-install.UBxIpQ`、`/tmp/dsh-mbot-management-install.log`）。最终 GUI 另覆盖断网禁写与重连恢复（`/tmp/mbot-gui-management.6dOcoK`、`/tmp/dsh-mbot-management-gui-final.log`）；本阶段未运行 R5 或真实模型 API。

## 0.2.0-rc.1（2026-11-28）

标签 `v0.2.0-rc.1`，单实例持久运行预发布里程碑，包含 R1–R4 和 R5 首批热点优化。

| 交付 | 行为与详细说明 |
|---|---|
| Bot 实例、主 Session 与退役 | profile 内稳定登记、独立数据、原生工作区/主 Session、创建/导入/选择/修复/安全注销；旧 Session 归属和数据保留。见 [实例](docs/bot-instances.md)、[主会话](docs/main-session.md)、[退役](docs/bot-removal.md) |
| 原生 Runtime 与审计反馈 | 模型组装前取得 lease，固定上下文，前台工具/取消/guard/Git/flush 闭合；独立卡片与正常停止计数，创建失败不死锁。见 [Runtime](docs/native-runtime.md)、[反馈](docs/runtime-feedback.md)、[outcome](docs/turn-outcomes.md) |
| 持久恢复与模块交接 | 工作树外私有快照、原子写/fsync、PID 出生身份和内核 boot_id；前台/Worker 支持范围内单次恢复、旧只读回合迁移、共享 gate ABI 2 交接。见 [持久证据](docs/durable-recovery.md)、[恢复](docs/runtime-recovery.md)、[迁移归档](docs/archive/legacy-migration.md)、[交接归档](docs/archive/runtime-handoff.md) |
| 四层 Runtime 与基准 | gate-driver、conversation-session、bot-coordinator、mailbox-facade；Bot 维护屏障、规模基准与 CI 模板。见 [架构与基准](docs/runtime-architecture.md) |
| 消息、IPC 与已审计回答 | 所有者私聊准入、原生 Inbox 去重、profile 私有 Unix 端点、`receipt --wait` 联合核验原生/Git/journal。见 [准入](docs/message-admission.md)、[IPC](docs/host-ipc.md)、[请求结果](docs/request-replies.md) |
| 原生 Worker v3 | 默认开启 scoped botctl，固定角色/任务/子 Session、派生许可、连续事件证明和一次父审计；中断恢复不重启子模型。见 [许可](docs/worker-leases.md)、[执行](docs/native-workers.md)、[恢复](docs/worker-recovery.md) |
| checkpoint 与摘要 | turn 来源快照、知识内容 hash/epoch、原生自动/手动摘要、普通 turn 旧摘要退役、维护中断冷恢复。见 [checkpoint](docs/context-checkpoints.md)、[摘要](docs/managed-compaction.md) |
| sleep/wake 与最小面板 | cutoff → Dreaming → 可选 compact/checkpoint → 持久 sleeping；睡眠收信、同主 Session 唤醒、已提交 Dreaming 不重跑；只读 overview/effectiveConfig 和 Plugins 面板。见 [生命周期与面板](docs/sleep-wake.md) |

性能记录（2026-11-28 本机合成基准，非生产延迟承诺）：1000 轮 checkpoint 全量恢复由 **45.48s 降到 1.05s（约 43x）**；Worker `actor-event` 单事件由 37.9ms 降到 29.8ms，减少全量 JSON 解析与 ledger 重写。`SecretRedactor` 增加基于 mtime/inode/size 的缓存、动态凭据指纹，以及 PEM/URL query 脱敏。原始数据与复跑见 [性能基线](docs/runtime-architecture.md)。

版本内验收覆盖类型、串行 Host/Runtime、64 组 Bash，以及 source/tarball/Git/Web tarball 安装。浏览器专项覆盖主 Session、原生停止、Worker 崩溃恢复、模块交接和原生摘要/刷新；普通 Runtime 使用本地 scripted adapter，真实 DeepSeek 摘要另行验收。逐阶段证据仍保留在相应模块文档及 Git 历史，复跑见 [PLUGIN](PLUGIN.md)。CI 已提供 [模板](ops/ci.yml.example)，尚未启用仓库 workflow。

尚未交付：隔离对话域与真实 IM/peer/outbox、Worker Bash/文件/PTC 及 compaction、未知/其他写者恢复、完整 P2 配置编辑和至少 7 天真实调度观察。正式版范围与依赖见 [DESIGN](DESIGN.md#后续路线)。

## 0.1.1（2026-11-27）

- 修复只执行 `/mbot` 命令的新会话没有结果：最小 lazy-CJS client 激活聊天视图，复用原生命令事件，支持展开、多窗口、刷新/重启重放，不进入模型 role content。
- `init` 通过 ConfigEditor 保存实际目录，保留并发的新配置；创建/保存失败明确报告部分结果。
- 修正中英文 locale 展示字段，增加无开发依赖 Git fixture。类型、16 项 Cordis、64 组 Bash、源码/tarball/Git 安装与 Chromium 验收通过。

此版本尚无 Bot 实例与主 Session；这些能力随 `0.2.0-rc.1` 交付。历史根因、临时证据和复跑见 [0.1.1 验收](docs/archive/0.1-acceptance.md#p0)。

## 0.1.0（2026-11-26）

首个可运行 Cordis Host 插件：独立 Markdown/Git 数据、双 CLI、任务/候选工具、受控 headless run、guard/脱敏/统一审计、Dreaming 续读/回滚、Chief/fresh Worker 星型调度、tick/原样归档，以及 cron/备份/clone 冷启动/人工观察工具。

Linux、Node 22.23.2、DSH 0.2.2-rc.5 下通过类型、11 项 Cordis、64 组 Bash、源码与 tarball 安装和真实模型闭环。M0–M5 的样本、提交和限制统一保存在 [历史验收](docs/archive/0.1-acceptance.md)；其中 M5 只完成第零天演练，未完成 7 天持续观察。操作说明已整理到 [headless](docs/headless.md)、[记忆](docs/memory.md)、[运维](docs/operations.md) 与 [PLUGIN](PLUGIN.md)。

已有标签 `v0.1.0`、`v0.1.1` 保留。Git 标签、npm 发布与 GitHub Release 是不同发布渠道，实际发布情况以对应渠道记录为准。
