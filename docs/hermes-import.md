# Hermes 私人参考导入

`ops/hermes-import.py` 将离线 Hermes 备份转换为独立 MBot 数据仓库，并在仓库外保留原始资料、SQLite 历史和工作区 Git 历史。Python 只读取备份；Node 桥复用当前 `initWorkspaceLocked`、双数据锁、定向 Git 提交和 `lintWorkspace`，不加载 DSH/Cordis，不读取用户 profile，也不创建 Agent/Session、绑定 IM、安装插件或启用 cron。

此工具交付的是**历史参考与新数据仓库**。Hermes Session ID、消息、压缩摘要、旧 Git 提交和候选不具有 DSH 原生来源语义，不能用于 `recover`、Inbox、checkpoint、turn/Worker/维护证明。`legacy-import.json` 明确写入 `nativeHistoryImported: false`，新 Bot/Session ID 保持空值；身份名仅用于区分旧来源，后续 Host 登记仍走当前官方流程。

## 私有来源计划

需要 Python 3.9+（含 sqlite3）、Git、flock，以及明确选择的 Node >=24.9。Node 22 可以运行 Python 计划步骤，不能执行数据初始化/验证桥。示例路径是占位符，须由维护者根据离线备份填写，不使用 live profile。

在 Git 工作树外的 `0700` 设备目录保存 `0600` JSON：

```json
{
  "schemaVersion": 1,
  "memoryMaxChars": 3500,
  "evaluationCount": 60,
  "identities": [{
    "id": "hermes-a",
    "profile": "/srv/private-backups/hermes-a/profile",
    "workspace": "/srv/private-backups/hermes-a/workspace",
    "expectedCounts": { "sessions": 1, "messages": 2 },
    "documents": [
      { "root": "profile", "path": "SOUL.md", "kind": "soul" },
      { "root": "profile", "path": "memories/MEMORY.md", "kind": "role-memory" },
      { "root": "profile", "path": "memories/USER.md", "kind": "owner-memory" },
      { "root": "workspace", "path": "AGENTS.md", "kind": "reference" }
    ]
  }]
}
```

每个身份必须显式填写预计 Session/message 数量和 Markdown 选择；缺失文档直接拒绝，不自动回退或扩展选择。`reference` 只进入私人 wiki；`soul`、`role-memory` 和 `owner-memory` 每种最多一个，分别用于 Chief SOUL、Chief MEMORY 和根 MEMORY。Coder 保持当前模板。源 AGENTS/AUTONOMY 只能作为参考，当前模板 AGENTS 始终保留。完整源正文另外保存在私有归档。

```bash
python3 ops/hermes-import.py plan \
  --spec /srv/private-migration/spec.json \
  --output /srv/private-migration/conversion-a

python3 ops/hermes-import.py apply \
  --output /srv/private-migration/conversion-a \
  --node /opt/private-node/bin/node

python3 ops/hermes-import.py verify \
  --output /srv/private-migration/conversion-a \
  --node /opt/private-node/bin/node
```

`plan` 要求全新目录，固定工具/核心/模板 hash、两类来源的逐文件 SHA256/大小/权限和重叠来源清单。输出禁止位于任何 Git 仓库内（包括被忽略目录），禁止与框架或源重叠，拒绝软链接、非普通文件、路径穿越及不受支持的 Git 备份。重复 `plan` 不覆盖既有输出。

`apply` 持有不删除 inode 的私有 `import.lock`，先重验完整来源和框架，再转换。重新执行已完成的计划只运行只读验证，不新建提交。若工具或核心发生变化须用新输出重新计划；这也是保留旧转换证据的方式。工具不是同 UID 恶意进程的安全沙箱，不替代源备份的离线写者管理。

## 保存范围与归属

| 产物 | 保存方式与含义 |
|---|---|
| `plan.json`、`receipt.json` | Git 外的私有封存清单；含源 SHA/数量、转换版本和所有结果文件指纹；不具有原生恢复证明语义 |
| `result/archives/<identity>/originals/` | 原始常规文件，逐文件验证复制前后 SHA；`.env*`、常见凭据/密钥/配置文件不复制，仍记录排除原因与源指纹 |
| `result/archives/<identity>/history.sqlite` | 从 DB/WAL/SHM 的临时副本用 SQLite backup 生成一致快照，核验 integrity、sessions/messages 全列有序行 hash、数量和 orphan 数；其余表/压缩/active 标记保留 |
| `result/archives/<identity>/git/repo-NNN/` | 每个根/嵌套 `.git` 分别保存原对象、refs、HEAD、packed-refs、reflog；含不可达对象，核验 fsck、全部 refs 和可达提交数；不向新 MBot Git 导入旧 refs |
| `result/bots/<identity>/` | 新初始化的私人数据仓库，只提交模板、显式资料、来源元数据及预算配置；引用编号/原行范围/SHA 绑定每个 wiki 分片 |
| `result/evaluations/cases.json` | 50–100 条私人原文期望与权限测试，严格位于所有 Git 仓库之外 |

Git 归档不加载或复制源 config/hooks，不启用源 include、fsmonitor、remote、replace 或外部对象目录；只写固定的 bare config。Git index、暂存命令消息及其他运行元数据不作为恢复状态，排除项目仍留在原备份和源清单中。源浅克隆保留原 `shallow` 文件及每个 cutoff commit，清单标注 `historyBoundary: source-shallow`，只承诺保留备份中的可用历史，不 fetch 或假称缺失祖先已经恢复。linked worktree/submodule 的 `.git` 文件、alternates、commondir、grafts 和非 SHA1 格式拒绝，须先提供经独立核验的自包含备份，工具不猜测外部归属。

同路径同 SHA 的重叠资料在计划中列出每个身份/源根的归属，但各归档与数据仓库仍独立。共同祖先或同一工作区备份不授予共享记忆权限。工具不创建 `memory/shared`、域 VIEW、Bot registry、候选/业务 transcript 或新的原生审计。

原始 SQLite、Markdown 和历史 Git 对象可能继承旧敏感内容；它们仅保存在 Git 外 `0700/0600` 私有归档，不连接 remote、不打包、不进入模型上下文或输出日志。`.env` 和常见凭据文件本身仍只留在原备份。显式进入新数据 Git 的 Markdown 会使用源凭据文件中解析的值及常见 key/Bearer/私钥/URL 模式脱敏，绝不执行配置。凭据排除与收集共用同一文件规则：`.env*`、credentials/secrets/token/password/cookie/private-key、api-keys/keychain/keystore、config/auth/oauth、常见私钥与凭据配置均须安全解析或拒绝；命名的 Git 元数据文件同样检查，普通历史对象仍只作为私人归档。

固定凭据策略为 `credentialPolicyVersion: 3`，随 plan 的完整框架 hash 冻结。来源解析继续支持 UTF-8 dotenv 的字面赋值、严格 JSON（拒绝重复键/非有限数字）、YAML 的缩进映射/序列、JSON flow 值、引号/普通标量和确定的 literal/folded block，以及完整 Base64 PEM 私钥文本（额外加密 header 等未支持格式拒绝）。YAML tag、alias、merge、复杂 flow/折行与其他未支持语法拒绝；未知格式（包括命中排除规则的代码文件）、非文本/控制字节、超过 4 MiB、格式错误、过深结构和不能安全处理的短/非字符串凭据均返回固定错误码，不静默跳过。空配置、空字符串、null/布尔配置不生成凭据。字符串 `"null"`/`"false"` 仍按真实字符串处理。秘密字段向嵌套映射/列表传播；独立凭据 store 的普通字段名也不能隐藏值。

v3 的表示匹配由同一个实现用于文档脱敏、Git 前 payload/模板检查、实际工作树和全部可达 Git blob 检查：包括原始值，以及一层 JSON 字符串内容表示（有无外部引号均匹配）。每个字符允许 JSON 原字面字符、标准短转义、`\uXXXX` 大小写等价十六进制与混合转义；补充平面字符支持 UTF-16 surrogate pair，斜杠支持 `\/`。匹配只生成固定的字符模式，不执行资料、配置或脚本，不递归解码或承诺 Base64/URL/任意多层编码覆盖；PEM 正文仍由既有来源收集规则处理。脱敏合并重叠的命中范围，并保留原物理行边界；转义的 `\n` 不增加原行数。原 SHA、原文归档和评测对原行的核验继续保留。

`plan` 在创建输出前检查每个凭据来源，`apply` 在任何 Node 调用/新数据 Git 创建前重新检查全部身份的初始化模板（包括后续身份的碰撞）；每份 payload 还在 Node 初始化/提交前检查实际字符串内容与字段名，不通过再次 JSON 编码整体来替代正文检查。源文件通过 no-follow 打开，并核对读前/读后身份、大小和固定源 SHA。`verify` 按同一冻结规则重推文档并检查实际工作树和全部可达 Git blob，包含初始化提交与已从工作树删除的历史 blob。v1/v2 plan 在框架 hash 检查前返回 `CREDENTIAL_POLICY_CHANGED_REPLAN_REQUIRED`；需要新目录重新计划，不能改旧 receipt hash 或用新核心重封旧证明。旧 wikilink 转为普通文本，源指令明确标为参考。私有归档不能作为公开发布材料。

根 MEMORY 与 Chief MEMORY 同时检查合并的 150 行/配置字符预算，SOUL 5000 字符，wiki 按 180 行分片并执行当前 lint。主动资料同时按带来源 header 的原文和脱敏后正文检查，转义表示的脱敏不能隐藏原文超预算。超预算拒绝，保留全量私有来源；不截断事实或暗中增大运行预算。退出信息只含状态、数量和固定错误码，不转发 Git/SQLite/Node stderr 或私有正文。

## 私有评测

生成器从显式选择的真实 Markdown 中选取未脱敏的完整原文行，按文档分散取样并去重。每个 case 保存原身份、源文件 SHA256、行范围、期望原文 SHA、请求问题、允许域和请求域。约三分之二为原文召回，三分之一为另一个身份或群域的拒绝/不披露；没有权限自动升级。

期望的事实内容是逐字源引用，权限期望来自私人迁移策略。生成与验证会重新从私有原始归档重推全部 case；不足真实来源则拒绝，禁止用模板句填满数量。`sourceVerified: true` 表示原文匹配，`semanticReview: pending-owner-review` 保留所有者语义复核入口。`modelExecuted: false` 明确此阶段未运行模型，没有召回准确率、人格效果或实际域防泄漏结论。后续模型评测应在私有设备目录记录版本/模型/输入视图/回答和指标，不提交案例或回答到代码仓库/npm。

## 中断、验证与部署交接

转换活动阶段保留 `result/INCOMPLETE`；只有最终回执发布后才算完成，marker 已清除但回执尚未发布的中断也属于未完成。缺失/损坏回执、来源变化、输出变化或非私有权限均拒绝重入，保留全部现场。使用新目录重建计划，禁止人工删除 marker/改回执后宣称旧转换完成。转换不属于 MBot 业务事务恢复，也不调用 `recover` 或放宽原写者/锁/Git/原生日志边界。

回执只在源全量重验、结果文件/目录 fsync 后发布。`verify` 重验源与结果 SHA、SQLite 内容、每个旧 Git 仓库、当前 MBot Git HEAD/tree/协议/lint、全部评测来源，并确认验证本身不改变结果字节。它适用于尚未部署的冻结转换夹具；数据仓库部署后产生新提交时，应保留原夹具并单独核验部署来源链，不能让新业务状态冒充原转换回执。

验证入口：`npm run test:hermes`。合成测试覆盖 WAL、嵌套 Git/不可达对象、恶意源 config/hooks、凭据排除、重叠归属、原文期望、重复执行、源/结果篡改、权限/路径拒绝、数量/预算失败和 Node 22 拒绝；不把合成夹具当真实源验收。类型检查按项目原入口执行。若验证启动原生 Host/Runtime、恢复 `/proc`、浏览器或安装，按 [IssueQ 执行约定](issueq-execution.md) 使用共享 `validation.lock`；迁移工具本身不执行这些操作。

实际部署仍由主维护代理在独立 QA 后安排：保留原归档和 manifest，确认目标 Node >=24.9、当前 Host 能力与配置有效值，再通过 MBot 正式 import 登记新身份；IM 绑定、域权限、模型凭据和 cron 分别按已授权模块验收。离线转换不代表旧 Hermes Session 在 DSH 中恢复，也不证明 IM 路由或真实运行效果。

## 工具子阶段验证（2026-12-07）

IssueQ 续跑从 `polaris-migration-20261206T180600Z` 检查点恢复本模块工具、测试与文档，恢复前核对 `sha256.json` 的三项文件指纹；当前 SDK、数据配置与根部汇总文档保持集成基线。Node **24.9.0** 下重新执行 `npm run test:hermes`，16/16 通过；`npm run check:types`、Python/Node 语法与 `git diff --check` 通过。

原运行的一小时超时由 Supervisor 清理，不代表业务验收失败。原安装矩阵及远端转换属于原阶段证据；此工具子阶段不据此宣称当前提交已通过安装或真实源验收。后续真实源复验记录见下节：只读核验原 helper 退出、确切工具与来源 hash、已有 manifest/receipt 和 60 条原文评测，不重复全量转换、不覆盖原目录。真实 Host 安装、Bot 登记、IM/模型和所有者语义复核尚未执行。

## 实际来源复验（2026-12-07）

续跑使用与工具提交 `7765da5` 完全一致的 v3 冻结框架，通过共享 `validation.lock` 只读复验原转换，没有重新执行 `plan/apply`、全量转换或修改原目录。原 helper PID 28973/28975 已不存在；不凭消失的 PID 推断原出生身份，也未终止未知进程。检查到 v1/v2 使用不同 Python 工具版本，保留为原阶段证据，仅 v3 用于本次验收。

三份原始备份压缩包 SHA256 与设备清单一致；源文件清单全部匹配（u：profile 1105、workspace 2801；yuan：profile 908、workspace 2800）。两份 SQLite 的 integrity 均为 `ok`、orphan 均为 0，消息/Session 全列有序内容 hash 与归档一致。每个身份保存三个旧 Git 仓库：可用主历史 26 个提交，另两个浅克隆分别为 1 个；六个仓库的完整对象 fsck、refs/HEAD/提交数和 shallow cutoff 均通过，未 fetch。输出逐文件 SHA/权限、数据 Git HEAD/tree、当前模板协议与 lint 均匹配；verify 前后结果字节不变，当时规则已解析的凭据值检查通过；这不是新策略下完整凭据扫描的证明，后续 QA 缺陷与修复复验见下节。

| 原身份 | Sessions | Messages | 原文评测 | 来源清单 SHA256 |
|---|---:|---:|---|---|
| `u` | 238 | 5921 | 30（允许 20 / 拒绝 10） | `bfa63abcaedec29baa2bfa8db94878d82eef6dac89a6c900e63cab37294dd132` |
| `yuan` | 143 | 14522 | 30（允许 20 / 拒绝 10） | `69872617cd9f0733a14420e24ca3eb4e36bfc77b27f3cd05d792bad1682ee790` |

60 条案例全部从真实私人 Markdown 重推并匹配来源/原行/期望/权限域，各身份 30 条，共 40 条召回期望和 20 条跨身份/群域拒绝期望；`modelExecuted: false`，`semanticReview: pending-owner-review`。案例、原始归档和原文仍只在 Git 外的私有设备目录，不写入本仓库或 npm 包。此次确认的是原文来源与权限期望，未运行模型或证明召回质量。

封存指纹（`sha256` 字段按工具规范重推，区别于文件 SHA）：

- 框架：`692f763ebd38970874d81b0ca704660396aae450e83d2f10df6eb0cadca86444`。
- plan：`4838bc08736446ef56826b066ea5ba6ae1228ec00fed44fc318ba7d121185845`。
- receipt：`01984a2b3fba632c8a6044899a121a2912338c8af8cd5e2875b59da80ffe5b56`。
- evaluations：`ab551bb507aa7672c8b903de02512afc943e1175baa254c6ea87e88f0a112700`。
- 本次脱敏复验报告文件 SHA256：`854a7693da0592cead39d2295c47bd00291ae06dcc796f456adb8e2e741ca75d`，本地 QA 证据 `/tmp/polaris-verification-f80e127f/proof.json`；远端详细 manifest/receipt 与案例路径由原私有设备记录和运行日志定位，公开文档不包含正文或凭据。

远端验证使用既有独立 Node 24.22.3；设备记录的 `stagedNode.path` 是安装目录，初次将其当作二进制导致桥前失败，改用 `bin/node` 后才计为通过。二进制 SHA256 为 `8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f`。本地验证保持 Node 24.9.0 / DSH 0.2.2-rc.5 的维护基线。此次没有安装或登记真实 Bot，live profile、服务、账户、IM 绑定和 cron 保持原样；真实部署与所有者语义/模型评测继续由主代理独立安排。

本地包/安装复验：Node **24.9.0** 下 `npm pack` 确认 Python 工具可执行、Node 桥/核心/模板/模块文档齐全，且 tests、IssueQ、评测、私有归档和 Python 缓存不入包；解包后使用包内框架重新跑 16/16 迁移测试，夹具 `/tmp/mbot-hermes-package-f80e127f-823cjzzo`。四类实际 DSH 0.2.2-rc.5 安装/运行/卸载均通过，`flock /home/u/code/open_source/dsh-mbot/.issueq/validation.lock` 串行覆盖 source、tarball、Git、Web tarball；隔离安装产物 `/tmp/mbot-plugin-install.lGeHTn`，日志 `/tmp/polaris-install-f80e127f.log`。当前工具未改变 SDK/Runtime；类型与语法检查沿用本次工具子阶段结果，最终文档链接和 `git diff --check` 再次通过。完整业务回归、浏览器、真实模型与 R5 未在本任务执行，独立 QA 以最终提交及上述来源/包证据为准。

## 凭据收集缺口修复与部署阻塞（2026-12-07）

Repair 输入绑定 `RUN-8ffff9ef / polaris-migration / QA-487600cc`，基准 HEAD `ef72ea8c1216dbb1e63ff71acb97a62c9d46e031`；只修复 `HERMES-CREDENTIAL-COLLECTOR-GAP`，没有合入 QA 文档提交 `e751e3d`。原 QA 用合成 `credentials.json` 复现：文件虽被排除，值仍进入 SOUL/wiki Git。上述策略使这类来源和嵌套 store 参与脱敏，未知解析明确阻止 plan/apply；Git 写前检查与实际 blob 回归覆盖该缺口。

最终冻结版本的增强只读扫描确认真实源中有凭据值命中，未输出值或正文。旧 v3 的原框架/plan/receipt/源清单与结果 SHA/私有权限保持一致；对已成功解析的值，实际工作树和可达新 Git blob 没有命中。但两个身份均存在命中凭据排除规则的未知格式及不支持的 YAML，完整新规则无法通过，**旧 v3 不再作为可部署候选**。此前来源/SQLite/Git/60 案例验收是历史证据，不能覆盖这项失败。

新框架只放在另一个明确的私人设备目录，先核验完整框架与工具 hash，再从原封存 plan 的确切 spec/source 试建新 v4；plan 返回 `CREDENTIAL_SOURCE_UNSUPPORTED_FORMAT`，尚未生成转换目录、数据 Git 或新 receipt。没有重跑/覆盖旧 v3 apply，没有改写旧框架/core、原 plan/receipt 或备份文件。不能声称真实 v4 的 SQLite/Git/权限/60 案例和新 tracked 凭据排除已经验收。

剩余执行顺序：由 Supervisor 独立 re-QA 此修复；再对扫描拒绝的确切来源准备固定、仅当数据的解析规则或经独立认证的离线数据导出，保留全部原来源与字节。所有来源通过后，以另一个全新私人目录冻结最终框架并重新 plan/apply，核验原压缩包及逐文件 SHA、SQLite 全表内容、旧 Git/新 Git/私有权限、60 条真实原文与权限期望、实际工作树/可达 blob 和重复 verify。未闭合前不激活真实 Host/Bot，不将原文匹配当作模型质量或 native Session/Inbox/checkpoint 证明。


最终复验记录：源码与包内各 **25/25** 通过，Node **24.9.0**；QA 原 `/tmp/qa-polaris-credential-probe.py` 在源码与包内均返回 `created/verified`，合成凭据未进入任何 tracked 文件。回归另检查真实可达 Git blob（含已从当前工作树删除的旧凭据 blob）、原始归档字节、嵌套 JSON/YAML、PEM 裸编码正文、空配置/预算计数、解析拒绝、写前 payload/模板碰撞和重复 verify。类型、Python 语法、模块链接与 `git diff --check` 通过。源码包的 221 个文件逐项字节匹配；npm 对 64 个核心/模板文件做权限模式规范化，包与源码分别冻结自己的框架 hash，未重封任何旧 receipt。

最终策略扫描统计（只含数量/固定错误码，不能把已解析子集当完整无泄漏证明）：

| 身份 | 识别来源数 | 已收集不同值 | 未支持格式 | 未支持 YAML | 完整规则通过 |
|---|---:|---:|---:|---:|---|
| `u` | 15 | 4 | 7 | 1 | 否 |
| `yuan` | 15 | 6 | 8 | 1 | 否 |

实现提交 `12911578cb65b1c093e294f55e2d1593e75b2656`；源码冻结框架 SHA256 `db4b48cfd267596e6353587ee8d1a3d515c702cd5c0a7a219725de227aa5b8d1`，包内冻结框架 SHA256 `f612edeb8d3d2e2366d774b8957d65c55cb8cb13a6078ac52a635d65490bbebd`。增强扫描报告文件 SHA256 `f6bb4f540e5c6dfbfaaabbaad9a17ab0d5de9a8b90063d430217efbf01925cfc`；原 v3 来源复验报告文件 SHA256 `4f564d5c923cefeca301f4e388a87a2e87af3595c8c6dcbece47cb5366996cb6`。本地证据目录 `/tmp/polaris-repair-8ffff9ef`，远端最终框架独立保留在 `/tmp/mbot-hermes-migration-20261207-repair-8ffff9ef-v4-final/framework`；原 v3 与首次拒绝的 v4 均保留，最终新 plan 也在创建转换目录前拒绝。原压缩包三份 SHA、源清单、两份 SQLite 全表内容、六个旧 Git 与私有输出/60 案例已用原框架只读复验，属于来源证据，不能据此解除新凭据规则的部署阻塞。

所有需要串行的验证通过共享 `validation.lock`。未修改真实 profile/服务，未执行模型、Host 激活、IM/cron、tag/推送/发布；未重复完整业务 `npm test`，由 Integration 候选执行。后续由 Supervisor 对最终修复提交独立 re-QA，再按上述剩余顺序处理真实转换拒绝项。

## JSON 转义凭据修复与当前证据边界（2026-12-07）

本次 Repair manifest 绑定 `RUN-c1bce19f / polaris-migration / QA-bf12863c`，目标 HEAD `83cb9ba8fbdb646d9eabfe326a1685fa45819bbe`。权威 QA 的源码及逐文件字节核对包探针确认：原 credentials.json collector 缺口已经修复，但带引号/反斜杠的值以 JSON 字符串 literal 留在 SOUL/wiki，apply 与 verify 均误报成功。本次只修该表示缺陷，保留原 collector 和全部来源/锁/原生日志/Git/恢复拒绝边界。

当前固定表示策略升为 v3，脱敏、真实 payload 字符串、全身份初始化模板、实际工作树和可达 blob 使用同一匹配实现。支持上述 raw/单层 JSON/Unicode 等价表示在提交前脱敏或明确拒绝；不依靠最后 verify 才发现已经进入 Git 的凭据。旧 v1/v2 plan 不由新工具解释为完成，须新目录重计划，旧 plan/receipt/输出不改写。主动资料原文预算与原行/SHA 继续检查，不能用转义文本脱敏后的短掩码掩盖原文预算。

设备只读复验本轮未完成：一次 `BatchMode/ConnectTimeout=8` SSH 在 banner 交换阶段超时（退出 255），没有执行新的远端读取或转换。已从主仓库私有 inventory 与原 RUN 日志定位旧 v3；最新旧来源 proof `/tmp/polaris-repair-8ffff9ef/old-v3-provenance-proof.json` 文件 SHA 为 `4f564d5c923cefeca301f4e388a87a2e87af3595c8c6dcbece47cb5366996cb6`，旧增强扫描 proof `/tmp/polaris-repair-8ffff9ef/credential-scan-proof-final.json` 文件 SHA 为 `f6bb4f540e5c6dfbfaaabbaad9a17ab0d5de9a8b90063d430217efbf01925cfc`，仍是原阶段证据，未当作 v3 凭据表示策略的新复验。

u 的 7 个未知格式及 1 个 YAML、yuan 的 8 个未知格式及 1 个 YAML 继续阻塞。真实格式由下一 `polaris-format` 任务处理；本修复未豁免，未创建新的真实转换目录、改写旧 v3/v4/备份或 live profile/service，也未宣称可部署。格式全通过后才可按上一节的完整新目录转换与来源/SQLite/Git/权限/60 案例验收计划推进，原文匹配仍不等于实际模型评测。

本地验收证据保存在 `/tmp/polaris-escaped-repair-c1bce19f-rhuj8ju9`；源码与包分别执行完整迁移回归、原 QA collector/escaped 两个未经修改的独立探针，并用独立 JSON decoder 检查 canonical/all-Unicode/uppercase/mixed literal 的实际可达 blob。新增回归覆盖 quoted/backslash/Unicode/补充平面字符、原 SHA/原行与原文预算、后续身份模板碰撞的 Node 前拒绝、实际 payload 内容、已删除但可达的历史 escaped blob、旧策略 plan 拒绝和旧 receipt 不变。完整 `npm test` 与独立 re-QA 仍由 Integration/Supervisor 对实际候选执行。
