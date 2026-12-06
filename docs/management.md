# Bot 管理面板

`0.2.0-rc.1` 发布了最小只读面板。开发分支在 DSH Plugins → MBot 页面增加创建、导入、选择、打开、修复、注销、数据/原生实体的主动诊断，以及每个 Bot 的数据配置编辑。Runtime、多模型凭据引用与 DSH 实体编辑仍在 [TODO](../TODO.md) 的 P2。

## 使用

填写绝对数据目录（也支持 `~/`）后选择创建或导入。创建初始化独立 Git 数据并选中新 Bot；导入保留数据内容和当前选择，复用同一规范路径的既有身份。Web Host 会尝试建立原生工作区和主 Session；创建本身不调用模型。

每个实例显示稳定 Bot ID、目录、默认角色、绑定状态和主 Session。选择只改变 profile 的默认 Bot，已绑定会话继续属于原实例。打开先经 Host 核验或修复绑定，再由原生 UI 导航，仅影响发起窗口。修复复用已预留身份和原生 Session，不把新的随机会话作为续聊替代。

注销需在面板中再次确认具体实例。它调用既有退役协议，保留数据、历史、Inbox 和旧会话归属；忙碌或写者未知时拒绝。退役列表与活动列表分开。详细限制见 [实例](bot-instances.md)、[主 Session](main-session.md) 和 [注销](bot-removal.md)。

## 诊断与失败处理

打开面板、登记更新、窗口获得焦点时刷新诊断，面板可见期间每 15 秒复查，也可手动刷新。检查注册路径是否仍为同一规范目录、`.git`/`.mbot/config` 是否可访问，以及原生工作区、成员关系、归档状态和 Session 元数据。诊断使用官方 `sessionPersistence.stat`，不 resolve/create Agent，不取完整历史、不调用模型；`ready` 只表示这些检查通过，不代表全部数据 lint、模型或恢复能力正常。

缺失数据需先恢复原目录；归档主 Session 需先在 DSH 恢复；未知格式或身份不一致保留现场。Controller/Runtime/persistence 缺失会明确显示尚未验证。单个实例异常不妨碍其他实例的创建或管理。

每次写操作携带面板所见的 registry revision 和显式 Bot ID。过期请求通过 ConfigEditor 的锁内核验拒绝；创建在初始化前和登记保存时各核验一次。若目录已初始化但登记失败，保留数据供导入；若身份已保存但原生绑定失败，保留身份与失败状态供修复，不回滚成不存在。

面板显示本次结果，并重新读取状态。连接中断可能无法收到结果，此时刷新登记与诊断后检查原目录，不自动重试创建/注销；原生操作和配置保存的部分成功不能假定为整体失败。未完成跨插件 Config、数据配置和 DSH 实体的一次性原子编辑。

## Host 与客户端契约

`plugin/management.js` 通过官方 Typert descriptor 注册 `mbotManagement.snapshot` / `execute`，使用 `TypertRemoteService` 的 Gateway binding。远程调用必须是认证的 Host owner；同进程可信插件可直接调用服务，不能将其称为同权限插件间安全沙箱。严格参数只接受固定操作、目录或稳定 Bot ID 及 revision，不暴露通用 argv、任意 service 调用或模型工具。

有 `typert` 服务时才注册管理接口；无 Controller 的 headless 数据入口继续可用。管理操作直接复用 MBotService、ConfigEditor 和已有绑定/退役屏障，不依赖一条可运行的“管理 Session”。因此空 profile 或损坏主 Session 仍可进入管理页，管理结果也不生成模型回合或聊天正文。

浏览器保持 lazy-CJS 和无构建分发，先 `$mount` Remote 描述，再通过 `remote.mbotManagement` 注入取得服务；配置值仍由 `configForms` 订阅。面板离开时移除计时器和监听；插件关闭/卸载时释放槽位、Remote 描述和 Host 服务，重新启用重新挂载。Host 不导入 client。

## 数据配置服务（开发分支）

每个 Bot 的“编辑配置”提供记忆/人格/Wiki/看板预算、执行和推送超时、Dreaming 输入预算及 headless 程序/目录授权。字段显示保存值和带来源的有效值；留空或“恢复默认”移除保存值，环境变量仍优先。编辑和保存只影响选定 Bot，已开始的操作继续使用其捕获的配置。

owner-only `snapshot()` 按 Bot 返回配置内容版本、字段与脱敏状态，不激活 Agent；损坏或缺失数据的错误单独呈现，不阻止其他 Bot 管理。`execute({ action: 'config', revision, botId, configVersion, updates })` 必须携带编辑开始时的登记 revision 和配置内容版本。版本由实际配置文件字节计算，与普通 Git HEAD 前进无关；保存在管理队列与 Bot 双锁内核验干净工作树、未结算 turn、维护 marker 和工作树外维护 journal，并在落盘前复核版本。过期或需要恢复时拒绝保存，保留原配置与编辑内容。

配置文件自身先验证，再应用环境覆盖；值按静态字面量保存，不执行 shell。成功保存生成 `human: update config` Git 提交，返回新版本与脱敏后的有效配置；相同文件内容保存不新增提交。表单仅投递改动字段，后台刷新不会覆盖草稿；版本冲突后显式“重新载入配置”才替换草稿，断线期间禁写。已脱敏字段不回写掩码，只允许显式清除，凭据仍通过宿主设置管理。

此入口只编辑 Bot 数据配置。Runtime、模型凭据引用与 DSH 实体的跨层保存仍见 [TODO](../TODO.md)。

## 验证

`npm run test:gui-config` 使用 agent-browser、真实 tarball 与隔离 Web Host，覆盖创建/主 Session/配置编辑、双窗口冲突与草稿保留、环境覆盖、非法输入/恢复默认、断线重连、A/B 隔离、重启、开关和卸载。`MBOT_AGENT_BROWSER` 与 `AGENT_BROWSER_EXECUTABLE_PATH` 可指定已有 CLI/Chromium；浏览器状态保存在临时目录，无模型调用。核心和 Host 专项核对版本与 Git HEAD 独立、原始字节、无变化保存及提交失败回滚。

`npm test` 中的 Host 测试覆盖 owner 校验、过期/并发 revision、保存失败、初始化部分成功、只读缺失/归档/身份冲突诊断。原有绑定/退役/Runtime 测试继续核验共享生命周期。

`npm run test:gui-management` 使用隔离 DSH Web profile、真实 tarball 与 Chromium，检查创建/导入/去重、选择与会话绑定、修复、双窗口、刷新、断网重连、Host 重启、缺失数据诊断/失败后创建、注销、开关及卸载。无真实 API key，并检查管理未产生模型回合。环境准备见 [PLUGIN](../PLUGIN.md#浏览器验收)。此流程不代表 Runtime/模型/实体的跨层编辑已经交付。
