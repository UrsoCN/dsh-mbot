# TODO

以 `0.2.0-rc.1` 为当前基线（2026-11-28）。本文件只保留未完成的执行事项；架构、路线依赖和远期大纲以 [DESIGN](DESIGN.md) 为准，已交付事项见 [RELEASE_NOTE](RELEASE_NOTE.md)。R1–R4 及 R5 首批热点优化已移出待办。

开发阶段暂无用户，2026-12-03 起不再安排旧版格式迁移、冻结 reader 和跨 ABI 升级的兼容收尾；后续契约按当前开发范围演进。核心调用链合流及已知 SDK 缺陷见 [架构](DESIGN.md#核心架构重构)，现存事务与恢复证据继续保留。

## R5：持续运行与性能 -- 等待稳定发布后考虑集中测试验证

- [ ] 在真实隔离 Bot 连续观察至少 7 天，逐日人工核对预算、nightly 提交/报告、异常和恢复，并保存 `wiki/ops-log.md`；按 [运维验收](docs/operations.md#长期观察验收) 结算。
- [ ] 验证持续收信下维护准入的公平性，并设计/验收活动回合后的 sleep 调度；当前 sleep 遇活动回合返回 busy，先 stop/等待收尾。
- [ ] 用 `bench:runtime` 补数万轮历史、大 Worker 事件量、数百 MiB ignored 日志的数据与恢复耗时/峰值内存/子进程次数，按测量结果选择冷日志归档或受保护 checkpoint 锚点。
- [ ] 在 Node 事务核稳定后评估缩锁和纯对话审计分层，验证写集/回滚隔离与单次结算，见 [性能规划](DESIGN.md#性能与事务演进)。
- [ ] 设计版本化 Markdown 结构标记与记忆/看板分级归档，验证旧模板导入、格式变化和预算临界值。

## 上下文预算化与卡片化（主 Session，见 [Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）

- [ ] **阶段 0 · 读数与原生 `surfaceOp` 契约核验**：在 `runtime.overview()` / 诊断探针补齐主 Session 的五桶 surface token 分解（`cards` / `task-state` / `recent-full` / `recent-qa` / `folded`）及折叠前后 `cache_read` 命中读数；核验通过 DSH `surfaceOp: { op: 'replace' }` 剥离旧回合 `reasoning` 与折叠完整工具调用区间时，满足 `deriveEventMessage` 工具配对、`dsh-llm-deepseek` replay/signature、checkpoint 及冷恢复等价性，见 [预算化主 Session 上下文](docs/context-budgeting.md)。
- [ ] **阶段 1 · opt-in 窄原型（高低水位批量折叠 + 回滚开关）**：在 `core/conversation/reconcile.js` 与 `plugin/dsh-adapter/prompt.js` 实现默认关闭、可一键回滚的高低水位批量折叠策略（保留最近 1–2 轮完整窗；到高水位一次性将最老已完成回合折回低水位以保前缀 KV Cache；优先去旧回合 `reasoning`、再将旧工具 IO 折为带路径/`seq` 的单行注记，保留薄 Q&A 层），确保 Web UI 原始日志、审计提交、回执与隔离域/Worker 边界不变。
- [ ] **阶段 2 · 工作集任务状态卡 + 工具入站治理 + Dream 游标对齐**：增加与长期 Dreaming 分离的回合末 `task-state` 薄卡（沉淀目标、改动文件、已定决策及依据、未决问题、最近错误与证据锚点，避免剥离旧 `reasoning` 丢失判断依据）；实现超长 `tool_result` 入站限长落盘返回摘要与路径；高龄薄 Q&A 裁剪优先对齐已 Dream checkpoint 游标，未 Dream 溢出先压成随 `knowledge.version` 退役的 `compact-checkpoint`。
- [ ] **阶段 3 · 声明式卡片层与深回忆接线**：扩展 `core/conversation/context.js` 支持 prefix-stable 声明式卡片组（角色卡、协议、记忆、活跃 `BOARD.md` 摘要及可选世界观/关系卡/事件卡，统一纳入 `knowledge.version` 与预算 `lint`、Dreaming 分类沉淀）；评估并接通原生深回忆工具（如 `dsh-experimental-session-search` 或只读 Session/Git 历史召回），并与 P1 原生 Worker 写工具协同将重型事务移出主 Session。

## P1：对话域、消息与写者扩展

- [ ] 在 [原生域上下文](docs/conversations.md#原生提示读工具与历史隔离) 基础上接通域信封的公开回合准入及实体激活；复用 conversationMailbox 和域回复证明，为实际 DSH profile 的 agent-instructions 等前置贡献者提供每域隔离配置（当前内部安装夹具显式关闭该全局贡献者），将当前内部模型夹具改为公开完整流程，覆盖不同用户/群/线程、跨域拒绝、重载与中断；与域维护一起验收后才开放 reserved 闸门。
- [ ] 在已实现的 [域摘要与独立手动维护](docs/managed-compaction.md#独立域手动维护) 及 [全 Bot cutoff/唤醒基础](docs/sleep-wake.md#多对话-cutoff-与唤醒基础) 上接通默认多域 sleep 的 Dreaming/compact 阶段串联、所有者域维护命令与联合恢复；复用 [域 Dreaming 维护服务](docs/domain-dreaming.md)，接齐原生暂停/唤醒以避免睡眠收信生成未审计拒绝回合或依赖下一条输入驱动。固定 SDK 和候选均缺独立唤醒已有 Inbox 的公开入口，先补 [原生生命周期依赖](docs/sleep-wake.md#原生生命周期依赖)，再验证 cutoff、记忆更新、原 Session 唤醒及各阶段崩溃，完整验收后才开放额外域。
- [ ] 接入真实 IM 适配器：所有者专用私聊可绑定主 Session，群/其他用户隔离；验证 QQ `@alias`、附件/路由恢复和回复不串域。
- [ ] 接入独立 Bot 的异步 peer 信封、目标权限、correlation/causation 与 hops/TTL；验证 A/B 互相请求不持锁等待。
- [ ] 扩展原生 Worker 的结构化目录 grants 与 Bash/文件/PTC 生命周期；覆盖并发写入、取消、晚到写者，并定义扩展版本恢复契约和 Worker compaction。
- [ ] 在对应写者契约接齐后扩展后台/IPC、非只读旧契约及日志/原所有者丢失的迁移与恢复；保留未知现场拒绝路径。

## 发布与配套交付

- [ ] 组合已独立交付的 [Host 原语](docs/host-primitives.md) 与 [undici 安全安装](docs/host-security-install.md)：使用固定来源、新完整锁与组合产物 proof，联合验证真实 HTTP/HTTPS CONNECT、同 Session/Inbox 恢复、无消息 wake 和 Polaris ARM64 隔离安装；不得用单层回执证明组合或生产部署。
- [ ] 核心重构阶段验收后重新确认发布范围与版本，在获授权的新 tag 上核验远端 CI 与候选产物 job，发布规则见 [发布检查](docs/plugin-standard-review.md)。
- [ ] 在 `ssh polaris-debian` 完整扫描 `/root/backups` 的“源”/“u”凭据来源格式，保留旧转换并生成新私有安全转换；只有全来源/Git blob 检查通过才部署。经官方导入/恢复绑定真实 Bot 与共享消息门面；Hermes 历史保留为私有来源参考，不合成原生 Session/Inbox/checkpoint。
- [ ] 建立 50–100 条私有记忆评测，再决定全文索引/检索方案。

P3 的身份、记忆治理、自演进、平台参与及多主体研究保留在 [DESIGN](DESIGN.md#远期研究p3)；选定具体实验后再拆出执行待办。
