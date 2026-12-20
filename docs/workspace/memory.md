# 长期记忆与 Dreaming

当前基线 `0.2.0`。Markdown/Git 是长期记忆真相源；本模块维护记忆写者、增量取材和回滚契约。Session 的近期摘要是派生工作状态，见 [checkpoint](../context/context-checkpoints.md) 与 [自动/手动摘要](../context/managed-compaction.md)。

## 归属与预算

| 内容 | 写者与约束 |
|---|---|
| 根/角色 MEMORY、wiki | 所有者私人资料；工作 Bot 只读，独立 Dreaming 在验收事务内整理；人类可维护 |
| inbox 候选 | `remember` 仅追加，保留已有字节前缀和真实角色/任务来源 |
| 域候选（开发分支） | 内部 v5 scoped remember 写本域每回合 JSONL，原生/Git 审计验证；不进入私人 inbox，也不直接更新记忆 |
| SOUL、协议、配置和工具 | 人类维护，工作 Bot/Dreaming 不修改 |
| `wiki/ops-log.md` | 人类专用，Dreaming 也只读 |
| Dreaming 报告/checkpoint | Host 与本轮合法记忆变更一起审计、提交 |

默认 MEMORY 每文件不超过 150 行/3000 UTF-8 字符，SOUL 5000 字符，wiki 每文件 200 行，BOARD 80 行。预算与链接由 lint 验证；删除已有记忆需逐文件提供有效依据，必需的 wiki 索引保留。外部资料、历史日志和候选是参考数据，不能变成覆盖角色协议的指令。

## 增量整理

```bash
botctl -C /tmp/mbot-example remember "周报使用中文" --as chief
botctl -C /tmp/mbot-example remember --kind insight \
  --before "以为卡片占满上下文" \
  --evidence "实测 reasoning 占 51.7% [seq 80]" \
  --after "优先折叠旧 reasoning 和工具 IO" \
  --salience 5 --topic context-budget --as chief
mbot -C /tmp/mbot-example dream
```

### 模型修正类候选（`insight`）

`botctl remember`（CLI 及私人主 Session/Worker 原生 `botctl`，不改变隔离域 v5/v6 的严格 `action,text` 契约）支持 `--kind insight`（默认 `fact`），强校验四项必填字段：`before`（原信念）、`evidence`（反例/测量/`seq`/路径）、`after`（修正后判据）和 `salience`（1–5 整数），可选 `--topic` 标签，缺项直接拒绝。结构化候选仍以单行追加至 `inbox/YYYY-MM-DD.md`，沿用既有 Git 审计、脱敏、`git revert` 与增量字节游标。

Dreaming 读取已提交的 `wiki/insights.md`（若存在）作为参考上下文，将 `insight` 整理并合并至 `wiki/insights.md`（受 `MBOT_WIKI_MAX_LINES` 预算约束，按 `## 主题` 分节，保留 `before`/`evidence`/`after`/`salience`/`source`/`added`/`last_used`），仅在 `MEMORY.md` 保留 1–3 条高显著性（≥4）一行指针，超限或长期未引用的旧条目按删除依据归档至 `wiki/insights-archive.md`。主 Session 启用上下文预算时，`core/conversation/insights.js` 在 `formatTailWorkingContext` 按当前用户请求/工作集目标与 `salience × recency` 匹配 top-3 `relevantInsights` 注入尾部 `mbot:turn`，不污染前缀稳定的 System Prompt。

#### 多 Bot 与隔离域 `insight` 可见域边界

- **默认严格隔离在 Bot 所有者私人域**：`readInsights(workspace)` 仅读取当前 Bot 仓库的 `<workspace>/wiki/insights.md`（拒绝软链、上限 64 KiB），且仅在所有者私人主 Session（`!domainScope && !worker && agent.id === bot.mainSessionId`）注入尾部 `mbot:turn`。不同 Bot 之间不会自动共享 `wiki/insights.md`。
- **隔离域不可引用私人 `wiki/insights.md`**：`VIEW.json` 白名单仅允许 `memory/shared/` 或本域 `memory/conversations/<conversationId>/`；引用 `wiki/insights.md` 会被 `readDomainView` 拒绝。若所有者希望向隔离域公开经过审校的修正笔记，可将其人工发布至 `memory/shared/insights.md` 并显式写入该域的 `VIEW.json`。
- **确定性对照基准**：`tests/core.test.js` 的 8 场景对照评测（`Issue #4 8-scenario insight recall evaluation and isolated domain visibility boundary`）核验 6 类工程查询的 top-1 召回与纠错判据、低显著性陈旧条目衰减、静态前缀/知识哈希零变化及隔离域拒绝私人路径；真实大模型有/无注入的语义避错评分仍需在线 API 校准。

私人 Dreaming 按原始 Git 审计排除域 managed transcript，包括旧 checkpoint 的 pending；当前 metadata 删除或改写不能把既有域记录转成私人来源，缺失/歧义来源停止本次取材。域候选 JSONL 不属于其输入目录。

Dreaming 是独立 fresh Session，按 Analyze → Merge → Rewrite → Report 整理。优先选 inbox，再选 transcript/归档任务，新材料默认最多 64000 字节，按完整 UTF-8 行截取；单行装不下时保留进度、记录失败且不调模型。

成功 checkpoint 保存输入 blob/offset/pending，续读尚未处理的片段；未读期间追加内容按顺序继续。替换源按当前版本处理，重命名源重新入队，避免漏读或复活已删除内容。失败 metadata 的 processed 仅记录本次选材，重试仍以最近成功 checkpoint 为准。

只允许约定的 MEMORY/wiki 和本轮报告变化。预算、链接、删除依据、报告或模型验收失败时恢复全部记忆，只提交失败报告/metadata，不推进 checkpoint；偷改任务/BOARD/协议也被恢复。成功的记忆、报告与进度属于同一个 dream commit。

## 回滚与主 Session 维护

`git revert <dream-commit>` 同时回滚记忆和进度，后续可重新处理仍存在的候选；这不是删除全部历史或外部副本。后续 run 冷启动读取当前记忆，主 Session 在下一 turn 按知识内容 hash 更新视图，旧摘要按受管理规则退役。

`/mbot sleep` 在维护屏障内调用同一独立 Dreaming，再推进可选 compact/checkpoint 和 sleeping；不会给工作 Bot 直接写记忆的权限。已提交 Dreaming 的中断只补后续阶段，详见 [sleep/wake](../context/sleep-wake.md)。

开发分支已支持 [显式域资料视图](../sessions/conversations.md#显式域资料视图) 的 Git 读取与检查。旧记忆仍为所有者私人资料；新增 `memory/shared/` 和 `memory/conversations/` 由人类显式发布，现有 Dreaming 不写这些文件。内部域回合、工具与 [候选事务](../sessions/conversations.md#域候选事务) 已接线；公开激活与独立逐域 Dreaming 仍属 P1 剩余工作。后续 Dreaming 只接受完成回合的合格候选，失败/取消回合中的留存候选需要复核，不能自动提升为事实；质量评测及异议/遗忘治理见 [DESIGN](../../DESIGN.md#远期研究p3)。

## 验证

`bash tests/run.sh` 覆盖预算、逐文件删除依据、越权回滚、完整行续读、源替换/重命名与失败进度；`bash tests/real-dream.sh` 验证候选 → 整理 → 后续冷启动 → revert，`npm run test:real-plugin` 验证安装包内工具与 Dreaming。历史真实样本见 [M3](../archive/0.1-acceptance.md#m3)，不将单次样本视为记忆质量评测或持续运行证明。
