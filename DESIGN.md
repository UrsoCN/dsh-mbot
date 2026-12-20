# 架构与规划

本文件是 `dsh-mbot` 的架构与规划大纲，当前版本基线为 **0.2.1（2026-12-20）**。新增方向、依赖和边界先在这里确定，可执行事务拆入 [TODO](TODO.md)，按版本归并的交付摘要见 [RELEASE_NOTE](RELEASE_NOTE.md)，用户操作见 [README](README.md)，插件集成见 [PLUGIN](PLUGIN.md)，模块契约与验证记录见 [文档索引](docs/README.md)。

## 当前基线

| 领域 | `0.2.0` 已实现（含 rc.1） | 后续规划与未交付边界 |
|---|---|---|
| 实例与原生实体 | 稳定 Bot 登记（registry v3）、独立数据、原生工作区/主 Session 绑定/修复（含陈旧 `workspaceRegistry` 成员缓存自愈）、主动只读诊断、安全注销与旧 Session 退役 | 公开对话域实体激活 |
| 核心架构与执行 | 无 DSH/Cordis 依赖的纯 Node `core/`、`HostWriteProxy`、纯 Node 双 CLI、`plugin/dsh-adapter/`、统一持久 `mbot-journal` v1、冻结 `history/` reader、单 ABI drain+重启交接、scoped `botctl` 原生 Worker、只读 `skill` 与受限 `schedule_*` 工具 | Worker Bash/文件/PTC 写工具与 compaction；Bash 写者范围 SDK 缺口（Discussion #14809）及全进程扫描器清理暂缓 |
| 上下文、记忆与维护 | turn checkpoint、原生自动/手动摘要、`mbot-summary-retired` 冷重载退役、陈旧同进程维护 journal 恢复、opt-in 预算化主 Session 上下文（含 `extractionVersion: 3` 写工具/目标过期/状态旁白收紧，Issue #3）、`insight` 记忆修正候选/尾部按需召回与 8 场景确定性对照/隔离域边界（Issue #4）、单所有者与分阶段多域 `sleep`/`wake`（`child` 子槽位 + `/mbot domain` 命令 + `waitForIdle` 公平排队）、`maintain` transcript 月归档/恢复/GC | Issue #3 `shadow → active` 生产校准与 Issue #4 真实模型 A/B 评测；3a.1 原生原语组合后的多域 `sleep` 联调 |
| 消息与对话域 | Web 多窗口、所有者私聊准入（含 `user-approval` / `schedule`）、本地 Unix IPC、已审计回答查询、可信 Host 持久 `replyOutbox`/`ack`、异步 Peer 信封协议与无死锁 Host `peerBridge`（Issue #5）；内部已具备域预留、`VIEW.json`、v4/v5/v6 域事务、`conversationMailbox`、独立域 Dreaming/手动 compact 与分阶段多域 sleep cohort | 两层受维护 Host 补丁组合与 ARM64 验收、公开对话域准入（解除 `reserved`）、真实 TG/QQ 账号绑定、非 `reserved` 跨 Bot peer 执行回合 |
| 管理、运维与工程 | 完整 Plugins 管理面板与 `.mbot/config`/Runtime/原主 Session 模型 CAS 编辑（Chromium 验收）、只读 `overview`/`effectiveConfig`、headless `.credentials.yaml` 与 `MBOT_HEADLESS_SANDBOX` 降级诊断、离线 `hermes-import.py`、GitHub CI 双 Node 回归/四安装矩阵与 `release-artifact` | R5 至少 7 天真实连续运行观察、数万轮大规模压测与冷日志/纯对话分层评估、Polaris 真实 Hermes 备份剩余凭据格式与 50–100 条记忆评测 |

## 原则与真相源

1. Markdown/Git 保存任务、长期记忆和事务审计；DSH 保存原生 Session 事件、Inbox 与执行；MBot Runtime 管理业务准入、上下文和生命周期。
2. 工作 Bot 只读长期记忆，`remember`（含 `--kind insight`）只投候选，独立 Dreaming 是运行期记忆写者；协议、SOUL、配置及工具由人类维护。
3. 数据变更经过 `botctl`、锁、固定 HEAD、guard、脱敏和审计。新 GUI、消息入口、预算折叠、Worker 和维护流程遵循同一恢复边界。
4. 工具代码与 Bot 数据分离，升级保留角色、记忆和历史；schema/契约版本迁移显式校验，不以删除 journal、改 scope 或重建 Session 放行。
5. 外部网页、消息、日志和候选是带来源的数据，不能覆盖角色协议或 Host 权限。同进程受信任插件的接口约束不宣称为恶意同权限代码的安全沙箱。
6. 真实界面、安装、原生 SDK、模型、性能及连续运行分别验收；规划和单次演练不当作已交付能力。

## 身份与数据模型

| 对象 | 当前归属与含义 |
|---|---|
| Bot 实例 | profile 内稳定 `botId`、名称、独立数据目录和默认角色；官方工作区/主 Session 的引用保存在版本化 registry（v3） |
| 角色 | 实例内 `chief/coder` 等 SOUL/MEMORY；与 Bot 实例身份分开 |
| 主 Session | Bot 默认私人对话域，固定 ID，多窗口共用；已开始的 Session 先 resolve/resume |
| conversation | 版本化的 Bot/对话域/原生 Session 身份描述符；目前只开放单所有者私人主对话，额外域保持 `reserved` |
| 独立运行 Session | `run/tick/dream` 每次新建的 headless 会话，不替代主 Session |
| 便携主体身份 | P3 研究方向，尚无正式 `subjectId`/身份文件迁移契约 |

registry 通过官方 ConfigEditor 按 profile 原子保存 `schemaVersion/revision/selectedBotId`、`bots`、`retiredBots` 与 `conversations`，不复制 DSH 事件或完整实体状态。路由优先显式 Bot、调用 Session 的持久绑定、profile 当前选择，再回退旧 workspace；在途操作不随默认选择变化。

创建/导入分为数据、登记、原生实体和导航阶段；保留 provisioning/failed 与预留 ID，部分成功可 repair。基础 headless 缺 Controller 时只登记身份，独立 CLI init 只建 Git。注销移入不可变退役记录，保留数据、历史、Inbox/journal 和旧 Session 的拒绝闸门；同目录重导入获得新 Bot 身份。详见 [实例](docs/sessions/bot-instances.md)、[主会话](docs/sessions/main-session.md)、[退役](docs/sessions/bot-removal.md)。

数据仓库包括 `AGENTS.md`、`MEMORY.md`、`BOARD.md`、`bots/<role>/{SOUL,MEMORY}.md`、可选声明式卡片（`WORLD.md`、`RELATIONS.md`、`EVENTS.md`）、`tasks/`、`inbox/`、`wiki/`（含 `wiki/insights.md`）、`transcripts/`、`dream-reports/`、`memory/`（域清单与归档）和 `.mbot/`。配置入库，锁/PAUSED/原始日志等控制状态忽略，凭据不入库或包。任务 ID 不复用，结果只追加，候选保持原字节前缀；`wiki/ops-log.md` 仅人类可写。

## 核心架构重构与当前分层

核心重构 Phase 0–4（2026-11-29 – 2026-12-07）已完成并合流至开发分支，详细迁移过程已归档至 [核心架构重构方案](docs/archive/core-refactor-plan.md)。重构实现了所有权收敛与执行路径减负：

- **纯 Node 共享核心（`core/`）**：将配置、outcome、Git 批处理/双锁、workspace/lint/脱敏、board/task/remember、`ConversationProfile`、预算/决策/卡片/`insight`/摘要算法、纯 Node 事务核（`turn-engine` / `guard` / `render`）与 `HostWriteProxy`（`turn-proxy.sock`）、维护控制流/月归档/GC、headless `run/tick/dream`、统一 `mbot-journal` v1 与 `outbox` 存储全部下沉为无 DSH/Cordis 依赖的模块，Host 与纯 Node 双 CLI（`bin/botctl`、`bin/mbot`）共享同一套内核。
- **宿主适配收口（`plugin/dsh-adapter/`）**：集中封装 `sessions`、`agents`、`tools`、`llm`、`prompt`、`storage`、`compat`、`turn-outcome` 与 `maintenance-evidence`；`lib/` 仅保留人工 `ops` 与过渡薄桥，旧 Shell 事务/模型桥与无生产调用者的 helper 均已退役。
- **统一 journal、冻结历史 reader 与重启交接**：新回合与维护写入统一 `mbot-journal` v1（`lifecycle`/`policy`/`proofs`、原生 `plugin:mbot/journal-contract` 标记、维护 `current.contract.json` 锚点，见 [统一 journal](docs/runtime/unified-journal.md)）；旧 turn v1–v6 与 maintenance v1–v3 冻结在 `core/history/` 与 `plugin/history/` 仅供只读解释与原版本收尾。代码更新收敛为单 ABI drain + 实际 Host 重启，跨 ABI 原位热重载已退役。
- **暂缓边界与受维护补丁层**：DSH `0.3.0-rc.2`（及既有 `0.2.2-rc.5` 基线）仍缺失 Bash 受管范围生命周期与冷恢复公开接口（见 [已知缺陷](docs/runtime/native-runtime.md#bash-写者归属的-sdk-依赖) 与上游 [Discussion #14809](https://github.com/deepseek-ai/deepseek-harness/discussions/14809)），故 `bin/turn-writers.mjs` 扫描器清理暂缓，现有扫描与恢复边界保留。针对上游缺失的原生暂停/无消息 cold wake/每 Session 贡献者排除与 `undici@8.14.1` 安全修复（`0.3.0-rc.2` 仍固定 `undici@8.12.4`），以及 Telegram/QQ 外部消费与 QQ SDK `drain()`，仓库已在 `0.2.2-rc.5` 基线分别独立验收 [Host 原语](docs/patches/host-primitives.md)、[Host 安全层](docs/patches/host-security-install.md) 与 [IM 补丁](docs/patches/im-platform-contracts.md)，与上游官方能力明确区分；将两层 Host 补丁移植至 `0.3.0-rc.2` 并完成组合与 ARM64 验收列于 [TODO](TODO.md)。

| 路径 | 职责 |
|---|---|
| `core/repo/`、`core/workspace/`、`core/board/` | Git 批处理/双锁、静态配置、模板初始化、lint、Secret 脱敏、看板/任务/`remember` |
| `core/conversation/` | `ConversationProfile`、知识读取、预算化 surface 构造、决策/卡片/`insight` 召回、上下文替换规划与摘要/域信封算法 |
| `core/transaction/`、`core/journal/`、`core/history/` | Node 事务核、`HostWriteProxy`、guard/render/outcome、统一 journal 契约与冻结 v1–v6 历史 reader |
| `core/maintenance/`、`core/headless/`、`core/outbox/` | 维护控制流、Dreaming/域维护、transcript 月归档/GC、headless `run/tick/dream` 与 outbox 存储 |
| `plugin/dsh-adapter/` | 集中封装 DSH Session/Agent/Tool/LLM/Prompt/Storage/Compat 与维护证据端口 |
| `plugin/index.js`、`binding.js`、`removal.js`、`management.js` | Host 服务、registry v3、原生实体绑定/修复/退役与 owner-only 管理面板后端 |
| `plugin/runtime.js`、`gate-driver.js`、`conversation-session.js`、`bot-coordinator.js`、`mailbox-facade.js` | Runtime 四层编排：单 ABI 闸门、回合状态机、Bot 维护屏障、mailbox/outbox 门面 |
| `plugin/workers.js`、`actor-lease.js`、`worker-proof.js`、`plugin/ipc*.js` | fresh Worker 生命周期、派生许可、子事件证明与 profile 私有 Unix IPC |
| `plugin/tools.js`、`commands.js`、`client.js`、`*.d.ts` | 原生模型工具、人类 `/mbot` 命令、lazy-CJS Web 面板与公开类型声明 |
| `bin/`、`lib/`、`skills/`、`templates/`、`prompts/`、`patches/`、`ops/` | 纯 Node CLI 与维护入口、人工 ops 薄桥、运行 Skill、工作区模板、受维护补丁、离线导入与 CI/发布工具 |

Host 不导入 client，共享 DSH/Cordis 服务使用 peers。详细分层及基准见 [Runtime 架构](docs/runtime/runtime-architecture.md)，安装和 effect 生命周期见 [PLUGIN](PLUGIN.md)。

## 事务与上下文

主 Session 在提示组装前取得 turn lease，固定 Git 基准及不可变 ContextSnapshot。Agent-scoped SOUL/协议/MEMORY（及可选声明式扩展卡）位于稳定系统前缀，活跃看板/工作集 `task-state`/`relevantInsights` 位于尾部 `mbot:turn`；运行中不更换知识版本，下一轮等待上轮写者、Git 和原生 flush。原始 log 保持 append-only，公开 `surfaceOp: replace` 退役派生旧视图与折叠旧回合。

当前每轮生成一次 Git 审计；前台工具（含受限 `this_session` `schedule_*` 与只读 `skill`）和 scoped Worker 使用同一父事务。Worker 绑定角色、任务、子 Session 和快照 hash，持派生 token；先 join 原生 activation/工具并 seal 事件，再撤销代理准入并 close Actor，父 turn 单次提交。默认开启的原生 Worker 仅有 scoped `botctl`；独立 headless 的目录 grants 继续按原契约运行。

checkpoint 绑定知识内容 hash、原生有序来源 cut、Inbox 字节与阶段证明，由同一次 Git `runtime.context` 封存，journal 结算和 Session flush 后发布。普通任务/审计引起的 HEAD 变化不代表知识更新；旧回合没有 snapshot 时不补造证明。

自动和手动摘要使用原生 compaction 的范围、工具配对和 replacement。辅助摘要请求与普通 Agent 模型消息区分；摘要来源、知识/策略/请求/输出 hash 联合审计。知识更新后普通 turn 边界使用 `{ kind: 'runtime-context', form: 'mbot-summary-retired' }` 退役旧摘要，保证 DSH v4 冷重载兼容并避免旧规则复活。手动 `/compact`、`/mbot compact`、`botctl compact` 共用维护屏障、Bot 锁和持久维护 journal，失败/取消经 `abort` 端口闭合清理，同进程陈旧维护 journal 可免重启安全恢复。

sleep 固定 cutoff，独立 Dreaming 后按需 compact/checkpoint，再持久发布 sleeping；原生 Inbox 始终收信，wake 沿用原主 Session。维护中断按阶段核验，已提交 Dreaming 不重跑。详细契约见 [事务桥](docs/runtime/turn-transactions.md)、[checkpoint](docs/context/context-checkpoints.md)、[摘要](docs/context/managed-compaction.md)、[睡眠](docs/context/sleep-wake.md)。

私有恢复证据放 Bot 工作树外的持久状态目录，检查 UID/权限/非软链祖先，原子写和 fsync 后发布 journal 与锚点；PID 出生身份与内核 `boot_id` 联合验证。当前 turn 与维护按统一 `mbot-journal` v1 的生命周期/策略/证明恢复，旧前台 v2、Worker v3、域 v4–v6 与维护 v1–v3 由冻结 reader 按原版本解释；未知写者/缺失日志保持拒绝，独立数据 recover 不处理 `agent-runtime`。见 [持久证据](docs/runtime/durable-recovery.md)、[统一 journal](docs/runtime/unified-journal.md)、[Runtime 恢复](docs/runtime/runtime-recovery.md)、[Worker 恢复](docs/runtime/worker-recovery.md)。

## 后续路线

`0.2.0` 正式版定位为**单所有者受管主 Session 稳定里程碑**（含核心重构、统一 journal、完整 P2 配置面板、opt-in 预算化上下文与 `insight` 记忆）。发布后的执行优先级与推荐主线在 [TODO](TODO.md) 维护：

| 阶段 | 设计范围 | 当前状态与阶段出口 |
|---|---|---|
| `0.2.0` 发布与校准（近期） | 签发 `v0.2.0`；Issue #3 上下文预算 `shadow → active` 水位/回本校准；Issue #4 `insight` 对照评测；启动 R5 至少 7 天真实连续观察 | tag 远端 CI 与候选产物通过；形成预算与 `insight` 实测结论；累计 ≥7 天人工 ops-log |
| P1 阶段 3a（**推荐主线**） | 组合已独立验收的 Host 原语 + 安全安装层（undici 8.14.1）→ 默认多域 sleep 维护串联 → 解除 `reserved` 开放公开隔离域 → 接入真实 TG/QQ 适配器 | 组合产物与 ARM64 验收通过；多域/主人私聊/群/不同用户隔离、多域 sleep/wake、IM 路由与重启绑定闭合 |
| P1 阶段 3b | 独立 Bot 异步 peer 信封、目标权限、correlation/causation 与 hops/TTL（回应 Issue #5，复用公开域与已交付 `replyOutbox`） | 回复只回原路线，A/B 互相请求不持锁死锁 |
| P1 阶段 4 | 原生 Worker 目录 grants、受沙箱约束的文件/worktree/Bash/PTC 写工具、Worker compaction 与扩展 Writer 恢复 | 与上下文预算协同外置重型工具 IO；Bash 全进程扫描器清理继续等待上游 SDK 缺口 |
| R5 规模演进与配套（中长期） | 数万轮/数百 MiB `bench:runtime` 压测与冷日志/纯对话分层评估；版本化 Markdown 结构标记；Polaris Hermes 剩余凭据格式与 50–100 条记忆评测 | 增长数据可复现，优化保持审计/恢复等价；全来源/Git blob 通过后再部署真实备份 |
| P2 完整管理 | 数据（`config-v1`）/Runtime（`runtime-v1`）/原主 Session 模型（`model-v1`）编辑、凭据引用与完整 Chromium 全流程 | **已在 `0.2.0` 交付**，见 [管理面板](docs/sessions/management.md) |

### 对话域与外部消息

所有入口共用 Runtime 的来源、准入与生命周期，DSH Inbox 保持唯一模型队列。Web 使用原生提交，适配器直接调用 Cordis service，CLI 走 IPC；运行内数据工具使用当前 lease，不能等待同一 Session 的外部 FIFO。

默认私人主 Session 只接所有者对话；专用 TG 私聊可共用它，群/其他用户/独立 peer 使用隔离 conversation。`conversationKey` 由可信 Host 确认平台、账号、空间/线程、发送者和 visibility，正文不能指定私人 Session 或冒充所有者。记忆过滤接齐前不开放额外域。QQ 单账号按 `@alias` 路由；传话 Session 仅做路由/展示，不持有目标完整记忆。

域内部基础设施均已落地并通过内部夹具/安装验收（详述见 [对话域](docs/sessions/conversations.md)、[域 Dreaming](docs/sessions/domain-dreaming.md)、[受管理摘要](docs/context/managed-compaction.md)、[多对话睡眠](docs/context/sleep-wake.md#多对话-cutoff-与唤醒基础)）：
- **身份与显式资料视图**：registry v3 域预留、`memory/conversations/<conversationId>/VIEW.json` 与固定 Git blob 读取器（knowledge v2），私人旧资料默认不公开。
- **内部事务、候选与摘要**：v4 只读 / v5 本域候选 JSONL / v6 活动回合摘要与 `conversationMailbox` 收信/去重/回复证明；私人 Dreaming 按原始 Git 审计排除域 transcript。
- **可信 Host 域维护**：`runtime.dream(agent)`（无工具辅助模型、逐行写集、消费链审计与恢复）与 `runtime.compact(agent)`（`ManualCompactAgentContext`、域内不可变报告与恢复），以及全 Bot 睡眠 cohort schema 3（目前仅 `skipDream`）。
- **最后闭环缺口**：组合已独立验收的 [Host 原语补丁](docs/patches/host-primitives.md)（提供每 Session `disableAgentInstructions()`、原生持久暂停与无消息 `wake()`）与 [Host 安全层](docs/patches/host-security-install.md) 后，串联默认多域 Dreaming/compact 睡眠与联合恢复，再解除 `reserved` 闸门并接入 [Telegram/QQ 补丁](docs/patches/im-platform-contracts.md) 与 [可信 Host outbox](docs/messaging/outbox.md)。

`outbox` 复用已核验 `replyId`/`replyRoute`，区分投递确认与不确定；原生 `confirmed` 只证明 flush，`ended` 不证明 Git 成功。独立 Bot 用异步信封与目标授权，A 不持锁等待 B，树内 `send_message` 仅用于本轮 Worker。外部副作用不承诺跨系统 exactly-once，设计细节见 [Session Runtime](docs/sessions/session-runtime.md)。

### 完整管理与配置

DSH Plugins → MBot 已复用 `dsh.client`、lazy-CJS factory、Plugins 槽位、ConfigForms 与 owner-only Typert Remote，交付完整的实例创建/导入/选择/打开/修复/注销、独立退役列表、只读原生 `stat` 实体诊断，以及数据配置（`config-v1`）、Runtime 配置（`runtime-v1`）与原主 Session 模型选择（`model-v1`）三层独立 CAS 编辑与凭据引用/掩码展示（见 [管理面板](docs/sessions/management.md)）。各层独立结算并报告部分成功，凭据明文继续由 DSH Models 页维护，CLI/headless 继续独立可用。

### 性能与事务演进

`0.2.0-rc.1` 已将 1000 轮 checkpoint 恢复从 45.48s 降到 1.05s，优化 Worker `actor-event` 顺序追加和 `SecretRedactor` 缓存；核心重构进一步将常规数据工具与事务核进程内化。后续先测数万轮、更多事件和数百 MiB ignored 文件，记录时间、峰值内存、子进程与复制量，再决定冷日志归档/不可变 manifest 或纯对话审计分层（保持线性 Git 历史，以“Git 状态锚点 + 原生 Session seq/hash”联合锚定，先证明恢复与 Dreaming 等价）。

缩短模型等待期的锁持有范围仍需独立验证写集隔离与回滚所有权；移除同 UID `/proc` 扫描器继续等待上游 DSH 提供 Bash 受管范围生命周期与冷恢复接口。Markdown 固定中文标题依赖与 MEMORY/BOARD 硬预算按实测逐步评估版本化结构标记与分级归档，保持旧模板兼容。

### 预算化主 Session 上下文

2026-12-08 实际运行实测（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）表明：仅依赖 DSH `dsh-compaction-basic` 的被动 0.8× 窗口阈值时，主 Session 在 20 轮即可膨胀至 256k–473k tokens，其中历史 `assistant reasoning`（51.7%，由 `dsh-llm-deepseek` 按 `surface` 上行重放）与工具 IO（43.9%）合计占约 95.6%，而 `SOUL`/`AGENTS`/`MEMORY` 等设定卡片合计不足 0.3%，导致成本上升与模型注意力偏离人格与长期目标。

`0.2.0` 已在 MBot 层（复用 DSH 原生 `surfaceOp: { op: 'replace', startSeq, endSeq }`，不改写原始 append-only 日志或 LLM 中间件，保留 `dsh-compaction-basic` 兜底）交付 **opt-in 预算化 surface 构造**（默认 `mode: 'off'`，支持 `off` / `shadow` / `active`），详细契约见 [预算化主 Session 上下文](docs/context/context-budgeting.md)：

1. **五桶软预算与可观测性**：按 `cards` / `task-state` / `recent-full` / `recent-qa` / `folded` 分解 surface tokens 并记录折叠前后 `cache_read` 命中率，先有读数再演进默认策略。
2. **稳定卡片层 + 独立工作集任务状态卡与 `insight` 召回**：角色、协议、长期记忆和可选世界观/关系/事件卡位于稳定系统前缀；活跃看板、回合末薄 `task-state` 与从 `wiki/insights.md` 召回的 top-3 `relevantInsights`（[Issue #4](https://github.com/UrsoCN/dsh-mbot/issues/4)）位于尾部，与长期 `Dreaming` 分离。目标只取人类意图，跳过定时提醒 JSON；工作集和折叠历史共用最终答复的决策抽取，最多两条完整结论及原生 `seq`，不从 `reasoning` 猜测。
3. **高低水位批量折叠与跨回合工具治理**：保留最近 1–2 轮完整工作窗，同一回合保留完整工具输出；跨回合才将超长旧输出脱敏落盘。到高水位一次性折叠安全旧区间（回合中途插入 `next-step` 用户/通知消息时按各自工具配对自洽的子区间原子折叠并逐字保留中途消息；已恢复的中间工具报错不再误 pin），剥离 `reasoning`、压缩工具链并保留最终结论和来源；高龄已 Dream/未 Dream 历史分别收束为 `mbot-dream-folded` / `mbot-overflow-rollup`。低水位是软目标，受保护下界高于低水位时按 `minBatchTokens` 攒批并由 `maxPaybackTurns`（默认 8）自动跳过负收益折叠，报告剩余超额、受保护原因分解、节省量、回本与状态；新 compaction input 以 `foldSourceVersion: 2` 拒绝重引入 `reasoning`，同时保留冻结的 v1 校验兼容历史证明。
4. **深回忆与 Worker 外置协同**：优先复用已放行的 `session_event_read` / `session_search` / `session_event_search` 接通按需深回忆；并与 P1 的原生 Worker 写工具协同，从源头把重型事务移出主 Session。

### 验收与配套工程

仓库 CI 使用 Node 24.22.3 / 24 两档（DSH `0.3.0-rc.2`），执行类型、串行 Host/Runtime、Bash 与 source/tarball/Git/Web tarball 安装矩阵，完整版本 tag 另生成 `release-artifact`；R5 规模基准由人类按阶段运行，真实 API/GUI 单独验收。对齐 `engines`、固定 peers 与实测版本，不把声明范围当兼容证明；详见 [发布检查](docs/verification/plugin-standard-review.md) 与 [0.2 阶段验收](docs/verification/0.2-acceptance.md)。

已交付 `skills/mbot/SKILL.md` 随包分发、`maintain` transcript 月归档/GC 与联合恢复入口；剩余配套包括 Polaris 真实 Hermes 备份的剩余凭据格式收敛与 50–100 条私有记忆评测（建立评测后再决定全文索引/检索方案，Markdown/Git 继续是真相源）。

## 远期研究（P3）

以下保留原 TODO 的完整研究方向与实现设想。字段名、服务名、目录布局和工具命令均为候选方案，尚无对应实现/API 承诺；涉及新权限或生产切换时另行设计与验收。

在 P1/P2 完成上下文生命周期、可见域隔离、Worker 写工具与管理面板后，分阶段探索让 Bot 从受控任务执行器演进为具备持久数字身份、工具链自我改进、跨平台社会参与和自主探索能力的数字主体（Digital Lifeform），不提前干扰 0.2.0 核心闭环：

### P3.1 · 持久数字身份与凭据治理（Identity Core & Secret Store）

区分稳定主体身份（便携主体标识、生命周期代数与经历归属）、Host Bot 登记/角色及其本地 Git `user.name`/`user.email` 作者元数据、多平台外部账户（GitHub、QQ、Bilibili、GitLab/Gitea/Codeberg、博客/论坛等不必公开关联的外部身份）与社区社会身份；身份与具体模型、Session 及宿主 Runtime 解耦，跨环境迁移保持同一主体连续性。外部认证优先使用 GitHub App（短期 Installation Token 或授权 User-to-Server Token）、人类负责的 Machine User 或 OIDC，OAuth/Cookie/私钥等存入独立 Secret Store，绝不入 Git、日志或模型上下文；Agent 仅通过类似 `safe-outputs` 的受控工具申请最小权限操作，Host 核验授权并记录实际执行 `botId`，遵守平台规则禁止自动化批量注册账号，对外公开互动明确标注 AI/Bot 身份且不伪装人类

实现设想：先定义便携主体身份（字段候选 `subjectId`）与当前 Host 登记 `botId`、角色、conversation、原生 Session 的映射和迁移规则，保留现有注销/重导入与旧 Session 退役语义；再在数据仓库根目录新增人类/受控迁移维护的 `IDENTITY.md`（或结构化导出头），固化主体身份、出生时间、`generation`、默认本地 Git author 与公开 AI 身份声明，使仓库脱离 DSH 迁往其他框架时仍自带完整主体身份。本地 Git author 不代表平台认证身份。修改 `mbot_git` 按操作主体显式注入 `GIT_AUTHOR_*`（区分 `human`、Bot 主体与具体 `role`）并用 `GIT_COMMITTER_*` 标识宿主审计实例。在 Host 新增独立 `mbotSecrets` 服务（基于系统 keyring 或 `${DSH_HOME}/secrets/mbot/` 下 `0600` 加密存储，禁止放入数据仓库），profile 登记只保存 `{ platform, accountAlias, credentialRef, ownerPrincipal, scopes }` 引用；对 GitHub 在 Host 内用 App 私钥签发 JWT 按需换取短期授权 Token（启动时自动向 `SecretRedactor` 注册令牌指纹），对模型只暴露声明式动作工具并在审计 `meta.json` 封存主体、Host Bot/role 与外部请求回执

### P3.2 · 隔离工具自演进闭环（Agent Self-Development PoC）

利用 Bash/文本编排可读可改的优势，允许 Bot 在运行中识别脚本、提示词、工具封装或流程缺陷，在独立开发分支/Git worktree（`bot-dev`）中分析源码、修改实现、运行原有与新增测试、对比前后行为并生成可审查的实验报告（Self-Development Journal），失败自动回滚，经验经候选/Dreaming 沉淀到长期记忆。严格隔离开发工作树与当前正在运行的生产环境：Host 权限闸门、身份认证、锁、guard 与审计/回滚机制不可由 Bot 自行修改或关闭，正式切换生产版本保留人工审批与回归回退

实现设想：新增 `plugin/self-dev.js` 与 `botctl dev` 受控子命令族（`dev_create` / `dev_verify` / `dev_report`），在数据仓库与运行插件目录之外的私有沙箱（如 `${DSH_HOME}/mbot-dev/<botId>/<expId>`）通过 `git worktree add -b bot-dev/<expId>` 拉起隔离源码树，仅对该 worktree 派生本轮 Worker 文件/Bash 写权限。`dev_verify` 由 Host 在剥离真实凭据、隔离 `TMPDIR`/`DSH_HOME` 的干净子进程组中运行 `npm test` 与基准对比，超时强杀整个进程组，将脱敏 diff 摘要与测试指标写入数据仓库受保护目录 `development/experiments/<expId>.md`。在 Host 硬编码**不可自修改可信基（TCB）路径黑名单**（`core/transaction/guard.js`、`core/transaction/write-proxy.js`、`plugin/redact.js`、`plugin/secrets.js`、审批策略与 `self-dev` 验收器本身——涉及 TCB 的改动仅允许导出人工提案，禁止本地激活）；非 TCB 改进须经人类 `/mbot dev promote <expId>` 原子切换插件版本指针并记录回滚锚点，若新版本触发连续故障熔断则自动回退至上一稳定版本

### P3.3 · 自主开源贡献与仓库维护 Agent（Autonomous Contribution & Maintainer）

封装独立于 Chief 提示词的托管平台桥接层（`github-bridge`，按需衔接 GitHub Apps、Agent Apps、Agentic Workflows 等官方入口并可扩展至其他 Git 平台）；当 Bot 评估某项自身改进或通用缺陷具有普适价值时，先检索上游 Issues/PR 去重，整理脱敏日志与最小复现，起草 Issue 或在独立分支提交附设计背景与测试证据的 PR 并跟进 Review，将采纳/拒绝反馈记入记忆。支持项目维护者委托专门的 Repository Maintainer Agent 辅助 Issue 分类/去重/信息引导/源码定位、外部 PR 规范初审与测试汇总及文档/讨论跟进；内置来源标识、速率限制、去重与测试门槛防止多 Bot 互刷或循环互认错误结论，合并、发布与架构决策保留人类最终审批

实现设想：定义平台无关的 `CodeHostBridge` 接口（首期实现 GitHub REST/GraphQL + Webhook 适配器，预留 GitLab/Gitea 扩展），采用类似 GitHub Agentic Workflows `safe-outputs` 的读写分离模型——上游检索与 diff 阅读归为只读工具，外部写入收敛为受控动作（`draft_issue`、`push_candidate_branch`、`open_draft_pr`、`reply_review`），要求必须附带本地 `dev_verify` 通过证明 hash 与上游相似 Issue/PR 查重列表，默认落地为待人工确认队列或仅限 Fork 分支 Draft PR，并在 `development/contributions.jsonl` 追踪外部状态供后续 Dreaming 回流经验。Maintainer Agent 以独立 Bot 实例 + 专用 `maintainer` 角色运行：所有外部 Issue/PR/评论正文一律包裹 `<external-untrusted>` 标签并禁用高危写工具以阻断 Prompt 注入，外部 PR 验证必须在无密钥、禁外网的一次性隔离 worktree/容器中执行；在 `github-bridge` 内置基于发送方身份/App ID 的令牌桶限流与自环阻断（忽略本 App 自身事件及无新提交证据的连续 Bot 互评）

### P3.4 · 跨平台社会存在、多域记忆与可演化人格（Social Presence & Layered Memory）

围绕统一 Identity/Memory Core 建立标准化平台适配器（如对接 `dsh-bili-discroll` 类 Bilibili 主动浏览/收藏/评价、AstrBot/MaiBot 类 QQ 群聊关系与情境主动发言、GitHub 与博客/论坛等数字空间），保持“身份统一但账户、凭据与隐私可见域彼此隔离”，外部网页/评论/群聊资料始终作为非信任数据注入且不覆盖协议或 Host 权限。在 Markdown/Git 真相源与 Dreaming 治理上扩展情景经历（Episodic）、知识（Semantic）、社会关系（Social：人物、群组/社区、互动历史与待跟进事项，区分自我观点、授权关系、公开观察与私密会话，落实来源记录、数据最小化、保留期与删除机制）、技能流程（Procedural）与反思（Reflective：兴趣变化、知识盲区、经验教训）分层；区分慢变基础人格（Core）、随经历演化的发展人格（Evolving）与按社区调整的情境表达（Contextual），以受审计状态维护代替无限拼接静态 `SOUL.md`

实现设想：在 Cordis 层抽取标准 `mbotAdapter` 服务契约（入站 `ingest -> AdmittedEnvelope` 强制绑定 `{ platform, accountId, spaceId, senderId, visibility }`，出站 `dispatch -> DeliveryAck` 复用 P1 outbox），不强行合并外部框架代码，而是通过事件/MCP/OneBot v11 协议桥接 `dsh-bili-discroll`、AstrBot/MaiBot 等生态；群聊适配器前置轻量规则/小模型相关性门控与冷却窗口，避免每条群消息唤醒主模型或主动刷屏。将数据仓库记忆目录扩展为带 YAML 元数据头（`visibility`、`source`、`updatedAt`、`expiresAt`）的五域结构（`memory/{episodic,semantic,social,procedural,reflective}/`），在 `captureContext` 组装 `ContextSnapshot` 时按当前 `conversation` 的 `visibility` 在 Host 代码层硬过滤不可见条目（如群聊与公开平台绝不加载 `owner-private` 或异群社交记忆），并在 `Dreaming` 增加过期/撤回社交数据的定点清除（redaction/prune）能力。将角色人格拆分为人类只读锁定的 `SOUL.core.md`、仅允许 `Dreaming` 在单次 diff 比例与总字数预算内附依据渐进更新的 `SOUL.evolving.md`、以及按 `platform/spaceId` 映射的 `SOUL.contextual.yml`，三者共同纳入 `knowledge.version` 哈希封存

### P3.5 · 数字生命体运行时与受治理的自主探索（Digital Lifeform Runtime & Exploration）

从单次请求驱动扩展为事件循环与主动调度驱动的持续生命周期（衔接 `ACTIVE` / `IDLE` / `SLEEPING` / `DREAMING` / `DEVELOPING` / `SUSPENDED`，空闲休眠不持续空耗算力）；除外部响应（Reactive）与目标执行（Goal-directed）外，支持在无指派任务时基于长期兴趣与近期反思生成自主探索活动（Exploratory / Reflective，如自主阅读、浏览社区、研究项目、整理认知），允许非功利性的兴趣演化而不强制以服务人类任务为唯一终点。配套 Agency Controller 明确创建者不可突破的治理边界（授权平台/账户、公开动作审批、禁止擅自开户或资金交易、发言频率与打扰控制，以及每日模型调用/并发任务/每小时外部动作/开发作业配额），防止目标漂移越界；工程上只构建可验证的身份连续性与自主行为，不对主观意识或法律人格作超证据断言

实现设想：新增 `plugin/lifeform-scheduler.js` 与 `plugin/agency-controller.js`：状态机在 `IDLE`/`SLEEPING` 阶段释放活跃模型会话内存，仅保留轻量事件队列与定时唤醒器（零空转 Token 消耗）；高优外部消息可抢占尚未提交外部副作用的后台探索，而睡眠维护仍走 P1 阶段屏障。低优先级“探索脉冲（Exploratory Pulse）”仅在无待办任务、满足最小静默间隔且剩余预算充足时触发，读取 `memory/reflective/interests.md` 中的兴趣主题权重与开放问题，发起有明确步数/时长上限的只读或沙箱探索回合（产出阅读札记与 `remember` 候选，由夜间 `Dreaming` 更新兴趣权重并抑制同质化死循环）。`AgencyController` 维护跨重启持久化的滚动配额账本（`.mbot/quotas.json`：按日统计模型 Token、自主探索次数、`bot-dev` 作业数，按小时统计各平台外部动作数）与动作分级策略表（`allow` / `notify` / `require_approval` / `forbid`，默认将公开发帖、建库、外部写操作设为 `require_approval`，将注册/购买账号与资金交易硬编码为 `forbid`），在 `beginTurn` 与工具 `guard` 双重拦截，超限自动转入 `SLEEPING` 或 `SUSPENDED`

### P3.6 · 单实例原型验证与多主体数字世界（Prototype → Multi-Lifeform Digital World）

先以单个持久数字生命体原型长期运行，验证跨模型/重启的身份连续性、兴趣自发形成、跨平台记忆一致与隔离工具自改进闭环；稳定后再扩展多数字生命体共存协作生态及轻量数字社区设施（公开动态广场、共享知识图书馆、合作研究/开发公会与工作坊、记忆档案馆等），验收多主体自主交流、协作开发与社区演化下的身份真实性、权限隔离和责任归属

实现设想：分两步落地——① **单主体长跑基准（Prototype Harness）**：先用单个隔离实例（配置独立 `IDENTITY.md`、测试用 Bilibili/IM/GitHub 沙箱账号与严格日配额）连续运行 14–30 天，建立自动化可观测指标（跨模型/重启后记忆召回一致性、探索主题多样性与收敛度、跨可见域零泄漏断言、至少跑通 1 次 `bot-dev` 真实缺陷修复闭环）。② **轻量联邦式数字世界协议（无需 3D/中心化重平台）**：直接复用 Git 仓库与 P1 异步信封构建四类数字空间原语——**广场（Plaza）**采用签名追加的公开动态流（Git/HTTP JSONL feed）、**图书馆（Library）**采用经 Maintainer 审核合并的共享 Wiki Git 仓库、**公会与工作坊（Guild & Workshop）**采用带任务认领锁与自动化验收的共享代码/研究仓库、**档案馆（Archive）**保存不可篡改的里程碑快照；所有跨生命体交互信封强制附带发送方 `botId` 签名、所属人类/组织责任主体标识、`visibility` 与 `hops/TTL`，在支持自由结社与协作研究的同时保证可审计、可限流、可一键熔断

以下为新增远期研究题，不预先承诺具体字段/API 或列入 0.2.0 的实现验收；先形成设计记录、原型和否定案例，再决定是否纳入正式协议。

### P3.7 · 主体迁移、克隆与退出协议

区分“同一主体迁移/恢复”“只读备份”“由共同历史分出的新主体”，记录 lineage、经历 cutoff、知识/协议版本和责任归属。研究签名导出清单、受授权的 owner/generation 转交与旧执行者撤销；签名本身不证明排他执行，跨 Host 双活/网络分区必须有明确的权限仲裁。新主体分支默认不继承原主体的平台授权与私人记忆可见权。定义休眠、退役、归档、选择性导出与恢复流程，验收换 Runtime 后身份/来源连续，旧绑定不被重定向，备份不会意外成为第二个活跃执行者。

### P3.8 · 记忆质量、异议与遗忘治理

在分层记忆上区分观察、推断、候选、主体确认与撤回，保存来源依赖、适用域、时效及矛盾证据；多个 Bot 重复同一模型说法不能自动提升为独立确认。让 Dreaming 保留不确定性、处理反证和撤回，允许主体说明不知道或纠正旧判断。建立真实经历召回、错误记忆拒绝、跨域泄漏与撤回传播评测。研究选择性遗忘与审计历史保留的取舍，明确 Git 历史、原生日志、备份和已传播副本的删除边界；`revert`/隐藏视图不等于彻底删除，可评估私密内容加密与密钥撤销，但不承诺控制外部副本。

### P3.9 · 可重放的数字生活实验环境与 Runtime 能力契约

建立平台事件、时间、模型响应与副作用回执的隔离模拟器，重放休眠收信、断网、限流、记忆矛盾和版本切换，用实验主体比较新旧策略；模拟不得连接生产凭据、身份写者或真实外部副作用。报告明确标注 simulation/dry-run，不能把模拟 ack 当真实投递或提交证明。定义 Runtime 能力矩阵与适配器契约测试，识别不同框架的准入、取消、持久化、工具权限与上下文能力，缺能力时明确降级。连续性评测关注来源、经历与权限连续及可解释的人格变化，不要求换模型后逐字复述；此环境补充真实 SDK/安装/GUI 验收。

### P3.10 · 多主体协作契约、公共知识与资源归属

在公会/工作坊实验中定义邀请、接受、承诺、撤回、超时、冲突处理与成果归属，区分同意参与和获得账户/工具授权。共享任务和知识附来源、独立验证与责任记录，声誉反馈依据实际成果/回执，不靠 Bot 互评循环增长。明确合作的 Token/作业配额由谁承担、谁可取消、哪些资料允许发布，保护主体拒绝协作或保留不同判断的空间。公共场所先用可审计协议实验，不预设中心化世界平台或经济系统；跨主体权限转授须经 Host 的实际授权规则验证。

**探索原则**：保留无即时产出要求的阅读、创作、交流和休息，不将人类任务完成率作为自主探索的唯一评价；步数/费用预算用于约束资源消耗，长期兴趣可以稳定深耕，也可以逐渐变化。自演进的 TCB 路径名单用于审查分类，实际保护须由隔离执行环境与受控写入能力兑现；提示词标签、目录黑名单或测试通过不能单独证明安全隔离与可生产激活。新的账户/依赖、数据迁移和权限变更应通过声明式提案、兼容验证与受控切换，不能由修改提示词自动取得授权。

**验收**：单实例原型可跨重启/换模型保持稳定身份、分层记忆与平台隔离，跑通“发现自身工具缺陷 → 隔离 worktree 修改测试 → 报告/审批应用或回滚 → 受控起草上游 Issue/PR”闭环；无外部任务时能在配额与治理边界内开展自主探索及休眠整理，敏感凭据零泄露、外部资料不越权、公开互动透明标识 AI 身份。P3.7–P3.10 的迁移/分支、记忆纠错/遗忘、实验回执隔离和协作归属分别建立专项验收，不以单实例原型通过替代这些研究题的完成证明。
