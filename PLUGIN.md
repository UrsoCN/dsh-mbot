# Cordis 插件集成与验证

当前版本 `dsh-mbot@0.2.1`（2026-12-20，适配 DSH `0.3.0-rc.2`），支持 Linux/WSL、Node `^24.22.3 || >=26.13.1`，实测 DSH `0.3.0-rc.2`。本文件维护插件安装、公开入口、生命周期和验证方式；用户操作见 [README](README.md)，架构/规划见 [DESIGN](DESIGN.md)，版本记录见 [RELEASE_NOTE](RELEASE_NOTE.md)。

2026-12-17 [SDK/安全核验矩阵](docs/verification/sdk-compatibility.md) 记录插件已升级至 DSH `0.3.0-rc.2`（`engines.dsh: 0.3.0-rc.2`、`engines.node: ^24.22.3 || >=26.13.1`，并新增 `@deepseek-ai/dsh-session-store` peer）。DSH `0.3.0-rc.2` 的 `@deepseek-ai/dsh-http-proxy` 仍固定 `undici@8.12.4`（仍低于 `8.14.1` 修复要求），且上游仍未提供原生暂停 / 无消息 cold wake / 每 Session `agent-instructions` 排除；现有受维护的 [Host 安全安装层](docs/patches/host-security-install.md) 与 [Host 原语补丁](docs/patches/host-primitives.md) 仍只针对历史 `0.2.2-rc.5` 基线验收，尚未移植至 `0.3.0-rc.2`（列于 [TODO](TODO.md)），普通单所有者主 Session 使用官方 `0.3.0-rc.2` 无需这些补丁。

## 安装与资源

`dsh plugin` 调用 pnpm；npm 安装的 DSH 不会自动提供它。首次准备命令行安装环境可运行以下命令；已有 DSH 时只补缺失的 pnpm，并确认两者都在 PATH 中：

```bash
npm install --global --ignore-scripts @deepseek-ai/dsh@0.3.0-rc.2 pnpm@12.23.0
```

```bash
npm ci --ignore-scripts
dsh plugin --profile web add "$PWD"

# 或使用发布包
npm pack --pack-destination /tmp
dsh plugin --profile web add /tmp/dsh-mbot-0.2.1.tgz
```

`web` 可替换为目标 profile；也可安装远端可见 tag/commit。安装不运行 build/prepare，共享 `core/`、Host ESM、公开 `.d.ts`、lazy-CJS client、纯 Node 双 CLI、`lib/` 薄桥、模板、prompts/patches、ops/cron/locale、skills 与 `docs/` 随包分发。需要 Bash 4.3+、Git、jq、flock、awk、GNU coreutils 和 C.UTF-8；插件不安装系统依赖。

`cordis.patch.yml` 自动插入以下五个入口，共用 DSH/Cordis 服务和 peers：

| 导出/入口 | 职责 |
|---|---|
| `dsh-mbot` | `mbot` 服务、Bot 登记、配置校验、数据事务、`HostWriteProxy` 与受管理子进程 |
| `dsh-mbot/tools` | 原生 botctl 数据工具；受控主 Session 内使用本轮 lease |
| `dsh-mbot/commands` | 人类 `/mbot` 控制命令（含 `maintain`、`compact`、`sleep`、`wake`、`overview`）与 CommandResult |
| `dsh-mbot/runtime` | Agent 闸门、上下文/预算/摘要、Worker、`replyOutbox`、恢复与维护生命周期 |
| `dsh-mbot/ipc` | 本地所有者 CLI 的 profile 私有 Unix 端点 |
| `dsh-mbot/client` | 附着 bare 包根行的 DSH 浏览器 half，Host 不导入它 |
| `mbot` / `botctl` bin | 安装到 profile 的 `node_modules/.bin`；保留独立纯 Node CLI |

`dsh.client` 声明客户端注入和 external；`dsh.bundle` 声明 patch 与 Linux/WSL 平台。关闭/卸载通过 Cordis effects 释放注册和监听，等待已转交操作；数据仓库保留。代码更新走 drain、实际旧进程退出与新 Host 恢复，保留原 Session/Inbox/审计；跨 ABI 原位热重载已删除，组件开关的 effect 生命周期与代码更新分别验证。

核心重构 Phase 0–4 已完成并归档至 [核心架构重构方案](docs/archive/core-refactor-plan.md)：无 DSH/Cordis 依赖的共享核心位于 `core/`，宿主行为收口至 `plugin/dsh-adapter/`，统一持久 journal（`mbot-journal` v1）与冻结历史 reader（`core/history/`、`plugin/history/`）已交付；已暂缓的 Bash 写者归属与全进程扫描器清理保持原边界。

## Host、工具与客户端边界

Host 通过官方 ConfigEditor 保存 profile 配置，操作开始时固定 Bot/目录，volatile 更新不重定向在途操作。Web `init/import` 建立原生工作区与主 Session，保留 provisioning/failed 状态供 repair，`resolveBinding` 区分缺失/损坏并自动补挂陈旧 `workspaceRegistry` 成员缓存；基础 headless 缺 Controller 时仅登记数据身份。实例与绑定见 [Bot 登记](docs/sessions/bot-instances.md)、[主 Session](docs/sessions/main-session.md)。

普通原生工具通过 sandboxPolicy/approval 获得配置数据目录的操作许可；模型不能指定任意宿主目录或命令。受管理主 Session 直接使用本轮 lease（经 `HostWriteProxy`），Worker 只持任务派生 token。所有者私人主 Session 的前台工具涵盖受控工作区/受限 `this_session` `schedule_*`、本地工作区工具及只读 DSH 工具（含 `skill`、`session_event_read`）；结构化工具不重入 owner IPC/FIFO，`run/tick/dream` 继续有嵌套防护。服务 argv 不经 shell，取消和卸载等待通过 `requireManagedExit` 确认的子进程；凭据与许可在返回 Session 前脱敏。

client 复用 DSH 命令事件和聊天视图，在主 Session 展示独立审计/控制卡片；结果默认不进入模型 role content。Plugins → MBot 面板已交付完整 Bot 实例管理、只读实体诊断，以及数据（`config-v1`）/Runtime（`runtime-v1`）/原主 Session 模型（`model-v1`）CAS 编辑与凭据引用/掩码投影，使用 owner-only Typert Remote、ConfigEditor revision 与已有绑定/退役屏障，不要求预先存在管理 Session。注册、订阅、重连、开关/卸载和真实渲染须联合验证，见 [反馈](docs/runtime/runtime-feedback.md) 与 [管理面板](docs/sessions/management.md)。

Runtime 不可用时 Agent-owned 闸门继续阻止业务执行；关闭先等待写者、Git 审计和消息/reply flush。中断恢复使用原生 writer/closers、统一 journal 与持久证据，未知契约拒绝，见 [恢复](docs/runtime/runtime-recovery.md) 与 [跨 ABI 交接归档](docs/archive/runtime-handoff.md)。

额外 conversation 安装独立的 scoped botctl，声明显式域快照的 boot/view 和只投本域候选的 remember（保持严格 `action,text` 契约）；原生工具限制与最终请求校验共同排除私人工具、PTC 和外来上下文。域上下文掩码随 Agent 保留，Runtime 重载刷新工具 handler。当前公开域仍为 `reserved`，原生模型链路只在内部夹具中验收，详见 [域上下文](docs/sessions/conversations.md#原生提示读工具与历史隔离)。

## 回归与安装验收

```bash
npm test
npm run test:install
npm run bench:runtime
```

| 脚本 | 验证范围 |
|---|---|
| `npm test` | `check:types` + 串行 `core` / `outbox` / `plugin` / `runtime` / `release-package` / `im-platform` + `bash tests/run.sh` |
| `npm run test:install` | 隔离 `/tmp` 的 `source`、`tarball`、`git`、`web-tarball` 四类安装、运行与卸载（支持 `-- <mode>` 单独复跑） |
| `npm run test:recovery-combined` | `/proc` 退出证据、统一 journal、两 Host IPC、并发配置/Inbox 与真实 Web Controller 实体联合恢复 |
| `npm run test:sdk-compat -- --dsh <path>` | 独立安装的官方或受维护 Host 的 SDK/undici/原生生命周期矩阵核验 |
| `npm run test:im-platform` | 构建并验证固定 `dsh-im` / `qq-sdk` 外部消费与本地真实 SDK drain 生命周期 |
| `npm run test:hermes` | `ops/hermes-import.py` 与 `credentialPolicyVersion: 3` 合成/安全回归 |
| `npm run test:release` | `ops/release-package.mjs` 产物身份、版本/tag/脏树/私有文件拒绝与 checksum 验证 |
| `npm run bench:runtime` | 100/300/1000 轮恢复、Worker 事件与 ignored 快照合成基准（`--quick` 冒烟） |

`test:install` 使用真实 DSH installer，验证元数据、服务/工具/命令、主 Session、统一 journal/恢复/checkpoint、预算化上下文、内部域 v4/v5/v6 与独立手动域 compact、域 mailbox 收信去重与公开模型拒绝、全 Bot 睡眠 cutoff/唤醒及未物化预留保持、bin/skills/资源及卸载；不使用真实用户 profile。域摘要安装夹具显式关闭全局 `agent-instructions`，公开激活仍需依赖组合后的受维护 Host 或上游每域排除能力。安装、启动或卸载失败时输出对应日志末尾并保留原退出码。

仓库已配置 `.github/workflows/ci.yml`（随包镜像见 [ops/ci.yml.example](ops/ci.yml.example)），在 tag push、PR 和手动运行时在 Node 24.22.3 / 24 上各执行串行回归与四种安装模式（显式安装 DSH `0.3.0-rc.2` 和 pnpm `12.23.0`）。完整版本 tag（`refs/tags/v*`）在全部矩阵通过后运行 `release-artifact` 生成 `tgz`、`SHA256SUMS` 与 `release.json`（保留 30 天，不自动发布 npm 或创建 GitHub Release）。兼容与发布流程见 [发布检查](docs/verification/plugin-standard-review.md)。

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
| `test:gui-config` | agent-browser 驱动 tarball 数据/Runtime/模型配置表单、内容 CAS 冲突与草稿保留、有效来源、五次审计对话与原生冷日志、A/B、断线重连、冷重启、开关和卸载；可用 `MBOT_AGENT_BROWSER` / `AGENT_BROWSER_EXECUTABLE_PATH` 指定已有工具 |
| `test:gui-runtime` | 主 Session、审计/停止、预算 overview 卡片、队列、晚到写者及浏览器退出后的 Host/Worker 崩溃恢复 |
| `test:gui-conversations` | tarball 安装、域 mailbox 收信/重试、预留拒绝、双窗口、刷新/Host 重启、私人主 Session 续聊 |
| `test:gui-compaction` | 原生摘要、Git checkpoint、刷新和维护闸门 |
| `test:gui-sleep` | tarball 睡眠/唤醒与维护卡片、原生 Inbox、刷新与 Host SIGKILL 后同 Session 续聊（跳过 Dreaming，无真实模型） |
| `test:gui-handoff` | 实际 Runtime 模块替换、原主 Session 与故障证明保留 |
| `test:gui-migration` | 隔离旧安装包、只读旧回合迁移及同 Session 后续对话 |

恢复的 `/proc` 全进程核验与 Chromium 测试不得并行；新浏览器沙箱进程可能不可读，不能为验收放宽写者检查。

## 真实模型与验证证据

`npm run test:real-plugin` 验证已安装原生工具 → 候选 → 包内 Dreaming；`npm run test:real-compaction` 单独验收真实 DeepSeek 摘要。早期 headless 闭环脚本为 `tests/real-run.sh`、`real-dream.sh`、`real-schedule.sh`、`real-ops.sh`。按脚本约定使用已授权 key，隔离 `DSH_HOME`/`XDG`/数据并删除临时凭据；不打印或提交 key。

真实模型、浏览器、合成基准和连续运行观察分别记录，不互相替代。`0.2` 开发周期与 IssueQ 阶段验收汇总见 [0.2 阶段验收](docs/verification/0.2-acceptance.md) 及 [验证索引](docs/verification/README.md)；早期 `0.1 / 0.1.1` 验收归档于 [0.1 历史档案](docs/archive/0.1-acceptance.md)。
