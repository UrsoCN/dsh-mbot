# 核心迁移兼容样本

从重构前提交 `93bf2cc` 的实际 jq 实现生成并冻结，不在测试时运行第二套旧实现。

- `outcomes.json`：162 个 v1–v6 接受/拒绝结果，覆盖 completed/cancelled/failed、字段丢失、原生执行错误、取消错误码与旧布尔记录。参考原 `lib/turn-outcome.jq` 以及恢复/回复读取器的组合表达式。
- `managed-meta.json`：12 个完整审计 meta 输出，参考原 `lib/turn.sh` 的生成表达式，覆盖 v1–v6、请求去重、Worker 故障和许可字段移除。

`tests/core.test.js` 将新核心和适配器输出与这些样本对比，并另行验证配置/CLI 协议。业务行为升级时保留旧历史读取样本，新写格式另增样本，不能通过覆盖旧期望来取消兼容。
