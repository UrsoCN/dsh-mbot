# TODO

以 `0.2.0-rc.1` 为当前基线（2026-11-28）。本文件只保留未完成的执行事项；架构、路线依赖和远期大纲以 [DESIGN](DESIGN.md) 为准，已交付事项见 [RELEASE_NOTE](RELEASE_NOTE.md)。R1–R4 及 R5 首批热点优化已移出待办。

## 核心重构：调用链迁移与验收

共享配置、outcome、repo/workspace/board、部分资料读取、证明核验、`bin/mbot-turn` 回合/恢复事务（`core/transaction/{turn-engine,guard,render}.js`）、受管回合 `HostWriteProxy`（含运行内代理端口 `turn-proxy.sock`）以及纯 Node `bin/botctl` 已进入生产调用链；其他私人/域维护事务桥与部分 SDK 编排仍在旧路径。模块文件存在或原型测试通过不代表迁移完成。剩余事项：

- [ ] 吸收其余 `bin/turn-*.mjs` helper，并清理无生产调用者的兼容入口；无生产调用者的 snapshot/reply/state/actor/receipt/runtime-recovery helper 已删除，测试/benchmark 直调核心/Host 证明接口；`bin/mbot-maintenance` 已为 Node，维护协议/文件核验已复用核心，旧 permit Shell 已删除；完成全部写者归属、撤销/drain 和旧现场恢复验收后删除 `bin/turn-writers.mjs`。双 CLI 与 headless init/run/tick/dream 已为 Node，旧 Shell 模型事务及 shell-permit 已下线。
- [ ] 在已接线的 `ConversationProfile` 身份/上下文 schema/工具模式/维护身份与共享知识读取、统一工具注册/审批/执行生命周期基础上，在共享固定提示段/turn 元数据投影上继续合流原生上下文编排和 Dreaming/compaction 平行实现；描述符接线不等于统一管道交付。
- [ ] 按实际宿主行为迁移 Session/Agent/Tool adapter 调用者，删除无用转发；`tools` 已接入原生定义/审批，`sessions/agents` 已接入主实体创建/只读检查、恢复 resolve 与 Inbox 回存；维护模型流已复用官方 BlockAssembler 收集器，原生 Worker 修复/冷注销写句柄已接入 adapter；继续收口独立只读 SDK reader 并完成 adapter 调用链审计。
- [ ] 在旧执行路径完全下线后收敛统一 journal，隔离冻结 v1–v6 reader，并完成 drain → 重启恢复验收后撤除 ABI 升级分支；宿主文案断言须等上游完整来源语义。
- [ ] 从历史版本生成并冻结真实 0.1/rc.1/dev 数据仓库，覆盖“读取 → 对话提交 → Dreaming → 中断恢复”；当前 Golden builder 只覆盖合成布局与部分行为。
- [ ] 将 transcript 月归档/`git gc` 接入正式维护入口，补归档中断恢复与历史 checkpoint/reply/域维护联合验收；当前为核心接口，不能标作已交付运维功能。

## R5：持续运行与性能 -- 等待稳定发布后考虑集中测试验证

- [ ] 在真实隔离 Bot 连续观察至少 7 天，逐日人工核对预算、nightly 提交/报告、异常和恢复，并保存 `wiki/ops-log.md`；按 [运维验收](docs/operations.md#长期观察验收) 结算。
- [ ] 验证持续收信下维护准入的公平性，并设计/验收活动回合后的 sleep 调度；当前 sleep 遇活动回合返回 busy，先 stop/等待收尾。
- [ ] 用 `bench:runtime` 补数万轮历史、大 Worker 事件量、数百 MiB ignored 日志的数据与恢复耗时/峰值内存/子进程次数，按测量结果选择冷日志归档或受保护 checkpoint 锚点。
- [ ] 在 Node 事务核稳定后评估缩锁和纯对话审计分层，验证写集/回滚隔离与单次结算，见 [性能规划](DESIGN.md#性能与事务演进)。
- [ ] 设计版本化 Markdown 结构标记与记忆/看板分级归档，验证旧模板导入、格式变化和预算临界值。

## P1：对话域、消息与写者扩展（核心迁移后）

- [ ] 在 [原生域上下文](docs/conversations.md#原生提示读工具与历史隔离) 基础上接通域信封的公开回合准入及实体激活；复用 conversationMailbox 和域回复证明，为实际 DSH profile 的 agent-instructions 等前置贡献者提供每域隔离配置（当前内部安装夹具显式关闭该全局贡献者），将当前内部模型夹具改为公开完整流程，覆盖不同用户/群/线程、跨域拒绝、重载与中断；与域维护一起验收后才开放 reserved 闸门。
- [ ] 在已实现的 [域摘要与独立手动维护](docs/managed-compaction.md#独立域手动维护) 及 [全 Bot cutoff/唤醒基础](docs/sleep-wake.md#多对话-cutoff-与唤醒基础) 上接通默认多域 sleep 的 Dreaming/compact 阶段串联、所有者域维护命令与联合恢复；复用 [域 Dreaming 维护服务](docs/domain-dreaming.md)，接齐原生暂停/唤醒以避免睡眠收信生成未审计拒绝回合或依赖下一条输入驱动。固定 SDK 和候选均缺独立唤醒已有 Inbox 的公开入口，先补 [原生生命周期依赖](docs/sleep-wake.md#原生生命周期依赖)，再验证 cutoff、记忆更新、原 Session 唤醒及各阶段崩溃，完整验收后才开放额外域。
- [ ] 接入真实 IM 适配器：所有者专用私聊可绑定主 Session，群/其他用户隔离；验证 QQ `@alias`、附件/路由恢复和回复不串域。
- [ ] 实现按已验证 replyRoute 的 outbox、ack 与投递不确定状态；覆盖 IM 重试、断连和提交前/后崩溃。
- [ ] 接入独立 Bot 的异步 peer 信封、目标权限、correlation/causation 与 hops/TTL；验证 A/B 互相请求不持锁等待。
- [ ] 扩展原生 Worker 的结构化目录 grants 与 Bash/文件/PTC 生命周期；覆盖并发写入、取消、晚到写者，并定义扩展版本恢复契约和 Worker compaction。
- [ ] 在对应写者契约接齐后扩展后台/IPC、非只读旧契约及日志/原所有者丢失的迁移与恢复；保留未知现场拒绝路径。
- [ ] 补两 Host writer-held/端点交接、过期 Worker 回写、配置与 Inbox 并发编辑、实体缺失/归档/意外返回与故障重启的联合验收。

## P2：完整管理与配置编辑（核心迁移后）

- [ ] 在已交付的 `core/maintenance/index.js`（原子 `.mbot/config` 校验与 `human: update config` 提交）及 `MBotManagement` `config` 动作基础上，补齐浏览器面板表单 UI、多模型凭据引用与 DSH 实体联调编辑；增加配置内容版本/CAS，避免同一 registry revision 的旧面板覆盖新配置。
- [ ] 在已交付的 [实例管理面板](docs/management.md) 上补完整编辑流程的真实 Chromium 验收：“创建 → 主 Session → 编辑 → 重启 → A/B 切换”，覆盖配置编辑期间多标签页、重连、开关与卸载；CLI/headless 独立入口继续保留。

## 发布与配套交付

- [ ] 排查完整回归中 `/proc` 写者检查的间歇拒绝（cancelled commit 恢复、legacy header Runtime 恢复）；重试须先证明 PID 已退出且 Git/工作树/journal 未变，保留活写者与未知写者的拒绝边界，并复验 CI。
- [ ] 核验上游 DSH 固定 `undici@8.11.2` 的已知漏洞与修复版本兼容性；候选 `0.2.3-alpha.2` 已采用 `undici@8.12.4`，但须验证 SDK/Node 要求与实际 Host 安装，不以本仓库开发环境 override 代替宿主修复。
- [ ] 核心重构阶段验收后重新确认发布范围与版本，在获授权的新 tag 上核验远端 CI 与候选产物 job，发布规则见 [发布检查](docs/plugin-standard-review.md)。
- [ ] 将“源”/“u”作为真实 Bot 恢复并接入 tether 等共享消息门面，保存实际历史迁移与恢复证据。
- [ ] 建立 50–100 条私有记忆评测，再决定全文索引/检索方案。

P3 的身份、记忆治理、自演进、平台参与及多主体研究保留在 [DESIGN](DESIGN.md#远期研究p3)；选定具体实验后再拆出执行待办。
