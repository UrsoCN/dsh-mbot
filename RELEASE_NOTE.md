# 发布说明

按实际版本归并交付与验收摘要；架构与规划以 [DESIGN](DESIGN.md) 为准，未完成事项见 [TODO](TODO.md)，详细功能契约由 [模块文档](docs/README.md) 维护，逐阶段测试日志与机器可读证据保存在 [0.2 阶段验收](docs/verification/0.2-acceptance.md) 与 [0.1 历史档案](docs/archive/0.1-acceptance.md)。

## Unreleased · DSH `0.3.0-rc.2` 兼容升级（2026-12-17，[Issue #9](https://github.com/UrsoCN/dsh-mbot/issues/9)）

- **引擎与 SDK 对齐**：将 `engines.dsh` 与 19 项 `@deepseek-ai/dsh-*` peers 升级至 `0.3.0-rc.2`（新增 `@deepseek-ai/dsh-session-store`，对齐 `cordis@~4.2.0`、`schemastery@~3.20.0` 与 `engines.node: ^24.22.3 || >=26.13.1`），CI 矩阵同步更新至 Node `24.22.3` / `24` 与 DSH `0.3.0-rc.2`。
- **DSH 0.3.0 运行时适配**：迁移 `Session` / `SessionStore` / `appendPluginRecord` / `foldSurface` 至 `@deepseek-ai/dsh-session-store`；在 `system-prompt/assemble` 与域展示中保留 `AssembledSection.order`，支持 0.3.0 多块及结构化增量 `system/message` 校验，并在 `gate-driver.js` 改用 `layers.peek(agent)` 做精确 Agent 作用域冲突检测（避免误拦 Web preset 祖先层的 `deployment:persona-prefix`）；兼容 0.3.0 compaction 提示前缀、`provider.continuable === true` 与子 Agent `agent-message` 初始来源；测试与打包回归同步适配 `PersistedSessionDataService`、`NativeToolRegistry` 与 `dsh --dump-config-schema` 内置部分投影退出码。
- **验证与未移植边界**：本地通过 `npm run check:types`、全量串行 `npm test`（Node 481 通过 / 1 跳过 / 0 失败；Bash 64/64 通过），并在隔离 `@deepseek-ai/dsh@0.3.0-rc.2` 上通过 `tarball` / `source` / `git` / `web-tarball` 四类完整安装、运行与卸载验收（含真实 Web Controller 绑定与管理配置探针）。需注意：`@deepseek-ai/dsh-http-proxy@0.3.0-rc.2` 仍固定 `undici@8.12.4`（低于 `8.14.1`），现有 `patches/host-primitives` 与 `ops/host-security` 仍限定于历史 `0.2.2-rc.5` 基线尚未移植至 `0.3.0-rc.2`，普通单所有者主 Session 使用官方 `0.3.0-rc.2` 无需这些可选补丁，见 [SDK 兼容记录](docs/verification/sdk-compatibility.md)。

### Unreleased · Batch 1–2 增量推进（2026-12-20）

- **工作集 `task-state` v3 收紧（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）**：`TASK_EXTRACTION_VERSION` 升至 `3`，`touchedFiles` 仅跟踪写文件工具（含 `apply_patch` `Delete File` 移除）与变更类 `botctl` 动作并剔除已删除文件；过滤 Bot 通知信封与无动作短问句，默认超过 8 个干净回合过期清空陈旧 `goal`；隐式决策过滤状态旁白，尾部上限收紧至 `8/6/6/4`。
- **`insight` 可见域边界与确定性对照（[Issue #4](https://github.com/UrsoCN/dsh-mbot/issues/4)）**：明确 `wiki/insights.md` 仅限所有者私人主 Session 可见且拒绝进入隔离域 `VIEW.json`（共享笔记需人工发布至 `memory/shared/`），新增 8 场景确定性召回/衰减/零前缀污染测试。
- **分阶段多域 `sleep`/`wake` 与公平 `waitForIdle` 调度（P1 3a.2 / R5）**：新增维护日志 `child` 槽位（`child.json` / `child.contract.json`）与 `domain-dreaming` 阶段，串联私人 Dreaming → 逐域 Dreaming → 逐域 compact 并支持子槽位崩溃冷恢复与所有者 `/mbot domain list|dream|compact` 命令（公开域仍保持 `reserved`）；新增 `waitForIdle: true` / `/mbot sleep --wait` 公平排队，阻断新回合抢占并完整保留排队 Inbox。
- **异步 Peer 信封协议与无死锁 Host 桥接（P1 3b · [Issue #5](https://github.com/UrsoCN/dsh-mbot/issues/5)）**：新增纯 Node `core/conversation/peer.js`（发送方脱敏、`correlationId`/`causationId`、`hop`/`maxHops`、`ttlMs`、滑动窗口限流、`mbot-peer-envelope` 非信任边界）与 `plugin/peer.js`（经 `runtime.peerBridge()` 复用 `visibility: 'peer'` 域 mailbox，验证 A↔B 双向并发持锁不死锁，维持 `botctl talk` 所有者独占与禁用跨 Bot Agent Teams），见 [异步 Peer 通信](docs/messaging/peer.md)。
- **R5 合成冒烟复测**：记录重构后 `npm run bench:runtime -- --quick --json` 读数至 [Runtime 架构](docs/runtime/runtime-architecture.md)（核心 `actor-event` ~4.17–4.50 ms/条、0 data helper 子进程）。

---

## 0.2.0（2026-12-12）

单所有者受管主 Session 稳定里程碑（基于 `v0.2.0-rc.1` 增量收口；待授权创建/推送 `v0.2.0` 标签并在远端 CI 核验 Node 24.9.0 / 24 矩阵与候选产物）。本版本完成了核心架构重构 Phase 0–4、统一持久 journal、完整 P2 配置编辑与管理面板、opt-in 预算化主 Session 上下文、`insight` 记忆修正、内置调度/只读 `skill`/权限通知准入、可信 Host outbox、多项稳定性修复及受维护 Host/IM 补丁层。

| 交付领域 | 核心功能与行为摘要 | 详细契约 |
|---|---|---|
| 核心架构重构与统一 journal | 无 DSH/Cordis 依赖的纯 Node `core/`、`HostWriteProxy`（`turn-proxy.sock`）、纯 Node `bin/botctl` / `bin/mbot` / `bin/mbot-turn` / `bin/mbot-maintenance`、`plugin/dsh-adapter/`、`ConversationProfile`、冻结 `core/history` & `plugin/history` reader、单 ABI drain+重启交接（删除跨 ABI HMR），以及统一 `mbot-journal` v1（含原生标记与 `current.contract.json` 锚点） | [Runtime 架构](docs/runtime/runtime-architecture.md)、[事务桥](docs/runtime/turn-transactions.md)、[统一 journal](docs/runtime/unified-journal.md)、[恢复与重启](docs/runtime/runtime-recovery.md)、[重构归档](docs/archive/core-refactor-plan.md) |
| 预算化主 Session 上下文（Issue #3） | opt-in（默认 `mode: 'off'`，支持 `off/shadow/active`）五桶观测与真实 `cache_read` 命中率、高低水位批量与步边界多段原子折叠、地板攒批门槛（`minBatchTokens`）与自动回本闸门（`maxPaybackTurns`）、二阶段高龄收束（`mbot-dream-folded` / `mbot-overflow-rollup`）、工作集 `task-state`（`extractionVersion: 2`、窄化错误 pin、最终答复决策抽取）、跨回合工具落盘、可选 prefix-stable 声明式卡片（`WORLD/RELATIONS/EVENTS.md`）与 `foldSourceVersion: 2` 兼容校验 | [预算化主 Session 上下文](docs/context/context-budgeting.md) |
| 长期记忆增强与工具/消息准入（Issues #4 / #5 / #6） | `botctl remember --kind insight`（强校验 `before/evidence/after/salience`）、Dreaming 整理 `wiki/insights.md` 及尾部按需 top-3 召回；私人主 Session 放行只读 `skill`、原生 `user-approval`（按 `next-step`/`next-turn` 分流回退）、DSH `schedule` 消息及受限于 `this_session` 与跨 Bot 隔离的 `schedule_*` 工具；headless overlay 启用 `$DSH_HOME/.credentials.yaml`、失败诊断摘要与 `MBOT_HEADLESS_SANDBOX` 降级上报 | [记忆与 Dreaming](docs/workspace/memory.md)、[原生 Runtime](docs/runtime/native-runtime.md)、[消息准入](docs/messaging/message-admission.md)、[headless 工作流](docs/workspace/headless.md)、[运维](docs/workspace/operations.md) |
| 完整管理面板与跨层配置编辑（P2） | DSH Plugins → MBot 支持实例创建/导入/选择/打开/修复/注销与主动只读实体诊断；支持 `.mbot/config`（`config-v1` 双锁 CAS）、Runtime 普通配置（`runtime-v1` 官方 ConfigEditor CAS）与原主 Session 模型选择（`model-v1`）编辑，凭据仅返回引用/掩码，后台刷新保留草稿 | [Bot 管理面板](docs/sessions/management.md) |
| 仓库维护、稳定性修复与联合恢复（Issues #2 / #7 / #8） | 新增 `maintain archive-transcripts / recover-archive / gc` 持久月归档与持锁 GC（含 0.1/rc.1/dev 冻结仓库联合验收）；旧摘要退役改用 `{ kind: 'runtime-context', form: 'mbot-summary-retired' }` 修复 DSH v4 冷重载 `SessionFormatError`；手动 compact 失败/取消收口并支持同进程陈旧维护 journal 免重启恢复；`resolveBinding` 细粒度诊断并自动补挂陈旧 `workspaceRegistry` 成员缓存；修复 `readonly-migration` 对 `insight` `botctl` schema 字段的兼容；`/proc` 退出证据与两 Host/实体/GUI 联合恢复入口 | [受管理摘要](docs/context/managed-compaction.md)、[主 Session](docs/sessions/main-session.md)、[运维](docs/workspace/operations.md)、[Runtime 恢复](docs/runtime/runtime-recovery.md) |
| 可信 Host Outbox 与对话域内部基础设施 | 新增 `runtime.replyOutbox`（`pending → claimed → uncertain / delivered → acked`，每次操作重验原生/Git/journal 并覆盖 5 处 SIGKILL 重启边界）；新增 registry v3 域预留、显式 `VIEW.json`、内部 v4 只读/v5 候选/v6 摘要域事务、`conversationMailbox`、独立域 Dreaming 与手动 compact、多对话 sleep cohort schema 3（`skipDream`）；公开额外域保持 `reserved` | [可信 Host outbox](docs/messaging/outbox.md)、[对话域](docs/sessions/conversations.md)、[域 Dreaming](docs/sessions/domain-dreaming.md)、[睡眠维护](docs/context/sleep-wake.md) |
| 受维护 Host/IM 补丁、离线导入与 CI/候选产物 | 独立验收的 rc.5 Host 原语补丁（暂停/cold wake/每 Session 指令排除）、Host 安全安装层（`undici@8.14.1`）、Telegram/QQ 外部消费与 QQ SDK `drain()` 补丁；离线 `ops/hermes-import.py`（`credentialPolicyVersion: 3`）；GitHub CI 双 Node 回归与四安装矩阵、`ops/release-package.mjs` tag 候选产物与 `skills/mbot/SKILL.md` 随包分发 | [Host 原语](docs/patches/host-primitives.md)、[Host 安全层](docs/patches/host-security-install.md)、[IM 补丁](docs/patches/im-platform-contracts.md)、[Hermes 导入](docs/workspace/hermes-import.md)、[发布检查](docs/verification/plugin-standard-review.md) |

**验证摘要**：发版前全量本地核验（2026-12-12，Node v22.23.2，DSH `0.2.2-rc.5`）通过 `npm run check:types`、串行 `npm test`（Node **481/482 通过**、1 项真实 DeepSeek API 跳过、0 失败；Bash **64/64 通过**）、`npm run test:install` 四类安装矩阵（`tarball` / `source` / `git` / `web-tarball` 全通）、`npm run test:hermes`、`npm pack`（`dsh-mbot-0.2.0.tgz`）及全仓文档链接/锚点检查；首轮回归检出并修复 `plugin/readonly-migration.js` 未纳入 `insight` schema 字段的回归。开发周期内的 IssueQ 9 项独立 QA/CI 交付、Chromium GUI 与 Node 24.9.0 阶段证据保留在 [0.2 阶段验收](docs/verification/0.2-acceptance.md)；远端 Node 24.9.0 / 24 CI 矩阵与 `release-artifact` 待授权推送 `v0.2.0` 标签后核验。

**当前未交付与边界**：额外对话域公开准入与默认多域 sleep 串联（仍 `reserved`）、Host 原语与安全安装层的组合产物及 ARM64 验收、真实 IM 账号绑定与异步跨 Bot peer、Worker Bash/文件/PTC 写工具与 compaction（Bash 写者范围因上游 SDK Discussion #14809 暂缓）、Polaris 真实 Hermes 备份剩余凭据格式与私有记忆评测、Issue #3/#4 生产对照校准，以及至少 7 天真实连续运行观察，均保留在 [TODO](TODO.md)。

---

## 0.2.0-rc.1（2026-11-28）

标签 `v0.2.0-rc.1`，单实例持久运行预发布里程碑，包含 R1–R4 和 R5 首批热点优化。

| 交付 | 行为与详细说明 |
|---|---|
| Bot 实例、主 Session 与退役 | profile 内稳定登记、独立数据、原生工作区/主 Session、创建/导入/选择/修复/安全注销；旧 Session 归属和数据保留。见 [实例](docs/sessions/bot-instances.md)、[主会话](docs/sessions/main-session.md)、[退役](docs/sessions/bot-removal.md) |
| 原生 Runtime 与审计反馈 | 模型组装前取得 lease，固定上下文，前台工具/取消/guard/Git/flush 闭合；独立卡片与正常停止计数，创建失败不死锁。见 [Runtime](docs/runtime/native-runtime.md)、[反馈](docs/runtime/runtime-feedback.md)、[outcome](docs/runtime/turn-outcomes.md) |
| 持久恢复与模块交接 | 工作树外私有快照、原子写/fsync、PID 出生身份和内核 boot_id；前台/Worker 支持范围内单次恢复、旧只读回合迁移、共享 gate ABI 2 交接。见 [持久证据](docs/runtime/durable-recovery.md)、[恢复](docs/runtime/runtime-recovery.md)、[迁移归档](docs/archive/legacy-migration.md)、[交接归档](docs/archive/runtime-handoff.md) |
| 四层 Runtime 与基准 | gate-driver、conversation-session、bot-coordinator、mailbox-facade；Bot 维护屏障、规模基准与 CI 模板。见 [架构与基准](docs/runtime/runtime-architecture.md) |
| 消息、IPC 与已审计回答 | 所有者私聊准入、原生 Inbox 去重、profile 私有 Unix 端点、`receipt --wait` 联合核验原生/Git/journal。见 [准入](docs/messaging/message-admission.md)、[IPC](docs/messaging/host-ipc.md)、[请求结果](docs/messaging/request-replies.md) |
| 原生 Worker v3 | 默认开启 scoped botctl，固定角色/任务/子 Session、派生许可、连续事件证明和一次父审计；中断恢复不重启子模型。见 [许可](docs/runtime/worker-leases.md)、[执行](docs/runtime/native-workers.md)、[恢复](docs/runtime/worker-recovery.md) |
| checkpoint 与摘要 | turn 来源快照、知识内容 hash/epoch、原生自动/手动摘要、普通 turn 旧摘要退役、维护中断冷恢复。见 [checkpoint](docs/context/context-checkpoints.md)、[摘要](docs/context/managed-compaction.md) |
| sleep/wake 与最小面板 | cutoff → Dreaming → 可选 compact/checkpoint → 持久 sleeping；睡眠收信、同主 Session 唤醒、已提交 Dreaming 不重跑；只读 overview/effectiveConfig 和 Plugins 面板。见 [生命周期与面板](docs/context/sleep-wake.md) |

性能记录（2026-11-28 本机合成基准，非生产延迟承诺）：1000 轮 checkpoint 全量恢复由 **45.48s 降到 1.05s（约 43x）**；Worker `actor-event` 单事件由 37.9ms 降到 29.8ms，减少全量 JSON 解析与 ledger 重写。`SecretRedactor` 增加基于 mtime/inode/size 的缓存、动态凭据指纹，以及 PEM/URL query 脱敏。原始数据与复跑见 [性能基线](docs/runtime/runtime-architecture.md)。

版本内验收覆盖类型、串行 Host/Runtime、64 组 Bash，以及 source/tarball/Git/Web tarball 安装。浏览器专项覆盖主 Session、原生停止、Worker 崩溃恢复、模块交接和原生摘要/刷新；普通 Runtime 使用本地 scripted adapter，真实 DeepSeek 摘要另行验收。复跑见 [PLUGIN](PLUGIN.md)。

---

## 0.1.1（2026-11-27）

- 修复只执行 `/mbot` 命令的新会话没有结果：最小 lazy-CJS client 激活聊天视图，复用原生命令事件，支持展开、多窗口、刷新/重启重放，不进入模型 role content。
- `init` 通过 ConfigEditor 保存实际目录，保留并发的新配置；创建/保存失败明确报告部分结果。
- 修正中英文 locale 展示字段，增加无开发依赖 Git fixture。类型、16 项 Cordis、64 组 Bash、源码/tarball/Git 安装与 Chromium 验收通过。

此版本尚无 Bot 实例与主 Session；这些能力随 `0.2.0-rc.1` 交付。历史根因、临时证据和复跑见 [0.1.1 验收](docs/archive/0.1-acceptance.md#p0)。

---

## 0.1.0（2026-11-26）

首个可运行 Cordis Host 插件：独立 Markdown/Git 数据、双 CLI、任务/候选工具、受控 headless run、guard/脱敏/统一审计、Dreaming 续读/回滚、Chief/fresh Worker 星型调度、tick/原样归档，以及 cron/备份/clone 冷启动/人工观察工具。

Linux、Node 22.23.2、DSH 0.2.2-rc.5 下通过类型、11 项 Cordis、64 组 Bash、源码与 tarball 安装和真实模型闭环。M0–M5 的样本、提交和限制统一保存在 [历史验收](docs/archive/0.1-acceptance.md)；其中 M5 只完成第零天演练，未完成 7 天持续观察。操作说明已整理到 [headless](docs/workspace/headless.md)、[记忆](docs/workspace/memory.md)、[运维](docs/workspace/operations.md) 与 [PLUGIN](PLUGIN.md)。

已有标签 `v0.1.0`、`v0.1.1`、`v0.2.0-rc.1` 保留。Git 标签、npm 发布与 GitHub Release 是不同发布渠道，实际发布情况以对应渠道记录为准。
