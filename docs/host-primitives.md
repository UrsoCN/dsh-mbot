# 显式受维护的 DSH Host 原语补丁

此产物是 **dsh-mbot 本仓库维护的本地补丁**，标识 `dsh-mbot/host-primitives/rc5-v1`，只适用官方 npm `@deepseek-ai/dsh@0.2.2-rc.5`。它不表示上游 rc.5 已提供这些接口，也不增加 alpha、旧契约或跨 ABI HMR 支持。缺口的原始核验见 [SDK 兼容记录](sdk-compatibility.md)。本任务不处理 HTTP proxy/undici 升级、Bash 写者缺口或额外域公开准入。

## 固定产物与准备

[manifest.json](../patches/host-primitives/manifest.json) 固定官方公开 registry、Host 与四个目标包的版本、tarball URL、完整 SHA-512 integrity/SHA-256、原始和修改后包树 SHA-256，以及每个补丁/修改文件的 hash。[package-lock.json](../patches/host-primitives/package-lock.json) 固定整个依赖解析及公开 npm integrity；没有 override。`.patch` 使用无上下文格式避免把补丁语法所需空白误报为源码空白；完整原始文件/tree hash 在 dry-run 前固定核验。补丁同时修改真实运行的 `lib/index.js`、源码和公开声明；改动文件去掉过期 source-map 链接，原始 maps 仅作为未修改的发布包资料保留。

[安装器](../ops/host-primitives.mjs) 只创建全新、当前 UID 所有的 0700 prefix，拒绝软链路径和既有输出，使用空 npm 配置及固定公开锁安装，不读取真实 DSH profile/凭据，不修改服务或账户。下载先核验 tarball 两种完整 hash，再核验已安装目标包的全部自身文件。npm 的嵌套 `node_modules` 由固定依赖锁处理，安装后另外封存整个 `node_modules` 树（含内部 `.bin` 链接）hash；重复验证或应用时也必须相同。

```bash
flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node ops/host-primitives.mjs prepare --output /tmp/mbot-maintained-host-new

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node ops/host-primitives.mjs verify --output /tmp/mbot-maintained-host-new

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/host-primitives.mjs --prefix /tmp/mbot-maintained-host-new
```

Node 必须符合 rc.5 的 `>=24.9.0`；MBot 安装验收另需 pnpm。`apply --output` 只接受绑定当前 manifest hash 和确切 prefix 的准备回执：完整原始树才可首次应用；完整修改后树及完成回执才可幂等返回。版本、hash、依赖、补丁字节或中间阶段不一致一律拒绝。所有 dry-run 成功后才进入 `applying`；中途失败保留 prefix/回执供检查，使用新输出重试，不自动回滚、补打或删除现场。产物可以在隔离 prefix 验证后由主代理另行审核部署；本工具没有部署真实 profile 的功能。

已有 hash 绑定的原生生命周期报告时，可在共享验证锁下运行 `node tests/host-primitives-preparation.mjs --prefix <新准备目录> --native-report <原生报告路径>`，单独验证最终准备格式、完整依赖树与原生报告一致性、实际公开 export/catalog、严格类型及拒绝边界。该检查会把本次报告和类型日志保存到独立 `/tmp/mbot-host-primitives-preparation.*`；它不重新执行原报告的 Host 生命周期，也不将旧结果当新运行。

## 公开的本地契约

`@deepseek-ai/dsh-agent` 根 export 新增 `MBOT_HOST_PRIMITIVES_ABI`，Agent 的同名标识字段 `mbotHostPrimitivesAbi` 必须一致。公开 Agent runtime/type 和实际 `ReactLoopAgent` 实现新增：

| 接口 | 契约 |
|---|---|
| `paused` | 原生 Session 的持久暂停状态；`status` 仍表示实际驱动是否活动 |
| `pause()` | 仅 idle/原生 maintenance 可调用；活动驱动拒绝，先取消并 `whenIdle`；不取消工具、不清 Inbox、不创建回合 |
| `resume()` | 解除暂停，既不插入消息也不启动驱动 |
| `wake(): boolean` | 无参数唤醒原 Inbox；暂停或空队列返回 false；维护/取消收尾期间锁存，真正 idle 后才驱动 |
| `agentInstructionsDisabled` / `disableAgentInstructions()` | 当前 Agent/Session 永久禁用所有本贡献者实例；活动驱动、已贡献的原生日志或 pending 指令拒绝，不删/改历史 |

控制写入原 Session 的 log-only `mbot/host-control` 事件，原生持久 schema catalog 显式登记该非 ignorable 事件，projection 在发布 Agent 前恢复并严格校验 ABI、字段和不可降级的指令排除。事件不进入模型 role content。每次变更都先同步写原生日志；调用者仍需 `sessions.flush` 确认持久化后才能给成功收据。append 失败会保留进程内拒绝驱动状态并抛错；不能声称未确认写入已经跨重启持久化。

暂停期间 `send/followup/steer/inject` 仍使用原生有序 Inbox splice；驱动既不开 `turn/start` 也不 claim。`cancel(..., { keepInbox: true })` 保留队列，普通 cancel 清队列但不解除暂停。native maintenance 可以在暂停中运行；释放不会越过暂停。关闭/生命周期终止后新 delivery/wake/maintenance 明确拒绝；暂停 Agent 的 native handle disposal 保留 Inbox 并遵循原持久 flush/close 链。未暂停 Agent 的原取消/清队列语义保持。

指令排除在全局 `agent/pre-step` 贡献者发现文件之前检查，并在异步 projection 写 Inbox 前复核；另一个 Session 的贡献者继续工作。不改全 Host 的插件开关，不过滤/伪造模型请求，不创建替代队列，不从外部调用私有驱动。已污染 Session 必须保留证据并拒绝，不能通过删除原生日志“修复”。此契约是受信任 Host 插件间约束，不是同权限恶意代码的安全沙箱。

## MBot 接线与边界

`plugin/dsh-adapter/agents.js` 同时核验真实 SDK export 和 Agent ABI，原 SDK 或任意同名第三方方法不会开启能力。匹配补丁时，域 attach 在任何业务上下文前启用 Session 指令排除；仍保留 reserved 闸门。原有 sleep 屏障取得后先暂停原生 cohort 并 flush；Host 重启后的 attach 在原生 `agent/created` maintenance 内读取原 MBot sleep journal、重新暂停并 flush，再发布 Agent。

wake 保留原 Bot/域/Session cutoff、知识版本、锁及 journal 检查，并增加活动 turn journal/PAUSED 拒绝。原生 non-turn maintenance fence 覆盖 resume、flush、journal 清除和 Bot 屏障释放，之后以公开 `wake()` 释放原 Inbox；失败重新保留暂停，取消/关闭不会通过新驱动绕过验证。没有添加未知写者的静止证明、改变 `/proc` 扫描、扩展 Bash scope 或放宽旧恢复契约。完整多域 Dreaming/compact、额外域公开准入和 IM 仍由各自任务验收。

## 验收证据

`tests/host-primitives.mjs` 使用准备产物自己的 SDK、真实默认 Web Host 和官方 plugin installer，分别 source/tarball 安装、运行、卸载。配置/数据全部在私有 `/tmp`，无 key 本地 scripted adapter 经过真实 Agent/LLM/Session 链；它验证原生行为，不冒充真实模型或 IM 投递。

覆盖独立 Session A 排除根级全局/项目 canary，而同 Host 的 B 仍收到贡献；污染历史拒绝；暂停的 followup/steer/inject、keepInbox/clear cancel、活动模型取消、原生维护和迟到输入；暂停关闭后的 Inbox flush 与迟到调用拒绝。冷阶段必须真实 flush → SIGKILL → 新 OS 进程 resolve；比较完整原 Inbox 对象/顺序/ID和原 Session，证实 MBot sleep journal 重挂暂停、零未审计 turn；随后 MBot wake 无追加 user 消息，原队列各自执行并带 Git/原生审计。公开声明及修改后的实际 Host 源码另从该 prefix 严格编译验证，安装后的完整依赖 hash 不得变化。

实际完成结果在下方追加；未通过项明确保留失败日志，不把准备或源码检查当完整验收。

2026-12-07 / Node 24.9.0 的实际候选通过 source/tarball 两种官方 plugin 安装、warm → SIGKILL → cold → 无输入审计唤醒及卸载；真实 native API/公开声明与严格源码类型检查通过。取消发生在 native resume 的实际 Session event 中，失败恢复暂停且保留 journal/Inbox；PAUSED 拒绝不删除现场。重复应用仅接受完整一致输出，修改实际 JS、Host 版本或 manifest 回执的三个拒绝验收均通过。固定摘要见 [host-primitives-evidence.json](host-primitives-evidence.json)，不包含原生 transcript/profile/凭据。

私有产物：准备 prefix `/tmp/mbot-host-primitives-716c-v4`；完整成功报告 `/tmp/mbot-host-primitives-acceptance.uGcRd4/report.json`。首次 npm 空配置冲突、patch EOF 格式、缺失原生 catalog、夹具 overlay/Session ID 和类型配置的失败产物均保留；未对失败日志做降级或删证据。类型、核心 43/43、sleep/冷恢复回归 5/5 通过；完整 `npm test` 通过：Node 398 项（397 通过、1 真实模型跳过、0 失败），Shell 64/64；日志 `/tmp/mbot-host-primitives-full-716c.log`。未测试真实 API key/IM、远端 ARM Host 或 polaris 部署，未更改真实 profile/服务。

手动重试 `RUN-2e59603d` 从 `dd7ea2e4914f00e3f97f011844629cd4b27e3920` 恢复经 SHA-256 核验的 safety patch（`47ddaf09120c0776e543427c6ca995d6db627fb941164527a7b480d876ef2a90`）。以上运行结果属于原 `RUN-716c0b2d`，该 Run 被 Supervisor 的 3600000ms 时限终止，不是 QA 拒绝。本次已核验原 native report/tarball 的完整 hash、MBot 三个实现文件与实际打包字节、原生 18 个 source/type/bundle 文件及所有目标包修改前后 tree/依赖锁与成功版本一致；没有重跑或将旧回归标成新执行。

原成功报告绑定旧 manifest `0d06705d1c3870c6e30f2b542b3e1b109a0ae1286d3c189a8a155c56006dbf6d`；无上下文补丁格式后的当前 manifest 为 `e270b07478786924a8506633a0698bd7a62322a16aa07f092080d3aeff90e0a3`，原生目标字节未变。原最后拒绝夹具预期 archive 错误，却收到同样保守拒绝的 package tree 错误，断言失败的日志保留。首次封存提交 `7818ac5` 明确标记全新 prefix 的最终准备检查待完成；该项由以下独立新报告结算。

本次 `RUN-2e59603d` / Node 24.9.0 在新 prefix `/tmp/mbot-host-primitives-2e59603d-final` 实际完成 prepare 与 CLI verify。完整安装树 `4a6a565a6496d1976f350e645f9fa18e95801335df743e690860cca5b8700cca` 与原成功原生安装一致；18 个 source/type/bundle 文件、实际 ABI 根 export 和公开非 ignorable 事件 catalog、公开声明及严格原生源码编译均通过。9 类拒绝检查覆盖运行 JS、Host 版本、source archive、嵌套依赖、依赖锁、manifest 回执、未完成阶段、软链回执和既有输出；核验错误来源与拒绝后字节保留，再完整复核清理后的树与幂等应用。归档错误通过直接 verify 精确断言，apply 的原始树兜底只断言拒绝，不把更早 package mismatch 当 archive 放行。

新报告 `/tmp/mbot-host-primitives-preparation.M88w5a/report.json`（SHA-256 `775716949bf0ae19a8eaf00fee54645ae32a85d8534931c97f897d6fda5faa80`）；prepare 日志 `/tmp/mbot-host-primitives-prepare-2e59603d.log`，最终日志 `/tmp/mbot-host-primitives-final-2e59603d.log`。本次另实际 npm pack，14 个目标资源/实现/文档与打包字节一致，未包含 node_modules、.issueq 或 .env；报告 `/tmp/mbot-host-primitives-pack-2e59603d/report.json`。该检查包在本段验收摘要更新前生成，其 SHA 不宣称为最终文档包或新原生安装报告。项目类型、模块文件链接、固定锁的 741 个公开 npm SHA-512 来源及 `git diff --check` 通过。本次没有重跑字节不变的完整回归/Host 生命周期；以上旧原生结果和新准备结果分别保留，交回独立 QA/Integration。
