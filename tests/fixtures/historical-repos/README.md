# 实际版本 CLI 生成的冻结仓库

三个 Git bundle 来自固定源码版本的实际 `mbot`/`botctl`：`v0.1.0`、`v0.2.0-rc.1` 的 commit，以及开发提交 `6af582f`。每个仓库经过 init、自定义协议/角色的人工提交、任务创建/结果/完成/归档、boot、headless run、Dreaming 和 lint，前两者各包含 8 个提交；开发版另有第 9 个由人类发布域资料/VIEW.json 的提交，该固定视图由对应版本的实际 readDomainView 验证。模型使用 [本地脚本](../../historical-model.mjs)，不访问外部 API；transcript、meta、Dreaming 报告和 checkpoint 均由对应版本 Host 生成，而不是手写布局样本。

`manifest.json` 冻结来源 commit、生成时间、完整提交顺序、bundle SHA-256、模型 hash、各成功 CLI 调用的参数/stdin/stdout hash、最终 HEAD 和应保留的文档 hash。日期是实际生成时间，不代表这些 Bot 曾长期运行，也不宣称来自用户生产数据。

`tests/plugin.test.js` 校验 bundle/hash/完整 Git 历史，在独立目录克隆后用当前 CLI 读取、对话提交和 Dreaming，再通过 Host 数据回合造成中断并沿公开 recover 恢复，检查单次提交、PAUSED、自定义协议/角色和原 bundle 不变。这里的恢复契约为 data-subprocesses；域视图的固定范围与跨 Bot 拒绝同时验证；原生 Session、额外域激活、Worker/compaction 的历史联合验收继续单列，不能由这些样本推导完成。

冻结样本不在测试时重新生成。显式再生成使用 `node tests/generate-historical-repos.mjs /tmp/NEW_DIRECTORY`；生成器拒绝覆盖已有 manifest 或 bundle，失败保留隔离目录。新的生成时间/run-id 会产生新的 Git 对象，须另行审核，不能为了通过测试覆盖旧期望。历史源码只用于生成数据，不混入当前执行管道。
