# 插件发布与兼容检查

当前包版本 `0.2.0`（发版准备就绪，待授权创建/推送 `v0.2.0`），已有完整版本标签 `v0.1.0`、`v0.1.1`、`v0.2.0-rc.1`。本文件维护发布核对流程，安装与验证入口见根 [PLUGIN](../../PLUGIN.md)，已交付版本见 [RELEASE_NOTE](../../RELEASE_NOTE.md)。不移动既有标签，不将本地提交、Git tag、GitHub Release 与 npm 发布混为一项。

## 包与入口

| 核对项 | 当前约定 |
|---|---|
| 版本 | package.json 与 lock 一致，有效 SemVer；tag 使用对应完整版本 |
| 共享依赖 | Host 不导入 client；DSH/Cordis 服务使用 peers，与实际 SDK 类型/源码一起验证 |
| bundle | 五个入口：mbot、tools、commands、runtime、ipc；bare 包根行附着 client |
| client | `dsh.client`、`./client` 与 lazy-CJS factory 随包，无安装时 build/prepare；已交付完整 Plugins 管理与配置编辑面板 |
| 资源 | 双 bin 及执行权限、`plugin/` 与类型、`core/`、`lib/`、`templates/`、`prompts/`、`patches/`、`ops/`、`cron/`、`locale/`、`skills/`、根核心文档与 `docs/` |
| 隔离 | key/.env、node_modules、临时日志/tarball 不入包；测试不使用用户真实 profile |

每次移动根文档或修改 files/export/资源后检查 `npm pack`，防止 README 或模块链接在安装包里失效。schema、handler 和组件通过不等于实际 Plugins/聊天区/重连/卸载验收；完整配置面板已通过 Chromium 全流程验证，见 [管理面板](../sessions/management.md)。

## 发布核对顺序

1. 明确发布范围，对照 DESIGN/TODO/RELEASE_NOTE 与实际代码；提交并检查干净工作树，不把待办写成已实现。
2. 核对 package/lock/公开声明、bundle/patch、平台与依赖矩阵；按变更执行 `npm test`、`npm run test:install`，必要时补对应真实 GUI/API 专项。
3. 在 `/tmp` 生成并检查包，确认必需文档/模板/可执行脚本齐全、无凭据或开发产物；安装源码链接、tarball、无开发依赖 Git fixture 和 Web tarball。
4. 核对 `refs/heads` 与 `refs/tags`，仅为尚不存在且已获授权的版本创建/推送完整 tag。已有 rc.1 不需为文档整理移动标签。
5. 根据实际授权发布到目标渠道；Git 远端可见的 tag/commit 已可用于 DSH 安装，GitHub Release 附件和 npm 发布各自独立记录。

```bash
git status --short
git tag --sort=-version:refname
npm pack --ignore-scripts --pack-destination /tmp
```

安装规范以 DSH 对应版本随包文档/类型为准。当前基线已升级并实测至 `0.3.0-rc.2`（2026-12-17）；原 `0.2.2-rc.5` 与更早标签安装证据保留在 [0.2 阶段验收](0.2-acceptance.md) 与 [历史档案](../archive/0.1-acceptance.md)。其他版本需重新核对。

## 兼容范围与 CI

`engines.dsh` 与 DSH peers 均固定 `0.3.0-rc.2`（含 `@deepseek-ai/dsh-session-store`）；扩大支持前补对应版本验收。Node 要求对齐该 DSH 发布包的 `^24.22.3 || >=26.13.1`，CI 覆盖最低版本 24.22.3 与 24 系列。历史 Node 22 验收只代表当时结果，不作为正式支持声明。Linux/WSL 与 GNU/Bash 工具依赖继续保留。

`.github/workflows/ci.yml` 已配置 tag push、pull_request 与手动触发；[随包模板](../../ops/ci.yml.example) 与其保持同步。Node 24.22.3 / 24 各运行 `npm test`，以及 source/tarball/Git/Web tarball 四种安装任务；每个任务独立 runner，Host/Runtime 保持串行。安装任务显式安装 DSH `0.3.0-rc.2` 与 pnpm `12.23.0`，不依赖开发机已有命令或 Corepack。checkout/setup-node/upload-artifact 使用固定 commit 的 v6（Node 24 runtime），只读仓库权限，失败日志保留 14 天。工作流本地验证与 GitHub 远端运行分别记录，推送后检查实际 Actions 结果。R5 性能测试暂缓；真实模型与浏览器作为专项，避免恢复全进程检查与 Chromium 并行。

2026-12-07 的 [SDK/安全核验矩阵](sdk-compatibility.md) 确认：DSH `0.2.2-rc.5` 固定 `undici@8.11.2`（24 条未修复公告），候选 `0.2.3-alpha.2` / `alpha.4` 固定 `undici@8.12.4`（13 条未修复公告，且 Node 要求提高至 `^24.22.3 || >=26.13.1`），而 2026-12-04 维护者公告要求 `undici@8.14.1`。2026-12-17 升级至 DSH `0.3.0-rc.2` 后，其 `@deepseek-ai/dsh-http-proxy@0.3.0-rc.2` 仍固定 `undici@8.12.4`（仍低于 `8.14.1`）；本仓库不以开发 override 冒充修复，现有 [受维护 Host 安全安装层](../patches/host-security-install.md) 仍只覆盖 `0.2.2-rc.5`，向 `0.3.0-rc.2` 的移植与组合验收保留在 [TODO](../../TODO.md)。

## Tag 候选产物与校验和

CI 的 `release-artifact` 只在 `refs/tags/v…` 上执行（含选择该 tag 的手动运行），并依赖两个回归与八个安装任务全部成功。产物包含 `dsh-mbot-VERSION.tgz`、`SHA256SUMS` 和 `release.json`，作为 Actions artifact 保留 30 天；GitHub Release 附件和 npm 发布仍是另行授权的操作。branch/PR 运行不生成版本产物。

[ops/release-package.mjs](../../ops/release-package.mjs) 核验 tag、HEAD、package/lock 版本与干净工作树，使用 `npm pack --ignore-scripts`，检查核心文档、入口/执行权限及私有文件排除，并从实际包字节计算 SHA-256 和 npm SHA-512 integrity。`release.json` 保存版本、tag、commit、文件名/数量/大小和 hash；这些是产物身份，不替代 CI 回归证据。目录必须位于仓库外且尚不存在，避免覆盖旧产物。

```bash
# 仅在已获授权、tag 与 HEAD 匹配的干净检出中运行
node ops/release-package.mjs --tag v0.2.0 --output /tmp/mbot-release-0.2.0
# 下载或解压 Actions artifact 后，在产物目录检查
sha256sum -c SHA256SUMS
```

`npm run test:release` 通过隔离 Git/tag 与真实 npm pack 核验版本/HEAD/脏树/缺失文件/私有文件拒绝、禁用 pack 脚本、checksum 及重复输出保护，并纳入 `npm test`。新增 client 构建链时重新验收 Git/source/tarball 与脚本授权，不为当前纯 JS 入口增加空 build 步骤。
