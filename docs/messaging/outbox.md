# 已验证回复的持久 outbox / ack

开发分支的可信 Host 门面 `runtime.replyOutbox(mailbox, transport)` 只消费
`ownerMailbox` / `conversationMailbox` 已有请求的回答，不创建另一个模型队列。
mailbox 必须由同一个活动 Runtime 签发；Cordis 的调用方代理通过 MBot 自己的
状态映射核对归属，不读取 SDK 私有注册表。适配器不能传入自称已验证的 reply、
任意目标或另一 Runtime 的 mailbox。

本实现使用固定 `@xmanrui/dsh-im@5.12.0` 上的维护版
`5.12.0-mbot.2`，契约为 `platformContractVersion: 2` /
`captured-route-v1`，详见 [IM 契约](../patches/im-platform-contracts.md)。上游原版没有这个
能力。生产账号绑定、域公开准入和 Polaris 部署由对应任务/主代理负责；本门面
不改变 reserved 闸门，也不将群/其他用户信封送进 ownerMailbox。

## 可信 Host 接线

`capturedReplyTarget` / `capturedReplyTransport` 从 `dsh-mbot/runtime` 导出。
目标包括 channel、IM accountId、认证 fingerprint 和完整 CapturedRoute：
eventId、messageId、conversationId、actorId、可选 threadId、capturedEvidenceHash。
工厂在首次 await 前复制并深冻结目标，以目标的规范 JSON hash 生成
`im-captured-v1:<hash>` replyRoute。可信绑定层必须在原请求进入原生 Inbox 前就
使用这个 replyRoute；改变原路线会被 mailbox 的原请求身份检查拒绝。

```js
// imHost 是维护版 Telegram/QQ 的可信 Host controller。
// capturedEvidence 已经通过 consumeInbound 捕获和 accepted 持久确认。
const transport = capturedReplyTransport(imHost, {
  channel: capturedEvidence.channel,
  accountId: capturedEvidence.botId,
  fingerprint: capturedEvidence.fingerprint,
  route: capturedEvidence.reply,
})
// boundMailbox 已通过可信绑定层核验主体，且 binding.replyRoute 等于
// transport.target.replyRoute。这里不创建、重发或改绑原请求。
const outbox = runtime.replyOutbox(boundMailbox, transport)
await outbox.enqueue(originalRequestId)
const result = await outbox.deliver(originalRequestId)
if (result.phase === 'delivered') {
  await outbox.ack(originalRequestId, {
    replyId: result.replyId, replyHash: result.replyHash,
    targetHash: result.targetHash, attemptId: result.attemptId,
    receipt: result.receipt,
  })
}
const status = await outbox.inspect(originalRequestId)
```

`enqueue`、`deliver` 和 `ack` 都重新走原 mailbox.receipt 的原生 Session 完整日志、
可达 Git audit、原 journal/持久 flush 核验。保存全部 reply、固定 audit 身份及
目标/正文/reply hash；observedHead 只是查询 cut，可随正常 Git 前进变化。
新查询与已保存信封不同、Git 不可达、原生来源/审计被改写、未结算 journal 或
当前脱敏规则改变信封时拒绝，错误码 `MBOT_REPLY_UNVERIFIED`。confirmed/ended
不能替代 Git 成功；无回答的取消不产生可投递内容。当前 IM 仅支持 1–4000
字符非空文本，超出限制在登记前拒绝，不截断或改变同一 replyId 的正文。

## 阶段与恢复

| phase | 持久事实及下一步 |
| --- | --- |
| pending | 已验证信封已登记，尚未允许外部调用 |
| claimed | 本次 attemptId 已 fsync，适配器可能已开始；不代表平台收到 |
| uncertain | 调用异常、unknown 或取得原 claim 锁后的中断状态；保留原目标和请求 |
| delivered | 维护 SDK 返回完整 confirmed、captured-route-v1、version 2 及 messageId，并已持久保存 |
| acked | 显式 ack 和已持久 provider receipt、replyId/replyHash/targetHash/attemptId 完全一致 |

inspect 只读阶段/身份/hash/回执元数据，不从 outbox 释放保存的正文。`verified=false`
表示当前原生/Git/journal 证明不再成立；原阶段仍保留，不能发送或 ack。查询
claimed 仅显示上次持久阶段，不以 PID 猜测外部完成。活跃 Host 持有每请求的内核
flock，另一个投递/ack 返回 `MBOT_LOCK_BUSY`，查询仍可观察已发布 claim。
关闭 Runtime 等待真正已接受的 outbox 操作结束并写回结果；caller 取消或断连
不作为静止证据。

新 Host 使用原 Session、原 requestId 和重新签发的同目标 transport。
取得原 claim 的内核锁后先保存 interrupted-claim uncertain，再签发本地新
attemptId。重试只调用维护 SDK 的 `replyChecked`：其 captured+accepted+账号
验证及持久 attempt 复用原正文和路线；已有结果重放原结果，attempt 有而结果
缺失返回 unknown，不调用底层平台第二次。本地 attempt 次数是核验/重试次数，
不等于外部发送次数。当前没有自动后台重投或凭空生成新 request 的策略。

SDK attempt 创建前 Host 崩溃，可以在原身份下完成首次发送；SDK 已写 attempt
但平台/结果未闭合时永久保留 uncertain，直到可信外部证明/后续契约能够确认。
SDK confirmed 已写而 MBot delivered 未写时，重启复用 SDK 回执补 delivered。
MBot delivered 已写后重试不再调用适配器；重复 ack 复用原记录。ack 不能为
uncertain 合成 messageId，也不证明最终用户阅读消息。

这是跨系统副作用的保守恢复契约，不承诺 exactly-once 或平台可用性。
QQ 的入站 redelivery 缺口、被动窗口/平台拒绝以及 Telegram 的 reply target
存在性限制仍按维护 SDK 契约处理。

## 存储边界

核心存储 `core/outbox/store.js` 无 DSH/Cordis 依赖，格式
`mbot-reply-outbox` / version 1。位置为原持久状态根的
`reply-outbox-v1/<workspaceHash>/<Bot+Session+rpcHash>/`，在 Bot Git 工作树外。
沿用 MBOT_STATE_DIR → XDG_STATE_HOME/mbot → DSH_HOME/mbot-state → 默认私有
状态根的选择；不将数据或副作用状态写入用户 profile。

目录 0700、文件/锁 0600、同 UID，祖先和文件拒绝软链。每请求固定 entry 和
不可变阶段文件，阶段 hash 链绑定 entryHash、前阶段、序号和完整 detail。
每次先原子写完整 current 阶段意图并 fsync，再发布阶段文件并 fsync 目录；
缺失最终文件时只复用完整 current 意图，持锁补原文件。缺失更早阶段、序号
空洞、current 与阶段冲突、版本变化、路线/hash 冲突均拒绝。锁 inode 不删除，
未发布临时文件保留，不作为恢复证明。不扫描/删除业务 journal，也不改变
写者、原生日志、Git 或 Runtime 恢复的既有边界。同权限 Host/维护者仍是可信
边界，不宣称哈希能对抗任意改写所有证据的同权限代码。

## 验证与交付状态

`npm run test:outbox` 是纯核心存储检查；原生入口使用
`node --test --test-name-pattern='^outbox' tests/runtime.test.js`。
所有原生 Host、/proc、包和安装检查必须在
`flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock` 下串行执行。
类型检查可独立运行。默认 npm test 包含核心 outbox 和原生专项。

原生专项包括真实维护版 TelegramController/TelegramApi（本地 transport）、
真实 Host SIGKILL 与新 OS 进程：SDK attempt 前、外部本地接受但缺 SDK 结果、
SDK 回执后、MBot delivered 后、ack current 意图 fsync 后/阶段发布前。测试
确认原 PID 退出、同 Session/原生事件前缀和 Git 不变、原目标/hash、零模型重放、
单次底层本地发送，以及持久 ack。源和包必须分别验收；本地 transport 回执
不是实际 IM 账号/外部消息证明。

本模块已通过独立 QA（`QA-d36e3435`）与确切候选完整 CI（`INT-b6f76a74` / `CI-d9e886e9`）交付至开发分支，源码与打包产物（`tests/outbox-package.mjs`）均验证上述 5 处真实 Host SIGKILL/重启/ack 边界；本地 transport 回执不替代真实 IM 账号部署。详细 SHA-256、日志与依赖交付记录见 [0.2 阶段验收](../verification/0.2-acceptance.md#2-issueq-独立-qa-与确切候选-ci-交付汇总2026-12-07) 与 [outbox-evidence.json](../verification/outbox-evidence.json)。
