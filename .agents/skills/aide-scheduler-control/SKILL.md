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
- `AdvanceMatchesDispatch`：计划时隙仅在 `onClaim` 接受领取并实际派发、显式改期或 `after_completion` 手动完成顺延时推进，忙碌拒领或旧快照跳过不会提交无效 `UPDATE` 或丢失一次性时隙。
- `NoDispatchAfterManualCompletion`：在调度轮询等待前序处理器期间，若另一 `after_completion` 委托的手动运行已完成，认领事务在内部复查并顺延下次时刻，不再按旧到期快照额外派发一次自动运行。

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
| `AdvanceMatchesDispatch` | `docs/adr/177.md` 同事务先 `onClaim` 再单次推进 `schedules`，拒领不写计划 |
| `NoDispatchAfterManualCompletion` | `docs/adr/177.md` 认领事务内复查 `after_completion` 手动完成，顺延不补发 |

## 边界

- 覆盖两个同时到期的 `agent` 计划 A、B 在单实例单次 `tick()` 中与异步处理器等待期间的 `pause`、`cancel`、`stop_future`、`configure`（改期至未来）全交错（339 个生成状态、137 个不同状态、深度 6）。
- 不覆盖：多实例或多并发 `tick()`、崩溃重启恢复、日历时区与 `nextRun/missed` 算术、`syncCompleted` 到期分支、`resume` 后用户主动允许的恢复派发，以及 `delegation-runner.ts` 处理器内部的 `(revision, schedule_version)` 认领与结算事务（处理器内部竞态由 `tools/delegation-boundaries.test.ts` 与 `tools/scheduler.test.ts` 覆盖）。

## 修改后怎么维护

1. 先运行 `npm run formal:scheduler-control` 和 `npm run formal:scheduler-control:repro`，对照代码区分真实缺陷与模型偏移。
2. 若改动触及覆盖映射中的认领条件或控制状态转移，从代码出发更新 `SchedulerControl.tla`、`SchedulerControl.cfg`、`SchedulerControl.view.mjs` 与 `repro.ts`，并在临时目录做破坏实验验证不变量仍能变红抓出故障。
3. 确认通过后同步更新 `formal/manifest.json` 和下方 SHA-256 指纹。运行 `npm run check`，若出现 `formal-model-unsynced`，先复核对应实现与模型的关系。`npm run verify` 在烟测前执行 TLC。

## 覆盖同步记录

- `2026-12-29` 核对长期记忆与长上下文深化（ADR 193）工作区。`deferred-runner.ts` 在挂起快照中持久化 `renderedMemoryIds` 并在恢复前拦截已遗忘/删除/过期的核心记忆重放；`DeferredCalls.tla` 新增 `RevokeFrozenMemory`、`AbortReplayOnRevokedMemory` 与安全不变量 `NoReplayOfRevokedFrozenMemory`（`184,195` 个生成状态、`31,216` 个不同状态、深度 `21`，`/tmp` 破坏守卫变异以退出码 `12` 精确检出）；`timer-runner.ts` / `outbox/quiet-gate.ts` / `state-ledgers.ts` 增加 `topic` 作用域跨计时器去重、读取失败不计静默与普通 `INSERT` 失败关闭，未改变定时器与发件箱状态转移；全部 5 套 TLC 模型与 `6/6` 调度回放全绿，已同步 `formal/manifest.json` 全部 46 项指纹。
- `2026-12-28` 核对 `refactor/always-on-core` Slice 3（ADR 189）工作区。物理删除 5 个正则守卫文件（1,661 行）并引入结构化只读污点锁 `taint-lock.ts` 与通用非阻塞 `deferred_calls` 挂起/恢复机制（`modules/deferred/index.ts`、`deferred-runner.ts`、`adapters/pi/deferred-replay.ts`）；`delegation-runner.ts` / `timer-runner.ts` / `timer-actions.ts` 仅同步 `TurnTaint` 接口与受污染前景挂起审批，未改变 `openScheduler.tick` 认领条件、`controlTask` 状态转移或定时器 3 次尝试上界。原有 3 套 TLA+ 规约（`scheduler-control` 691 状态 + 6/6 回放、`inbox-batch` 45,025 状态、`timer-inbox` 14,417 状态）全部通过。同次新增 `formal/deferred-calls/`（`DeferredCalls.tla` / `DeferredCalls.cfg` / `tools/formal-deferred-calls.mjs`，95,739 个生成状态、16,660 个不同状态）验证批次挂起锁存禁跑尾调用、无静默污点变更、挂起不阻塞话题队列、`effect_result_json` 崩溃幂等零重放、目标版本/代次/关停围栏与多轮挂起前缀不可变，8/8 项 `/tmp` 破坏守卫变异均以退出码 `12` 精确检出目标不变量并纳入 `formal/manifest.json`（23 项）与 `npm run verify`。
- `2026-12-28` 核对 `refactor/always-on-core` Slice 2（ADR 188）工作区。`openScheduler` 拆分为同步零 `await` 的 `emitDue()`（将到期计划与独立跟进计时器指针幂等写入 `event_inbox`）和消费时原子领取的 `tick()`，并接入 `timer-runner.ts` / `timer-actions.ts`；原有 `formal/scheduler-control/` 模型（691 状态）与 6/6 回放（退出码 `1`）全过。同次新增 `formal/timer-inbox/`（`TimerInbox.tla` / `TimerInbox.cfg` / `tools/formal-timer-inbox.mjs`，14,417 个生成状态、3,328 个不同状态、深度 15）验证双轨指针发射、暂停/取消/停止未来/改期/改约/手动完成交错、跟进 3 次尝试上界、取消后迟到结算拒绝及关停禁止领取，6 项 `/tmp` 破坏守卫变异均以退出码 `12` 精确检出目标不变量并纳入 `formal/manifest.json` 与 `npm run verify`。
- `2026-12-28` 核对 `refactor/always-on-core` Slice 1（ADR 186 / ADR 187）工作区。`delegation-runner.ts` 新增 `session_log` 后台执行轨迹记录并拆出 `delegation-helpers.ts`，未改动 `openScheduler.tick` 认领条件或 `controlTask` 状态转移；`formal/scheduler-control/` 模型（691 个生成状态、273 个不同状态、深度 7）、六场景回放（退出码 `1`）及 `/tmp` 破坏守卫变红验证保持 `in sync`。同次新增 `formal/inbox-batch/`（`InboxBatch.tla` / `InboxBatch.cfg` / `tools/formal-inbox-batch.mjs`，45,025 个生成状态、12,520 个不同状态、深度 14）校验统一收件箱渠道感知合批与 `source_class` / 边界事件 / 批首独占回执不变量，四条破坏守卫均在 `/tmp` 检出反例并纳入 `formal/manifest.json` 与 `npm run verify`。
- `2026-12-28` 核对 Phase 3 / Wave 11（ADR 182）工作区。`scheduler/index.ts` 新增同步 `stop()` 停机围栏（清除轮询定时器并在 `tick()` 认领循环内拦截停机后的新增认领），未改变 `tick()` 事务内的 `status` / `nextRun` / `revision` / `schedule_version` / `after_completion` 复查或 `controlTask` 状态转移，TLA+ 模型（691 个生成状态、273 个不同状态、深度 7）、六场景回放（退出码 `1`）及 `/tmp` 破坏守卫变红验证保持 `in sync`。
- `2026-12-28` 核对 Phase 2 / Wave 9（ADR 180）工作区。`delegation-runner.ts` 仅在 `recordOutcome` 结算内维护 `consecutiveReadFailures` 计数与 3 连败单次告警，未触及 `tick()` 认领条件或 `controlTask` 状态转移，TLA+ 模型与六场景回放保持 `in sync`。
- `2026-12-28` 核对 Phase 2 / Wave 7（ADR 178）工作区。`delegation-runner.ts` 仅增加尝试级凭据追踪与 `drafts.publish()` 前复查，未触及 `tick()` 认领事务或 `controlTask` 状态转移，TLA+ 模型（691 个生成状态、273 个不同状态、深度 7）与六场景回放保持 `in sync`。
- `2026-12-28` 核对 Phase 2 / Wave 6（ADR 177）工作区。`openScheduler.tick` 在单个立即事务内复查 `status`、`nextRun`、`revision`、`schedule_version` 与 `after_completion` 手动完成时间，先同步调用 `onClaim` 登记 `task_runs(state='queued')`，确认返回 `runId` 后才执行单次 `UPDATE schedules` 推进时隙；忙碌拒领零次写库。模型新增 `AdvanceMatchesDispatch` 与 `NoDispatchAfterManualCompletion` 不变量及 `ManualFinishes` / `FinishFirstSkipsSecond` 分支（691 个生成状态、273 个不同状态、深度 7），`repro.ts` 覆盖 `pause`、`cancel`、`stop_future`、`reconfigure_future`、`busy` 与 `manual_finished` 六场景（全通过，退出码 `1`）。在 `/tmp` 副本分别破坏 `status`、`slot`、拒领推进与手动完成复查四条守卫，TLC 依次以退出码 `12` 检出对应不变量反例。
- `2026-12-27` 核对 `42996de` 及 Wave 2（ADR 174）工作区。`openScheduler.tick` 采用按委托 ID 粒度的 `inFlight` 互斥集合避免慢巡检阻塞其他到期提醒，认领事务条件（`current.status === 'active' && current.nextRun === row.nextRun`）与 `controlTask` 状态转移保持逐字等价，模型判定 `in sync`。
- `2026-12-22` 在 `35fa647` 和 ADR 169 工作区核对了自 `0fab9a5` 以来的变更。
  - `d9990ed`、`35fa647`（ADR 165 / ADR 168）：清退删除了 `apps/server/src/modules/research/index.ts`、`runs` 表与 `purpose='observe'`，`SchedulePlan.purpose` 仅保留 `'agent'`，`controlTask` 迁至 `apps/server/src/modules/chat/delegation-runner.ts`。模型同步移除已不存在的 `observe / runs.control / NoDispatchAfterControlIntent` 分支。
  - ADR 169：网页管理卡将「取消委托 / 只停未来」按钮合并为「结束委托」（调用 `cancel`），底层 `controlTask` 完整保留 `pause | resume | cancel | stop_future` 四种动作；新增 `ReconfigureFuture` 与 `NoStaleDispatchAfterReconfigure` 覆盖异步等待期间改期到未来的认领复查，并在 `repro.ts` 增加 `reconfigure_future` 真实代码回放。
- 在临时副本分别移除 `Claimable` 的状态复查和时刻复查，TLC 依次报告 `NoDispatchAfterAgentStop` 和 `NoStaleDispatchAfterReconfigure` 违反，检查脚本均退出 `1`。
- 单机沙盒禁止 RMI 监听。临时禁用 RMI 网络传输后，`npm run formal:scheduler-control` 退出 `0`（339 个生成状态、137 个不同状态、深度 6）。原版 TLC 的 `-dfid 10` 也检查了 137 个不同状态。TypeScript 回放四个场景均未误派发，按约定退出 `1`。
- 下列二十三项与 `formal/manifest.json` 同步。指纹只检测文件变化，模型覆盖范围仍需对照上表核实。

```text
03ce7ad51cd31d29bb4625c0837be492b9c9f8d5f6518f6af74a5717b943d3c5  apps/server/src/modules/scheduler/index.ts
4e11a2f59d4a0fb51da04f10d9ace3de96c18509c62bb99f766622beb85594a4  apps/server/src/modules/chat/delegation-runner.ts
1eb992dba0efc54ed8844d810808d489ece1f024553318ebedcb6d2743543dbf  formal/scheduler-control/SchedulerControl.tla
e03ee9b6e6f4cb9508402164c0424da7a9453a8116c72084afda82452afcc91f  formal/scheduler-control/SchedulerControl.cfg
f16d2defe37c0ef9d3a2b97add4d5abd4ec673e5cdc17c7e741a27f976b3ebf4  formal/scheduler-control/SchedulerControl.view.mjs
f19b7ef968802729e70a635de72b7155d9272b1753cc07d30d776c94388ef514  formal/scheduler-control/repro.ts
6a24a271aa9576de86be768746e4f44566335a055549ada4a0ef7934f9ea2a14  tools/formal-scheduler-control.mjs
3455ebf5868a81d2421ba67848ca39b1d003fe8f30faeabc54e48f5b41e3b884  apps/server/src/modules/inbox/index.ts
a1d47387902c44b6745112b839e6a22a8c28f179439051eae5d947eceb2c020b  formal/inbox-batch/InboxBatch.tla
d9b639b67b353da96108eecd1d73347e7f8e637d118761f6ea13480bc0c1af2a  formal/inbox-batch/InboxBatch.cfg
9c5aa81263f23e0c43c40aac48704971bfd504df836c0261aeb220520fd40248  tools/formal-inbox-batch.mjs
ae590ee80596727550b03c550565c4bdd3647a25dc32b7f27fea73e6baf6478a  apps/server/src/modules/chat/timer-runner.ts
475a6e588d2abb96650e25dc5c3c4d652fe94da51376bf16490510c124d16792  apps/server/src/modules/chat/timer-actions.ts
ffd9afb3971f166017ad53e09d87ebbb41a170ac1cbb640ff8f266cb4d4bd168  formal/timer-inbox/TimerInbox.tla
a21ad68a22b45920a8816452480b9d9d280ca6b1bb22a4dc0f5b1b487776e95e  formal/timer-inbox/TimerInbox.cfg
5e5e33150489b67fe08940f2c546f4f6aec97ffbca1b3787cbedc20e6789090c  tools/formal-timer-inbox.mjs
2f1fa4817fac1f859dc4518175a0f80125bd4e5550f989bb7ef9d0b6f2bb30fa  apps/server/src/modules/deferred/index.ts
76dedb28bc4f07760ef9ac78ccaaf3a84028e33289091e9817e6a15c29bf717c  apps/server/src/modules/chat/deferred-runner.ts
26b388cd5010566284030f26d4e944366a5a23d1910c0f90dfd5fe469d1332d8  apps/server/src/modules/chat/taint-lock.ts
242033fd8240a7a48c365a984ff7a791b1f50ef218882eb5ec880ca6026302f9  apps/server/src/adapters/pi/deferred-replay.ts
cfd4043aa16159f9d7628c9a86c708c55cbea9e5f814df4674f86a129de9d391  formal/deferred-calls/DeferredCalls.tla
b5edde3514de8c9ef15b691191d000aa43bd12e68a120e09e7ba504a4694c68d  formal/deferred-calls/DeferredCalls.cfg
d94d8a4bb2e6d76aaf8518149a1b04512e7bf6bc76a3b6e864e666976af4892a  tools/formal-deferred-calls.mjs
```
