# Bot 管理面板

`0.2.0-rc.1` 发布了最小只读面板。开发分支的 DSH Plugins → MBot 页面支持创建、导入、选择、打开、修复、注销和配置编辑，以及数据/原生实体的主动诊断。完整浏览器联合验收由 P2 GUI 任务继续执行。

## 使用

填写绝对数据目录（也支持 `~/`）后选择创建或导入。创建初始化独立 Git 数据并选中新 Bot；导入保留数据内容和当前选择，复用同一规范路径的既有身份。Web Host 会尝试建立原生工作区和主 Session；创建本身不调用模型。

每个实例显示稳定 Bot ID、目录、默认角色、绑定状态和主 Session。选择只改变 profile 的默认 Bot，已绑定会话继续属于原实例。打开先经 Host 核验或修复绑定，再由原生 UI 导航，仅影响发起窗口。修复复用已预留身份和原生 Session，不把新的随机会话作为续聊替代。

注销需在面板中再次确认具体实例。它调用既有退役协议，保留数据、历史、Inbox 和旧会话归属；忙碌或写者未知时拒绝。退役列表与活动列表分开。详细限制见 [实例](bot-instances.md)、[主 Session](main-session.md) 和 [注销](bot-removal.md)。

## 配置表单

在实例行点击“编辑配置”，读取该 Bot 的 `.mbot/config` 字面值、默认值、有效值与来源。留空删除该字段的仓库覆盖；环境覆盖仍优先，但保存前独立验证仓库值，非法值不能借合法环境覆盖通过。输入不执行 shell，不接受凭据字段。保存只提交修改过的字段，生成 `human: update config`；相同值不改写注释或新增提交。

草稿持有读取时的 registry revision（服务返回 `registryRevision`）和 `config-v1:<sha256>` 内容版本，面板刷新不重设草稿的保存基准。版本按原文件字节和存在状态计算，修改注释也改变版本；普通业务提交不改变它。保存请求必须携带 `expectedVersion`，在双锁内比较，旧表单收到 `CONFIG_CONFLICT`，不写文件或提交。registry revision 继续独立校验实例归属，不能代替内容 CAS。

非法值、忙碌、恢复待办或 Git 保存失败均保留原有效配置；提交前失败恢复原文件并只复位配置文件的 index。成功提交后的回执失败不撤销已提交配置。浏览器失败保留草稿和原版本，显式“重新载入（丢弃草稿）”后再编辑；断连后重新读取结果，不自动重试保存。

Runtime 表单独立编辑 `workers` 和 `compactMaxBytes`。固定 SDK rc.5 的 `settings.describe` / `configForms` 只暴露 volatile 字段，Runtime 两项属于普通配置；因此由 owner-only 管理接口调用官方 `ConfigEditor.configuration/edit`。只定位唯一的 `mbot-runtime` / `dsh-mbot/runtime` entry，读取其实际有效值；`runtime-v1` 版本绑定当前 Loader 实例、完整配置和继承层，在 ConfigEditor 的 profile 锁内重新核验。旧版本返回 `RUNTIME_CONFLICT`，不保存；普通 Runtime 更新由官方 Loader 关闭、drain 和重新装配，原 Agent 闸门仍受既有交接规则保护。不把字段改为 volatile，也不手写 profile YAML。后台刷新保留草稿，拒绝保存后重新打开编辑取得有效值。此操作影响整个 profile 的 Runtime，并非单个 Bot 的数据配置。

## 模型、凭据与原生实体

配置编辑器从官方 `llm.listProviders/listModels/listConfigurableProviders` 读取多个 provider 的可用模型。凭据引用来自 `settings.describe({ redactSecrets: true })` 中该 provider 固定 `settingsPath` 的 `apiKeyEnv`（含模型覆盖），以及 provider 声明的 `nativeAuth.env`。只调用 `credentials.describe(ref)`，返回引用、是否配置、来源、可写性和固定掩码；不调用 `resolve`、不传回连接配置或凭据预览。没有凭据服务时仅报告该引用的环境存在状态。provider catalog 失败单独显示不可用。

凭据值、provider 连接及新增模型由 DSH 自带 Models 页维护，MBot 不保存 key、不手改 profile YAML、不修改 `.env`。此处选择的是已经发布到原生 catalog 的 provider/model 引用。

“保存主 Session 模型”只作用于该 Bot 已附着、原身份的私人主 Agent。未附着时先打开原主 Session，再重新载入表单；读取配置不 resolve/create 实体。Host 在 BotCoordinator 与所有已附着 Session 的 `Agent.runMaintenance` 内，持双数据锁检查未结算事务/干净工作树，校验 `model-v1` 版本及原生精确模型能力，再调用官方 `Agent.model.select` 和同一 Session 的 `flush`。不改变部署默认模型，不新建 Agent/Inbox，不修改普通模型请求。真实 Controller 的 `installModelSelection` hook 会在已经使用过的模型切换时生成说明；私人主 Session 只接受精确匹配原生旧 request/header、本步选择、官方正文和 source 的单条说明。未将 `model-selection` 加入外部输入许可，Worker/域沿用原拒绝规则。

原生模型选择以 `model/selection` 事件持久保存，模型版本绑定 Bot ID、主 Session ID 和当前选择；旧选择返回 `MODEL_CONFLICT`。管理服务经 `MBotRuntime.selectMainModel` 进入原生维护和 flush，使 Cordis 按 Runtime 声明的依赖访问 `sessions`；不能在 Remote 调用方的 context 中直接读取 Runtime 的 `ctx.sessions`。它与数据配置、Runtime 配置分开保存，不提供跨插件的一次性原子事务。原生 append 后 flush 失败不能撤销该事件：服务返回失败及当前 `mainModel`，界面保留草稿，需重新载入确认已记录的选择。未知原生日志、锁、Git、恢复和 reserved 域边界保持原规则。

## 诊断与失败处理

打开面板、登记更新、窗口获得焦点时刷新诊断，面板可见期间每 15 秒复查，也可手动刷新。检查注册路径是否仍为同一规范目录、`.git`/`.mbot/config` 是否可访问，以及原生工作区、成员关系、归档状态和 Session 元数据。诊断使用官方 `sessionPersistence.stat`，不 resolve/create Agent，不取完整历史、不调用模型；`ready` 只表示这些检查通过，不代表全部数据 lint、模型或恢复能力正常。

缺失数据需先恢复原目录；归档主 Session 需先在 DSH 恢复；未知格式或身份不一致保留现场。Controller/Runtime/persistence 缺失会明确显示尚未验证。单个实例异常不妨碍其他实例的创建或管理。

每次写操作携带面板所见的 registry revision 和显式 Bot ID。过期请求通过 ConfigEditor 的锁内核验拒绝；创建在初始化前和登记保存时各核验一次。若目录已初始化但登记失败，保留数据供导入；若身份已保存但原生绑定失败，保留身份与失败状态供修复，不回滚成不存在。

## Host 与客户端契约

`plugin/management.js` 通过官方 Typert descriptor v2 注册 `mbotManagement.snapshot` / `execute`，使用 `TypertRemoteService` 的 Gateway binding。远程调用必须是认证的 Host owner；同进程可信插件可直接调用服务，不能将其称为同权限插件间安全沙箱。严格参数只接受固定操作、目录或稳定 Bot ID 及 revision，不暴露通用 argv、任意 service 调用或模型工具。配置写入缺少内容版本的旧请求拒绝。

| action | 额外字段 | 返回 |
|---|---|---|
| `config-read` | `botId` | `configuration`、`models`、`mainModel` |
| `config` | `botId, expectedVersion, updates` | `commit, version, configuration, effective, changed` |
| `model` | `botId, expectedVersion, selection` | `mainModel` |
| `runtime-read` | 无 | `runtimeConfiguration`（缺少原生 ConfigEditor 时为 null） |
| `runtime` | `expectedVersion, updates`（严格限定布尔 workers 和整数 compactMaxBytes） | `runtimeConfiguration` |

每项请求均含 `action, revision`；Runtime 请求不携带 Bot ID。数据配置写入通过管理队列、Runtime Bot/原生维护屏障和双锁，锁内再次核验登记 revision。已有主/预留/域 Session 归属而 Runtime 不可用时拒绝。数据型 headless Host 保留无原生实体的核心保存入口；核心 `updateWorkspaceConfig` 的 `expectedVersion` 可选，兼容既有 CLI 调用；浏览器写入强制提供它。

浏览器保持 lazy-CJS 和无构建分发，先 `$mount` Remote 描述，再通过 `remote.mbotManagement` 注入取得服务；Runtime 普通配置由管理快照读取；Bot registry 仍由 `configForms` 订阅。离开面板移除计时器/监听，并忽略已卸载表单的迟到回执；插件关闭/卸载释放槽位、Remote 描述和 Host 服务。Host 不导入 client。

## 验证

P2 专项覆盖文件内容 CAS、相同 registry revision 的并发保存、环境覆盖与非法值、注释变化/无关 HEAD、Git 保存失败保留字节/index/有效值、owner-only、恢复待办拒绝、Host/浏览器 codec 一致性及多 provider 引用脱敏。真实原生 Agent 测试覆盖维护内模型选择与 flush、旧模型 CAS、非法模型、flush 失败保留事件、原 Session 的后续模型请求，以及忙碌时拒绝数据编辑。

安装的 Web probe 直接调用固定 DSH `0.2.2-rc.5` 的 Settings/Credentials/LLM/Session 服务，验证数据配置 CAS、凭据只返回引用/掩码、原主 Session 模型事件与持久读取，不调用真实模型。具体执行结果记入 [RELEASE_NOTE](../RELEASE_NOTE.md)。

原有 `npm run test:gui-management` 使用隔离 Web profile、tarball 与 Chromium，覆盖创建/导入/选择/修复/双窗口/刷新/断网/重启/注销/开关/卸载。`npm run test:gui-config` 使用 agent-browser、真实 tarball 和隔离 Web Host，核验创建/原主 Session、数据/模型/Runtime 三类编辑、双窗口内容 CAS/草稿保留、环境有效值、非法输入、重连、A/B 隔离、冷重启、开关和卸载。五次明确的 GUI 对话分别校验界面回复/提交卡片、实际 provider/model/Runtime 值、原生 request header 和同一 Git 审计；关闭浏览器及 Host 后以官方只读句柄解析两个原 Session 的持久日志。已脱敏保存值禁写掩码，仅可显式清除；表单只投递改动字段，后台刷新保留草稿。环境准备见 [PLUGIN](../PLUGIN.md#浏览器验收)。

## 配置基线整合核验（2026-12-07）

IssueQ 修复先核对分配 worktree 的 HEAD 为清单目标 `d13119860b41474df2257eb064a009b88d3819bf`，再合并维护基线 `e93a9da6699981b459fb7f6fbb757ed2bbee0ca3`；该基线包含已交付数据表单阶段 `5971497` 和已审查 SDK 核验。合并提交 `029a015` 保留数据表单、纯核心读取、独立 CLI/headless 和 `tests/gui-config.mjs`，将旧配置内容版本统一为 `config-v1`、管理请求统一为 descriptor v2 的 `expectedVersion`，没有接受缺版本或混用旧 `configVersion` 的请求。

快照、显式读取与保存返回同一套 `configuration.fields`：保存值、有效值、来源、默认值及脱敏标记。数据表单保留显式恢复默认、改动字段投递、刷新保留草稿和旧版本拒绝；模型选择另用 `model-v1`，Runtime 在本次真实 GUI 核验后改用官方 ConfigEditor 锁内的实例/配置版本。Bot/native/data 维护屏障、owner-only、未结算事务拒绝及原生 flush 失败保留事件沿用已有边界。Host 与浏览器 codec 同时拒绝未知配置字段、非法值类型及旧版本请求；核心内容版本算法只有一处。

下列验证使用 Node 24.9.0；所有 Host/Runtime、恢复、安装与浏览器验证都经过主仓库 `validation.lock` 串行执行。纯核心和类型检查独立运行，无真实 DSH profile 或模型 key。

| 验证 | 实际结果与证据 |
|---|---|
| 类型、语法、模块本地链接、diff | 通过 |
| 纯核心配置专项 | 7/7；`/tmp/mbot-p2-config-repair-core.log` |
| 管理/配置/原生模型专项 | 19/19；`/tmp/mbot-p2-config-repair-target.log`，含同 registry revision 并发 CAS、脱敏读写、原生模型选择、精确私人主 Session 切换说明及 flush 失败保留事件 |
| 完整 `npm test` | Node 402 项：401 通过、1 真实模型跳过、0 失败；Bash 64/64；`/tmp/mbot-p2-config-repair-full.log` |
| tarball/source/Git/Web tarball 安装 | 四类全部通过；`/tmp/mbot-p2-config-repair-install.log`、`/tmp/mbot-plugin-install.Tm5vYd`；Web probe 另确认真实 Settings/Credentials/LLM/Session、配置 CAS、凭据引用、原主 Session 模型事件及配置零模型调用 |
| 既有 `gui-config` | 最终通过；`/tmp/mbot-p2-config-repair-gui8.log`、`/tmp/mbot-gui-config.0bpRsT/acceptance.json`；实际 `configuration-saved.png` 已检查 |

最终 GUI 使用 agent-browser 0.26.0、现有 Chromium 1223 和隔离 Web tarball，实测创建 → 原主 Session → 编辑/保存/恢复默认、同 registry revision 的双窗口配置 CAS/草稿保留、环境有效值、非法输入、断线重连、A/B 数据隔离、Host 重启、开关和卸载。观察原生 Session 事件确认没有业务/模型回合；数据表单旁的模型引用投影也实际渲染。此结果限于保留的旧数据配置流程，更广的多窗口 Runtime/Models 编辑与传播继续由 `p2-gui` 验收。

前七轮失败证据保留：日志 `/tmp/mbot-p2-config-repair-gui.log` 和 `gui2.log` 至 `gui7.log`；目录 `/tmp/mbot-gui-config.H8uMku`、`q98GmW`、`UUx7J4`、`yxV4QN`、`RPKSeO`、`tUM19t`、`j2Cg1t`（后六项同 `/tmp/mbot-gui-config.` 前缀）。原因涉及容器 Chromium 沙箱启动、英文引导控件、视口外按钮未点击、临时引用等待和卸载工具栏/确认按钮名称区别。夹具按完整可访问名称选择真实控件、显式滚动，再由 browser click/fill 执行；没有直接调用 UI handler 或伪造事件。按 agent-browser 文档设置隔离 Chromium 的容器启动参数，失败时保留浏览器错误/console 与页面快照。生产源码在这些夹具修正期间未变，最终通过后才记录 GUI 结果。

## 完整配置 GUI 恢复阶段（2026-12-07）

`RUN-9835db55` 在冻结基线 `b9507d2`、有效依赖 `p2-config@4fb7c4e` 上恢复超时 Run 的只读安全副本。未设置 `ISSUEQ_ACTION_INPUT_PATH`；已只读核验 IssueQ 的 `SNAP-0f66fdef` 文件清单及本次 `input_versions_json`，未修改输入。安全 tar 的 SHA256 为 `827ea1c0ee1da0f9d87b3431500ca5551586b989074dde65c9594408aa0af610`，路径检查后在私有临时目录解包，以 `git apply --3way` 保留当前维护代码；新增 GUI fixture 未覆写现存文件。gate 冲突保留当前 drain/重启规则，增加 request hook marker 检查，不恢复旧 ABI 自动升级。

恢复源码包括 Runtime 普通配置的官方 ConfigEditor CAS、Runtime service 内的模型选择/flush、已打开 step 内的系统 surface replacement，以及完整配置浏览器夹具。面板槽位以官方 `configForms.whileServed(['mbot'])` 跟随 Host namespace 关闭/重新启用。旧 Run 日志中 14 项专项通过、1 真实模型跳过；run5 的五次审计对话及冷重启通过，但关闭组件后旧面板残留使整轮失败，run6 仍排队，均不记为本次完整通过。旧 Worker PID 1069781 与 flock PID 1513535 已不存在；此次必须重新核验 namespace 生命周期、完整 Chromium、浏览器退出后的回归及四安装矩阵，最终证据另行追加。

## 完整配置 GUI 验收（2026-12-07）

本次源码基线为 `b9507d2` 加恢复提交 `1c31eb9`，冷日志与 request marker 测试提交 `3d7e826`，界面回复/审计卡片断言提交 `0ad7162`。Node 24.9.0、DSH 0.2.2-rc.5、agent-browser 0.26.0、Chromium 1223，全部使用隔离 `/tmp` 的 DSH_HOME/XDG/数据及本地 scripted adapter；凭据服务只配置不用于请求的测试值，没有真实 API 调用。

| 验证 | 本次结果与证据 |
|---|---|
| 完整 Chromium 配置流程 | 通过；`/tmp/mbot-p2-gui-9835-gui1.log`、`/tmp/mbot-gui-config.BnmepN/acceptance.json` |
| 五次真实 GUI 对话 | A 初始 → 模型切换 → Runtime 重装 → B 重连 → A 冷重启；五次模型请求及五次 Git/原生 committed 回执；已检查 `conversation-config-a-after-runtime.png` 和 `runtime-stale-draft.png` |
| 原生冷日志 | A 78 事件、9 次 surface replacement；B 24 事件；官方只读 SDK 解析后逐条核对观测事件及五次审计，完整日志在同一 GUI 目录的 `session-*.native.json` |
| 开关与卸载 | 关闭后面板消失；重新启用只保留唯一 Runtime 面板，数据/模型旧草稿清空；卸载面板消失、数据与历史保留；浏览器未捕获异常 |
| 类型、语法、模块链接、diff | 已通过 |
| 完整回归及四类安装 | 原 Run 完整回归已执行且失败：420 项 Node 中 413 通过、6 失败、1 跳过；安装未执行。`/tmp/mbot-p2-gui-full.log`，同轮日志 `/tmp/mbot-p2-gui-9835-full.log` |

重连期间三类写入口禁用，恢复连接后保留草稿并显式重新读取；Runtime 的普通 Loader 重装保留其他标签的旧草稿并以 `RUNTIME_CONFLICT` 拒绝，Bot 模型以 `MODEL_CONFLICT` 拒绝旧选择。三个保存层独立结算，仍不提供跨插件原子事务。完整回归和安装必须在浏览器彻底退出后串行执行；本次未进行 R5、Bash SDK 扩展或扫描器清理，也没有修改真实 profile、创建 tag、推送或发布。独立 QA 由 IssueQ 后续阶段执行，本 Worker 不代写 QA 结论。

## GUI 回归修复与正式恢复（2026-12-07）

`RUN-9835db55` 因 provider 连续 TPM 限流、五次重连失败而退出 code 1，没有完成交付。恢复 Run `RUN-964cc4f2` 只读核验有效输入：root `dee369e1ece7e046d5667a87e27aec648b3ca160`、依赖 `p2-config@4fb7c4e2517c58587304861c2e8701b1917f3cd8`；没有 Action manifest，inputValid/resultValid 均为 true。以 `git merge --no-ff` 合并固定 source `5ca13bf75de6dc2a8d84b578fb25b8428bf11a16`，保留目标根文档，合并提交 `eaf6078`。

逐一核对上述六个失败及 `/tmp/mbot-runtime-tests.BA7pu8/native-sessions-*/*/*/session.v4.jsonl`：来源复用、v5→v6、空摘要和 failed-commit/commit/settlement 三个恢复场景的原生 `compaction/end` 都成功；随后 `step/start` 后的 `agent/request` 提前检查 surface，此时尚未登记本轮摘要证明，错误结束为 `Domain history contains an unaudited or foreign summary`。单独压力场景的 `308 >= 308` 是原生严格 shrink 拒绝，不能当成这六项的原因，也未修改其检查或夹具。

请求闸门现在先调用既有 `verifyManagedCompactions`，完整封存本轮闭合原生括号并重新核验 source/Git authority，再进行 reconciliation 与域 surface 检查；最终 LLM 边界仍重复验证。系统替换继续延后至已打开 step 的 `agent/request`，不恢复非法 pre-step 写法，不放宽 reader、来源、敏感身份、scope、预算或摘要 shrink。真实原生来源复用测试额外验证下游 `agent/request` 已取得闭合摘要证明。本阶段类型/语法/diff 通过，专项、GUI 冷日志复验、完整回归与四安装待下列最终记录补齐。

GUI 夹具在 Host 启动前逐文件比较安装后的 core/plugin/bin/lib/templates、package/patch 与本 worktree 字节，保存 `package-evidence.json` 的逐文件 SHA-256、完整产品清单 hash、tarball hash 与实际模型 fixture hash；最终 `acceptance.json` 绑定同一产品/tarball hash。该检查不依赖源码链接或仅凭文件名猜测安装版本，失败保留产物并停止验收。

恢复后的源码阶段 `97a2909` 与 GUI 证据夹具阶段 `0233a7d96272175cb3e71da01b412e84c6061e19` 已提交。Node 24.9.0 原生专项 **18/18** 通过（`/tmp/mbot-p2-gui-964-target.log`），包含原六项失败、系统替换的持久冷格式与缺 request hook marker 拒绝。新的完整 Chromium 流程通过（`/tmp/mbot-p2-gui-964-gui.log`、`/tmp/mbot-gui-config.aWhTEx/acceptance.json`），实际检查 `conversation-config-a-after-runtime.png` 与 `runtime-stale-draft.png`。171 个安装产品文件逐字节一致；产品清单 SHA-256 `2642e6f57c41e08a4926e73087b08810a3dc5112e7f38e4815046428a39f8841`，tarball SHA-256 `1cf53dadd4c1517fdc0afb7668ef727c2386dea659ddc972624b1359c31e7750`，完整清单与 source/GUI/fixture hash 在同目录 `package-evidence.json`。

五次实际 GUI 对话分别校验 provider/model、Runtime 值、原生 request/header、界面回复、committed 卡片与同一 Git 审计。关闭/重启面板只保留一个 Runtime 编辑器并清除旧 Bot/model 草稿，卸载保留数据和历史；浏览器异常列表为空。浏览器/Host 全部关闭后，官方只读 SDK 核验 A 的 78 事件/9 个 replacement、B 的 24 事件，并逐条比较观测事件与五次 Git 回执；两个 `<sessionId>.native.json` 位于同一 GUI 目录。`/tmp/mbot-p2-gui-964-browser-exit.json` 确认没有该夹具的浏览器进程，之后才启动 `/proc` 回归。使用本地 scripted provider，不是外部真实 API 调用。

首轮恢复后的完整回归中途收到 SIGTERM、退出 143，没有最终测试结论；保留 `/tmp/mbot-p2-gui-964-full-interrupted.log`。当时 Run 输入仍有效，核对测试进程已退出后重排完整回归；没有把中断当作测试通过。最终完整回归和四类安装结果待后续记录。

## 人工基础设施续接（2026-12-07）

`RUN-964cc4f2` 最终一小时 TIMEOUT/124，原 PID 已消失；保全 source `e70fd367abb2e4652f1dade40e2d13120456e379`。人工 Run `RUN-b9bc2a20` 没有 `ISSUEQ_ACTION_INPUT_PATH`，只读核验实际 run status 的 inputValid/resultValid 和 `SNAP-5a496384` 全部 336 个 Git blob：root `dee369e1ece7e046d5667a87e27aec648b3ca160`、有效依赖 `p2-config@4fb7c4e2517c58587304861c2e8701b1917f3cd8`、input key `4ad5e132afa28add28b7f68336d5457d897442ed24d901cd89607cbe8160a304`。合并提交 `456f699cf9fd3ffa5f1dd4a78b3a3a23bc8c463c` 保留当前根文档与输入，没有重置旧预算或提升旧报告。

旧完整日志 `/tmp/mbot-p2-gui-964-full.log` 的 Node 420 项为 417 通过、2 失败（孤立 writer 的 write-tree 子项及父项）、1 真实 API 跳过；Bash 与四安装没有完成。夹具在已打开的 `/proc/<pid>/stat` 读取过程中遇 ESRCH，原先只接受 ENOENT，直接终止了该测试。此续接仅修测试：在持锁期间捕获 Git writer 的 PID/startTime；读取 ENOENT/ESRCH 后必须由同 PID 的 signal-0 probe 确认 ESRCH，或随后读到同身份的 kernel zombie，才能继续。活 PID 继续等待，身份变化、格式损坏和权限不明拒绝。确定性分支验证覆盖 ESRCH/live/zombie/PID 复用和不可读取；真实 write-tree/update-ref 仍先要求公开恢复返回 lock busy，并比较 HEAD、tracked diff、index、状态及 maintenance journal 原字节，最终要求干净工作树和 journal 闭合。没有修改生产扫描器或其他 worktree 的证据 helper。

该修复先阶段提交，再通过共享 `validation.lock` 运行孤立 writer 专项、完整 `npm test` 和四安装；结果与最终源/包字节绑定另行追加。此前已通过的 Chromium/18 项原生摘要证据仍保留原范围，只有最终产品字节一致才复用，不作为真实 API 评测。

退出检测阶段提交 `df486704f9d8e09e174c63babdd90c12b884a34d`；四安装字节核验提交 `b504e7c0786b93cb31ee78a22fa69c5a9fb4a0f7`。后者在每类安装卸载前逐一比较 source 与实际安装的 core/plugin/bin/lib/templates、package/patch，生成 `<mode>.package-evidence.json`，包含源提交、逐文件 SHA-256、完整产品清单 hash 与本次 tarball hash。

| 续接验证 | 实际结果与证据 |
|---|---|
| 孤立 writer 专项 | 4/4，退出码 0；确定性退出检测及真实 write-tree/update-ref 锁忙拒绝、退出后恢复；`/tmp/mbot-p2-gui-b9bc-target.log` |
| 完整 `npm test` | 在 `b504e7c` 上退出码 0；Node 421 项，420 通过、1 真实 API 跳过、0 失败/取消；Bash 64/64（16 数据、15 Runtime、11 Dreaming、8 调度、14 ops）；`/tmp/mbot-p2-gui-b9bc-full.log` |
| 四安装 | tarball/source/Git/Web tarball 全部通过，退出码 0；`/tmp/mbot-p2-gui-b9bc-install.log`、`/tmp/mbot-plugin-install.EFwpOM`。实际安装源提交 `a8d260c092c260a2292259a151ce51227f5bc5ee`；四份 `<mode>.package-evidence.json` 的 171 个产品文件及清单 hash 都与已通过的 GUI 完全一致，本次安装 tarball SHA-256 为 `b40f97327b063bdc84b563d67939b74e882ba00a70cf90ab6d7516881a51505a` |
| 类型、语法、模块链接、diff | 通过；`/tmp/mbot-p2-gui-b9bc-types.log`，32 个模块文件链接已核对 |
| 既有 Chromium 与最终产品绑定 | 171 个产品文件、GUI fixture/harness 逐字节一致，原 GUI tarball hash 一致；产品 hash 仍为 `2642e6f57c41e08a4926e73087b08810a3dc5112e7f38e4815046428a39f8841`；当前未发现原 GUI 夹具浏览器进程。仅按产品未变复用之前五次审计对话和冷日志，不重新运行 Chromium；[机器可读证据](p2-gui-validation.json) |

上表专项、完整回归与四安装均无需重试，原失败/中断日志保留；所有 native、安装操作使用共享锁串行执行。已直接核对实际 DSH 0.2.2-rc.5 的 ConfigEditor `configuration()/edit()`：锁内重新读取当前/继承配置、校验 entry 身份并走官方 reconciliation；原生 `agent/request` 的公开契约位于 `step/start` 之后，系统 replacement 在已打开 step 内记录。对应 SDK 源文件 hash 及日志/GUI/原生冷日志 hash 保存在机器可读证据中。

最终模块记录只增加验证事实，产品字节继续保持上述 hash；最终提交的全包文件与工作树字节核验记录保存在 `/tmp/mbot-p2-gui-b9bc-final-package.json`，绑定其中的确切最终 HEAD 和 tarball hash。此续接未进行真实 API 评测或 R5，Bash SDK 缺口与扫描器清理继续暂缓；没有修改生产 profile/service、放宽恢复条件、改其他 worktree、创建 tag、推送或发布。交付 root 独立 QA，Worker 的通过记录不代替 QA 结论。


## 当前 journal 合流复验（2026-12-07）

原 P2 source `ee86bccceed014331fe5a71836c68a991e37cd81` 的独立 QA 首轮因缺少 agent-browser 执行环境中止，原 FAILED 报告保留。本次以已交付统一 journal 的固定 Action 输入 `04afba79e6110afb8761512a1e292f79602a4117` 合流，逐块保留 `interruptedMaintenancePublication` 与孤立 Git writer 退出检测；没有选择整文件覆盖、丢弃检查或改变生产扫描器。合流阶段 `bcf0cff3018921451b6ccab79a625835712a30c5` 的类型、语法与完整 npm test 已实际通过，日志 `/tmp/mbot-p2-current-RUN-dbb6eddb-full.log`。新产品包含当前 journal，原 GUI hash 仅为历史证据；安装包真实 Chromium 与四类安装须对本次确切 source 重新独立 QA。未改生产 profile/service，未发送外部消息或发布。
