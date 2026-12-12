# TODO

以 `0.2.0-rc.1` 为当前基线（2026-11-28）。本文件只保留未完成的执行事项；架构、路线依赖和远期大纲以 [DESIGN](DESIGN.md) 为准，已交付事项见 [RELEASE_NOTE](RELEASE_NOTE.md)。R1–R4 及 R5 首批热点优化已移出待办。

2026-12-03 起不再安排旧版格式迁移、冻结 reader 和跨 ABI 升级的兼容收尾；后续契约按当前开发范围演进。核心调用链合流及已知 SDK 缺陷见 [架构](DESIGN.md#核心架构重构)，现存事务与恢复证据继续保留。

## R5：持续运行与性能 -- 等待稳定发布后考虑集中测试验证

- [ ] 在真实隔离 Bot 连续观察至少 7 天，逐日人工核对预算、nightly 提交/报告、异常和恢复，并保存 `wiki/ops-log.md`；按 [运维验收](docs/operations.md#长期观察验收) 结算。
- [ ] 验证持续收信下维护准入的公平性，并设计/验收活动回合后的 sleep 调度；当前 sleep 遇活动回合返回 busy，先 stop/等待收尾。
- [ ] 用 `bench:runtime` 补数万轮历史、大 Worker 事件量、数百 MiB ignored 日志的数据与恢复耗时/峰值内存/子进程次数，按测量结果选择冷日志归档或受保护 checkpoint 锚点。
- [ ] 在 Node 事务核稳定后评估缩锁和纯对话审计分层，验证写集/回滚隔离与单次结算，见 [性能规划](DESIGN.md#性能与事务演进)。
- [ ] 设计版本化 Markdown 结构标记与记忆/看板分级归档，验证旧模板导入、格式变化和预算临界值。

## 上下文预算化与卡片化（主 Session，见 [Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）

- [ ] 在 Issue #3 已回报的 u/源 shadow 基线上，继续验证修复后的提醒目标、最终答复决策、多段子区间折叠、窄化错误 pin、地板攒批/回本闸门与 seq 追问质量；采集五桶 token、`cacheHitRatio`、`plannedSavedTokens`、`estimatedPaybackTurns`、`floorLimited`、`economics.status` 及受保护原因分解，再切换 `active` 校准水位与 `maxPaybackTurns` 并评估默认策略/每 Bot 独立策略。按需评估 `dsh-experimental-session-search` 检索质量与原生 `seq` 可信度（当前以精确 `seq` 配合 `session_event_read` 兜底），见 [预算化主 Session 上下文](docs/context-budgeting.md)。

## 记忆修正后续评测（见 [Issue #4](https://github.com/UrsoCN/dsh-mbot/issues/4)）

- [ ] 构造 5–10 个真实同类任务，做有/无 `wiki/insights.md` 尾部注入的对照评测（核验是否引用并避开旧错），并评估多 Bot 间共享 insight 的可见域边界。

## P1：对话域、消息与写者扩展

- [ ] 在 [原生域上下文](docs/conversations.md#原生提示读工具与历史隔离) 基础上接通域信封的公开回合准入及实体激活；复用 conversationMailbox 和域回复证明，为实际 DSH profile 的 agent-instructions 等前置贡献者提供每域隔离配置（当前内部安装夹具显式关闭该全局贡献者），将当前内部模型夹具改为公开完整流程，覆盖不同用户/群/线程、跨域拒绝、重载与中断；与域维护一起验收后才开放 reserved 闸门。
- [ ] 在已实现的 [域摘要与独立手动维护](docs/managed-compaction.md#独立域手动维护) 及 [全 Bot cutoff/唤醒基础](docs/sleep-wake.md#多对话-cutoff-与唤醒基础) 上接通默认多域 sleep 的 Dreaming/compact 阶段串联、所有者域维护命令与联合恢复；复用 [域 Dreaming 维护服务](docs/domain-dreaming.md)，接齐原生暂停/唤醒以避免睡眠收信生成未审计拒绝回合或依赖下一条输入驱动。固定 SDK 和候选均缺独立唤醒已有 Inbox 的公开入口，先补 [原生生命周期依赖](docs/sleep-wake.md#原生生命周期依赖)，再验证 cutoff、记忆更新、原 Session 唤醒及各阶段崩溃，完整验收后才开放额外域。
- [ ] 接入真实 IM 适配器：所有者专用私聊可绑定主 Session，群/其他用户隔离；验证 QQ `@alias`、附件/路由恢复和回复不串域。
- [ ] 接入独立 Bot 的异步 peer 信封、目标权限、correlation/causation 与 hops/TTL（回应 [Issue #5](https://github.com/UrsoCN/dsh-mbot/issues/5) 的跨 Bot 通信需求，保持 `botctl talk` 仅所有者可用）；验证 A/B 互相请求不持锁等待。
- [ ] 扩展原生 Worker 的结构化目录 grants 与 Bash/文件/PTC 生命周期；覆盖并发写入、取消、晚到写者，并定义扩展版本恢复契约和 Worker compaction。
- [ ] 在对应写者契约接齐后扩展后台/IPC、非只读旧契约及日志/原所有者丢失的迁移与恢复；保留未知现场拒绝路径。

## 发布与配套交付

- [ ] 组合已独立交付的 [Host 原语](docs/host-primitives.md) 与 [undici 安全安装](docs/host-security-install.md)：使用固定来源、新完整锁与组合产物 proof，联合验证真实 HTTP/HTTPS CONNECT、同 Session/Inbox 恢复、无消息 wake 和 Polaris ARM64 隔离安装；不得用单层回执证明组合或生产部署。
- [ ] 核心重构阶段验收后重新确认发布范围与版本，在获授权的新 tag 上核验远端 CI 与候选产物 job，发布规则见 [发布检查](docs/plugin-standard-review.md)。
- [ ] 在 `ssh polaris-debian` 完整扫描 `/root/backups` 的“源”/“u”凭据来源格式，保留旧转换并生成新私有安全转换；只有全来源/Git blob 检查通过才部署。经官方导入/恢复绑定真实 Bot 与共享消息门面；Hermes 历史保留为私有来源参考，不合成原生 Session/Inbox/checkpoint。
- [ ] 建立 50–100 条私有记忆评测，再决定全文索引/检索方案。

P3 的身份、记忆治理、自演进、平台参与及多主体研究保留在 [DESIGN](DESIGN.md#远期研究p3)；选定具体实验后再拆出执行待办。
