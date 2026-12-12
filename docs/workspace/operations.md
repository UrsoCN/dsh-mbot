# 运维与持续运行

当前基线 `0.2.0-rc.1`。cron、备份、clone 冷启动和人工观察工具已交付；**至少 7 天真实调度观察尚未完成**。主 Session 的维护生命周期见 [sleep/wake](../context/sleep-wake.md)，事务中断见 [Runtime 恢复](../runtime/runtime-recovery.md)。

## 定时运行与日志

[cron/mbot.crontab.example](../../cron/mbot.crontab.example) 每两小时 tick，03:17 先 archive、成功再 dream。部署前调整绝对路径/PATH/工作区，框架不自动安装生产 cron。`ops/cron-run.sh` 固定目录并记录空闲、锁忙、PAUSED、失败等真实结果；退出 0 也可能代表跳过，需核对报告。

日志默认在 `${XDG_STATE_HOME:-$HOME/.local/state}/mbot/logs`，每次独立文件、权限 600，不能位于数据仓库、框架或 DSH_HOME 内。凭据放被忽略且私有的 DSH_HOME/.env，不写 crontab 或 argv；入库和运维输出脱敏，原始日志按私有证据处理。

### Headless 沙箱模式与降级诊断

headless `run` / `tick` / `dream` 默认使用安全权限 `MBOT_HEADLESS_SANDBOX=workspace-write`（允许枚举：`read-only` / `workspace-write` / `danger-full-access`，可通过 `.mbot/config`、环境变量或管理面板显式配置，框架绝不静默提权）。若宿主机缺少 bubblewrap/userns/Landlock 导致 DSH 拒绝在 `workspace-write` 下执行 bash，`renderAudit` 会检测 `SANDBOX_UNAVAILABLE` 并在 `meta.json` 记录 `sandbox_mode`、`sandbox_degraded: true` 与 `sandbox_degraded_calls`，同时在 CLI/cron 输出及 dream 报告的 `## 宿主验收` 段打印显式告警，避免静默失去 bash 核对能力。若运行环境已由容器或外部隔离层托管，可显式配置 `MBOT_HEADLESS_SANDBOX=danger-full-access`。

## 可选备份与 clone 冷启动

`MBOT_PUSH_AFTER_DREAM=0` 默认关闭推送。开启后，成功 dream 在本地提交后推既有 upstream；不提示输入凭据。无 upstream、目的 URL 改变、拒绝或超时都保留本地成功，详情记录在忽略的 `.mbot/runs/*.push.log/.push.json`，超时最多额外等待 5 秒强制结束。

`ops/recover.sh` 克隆到 `/tmp`，清空 grants/关闭 push，先 lint，再做 Chief 只读冷启动，检查成功 transcript、零违规和数据未变。它验证 Git 数据/长期记忆可冷启动，不替代恢复原生 Session、Bot 绑定或活动 turn/维护 journal。原数据不被覆盖，生产切换由人类复核。

## 暂停、恢复与回滚

用 `mbot -C <目录> status/pause/resume` 查询和控制独立数据运行。三次连续故障熔断，HEAD/控制路径异常立即暂停；resume 不能跳过未结算 journal。主 Session 先 stop 等待捕获回合，再沿 Host recover 核验已支持写者；恢复完成保留 PAUSED，检查审计后显式 resume。

Dreaming 的 `git revert` 回滚记忆和输入进度，失败备份不回滚本地 dream。数据 clone、turn 恢复和睡眠维护恢复分别有不同证明，不能以“有备份”替代原生/Git/journal 一致性。详细边界见 [持久证据](../runtime/durable-recovery.md)、[Runtime 恢复](../runtime/runtime-recovery.md)、[Worker 恢复](../runtime/worker-recovery.md)。

## Transcript 归档与 Git GC

离线工作区使用 `mbot -C <目录> maintain archive-transcripts --before-month YYYY-MM --dry-run` 预览，去掉 `--dry-run` 执行；默认截止月为当前 UTC 月，只移动更早月份的 daily transcript（含保留原域归属的域记录），保留 blob、metadata 与域归属。`archive` 原命令仍是任务归档。活动 Host 使用 `botctl maintain --profile <名称> --bot <稳定 Bot ID> --operation archive-transcripts [--before-month YYYY-MM] [--dry-run]`，或绑定私人 Session 的 `/mbot maintain archive-transcripts`；聊天命令按绑定 Bot 选择，否则使用当前默认 Bot。额外域仍拒绝所有者命令。

Host 入口通过 `core/maintenance/control.js` 严格解析请求并持有 BotCoordinator 与现有原生 Agent 维护屏障，不创建 Session；忙碌回合、未结算事务与运行内许可/代理身份均拒绝。执行由 `core/maintenance/archive.js` 持有双数据锁，要求干净工作树/index，按基准 HEAD/分支/锁与 Git inode、逐文件 mode/blob 与 ignored 指纹在工作树外（`0700`/`0600`）封存计划与提交意图，同时写入工作树 marker 阻止其他写者绕过；Git 子进程继承双锁并通过私有 index 重推目标 tree，报告与逐文件移动同次提交。中断后通过相同入口的 `recover-archive`（`recoverTranscriptArchive`）恢复，例如 `botctl maintain --profile <名称> --bot <稳定 Bot ID> --operation recover-archive`；离线用 `mbot -C <目录> maintain recover-archive`。恢复仅补原写集或已提交后的 index/结算，未知修改、重签报告或活属主保留现场并拒绝；不能删除 marker/journal 或以普通 HEAD 前进代替恢复。归档证明不替代 turn/compact/sleep 的恢复证明。

`mbot -C <目录> maintain gc`、`botctl maintain --profile <名称> --bot <稳定 Bot ID> --operation gc` 和 `/mbot maintain gc` 固定独立 canonical Git 仓库（屏蔽 ambient Git 路径重定向），在双锁内前台执行普通 Git GC 并拒绝未结算事务；不提供 aggressive 或审计历史删除选项。运行内数据工具不能进入这些所有者维护入口。IPC 断连不取消已经交付的维护，未确认时先检查原 Bot 状态和 journal，再用原稳定 ID 恢复，不创建替代 Session。

## 长期观察验收

人类通过 `ops/observe.sh` 加锁、脱敏并提交 `wiki/ops-log.md`，记录首次 UTC、当天状态、预算/lint、最近 dream 和留存违规。该文件对所有 Bot/Dreaming 只读，快照不替代人工核对；违规计数只来自当前留存 metadata，revert 后仍需检查 Git 历史。

连续至少 7 天逐日核对：记忆在预算内，每晚存在 dream/dream(failed) 提交及报告，异常/违规已处理，恢复与回滚可复现。保存中断和实际天数，不能用第零天、同一天重复快照或 elapsed 小时数冒充完整观察。最终由人类在 ops-log 记录结论，再结算 TODO。

主 Session 长跑还需跟踪历史轮数、事件/ignored 体积、恢复时间与内存，并观察睡眠收信、同 Session 唤醒和 checkpoint/摘要更新。规模基准见 [Runtime 架构](../runtime/runtime-architecture.md)，单次模拟不替代真实连续运行。

## 验证与历史证据

`bash tests/run.sh` 验证运维/备份/日志/锁/预算等离线行为，`bash tests/real-ops.sh` 在隔离 `/tmp` 数据、bare upstream 和 DSH_HOME 下做真实模型演练，不部署 cron。早期第零天结果及提交保存在 [M5 历史记录](../archive/0.1-acceptance.md#m5)；清理后的临时证据按脚本复跑。
