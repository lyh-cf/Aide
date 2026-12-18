---
name: aide-scheduler-control
description: "改动 Aide 持续调度 tick、计划认领，或研究委托与对话建立的后台委托的暂停/取消/停止控制时使用：用 TLA+ 穷举到期快照与异步处理器的交错，检查用户停止后是否仍会启动处理。"
---

# Aide 调度控制形式化验证

## 何时使用

改动以下任一代码、约定或回归时先运行本技能：

- `apps/server/src/modules/scheduler/index.ts` 的 `openScheduler.tick`、到期查询、认领事务或处理器调用。
- `apps/server/src/modules/research/index.ts` 的 `control`、`confirmControl`、`scan` 或 `runs.control` 语义。
- `apps/server/src/modules/chat/index.ts` 的 `controlTask`（对话建立的后台委托的暂停、恢复、取消与停止后续执行）。
- `openScheduler` 的 `syncCompleted`（到期、`after_completion` 补算）若改为在 `tick` 的到期查询之后或处理器等待期间运行。
- `docs/adr/028.md` 的“暂停意图确认前、暂停、只停未来、取消都不会产生未经许可的新调用”承诺。
- 排查“已经暂停或取消，后台却还启动处理”的竞态。

## 保护的承诺

- `NoDispatchAfterControlIntent`：用户的暂停或取消意图已经写入控制字段（`runs.control`）后，一个已经开始的调度轮询不得再从旧快照启动尚未开始的该委托处理器。
- `NoDispatchAfterAgentStop`：对话建立的后台委托（`purpose='agent'`）被用户暂停、取消或停止后续执行后，同样不得从旧快照启动。这条路径不写 `runs.control`，在一个立即事务里直接改 `delegations.state`、`schedules.status` 与 `task_runs`，认领只能靠复查 `schedules.status` 拦住。

违反时，界面显示正在暂停或取消，后台却仍发起抓取或其他处理并推进计划时间，既违背用户控制，也会浪费资源。若把停止意图扩大为新的语义，先改 ADR、规格和回归，不得只把不变量改弱。

## 运行

```sh
npm run formal:scheduler-control
```

- 退出码 `0`：在下面的模型边界内，承诺成立。
- 退出码 `1`：TLC 找到反例（两条不变量任一被违反，输出里写明是哪一条）。核对下一节的历史反例与修复映射；若代码已按修复实现，先对齐模型。
- 退出码 `2`：工具或配置错误，例如 Java 低于 11、下载失败或规格语法错误。

工具是 TLA+ `v1.8.0`。`tools/formal-scheduler-control.mjs` 下载并校验固定 SHA-256 的官方 `tla2tools.jar`，放到 `~/.cache/aide-formal/`（或 `$XDG_CACHE_HOME/aide-formal/`），并要求 Java 11 或更高；macOS 上若 PATH 默认是 Java 8，会优先选择已安装的较新 JDK。一次检查不到两秒。

每次运行后都按 pstack 的 `/statechart` 技能读取 TLC 结果：它会把违规翻译成最短人话路径，并在通过时画出状态图。如果它需要视图模块，使用 `formal/scheduler-control/SchedulerControl.view.mjs`；视图把结束后的 `Done` 空操作隐藏为自环，并未隐藏任何业务步骤。

真实代码回放用于检查当前实现：

```sh
npm run formal:scheduler-control:repro
```

- 退出码 `0`：真实 TypeScript 代码仍会复现缺陷（研究委托的 pause/cancel，或后台委托的 pause/cancel/stop_future 任一场景），属于回归状态。
- 退出码 `1`：五个场景都不再复现，是通过状态。如果此时形式检查仍报同一反例，说明模型已经落后于代码，先对齐模型，不要把旧反例当成本次改动的问题。

## 发现与修复（已关闭）

### 历史发现

`openScheduler.tick` 先在 `SELECT` 中过滤掉 `runs.control IN ('pause','cancel')` 的委托，得到一份到期快照。随后循环逐项认领；第一个非研究处理器在 `await handler(...)` 处让出事件循环。

在等待期间，`openResearch.control` 可以把 `pause` 或 `cancel` 写入另一委托最新 Run 的 `runs.control`，但这时 `schedules.status` 尚未改变；只有稍后的 `confirmControl` 才把它改为 `paused` 或 `cancelled`。旧实现的认领事务只复查：

- `current.status === 'active'`
- `current.nextRun === row.nextRun`
- 研究用途额外复查没有 live Run

它没有复查 `runs.control`。因此排在后面的非研究计划仍会被认领，调用已注册处理器并推进 `nextRun/lastRun`。

最短反例：

1. 计划 A 与计划 B 同时到期，轮询先认领并等待计划 A 的处理器。
2. 用户对计划 B 请求暂停；`runs.control` 已写入 `pause`，而 `schedules.status` 仍是 `active`。
3. 计划 A 的处理器返回；轮询从旧快照继续处理计划 B，旧认领检查通过，计划 B 的处理器被调用且计划时间被推进。

### 修复

`openScheduler.tick` 的立即认领事务现在会在复查 `status/nextRun` 后，再查询同一委托是否存在 `runs.control IN ('pause','cancel')`。若存在，则事务返回空：不调用处理器，不推进 `nextRun/lastRun/missed`。确认后的 `paused/cancelled` 状态仍由原有状态复查拦截；研究用途的 live Run 保护保持不变。

`tools/scheduler.test.ts` 增加两计划同时到期、第一个处理器异步让出、等待期间分别写入暂停与取消意图的回归，断言第二个处理器未调用、调度时间未推进、控制意图仍保留。

`SchedulerControl.tla` 的 `Claimable` 同时要求 active、仍在旧快照中且没有暂停/取消意图；`FinishFirstClaimsSecond` 仅在 `Claimable` 时派发，否则执行 `FinishFirstSkipsSecond`。不变量 `NoDispatchAfterControlIntent` 未削弱。视图区分“发现停止意图并跳过”和“已确认停止并被跳过”，回放脚本分别执行 pause 与 cancel 两个场景。

当前验证结果（2026-12-19 同步后）：`npm run formal:scheduler-control` 退出 `0`（732 个生成状态、364 个可达状态、深度 7）；`statechart` 报告 `NoDispatchAfterControlIntent, NoDispatchAfterAgentStop, NoDeadlock` 均成立，图为 8 个状态、9 条箭头；`npm run formal:scheduler-control:repro` 在研究委托的 pause、cancel 与后台委托的 pause、cancel、stop_future 五个场景上均不再派发被停止的计划、`lastRun` 保持空，并按约定退出 `1`。

## 覆盖映射

| 模型动作 | 对应代码或文档 |
|---|---|
| `BeginTick` | `openScheduler.tick` 的到期 `SELECT`、第一项立即事务认领和第一次 `await handler` |
| `purpose` | 每个计划是观察委托（走研究控制）或对话建立的后台委托（走 `chat.controlTask`）；`main.ts` 先调 `chat.controlTask`，它对非 agent 用途返回 `null` 再交给 `research.control` |
| `RequestPause`、`RequestCancel` | `openResearch.control` 写入 `runs.control`，但尚不改计划状态；只对观察委托 |
| `ConfirmPause`、`ConfirmCancel` | `openResearch.confirmControl` 与 `scan` 后续确认，改变 `schedules.status` |
| `AgentPause`、`AgentCancel`、`AgentStopFuture` | `openChat.controlTask` 的立即事务：pause 把 `status='active'` 的计划改为 `paused`，cancel 改为 `cancelled`，stop_future 改为 `future_stopped`；不写 `runs.control` |
| `FinishFirstClaimsSecond` | 第一个 `await handler` 返回后继续旧快照；立即事务复查 status、nextRun 与控制意图后无停止意图才调用处理器 |
| `FinishFirstSkipsSecond` | 复查发现暂停/取消意图或已确认停止，事务返回空，后续项被跳过 |
| `FinishSecond`、`Done` | 第二项处理器返回与轮询结束 |
| `NoDispatchAfterControlIntent` | `docs/adr/028.md` 的暂停、取消不得产生未经许可新调用的承诺（研究控制写入意图、尚未确认的那段） |
| `NoDispatchAfterAgentStop` | 同一承诺落到对话建立的后台委托（`docs/adr/045.md` 暂停与恢复） |
| `BeginTick` 之前 | `syncCompleted` 同步地把到了结束时间的计划改为 `expired` 并调用到期回调（`chat.notifyExpired`，同步写通知），之后才做到期查询，中间没有 `await`；模型假设两个计划都没到结束时间 |

`tools/scheduler.test.ts` 同时覆盖单计划控制意图与“两计划同时到期、第一个异步处理器让出、第二个在等待期间收到暂停或取消意图”的异步交错回归。

## 边界

已验证的是有限模型，不是整个系统：

- 只有两个计划 A、B，且同一轮询同时到期；SQLite 的 `SELECT` 未规定顺序，所以模型允许 A 先或 B 先。
- 单个服务实例、单个在途轮询；第一个处理器先让出事件循环，第二个计划在旧快照中尚未认领。
- 每个计划是观察委托或后台委托（四种组合都穷举）。观察委托都有非终态 Run，使 `research.control(pause/cancel)` 能接受并写入控制意图。
- 两者都是非研究用途且已注册处理器；模型穷举暂停、取消、停止后续、后台确认与处理器返回的所有交错。
- 不覆盖：多个并发轮询或多进程、进程崩溃与重启、日历时区和间隔计算、`nextRun/missed` 算法、计划到了结束时间（`syncCompleted` 的到期）、研究用途的 live Run 保护、研究委托的 `stop_future`（写 `runs.control='stop_future'`，认领不复查它）、后台委托的恢复（`resume` 把状态改回 `active`，`at` 计划的 `nextRun` 不变，此后派发属于用户许可）、处理器内部的幂等和实际外部副作用、网页界面与真实数据库锁。
- `NoDispatchAfterControlIntent` 只在研究控制的意图尚未确认时标记派发；意图确认（计划状态改为 `paused`/`cancelled`）之后的派发不由它标记。2026-12-19 的破坏实验里，去掉认领对 `status` 的复查后，只检查这一条时 TLC 仍通过；现在由 `NoDispatchAfterAgentStop` 在后台委托路径上抓到同一处删除。研究委托确认停止之后的派发仍没有单独的不变量。
- 模型不证明处理器外部效果一定只发生一次；它只验证上述停止意图与旧快照认领交错下的调度器承诺。

## 修改后怎么维护

1. 先运行 `npm run formal:scheduler-control` 和 `npm run formal:scheduler-control:repro`，先把 TLC 结果交给 `/statechart` 阅读，再判断是代码缺陷还是模型过时。
2. 若改动触及覆盖映射中的函数或控制语义，逐项对照代码更新 `SchedulerControl.tla`、视图和回放脚本；不变量名称与含义必须保留，除非是有记录的产品语义变更。
3. 修复控制竞态时，在认领的立即事务内重新检查控制意图（或给出等价保证），在 `tools/scheduler.test.ts` 保留两计划异步交错回归，再更新模型、视图和回放脚本。通过标准是 TLC 退出 `0`，且回放脚本显示缺陷不再复现（当前约定为退出 `1`）。
4. 若只是有意改变未覆盖部分，不要修改模型来假装覆盖它；在 ADR 和回归中记录边界。若代码已变而本技能未重跑，使用 `/maintain-formal-verification-skill` 协助重新对齐。
5. 只有确认模型、视图和回放仍描述新代码后，才更新下面的覆盖同步记录；此前一律视为验证已过期。

## 覆盖同步记录

- 最后确认日期：`2026-12-19`。
- 同步提交：`0fab9a5`（核对的是这个提交里的代码；本次模型更新另起一个提交）。上一次同步在初始提交 `ebec515`，当时工作区没有 Git 元数据，只记了下列文件的内容哈希，与 `ebec515` 中的内容一致。
- 本次核对的改动（`ebec515..0fab9a5`）：
  - `scheduler/index.ts`（`91ebb7d`）：`syncCompleted` 把计划改为 `expired` 后同步调用到期回调。它在 `tick` 的到期查询之前、没有 `await`，回调只写通知，不改模型描述的任何东西，模型不变，只在覆盖映射里记下。
  - `research/index.ts`（8 个提交）：`control`、`confirmControl` 与 `scan` 里确认停止的那段没有改动；改动在研究 Run 的执行（不再认领 `waiting_for_input`）、追踪与报告通知，都在模型之外。
  - `tools/scheduler.test.ts`（`f4c3050`）：两处固定日期改为相对当前时间，不影响模型。
  - 新路径 `chat/index.ts` 的 `controlTask`（`324bfa5` 起）：对话建立的后台委托的暂停、取消、停止后续直接改 `schedules.status`，不写 `runs.control`，原模型没有描述。已加入 `purpose`、`AgentPause`、`AgentCancel`、`AgentStopFuture` 与不变量 `NoDispatchAfterAgentStop`，`NoDispatchAfterControlIntent` 不变；回放脚本加了后台委托的三个场景。
- 破坏实验（在临时副本里改模型，不改仓库）：去掉 `Claimable` 里的 `scheduleStatus[d] = "active"`，TLC 报 `NoDispatchAfterAgentStop` 违反（计划 B 为后台委托，被暂停后仍被启动）；去掉 `~HasStopIntent(d)`，TLC 报 `NoDispatchAfterControlIntent` 违反；回放脚本在暂停后把计划状态改回 `active` 时，后台委托场景报告复现并退出 `0`。
- 下列哈希任一变化，都表示需要重新核对模型是否仍描述代码。

```text
a53ebd96ae5fd0b3597c6dd2ebfcf641db9c1c487dbb4414caa139c76fe9ddf6  apps/server/src/modules/scheduler/index.ts
e205210a959a985ad2f864d9257a1a1b1c6c27af86c609a4fd0baca193ff177f  apps/server/src/modules/research/index.ts
8566f2d16d4af119a62c1a7bc27d5d89b74662fd4b677e3929d3651a3ce2b120  apps/server/src/modules/chat/index.ts
77ab7a5996ad3dfb213b1435743185b05c647051d81cc2fbe8145a44fd7a0342  tools/scheduler.test.ts
6fadacc60e63afb7beaaacf1763849e80911ba51681c155e7d0f0a06cf5dcd2c  docs/adr/028.md
2349c448f831812e24747b2e646200b6151f89cca14d3d0e1ace6fafa1d93b28  docs/adr/045.md
eb876fb3c937221787d2f835f5782830c21865935cf2008a5836eecea3b1c575  formal/scheduler-control/SchedulerControl.tla
ebe8f8eeaed3c1d189f6a2cb71f890c1f932a56e4ad4999bd8683c678250ee55  formal/scheduler-control/SchedulerControl.cfg
f932d185d19486a028e21b2141031e35cc6ddeb1dad074ee5b74b38fd6d3e95a  formal/scheduler-control/SchedulerControl.view.mjs
0f91e8b624c31c09164d14266247a6931c81f9a5e41199cb3eb3b4e1bd01d3cd  formal/scheduler-control/repro.ts
ea7a6018751d6795b26c3c52d2a556b1ca3c2f720c6d29c5baab7162aa22d908  tools/formal-scheduler-control.mjs
```
