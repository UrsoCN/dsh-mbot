# 核心迁移兼容样本

以下 JSON 样本从重构前提交 `93bf2cc` 的实际 jq 实现生成并冻结，不在测试时运行第二套旧实现；`golden-repo.js` 则是手工构造的布局样本，不能替代真实历史仓库迁移验收。

- `outcomes.json`：162 个 v1–v6 接受/拒绝结果，覆盖 completed/cancelled/failed、字段丢失、原生执行错误、取消错误码与旧布尔记录。参考原 `lib/turn-outcome.jq` 以及恢复/回复读取器的组合表达式。
- `managed-meta.json`：12 个完整审计 meta 输出，参考原 `lib/turn.sh` 的生成表达式，覆盖 v1–v6、请求去重、Worker 故障和许可字段移除。
- `golden-repo.js`：模拟 `0.1` / `rc.1` / `dev` 布局的数据仓库夹具，含自定义角色（`researcher`）、自定义 `AGENTS.md`/`SOUL.md`/`MEMORY.md`、已归档任务 `001`、历史 `transcripts/`、`dream-reports/` 与显式域 `VIEW.json`，验证部分布局兼容、只读视图、任务不复用 ID、transcript 归档、guard 回滚与恢复兼容。

`tests/core.test.js` 将新核心和适配器输出与这些样本对比，并另行验证配置/CLI 协议。业务行为升级时保留旧历史读取样本，新写格式另增样本，不能通过覆盖旧期望来取消兼容。

实际版本生成的数据与 Git 历史基线见 [historical-repos](../historical-repos/README.md)，测试不再用本目录的手工布局样本代替版本 CLI 生成证据。
