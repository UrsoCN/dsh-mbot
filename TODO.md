# TODO

以 `0.2.0-rc.1` 为当前基线（2026-11-28）。本文件只保留未完成的执行事项；架构、路线依赖和远期大纲以 [DESIGN](DESIGN.md) 为准，已交付事项见 [RELEASE_NOTE](RELEASE_NOTE.md)。R1–R4 及 R5 首批热点优化已移出待办。

## 核心重构：当前优先

不等待 0.2 正式发布；按 [DESIGN](DESIGN.md#核心架构重构) 和 [实施方案](docs/core-refactor-plan.md) 逐阶段迁移。

- [ ] 扩充 0.1/rc.1/当前开发分支数据仓库夹具，覆盖任务归档、记忆、域 VIEW、历史审计的“读取 → 写入 → Dreaming → 恢复”。配置/outcome 的首批冻结样本已进入核心回归。
- [ ] 抽取纯 Node repo/workspace/board/lint 读写模块，切换对应 Host/CLI 调用后删除旧实现；完整事务切换前保留薄桥。
- [ ] 用故障原型确定每仓库唯一写者、Host/离线 CLI/第二 Host 的互斥与 Git 子进程锁继承；明确租约撤销、已接受请求 drain、重试幂等及重启代次。
- [ ] 实现 Node 事务核并切换受管工具与运行内 IPC；覆盖 guard、提交意图、取消/崩溃后单次结算，再删除旧 permit/helper 和全进程扫描。
- [ ] 统一私人/域 Conversation 的资料、工具、候选、摘要与 Dreaming 管道；定义下一版 journal 和集中旧历史 reader，验证升级前遗留事务处理。
- [ ] 收口 DSH 行为适配，验收 drain → Host 重启 → 原 Session/Inbox 续用；替代具备后移除跨 ABI HMR 与宿主文案断言。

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

- [ ] 在 Host 统一插件 Config、Bot `.mbot/config` 和 DSH 实体的编辑入口，支持预算、超时、grants、备份及多模型凭据引用；复用共享配置解析与来源标注；数据配置保存形成 human commit。
- [ ] 用 ConfigEditor/form revision 验证原子保存、并发冲突、无效值和部分失败，确保有效配置不被失败操作改变。
- [ ] 在已交付的 [实例管理面板](docs/management.md) 上补完整编辑流程验收：“创建 → 主 Session → 编辑 → 重启 → A/B 切换”，覆盖配置编辑期间多标签页、重连、开关与卸载；现有实例管理流程已验收，CLI/headless 独立入口继续保留。

## 发布与配套交付

- [ ] 验证旧 `0.1` 数据/profile、登记及配置版本迁移，不覆盖自定义角色/协议；Node/DSH 声明与安装矩阵以 [兼容范围](docs/plugin-standard-review.md#兼容范围与-ci) 为准。
- [ ] 核验上游 DSH 固定 `undici@8.11.2` 的已知漏洞与修复版本兼容性；候选 `0.2.3-alpha.2` 已采用 `undici@8.12.4`，但须验证 SDK/Node 要求与实际 Host 安装，不以本仓库开发环境 override 代替宿主修复。
- [ ] 核心重构阶段验收后重新确认发布范围与版本，完成联合回归和发布核对；版本/lock/tag 与验收证据一致，并在获授权的新 tag 上核验远端候选产物 job，发布规则见 [发布检查](docs/plugin-standard-review.md)。
- [ ] 验证 Worker 结果文件隔离、数据仓库恢复与原生 Session 丢失的解耦，以及 transcript 月归档/`git gc` 流程。
- [ ] 打包 mbot skill；将“源”/“u”作为真实 Bot 恢复，tether 等入口复用同一消息门面。
- [ ] 建立 50–100 条私有记忆评测，再决定全文索引/检索方案。

P3 的身份、记忆治理、自演进、平台参与及多主体研究保留在 [DESIGN](DESIGN.md#远期研究p3)；选定具体实验后再拆出执行待办。
