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

验证入口：`npm run test:hermes`。合成测试覆盖 WAL、嵌套 Git/不可达对象、恶意源 config/hooks、凭据排除、重叠归属、原文期望、重复执行、源/结果篡改、权限/路径拒绝、数量/预算失败和 Node 22 拒绝；不把合成夹具当真实源验收。类型检查按项目原入口执行。若验证启动原生 Host/Runtime、恢复 `/proc`、浏览器或安装，按 [IssueQ 执行约定](../archive/issueq-execution.md) 使用共享 `validation.lock`；迁移工具本身不执行这些操作。

实际部署仍由主维护代理在独立 QA 后安排：保留原归档和 manifest，确认目标 Node >=24.9、当前 Host 能力与配置有效值，再通过 MBot 正式 import 登记新身份；IM 绑定、域权限、模型凭据和 cron 分别按已授权模块验收。离线转换不代表旧 Hermes Session 在 DSH 中恢复，也不证明 IM 路由或真实运行效果。

## 验证与当前状态

- **工具测试**：`npm run test:hermes` 在源码与打包产物内均通过 25/25 项合成与安全回归，覆盖 WAL、嵌套 Git/不可达对象、恶意源 config/hooks、凭据排除、JSON/Unicode 转义凭据脱敏与可达 blob 检查、`credentialPolicyVersion: 3` 旧策略拒绝与重复 `verify`。
- **真实 Polaris 备份状态（阻塞中）**：2026-12-07 增强凭据策略扫描确认，`u` 与 `yuan` 真实备份各含 15 个凭据来源，其中 `u` 存在 7 个未支持格式 + 1 个未支持 YAML，`yuan` 存在 8 个未支持格式 + 1 个未支持 YAML；**旧 v3 转换不再作为可部署候选，部署保持阻塞**，须先补齐受控数据解析规则后在全新私有目录重走完整 `plan → apply → verify` 并通过全部可达 Git blob 核验。
- 详细阶段复验指纹、QA 缺陷修复与保留证据见 [0.2 阶段验收](../verification/0.2-acceptance.md#各项详细实测与保留失败记录)。
