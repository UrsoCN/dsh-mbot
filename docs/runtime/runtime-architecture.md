# Runtime 模块解耦与规模性能基线

当前基线 `0.2.0`。R2 将原单文件 Runtime 拆成四层，开发分支进一步将无 DSH/Cordis 依赖的业务、事务、上下文预算/摘要、维护、journal 与 outbox 下沉至 `core/`，将宿主执行与持久层访问收口至 `plugin/dsh-adapter/`，并统一为 `mbot-journal` v1 与单 ABI drain+重启交接。下文维护分层边界与 2026-11-28 的 R2/R5 规模基准。

## 核心与宿主分层

| 层 | 路径 | 职责 |
|---|---|---|
| 纯 Node 核心（无 DSH/Cordis 依赖） | `core/{repo,workspace,board,conversation,transaction,maintenance,headless,journal,history,outbox}/` | Git 批处理/双锁、配置/lint/脱敏、看板/任务、`ConversationProfile`/预算/卡片/决策/insight/摘要算法、Node 事务核与 `HostWriteProxy`、维护控制流/归档/GC、统一 journal 与冻结 v1–v6 历史 reader、outbox 存储 |
| 宿主适配层 | `plugin/dsh-adapter/` | 集中封装 DSH `sessions`、`agents`、`tools`、`llm`、`prompt`、`storage`、`compat`、`turn-outcome` 与 `maintenance-evidence` |
| Runtime 编排四层 | `plugin/{gate-driver,conversation-session,bot-coordinator,mailbox-facade,runtime}.js` | Agent 闸门、单 conversation 回合状态机、Bot 维护屏障与注销协调、可信 Host mailbox/outbox 门面 |
| 交互与独立 CLI | `bin/{botctl,mbot,mbot-turn,mbot-maintenance}`、`plugin/{commands,tools,client,ipc,management}.js` | 纯 Node 代理/离线 CLI、人类 `/mbot` 命令、原生工具、lazy-CJS Web 面板与 profile 私有 Unix IPC |

重构实施细节见归档的 [核心架构重构方案](../archive/core-refactor-plan.md)；`lib/` 仅保留人工 `ops` 与过渡薄桥（`config/lint/render/ws`）。

## 四层模块边界

| 模块 | 职责 | 依赖方向 |
|---|---|---|
| [plugin/gate-driver.js](../../plugin/gate-driver.js) | 单 ABI Agent-owned 闸门安装，拒绝跨 ABI 接管；系统提示/pre-step/tools/llm 拦截与维护屏障检查 | 依赖 `dsh-adapter/prompt.js`、`messages.js`、`compaction.js`、`runtime-cells.js` |
| [plugin/conversation-session.js](../../plugin/conversation-session.js) | 单 conversation 回合状态机（`ConversationSession`）、版本化 `conversation` 身份描述符、原生事件观察、输入确认/停放与审计结算 | 依赖 `workers.js`、`redact.js`、`messages.js`、`context-checkpoint.js`、`compaction.js` |
| [plugin/bot-coordinator.js](../../plugin/bot-coordinator.js) | Bot 级维护屏障（`acquireBarrier` / `isBlocked` / `drainAll`）、`botId -> (conversationKey -> sessionId)` 映射登记，以及两阶段注销协调（`prepareRemoval`） | 依赖 `@deepseek-ai/dsh-session-persistence` |
| [plugin/mailbox-facade.js](../../plugin/mailbox-facade.js) | 可信 Host 的 `ownerMailbox` 门面（继续保持 `owner-private` 单所有者主 Session 准入约束；多对话域开放留在 P1 阶段 3） | 依赖 `messages.js`、`receipts.js` |
| [plugin/runtime.js](../../plugin/runtime.js) | Cordis `MBotRuntime` 服务门面：装配上述四层、管理 Worker/恢复句柄与对外 API | 协调上述模块 |

- 身份边界显式区分：Host `botId`、会话内 `conversation` 描述符（`{ schemaVersion: 1, botId, conversationKey, visibility, sessionId }`）与原生 `sessionId`，为后续 P1 阶段 3 多对话域和 P3.1 便携主体身份预留版本化扩展点，不改变现有单所有者私人主对话的准入约束。
- 维护屏障通过 `BotCoordinator.acquireBarrier(botId, kind)` 统一协调，屏障期间 `status()` 报告 `maintaining`、`requireState()` 与 `admit()` 拒绝新业务执行而原生 Inbox 保留输入，已由 R3（手动 compact）与 R4（sleep/wake）复用。

## 可复现规模基线（`npm run bench:runtime`）

基准脚本见 [tests/bench-runtime.mjs](../../tests/bench-runtime.mjs)（`--quick` 供 CI 冒烟，完整运行测 100/300/1000 轮）。开发分支 benchmark 已改为直接调用核心 Actor（持有数据锁并逐帧获取工具锁）与核心 ignored 快照（双锁），单独记录数据 helper / 锁子进程，并使用 Linux resourceUsage.maxRSS 记录父进程峰值。以下为 2026-11-28 在 Linux / Node v22.23.2 本机实测基线（父进程 RSS 记录 63.8 MiB）：

### 1. Context Checkpoint 恢复（`bin/context-checkpoint.mjs --restore`）

| 历史轮数 | 原生事件数 | stdin JSON 字节 | stdout JSON 字节 | R2 基线耗时 (ms) | R5 优化后耗时 (ms) | 加速比 |
|---:|---:|---:|---:|---:|---:|---:|
| 100 | 400 | 196,394 | 10,429 | 3,882.14 | 96.90 | 40.1x |
| 300 | 1,200 | 591,094 | 27,682 | 11,967.93 | 242.36 | 49.4x |
| 1,000 | 4,000 | 1,975,699 | 88,584 | 45,481.85 | 1,054.98 | 43.1x |

**优化说明（R5）**：将逐轮 `git show`/`git rev-parse`/`jq` 子进程收敛为单次 `git log` + 常驻 `git cat-file --batch` 管道、单趟事件按 turn 建索引及等价进程内 `computeManagedOutcome`（当时与 `lib/turn-outcome.jq` 保持一致；核心重构首批已统一到 Node outcome 并删除 jq 副本），1000 轮全量恢复由 ~45.5s 降至 ~1.05s（父进程 RSS 记录 72.3 MiB），且未减弱任何密码学或链式证明核验。

### 2. Worker `actor-event` 记录（`bin/turn-actor.mjs`）

| 事件数 | 子进程次数 | R2 基线总耗时 (ms) | R2 单事件 (ms) | R5 优化总耗时 (ms) | R5 单事件 (ms) | 事件文件字节 |
|---:|---:|---:|---:|---:|---:|---:|
| 25 | 25 | 934.91 | 37.40 | 739.30 | 29.57 | 2,071 |
| 100 | 100 | 3,789.66 | 37.90 | 2,979.50 | 29.80 | 8,372 |

**优化说明（R5）**：`actor-event` 顺序追加时改为直接计数校验连续 `seq` 并 `append+fsync`，消除每条事件的 `O(E^2)` 全量 JSON 解析与双 ledger 重写；完整 `workerProof` 与双 ledger 落盘集中在 `actor-seal`/`delegate`/`revoke`。

### 3. Guard Ignored 文件快照（`lib/guard.sh mbot_guard_snapshot`）

| Ignored 体积 (MiB) | 文件数 | 快照耗时 (ms) |
|---:|---:|---:|
| 1 | 1 | 8.97 |
| 10 | 10 | 31.72 |
| 50 | 50 | 132.48 |

**瓶颈定位**：快照时间随历史 `.mbot/runs/*.jsonl` 累积体积线性增长（50 MiB 约 132ms），长期增长到数百 MiB 后按 [性能规划](../../DESIGN.md#性能与事务演进) 评估冷目录/manifest 等方案，先证明保护与恢复语义等价。

### 4. 核心重构后冒烟复测（2026-12-20，`npm run bench:runtime -- --quick --json`）

Linux / Node `v22.23.2`（隔离 `/tmp` 夹具，父进程 `peakRssMiB: 67.9`；以下为重构后纯 Node 内核冒烟读数，保留上方 2026-11-28 历史全量基线不做覆盖）：

| 指标 | 规模 | 实测值 | 备注 |
|---|---|---:|---|
| Context Checkpoint 恢复 | 20 轮 / 80 事件 | 109.62 ms | `stdinBytes: 39,058` / `stdoutBytes: 3,549` |
| Context Checkpoint 恢复 | 100 轮 / 400 事件 | 324.65 ms | `stdinBytes: 196,393` / `stdoutBytes: 10,429` |
| Worker `actor-event`（核心 Actor） | 10 事件 | 44.98 ms（4.50 ms/条） | `dataHelperSubprocesses: 0` / `lockSubprocesses: 10` |
| Worker `actor-event`（核心 Actor） | 40 事件 | 166.96 ms（4.17 ms/条） | `dataHelperSubprocesses: 0` / `lockSubprocesses: 40` |
| Guard Ignored 快照 | 1 MiB / 1 文件 | 6.70 ms | 双锁 |
| Guard Ignored 快照 | 5 MiB / 5 文件 | 11.08 ms | 双锁 |

## CI 与验证

- rc.1 提供 CI 模板；正式版准备阶段已配置 `.github/workflows/ci.yml` 与 [随包模板](../../ops/ci.yml.example)，Node 24.9.0 / 24 各执行类型、Bash、串行 Host/Runtime 和四类安装矩阵。R5 额外性能验证暂缓，以上历史基准保留。
- 合成基准用于定位热点，不替代完整审计路径、四类安装与真实浏览器验收。
