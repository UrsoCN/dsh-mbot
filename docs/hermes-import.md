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

原始 SQLite、Markdown 和历史 Git 对象可能继承旧敏感内容；它们仅保存在 Git 外 `0700/0600` 私有归档，不连接 remote、不打包、不进入模型上下文或输出日志。`.env` 和常见凭据文件本身仍只留在原备份。显式进入新数据 Git 的 Markdown 会使用源 dotenv/配置中解析的凭据值及常见 key/Bearer/私钥/URL 模式脱敏，绝不执行 dotenv。无法安全处理的短凭据拒绝。旧 wikilink 转为普通文本，源指令明确标为参考。私有归档不能作为公开发布材料。

根 MEMORY 与 Chief MEMORY 同时检查合并的 150 行/配置字符预算，SOUL 5000 字符，wiki 按 180 行分片并执行当前 lint。超预算拒绝，保留全量私有来源；不截断事实或暗中增大运行预算。退出信息只含状态、数量和固定错误码，不转发 Git/SQLite/Node stderr 或私有正文。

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

原运行的一小时超时由 Supervisor 清理，不代表业务验收失败。原安装矩阵及远端转换属于原阶段证据；此工具子阶段不据此宣称当前提交已通过安装或真实源验收。下一阶段只读核验原 helper 身份/退出、确切工具与来源 hash、已有 manifest/receipt 和 60 条原文评测，不重复全量转换、不覆盖原目录。真实 Host 安装、Bot 登记、IM/模型和所有者语义复核尚未执行。
