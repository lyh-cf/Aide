---
name: aide-scheduler-control
description: "改动 Aide 持续调度 tick、计划认领、计划改期（configure），或后台委托（controlTask）的暂停/取消（结束）/只停未来控制时使用：用 TLA+ 穷举到期快照与异步处理器的交错，检查用户停止或改期后是否仍会从旧快照启动处理。"
---

# Aide 调度控制形式化验证

## 何时使用

改动以下任一代码、约定或回归时先运行本技能：

- `apps/server/src/modules/scheduler/index.ts` 的 `openScheduler.tick`、`openScheduler.configure`、到期查询、认领事务或处理器调用。
- `apps/server/src/modules/chat/delegation-runner.ts` 的 `controlTask`（由 `openChat.controlTask` 导出，负责后台委托的暂停、恢复、取消/结束与只停未来）。
- `openScheduler` 的 `syncCompleted`（到期、`after_completion` 补算）若改为在 `tick` 的到期查询之后或处理器等待期间运行。
- `docs/adr/028.md`、`docs/adr/045.md`、`docs/adr/169.md` 中“暂停、取消（结束）、只停未来或改期到未来时刻后，不会从旧到期快照产生未经许可的新派发”承诺。
- 排查“已经暂停、结束或改期，后台却还从上一轮询快照启动处理”的竞态。

## 保护的承诺

- `NoDispatchAfterAgentStop`：后台委托（`purpose='agent'`）在一个已经开始的调度轮询等待前序处理器期间被用户暂停（`pause`）、取消/结束（`cancel`）或只停未来（`stop_future`）后，不得再从旧到期快照启动尚未认领的处理器。`controlTask` 在立即事务里直接修改 `delegations.state`、`schedules.status` 与 `task_runs`，认领事务通过复查 `current.status === 'active'` 拦截旧快照。
- `NoStaleDispatchAfterReconfigure`：在调度轮询等待前序处理器期间，若用户通过 `scheduler.configure` 将另一到期委托改期到新的未来时刻（`current.nextRun` 推进且 `schedule_version` 递增），认领事务通过复查 `current.nextRun === row.nextRun` 拦截旧快照，防止按已作废的旧时刻提前触发。

（注：早期 v1 研究观察路径 `apps/server/src/modules/research/index.ts`、`runs.control` 与 `purpose='observe'` 已在 ADR 165 / ADR 168 中正式清退删除，旧不变量 `NoDispatchAfterControlIntent` 对应代码已不存在，现已从模型中移除并由上述两条 v2 真实代码不变量完整覆盖。）

## 运行

```sh
npm run formal:scheduler-control
```

- 退出码 `0`：在下面的模型边界内，两条不变量与无死锁均成立。
- 退出码 `1`：TLC 找到反例（输出写明违反的不变量与轨迹）。若代码已变，先对照代码判断是真实竞态缺陷还是模型过时。
- 退出码 `2`：工具或配置错误，例如 Java 低于 11、下载失败或规格语法错误。

固定使用 TLA+ `v1.7.4`（TLC 2.19），不跟随滚动构建。`tools/formal-scheduler-control.mjs` 下载并校验固定 SHA-256 的官方 `tla2tools.jar` 到 `~/.cache/aide-formal/`（或 `$XDG_CACHE_HOME/aide-formal/`），并自动选择本机 Java 11+ JDK。

真实 TypeScript 代码回放用于验证当前服务端实现：

```sh
npm run formal:scheduler-control:repro
```

- 退出码 `0`：真实代码复现了 `pause`、`cancel`、`stop_future` 或 `reconfigure_future` 任一旧快照误派发缺陷，属于回归状态。
- 退出码 `1`：四个场景均未误派发、`lastRun` 保持为空，属于通过状态。

## 覆盖映射

| 模型动作 / 不变量 | 对应代码或文档 |
|---|---|
| `BeginTick` | `openScheduler.tick`（`scheduler/index.ts:251-297`）同步执行 `syncCompleted(at)`、到期 `SELECT`、第一项立即事务认领和第一次 `await handler` |
| `Claimable` | `openScheduler.tick` 立即认领事务（`scheduler/index.ts:274-286`）复查 `current.status === 'active' && current.nextRun === row.nextRun` |
| `AgentPause`、`AgentCancel`、`AgentStopFuture` | `openDelegationRunner.controlTask`（`chat/delegation-runner.ts:570-662`）立即事务将 `schedules.status` 改为 `paused`、`cancelled` 或 `future_stopped` |
| `ReconfigureFuture` | `openScheduler.configure`（`scheduler/index.ts:163-203`）在等待期间更新 `schedules.nextRun` 至未来时刻并递增 `schedule_version` |
| `FinishFirstClaimsSecond` | 第一个 `await handler` 返回后继续旧到期数组；认领复查通过时才推进 `nextRun/lastRun` 并调用第二个处理器 |
| `FinishFirstSkipsSecond` | 认领复查发现状态已非 `active` 或 `nextRun` 已变化，事务返回 `null`，跳过旧快照项 |
| `FinishSecond`、`Done` | 第二个处理器返回与本轮 `tick` 结束 |
| `NoDispatchAfterAgentStop` | `docs/adr/028.md`、`docs/adr/045.md` 停止后不从旧快照启动新执行 |
| `NoStaleDispatchAfterReconfigure` | `docs/adr/028.md`、`docs/adr/169.md` 改期到未来后不按作废旧快照提前触发 |

## 边界

- 覆盖两个同时到期的 `agent` 计划 A、B 在单实例单次 `tick()` 中与异步处理器等待期间的 `pause`、`cancel`、`stop_future`、`configure`（改期至未来）全交错（339 个生成状态、137 个不同状态、深度 6）。
- 不覆盖：多实例或多并发 `tick()`、崩溃重启恢复、日历时区与 `nextRun/missed` 算术、`syncCompleted` 到期分支、`resume` 后用户主动允许的恢复派发，以及 `delegation-runner.ts` 处理器内部的 `(revision, schedule_version)` 认领与结算事务（处理器内部竞态由 `tools/delegation-boundaries.test.ts` 与 `tools/scheduler.test.ts` 覆盖）。

## 修改后怎么维护

1. 先运行 `npm run formal:scheduler-control` 和 `npm run formal:scheduler-control:repro`，对照代码区分真实缺陷与模型偏移。
2. 若改动触及覆盖映射中的认领条件或控制状态转移，从代码出发更新 `SchedulerControl.tla`、`SchedulerControl.cfg`、`SchedulerControl.view.mjs` 与 `repro.ts`，并在临时目录做破坏实验验证不变量仍能变红抓出故障。
3. 确认通过后同步更新 `formal/manifest.json` 和下方 SHA-256 指纹。运行 `npm run check`，若出现 `formal-model-unsynced`，先复核对应实现与模型的关系。`npm run verify` 在烟测前执行 TLC。

## 覆盖同步记录

- `2026-12-27` 核对 `42996de` 及 Wave 2（ADR 174）工作区。`openScheduler.tick` 采用按委托 ID 粒度的 `inFlight` 互斥集合避免慢巡检阻塞其他到期提醒，认领事务条件（`current.status === 'active' && current.nextRun === row.nextRun`）与 `controlTask` 状态转移保持逐字等价，模型判定 `in sync`。
- `2026-12-22` 在 `35fa647` 和 ADR 169 工作区核对了自 `0fab9a5` 以来的变更。
  - `d9990ed`、`35fa647`（ADR 165 / ADR 168）：清退删除了 `apps/server/src/modules/research/index.ts`、`runs` 表与 `purpose='observe'`，`SchedulePlan.purpose` 仅保留 `'agent'`，`controlTask` 迁至 `apps/server/src/modules/chat/delegation-runner.ts`。模型同步移除已不存在的 `observe / runs.control / NoDispatchAfterControlIntent` 分支。
  - ADR 169：网页管理卡将「取消委托 / 只停未来」按钮合并为「结束委托」（调用 `cancel`），底层 `controlTask` 完整保留 `pause | resume | cancel | stop_future` 四种动作；新增 `ReconfigureFuture` 与 `NoStaleDispatchAfterReconfigure` 覆盖异步等待期间改期到未来的认领复查，并在 `repro.ts` 增加 `reconfigure_future` 真实代码回放。
- 在临时副本分别移除 `Claimable` 的状态复查和时刻复查，TLC 依次报告 `NoDispatchAfterAgentStop` 和 `NoStaleDispatchAfterReconfigure` 违反，检查脚本均退出 `1`。
- 单机沙盒禁止 RMI 监听。临时禁用 RMI 网络传输后，`npm run formal:scheduler-control` 退出 `0`（339 个生成状态、137 个不同状态、深度 6）。原版 TLC 的 `-dfid 10` 也检查了 137 个不同状态。TypeScript 回放四个场景均未误派发，按约定退出 `1`。
- 下列七项与 `formal/manifest.json` 同步。指纹只检测文件变化，模型覆盖范围仍需对照上表核实。

```text
c1b0aa84f144ea81457e8b658e50ecd1527513df879c142bc68181800b43054e  apps/server/src/modules/scheduler/index.ts
743a2ad004c6cfc1bc65a1ecca66ec53330b57eb7bbe61d2991bddeb5671a63e  apps/server/src/modules/chat/delegation-runner.ts
c2a22a9690a45cd573e5a805035d4f434d59936a001b6fd59d40762e30b2202e  formal/scheduler-control/SchedulerControl.tla
4771278456f65654ce7ddb79e61f6026171da01080c2ad62b4401453891dc299  formal/scheduler-control/SchedulerControl.cfg
e7531964e35c25ab0d10708de4e9cc87442f2671cdf37bc1697837c46a92ce9b  formal/scheduler-control/SchedulerControl.view.mjs
0320d934265bdc9bf3b5f0870fb3b28391ea19ff9f57ec88900c0b151a0f4271  formal/scheduler-control/repro.ts
f2296462a24f2a9b7995514a57bbc4b7d5773c2f8067312a38b77f3b868833d3  tools/formal-scheduler-control.mjs
```
