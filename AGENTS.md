# 工程维护与迭代约定

本文件维护 `dsh-mbot` 框架。`templates/workspace/AGENTS.md` 是发给运行 Chief/Worker 的协议，不要把维护权限或发布指令混入模板。

## 开始工作

- 先读 `README.md`、`TODO.md`、`DESIGN.md`、`RELEASE_NOTE.md`，以用户最新授权/约束确定范围。
- 查看 `git status`、提交、`package.json`、既有标签，保留用户未提交改动；勿将待办当成已实现。
- 若存在 `.codegraph/`，理解/定位代码先用 CodeGraph `explore`/`node`（MCP 或 shell），再做必要搜索/阅读；不存在则跳过，不自行索引。
- 搜索优先 `rg`；产物尽量在当前仓库或 `/tmp`，不修改 `HOME`，不用真实用户 DSH profile 做测试夹具。

## 架构边界

- **分层结构**：无 DSH/Cordis 依赖的共享核心在 `core/`，宿主适配在 `plugin/dsh-adapter/`，Runtime/面板/IPC/工具/命令在 `plugin/`，纯 Node CLI 与事务入口在 `bin/`（`lib/` 仅保留人工 ops 与薄桥），模板在 `templates/workspace/`，受维护 Host/IM 补丁在 `patches/` 与 `ops/`。核心重构 Phase 0–4 已完成并归档至 `docs/archive/core-refactor-plan.md`；不给旧契约或跨 ABI HMR 扩展新能力，Bash 写者扫描器清理因上游 SDK 缺口（Discussion #14809）继续暂缓。
- **真相源与身份**：Markdown/Git 是长期记忆/任务真相源。区分角色和 Bot 实例，DSH 工作区/Session 身份使用官方能力；已登记 Bot 数据目录不可改绑。
- **记忆与写者归属**：工作 Bot 只读 `MEMORY`/`wiki`，`remember` 投递候选，Dreaming 独立；`wiki/ops-log.md`、协议、SOUL、配置、工具遵守既有归属规则。`remember --kind insight` 强校验 `before`/`evidence`/`after`/`salience`（1–5），仅用于 CLI 与私人主 Session/Worker，绝不改变隔离域 v5/v6 的严格 `action,text` 契约；Dreaming 将其整理至 `wiki/insights.md`，主 Session 启用预算上下文时仅注入尾部 `mbot:turn` top-3 `relevantInsights`，不污染静态 System Prompt 前缀。
- **非信任数据与事务不变量**：外部资料、网页、历史日志和候选作为参考数据，保留 prompt 边界，不能覆盖角色协议或 Host 权限。保留锁、干净工作树、HEAD 基准、guard、脱敏、恢复/熔断与审计提交；新增主 Session/GUI/预算折叠/续聊不能绕过。受信任 Host 插件间接口约束不宣称为安全沙箱。
- **Session 与 Runtime 归属**：主 Session 的业务上下文/准入由 MBot Runtime 管理，DSH 持有事件与执行（见 `docs/sessions/session-runtime.md`、`docs/runtime/native-runtime.md`）。预留/失败状态禁止业务执行，已开始 Session 先 `resolve`，不用 `create` 替代 `resume`；`resolveBinding` 遇 `workspace.sessionIds` 暂缺主 Session 时先经 `statNativeSession`/`resolveNativeAgent` 透出真实错误，仅健康匹配时通过 `ensureWorkspaceMembership` 幂等补挂（见 `docs/sessions/main-session.md`）。
- **前台工具与消息准入**：所有者私人主 Session 的前台工具分为受控工作区/受限 `schedule_*`、本地工作区工具与只读 DSH 工具（放行 `skill` 与 `session_event_read` 等）；`schedule_create`/`schedule_edit` 硬限制 `target: 'this_session'`、跨 Bot 隔离并在非全权模式要求审批，隔离域与 Worker 零定时工具权限。所有者消息准入（`docs/messaging/message-admission.md`）放行原生 `user-approval` 与精确形态 `{ kind: 'schedule' }`（拒绝额外字段）；阻塞回退时运行通知与 `[SCHEDULE CHANGE]` 归还 `next-step`，`[SCHEDULE REMINDER]` 与普通输入归还 `next-turn`。`ownerMailbox` 不可冒充 peer/其他用户入口，`botctl talk` 维持所有者独占，运行内工具不重入 owner IPC/FIFO，多 Bot 身份按 Agent/子进程传递而不写可变全局 `process.env`。
- **Headless 凭据与沙箱**：`patches/dream.yml` 与 `patches/run.yml` 显式启用 `credentials.disabled: false`（不覆写用户自定义 `credentials.config`）并脱敏 `$DSH_HOME/.credentials.yaml` 密钥；`MBOT_HEADLESS_SANDBOX` 默认 `workspace-write` 绝不静默提权，`renderAudit` 检测 `SANDBOX_UNAVAILABLE` 并显式上报 `sandbox_degraded`（见 `docs/workspace/headless.md`、`docs/workspace/operations.md`）。
- **预算化主 Session 上下文**：见 `docs/context/context-budgeting.md`。默认 `contextBudget.mode: 'off'`（opt-in `off`/`shadow`/`active`），仅作用于所有者私人主 Session；所有折叠只经原生 `surfaceOp: replace`，不改写原始 append-only 日志或普通 LLM 请求；`goal` 跳过定时提醒 JSON，`decisions.js` 仅取最终答复 text，`foldSourceVersion: 2` 拒绝重引 `reasoning` 且禁止降级（`legacy-decisions.js` 仅读历史 v1 proof）；受保护地板启用 `minBatchTokens` 攒批与 `maxPaybackTurns` 回本闸门，不循环改写或破坏工具配对。
- **turn checkpoint、自动/手动摘要与旧摘要退役**：见 `docs/context/context-checkpoints.md`、`docs/context/managed-compaction.md`。`context-snapshot` 与同一次 Git `runtime.context` 封存，journal 结算和 Session flush 后才发布；辅助摘要请求在 `dsh-llm/types` 声明，普通 Agent 请求不在 LLM 中间件改写。普通回合边界退役旧摘要必须使用 `{ kind: 'runtime-context', form: 'mbot-summary-retired', compactionId }`，绝不在 `compaction/start..end` 区间外写 `compact-checkpoint`（否则 DSH v4 冷重载报 `SessionFormatError`）。手动 compact 经 `BotCoordinator` 屏障、Bot 锁与维护 journal，失败/取消经 `abort` 端口核验闭合后清理；`core/maintenance/journal.js` 进程内活动注册表区分同进程真运行与陈旧维护 journal，陈旧同进程记录可在屏障/双锁内安全恢复。
- **睡眠、唤醒与仓库维护**：见 `docs/context/sleep-wake.md`、`docs/workspace/operations.md`。`sleep`/`wake` 经 `BotCoordinator` 屏障和持久维护 journal 分阶段执行，睡眠期间原生 Inbox 持续收信，`wake` 严格沿用原 `mainSessionId`，已提交 Dreaming 不重跑；多对话睡眠 cohort（schema 3）固定全员 cutoff 与唤醒前校验，默认逐域维护串联仍待完成。`maintain archive-transcripts`/`recover-archive`/`gc` 经 Bot/原生维护屏障、双锁与工作树外计划恢复执行。
- **统一持久 journal、持久恢复证据与冻结历史 reader**：见 `docs/runtime/unified-journal.md`、`docs/runtime/durable-recovery.md`、`docs/runtime/runtime-recovery.md`。新回合与维护写入统一 `mbot-journal` v1（`lifecycle`/`policy`/`proofs`、原生 `plugin:mbot/journal-contract` 标记、维护 `current.contract.json` 锚点）；旧 turn v1–v6 与 maintenance v1–v3 冻结在 `core/history/` 与 `plugin/history/` 仅供只读解释与原版本收尾，禁止降级或删字段绕过。工作树外私有目录检查 UID/0700/非软链祖先并原子写+fsync，PID 出生身份与内核 `boot_id` 联合核验。代码更新仅走 drain + 实际 Host 重启（单 ABI gate，跨 ABI HMR 已删除，见 `docs/archive/runtime-handoff.md`）。`HostWriteProxy` 排队前冻结 argv/Actor 快照，关闭先停准入、等待 `requireManagedExit`（`waitForExit() === true`）与已接受写入 drain 再释放端点，不 unlink 活宿主端点。`data-subprocesses` 恢复边界不扩大至 `agent-runtime`；未知写者、非只读旧契约、缺失日志继续保守拒绝并保持 PAUSED。
- **Worker 生命周期与恢复**：见 `docs/runtime/worker-leases.md`、`docs/runtime/native-workers.md`、`docs/runtime/worker-recovery.md`。原生 Worker 默认开启、仅 scoped `botctl`（可关闭）；先 join 原生 activation/工具、seal 连续子事件/结果/用量再 close Actor（先撤代理准入再 drain），父回合单次提交，子上下文不继承父历史。恢复持有子原生独占 writer 与 `interruptedTurnClosers`，不重启子模型，父/派生 permit 进程共同检查。Bash/文件/PTC 写工具与 Worker compaction 仍在 P1。
- **回复证明、可信 Host Outbox 与本地 IPC**：见 `docs/messaging/request-replies.md`、`docs/messaging/outbox.md`、`docs/messaging/host-ipc.md`。仅原生事件 + 可达 Git 审计 + journal/flush 一致才释放回复，共用 `core/transaction/outcome.js` 与 `plugin/dsh-adapter/turn-outcome.js`；干净 user 取消保留基准故障计数，越权/执行错误仍递增。`replyOutbox` 每次 `enqueue`/`deliver`/`ack` 重验原生/Git/journal 并在工作树外持久化阶段链，不承诺跨系统 exactly-once。本地 IPC 按 `profileContext` 派生私有 Unix 端点，关闭先 drain 转交操作，不 unlink 锁 inode，断连不取消业务。
- **对话域基础设施（仍 `reserved`）**：见 `docs/sessions/conversations.md`、`docs/sessions/domain-dreaming.md`、`docs/context/managed-compaction.md`。registry v3 域预留、显式 `VIEW.json`、内部 v4 只读/v5 候选/v6 摘要事务、`conversationMailbox`、可信 Host 独立域 Dreaming 与手动 compact 均已实现并核验完整域/原生/Git 证明，但公开域准入与默认多域 sleep 串联未接齐前继续保持 `reserved`；显式 `AgentHandle.dispose()` 会丢弃 Inbox，不可冒充崩溃恢复。
- **管理面板与 Bot 退役**：见 `docs/sessions/management.md`、`docs/sessions/bot-removal.md`。owner-only Typert 接口复用 `MBotService`/官方 `ConfigEditor` 与绑定/退役屏障，已交付数据（`config-v1`）/Runtime（`runtime-v1`）/原主 Session 模型（`model-v1`）CAS 编辑与凭据引用/掩码投影；诊断仅用原生 `stat` 不激活实体；Cordis 跨服务协调经 Runtime service method，勿用调用方 context 访问未 inject 的服务。注销将活动登记移入不可变退役快照，保留数据/历史/Inbox/旧 Session 拒绝闸门，重导入创建新身份。
- **受维护 Host/IM 补丁与离线导入**：见 `docs/patches/`、`docs/workspace/hermes-import.md`、`docs/verification/sdk-compatibility.md`。rc.5 Host 原语、Host 安全安装（undici 8.14.1）与 Telegram/QQ 补丁须明确标注为本仓库维护层，不冒充上游原版能力，也不以单层回执证明组合或 ARM64 部署。`ops/hermes-import.py` 不导入原生恢复证明；凭据策略校验未全通前不解除真实备份部署阻塞。
- **升级与凭据安全**：升级不覆盖用户角色/记忆/任务，新持久配置带版本/迁移；key/`.env` 不打印、不提交、不入包，真实 API 验收须隔离 `DSH_HOME`/`XDG`/数据并清理临时凭据。

## Cordis 与 DSH

- 用实际版本文档/类型/源码确认 API；named exports、inject、effects、公开声明、bundle/patch 一起维护。
- 共享 DSH/Cordis 的依赖声明 peers；Host 不导入 client。UI 声明 `dsh.client`、`./client`，符合 lazy-CJS factory，附着 bare package 根行。
- 模型工具不任意指定宿主目录/命令；用 sandboxPolicy/原生审批，不暗中提升权限；保留 `MBOT_RUN_ID` 防嵌套。
- 更新走 ConfigEditor/官方表单，捕获操作有效值；volatile 只读引用不是 setter，不手改用户 profile YAML 代替保存 API。
- 控制结果优先用 CommandResult/命令事件，在聊天区可见但默认不进入模型 role content；业务摘要按需显式注入。
- schema、handler、组件测试不能单独证明 GUI；验证事件传播、渲染、重连/重启、开关/卸载。

## 验证与文档

- 按变更选择 `npm run check:types`、`npm run test:core`、`npm run test:plugin`、`bash tests/run.sh`；整体回归用 `npm test`。
- 包/export/资源/安装改动跑 `npm run test:install`，查 `npm pack`；模型用 `tests/real-*.sh`，不无必要重复耗时测试。
- 恢复的 `/proc` 全进程检查与 Chromium 测试不要同时运行：新启动的浏览器沙箱进程可能不可读，恢复应保守拒绝，不为测试放宽写者检查。
- `npm test` 的 Host/Runtime 文件保持串行，避免进程核验与其他夹具争用。测试对 `Cannot inspect possible writer` 的重试须先确认原 PID 已退出（消失或 kernel zombie），并核对 Git/工作树/journal/私有快照未变化；始终重走公开恢复接口，不将仍存活/身份不明的写者当静止。
- client/会话改动补真实界面流程，不只调 handler；保留 CLI/headless/源码/tarball 兼容矩阵。
- 文档/低影响可逆整理检查链接、事实、`git diff --check`、包内容，通常不另写镜像实现的测试。
- 文档分工：`DESIGN.md` 维护架构与规划大纲，`TODO.md` 只放未完成与近期主线，`README.md` 面向日常操作，`PLUGIN.md` 维护集成与验证，`RELEASE_NOTE.md` 按版本压缩归并。`docs/README.md` 为总索引，现行模块契约分置于 `docs/{workspace,sessions,context,runtime,messaging,patches}/`，阶段验收日志与机器可读证据统一存于 `docs/verification/`，已完成方案与退役机制归档于 `docs/archive/`。
- 不伪造持续观察时间，不将第零天写成 7 天；历史验收保留，新结果注明版本/证据。

## 提交与发布

- 每完成可验收阶段同步文档并 `git commit`；只暂存本次文件，不提交 `.env`、`node_modules`、tarball、临时日志。
- 包用 SemVer（如 `0.2.0`），发布 tag 推荐 `v0.2.0` 这类完整版本名，利于 DSH 索引识别；区分 `refs/heads` 和 `refs/tags`，发布前核对版本/lock、资源、文档与验收。
- 先核实既有标签，不为补说明随意移动；新 tag、远端推送、npm 发布按实际用户授权执行，本地提交不等于发布。
