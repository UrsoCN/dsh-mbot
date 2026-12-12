# dsh-mbot

DeepSeek Harness 的 Cordis 插件，以 Markdown/Git 管理任务和长期记忆，提供受管理主 Session、Chief/Worker 派活、独立 Dreaming 和可恢复的运行事务。

当前版本 **0.2.0-rc.1**，对应标签 `v0.2.0-rc.1`（2026-11-28）。Bot 实例、主 Session、持久恢复、上下文 checkpoint、自动/手动摘要、sleep/wake 和最小管理面板均已发布。隔离对话域、真实 IM/peer、Worker Bash/文件/PTC 写工具及至少 7 天真实调度观察仍未完成；开发分支已交付的可信 Host outbox 与完整配置编辑见下文。

开发分支已增加 [conversation 身份与来源权限预留](docs/conversations.md)，registry v3 兼容 v1/v2；显式域资料清单可按固定 Git 版本检查。内部域事务已支持隔离资料快照、只读 boot/view、预算/脱敏与 checkpoint 恢复；原生提示和工具已接线，核验最终模型请求及历史来源；新 v5 契约支持本域候选写入、脱敏与原生/Git 审计，保留 v4 只读恢复。可信 Host 可通过 conversationMailbox 向已存在的域原生 Inbox 收信并去重。[独立域 Dreaming](docs/domain-dreaming.md) 已接通可信 Host 的无工具模型请求、持久维护、记忆/报告/checkpoint 同次提交及中断恢复。[活动域回合摘要](docs/managed-compaction.md#活动域回合摘要) 已增加 journal v6/policy 2、发送者来源、摘要复用/退役和单次恢复；[独立域手动 compact](docs/managed-compaction.md#独立域手动维护) 已接通可信 Host、Git 审计与冷恢复；额外域仍保持 `reserved`。全 Bot 睡眠 cutoff 与唤醒前校验已接入；默认多域 Dreaming/compact 串联、公开回合准入与实体激活、实际适配器继续开发。

开发分支正在推进 [核心架构重构](DESIGN.md#核心架构重构)：配置、outcome、repo/workspace/board、Host 常规数据工具及部分资料/证明读取已复用 `core/`。受管回合 `HostWriteProxy`、纯 Node `bin/botctl` 与 `bin/mbot-turn` 的 Node 事务核、guard/render 已接入主调用链；`ConversationProfile` 已接入身份/上下文/工具/维护，Session/Agent/Tool 与独立只读 SDK adapter 已接入业务，headless run/tick/dream 已共用 Node 事务，维护算法与持久阶段已进入核心，必要写入仍使用持锁 Node 桥。transcript 月归档/恢复/GC 已增加 [maintain 维护入口](docs/operations.md#transcript-归档与-git-gc)，持有 Bot/原生维护屏障；冻结 0.1/rc.1/dev 数据的原生 checkpoint/reply/域维护归档与 GC 联合验收已通过。

| 文档 | 内容 |
|---|---|
| [DESIGN](DESIGN.md) | 当前架构、能力边界和后续规划大纲 |
| [TODO](TODO.md) | 未完成的执行事项与验收出口 |
| [PLUGIN](PLUGIN.md) | 插件结构、安装、兼容与验证 |
| [RELEASE_NOTE](RELEASE_NOTE.md) | 按版本归并的交付与验证记录 |
| [模块文档](docs/README.md) | 数据、Runtime、恢复和运维的详细契约 |
| [AGENTS](AGENTS.md) | 框架维护约定 |

开发分支已通过 IssueQ 独立 QA 和确切候选 CI 交付历史 reader 隔离与 drain/真实进程重启交接，以及两层独立的受维护 Host 补丁：原生暂停、无消息 wake、每 Session 贡献者隔离见 [Host 原语](docs/host-primitives.md)，加载前安装 undici 8.14.1 Web APIs 见 [安全安装](docs/host-security-install.md)。两层组合产物及 Polaris ARM64 验收仍待完成。 [Telegram/QQ 外部消费补丁](docs/im-platform-contracts.md) 已验证固定包与真实本地 SDK 生命周期；生产账户绑定和公开域准入仍待接齐。开发分支的 [统一 journal](docs/unified-journal.md)、[可信 Host outbox](docs/outbox.md)、完整 P2 编辑与 [联合恢复验收](docs/runtime-recovery.md) 已经独立 QA 和确切候选完整 CI 交付；本地适配器验收不代表真实 IM 部署。

## 安装

支持 Linux/WSL 本地环境，Node.js 24.9+；当前实测 DSH `0.2.2-rc.5`。`dsh plugin` 需要 PATH 中有 pnpm（CI 固定 `12.23.0`）；通过 npm 安装 DSH 时需另行安装 pnpm，见 [安装依赖](PLUGIN.md#安装与资源)。还需要 Bash 4.3+、Git、jq、flock、awk、GNU coreutils 和 C.UTF-8，先配置 Git 姓名/邮箱。

```bash
# 源码目录安装
npm ci --ignore-scripts
dsh plugin --profile web add "$PWD"

# 或安装完整包
npm pack --pack-destination /tmp
dsh plugin --profile web add /tmp/dsh-mbot-0.2.0-rc.1.tgz
```

也可按远端可见的版本安装 `github:UrsoCN/dsh-mbot#v0.2.0-rc.1`。包包含 JS/类型、双 CLI、模板与运行资源，无安装时构建。卸载使用 `dsh plugin --profile web remove dsh-mbot`，独立数据仓库保留；安装不修改全局 PATH、不初始化数据或部署 cron。详情见 [PLUGIN](PLUGIN.md)。

## 创建 Bot 并对话

安装后在 DSH 聊天框执行：

```text
/mbot init /tmp/mbot-demo
/mbot list
/mbot overview
```

Web profile 的 `init` 创建独立 Git 数据、登记 Bot 和原生 DSH 工作区、绑定并打开受管理主 Session。创建不调用模型，命令结果保存在发起会话的卡片中；直接在主 Session 发消息才开始业务回合。已有数据使用 `/mbot import <目录>`，绑定失败使用 `/mbot repair <Bot>`，打开已有会话使用 `/mbot open <Bot>`。

每个 Bot 有稳定身份、独立数据和一个默认私人主 Session，多窗口共用。`chief`、`coder` 是实例内角色。基础 headless profile 缺少 Controller 时只登记数据身份；独立 `mbot init` 只初始化 Git 数据。详见 [实例登记](docs/bot-instances.md) 与 [主 Session](docs/main-session.md)。

## 命令与数据工具

| 入口 | 常用操作 |
|---|---|
| `/mbot` 人类控制 | `init/import/list/select/open/repair/remove/removed`；`status/runtime/stop/recover`；`compact/sleep/wake/overview`；`lint/board/run/tick/archive/dream/pause/resume` |
| 原生 `botctl` 模型工具 | `boot/status/lint`、`board_show/add/set`、`task_show/result`、`remember`；Chief 另有 `worker_spawn/wait/message/stop` |
| `botctl -C <数据目录>` | 独立数据操作，任务/结果/候选通过受控事务修改 |
| `botctl --profile …` | 连接已运行 Host 的 `talk/receipt/runtime/stop/bots/recover/remove/removed/compact/sleep/wake/overview` |
| `mbot -C <数据目录>` | 独立 headless 的 `run/tick/dream` 和数据管理；每次运行新建会话 |

模型工具固定使用 Host 选择或本轮绑定的数据目录，权限由原生 sandbox/approval 和数据许可共同检查。主 Session 的原生 Worker 默认开启，仅支持 scoped `botctl`，最多并行两个、深度 1；Bash/文件/PTC 写工具仍在规划。独立 headless Worker 沿用已有 grants 契约，详见 [原生 Worker](docs/native-workers.md) 与 [headless 工作流](docs/headless.md)。

```bash
./bin/mbot init /tmp/mbot-cli-demo
./bin/botctl -C /tmp/mbot-cli-demo board add "整理 README" --owner coder
./bin/botctl -C /tmp/mbot-cli-demo board set 001 doing
./bin/botctl -C /tmp/mbot-cli-demo board set 001 done
./bin/botctl -C /tmp/mbot-cli-demo remember "周报使用中文" --as chief --task 001
./bin/botctl -C /tmp/mbot-cli-demo remember --kind insight --before "旧假设" --evidence "实测依据 [seq 12]" --after "新判据" --salience 4 --topic demo --as chief
./bin/botctl -C /tmp/mbot-cli-demo lint
```

任务 ID 包括归档且不复用，`blocked` 必须附原因。人类数据操作形成 `human` 提交；运行内工具持当前 lease，由 Host 统一验收和提交。控制结果默认不进入模型 role content。

## 配置与管理面板

开发分支的 DSH Plugins → MBot 面板已支持创建、导入、选择、打开、修复和注销，并自动诊断数据目录与缺失/归档的原生实体。每个 Bot 可通过“编辑配置”修改预算、超时和 headless 配置，显示保存值、有效值与来源；内容版本校验拒绝过期面板覆盖，后台刷新保留草稿。操作携带登记修订号，失败保留已创建的数据和身份，双窗口不会互相导航。`/mbot overview` 或 `botctl overview --profile web` 提供运行状态与只读 `effectiveConfig`，凭据只返回引用或掩码。开发分支已支持 Runtime 编辑、凭据引用与原主 Session 模型选择；各层保存捕获有效值并显示部分成功，真实 Chromium 已覆盖双窗口冲突、重连、重启、A/B 切换和卸载。见 [管理面板](docs/management.md) 和 [只读配置视图](docs/sleep-wake.md)。

Host 操作按显式 Bot → 调用 Session 的持久绑定 → profile 当前选择 → 旧 `workspace` 路由，在途操作固定原身份。配置保存走官方 ConfigEditor；升级保留角色、记忆、历史及旧 Session 归属。

独立 CLI 的目录优先级为 `-C` → `MBOT_WS` → XDG 用户配置 → `~/.mbot-ws`。长期使用可执行 `bash install.sh --workspace ~/.mbot-ws`，安装入口到 `~/.local/bin`。`.mbot/config` 使用静态 `KEY=value`，不执行 shell/插值，环境优先；独立 CLI 不读取 DSH profile YAML。

主 Session 的 [上下文预算](docs/context-budgeting.md) 可通过 DSH 官方插件配置将 `mbot-runtime.contextBudget.mode` 设为 `shadow` 或 `active`（默认 `off`）。`/mbot overview` 显示五桶 token、缓存命中率、计划节省量、回本估算与计划状态；受保护历史阻止达到低水位时明确提示原因分解，并按 `minBatchTokens` 与 `maxPaybackTurns`（默认 8）自动攒批并跳过负收益折叠。工作集目标跳过定时提醒 JSON，决策只取最终答复的完整结论并保留原生 `seq`。

| 数据配置 | 默认值 |
|---|---:|
| `MBOT_MEMORY_MAX_LINES` / `MBOT_MEMORY_MAX_CHARS` | 150 / 3000 |
| `MBOT_SOUL_MAX_CHARS` / `MBOT_WIKI_MAX_LINES` / `MBOT_BOARD_MAX_LINES` | 5000 / 200 / 80 |
| `MBOT_TIMEOUT` / `MBOT_DREAM_MAX_BYTES` | 300 秒 / 64000 字节 |
| `MBOT_DSH` / `MBOT_GRANTS` | dsh / 空 |
| `MBOT_PUSH_AFTER_DREAM` / `MBOT_PUSH_TIMEOUT` | 0（关闭）/ 30 秒 |
| `MBOT_HEADLESS_SANDBOX` | `workspace-write`（可选 `read-only` / `danger-full-access`） |

API Key 可通过 DSH Web Models 页保存至 `$DSH_HOME/.credentials.yaml`（headless overlay `patches/dream.yml` 与 `patches/run.yml` 已启用 `credentials`），或放于被忽略的 `DSH_HOME/.env`（默认 `~/.dsh/.env`）/启动环境，不放 crontab 或命令参数。GUI 账号登录仍不代替 headless 的 API Key 配置。

## 运行、维护与恢复

主 Session 每轮在模型提示组装前取得 lease，固定人格/记忆与来源快照；前台工具和 Worker 静止后，Host 执行 guard、脱敏审计、Git 提交及原生 Session flush。聊天区卡片显示验收结果；`/mbot runtime` 查询状态，`/mbot stop` 停止捕获回合、保留后续 Inbox 并等待收尾。干净用户停止保留原故障计数，违规/执行错误仍计失败。

`/compact`、`/mbot compact` 与 `botctl compact` 经过统一维护屏障、Bot 数据锁和持久 journal。`/mbot sleep` 执行 cutoff → 独立 Dreaming → 可选 compact/checkpoint → 持久睡眠；睡眠继续收信并跨重启保留，`/mbot wake` 使用原主 Session。详见 [摘要](docs/managed-compaction.md)、[sleep/wake](docs/sleep-wake.md)。

中断后使用 `/mbot recover [Bot]` 或 `botctl recover --profile web --bot <稳定ID>`。恢复核验原生写者、工作树外私有快照、PID/`boot_id`、Git 和 journal，不调用模型或自动 resume；检查结果后显式恢复运行。当前覆盖已支持的前台契约、scoped Worker v3 和维护中断；未知写者、非只读旧契约及缺失原生日志仍拒绝。独立 `mbot -C <目录> recover` 仅处理 `data-subprocesses`，详见 [恢复边界](docs/runtime-recovery.md)。

所有者本地终端可向同一主 Session 投递并查回已审计回答：

```bash
botctl bots --profile web
botctl talk --profile web --bot <Bot-ID> --request-id manual-001 --text '整理今天的任务'
botctl receipt --profile web --bot <Bot-ID> --request-id manual-001 --wait
```

同 ID 重试复用原消息；断连只结束等待。`confirmed/ended` 与 Git 事务成功是不同状态，回复查询联合核验原生/Git/journal。详见 [本地 IPC](docs/host-ipc.md) 和 [请求结果](docs/request-replies.md)。可信 Host 可通过 [outbox](docs/outbox.md) 绑定已审计回复的路线，查询 claimed/uncertain/delivered/acked 并显式重试；每次操作重验原生/Git/journal。真实 IM 绑定与独立 Bot 通信继续待办。

注销使用 `/mbot remove <Bot>`，`/mbot removed` 查看退役身份。注销保留数据、日志、Inbox 和恢复证据，旧 Session 继续受闸门保护；重新 import 同一目录创建新身份。旧只读回合可先用 `botctl -C <目录> migrate-readonly --check` 核验，见 [Bot 退役](docs/bot-removal.md) 与 [旧回合迁移归档](docs/archive/legacy-migration.md)。

## Dreaming、调度与运维

工作 Bot 只读长期记忆，`remember` 追加候选；独立 Dreaming 整理 MEMORY/wiki，按完整行预算续读，失败回滚记忆且不推进进度。成功报告与记忆同一次提交，可用 `git revert` 回滚，详见 [记忆模块](docs/memory.md)。

独立 `run/tick` 由 Chief 先写任务再派 fresh Worker，`tick` 优先 doing、空闲不调模型，`archive` 原样归档 done。`MBOT_GRANTS` 只对 run/tick 授予物理绝对目录，Dreaming 不继承；外部项目提交/合并由人类处理，详见 [headless 工作流](docs/headless.md)。

[cron 示例](cron/mbot.crontab.example) 每两小时 tick，03:17 归档成功后 dream；框架不自动部署。备份默认关闭，开启后只推既有 upstream。`ops/recover.sh` 做 clone 冷启动，`ops/observe.sh` 由人类记录预算、报告与异常。**至少 7 天连续观察尚未完成**，见 [运维模块](docs/operations.md)。

## 验证与维护

```bash
npm test
npm run test:install
npm run bench:runtime
```

默认回归使用隔离数据与本地 scripted adapter，Host/Runtime 文件串行执行；安装覆盖源码链接、tarball、Git fixture 与 Web tarball。仓库 CI 在 Node 24.9.0 和 24 系列分别执行回归与安装矩阵，DSH 固定为 0.2.2-rc.5。 CI 由 tag push、PR 或手动运行触发，完整版本 tag 在矩阵通过后生成包与校验和供发布核对。真实模型、GUI 和长跑按需另验，不能由类型/schema 检查替代。浏览器与恢复的全进程核验不要并行，复跑命令及环境见 [PLUGIN](PLUGIN.md)。

规划新增和范围调整先更新 [DESIGN](DESIGN.md)，可执行事项列入 [TODO](TODO.md)，交付后归入 [RELEASE_NOTE](RELEASE_NOTE.md)。模块契约见 [文档索引](docs/README.md)，早期验收合并保存在 [历史档案](docs/archive/0.1-acceptance.md)。

## 许可证

[MIT](LICENSE)
