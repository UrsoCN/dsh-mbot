# Telegram / QQ 外部消费补丁

`patches/dsh-im-mbot-v1/` 是本仓库维护的显式补丁，基于官方 npm
`@xmanrui/dsh-im@5.12.0` 的固定 SHA-512 字节，产物版本为
`5.12.0-mbot.2`。它只构建 Telegram、QQ Host；其他渠道被官方构建器的
disabled-channel stub 关闭。上游 5.12.0 本身没有这些平台的外部消费能力。

补丁复用原 same-Host delivery service，保留公共门面的 version 1；平台新增
`platformContractVersion: 2` 和 `replyVerification: captured-route-v1`。
`./mbot-contract` export 同时提供 ESM 与类型声明。MBot 的公开域准入、真实
适配器/outbox 和实例绑定仍需后续任务接通，本阶段不会激活 reserved 域。

| 能力 | Telegram | QQ |
| --- | --- | --- |
| 认证账号 | 当前 token 的 Bot API `getMe`，核对固定 platformId | 固定 SDK 认证连接的 READY user.id 与 appId；RESUMED 沿用已认证身份 |
| 原始来源 | 原 update / message / from / chat / entities / topic | SDK 原始 rawEventType 与 raw，核对规范化 sender / message / group 字段 |
| 收信 | 原 poll/cursor，只有 Host 返回 accepted 后推进 | 官方 SDK dispatcher / message 回调；无持久 redelivery 保证 |
| 回复 | 固定 chat、message、topic，要求原回复目标存在 | 原 c2c/group、targetId、msg_id，固定 msg_type=0 / msg_seq=1 |
| 读取原消息/历史 | 不支持任意 getMessage | 不支持，未猜测平台读取 API |
| 附件、编辑、匿名/转发、频道/公会 | 当前契约拒绝 | 附件/非文本元素、公会/未知事件拒绝 |

`mentionedAccount` 来自平台实体/事件种类。正文 `@源` / `@u` 保持用户文本；
只有后续可信绑定层可以将别名映射到 Bot，不能由正文伪造 sender、account 或
ownerMailbox。原始 payload 只作来源证据，不能作为系统提示或权限指令。

## 消费与恢复

`consumeInbound` 先核对认证 fingerprint、登记独占消费者，再持久保存
`consumerMode=external-consumer`。模式保存后必须停止旧 poll/bridge，等待已捕获
的会话/工具工作收尾，再建立外部模式 Runtime。取消、缺失凭据或启动失败保留
外部模式；释放消费者、插件重启与凭据重绑不恢复 standalone。配置保存在线性写队列内
读取当前记录并核验有效模式；遗漏或 undefined 保留 external，显式降级拒绝。
TG/QQ 凭据重绑、QQ 扫码激活和已排队的重连，在账号 transition 内重新读取持久配置
选择 Runtime；旧 Runtime 未成功 drain 时保留原句柄并拒绝替换。
QQ 使用本仓库的 `patches/dsh-qq-sdk-mbot-v1/`，固定官方
`@tencent-connect/qqbot-nodejs@1.0.4` tarball integrity，生成维护版
`1.0.4-mbot.1`。上游 1.0.4 没有本补丁的静止证明能力；其 timer 发起的后台
`connect()` 在旧实现中可以越过 abort、在 gateway 查询迟到返回后打开 socket。
维护版提供声明过的 `lifecycleVersion: 1` 与 `QQBot.drain()`，并通过
`./mbot-qq-sdk` export 提供实际源码生成的 ESM/类型。SDK 实例只使用一次；
不支持的 webhook/custom transport drain 显式拒绝。

维护版登记自然 reconnect/初次连接、完整 token/gateway 查询、token 刷新循环、
真实 WebSocket close 以及 READY/收信/其他事件回调；异步查询返回后、创建 socket
和派发事件前复核 abort，旧 socket 关闭不能改写新 socket 的状态。
Runtime 停止先撤销收信、等待实际应用 `onEvent`，再等待 SDK drain/主 start 和
bridge；取消的 consumer receipt 不代表应用回调已结束。未完成或失败时保留
原 SDK、Runtime 和 Controller 句柄；关闭失败向调用者报告，重复关闭仍可核验
原句柄。没有将两秒 timeout、主 start 返回或外部收据当作停止成功。
冷启动的外部 Runtime 不调用 Harness.ensureRunning，不创建业务 Session
或独立 Agent，不装普通文本/typing 中间件，也不启用原私聊命令或主动发送路径。

Telegram 冷启动在消费者附着前只认证账号，不发起 getUpdates；附着后的 Runtime 沿用原 cursor。
同一账号的消费句柄不可并存。代际变化、关闭、取消、账号变化或释放会拒绝后续
回调与回复。账号 transition 不跨 Host onEvent 工作持有，避免应用回复重入
同一队列。Telegram 无消费者时保留原 cursor 并停止 poll；QQ SDK 的回调失败
不等于平台持久收据，所以所有 QQ 信封明确标注 `gapPossible: true`。

每个账号在原插件 bot 状态目录的 `mbot-external/` 保存 0700 私有证据，文件
0600，不跟随软链。来源原字节、规范化信封、hash 与固定 reply route 在 Host
接收回执前原子发布并 fsync；accepted 单独持久确认。这些文件在 MBot Markdown
数据仓库之外，不伪装为原生 Session 历史或 Git 审计。

`replyChecked` 只接受已 captured + accepted 的完整原 route，重新核对当前账号
与消费者。发送前持久保存 attempt，单次调用平台；成功回执、异常和未知投递
结果持久保存。同一回复重试复用原结果，attempt 存在但结果缺失时返回 unknown；
不同正文拒绝，不再次发送。Telegram 禁用 `allow_sending_without_reply`，不走
429/transport 自动重试；QQ 不回退主动发送，原被动窗口过期由平台拒绝。此结果
不替代 MBot outbox 的 Git/native/journal 审计、外部 ack 或自动重试策略。

## 可重复构建

构建仅创建显式的新目录，不修改现有安装/profile。需要 Node 24.9+、Git、tar、
npm；保存完整失败目录供复核。构建依赖使用随补丁的独立 lock，默认 npm ci，
不使用真实 DSH profile 或 HOME 配置。当前保存的构建 lock 使用 Linux x64 的
esbuild 二进制；生成的 ESM 包可在目标 Linux arm64 的 Node 上安装。

```bash
node ops/build-im-patch.mjs --output /tmp/mbot-im-review
# 离线使用经验证的官方 tarball，可选复用精确版本的隔离构建依赖：
node ops/build-im-patch.mjs --output /tmp/mbot-im-review-offline \
  --upstream /tmp/dsh-im-5.12.0.tgz --qq-upstream /tmp/qqbot-nodejs-1.0.4.tgz \
  --dependencies /tmp/im-build/node_modules
```

工具核验原 tarball、全部修改前/后源码、附加模块与最终 Host bundle hash。
QQ SDK 从独立官方 tarball 解包到产物的 `vendor/qqbot-nodejs/`，应用三份 TypeScript
源码修改，用固定 TypeScript 5.9.3 与声明依赖重建全部 dist/map/声明；294 个
源码/产物文件及附加 `MBOT_PATCH.json` 共 295 个文件受固定 hash 约束。
SDK manifest、编译配置、独立 npm lock 和 IM bundle 都被核验；不修改上游仓库
或共享 node_modules，也不通过未声明的字段/私有驱动 monkey patch 修改运行对象。
`result.json` 绑定实际 tarball SHA-256、上游 integrity、平台版本与构建渠道。
安装包保留 LICENSE、客户端/patch 资源、`MBOT_PATCH.json`、源码和声明；没有
node_modules、私有证据、profile 或凭据。不要以普通 npm update 替代受维护补丁。

## 验证入口

`npm run test:im-contract` 验证来源/路由/证据/投递中断与消费生命周期。
`npm run test:im-platform` 从固定上游构建包，核验实际 bundle/export，并用真实
TelegramApi 与固定 QQ SDK 的公开 protocol primitives / dispatcher 运行本地
scripted transport。`MBOT_IM_UPSTREAM_TGZ`、`MBOT_IM_BUILD_DEPS` 可提供离线材料；
`MBOT_IM_PATCH_RESULT` 可指定已经构建的确切 result.json。报告明确区分模拟发送
与真实外部投递，保留原始失败证据；没有真实账号连接或外部消息发送证明。
专项 `tests/im-platform-qq-drain.mjs` 使用原生 QQBot/GatewayConnection、真实
本地 HTTP token/gateway 和 RFC6455 socket，包含自然 RECONNECT、迟到查询、
延迟 close 握手、迟到 READY/消息、实际应用回调、失败 drain、重复重绑和新 OS
进程的持久 external 独占消费。夹具不替换 SDK start/stop/token/gateway 方法；
start/stop 的源码属于上述显式受维护补丁，不宣称仍是未修改的上游实现。

实际 polaris 安装与 MBot 绑定必须在补丁独立 QA、Host 修复、域准入和 outbox
交付后用官方安装/ConfigEditor 执行；现有服务仍保持原样。R5 不在本阶段范围。

当前证据见 [平台验收记录](im-platform-evidence.json)：9 项契约、13 项原有生命周期、
8 项真实 QQ SDK drain 专项及实际产物声明通过。固定产物为 `5.12.0-mbot.2`：

- tarball SHA-256：`6719550048e1e53a1b43875d69b8e84a543ac484a3bdec430397b41de76c8336`
- Host bundle SHA-256：`11c9bfeaa9252e282e54c05858fde73115c118635388f7578e9daffebc735255`
- 主构建：`/tmp/mbot-im-repair-eb9e-final-artifact/result.json`
- 独立 npm ci 重建：`/tmp/mbot-im-repair-eb9e-final-rebuild/result.json`，tarball 字节一致。
- 官方 rc.5 隔离安装：`/tmp/mbot-im-repair-eb9e-accepted/verified.json`；15 个修改源文件、
  2 个新增模块、295 个维护 SDK 文件、全部 822 个包文件、声明与 bundle 均匹配。
  安装后的 8 项真实 SDK 专项也通过，包含新 OS 进程重新加载持久配置/状态和独占 consumer。

8 项自然专项不替换维护 SDK 的 start/stop/token/gateway 方法；通用契约/配置夹具的
scripted transport 验证与它们分别记录。SDK 的 start/stop 源码属于显式维护补丁，
不宣称上游已有 drain。入站显式拒绝继续阻止不支持的附件进入应用回调；真正的
回调/关闭失败保留原 SDK/Runtime/Controller，不能用取消收据代替静止证明。

旧 QA-cd32c3e0 的自然 RECONNECT 失败探针、非自然探针及 hash 原样保留；
旧 `/tmp/mbot-im-repair-00ca-build-clean/result.json` 与
`/tmp/mbot-im-repair-00ca-dsh-install/verified.json` 未覆盖。初次夹具字段错误、
依赖 lock 不一致和排队旧产物的 hash 拒绝也保留，最终验证只使用上述稳定新产物。
真实账号连接、外部投递与 Polaris 部署交主代理后续；完整 npm test 交 Integration，
独立 re-QA 由 Supervisor 安排。R5、Bash SDK 缺口及扫描器清理继续暂缓。
