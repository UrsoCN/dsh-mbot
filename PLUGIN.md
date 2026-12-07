# Cordis 插件集成与验证

当前基线 `dsh-mbot@0.2.0-rc.1`，Linux/WSL、Node 24.9+，实测 DSH `0.2.2-rc.5`。本文件维护插件安装、公开入口、生命周期和验证方式；用户操作见 [README](README.md)，架构/规划见 [DESIGN](DESIGN.md)，版本记录见 [RELEASE_NOTE](RELEASE_NOTE.md)。

2026-12-07 [SDK/安全核验矩阵](docs/sdk-compatibility.md) 确认 rc.5 的 undici 8.11.2 尚有未修复公告；alpha.2 和当前 alpha.4 仍固定 8.12.4，而当前修复要求为 8.14.1。alpha Host 还要求 Node `^24.22.3 || >=26.13.1`。本仓库保留 rc.5 的兼容声明，alpha 候选不进入 peers/engines/CI 支持范围。开发分支已有独立验收的 [受维护安全 Host](docs/host-security-install.md)，在导入宿主前执行修复版 undici.install；原生贡献者隔离、暂停和无消息 cold wake 由另一个 [Host 原语补丁](docs/host-primitives.md) 提供。两层组合/ARM64 与公开域完整流程仍待验收，不能以开发 override 或单层证据替代。

## 安装与资源

`dsh plugin` 调用 pnpm；npm 安装的 DSH 不会自动提供它。首次准备命令行安装环境可运行以下命令；已有 DSH 时只补缺失的 pnpm，并确认两者都在 PATH 中：

```bash
npm install --global --ignore-scripts @deepseek-ai/dsh@0.2.2-rc.5 pnpm@12.23.0
```

```bash
npm ci --ignore-scripts
dsh plugin --profile web add "$PWD"

# 或使用发布包
npm pack --pack-destination /tmp
dsh plugin --profile web add /tmp/dsh-mbot-0.2.0-rc.1.tgz
```

`web` 可替换为目标 profile；也可安装远端可见 tag/commit。安装不运行 build/prepare，共享 `core/`、Host ESM、公开 `.d.ts`、lazy-CJS client、Bash/Node CLI、模板、prompts/patches、运维资源和文档随包分发。需要 Bash、Git、jq、flock、awk、GNU coreutils 和 C.UTF-8；插件不安装系统依赖。

`cordis.patch.yml` 自动插入以下五个入口，共用 DSH/Cordis 服务和 peers：

| 导出/入口 | 职责 |
|---|---|
| `dsh-mbot` | `mbot` 服务、Bot 登记、配置校验、数据事务和受管理子进程 |
| `dsh-mbot/tools` | 原生 botctl 数据工具；受控主 Session 内使用本轮 lease |
| `dsh-mbot/commands` | 人类 `/mbot` 控制命令与 CommandResult |
| `dsh-mbot/runtime` | Agent 闸门、上下文、Worker、恢复与维护生命周期 |
| `dsh-mbot/ipc` | 本地所有者 CLI 的 profile 私有 Unix 端点 |
| `dsh-mbot/client` | 附着 bare 包根行的 DSH 浏览器 half，Host 不导入它 |
| `mbot` / `botctl` bin | 安装到 profile 的 `node_modules/.bin`；保留独立 CLI |

`dsh.client` 声明客户端注入和 external；`dsh.bundle` 声明 patch 与 Linux/WSL 平台。关闭/卸载通过 Cordis effects 释放注册和监听，等待已转交操作；数据仓库保留。代码更新走 drain、实际旧进程退出与新 Host 恢复，保留原 Session/Inbox/审计；组件开关的 effect 生命周期与代码更新分别验证。

核心重构按 [实施方案](docs/core-refactor-plan.md) 逐条迁移调用链：共享配置、outcome、repo/workspace/board、Host 常规数据命令和部分资料/证明读取已使用 `core/`。HostWriteProxy、统一 ConversationProfile、Node guard/render、Session/Agent/Tool adapter 和 Node 主事务已接入主调用链，历史 reader 已独立冻结；Bash 模型桥与无生产调用者 helper 已退役。代码更新以 drain + 实际 Host 重启为准，跨 ABI 原位升级已删除；统一 journal 的当前生命周期/策略/证明、私有 publication anchor 与冻结历史 reader 已交付，已暂缓的 Bash 写者归属/扫描器保持原边界。

## Host、工具与客户端边界

Host 通过官方 ConfigEditor 保存 profile 配置，操作开始时固定 Bot/目录，volatile 更新不重定向在途操作。Web `init/import` 建立原生工作区与主 Session，保留 provisioning/failed 状态供 repair；基础 headless 缺 Controller 时仅登记数据身份。实例与绑定见 [Bot 登记](docs/bot-instances.md)、[主 Session](docs/main-session.md)。

普通原生工具通过 sandboxPolicy/approval 获得配置数据目录的操作许可；模型不能指定任意宿主目录或命令。受管理主 Session 直接使用本轮 lease，Worker 只持任务派生 token。结构化工具不重入 owner IPC/FIFO，`run/tick/dream` 继续有嵌套防护。服务 argv 不经 shell，取消和卸载等待自己的子进程；凭据与许可在返回 Session 前脱敏。

client 复用 DSH 命令事件和聊天视图，在主 Session 展示独立审计/控制卡片；结果默认不进入模型 role content。开发分支的 Plugins 面板已接通 Bot 实例管理与只读实体诊断，使用 owner-only Typert Remote、ConfigEditor revision 和已有绑定/退役流程；不要求预先存在管理 Session；开发分支已交付数据/Runtime 配置、凭据引用与原主 Session 模型编辑，分别捕获有效值并明确部分成功。注册、订阅、重连、开关/卸载和真实渲染须联合验证，见 [反馈](docs/runtime-feedback.md) 与 [管理面板](docs/management.md)。

Runtime 不可用时 Agent-owned 闸门继续阻止业务执行；关闭先等待写者、Git 审计和消息/reply flush。中断恢复使用原生 writer/closers 与持久证据，未知契约拒绝，见 [恢复](docs/runtime-recovery.md) 与早期 [模块交接归档](docs/archive/runtime-handoff.md)。

额外 conversation 安装独立的 scoped botctl，声明显式域快照的 boot/view 和只投本域候选的 remember；原生工具限制与最终请求校验共同排除私人工具、PTC 和外来上下文。域上下文掩码随 Agent 保留，Runtime 重载刷新工具 handler。当前公开域仍为 reserved，原生模型链路只在内部夹具中验收，详见 [域上下文](docs/conversations.md#原生提示读工具与历史隔离)。

## 回归与安装验收

```bash
npm test
npm run test:install
npm run bench:runtime
```

`npm test` 执行公开类型、核心兼容样本、串行 Host/Runtime 和 Bash 回归；`npm run test:core` 可独立验证配置/outcome 核心与 CLI 桥，普通模型请求用本地 scripted adapter。`test:install` 默认遍历四种模式，也可用 `npm run test:install -- source`（或 `tarball`、`git`、`web-tarball`）单独复跑。它先检查 node/npm/dsh/pnpm 和系统工具，再使用真实 DSH installer，在 `/tmp` 隔离 source、tarball、无开发依赖 Git fixture 与 Web tarball，验证元数据、服务/工具/命令、主 Session、事务/恢复/checkpoint、内部域 v4 只读/v5 候选事务、v6 原生域摘要、独立手动域 compact 的 Git 审计与回复历史证明、域 mailbox 收信去重与公开模型拒绝、全 Bot 睡眠 cutoff/唤醒及未物化预留保持、bin/资源及卸载；不使用真实用户 profile。域摘要安装夹具显式关闭全局 agent-instructions，公开激活仍须解决默认 profile 的每域贡献者配置；私人目录指令当前会被域闸门拒绝。安装、启动或卸载失败时输出对应日志末尾并保留原退出码，完整日志仍留在产物目录。

域模型测试覆盖固定视图、多轮知识更新、Runtime 重载、提交失败恢复、私人 canary、迟到 required context、scope-local 冲突、准备阶段改写、未审计历史、额外工具和审批拒绝。安装矩阵另核对域工具的实际 schema 及私人工具不可见；GUI 继续验证公开 reserved 拒绝路径。

域 Dreaming 使用真实原生 Agent/内部候选桥夹具；可信 Host `ctx.mbotRuntime.dream(agent)` 执行独立模型请求、持锁 helper 写集与消费审计，`/mbot recover` 复用持久计划或结算既有提交。覆盖取消、Runtime 卸载、Git/Host SIGKILL、原生 flush、部分写入、孤立 Git 写者和篡改拒绝；安装矩阵实际调用包内服务并验证幂等。公开域准入、所有者域命令、sleep/wake 仍待接线；活动回合内摘要的 v6/policy 2 来源、恢复与测试范围见 [受管理摘要](docs/managed-compaction.md#活动域回合摘要)。可信 Host `runtime.compact(agent)` 的独立域维护另覆盖原生取消、Git/Host SIGKILL、同 Session 冷恢复、晚到 Inbox、回执修复与来源篡改拒绝。契约见 [独立域 Dreaming](docs/domain-dreaming.md) 和 [手动域摘要](docs/managed-compaction.md#独立域手动维护)。

`bench:runtime` 测量 100/300/1000 轮恢复、Worker 事件与 ignored 快照；`--quick` 供 CI 冒烟。数据及局限见 [Runtime 架构与基准](docs/runtime-architecture.md)。仓库已配置 `.github/workflows/ci.yml`，在 tag push、PR 和手动运行时执行：Node 24.9.0 / 24 各执行串行回归与四种安装模式，安装任务显式准备 DSH `0.2.2-rc.5` 和 pnpm `12.23.0`，失败保留日志。随包镜像见 [ops/ci.yml.example](ops/ci.yml.example)，兼容范围与发布核对见 [发布检查](docs/plugin-standard-review.md)。完整版本 tag 在全部矩阵通过后另行生成 tgz、SHA256SUMS 与版本/commit 清单，保留为 Actions artifact；不会自动发布 npm 或创建 GitHub Release。`npm run test:release` 验证产物身份与拒绝路径。R5 基准暂缓，不纳入本次 CI。

## 浏览器验收

Playwright/Chromium 可安装在 `/tmp`，避免修改工程依赖或用户 profile：

```bash
npm install --prefix /tmp/mbot-browser-tools --cache /tmp/mbot-browser-tools/npm-cache --ignore-scripts --no-audit --no-fund playwright
PLAYWRIGHT_BROWSERS_PATH=/tmp/mbot-browser-tools/browsers /tmp/mbot-browser-tools/node_modules/.bin/playwright install chromium --only-shell
export MBOT_PLAYWRIGHT_MODULE=/tmp/mbot-browser-tools/node_modules/playwright/index.mjs
export PLAYWRIGHT_BROWSERS_PATH=/tmp/mbot-browser-tools/browsers
npm run test:gui
```

| 专项 | 验证内容 |
|---|---|
| `test:gui` | tarball 安装、命令反馈、目录保存、多窗口/刷新/重启、无业务模型调用 |
| `test:gui-management` | 实际 Plugins 面板创建/导入/选择/修复/注销、实体诊断、双窗口、刷新/重启、开关和卸载 |
| `test:gui-config` | agent-browser 驱动 tarball 配置表单、内容版本冲突与草稿保留、有效来源、A/B、断线重连、重启、开关和卸载；设置 `MBOT_AGENT_BROWSER` 和 `AGENT_BROWSER_EXECUTABLE_PATH` 可指定已有 CLI/Chromium |
| `test:gui-runtime` | 主 Session、审计/停止、队列、晚到写者及 Worker 崩溃恢复 |
| `test:gui-conversations` | tarball 安装、域 mailbox 收信/重试、预留拒绝、双窗口、刷新/Host 重启、私人主 Session 续聊 |
| `test:gui-compaction` | 原生摘要、Git checkpoint、刷新和维护闸门 |
| `test:gui-sleep` | tarball 睡眠/唤醒卡片、原生 Inbox、刷新与 Host SIGKILL 后同 Session 续聊；通过 CLI 显式跳过 Dreaming，不调用真实模型 |
| `test:gui-handoff` | 实际 Runtime 模块替换、原主 Session 与故障证明保留 |
| `test:gui-migration` | 隔离旧安装包、只读旧回合迁移及同 Session 后续对话 |

联合恢复入口 `node tests/recovery-combined.mjs` 已覆盖准确 PID/start/boot 退出证明、完整工作树/Git/私有 journal 字节、两 Host 归属、Inbox/配置并发和实体状态。测试只在确切 PID 消失或同出生身份 kernel zombie、现场完全未变后重走公开 recover；生产继续拒绝活或未知写者。真实 Runtime GUI 在恢复前关闭浏览器，之后重开原 Session 核验。

恢复的 `/proc` 全进程核验与 Chromium 测试不得并行；新浏览器沙箱进程可能不可读，不能为验收放宽写者检查。

## 真实模型与历史证据

`npm run test:real-plugin` 验证已安装原生工具 → 候选 → 包内 Dreaming；`npm run test:real-compaction` 单独验收真实 DeepSeek 摘要。早期 headless 闭环脚本为 `tests/real-run.sh`、`real-dream.sh`、`real-schedule.sh`、`real-ops.sh`。按脚本约定使用已授权 key，隔离 DSH_HOME/XDG/数据并删除临时凭据；不打印/提交 key。

真实模型、浏览器、合成基准和连续运行观察分别记录，不互相替代。`0.1` 插件/模型样本与 `0.1.1` 命令反馈验收合并在 [历史档案](docs/archive/0.1-acceptance.md)，其中临时产物路径仅是当时记录，清理后需按脚本复跑。
