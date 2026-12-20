# TODO

当前版本 `0.2.0`（2026-12-12，基于 `0.2.0-rc.1` 增量收口，本地发版准备与全量回归/四类安装已通过，待授权打标签与推送远端 CI）。本文件只列未完成的执行事项与近期优先级；架构与规划大纲以 [DESIGN](DESIGN.md) 为准，已交付摘要见 [RELEASE_NOTE](RELEASE_NOTE.md)，阶段验收证据见 [0.2 阶段验收](docs/verification/0.2-acceptance.md)。

> 暂缓项边界：DSH `0.3.0-rc.2`（及既有 `0.2.2-rc.5` 基线）的 Bash 受管范围生命周期与冷恢复接口缺口（见 [已知缺陷](docs/runtime/native-runtime.md#bash-写者归属的-sdk-依赖) / 上游 Discussion #14809）及依赖它的 `bin/turn-writers.mjs` 清理继续暂缓，现有扫描与恢复边界保留；跨 ABI HMR 与旧格式兼容扩展已停止。

---

## 一、`0.2.0` 正式发布收口（当前窗口）

`0.2.0` 定位为**单所有者受管主 Session 稳定里程碑**（不含公开额外对话域、真实 IM 生产部署或 7 天观察）。本地版本升级与全量核验已完成，剩余远端发布动作按授权执行：

- [x] 确认 `0.2.0` 发布范围，将 `package.json` / `package-lock.json` 与核心文档升至 `0.2.0`，完成本地全量 `npm test`（修复 `readonly-migration` 回归后 481 通过 / 1 跳过 / 0 失败 + Bash 64/64）、四类 `npm run test:install` 与 `npm pack` 核验。
- [x] 适配 DSH `0.3.0-rc.2`（[Issue #9](https://github.com/UrsoCN/dsh-mbot/issues/9)）：升级 `engines.dsh`/`engines.node`、peers/dev SDK（含 `@deepseek-ai/dsh-session-store` 拆分）、SystemPrompt `order`/多块与精确 Agent 作用域冲突检测、compaction 新指令前缀及 subagent `continuable`/`agent-message` 协议，并在隔离 DSH `0.3.0-rc.2` 完成全量回归与四类安装验收。
- [ ] 在获授权后推送并创建对应版本标签，核验 GitHub Actions Node 24.22.3 / 24（DSH `0.3.0-rc.2`）回归、8 路安装矩阵及 `release-artifact` 生成的 `tgz` / `SHA256SUMS` / `release.json`。

---

## 二、发布后快速闭环：实测校准与持续运行（高性价比、低工程成本）

上述功能代码均已就绪，发布 `0.2.0` 后优先用真实运行数据校准策略与稳定性：

- [ ] **上下文预算 `shadow → active` 校准（[Issue #3](https://github.com/UrsoCN/dsh-mbot/issues/3)）**：2026-12-20 已落地 12-13/15 生产反馈修复（`extractionVersion: 3`：仅跟踪写文件与变更类 `botctl` 工具并剔除已删除文件、过滤 Bot 通知与无动作短问句并按 `goalMaxStaleTurns` 过期、隐式决策过滤状态旁白、收紧尾部上限 `8/6/6/4`）。剩余待在 u/源 shadow 基线上采集五桶 token、`cacheHitRatio`、`plannedSavedTokens`、`estimatedPaybackTurns`、`floorLimited`、`economics.status` 及受保护原因分解，再切 `active` 校准高低水位与 `maxPaybackTurns`，评估推荐默认值/每 Bot 策略；按需评估 `dsh-experimental-session-search` 检索质量与原生 `seq` 可信度，见 [预算化主 Session 上下文](docs/context/context-budgeting.md)。
- [ ] **记忆修正效果对照评测（[Issue #4](https://github.com/UrsoCN/dsh-mbot/issues/4)）**：2026-12-20 已明确多 Bot 与隔离域 `insight` 可见域边界（私人 `wiki/insights.md` 拒绝进入域 `VIEW.json`，共享笔记仅限人工发布至 `memory/shared/`）并落地 8 场景确定性对照评测（`tests/core.test.js`）。剩余待在真实模型上跑 5–10 个同类任务做有/无尾部注入的语义避错对照。
- [ ] **R5 真实持续运行观察**：在真实隔离 Bot 上连续观察至少 7 天，逐日人工核对预算、nightly 提交/报告、异常和恢复并保存 `wiki/ops-log.md`，按 [运维验收](docs/workspace/operations.md#长期观察验收) 结算。

---

## 三、近期最值得集中跟进的主线方向（`0.2.x → 0.3`）：P1 阶段 3a 受维护 Host 组合 → 公开对话域与完整多域维护 → 真实 IM 闭环

**推荐理由**：
1. **将已建成 ~90% 的沉没基础设施转化为可用产品能力**：当前仓库中体量最大的未开放资产——registry v3、`VIEW.json`、内部 v4/v5/v6 域事务、`conversationMailbox`、独立域 Dreaming 与手动 compact、全 Bot sleep cohort、`replyOutbox`，以及独立验收的 `host-primitives`、`host-security`（undici 8.14.1）和 `dsh-im`/`qq-sdk` 外部消费补丁——均已落地，但因缺少最后的组合与串联仍全部锁在 `reserved` 闸门后，用户尚未受益。
2. **无外部上游死锁**：相比 Worker Bash 写者扫描器受上游 Discussion #14809 阻塞，本主线所需的三大原生原语（每 Session `disableAgentInstructions()`、原生持久暂停、无消息 `wake()`）与 `undici@8.14.1` 安全修复均已有本仓库维护补丁并通过独立 QA，可自主推进闭环。
3. **直接解开后续生态与生产部署**：打通后即可解锁多端（Web + 专用 TG 私聊）与群聊/多用户隔离、为跨 Bot 异步 peer（Issue #5）提供现成的隔离域 + outbox 通道，并满足 Polaris 等真实设备的安全 Host 前置条件。

**分步执行路径**：

- [ ] **3a.1 移植并组合受维护 Host 产物至 DSH `0.3.0-rc.2`（原语 + 安全安装层）**：当前 [Host 原语](docs/patches/host-primitives.md) 与 [undici 8.14.1 安全层](docs/patches/host-security-install.md) 仍只固定并验收于 `0.2.2-rc.5`（实测 4 份原语 patch 对 `0.3.0-rc.2` `APPLY_CHECK_FAILED`，且 `0.3.0-rc.2` 仍固定 `undici@8.12.4`）。需基于 `0.3.0-rc.2` 固定来源、新完整锁与组合产物 proof 重建并合并两层补丁，联合验证真实 HTTP/HTTPS CONNECT、同 Session/Inbox 冷恢复、无消息 `wake()`、每 Session `disableAgentInstructions()` 及 Polaris ARM64 隔离安装（不以旧 rc.5 或单层回执冒充组合证明）。
- [x] **3a.2 完整多域 `sleep`/`wake` 与联合恢复（维护层已落地，待 3a.1 原生原语组合）**：在 [域 Dreaming](docs/sessions/domain-dreaming.md)、[独立域手动 compact](docs/context/managed-compaction.md#独立域手动维护) 与 [多对话 sleep cohort](docs/context/sleep-wake.md#多对话-cutoff-与唤醒基础) 基础上，已实现默认多域 sleep 的私人/逐域 Dreaming 与逐域 compact 阶段串联（`child.json` / `child.contract.json` 独立子槽位）、所有者 `/mbot domain list|dream|compact` 命令及子槽位崩溃冷恢复；与 3a.1 的原生暂停/无消息 `wake()` 组合验收仍待 3a.1 完成后复核。
- [ ] **3a.3 公开隔离域回合准入与实体激活（解除 `reserved`）**：在 3a.1（每域隔离全局 `agent-instructions`）与 3a.2 联合验收通过后，复用 `conversationMailbox` 与域回复证明，将当前内部域模型夹具升级为公开完整流程，覆盖不同用户/群/线程、跨域拒绝、重载与中断恢复，最后放开 `reserved` 闸门。
- [ ] **3a.4 接入真实 IM 适配器（Telegram / QQ）**：基于 [IM 外部消费补丁](docs/patches/im-platform-contracts.md) 与 [可信 Host outbox](docs/messaging/outbox.md) 接通真实平台绑定——所有者专用私聊可绑定主 Session，群/其他用户进入隔离域；验证 QQ `@alias` 路由、附件/路线恢复与回复绝不串域。

---

## 四、中期规划与配套演进

### P1 阶段 3b：独立 Bot 异步 Peer 通信（[Issue #5](https://github.com/UrsoCN/dsh-mbot/issues/5)）

- [ ] **P1 阶段 3b：独立 Bot 异步 Peer 通信（[Issue #5](https://github.com/UrsoCN/dsh-mbot/issues/5)）**：2026-12-20 已落地纯 Node 异步 peer 信封协议（`core/conversation/peer.js`：发送方凭据脱敏、correlation/causation、hops/TTL、滑动窗口限流与非信任数据包裹）与无死锁 Host `peerBridge`（`plugin/peer.js`，已验证双向 A↔B 并发持锁不死锁、`botctl talk` 维持所有者独占、DSH Agent Teams 不作跨 Bot 总线，见 [异步 Peer 通信](docs/messaging/peer.md)）。剩余待 P1 3a.1/3a.3 放开 `reserved` 域后验收完整 peer 模型执行回合与 `replyOutbox` 跨 Bot 投递。

### P1 阶段 4：原生 Worker 写工具与扩展恢复

- [ ] 扩展原生 Worker 的结构化目录 grants、受 DSH 沙箱约束的文件/worktree/Bash/PTC 写工具生命周期与 Worker compaction（与 Issue #3 上下文预算协同，将重型编码与长调研从主 Session 外置）；覆盖并发写入、取消、晚到写者与扩展版本恢复契约（Bash 全进程扫描器清理仍以讨论 #14809 的上游契约为前提）。
- [ ] 在对应写者契约接齐后，扩展后台/IPC、非只读旧契约及日志/原所有者丢失的迁移与恢复，保持未知现场保守拒绝路径。

### 配套数据迁移与记忆评测

- [ ] 在 `ssh polaris-debian` 完整补齐 `/root/backups` 中“源”/“u”的剩余未支持凭据格式与 YAML 规则，保留旧转换并在全新目录生成安全转换（全来源与可达 Git blob 核验通过后再经官方 `import`/恢复部署；Hermes 历史仅作私有参考，不合成原生 Session/Inbox/checkpoint），见 [Hermes 导入](docs/workspace/hermes-import.md)。
- [ ] 建立 50–100 条真实私有记忆评测集（含模型执行与所有者语义复核），再评估全文索引或检索方案。

### R5 规模性能与结构演进（稳定观察后推进）

- [x] 验证持续收信下维护准入的公平性，并设计/验收活动回合后的 `sleep` 调度（`waitForIdle: true` / `/mbot sleep --wait` 登记 `pendingMaintenance` 阻断后续回合抢占、公平等待当前回合正常提交后进入睡眠，排队 Inbox 完整保留；默认不带 `waitForIdle` 仍立即返回 busy）。
- [ ] 用 `bench:runtime` 测量数万轮历史、大 Worker 事件量与数百 MiB ignored 日志的耗时/峰值内存/子进程次数（2026-12-20 已补充核心重构后 `--quick` 冒烟基线至 [Runtime 架构](docs/runtime/runtime-architecture.md)，`actor-event` 降至 ~4.17–4.50 ms/条、0 data helper 子进程），按测量结果决定冷日志归档或受保护 checkpoint 锚点。
- [ ] 在 Node 事务核长期稳定后评估缩锁与纯对话审计分层，验证写集/回滚隔离与恢复/Dreaming 等价性，见 [性能与事务演进](DESIGN.md#性能与事务演进)。
- [ ] 设计版本化 Markdown 结构标记与记忆/看板分级归档，验证旧模板导入、格式演进与预算临界值。

---

P3（数字身份、隔离工具自演进、自主开源贡献、跨平台社会存在与多主体实验）保留在 [DESIGN](DESIGN.md#远期研究p3)；选定具体实验后再拆入可执行待办。
