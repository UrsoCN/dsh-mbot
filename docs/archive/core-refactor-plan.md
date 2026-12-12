# 核心架构重构实施方案

> 状态：**已归档（Phase 0–4 核心调用链迁移已完成并合流，2026-11-29 – 2026-12-07）**。`core/` 共享核心、`HostWriteProxy`、纯 Node `bin/botctl` / `bin/mbot`、`plugin/dsh-adapter/`、`ConversationProfile`、冻结历史 reader、drain+重启交接与统一持久 journal 均已交付；`bin/turn-writers.mjs` 扫描器清理因上游 DSH Bash 写者归属缺口（Discussion #14809）继续暂缓。现行架构与后续规划以根 [DESIGN](../../DESIGN.md) 与 [TODO](../../TODO.md) 为准，各阶段验收记录见 [0.2 阶段验收](../verification/0.2-acceptance.md)。
>
> 前提结论：继续留在 **DeepSeek Harness（DSH）生态**，保持 **Linux-Native 自由度** 与 **Markdown/Git 真相源**，通过架构瘦身将工程复杂度压回可控区间。

2026-12-07 IssueQ 授权重启历史 reader 隔离与 drain/重启验收；统一 journal 的当前实现与冻结兼容表见 [统一 journal](../runtime/unified-journal.md)，实际验收结果由该任务记录。Bash SDK 缺口、扫描器清理及 R5 继续暂缓，现有写者/原生日志/锁/Git/恢复边界保留。

---

## 1. 背景与目标

### 1.1 为什么留在 DSH，而不是另起炉灶

- **生态杠杆**：DSH 社区已经提供跨平台远程穿透（如 `dsh-plugin-tether` + `dsh-tether`）和多平台 IM 接入（如 `@xmanrui/dsh-im`），以及底层模型适配、沙箱审批、Session 持久化与 Web UI。重造宿主层至少消耗数月精力且不产生差异化壁垒。
- **核心资产解耦**：mBot 真正的壁垒在于 Markdown/Git 长期记忆模型、只读记忆 + `remember` 候选 + 独立 Dreaming、多对话域可见性隔离与可审计事务。数据仓库本身已经与 DSH 彻底分离，留在 DSH 既能吃满生态红利，也没有长期锁死风险。
- **坚持 Linux-Native 自由度**：自主 Agent 最熟悉、工具链与隔离原语最完整的栖息地是 Linux。不为了原生 Windows/iOS 去阉割 Shell 环境，而是通过“Linux 躯体 + 跨平台客户端/IM 入口”兼得自由度与体验。

### 1.2 当前复杂度病灶（为什么必须尽快重构）

重构起点 `93bf2cc` 的顶层实现约 **1.19 万行**（`plugin/*.js` 9,101 行 / 68 个文件，`lib/` 1,503 行 / 15 个文件，`bin/` 1,274 行 / 18 个文件；不计类型和测试）。这是开发分支快照，不能标为已发布 rc.1 的代码量。当前迭代阻力主要来自四类非业务复杂度：

1. **跨语言胶水乒乓**：Host（Node）→ spawn Bash（`bin/mbot-turn`、`lib/turn.sh`、`lib/guard.sh`）→ 调 `jq`/`awk`/`flock`/`git` → 再反向 spawn 多个 Node helper（`bin/turn-*.mjs`）。进程启动、FD 锁继承、转义和序列化消耗了大量维护精力与性能（1000 轮 checkpoint 恢复热点经 Git 批处理、事件索引和进程内 outcome 判定提速约 43 倍；此数据不代表完整事务迁移收益，见 [runtime-architecture.md](../runtime/runtime-architecture.md)）。
2. **外部写者侦探机制过重**：因为允许外部子进程持环境变量 `MBOT_PERMIT_TOKEN` / `DSH_MBOT_PERMIT_TOKEN` 直接写工作树，恢复时被迫在 [bin/turn-writers.mjs](../../bin/turn-writers.mjs) 中做全盘 `/proc/<pid>/environ` 扫描、内核 `boot_id` 核验与进程祖先树追溯，边界脆弱且难以扩展。
3. **私人主会话与隔离域双轨并行 + 多代契约堆叠**：`context*.js` 与 `domain-context.js`、`compaction*.js` 与 `domain-compact*.js`、`dream.sh` 与 `domain-dream*.js` 大量平行实现，journal 累积到 `v1`–`v6` 六代版本，新能力容易牵动平行执行和多代兼容路径。
4. **宿主边界防御过重且强耦合分散**：30 余个 `plugin/*.js` 直接散落导入 18 个 `@deepseek-ai/*` peer 包，硬编码锁死 `0.2.2-rc.5`；同时为了支持“不重启 Host 的跨 ABI 原位热重载（HMR）”以及逐字节校验 DSH 内部 `<system-reminder>` 文案（如 [plugin/dsh-adapter/prompt.js](../../plugin/dsh-adapter/prompt.js)），引入了大量高脆性代码。

### 1.3 重构目标与不可突破的不变量

**重构目标：**
- **将业务与事务逻辑迁至纯 Node ESM `core/`**，逐步移除 Bash / `jq` / `awk` 胶水。跨进程锁以可靠性为准，是否保留内核锁实现由写者原型决定，不以“零 flock”替代正确性验收。
- **插件内直调 `core/`**，消灭 `Node → Bash → Node` 子进程乒乓；**同时保留纯 Node `botctl` / `mbot` CLI 作为一等公民**。
- **单写者 Host 代理模型**取代“环境变量 token 直接改工作树 + `/proc` 全盘扫描”。
- **统一 Conversation 管道**，将私人主会话与隔离域合并为同一套实现。
- **收口 DSH 依赖至薄适配层**，放弃跨 ABI 原位热重载与宿主内部文案逐字节断言。

**不可突破的不变量（Non-Goals）：**
- **100% 兼容现有 Bot 数据仓库格式**：`AGENTS.md`、`MEMORY.md`、`BOARD.md`、`bots/<role>/{SOUL,MEMORY}.md`、`tasks/`、`inbox/`、`wiki/`、`transcripts/`、`dream-reports/`、`memory/conversations/<id>/VIEW.json`、`.mbot/config` 均保持原语义，业务文件无需重写；内部 journal 的升级和旧审计格式的读取单独定义，不能将数据布局兼容等同于无需旧格式 reader。
- **保留全部治理红线**：工作 Bot 只读长期记忆、`remember` 只写候选、独立 Dreaming、锁 + 干净工作树 + HEAD 基准 + Guard 审计回滚 + Secret 脱敏、控制结果不污染模型上下文。
- **不削弱 Bot 的终端自由度**：人类与拥有 Bash 权限的 Agent 仍可自由调用 `botctl` / `mbot` 并配合 Unix 管道与脚本。

---

## 2. 目标架构

将仓库重整为**四层单向依赖架构**：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  1. 交互入口层（薄封装，不含核心业务）                                │
│  ├─ bin/botctl, bin/mbot    (纯 Node CLI：给人 / cron / Bash Agent)  │
│  ├─ plugin/commands.js      (/mbot 人类控制命令)                      │
│  ├─ plugin/tools.js         (原生模型工具，进程内直调 core/)          │
│  ├─ plugin/client.js        (DSH Web 管理面板)                        │
│  └─ plugin/ipc.js           (本地 Unix Socket IPC + 受管写代理)       │
├──────────────────────────────────────────────────────────────────────┤
│  2. DSH 适配与 Runtime 编排层（plugin/）                              │
│  ├─ plugin/dsh-adapter/     (集中封装 DSH 执行与持久化行为)   │
│  └─ plugin/runtime/         (统一 ConversationSession / BotCoordinator│
│                              / MailboxFacade — 对接 dsh-im & tether)  │
├──────────────────────────────────────────────────────────────────────┤
│  3. 纯 Node 事务与领域核心（core/，零 DSH / Cordis / Bash 依赖）       │
│  ├─ core/repo/              (Git 批处理封装、安全路径、防 symlink)     │
│  ├─ core/workspace/         (配置、模板 init、lint、Secret 脱敏)       │
│  ├─ core/board/             (BOARD.md / tasks / inbox / boot 读写)    │
│  ├─ core/conversation/      (统一 View/Scope、预算、知识版本 hash)     │
│  ├─ core/transaction/       (仓库互斥、Guard、快照、Journal、恢复)     │
│  └─ core/maintenance/       (统一 Dreaming 计划/校验、Compaction 审计) │
├──────────────────────────────────────────────────────────────────────┤
│  4. 持久化真相源（与 0.2 完全兼容）                                   │
│  ├─ Bot Git 数据仓库（Markdown + JSONL + Git 审计提交）               │
│  └─ 持久状态目录（MBOT_STATE_DIR，维护/回合状态与私有快照）            │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 3. 五大核心减负设计

### 3.1 彻底去除 Bash：纯 Node `core/` + 双入口共享

- **按调用链替换 `lib/*.sh`**，先切换调用者再删除旧实现。首批已统一配置与 outcome，删除 `lib/turn-outcome.jq`；尚未迁移的锁/事务保持薄桥接。
- **插件路径**：`plugin/` 直接 `import` `core/` 在进程内执行，不再为纯业务计算启动子进程，直接复用核心和 `SecretRedactor` 缓存；必要 Git 调用及跨进程互斥仍单独管理。
- **CLI 路径**：`bin/botctl` 与 `bin/mbot` 改为 `#!/usr/bin/env node` 薄包装（各约 100–200 行），外部命令用法、退出码与帮助文案保持向后兼容。
- **Git 调用收敛**：封装 `core/repo/git.js`，复用常驻 `git cat-file --batch` 与显式 `--git-dir`/`--work-tree`/`-c core.hooksPath=/dev/null`，只调用系统 `git` 二进制，消除对 Bash 4.3+、`jq`、`awk`、GNU `dd`/`stat` 的外部依赖；内核锁通过已验证的适配器承接。

### 3.2 单写者 Host 代理模型：终结全盘 `/proc` 扫描

Actor 关闭先同步停止本实例及代理的准入，再共同等待已接收的进程内/CLI 数据请求，最后撤销 journal 权限并允许父 turn 结算。不能等进程内请求完成后才关闭代理，否则旧 CLI 环境仍可在 drain 期间追加写入。

当前固定 SDK 的 `dsh-subprocess` 提供 `waitForExit()` 管理范围观察，但 `dsh-subprocess-local` 在 user-systemd scope 不可用时回退到较弱的进程树/进程组；源码明确表示逃逸后代不保证终止或延迟该观察。移除全进程扫描前须验收实际部署的管理范围、原生 Bash 句柄归属和 Host SIGKILL 后的持久恢复。不能将工具返回、代理零计数或普通服务卸载当作此证明；旧 journal 和现有自由 Bash 保持原恢复边界。

实际 Bash 后代夹具已确认公开 `ShellExecution` 的直接命令结果早于管理范围退出；此 SDK 缺口已标为 [已知缺陷](../runtime/native-runtime.md#bash-写者归属的-sdk-依赖)，上游讨论见 [Discussion #14809](https://github.com/deepseek-ai/deepseek-harness/discussions/14809)。接口跟进与依赖它的扫描器清理已移出执行 TODO，暂缓；未来恢复此项时仍须满足原验收门槛。当前 Host CLI 子进程仅接受 `waitForExit() === true` 才释放归属，拒绝观察保留 `active` 并报告失败。

Host 关闭先停止代理准入，保留 listener，等待核心操作、lease、初始化和全部已登记子进程的范围退出确认，再调用代理 `close()` 释放端点。子进程观察失败时保留归属和端点；第二个代理不能在该等待期间占用同一路径。此项只覆盖已登记写者，不扩大为原生 Bash 的完整持久归属。

| 写者类型 | 0.2 现状 | 重构后方案 |
|---|---|---|
| 原生模型工具（`botctl`） | Host spawn `bin/botctl`（Bash），传 permit token 环境变量直接改工作树 | **进程内直调 `core/`**，由 Host 持有内存 lease，零子进程 |
| 受管运行期的命令行 `botctl`（如 Bash Worker / 脚本调用） | 进程读 `DSH_MBOT_PERMIT_TOKEN` 自行抢锁改文件，崩溃后靠扫 `/proc/*/environ` 查存活 | `bin/botctl` 检测到受管 lease 端点时，**经本地 Unix Socket IPC 将请求转发给 Host 代理落盘**；Host 撤销 lease 后拒绝新请求；已经接受的请求和 Git 写入必须 drain/结算。请求绑定事务身份与 Host 代次，重试有确定结果，运行内请求不得重入父回合 FIFO |
| 独立 headless `mbot` / 人类离线 `botctl -C` | `flock` 文件锁 + Bash 事务 | `core/transaction/` 使用与 Host 相同的仓库互斥协议，直调 `core/`；以原型验证内核锁、Host 崩溃与 Git 子进程持锁，不预设 O_EXCL 文件锁等价于 flock |
| 未来 Bash / 文件写工具（P1 阶段 4） | 尚未实现，沿用 permit token 极难做写者静止证明 | 由 DSH 官方沙箱限制可写路径，Worker 在独立目录/worktree 执行，Host 核验 diff 后提交。进程组只用于生命周期清理，不能单独证明文件访问隔离；该能力后置，不阻塞核心迁移 |

写代理在排队前取得 argv/Actor 快照的独立字节，固定幂等指纹；关闭立即拒绝新请求、断开客户端，等待启动落定及已接收写入/响应处理后才释放 listener。同名已占用端点不 unlink；Node 自身关闭 Unix socket 后不再重复删除路径。`pendingRequests` 仅供只读观察，零计数不能代替全部 Agent/Worker/Bash/工具写者证明。

**删除旧扫描的出口**：所有受管数据写入经 Host，第二个 Host 和离线 CLI 共用仓库级互斥，旧 Host/已接受请求/Git 子进程的生命周期均有明确归属后，再移除 `bin/turn-writers.mjs`。Git 与原生 Session 仍是两处持久存储，保留有限阶段的提交意图、flush 和单次恢复；不再用全进程扫描补偿未知写者。

### 3.3 统一 Conversation 管道：私人主会话与隔离域双轨合一

当前私人主会话和隔离域几乎各写了一套上下文、摘要、Dreaming、工具和 journal 校验。重构后：

- **单一抽象 `ConversationProfile`**：
  - 私人主会话（`owner-private`）= 拥有完整 `AGENTS.md` + `SOUL.md` + `MEMORY.md` + `BOARD.md` + `tasks/` + 全量工具策略的内置 Conversation。
  - 隔离域（群聊 / 其他用户 / peer）= 显式绑定 `memory/conversations/<id>/VIEW.json` 与受限工具/候选策略的 Conversation。
- **合并平行模块**：
  - `context.js` + `domain-context.js` → `core/conversation/{context,reconcile}.js` + `plugin/dsh-adapter/prompt.js`
  - `compaction*.js` + `domain-compact*.js` → `core/conversation/compaction.js` + `core/maintenance/domain-compact*.js`，共用 lifecycle 与 Native evidence adapter
  - `lib/dream.sh` + `domain-dream*.js` → `core/maintenance/{dream,domain-dream-*}.js`，按私人/显式域来源策略共用 lifecycle
  - `tools.js` + `domain-tools.js` → 统一工具注册器（按 Conversation 权限策略动态投影可用动作）
- **收敛 Journal Schema**：
  - 定义下一版统一 journal（版本号由迁移契约确定）（覆盖私人、隔离域、Worker 与维护阶段，以明确的生命周期类型及策略表达允许组合，避免任意字段组合；不再按“私人 v2 / Worker v3 / 域只读 v4 / 域候选 v5 / 域摘要 v6”线性叠版本号）。
  - 升级门禁：从 `0.2.x` 升级至重构版前，要求先通过 `0.2.x` 的 `/mbot recover` 结算全部遗留活跃 journal；若检测到旧版未结算 journal，给出明确错误提示并保留现场。旧执行路径停止扩展，旧 Git/原生历史的 reader 集中冻结；确需转换时提供可核验迁移，保留历史解释能力。

### 3.4 简化宿主边界防御：放弃跨 ABI 热重载 & 降级脆性断言

- **热重载策略降级为“优雅 Drain + 重启交接”**：
  - ABI 1→2 原位升级已在源码/tarball 真实 drain、原 PID 退出、新 PID 与原 Session/Inbox/历史证明验收后删除；共享 Agent-keyed registry 与同 ABI 关闭重装保留，无 cell 旧闸门继续拒绝接管。
  - 插件卸载/停用时只保证两件事：① 立即拒绝新业务准入并保留消息在原生 Inbox；② 等待在途回合与审计 flush 干净后释放资源。Agent 仍存活时保留关闭的准入闸门。代码更新以重启 DSH 为支持路径；阶段切换前验证既有 Bot、原 Session、未结算事务和 Inbox 的恢复。
- **去除宿主内部文案的逐字节断言**：
  - 将 [plugin/dsh-adapter/prompt.js](../../plugin/dsh-adapter/prompt.js) 中硬编码匹配 DSH rc.5 英文 `<system-reminder>` 前缀文案的检查，在上游提供完整来源语义后改为**结构化边界检查**（验证 `message.source.kind`、发送者身份、工具白名单、知识版本 hash 与已审计事件集合）。
  - 同进程受信任插件边界遵循“防御误配置与数据串域”，不伪装成对抗恶意宿主代码的沙箱。

### 3.5 收口 `plugin/dsh-adapter/` 与优化工具/生态入口

- **单一 DSH 适配层 `plugin/dsh-adapter/`**：
  - **核心不依赖 DSH/Cordis，宿主行为收口到 adapter**。Host 注册入口、客户端和必要类型导出可直接使用其 SDK；不为清零 import 数量增加无意义转发层。
  - 封装：`sessions.js`（打开/读/写/fold/flush）、`agents.js`（闸门/提示词/Inbox/maintenance）、`tools.js`（工具与审批）、`llm.js`（辅助模型流请求）、`config.js`（ConfigEditor 与 profile）、`compat.js`（按能力探测替代硬编码 `0.2.2-rc.5` 版本检查）。
- **同步推动上游 DSH 两个极简原语**：
  1. Agent/Session 级禁用全局 `agent-instructions` 注入（替代 `maskForeignDomainContexts` 空掩码 hack）；
  2. 公开的 Cold Wake / 暂停后唤醒既有 Inbox API（打通多域 sleep/wake 闭环，见 [sleep-wake.md](../context/sleep-wake.md)）。
- **原生模型工具 CLI 化优化**：
  - 在 `plugin/tools.js` 保持进程内直调 `core/` 的前提下，精简臃肿的 13-in-1 参数表（拆分为语义清晰的少量工具，或提供无 Shell 解析的结构化 `argv` 调用），降低模型填参错误与 schema token 占用。
- **生态门面收口**：
  - 保持统一 `ConversationMailbox` + `DeliveryReceipt` 契约，为 `@xmanrui/dsh-im` 与 `dsh-plugin-tether` 提供开箱即用的多域收信、隔离执行与已审计回复查询接口。

---

## 4. 旧文件迁移与清理映射

| 现有路径 | 处置方式 | 目标位置 / 说明 |
|---|---|---|
| `lib/config.sh`, `lib/ws.sh`, `lib/lint.sh`, `lib/ops.sh` | **核心已迁；config/ws/lint 为薄桥，ops 已删除** | `core/repo/index.js`, `core/workspace/{config,index,lint}.js` |
| `lib/board.sh` | **已迁移并删除** | `core/board/index.js` + `bin/botctl-core.mjs` |
| `lib/turn.sh`, `lib/turn-recovery.sh` | **已迁移并删除** | `core/transaction/turn-engine.js`（由 Node `bin/mbot-turn` 直调） |
| 旧 guard/render 模型实现 | **已删除；render 仅保留人类 ops 脱敏函数** | `core/transaction/{guard,render}.js` |
| `lib/turn-outcome.jq` | **首批已迁移并删除** | `core/transaction/outcome.js` + `plugin/dsh-adapter/turn-outcome.js` |
| `lib/dream.sh` | **已迁移并删除** | `core/maintenance/dream.js` |
| `lib/run.sh`, `lib/schedule.sh` | **已迁移并删除** | `core/headless/`（仅保留独立 headless 调 `dsh --profile headless`） |
| `lib/permit.sh`, `lib/shell-permit.sh` | **已删除，维护入口已为 Node** | 由内存 lease + Host `HostWriteProxy` 代理替代 |
| `bin/botctl`, `bin/mbot` | **`bin/botctl` 已改写为纯 Node**；`bin/mbot` 管理命令已迁，Dreaming 待迁 | 薄 CLI 入口，`bin/botctl` 直接 `import` `core/` 或走 `HostWriteProxy` socket |
| `bin/mbot-turn`, `bin/mbot-maintenance`, `bin/turn-*.mjs`, `bin/context-checkpoint.mjs`, `bin/conversation-view.mjs`, `bin/domain-maintenance.mjs`, `bin/dream-source.mjs` | **全部吸收后删除** | 原本全是 Bash 反向调 Node 的胶水脚本，迁入 `core/` 后不再需要独立子进程入口 |
| `bin/botctl-migrate.mjs`, `plugin/readonly-migration.js` | **归档或移至独立工具** | 仅服务历史只读旧 Host 迁移，不留在主干运行时 |
| `plugin/context*.js` + `plugin/domain-context.js` + `plugin/domain-view.js` + `plugin/domain-budget.js` | **合并精简** | `core/conversation/` + `plugin/dsh-adapter/prompt.js` |
| `plugin/compaction*.js` + `plugin/domain-compact*.js` | **合并精简** | `core/maintenance/compaction.js` + `plugin/dsh-adapter/compaction.js` |
| `plugin/domain-dream*.js` + `plugin/domain-maintenance*.js` + `plugin/maintenance-*.js` | **合并精简** | `core/maintenance/` |
| `plugin/runtime-cells.js` + `plugin/gate-driver.js` | **大幅瘦身** | 去掉 ABI 1→2 原位升级，简化为单版 Gate |
| 独立只读 native-storage / Session SDK 解析 | **已接入实际调用者，旧文件已删除** | `plugin/dsh-adapter/storage.js` |

---

## 5. 分阶段实施路线

重构直接在当前开发分支分阶段推进；每阶段完成有效调用路径、对应回归和文档后提交。版本/tag/发布不作为开始条件，也不自动创建。

### Phase 0 · 固定范围与兼容基线

冻结 v1–v6 契约和跨 ABI HMR 的新增能力。保存现有格式的输入/输出样本与已发布数据布局，实际版本 CLI 已生成并冻结 0.1/rc.1/dev Git bundle，含归档任务、真实 transcript/meta/Dreaming/checkpoint 与开发版 VIEW；当前私人数据路径已覆盖读取 → 对话提交 → Dreaming → 中断恢复，原生/域维护联合验收继续随对应迁移推进。明确单仓库写者归属、升级前未结算 journal 的处理，以及独立旧历史 reader 的边界。

### Phase 1 · 共享 Node 核心与宿主适配边界（进行中）

首批建立 `core/workspace/config.js`、`core/transaction/outcome.js` 和 `plugin/dsh-adapter/turn-outcome.js`。Host 与 CLI 共用静态配置规则；提交、恢复、回复查询和 Worker 共用 outcome 判定，删除 `lib/turn-outcome.jq`。

第二批建立 `core/repo/index.js`（安全路径/防 symlink/Git 封装/定向回滚事务）、`core/workspace/index.js`（路径选择/加载/init/角色/boot）、`core/workspace/lint.js`（看板一致性/预算/wikilink）与 `core/board/index.js`（board/task/remember 读写），并补齐 `core/workspace/config.js` 的软链拒绝与 `botOverview` 配置错误诊断。`bin/botctl` 的数据命令与 `lib/lint.sh`/`lib/config.sh` 通过 `bin/botctl-core.mjs` 统一调用 `core/`，Host 的 `importBot`、`botOverview` 与 `contextGit` 改为进程内直调 `core/`，删除 `lib/board.sh`、`lib/ws.sh` 中的 `mbot_boot` 与过渡桥 `bin/mbot-config.mjs`。

**本阶段不要求删除仍被事务依赖的全部 Bash**；原有事务与双锁继续生效，下一步进入 Phase 2 的仓库互斥原型与 Node 事务核。

### Phase 2 · 事务核与 Host 写代理（已接入主路径，待清理旧辅助文件）

- 已复用仓库互斥、脱敏/哈希、Git batch、持久状态与回执证明；常规 Host `botctl`、视图检查、checkpoint 恢复和审计证明核验已在进程内执行。仓库锁由 Node 持有描述符，实际 Git 子进程继承；CLI 的 Node → Git 边界也须保留描述符。
- `HostWriteProxy` 已接入实际受管回合与委派 Actor 生命周期：`openTurn` 按需启动私有 `turn-proxy.sock` 并签发 turn/actor lease，`MBotService.execute` 与纯 Node `bin/botctl`（经 `DSH_MBOT_PROXY_SOCK` / `DSH_MBOT_HOST_GEN` / `DSH_MBOT_REQUEST_ID`）通过代理串行执行受管数据操作（含 `signal` 中断传播、`requestId` 幂等、domain executor 与失效代次拒绝，禁止回退直接写盘），并在 `finish` / `actor.close` 前完成撤销与 drain；离线人类及独立 headless CLI 继续经由同一套 `flock` 在 `core/` 执行。
- `bin/mbot-turn` 与恢复已由 Node 事务核执行，Actor、域数据/guard 和 Runtime recovery helper 已进程内化。`bin/mbot` 的 init/status/pause/resume/archive/recover 与 run/tick/dream 都走 Node；Host 模型操作直调核心，按操作传递身份与 AbortSignal，卸载等待模型/audit drain。私人 Dreaming 输入、预算、验证、报告/checkpoint 和 push 共用核心，旧 headless Shell 模型桥、run/dream/schedule/ops 与 shell-permit 已删除。
- 维护入口已为 Node，协议与文件核验在 `core/maintenance/` 执行，Git 继承 scoped 双锁；旧 permit Shell 已删除。`bin/turn-writers.mjs` 仍用于恢复，其清理因已知 SDK 缺陷暂缓；其余无生产调用者的旧 helper 和私人/域维护实现已随 Phase 3 清理。未来删除扫描前仍须完成全部写者归属、代理撤销/drain、Git 子进程与 Host 崩溃恢复验收，并保留旧现场 reader，不能仅依据代理接线移除。


### Phase 3 · 统一 Conversation 与维护（调用链已合流）

- 固定快照完整性校验已由 Node turn-engine 执行，回合回复与 context/candidate/compaction 封存直接在 `bin/mbot-turn` 的受锁事务内调用核心/Host 证明函数；删除无生产调用者的 snapshot/reply/state/actor/receipt/runtime-recovery CLI helper，测试与 benchmark 直接调用生产核心/Host 证明接口。其余兼容 helper 与写者归属验收仍继续推进。
- 域视图与契约函数已迁入 `core/conversation/profile.js`；`ConversationProfile` 已绑定 Session/上下文 schema、工具模式与维护身份，知识读/缓存已由 `core/conversation/knowledge.js` 共享；`plugin/conversation-tools.js` 统一私人/域/Worker 工具注册、审批和执行生命周期，固定 argv 与结果处理由核心提供，原生声明及各 scope 能力保持独立。固定私人/域/Worker 提示段、turn 元数据和域 presentation 共用 `core/conversation/context.js`，surface 替换与知识变更后的摘要退役统一由 `core/conversation/reconcile.js` 规划；`dsh-adapter/prompt.js` 合并旧 context/domain-context 桥，持有原生 cut/消息与工具校验及 append 操作。摘要来源选择/归属/渲染/封存证明和域信封已分别进入 `core/conversation/{compaction,message}.js`，Host/事务桥调用者直调，旧实现删除；原生来源文案检查继续等待上游完整语义。`core/maintenance/lifecycle.js` 已共用准备/执行/封存/提交/发布/关闭和认证原生 closer 恢复流程，headless Dreaming/普通事务、私人 compact、域 Dreaming/compact 与恢复均有实际调用者；私人原生维护不再提前释放，保持至 journal flush/结算。模型提案、原生替换、headless 事务保留各自取消/失败审计规则与既有持久格式，域来源捕获、编辑计划、报告/知识版本验证与持久事务均已迁 `core/maintenance/`；维护 journal 既有 v1–v3 存储也迁入核心，格式未变。原生/Git 历史认证通过 `dsh-adapter/maintenance-evidence.js` 接入，不接受展示收据或裸 hash 作来源。实际 Node helper/Host/CLI 调用者及安装包已切换；旧八个实现删除。冻结 `027551e` 实际源代码的独立只读 reader 与新算法在同一真实 native/Git 数据上对照，捕获/请求/计划/知识版本/已提交 checkpoint 一致，原生文件 hash 与 Agent/模型数量不变。该阶段不代表下一版统一 journal 或旧写者/HMR 清理已完成。
- `core/maintenance/index.js` 提供 transcript 归档、GC 与配置编辑；配置编辑接入管理服务；归档/恢复/GC 接入 maintain CLI、Host IPC 与私人聊天命令，完整配置 UI 仍待交付。维护写入必须拒绝未结算 turn/维护 journal；归档须保留原始域归属及 Dreaming 消费偏移，不修改旧审计。
- 核心归档已持久封存计划与精确 blob 写集，重推报告/目标 tree/提交意图；支持部分移动及已提交中断的单次恢复，未知修改拒绝保留。正式入口/Native 维护屏障已接通。实际版本 CLI 冻结的 0.1/rc.1/dev Git bundle 已完成当前原生私人/域回合 → compact/Dreaming → 归档/GC → Runtime 重载 → 同 Session 继续回合/域候选消费联合验收；私人分支含真实 CLI 部分移动/已提交未结算 SIGKILL 与 Host 单次恢复，旧 Git 审计/原生 checkpoint/回复目标/摘要来源/cursor 保持可验证。额外域仅内部 fixture，不开放准入；这不替代后续所有写者与 Host 完整进程交接验收。

### Phase 4 · 收紧宿主支持范围（待迁移调用者）

- `plugin/dsh-adapter/compat` 的包解析与 `turn-outcome` 已使用；`tools` 已用于统一原生定义/审批，`sessions/agents` 已用于主实体 resolve/create、恢复/维护既有实体解析、只读 stat/冷 header、原 Inbox 回存与计数。删除未使用的 read/flush/fold 转发、isIdle 和辅助模型流原型；维护辅助模型流已共用 `dsh-adapter/llm.js` 的官方 BlockAssembler 收集器；原生 Worker 恢复与冷注销写句柄已由 `sessions` adapter 持有至原操作结算/释放；独立只读 SDK reader、精确 Session SDK 回退解析与 CLI/native-context 调用者已收口至 `storage` adapter；Host 入口声明、事件审计和原生来源核验继续由其业务所有者持有。
- 跨 ABI HMR 与旧只读迁移文档已归档，旧只读迁移 reader 保留。历史 reader 已隔离到 core/history 与 plugin/history；新回合由明确生命周期/策略选择现有 v2–v6 wire 格式。真实 SDK Host drain → 进程退出 → 同 Session/Inbox/旧审计恢复已在本次源码/tarball 通过，随后删除 ABI 1→2 原位升级；共享同 ABI registry/关闭重装仍保留，完整统一 journal 尚未启用，见 [现行恢复边界](../runtime/runtime-recovery.md#历史-reader-与新写入边界)。宿主文案断言与全局贡献者隔离仍受上游能力约束。

### Phase 5 · 新架构上的 P1/P2

再接通多域公开准入、完整多域 sleep/wake、IM/tether、配置编辑和 Worker Bash/文件工具。Worker 写权限依赖宿主实际沙箱能力；不把进程组与 worktree 单独称为 OS 隔离。

---

## 6. 预期收益与风险控制

### 预期收益

| 维度 | 重构起点 | 重构后目标 |
|---|---|---|
| 核心代码规模 | 起点 ~11,900 行（101 个顶层实现文件） | 单一执行路径优先；代码减半仅为待原型验证的预期 |
| 外部系统依赖 | Node + Git + Bash 4.3+ + `jq` + `awk` + `flock` + GNU coreutils + Linux `/proc` | Node + Git + 经验证的锁适配；终端任务按需使用 Bash |
| DSH SDK 耦合面 | 30+ 文件散落依赖 18 个包，硬锁单版本 | 宿主行为收口，能力探测与安装矩阵共同确认兼容 |
| 单回合子进程开销 | 每轮多次 spawn Bash / `jq` / Node helper | 常规回合**仅必要 Git 命令**，工具与事务全进程内 |
| 新增能力成本 | 私人与域双份实现 + 多代 journal 兼容 | 单一 Conversation 管道修改一次即生效 |

### 风险与缓解措施

1. **老 Bot 数据仓库回归风险**
   - *缓解*：Phase 0 冻结 Golden 仓库夹具（含 0.1/0.2 真实提交历史、归档任务、Dreaming 报告与 `VIEW.json`），每个 Phase 强制跑通“只读检查 → 对话提交 → Dreaming → 恢复”全链路兼容测试。
2. **Guard 安全边界退化风险（如 symlink 越界、append-only 被破坏、ignored 文件被篡改）**
   - *缓解*：把现有 `tests/run.sh` 中所有对抗性 Guard 用例（symlink 祖先替换、HEAD 被移、越权改 `MEMORY.md`/`ops-log.md`、删改 `inbox/` 前缀）完整保留为 `core/transaction` 必过测试。
3. **重构周期拉长导致停滞风险**
   - *缓解*：每次沿一条完整调用路径迁移、验证、删除旧实现；迁移中保留薄桥，不同时维护两套新增功能。验收关注每项功能涉及的模块、执行路径、兼容分支和子进程数，避免仅以文件/行数判断收益。
4. **上游 DSH 原语延期风险**
   - *缓解*：适配层显式报告缺少的能力；已有已验证限制暂时保留，不能以 Warm Wake 冒充 Cold Wake 或用弱来源标签冒充完整隔离。上游缺口不阻塞无关核心迁移。
