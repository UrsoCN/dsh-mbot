# 前台 Runtime 中断恢复

当前 journal 存储契约见 [统一 journal](unified-journal.md)。下文旧 v1–v6 / 维护 v1–v3 描述保留为冻结兼容依据；新写入以 lifecycle/policy/proofs 判别，旧未结算现场须先由原恢复路径收尾。

当前基线 `0.2.0-rc.1`。恢复受管理主 Session 与前台工具回合，并支持 [scoped botctl Worker v3](worker-recovery.md) 及 [compact](managed-compaction.md)/[sleep](sleep-wake.md) 维护中断。Worker 其他工具、PTC/后台或经 IPC 交接的写者，以及缺失原生日志的恢复仍待扩展。

## 使用

```text
/mbot recover [Bot ID 或名称]
/mbot runtime
/mbot status
/mbot resume
```

```bash
botctl recover --profile web --bot <稳定 bot-UUID>
botctl runtime --profile web --bot <稳定 bot-UUID>
```

从旧主 Session 发起时按其绑定选择 Bot；也可用稳定 ID 恢复退役 Bot 的遗留事务，旧 Session 仍保持退役。终端 recover 要求完整稳定 ID。执行/审计仍活动时拒绝且不取消模型，先 stop 并等待收尾。断连不撤销已转交的恢复，查询状态并用原 ID 重试。

`mbot -C <数据目录> recover` 保留数据子进程恢复能力；agent-runtime 必须由具有原生 Session Controller 的 Host 协调，不用普通 CLI 自报“所有写者已静止”。恢复不调用模型、不自动 resume；有 journal 的恢复结算后保持 PAUSED，检查审计后再明确恢复业务。

## 历史 reader 与新写入边界

开发分支将 v1–v6 的持久身份、域 ownership/knowledge、outcome 校验冻结在 [core/history](../core/history/turn-journal-v1-v6.js) 与 [outcome reader](../core/history/turn-outcome-v1-v6.js)。原生/Git 联合证明集中在 `plugin/history/`：Runtime 恢复、Worker v3、回复、审计，以及 context v1/v2 与摘要历史。原模块只保留兼容导出；这些 reader 不升级 journal、不追加原生事件、不执行模型或写 Git。恢复协调者继续负责独占原生 writer、closer、双锁、扫描与单次结算，不能把 reader 的验证成功当作写者静止。

新回合由 [journal-write-contract](../core/transaction/journal-write-contract.js) 明确选择生命周期和策略：data-subprocesses/private → v2；agent-turn 的 private-foreground/private-workers → v2/v3，domain-readonly/domain-candidates/domain-compaction → v4/v5/v6。这仍使用现有 wire 格式，不是新的统一 journal。域 ownership 必须精确匹配，不能按版本加一猜测未来权限；旧 v1 只读兼容，新 outcome reader 拒绝未知版本。

任何未结算 `active-turn.json` 都阻止新回合，无论其版本是否已知；不会将旧文件转换为新写入契约。恢复仍核对原 private ledger/header/快照和 Git/原生证明，改变版本不能跳过核验，失败保留原现场。升级前用原支持版本完成 `/mbot recover`，确认 journal 清除及 Session flush，再 drain 并重启 Host。

统一 turn/Worker/维护 journal 仍未交付。虽然旧 Shell 模型/事务实现已删除，`bin/botctl` 在没有代理端点时仍可沿 `core/transaction/botctl-exec.js` 验证旧 permit 并执行受锁数据调用；这些活跃旧写者尚不能视为已下线。当前 Node 数据/Agent 事务仍实际写 v2–v6，compact/Dreaming 的 maintenance journal v1/v2 与 sleep v1/v3 也有独立原生与 Git 提交阶段；[Bash 范围 SDK 缺口](native-runtime.md#bash-写者归属的-sdk-依赖)及扫描器清理继续暂缓。独立 `unified-journal` 任务须先固定各生命周期允许的 policy/阶段组合、逐一替换上述写入与恢复调用者、验证统一提交意图/flush/结算，再启用新 codec；历史 reader 保留为单独分派，不扩展未知写者、缺失日志或 reserved 域准入。

历史 context reader 本身不静态加载 DSH SDK；Host 将官方 `foldSurface` 显式传给 `contextEvidence`，独立 Node 维护 helper 的原生 cut 认证仍沿 `native-context`/`dsh-adapter/storage` 的官方 SDK 定位器读取。类型、四项核心专项（含禁止任何 DSH 静态导入的 helper 检查）、域 v4/v5/v6 冻结 reader 对照及活动 journal v1–v7 改版本拒绝专项已在本次 Node 24.9.0 下通过。日志：`/tmp/mbot-core-handoff-ee66699f-types.log`、`/tmp/mbot-core-handoff-ee66699f-core.log`、`/tmp/mbot-core-handoff-ee66699f-reader.log`。

## 代码更新与重启

开发分支只安装 gate ABI 2，在本次真实源码/tarball drain/退出/重启验收后删除 ABI 1→2 原位升级。不匹配的 cell/driver、缺失 LLM 闸门或变化的 prompt 布局均拒绝接管，保留旧所有者、关闭闸门与 Inbox，提示用原 Runtime drain 后重启 Host。共享 Agent-keyed registry 与同 ABI 关闭重装仍保证单次 effects 和配置重组，不扩展跨 ABI HMR；没有共享 marker 的旧闸门继续拒绝。

顺序是先用原支持版本结算未完成 journal，再停止业务准入，等待 Agent/Worker/已接受代理调用/已登记子进程、审计和所有原生 flush 完成，最后退出旧 Host、更新代码并用原主 Session ID resolve/resume。drain 失败不能当作干净交接，Bash 未知范围仍按原恢复边界拒绝。重启不创建替代 Session，不清 Inbox 或历史，不制造唤醒消息；当前 SDK 在显式新输入后才驱动保留的队列，独立 cold wake 的缺口仍见 [睡眠模块](sleep-wake.md#原生生命周期依赖)。

`tests/drain-restart-host.mjs` 使用固定 rc.5 的真实 Cordis/AgentLoop/Session 持久层与本地模型，先由旧 Host 恢复已审计的私人 Session，运行已声明工具并排队两条原生输入；关闭立即停止准入，但必须等工具取消后的晚到写入、单次 Git 审计、journal 清除和 Session flush。父进程确认原 PID 已退出且 `/proc/<pid>/stat` 消失后，才启动新 PID，恢复同 Session 和两条 Inbox 完整对象（含 UTF-8/换行/空格）、原生有序事件前缀、checkpoint、reply 和 compaction catalog。重启本身零模型调用，显式新输入后原队列三条消息各自单次消费/审计。这里用真实进程退出，不将会丢弃 Inbox 的 `AgentHandle.dispose()` 当冷重启。

源码和 npm pack tarball 的上述真实子进程调用均在删除 ABI 分支前通过：`/tmp/mbot-core-handoff-ee66699f-drain-source.log`、`/tmp/mbot-core-handoff-ee66699f-drain-tarball.log`。每次记录 old/new PID、Session、Inbox/hash、原生 prefix/hash、checkpoint/hash、reply ID、摘要数量和审计次数。删除后八项 gate/同 ABI 重装/Worker 恢复/冻结 reader/真实重启专项通过（`/tmp/mbot-core-handoff-ee66699f-gates.log`）；私人摘要 reader 对照也通过（`/tmp/mbot-core-handoff-ee66699f-private-reader.log`）。冻结 reader 对照校验源码 `027551e` 归档 hash，验证私人及域 v4/v5/v6 checkpoint/reply/活动摘要，参考 reader 不激活旧 Host 或写原生日志/Git。此前超时及流断连不作为本次通过证据。

最终 Node 24.9.0 `npm test` 通过：404 项 Node 测试中 403 通过、1 项真实 API 跳过，Bash 64/64（`/tmp/mbot-core-handoff-ee66699f-full.log`）。Runtime 与 MBot Host 服务都关闭后，源码及 tarball 的真实进程交接复验各 1/1 通过，包含 UTF-8/换行/空格 Inbox；日志为 `/tmp/mbot-core-handoff-ee66699f-final-drain-source.log` 与 `/tmp/mbot-core-handoff-ee66699f-final-drain-tarball.log`。最终实际 tarball 中 151 个 core/plugin/bin 运行与类型资源和当前源码逐字节一致；测试包位于 `/tmp/mbot-handoff-final-pack.5wPjja`，SHA-256 为 `ac2e97a56892459ca4dfc3b6285da978aa17a27804de5a3fc5b2550185904bfe`。四类 source/tarball/Git/Web tarball 安装/激活/原生工具及维护/卸载全部通过（`/tmp/mbot-core-handoff-ee66699f-install.log`，产物 `/tmp/mbot-plugin-install.zSXDme`）。所有原生/恢复/安装验证共用 `.issueq/validation.lock` 串行；模型为隔离本地 scripted adapter，没有真实 profile、GUI 或 R5 验收。

复跑 reader/gate/交接专项：

```bash
flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node --test --test-concurrency=1 \
  --test-name-pattern="graceful Host drain|isolated historical|a closed shared ABI 1" \
  tests/runtime.test.js
```

设置 `MBOT_DRAIN_PACKAGE_ROOT` 为已解包的测试 tarball 根目录，可让同一交接夹具的旧/新 Host 从实际包加载模块；该目录的依赖须由隔离安装或测试 SDK 提供。默认从源码运行。生产更新仍按上面的原版本恢复 → drain → 退出 → 新版本同 Session resolve/resume 步骤执行。

## 写者与原生事件证明

Runtime 的前台 turn 保存 runtimeOwnership v1：foreground-only、workerDepth=0 和固定工具名单；支持 Worker 的 Chief turn 使用 runtimeOwnership v2/journal v3，须另核对 [子会话与派生许可](worker-recovery.md)。未声明前台生命周期、后加入本轮名单之外的工具，以及 run_code/spawn_agent/send_message 均不能作为该契约的写者。自定义前台工具仍是受信任 Host 的声明，必须实际等待所有写者，不把跨系统回执当作结束。现有同权限插件约束不是安全沙箱。

恢复流程：

1. Host 管理操作串行，Runtime 同步发布 Bot 级 recovering 闸门。网页/ownerMailbox 仍可接收输入；已 claim 的未执行消息返回原生 Inbox，不启动第二个队列。
2. Agent 必须空闲，业务 lease/审计和附着操作须已结束；等待捕获的消息操作与前台调用，拒绝存活的数据 helper。只结束了 Agent 不等于审计完成。
3. 使用官方 resolveAgent 取得同一 Session 的独占写者；writer-held、身份/目录冲突或实体缺失拒绝，不 create 替代会话。DSH 的原生 resume 会为崩溃末回合补齐缺失 tool/result、step/end、turn/end；MBot 不伪造这些事件。
4. flush 原生日志，核对 journal/private ledger/header、Bot/Session/turn、原始事件序列与保存的 finish。私有桥事件必须与原生同 seq 事件逐项一致；完整原生结束事件和模型文本决定恢复输入。已有 finish 冲突拒绝，原始文件保留。
5. 在 /tmp 的 700 目录生成 600 的 Host proof，绑定协调者 PID 出生身份、journal 指纹、原生 cut 和输入。桥持有两把数据锁，核实 proof、旧 Host/helper 与许可子进程；丢锁不等于旧写者已退出。当前契约不向已存在的 daemon/IPC 写者授予权限，读不到环境的新进程保守拒绝；退出中的短暂 /proc 读取失败会重新核实同一 PID 出生身份。
6. 使用原预算、Git/锁 inode、guard、commit intent 与统一 outcome 结算。SIGKILL 留下的 active permit 先失效。已提交时核对原生回答、Git tree/父提交/ref/提交说明/审计，只结算一次；未提交时恢复合法数据并补审计。
7. 保存原生审计回执后解除恢复闸门。Git 成功、回执 flush 失败时保留内存中的确切审计，下一次只核验 Git/原生事实并补回执，不重复提交。恢复期间的取消/期限或第二次崩溃保留现场；协调者的 proof 在提交/结算前再次验证。Host 等待阶段有 60 秒期限。

已有 Host 审计文件在提交失败后可能仍位于数据工作树。重试仅清理与准确 commit intent 和私有副本匹配、且基准 HEAD 中不存在的 Host 产物，再运行 guard；修改过的副本按正常越权规则处理，不把恢复新增审计误记成模型越权。

旧的无 runtimeOwnership 请求头，只能由仍持有该回合 lease/失败审计记录的原 Host 作静止确认。缺少新 messages 的旧头可继续旧格式审计，不能生成 sealed reply 或虚构已核验回答。没有原 Host 的捕获记录时，已结束且全为核心只读调用的旧回合可用 [只读迁移证明](archive/legacy-migration.md) 恢复；其他旧契约保留 journal，继续走后续迁移/人工核实设计，不通过修改 writerScope 或删除证据放行。

开发分支对内部域 v4 事务增加 `recorded-domain-v1` 证明：恢复前核对 registry 中的不可变域/Session 归属，私有 context 字节 hash 与原 journal 一致；恢复继续限制所有工作树写入，按同一原生/Git context snapshot v2 单次结算。原生 Agent 测试已验证 Runtime 重载、权限冲突拒绝、checkpoint 恢复和 Inbox 保留；额外域仍是 reserved，不因此开放模型执行、消息适配器或摘要。详见 [域事务](conversations.md#内部域事务与-checkpoint)。

## 结果与边界

恢复返回 kind=recovered；needed=true 包含 runId/head/meta/success/outcome/failureCountEffect 和 alreadyCommitted。completed 归零，干净 user 取消保留原故障链，原生 interrupted 或其他故障递增。原生/Git/journal/flush 一致后 receipt 才释放固定路线的回答；中断且没有完整回答时文本为空，不补造模型回答。

无 journal 时通常返回 needed=false；若修复已提交回合的原生回执，另有 receiptRepaired=true。展示卡片只表达结果，不参与静止或事务证明。旧记录、缺失原生日志、未知契约、无法核实的写者、HEAD 移动、快照/锁损坏仍拒绝自动恢复。

## 验收

使用真实 AgentLoop、前台工具、原生 Session/Workspace Controller、实际 Git 和本地 scripted adapter；没有调用 DeepSeek API。专项覆盖提交失败、两处提交崩溃边界、Runtime 重载、并发原生输入、存活许可进程/执行中 Agent/writer-held 拒绝、旧头兼容、退役身份及回执失败的两次重试。

浏览器使用实际 tarball：主 Session 提交失败后 /mbot recover；模型正在运行时 SIGKILL Host，重启后 DSH 原生 closers 与 botctl recover 结算，receipt 查回同一请求的失败结果，PAUSED 保留，显式 resume 后新对话成功。完整回归与安装证据见 RELEASE_NOTE。

只读旧契约的 cold Host recover 与独立 migrate-readonly 共用原生/核心工具/Git 证明；独立工具只读原生日志，保留运行中旧 Host 的内存状态，需加载新 Runtime 后继续业务。

### `/proc` 拒绝证据与联合验收

扫描器对新启动且环境不可读的同 UID 进程继续拒绝；诊断附带扫描时捕获的 `pid/start/boot_id`。生产恢复不自动重试。测试辅助模块 `tests/recovery-proc.mjs` 只在原 boot 中准确 PID 已消失，或相同出生身份已成为 kernel zombie 时重新调用公开 `mbot.recoverTurn`。PID 已复用、boot 变化、出生身份缺失、持续存活或读取状态未知均不能作为退出证明。

每次拒绝在工作树外 `/tmp/mbot-proc-refusal.*` 的 0700 目录保存 0600 `evidence.jsonl` 并 fsync。记录调用前、拒绝后、退出后 Git HEAD 及其绑定/index/diff/refs/config、Git 与锁 inode、全部工作树文件（含 dirty/untracked/ignored 字节、权限和链接目标）及 journal 的指纹；三处现场必须一致。原始数据内容、环境和 permit 不写入此记录。单纯相同 `git status` 不够：同一脏文件和 ignored 文件的字节变化也禁止重试。只替换测试夹具不能证明原现场恢复。

2026-12-07，Node 24.9.0 初轮 `/proc` 专项 10/10（`/tmp/mbot-recovery-proc-scope.log`）通过：真实 Linux `PR_SET_DUMPABLE=0` 的不可读活进程拒绝，准确退出及 kernel zombie 后公开恢复单次提交，dirty/untracked/ignored/journal 字节变化不重试，缺失/错误出生身份和错误 boot 拒绝。包含 cancelled commit 与 captured legacy header 原有回归；测试使用真实原生 Agent/持久 Session、Git 与隔离数据。恢复测试的许可子进程及五处真实 Host 子进程清理等待退出/stdio close，不把 `kill()` 返回当作静止证明。

独立联合验收入口为 `npm run test:recovery-combined`，需要 Linux、Python 3 和既有 DSH/安装依赖；脚本按 Git common directory 取得 `.issueq/validation.lock`（可用 `MBOT_VALIDATION_LOCK` 显式指定），串行运行恢复、Actor/代理、两 Host IPC、并发配置、Inbox 与真实进程重启专项，再运行 `tests/recovery-entities.mjs` 的实际 rc.5 Web Controller 隔离安装夹具。无需浏览器、真实 DSH profile、凭据或外部消息。安装及 GUI 回归的自动恢复重试也复用同一证据模块。

最终联合入口通过 52/52 项 Node 专项及 12 项真实 Web 检查（`/tmp/mbot-recovery-proc-combined-final.log`，实际隔离安装 `/tmp/mbot-recovery-entities.YbEKk9`）。补充用例切换到指向同一提交的其他 Git 引用：即使 HEAD commit 和 porcelain 都相同，也因 Git 绑定/refs 指纹变化拒绝重试。后者直接核验官方 Controller 的 `session/writer-held` 与 `session/not-found`；原 Host 存活时第二 Host 不取得原生写者或 IPC 端点，真实 SIGKILL 后准确 PID 已消失才交接。数据/Session 暂时缺失、归档与返回均保留 Bot 和原主 Session ID；重启逐字恢复 Inbox 并核对原生日志前缀，零模型重放。报告保存在私有夹具目录，绑定 Node/SDK 版本、SDK 源码 hash、PID 出生身份/boot 和 Git/原生/Inbox 指纹。

配置/Inbox 并发专项固定真实 `Agent.runMaintenance` 范围，保留原生消息 ID 和正文，拒绝过期配置写入。原版 rc.5 在维护后保留队列，需要新输入驱动；验收通过同一 Session 的真实新输入继续，不把维护收尾当作已交付无消息 wake。首轮等待 Session flush 的夹具假设和随后自动续跑假设分别导致超时/失败，已修正；失败证据保留 `/tmp/mbot-recovery-proc-config.log`、`/tmp/mbot-recovery-proc-combined.log`、`/tmp/mbot-recovery-proc-full.log`。没有放宽未知/活写者、日志、锁、Git 或恢复契约，也没有扩展 R5 或 Bash SDK 暂缓范围。

同一证据策略的 source/tarball/Git/Web tarball 四类实际安装全部通过（`/tmp/mbot-recovery-proc-install2.log`、`/tmp/mbot-plugin-install.Rf8E8h`）；真实 tarball Chromium Runtime 流程通过 CLI/Host/Worker 崩溃恢复、原主 Session/Inbox、审计/回复、退役和多窗口（`/tmp/mbot-recovery-proc-gui.log`、`/tmp/mbot-gui-runtime.e8n84b`）。原先 GUI 的盲目时间重试已删除。安装 probe 的测试模块 URL 在生成时固定，schema/dump 阶段也能读取，不依赖只传给运行命令的临时环境变量；该夹具错误的失败证据保留 `/tmp/mbot-recovery-proc-install.log`。Web 夹具留存日志自动掩码临时访问令牌。

2026-12-07 本次本地结算（Node 24.9.0、DSH/Controller/Agent/JSONL SDK 0.2.2-rc.5）：

| 检查 | 结果 | 证据 |
|---|---|---|
| 最终完整 `npm test` | 427 项 Node：426 通过、1 真实模型跳过、0 失败；Bash 64/64 | `/tmp/mbot-recovery-proc-full3.log` |
| 独立联合入口 | Node 52/52、真实 Web 12 项检查全部通过 | `/tmp/mbot-recovery-proc-combined-final.log`、`/tmp/mbot-recovery-entities.YbEKk9/acceptance.json` |
| 公开类型 | 通过 | `/tmp/mbot-recovery-proc-types-settlement.log` |
| 实际安装矩阵 | source/tarball/Git/Web tarball 全部通过 | `/tmp/mbot-recovery-proc-install2.log` |
| 真实 Runtime GUI | 通过；本地 scripted adapter，未调用外部模型 | `/tmp/mbot-recovery-proc-gui.log` |

所有 Host/Runtime、`/proc`、安装和浏览器验证均经同一 `.issueq/validation.lock` 串行执行；语法、模块链接和 `git diff --check` 通过。只修改本任务 worktree 与模块文档；本次没有远端 CI、Polaris 部署、真实账户消息或发布操作，不能将此本地恢复验收作为这些交付的证明。

### recovery-proc 固定输入重合并（2026-12-07）

本次 Run `RUN-59b25419` 的有效 Action 输入固定为 root/target `b0e388e914d1f79e79473e9c9c6814cd2c1d8528`，依赖 unified-journal source `6254bf1f0f72320e0701cc48047568481efb960b` 与 core-handoff source `1fb87582802b7bdf6a3782b9f8808810f3eba47d`。原 recovery source `1b9ad308a286ceb3b6cbe31e02b557fb119a50ef` 的 QA `QA-3f3abe42` 保留；原 Integration `INT-11d2aa39-5e05-4b01-b9bf-a1dc1f2b95a7` 因两个测试文件的内容冲突失败，没有候选或 CI，本次不提升原结果。

已在分配 worktree 合并原 source，并逐块保留两侧 imports、统一 journal 的完整 lifecycle/proof/冻结历史 reader 与真实维护 publisher 退出检查，同时接入准确 PID/start/boot 退出和完整数据现场指纹的公开恢复重试。安装 probe 保留当前 journal schema 与域 context proof 检查，再复用同一个 recovery helper。下文将另记本次合并源码的实际类型、完整回归、联合入口、四安装与 Runtime GUI 证据；前述原 source 日志不作为新输入的验收结果。R5、Bash SDK 缺口及生产扫描器清理继续暂缓。

新重试现场还包含原 journal 指向的工作树外私有快照目录身份、权限与全部常规文件/链接指纹，覆盖当前 `journal-contract.json`、ledger/header、原生事件、Worker 和恢复派生证明；不打印原文或 token。真实不可读 writer 退出期间修改私有 contract 的用例确认只调用公开恢复一次，拒绝重试。新专项 11/11 已通过（`/tmp/mbot-recovery-59b25419-focus.log`）；两次公开类型检查通过（`/tmp/mbot-recovery-59b25419-types.log`、`/tmp/mbot-recovery-59b25419-types-final.log`）。

联合入口另串行运行当前 journal 的完整阶段 publication/clear SIGKILL、proof 防降级、冻结历史 reader、context capture failure、原生 compact/sleep 恢复用例，保留原 recovery/Host/Inbox/config/实体矩阵。Runtime GUI 改为等待 Chromium 关闭后通过已安装 `botctl recover`，再以原 Session 重开浏览器检查审计与回复；当前 Worker 用 `format/schemaVersion/lifecycle/policy/journalProof` 核验，不沿用旧 v3 断言。GUI 的子进程清理等待 stdio close。完整回归、联合与 GUI/安装结果仍按实际运行另行结算。

本次固定输入的完整 `npm test` 已退出 0：Node 440 项（439 通过、1 真实模型跳过、0 失败），Bash 64/64；日志 `/tmp/mbot-recovery-59b25419-full.log`。独立联合入口退出 0：恢复/Host/Worker 53/53（新增私有 contract 字节变化负例），统一 journal/历史 reader 19/19，真实 Web 12 项全部通过；日志 `/tmp/mbot-recovery-59b25419-combined.log`，原生报告 `/tmp/mbot-recovery-entities.7R9iD0/acceptance.json`。报告保存实际 rc.5 Controller/Agent/JSONL SDK 版本/源码 hash、原/新 Host 的 PID/start/boot、Git/原生前缀/Inbox 指纹；原 PID 消失后才交接。两 Host 活写者和端点争用、实体缺失/归档/返回、过期 Worker 与并发 Inbox/配置均走实际公开路径。安装和真实 Runtime GUI 尚在串行队列，未结算为通过。

### 固定输入重合并最终结算

2026-12-07，Node 24.9.0 / 官方 DSH、Controller、Agent、JSONL SDK 0.2.2-rc.5，必要命令均退出 0：

| 检查 | 本次结果 | 本次证据 |
|---|---|---|
| 完整串行 `npm test` | Node 440 项：439 通过、1 真实模型跳过；Bash 64/64，0 失败 | `/tmp/mbot-recovery-59b25419-full.log` |
| 独立联合入口 | 恢复/Host/Worker 53/53，统一 journal/历史 reader 19/19，真实 Web 12 项 | `/tmp/mbot-recovery-59b25419-combined.log`、`/tmp/mbot-recovery-entities.7R9iD0/acceptance.json` |
| 公开类型 | 通过 | `/tmp/mbot-recovery-59b25419-types-settlement.log` |
| 四类实际安装 | tarball/source/Git/Web tarball 全部通过，恢复前核验当前 data lifecycle/完整 proofs/私有 anchor | `/tmp/mbot-recovery-59b25419-install.log`、`/tmp/mbot-plugin-install.eeTh6U` |
| 真实 Runtime GUI | tarball、Playwright 1.65.2 / Chromium 159.0.8154.6；原生停止/晚到写者/多窗口、CLI、Host/Worker 崩溃与单次恢复通过 | `/tmp/mbot-recovery-59b25419-gui.log`、`/tmp/mbot-gui-runtime.EKLbq7` |

安装 pack 对应源码 `02972433cde705f3e029a93dd8695d10389918e7`，SHA-256 `04bb2dce7937302ca7cd354af39e3e38b05412f570683b63999bc352d886f870`；166 个 core/plugin/bin/lib 运行资源与该源码逐字节一致。生成 probe 固定的 recovery helper SHA-256 为 `bc01c084ec39f06ffe520ca7c0c528681eab96995909c9383237a545fbd689df`，并实际核验新 journal。此段为实测后的文档补录，不宣称上述包已包含此段。

全部日志 hash、固定 Action key/依赖、当前修改文件 hash、包核验及真实 Web/GUI 报告位置见 `/tmp/mbot-recovery-59b25419-evidence/manifest.json` 与 `installed-package.json`。已检查提交失败重放、Host 恢复后继续和 Worker 恢复截图。所有原生/Host、`/proc`、安装及浏览器命令共用 validation.lock 串行；三次 GUI 恢复均等待浏览器关闭，通过已安装的公开 botctl 完成，再重开原 Session 验证，没有浏览器与恢复扫描并行。私有 snapshot/当前 proof、原生日志、双锁、Git 与活/未知 writer 的拒绝检查保持；本次生产变更仅为不可检查 PID 的诊断增加扫描时 start/boot 身份。

只修改分配 worktree 和本模块文档，根 README/TODO/DESIGN/RELEASE_NOTE 未修改。没有真实 profile/service、外部模型/账户消息、tag、push、publish、R5、Bash SDK 或生产扫描器清理操作。本次 Worker 实现和本地验收完成，剩余是 root 对最终 source 的独立 QA 与确切 Integration；不将原失败 Integration 或本地提交提升为交付。


### 已交付 P2 上的恢复合流

当前恢复 source `178995565db5eca5c3393fbf9198af2f690eb3cc` 与已交付 P2 候选 `44a60f21aef3981db30207d9402f91ff000f6a4a` 在测试辅助函数处产生一次内容冲突；保留 P2 的 orphaned Git PID/出生身份证明及其负例测试，并保留恢复 helper 的显式 retry 参数、完整现场证明与公开 coordinator 调用。新 coding Run `RUN-e89d3ca8` 的类型、恢复专项、联合恢复与 importer 检查通过，日志/hash 位于 `/tmp/mbot-recovery-p2-merge-o3byttjc/manifest.json`。本次仅合流已交付检查，不将原 QA/CI 改为新源证据；新确切源码的独立 QA 与完整候选 CI 待后续正式记录，生产活/未知写者拒绝保持。


### deadline 夹具与固定安装器的收尾验收

原候选 b787 的 CI-170ca535 一秒 deadline 用例在数据准入阶段耗尽预算，现场为 abandoned、Git 基准不变、未产生业务失败计数；原证据 .issueq/artifacts/recovery-ci-deadline-failure-20261207-0131.json 保留。阶段 fa06ed09d19c596810c05c3ff8a281e0cbddbd1d 将该夹具改为十秒且等待模型真实进入，再由原生自动 deadline 取消；专项、完整串行 npm test 和 importer 已通过，原日志/hash /tmp/mbot-recovery-deadline-RUN-c7e44c55-jl9v52u_/manifest.json 保留。其后联合验收在安装阶段 Corepack 查询 pnpm/latest 遇网络超时，尚未创建 Bot 或业务回合；原 /tmp/mbot-recovery-entities.cMp8ps/install.log 保留。本 Run 仅固定已核验公开 pnpm 12.23.0 二进制作为隔离验收 PATH，不修改生产恢复、writer 检查、用户配置或旧现场，重新通过完整联合入口；命令与 SHA 见 /tmp/mbot-recovery-fixed-pnpm-RUN-65c6ae06-9uci7d_i/manifest.json。新确切提交仍须独立 QA 与候选 CI 后才交付。
