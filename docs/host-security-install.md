# rc.5 受维护 Host 安全安装层

核验日期 **2026-12-07**，当前产物为 `rc5-undici-8.14.1-v1`。这是本仓库维护的 Host 安装层，不是官方 rc.5 已修复的声明，也不是插件开发依赖 override。必须使用受维护启动入口；部署须由主代理审核后执行；本工具只准备新的 `/tmp` prefix，不修改已有 Host、HOME、真实 DSH profile、服务或账户。

## 官方来源与补丁范围

本次重新查询 npm 的 DSH `latest/next=0.2.2-rc.5`、`alpha=0.2.3-alpha.4`。HTTP proxy 仍分别固定 undici `8.11.2` / `8.12.4`，因此没有选用 alpha。官方 Node 要求 rc.5 为 `>=24.9.0`，alpha.4 为 `^24.22.3 || >=26.13.1`。此前 SDK 行为及缺失原语见 [SDK 核验](sdk-compatibility.md)。

[undici 维护者公告](https://api.github.com/repos/nodejs/undici/security-advisories?per_page=100) 返回 75 条公告。2026-12-04 的 13 条适用公告要求 `8.14.1`，例如 [ProxyAgent 凭据泄漏](https://github.com/nodejs/undici/security/advisories/GHSA-qfv9-2fjm-5p4m)、[跨源重定向 TLS 校验绕过](https://github.com/nodejs/undici/security/advisories/GHSA-fgj4-8x8v-fqhm)、[EnvHttpProxyAgent TLS 选项丢失](https://github.com/nodejs/undici/security/advisories/GHSA-5p8q-mfqp-v63m)。`undici@8.14.1` 的 [官方发布元数据](https://registry.npmjs.org/undici/8.14.1) 声明 Node `>=22.19.0`，低于 rc.5 Host 的下限。其 SHA-512 integrity 为：

```text
sha512-mZ8eZekRw1Cv94xAigmXNwZJqvLz8VSt4w61TYkf61twqjTMog818vNzOIbnnuUeyWE5VrKQHG3607WVwRHEGQ==
```

实际 rc.5 还有 `dsh-web-fetch-http` 与 `dsh-experimental-liveshare` 固定 `8.11.2`。只修 HTTP proxy 会留下旧副本。本层对以下三个官方发布包做相同的 `/dependencies/undici` 精确版本编辑，从 `8.11.2` 改成 `8.14.1`：

- `@deepseek-ai/dsh-http-proxy@0.2.2-rc.5`
- `@deepseek-ai/dsh-web-fetch-http@0.2.2-rc.5`
- `@deepseek-ai/dsh-experimental-liveshare@0.2.2-rc.5`

三个包的 JS、源码、公开类型、exports 及其他依赖均保留官方字节。补丁包保留 SDK 版本用于精确依赖解析，受维护身份由独立 layer ID、tarball hash、锁和安装回执标识，不能只看 `dsh --version` 区分。

## Node 自带 Web API 与必需入口

只替换 npm 依赖仍会保留 Node 自带的旧 fetch/WebSocket：实测 Node 24.9.0 内置 undici 7.16.0，24.22.3 内置 7.30.2；重新读取 Node 官方发布源码，24.23.0 内置 7.30.2，26.14.0 内置 8.12.4，均早于 2026-12-04 所列修复。因此本层还提供 `maintained/bin/dsh`：通过 Node `--import` 在 Host/plugin 导入前执行 [fetch-preload.mjs](../ops/host-security/fetch-preload.mjs)，调用修复版 undici 的公开 `install()`，统一 fetch、Headers、Request、Response、FormData、WebSocket 及相应事件 API。此过程只影响该 Host 进程，不改变 Node 二进制或外部程序。

[launcher.sh](../ops/host-security/launcher.sh) 最终 `exec node ...` 原生 DSH entry，不保留代理父进程，不改变 Host 的 PID、信号、写者或恢复语义。**安装后直接运行 `maintained/node_modules/.bin/dsh` 会绕过这层 Web API 修复，不能作为受维护入口。** 应把 `maintained/bin` 放在 PATH 前，或显式运行 `maintained/bin/dsh`；可通过 `node ops/host-security/verify.mjs --prefix <maintained>` 在启动前复核安装字节。

[host.json](../ops/host-security/host.json) 固定入口/预加载 hash 与原生 SDK 相对路径；安装时保存为 `mbot-host.json`。MBot 的只读 SDK resolver 识别该精确布局并检查入口 hash，再使用原 rc.5 SDK；这只是路径识别，不据此开放生命周期能力，也不替代完整安全回执。原生 journal、日志、锁、Git、来源与恢复契约均不变。

## 可复核产物与组合接口

[ops/host-security](../ops/host-security/package.json) 是独立 Host 安装项目，根插件的 peers/engines/devDependencies 不变；不含 overrides。三个 patched tarball 是该安装项目的直接依赖，官方 `@deepseek-ai/dsh` 对相同版本的依赖解析到这些包。`package-lock.json` 固定全部传递包的版本、官方下载 URL 与 SHA-512；`original-package-lock.json` 固定未改动的对照 Host。两锁中三个补丁包及 undici 以外的项完全一致。

- [sources.json](../ops/host-security/sources.json)：官方来源、原包 SHA-256/SHA-512、源码逐文件 hash、75 条官方公告的适用范围、补丁/manifest/锁/入口/预加载 hash。
- [patch.json](../ops/host-security/patch.json)：逐包 JSON pointer、编辑前后 package.json hash、确定性打包格式及产物 SHA-256。
- [prepare.mjs](../ops/host-security/prepare.mjs)：下载并校验原包，应用精确编辑，按固定元数据重打包，执行两套锁的 `npm ci --ignore-scripts`，核验所有包和实际解析位置。
- [verify.mjs](../ops/host-security/verify.mjs)：重新核对锁、原始源码、产物和已安装字节，拒绝回执后变更。

这些机器可读描述与 `artifacts/*.tgz` 是后续 Host 原语补丁的组合接口。组合安装者须保留每层来源、前后 hash 与完整最终锁；若两个层编辑同一包，先核验两层写集和官方共同基线，再产生新的最终 tarball/hash，不能覆盖安装目录、忽略旧 hash 或宣称另一任务已验收。此层不改暂停、wake、贡献者隔离、Bash、原生日志、写者、锁、Git 或恢复契约。

## 隔离准备与验证

前置为 Node 24.9+、npm、GNU tar/gzip、Git、Bash、jq、flock、awk、timeout；HTTP 夹具另需 openssl。完整锁包含 `pnpm@12.23.0`，不依赖全局 pnpm。所有准备/原生/安装验证均持仓库共享验证锁。准备拒绝已有输出目录、软链祖先及 `/tmp` 以外路径；失败留下私有产物且不写成功回执，下一次使用新目录。

```bash
flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node ops/host-security/prepare.mjs --output /tmp/mbot-maintained-host-NEW

node ops/host-security/verify.mjs --prefix /tmp/mbot-maintained-host-NEW/maintained

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/host-security-http.mjs --prefix /tmp/mbot-maintained-host-NEW/maintained

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/sdk-compat.mjs \
    --dsh /tmp/mbot-maintained-host-NEW/maintained/bin/dsh \
    --security-layer /tmp/mbot-maintained-host-NEW/maintained

flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/host-security-validation.mjs --prefix /tmp/mbot-maintained-host-NEW/maintained regression
flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock \
  node tests/host-security-validation.mjs --prefix /tmp/mbot-maintained-host-NEW/maintained install
```

也可一次持锁执行 `bash tests/host-security-all.sh /tmp/<fresh-output>`。可选环境变量 `MBOT_SECURITY_NODE24` 指向已验证的 Node 24.22.3，增加第二个 Node 的 HTTP/SDK 检查。

最后两个命令针对 IssueQ worktree 的既有 ignored `node_modules` 软链：临时只替换本 worktree 的链接，使整个 MBot 回归直接使用受维护 Host SDK，并在退出时恢复。共享 node_modules 只读；TypeScript 来自原开发依赖，运行与安装使用受维护 Host 的 SDK/dsh/pnpm，验证子进程通过隔离 `NODE_OPTIONS` 预加载同一修复 Web API。普通源码 checkout 的 node_modules 若是目录，脚本会拒绝，应在隔离测试 checkout 中显式准备依赖链接。运行期间不要手工改该链接；强制杀死验证进程后须核验并恢复链接再继续。

`preparation.json` 保存两 Host 的包/文件 hash 与实际解析路径。后续 `verify` 检查安装字节、补丁 hash 和回执一致；准备成功不代表完整兼容通过。HTTP 验证使用真实 Web launcher、全本地 HTTP forward proxy/HTTPS CONNECT 与临时 CA，检查代理凭据不进入 origin、重定向凭据剥离、TLS 名称拒绝、NO_PROXY/loopback、独立 dispatcher、子进程环境及嵌套释放。SDK 验证保留原 rc.5 来源断言，只在显式给出匹配的安全层回执时接受修复依赖；默认模式仍要求原官方依赖。

## 当前验收记录

固定来源、完整锁、实际隔离安装及两套安装字节比较通过；677 个当前 Linux x64 平台包的版本/integrity/文件 hash 封存于 `/tmp/mbot-maintained-host-security-20261207-final-v2/preparation.json`，未知包及 bundled 字节也复核。原版对照使用 8.11.2，受维护 Host 使用 8.14.1，所列官方公告适用数分别为 24 / 0。纯测试 5/5、Node 24.9 类型、模块链接和 npm pack 文件清单通过。

真实 Host HTTP 检查及 Node 24.9 原生 SDK 矩阵通过。实际启动器证实 Web APIs 来自 8.14.1，HTTP 使用 forward proxy、HTTPS 使用 CONNECT；NO_PROXY/loopback、凭据剥离、TLS 名称拒绝、dispatcher/子进程环境/释放通过。SDK 仍是原官方 rc.5 字节，warm maintenance 与崩溃后原 Inbox 保留通过；原生暂停/cold wake/每域贡献者缺口未改变，不开放额外 conversation。

首轮完整 Node 回归 398 项中 396 通过、1 失败、1 个真实模型用例跳过。失败是验证器全局 `umask 077` 改变了刻意不安全的 IPC 权限夹具；验证器恢复普通测试权限语义，生产 IPC 和恢复检查不变，修正后完整重跑通过：Node 398 项中 397 通过、1 个真实模型用例跳过，0 失败；64 项 Bash 检查（16 integration、15 runtime、11 dream、8 schedule、14 ops）全部通过。

最终源码、tarball、Git fixture 与 Web tarball 四种实际安装/激活/工具/命令/事务/恢复/卸载均通过，使用受维护 Host 与其 pnpm，完整日志 `/tmp/mbot-host-security-validation.hvkeM0/install.log`；回归日志 `/tmp/mbot-host-security-validation.KFIrYk/regression.log`。Node 24.22.3 的 HTTP/原生 SDK 矩阵另行通过，最后重新核验安装字节与回执一致。Node 24.22.3 未重复完整 MBot 回归/四种安装；完整矩阵在 Node 24.9.0 验收。

首次 HTTP 夹具仅接受 CONNECT，而 undici 8.14.1 的默认 HTTP 代理改为 forward，返回 405；夹具接通标准 HTTP forward 后通过，并仍验证 HTTPS CONNECT，不修改 Host API 来迁就夹具。早期确定性 archive 的 umask、npm 双配置路径及历史公告语法拒绝均在成功前修正；失败目录和首次完整回归日志保留，不将失败记为通过。

固定来源、官方 Node 二进制 SHA-256、实际结果路径/hash 和当前状态见 [验收证据](host-security-evidence.json)。失败产物均保留，没有移除原生日志、写者、锁、Git 或恢复证明来放行。当前仅准备隔离安装，尚未独立 QA、远端 ARM64/真实 IM 或生产部署；部署仍交主代理审查。

Worker 已封存完整验收并提交 `ec5f0e3`，随后触及 IssueQ 一小时时限，未发布 Completion。Supervisor 在新隔离工作树恢复该确切提交，逐项核对准备、两版本 HTTP/SDK、完整回归与四类安装报告的 SHA，再执行类型及实际安装字节/回执验证。未重复不变的完整矩阵；新检查通过后交回独立 QA。
