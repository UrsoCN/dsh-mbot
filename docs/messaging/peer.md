# 独立 Bot 异步 Peer 通信（P1 3b · Issue #5）

本模块提供跨独立 Bot 的异步、无锁、受权限与跳数/TTL 约束的 Peer 信封协议（`core/conversation/peer.js`）与可信 Host 桥接（`plugin/peer.js`）。

## 设计边界

- **维持 `botctl talk` 所有者独占**：绝不向受管 Bot 回合放开 `botctl talk` 或 `ownerMailbox`；也不将 DSH Agent Teams 用作跨 Bot 总线（避免混淆各 Bot 独立的 workspace、记忆、guard 与审计边界）。
- **显式 `visibility: 'peer'` 对话域**：目标 Bot 必须事先登记 `source.visibility === 'peer'`、`source.principalId === fromBotId` 且 `allowedSenders` 明确包含 `fromBotId` 的隔离域；未登记、已退役、自发消息一律拒绝（`MBOT_PEER_UNAUTHORIZED` / `MBOT_PEER_SELF_MESSAGE`）。
- **不创建/不激活 `reserved` 实体**：`peerBridge` 只向已存在且已附着的域 Session 投递；若目标域仍为 `reserved`，消息按原生 Inbox 排队，回复查询返回 `queued`，公开业务准入仍等待 P1 3a.1 与 3a.3 验收后放开。
- **异步无死锁**：`send()` 仅执行目标域 Inbox 投递与 `flush`，立即返回投递收据，绝不在持有发送方锁或回合租约的同时等待接收方模型执行。双向 `A ↔ B` 并发互发不会死锁。

## 信封契约（`schemaVersion: 1`）

| 字段 | 约束 |
|---|---|
| `fromBotId` / `toBotId` | 稳定 `bot-<uuid>`；禁止自发（`fromBotId !== toBotId`） |
| `requestId` | 非空、无控制字符、去首尾空白、≤256 字符 |
| `correlationId` / `causationId` | 关联链路 ID；`advancePeerHop` 继承 `correlationId` 并将 `causationId` 设为父信封 `requestId` |
| `hop` / `maxHops` | 默认 `maxHops = 4`（硬上限 `8`）；越界拒绝（`MBOT_PEER_HOP_LIMIT`） |
| `ttlMs` / `sentAt` / `expiresAt` | 默认 `300_000` ms（范围 `1000..86_400_000`）；派生跳数自动截断至父信封剩余 TTL；过期拒绝（`MBOT_PEER_EXPIRED`） |
| `kind` | `request` / `reply` / `notice` |
| `text` | 离开**发送方**边界前经 `captureSecrets` + `scrubText` 脱敏；UTF-8 ≤ 16 KiB，禁止 NUL |

正文投递至目标域 Inbox 时统一包裹为 `<mbot-peer-envelope schemaVersion="1">...</mbot-peer-envelope>` 非信任参考数据边界，不能覆盖目标角色协议或 Host 权限。

## 限流与审计

- `PeerRateLimiter` 按 `fromBotId->toBotId` 维护滑动窗口限流（默认 30 次 / 60 秒，超限报 `MBOT_PEER_RATE_LIMITED`）。
- `receipt()` 复用 `conversationMailbox.receipt()`，保留原生 + 可达 Git + journal 联合验证。
- `outbox()` 复用 `runtime.replyOutbox()`，返回独立 `dispose` 句柄供调用方管理生命周期。

## 验证

- `tests/core.test.js`：`Issue #5 peer envelope enforces hop limits, TTL expiry, allowlist, rate limit, secret redaction, and untrusted framing`（以及 `core remains independent of the Host and SDK`）。
- `tests/runtime.test.js`：`Issue #5 async peer bridge delivers bidirectionally without deadlock, redacts sender secrets, and preserves reserved/owner boundaries`。
