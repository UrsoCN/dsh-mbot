# DSH SDK、原生生命周期与 undici 核验

本次核验日期为 **2026-12-07**。npm 的 `latest/next` 为 `0.2.2-rc.5`，`alpha` 为 `0.2.3-alpha.4`；同时核验原先记录的 `0.2.3-alpha.2`。版本信息、发布包 integrity、源码 SHA-256 和维护者公告保存在 [固定证据清单](sdk-compatibility-evidence.json)，随模块文档入包。此记录只核验所列 undici 漏洞及 P1 前置能力，不证明整个 Host 没有其他漏洞。

清单记录原始公告范围；计算 `affectedVersions` 时将 GitHub 范围中的逗号合取转换为空格、分号备选转换为 npm semver 的 `||`，避免把不符合 npm 原始语法的公告误判为零漏洞。原始发布包先核对 SHA-512 integrity，再提取源码 hash；原生验证只接受匹配的独立 Host。清单仅保存固定来源和断言摘要，不包含 profile、凭据或原生 Session 日志。

## 依赖与支持边界

| DSH | 官方 Node 要求 | `dsh-http-proxy` 固定 / 实际 undici | 截至核验日仍受影响的维护者公告 | 本仓库支持 |
|---|---|---|---:|---|
| `0.2.2-rc.5` | `>=24.9.0` | `8.11.2` | 24 | 原兼容基线保留，漏洞修复尚未满足 |
| `0.2.3-alpha.2` | `^24.22.3 \|\| >=26.13.1` | `8.12.4` | 13 | 核验候选，不加入支持范围 |
| `0.2.3-alpha.4` | `^24.22.3 \|\| >=26.13.1` | `8.12.4` | 13 | 历史核验候选，未加入支持范围 |
| `0.3.0-rc.2` | `^24.22.3 \|\| >=26.13.1` | `8.12.4` | 13 | **当前兼容目标（2026-12-17 适配）**；安全层与 Host 原语补丁待移植 |

直接依赖链为 `@deepseek-ai/dsh` → 同版本 `@deepseek-ai/dsh-http-proxy` → 精确版本 `undici`。官方 [rc.5](https://registry.npmjs.org/@deepseek-ai/dsh-http-proxy/0.2.2-rc.5)、[alpha.2](https://registry.npmjs.org/@deepseek-ai/dsh-http-proxy/0.2.3-alpha.2)、[alpha.4](https://registry.npmjs.org/@deepseek-ai/dsh-http-proxy/0.2.3-alpha.4) 发布元数据可复核；不是本插件自己选择的 HTTP 实现。undici 所列版本的 Node 要求均为 `>=22.19.0`，alpha Host 更严格的要求来自 DSH 本身。

`8.12.2` 修复了 TLS options 丢失、跨源缓存、解压和 WebSocket 等问题，例如 [GHSA-2m5v-pch6-74hx](https://github.com/nodejs/undici/security/advisories/GHSA-2m5v-pch6-74hx)。`8.12.4` 随后修复 [跨源凭据泄漏](https://github.com/nodejs/undici/security/advisories/GHSA-9v6h-8rgp-m69f) 等问题。然而 2026-12-04 新发布的 13 条适用公告要求 **`8.14.1`**，包括 [ProxyAgent 凭据泄漏](https://github.com/nodejs/undici/security/advisories/GHSA-qfv9-2fjm-5p4m)、[跨源重定向 TLS 校验绕过](https://github.com/nodejs/undici/security/advisories/GHSA-fgj4-8x8v-fqhm) 和 [EnvHttpProxyAgent TLS options 丢失](https://github.com/nodejs/undici/security/advisories/GHSA-5p8q-mfqp-v63m)。完整适用范围、CVE、修复版本与 URL 在证据清单中；已被 `8.11.2` 修复的旧问题不计入未修复数。

[undici 8.14.1](https://registry.npmjs.org/undici/8.14.1) 已发布，满足这些公告的修复范围。截至本次查询，三个 DSH 发布版都没有采用它，不能把升级到 alpha.2/alpha.4 当成完成漏洞修复。npm advisory bulk 当时只返回 8 条记录，落后于 undici 维护者的 75 条公开公告；不能仅凭 npm audit 的部分结果判定安全。没有修改本仓库 overrides、全局安装或上游源码；现有 `engines.dsh`、peers/dev SDK 与 CI 支持范围保持 rc.5。

## P1 原生前置能力

| 要求 | 三版公开 SDK 与源码 | 结论 |
|---|---|---|
| Agent/Session 级禁止全局 `agent-instructions` | `dsh-agent-instructions` 的公开导出是加载/发现/渲染与 `apply/Config`；`Config` 只有发现路径、候选文件及预算。`src/index.ts` 注册全局 `agent/pre-step`，从 DSH/AGENTS home 和项目发现资料，没有按 Agent/Session 的排除接口 | 缺失；内部域夹具关闭整个贡献者不等于每域隔离 |
| 原生暂停并继续持久收信，重启后保持暂停 | `Agent` 公开 `cancel/whenIdle/runMaintenance/send/followup/steer/inject`；没有 pause。`runMaintenance` 从真正 idle 占用进程内活动，公开 status 仍为 idle，后续 wake 标记只在 `Phase` 内存中 | 仅有 warm 维护屏障，不是可持久暂停 |
| 无新增消息独立 cold wake 原 Inbox | `send(message, target, wakeup)` 必须携带消息；Controller 公开 `resolveAgent`，没有独立 wake。原 Inbox 会恢复，但新 loop 从 idle 开始，维护完成只重放本进程收到的 wake 标记 | 缺失；不能靠普通输入、私有 `wakeDriver` 或改 phase 替代 |

精确入口：三版 `dsh-agent/lib/types/runtime-types.d.ts` 与 `src/runtime-types.ts` 的 Agent 扩展；`dsh-agent-loop/src/agent.ts` 的构造、`runMaintenance` 和私有 `wakeDriver`；`dsh-api-session-controller/lib/types/index.d.ts` 的公开 Controller；`dsh-agent-instructions/lib/types/index.d.ts`、`src/config.ts`、`src/index.ts`。清单绑定官方 tarball 和逐文件 hash，验收器拒绝混用开发 SDK 或同版本改写源码。

官方 `agentPresets` 和 `Controller.create({ agentPreset })` 已支持每 Session 选择组合：Web 默认树在根级关闭 agent-instructions，在 standard 等 preset 中挂载；minimal preset 省略自己的贡献者。这是可用的组合能力，不是禁止祖先全局贡献者的接口。核验分别运行默认 standard/minimal，并仅通过官方 profile patch 在根级启用贡献者后再运行 minimal；后者仍会进入全局 canary。不能把选择一个不挂载贡献者的 preset，推断为它能够排除实际 Host 的全局监听。

alpha.4 新增 `dsh-session-auto-resume`，不是上述 wake 接口。其 `src/index.ts:306` 在确认最新回合 interrupted 后执行 `resolved.agent.followup(createUserMessage(...))`，来源为 `session-auto-resume`，会新增续跑消息。尚未开始回合的睡眠 Inbox 也不是其恢复标记对象。因此不将这个功能认作 cold wake。官方 bundles 将其列为默认关闭的可选项；固定报告及独立 QA 复跑均记录 `autoResumeService: false`，本次未启用该功能，相关判断来自公开实现的源码核验。

适配层 `probeHostCapabilities` 保守报告 `coldWakeApi/nativePauseApi/scopedInstructionExclusion/publicDomainLifecycle: false` 和具体缺口；不因另一插件提供了同名方法就承认官方契约。公开域继续 `reserved`，不修改写者、原生日志、锁、Git 或恢复边界。

## 隔离复跑

安装各版本到独立 `/tmp` prefix，不对本仓库或 Host 添加 override。alpha 要使用满足其 engines 的 Node，例如 `24.22.3`。所有安装、Host/Runtime 与恢复检查遵守同一验证锁：

```bash
flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  npm install --prefix /tmp/mbot-sdk-rc5 --ignore-scripts --no-audit --no-fund \
  @deepseek-ai/dsh@0.2.2-rc.5

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/sdk-compat.mjs --dsh /tmp/mbot-sdk-rc5/node_modules/.bin/dsh
```

对 alpha.2/alpha.4 使用相应独立 prefix 和版本，先把符合要求的 Node 放在 PATH 首位。`npm run test:sdk-compat -- --dsh <绝对路径>` 等价。验收器读取指定 Host 自己的依赖，不使用本仓库 node_modules；版本、源码与 engines 不匹配立即拒绝。使用隔离 DSH_HOME/AGENTS_HOME/XDG、无 key 的本地 scripted adapter 和真实默认 Web Host，不启动浏览器。

验收过程通过官方 Controller 创建 Session，检查两个 standard Agent 的最终请求都包含全局/项目 canary，以及 minimal 只省略自身贡献者；warm `runMaintenance` 期间输入只进入原生 Inbox、没有新 turn，`whenIdle` 继续等待，释放后原消息执行一次。另一个 Session 在维护期间收信并真实 flush，父进程随后 SIGKILL；新 OS 进程通过官方 Controller resolve 同一 Session，比较完整 Inbox 对象、顺序和 ID，执行 `whenIdle`/空维护仍不得新增 turn 或模型调用。不得用 AgentHandle.dispose 模拟崩溃，不发送唤醒消息。输出目录必须全新，保留默认 Host、warm/cold/global-preset 日志、原始结果及源码/依赖报告。

完整 MBot 安装矩阵仍按 [PLUGIN](../../PLUGIN.md#回归与安装验收) 执行；候选 SDK 的原生边界核验不等于本插件全部功能兼容，更不等于可发布安全升级。

2026-12-07 的实际结果：

| SDK / 实际 Node | 独立官方 Web Host 原生验证 | MBot installer |
|---|---|---|
| rc.5 / `24.9.0` | standard/minimal/global-preset、warm 收信/单次重放、SIGKILL 后同 Session/完整 Inbox/零模型均通过 | source、tarball 安装/运行/卸载通过；本次没有重复 git/web-tarball |
| alpha.2 / `24.22.3` | 同上，依赖与源码 hash 匹配；cold 0 turn/0 模型 | source 在安装前因 `engines.dsh: 0.2.2-rc.5` 被官方拒绝，nothing installed；tarball 阶段未执行 |
| alpha.4 / `24.22.3` | 同上，sessionAutoResume 是默认关闭的可选项，原 Inbox 不自动唤醒 | source 同样被官方版本准入拒绝，nothing installed；tarball 阶段未执行 |

实际产物保存在 `/tmp/mbot-sdk-compat-evidence/<版本>/verified/report.json`，总日志 `verified-lifecycle.log`；rc.5 安装产物 `/tmp/mbot-plugin-install.mpZ78G`，候选拒绝产物 `/tmp/mbot-plugin-install.FBpFge`（alpha.2）与 `/tmp/mbot-plugin-install.ySvJZF`（alpha.4）。固定清单另记录 report hash 与通过的断言摘要，不把临时日志或原生 Session 数据入包。类型检查、核心 42/42、源码语法和文档链接通过。

首次 alpha.4 npm 安装遇 ECONNRESET，Node wrapper 的 packument 查询遇 EIDLETIMEOUT，缓存重试及官方 `node-linux-x64@24.22.3` tarball integrity 核验后才完成实际运行。首次夹具绕过 Controller 创建的 Agent 不使用 Web preset，canary 断言失败；改走官方 Controller 后通过。候选初次又因夹具文件位于 MBot 包边界而被 `engines.dsh` 停用，未执行验证并超时；最终把仅导入指定 Host SDK 的独立 fixture 复制到隔离目录后通过。这没有豁免 MBot 版本限制，也没有改 Host。原失败日志保留，不计为成功证据。

## 剩余依赖的执行计划

1. 优先核验采用修复版 undici 的官方 Host；若尚无，按 [显式受维护 Host 补丁方案](../../DESIGN.md#核心架构重构与当前分层) 固定上游来源、版本和 hash，准备实际宿主修复安装，并验证 HTTP proxy、Node 与精确依赖。该产物须明确标为本仓库维护的安装方案，不宣称原上游 rc.5 已修复，不以开发 override 结算。
2. 对 Agent/Session 贡献者排除、可交接暂停及无输入 cold wake 的精确缺口，同样准备显式 Host 补丁，实际 runtime、公开类型、exports 与安装资源必须一致；逐项验证来源权限和持久状态语义，不凭同名方法或私有驱动开放能力。
3. 在符合 Node engines 的隔离 Host 上复跑本验收及 source/tarball/git/web-tarball 的 MBot 完整安装矩阵；接入新契约后再验收多域 sleep/维护/恢复和公开准入。只有通过这些验收才更新 peers、SDK、engines 与 CI，并在另外授权的发布阶段开放域。

漏洞修复升级和 P1 公共域原生依赖目前均有外部阻塞；本次完成的是证据与可复跑核验，不代表上游修复或域激活已交付。

---

## 2026-12-17 补充：DSH `0.3.0-rc.2` 适配与边界（[Issue #9](https://github.com/UrsoCN/dsh-mbot/issues/9)）

- **依赖与原生能力核查**：通过独立 `/tmp/dsh-030-verify` 安装官方 `@deepseek-ai/dsh@0.3.0-rc.2` 实测，`engines.node` 为 `^24.22.3 || >=26.13.1`，`@deepseek-ai/dsh-http-proxy@0.3.0-rc.2` 仍精确依赖并安装 `undici@8.12.4`（仍低于 `8.14.1` 修复基线）；`@deepseek-ai/dsh-agent` 与 `@deepseek-ai/dsh-agent-instructions` 的公开声明仍未提供原生 `pause()` / 无消息 `wake()` 或每 Session 指令排除接口。
- **本仓库插件已适配的 0.3.0 变更**：
  1. `@deepseek-ai/dsh-session-store` 拆出 `Session` / `SessionStore` / `appendPluginRecord` / `foldSurface`，并由 `PersistedSessionDataService` / `ArraySessionData` / `NativeToolRegistry` 承载存储与工具注册。
  2. `@deepseek-ai/dsh-system-prompt` 的 `AssembledSection` 强制 `order`、`system/message` 支持多块与结构化增量更新，且 `section()` 允许同作用域覆盖；`plugin/gate-driver.js` 改为通过 `layers.peek(agent)` 仅检查 Agent 自身精确作用域冲突，保留祖先 preset 层（如 Web preset 的 `deployment:persona-prefix`）的合法遮蔽。
  3. `@deepseek-ai/dsh-compaction-basic` 采用新 `COMPACTION_INSTRUCTION` 前缀；`@deepseek-ai/dsh-subagent` 改为声明式 `provider.continuable === true` 且子 Agent 初始消息使用 `source.kind === agent-message`。
  4. `dsh --dump-config-schema` 在任何内置插件（如 `@deepseek-ai/dsh-upstream-skills` 的 `skillsUrls` transform）为 `partial` 时返回退出码 `1`；安装验收改为严格校验全部 `dsh-mbot` 条目为完整 `schema` / 零诊断。
- **隔离实测结果（2026-12-17）**：全量 `npm test`（类型检查 + Node 481/481 实跑通过、1 项真实 API 跳过 + Bash 64/64）全部通过；使用隔离 `@deepseek-ai/dsh@0.3.0-rc.2` 执行 `tests/install-plugin.sh tarball source git web-tarball` 四模式安装、运行、绑定/配置探针与卸载全部通过。
- **未移植边界**：`patches/host-primitives`（4 份 patch 对 `0.3.0-rc.2` `git apply --check` 均不适用）与 `ops/host-security` 仍严格限定于 `0.2.2-rc.5`；普通单所有者主 Session 在官方 `0.3.0-rc.2` 上正常运行不依赖这两层补丁，后续向 `0.3.0-rc.2` 的移植与组合验收记录在 [TODO](../../TODO.md)。
