# TODO 的 IssueQ 执行队列（历史归档）

> **状态：历史执行快照（2026-12-07）**。本文件记录 2026-12-07 批次通过本地 IssueQ 并行推进任务时的划分与依赖关系；其中 `sdk-compat`、`core-handoff`、`host-primitives`、`host-security`、`im-platform-contracts`、`unified-journal`、`outbox`、`p2-config`、`p2-gui`、`recovery-proc` 等均已通过独立 QA 与候选 CI 合入开发分支，详见 [0.2 阶段验收](../verification/0.2-acceptance.md#2-issueq-独立-qa-与确切候选-ci-交付汇总2026-12-07)。当前未完成事项以根 [TODO](../../TODO.md) 为准。

2026-12-07 按维护授权使用本地 `/home/u/code/open_source/IssueQ` 的并行执行能力推进 TODO。R5 的持续观察、性能、调度与结构标记验收全部暂缓至稳定发布后；Bash SDK 已知缺口和依赖它的扫描器清理继续暂缓。

IssueQ 状态、原始日志、隔离 worktree 与验收报告保存在被忽略的 `.issueq/`。实现及审核后的交付进入本仓库提交；持久队列状态不入包。此表记录执行划分，不证明功能已经交付；当前未完成事项仍以 [TODO](../../TODO.md) 为准。

| Task ID | 范围 | 前置条件 |
|---|---|---|
| `core-handoff` | journal/冻结 reader、drain 与 Host 重启交接 | 先核验旧执行路径与暂缓边界 |
| `unified-journal` | 当前 turn/Worker/域/维护的统一生命周期契约 | `core-handoff`；完整写入路径和升级门禁，未满足时保留待办 |
| `p2-config` | 配置内容 CAS、管理表单与凭据引用 | 现有管理服务与配置事务 |
| `sdk-compat` | undici 修复、实际 Host/SDK/Node 兼容与原生域生命周期 | 官方公开 API 和隔离安装 |
| `host-primitives` | 显式受维护 Host 补丁：暂停、无消息 cold wake 与每域贡献者隔离 | `sdk-compat` 的精确缺口证据；实际宿主类型/export/安装验收 |
| `host-security` | 实际 Host 的修复依赖与兼容安装准备 | `sdk-compat` 的官方漏洞/版本/Node 证据 |
| `recovery-proc` | `/proc` 间歇拒绝、Writer 与实体联合恢复验收 | `core-handoff` |
| `domain-lifecycle` | 默认逐域 Dreaming/compact、sleep/wake 与联合恢复 | `core-handoff`、`sdk-compat`、`host-primitives`、`unified-journal` |
| `domain-admission` | 公开隔离域完整准入与实体激活 | `domain-lifecycle`、`host-primitives`、`unified-journal` |
| `outbox` | 已验证路线的持久 outbox、ack 与不确定投递 | `core-handoff`；私人回复可独立推进，域回复仍受域准入限制 |
| `peer` | 独立 Bot 的异步信封、权限、关联与 TTL | `outbox` |
| `worker-extension` | 可证明的 Worker grants/生命周期与 compaction | `sdk-compat`、`core-handoff`、`unified-journal`；Bash 缺口仍暂缓 |
| `extended-recovery` | 已支持 Writer 的扩展恢复与历史迁移 | `worker-extension` |
| `p2-gui` | 真实 Chromium 编辑、重启、A/B、重连与卸载 | `p2-config` |
| `im-adapter` | 实际 IM 来源、附件、路由与回复 | `outbox`、`im-platform-contracts`；polaris 的实际平台/账号 |
| `im-platform-contracts` | dsh-im Telegram/QQ 的显式外部消费与校验回复契约 | 固定公开插件源码；平台实际可验证能力与隔离验收 |
| `real-bots` | “源/u”历史恢复与共享消息门面 | 实际数据目录及对应适配器 |
| `polaris-migration` | 经授权的远端 Hermes 身份/历史转换与私有评测准备 | 原备份只读核验；实际部署由主代理统一执行 |
| `memory-eval` | 50–100 条私有记忆评测 | 经授权的私有记忆来源 |
| `release-candidate` | 交付范围、版本候选、回归/安装/pack | 对应实现验收；发布动作另核对授权 |

已交付阶段：`sdk-compat` 经独立 QA 修正文档后，以 `e93a9da` 通过确切候选 CI 并由 IssueQ 的 delivery receipt 交付至本地集成分支，再快进合入 `dev`。实际 Host 修复、贡献者隔离、暂停/cold wake 和域开放仍待后续任务完成。原生矩阵、固定证据与范围见 [SDK 核验](../verification/sdk-compatibility.md)。

执行命令使用本地已构建的 CLI（本地 SQLite 构建使用 Node 22）：

```bash
node /home/u/code/open_source/IssueQ/packages/cli/dist/bin.js --cwd "$PWD" status --json
node /home/u/code/open_source/IssueQ/packages/cli/dist/bin.js --cwd "$PWD" task list --json
```

Worker 只在自己的 IssueQ worktree 修改、验证和提交。任务依赖通过 action DAG 声明，主代理核验具体产出后再推进下游。缺少上游公开 API 或真实数据的事项保留待办，不把能力探测、合成夹具或文档计划记成完整交付。

所有原生 Host/Runtime、全进程恢复检查、安装和 Chromium 验证共用 `.issueq/validation.lock` 串行执行；不能并发启动浏览器与 `/proc` 恢复检查。类型与纯核心检查可独立执行。活/未知写者、缺失原生日志、未结算 journal 和未知修改仍沿用原拒绝边界。
