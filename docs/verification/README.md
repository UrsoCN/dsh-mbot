# 验证记录与证据索引

本目录集中存放发布检查清单、DSH SDK 兼容核验、0.2 开发周期的阶段验收记录以及机器可读的证据清单，与现行模块设计/契约文档（位于 `docs/{workspace,sessions,context,runtime,messaging,patches}/`）和历史归档（位于 `docs/archive/`）分开维护。

## 核验文档

| 文档 | 内容 |
|---|---|
| [0.2 开发周期与 IssueQ 阶段验收](0.2-acceptance.md) | `0.2.0-rc.1` 之后至 `0.2.0` 候选准备期间各里程碑的回归、四安装、Chromium GUI、IssueQ QA/CI 与保留失败记录 |
| [DSH SDK、原生生命周期与 undici 核验](sdk-compatibility.md) | rc.5 / alpha.2 / alpha.4 官方依赖、undici 漏洞公告与 P1 原生前置能力核验矩阵 |
| [插件发布与兼容检查](plugin-standard-review.md) | 包入口、版本/标签核对顺序、CI 矩阵与 `release-artifact` 校验和流程 |

## 机器可读证据清单

| 清单 | 对应说明与验证脚本 |
|---|---|
| [sdk-compatibility-evidence.json](sdk-compatibility-evidence.json) | 绑定官方 SDK tarball integrity、源码 SHA-256 与 undici 公告范围；由 `tests/sdk-compat.mjs` 读取 |
| [host-primitives-evidence.json](host-primitives-evidence.json) | 绑定 `dsh-mbot/host-primitives/rc5-v1` 原生报告与安装树 hash；由 `tests/host-primitives-preparation.mjs` 读取 |
| [host-security-evidence.json](host-security-evidence.json) | 绑定 `rc5-undici-8.14.1-v1` 官方来源、Node SHA-256 与 HTTP/SDK/安装回归摘要 |
| [im-platform-evidence.json](im-platform-evidence.json) | 绑定 `dsh-im@5.12.0-mbot.2` / `qqbot-nodejs@1.0.4-mbot.1` 构建、重建与 8 项自然 QQ SDK drain 证据 |
| [outbox-evidence.json](outbox-evidence.json) | 绑定可信 Host `replyOutbox` 的源码/包字节、5 处真实 SIGKILL 重启边界与依赖交付记录 |
| [p2-gui-validation.json](p2-gui-validation.json) | 绑定 P2 配置编辑 Chromium GUI 与四类安装的产品清单 hash、原生冷日志与 SDK 源码 hash |

## 复跑约定

- 常规回归与四类安装入口见根 [PLUGIN](../../PLUGIN.md#回归与安装验收)；早期 `0.1 / 0.1.1` 历史验收见 [0.1 档案](../archive/0.1-acceptance.md)。
- 历史记录中的 `/tmp/...` 路径为当时验收产物位置，清理后按对应测试脚本重新执行；所有 Host/Runtime、`/proc` 全进程写者核验、安装与 Chromium 测试不得并行。
