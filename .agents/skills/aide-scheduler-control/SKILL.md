---
name: aide-scheduler-control
description: "改动 Aide 持续调度 tick、计划认领或暂停/取消控制时使用：用 TLA+ 穷举到期快照与异步处理器的交错，检查已提交停止意图后是否仍会启动处理。"
---

# Aide 调度控制形式化验证

## 何时使用

改动以下任一代码、约定或回归时先运行本技能：

- `apps/server/src/modules/scheduler/index.ts` 的 `openScheduler.tick`、到期查询、认领事务或处理器调用。
- `apps/server/src/modules/research/index.ts` 的 `control`、`confirmControl`、`scan` 或 `runs.control` 语义。
- `docs/adr/028.md` 的“暂停意图确认前、暂停、只停未来、取消都不会产生未经许可的新调用”承诺。
- 排查“已经暂停或取消，后台却还启动处理”的竞态。

## 保护的承诺

`NoDispatchAfterControlIntent`：用户的暂停或取消意图已经写入控制字段后，一个已经开始的调度轮询不得再从旧快照启动尚未开始的该委托处理器。

违反时，界面显示正在暂停或取消，后台却仍发起抓取或其他处理并推进计划时间，既违背用户控制，也会浪费资源。若把停止意图扩大为新的语义，先改 ADR、规格和回归，不得只把不变量改弱。

## 运行

```sh
npm run formal:scheduler-control
```

- 退出码 `0`：在下面的模型边界内，承诺成立。
- 退出码 `1`：TLC 找到反例。核对下一节的历史反例与修复映射；若代码已按修复实现，先对齐模型。
- 退出码 `2`：工具或配置错误，例如 Java 低于 11、下载失败或规格语法错误。

工具是 TLA+ `v1.8.0`。`tools/formal-scheduler-control.mjs` 下载并校验固定 SHA-256 的官方 `tla2tools.jar`，放到 `~/.cache/aide-formal/`（或 `$XDG_CACHE_HOME/aide-formal/`），并要求 Java 11 或更高；macOS 上若 PATH 默认是 Java 8，会优先选择已安装的较新 JDK。一次检查不到两秒。

每次运行后都按 pstack 的 `/statechart` 技能读取 TLC 结果：它会把违规翻译成最短人话路径，并在通过时画出状态图。如果它需要视图模块，使用 `formal/scheduler-control/SchedulerControl.view.mjs`；视图把结束后的 `Done` 空操作隐藏为自环，并未隐藏任何业务步骤。

真实代码回放用于检查当前实现：

```sh
npm run formal:scheduler-control:repro
```

- 退出码 `0`：真实 TypeScript 代码仍会复现该缺陷，属于回归状态。
- 退出码 `1`：缺陷已不再复现，是本次修复后的通过状态。如果此时形式检查仍报同一反例，说明模型已经落后于代码，先对齐模型，不要把旧反例当成本次改动的问题。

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

当前验证结果：`npm run formal:scheduler-control` 退出 `0`（193 个生成状态、111 个可达状态、深度 7）；`statechart` 报告 `NoDispatchAfterControlIntent, NoDeadlock` 均成立；`npm run formal:scheduler-control:repro` 在 pause 与 cancel 两条路径上均不再派发被停止的计划、`lastRun` 保持空，并按约定退出 `1`。

## 覆盖映射

| 模型动作 | 对应代码或文档 |
|---|---|
| `BeginTick` | `openScheduler.tick` 的到期 `SELECT`、第一项立即事务认领和第一次 `await handler` |
| `RequestPause`、`RequestCancel` | `openResearch.control` 写入 `runs.control`，但尚不改计划状态 |
| `ConfirmPause`、`ConfirmCancel` | `openResearch.confirmControl` 与 `scan` 后续确认，改变 `schedules.status` |
| `FinishFirstClaimsSecond` | 第一个 `await handler` 返回后继续旧快照；立即事务复查 status、nextRun 与控制意图后无停止意图才调用处理器 |
| `FinishFirstSkipsSecond` | 复查发现暂停/取消意图或已确认停止，事务返回空，后续项被跳过 |
| `FinishSecond`、`Done` | 第二项处理器返回与轮询结束 |
| `NoDispatchAfterControlIntent` | `docs/adr/028.md` 的暂停、取消不得产生未经许可新调用的承诺 |

`tools/scheduler.test.ts` 同时覆盖单计划控制意图与“两计划同时到期、第一个异步处理器让出、第二个在等待期间收到暂停或取消意图”的异步交错回归。

## 边界

已验证的是有限模型，不是整个系统：

- 只有两个计划 A、B，且同一轮询同时到期；SQLite 的 `SELECT` 未规定顺序，所以模型允许 A 先或 B 先。
- 单个服务实例、单个在途轮询；第一个处理器先让出事件循环，第二个计划在旧快照中尚未认领。
- 两个委托都有非终态 Run，使 `research.control(pause/cancel)` 能接受并写入控制意图。
- 两者都是非研究用途（如 `observe`）且已注册处理器；模型穷举暂停、取消、后台确认与处理器返回的所有交错。
- 不覆盖：多个并发轮询或多进程、进程崩溃与重启、日历时区和间隔计算、`nextRun/missed` 算法、研究用途的 live Run 保护、`stop_future`、处理器内部的幂等和实际外部副作用、网页界面与真实数据库锁。
- 模型不证明处理器外部效果一定只发生一次；它只验证上述停止意图与旧快照认领交错下的调度器承诺。

## 修改后怎么维护

1. 先运行 `npm run formal:scheduler-control` 和 `npm run formal:scheduler-control:repro`，先把 TLC 结果交给 `/statechart` 阅读，再判断是代码缺陷还是模型过时。
2. 若改动触及覆盖映射中的函数或控制语义，逐项对照代码更新 `SchedulerControl.tla`、视图和回放脚本；不变量名称与含义必须保留，除非是有记录的产品语义变更。
3. 修复控制竞态时，在认领的立即事务内重新检查控制意图（或给出等价保证），在 `tools/scheduler.test.ts` 保留两计划异步交错回归，再更新模型、视图和回放脚本。通过标准是 TLC 退出 `0`，且回放脚本显示缺陷不再复现（当前约定为退出 `1`）。
4. 若只是有意改变未覆盖部分，不要修改模型来假装覆盖它；在 ADR 和回归中记录边界。若代码已变而本技能未重跑，使用 `/maintain-formal-verification-skill` 协助重新对齐。
5. 只有确认模型、视图和回放仍描述新代码后，才更新下面的覆盖同步记录；此前一律视为验证已过期。

## 覆盖同步记录

- 最后确认日期：`2026-12-16`。
- 同步提交：本次确认时工作区没有 Git 元数据，因此没有可填写的 commit SHA。下面记录当时覆盖文件的内容 SHA-256；任一哈希变化都表示需要重新核对模型是否仍描述代码。
- 并行变更核对：`scheduler/index.ts` 的 configure 现在用 `SchedulePlan.safeParse` 拒绝非法时区；`research/index.ts` 新增 `pause` 与 `stop_future` 控制意图互斥校验；`stop_future` 为模型显式排除项，模型覆盖的 `pause/cancel`（从无意图开始）与后台确认路径未变。已据此重跑 TLC（退出 `0`）并用 `statechart` 确认不变量与无死锁成立。
- 已完成后修复验证：在 `openScheduler.tick` 的立即认领事务内复查 `runs.control IN ('pause','cancel')` 后，`npm run formal:scheduler-control` 退出 `0`（193 个生成状态、111 个可达状态），`npm run formal:scheduler-control:repro` 的 pause 与 cancel 场景均不再复现并按约定退出 `1`，`tools/scheduler.test.ts` 的 7 项测试通过；`statechart` 确认 `NoDispatchAfterControlIntent` 与 `NoDeadlock` 成立。修复前同一检查退出 `1`、真实回放退出 `0`，反例与修复记录均保留在本文件。

```text
16db25b4a14936c8c2e6d2d0db762e597c77762d41f280e43438ceffb81edea1  apps/server/src/modules/scheduler/index.ts
e2a49a6b8c495c06b6f5948d38cb7bc333692d386579c28e270986d3f4caa294  apps/server/src/modules/research/index.ts
f60ebfd254b5e1fd55ed6265efa59eef56df95b4635ce1d0c3c3a68d47fc9cbd  tools/scheduler.test.ts
6fadacc60e63afb7beaaacf1763849e80911ba51681c155e7d0f0a06cf5dcd2c  docs/adr/028.md
ae72d60b33d899eb6213bf3f170c13126e106855b5dee1c0a72ee15f639c608c  formal/scheduler-control/SchedulerControl.tla
e321ff7f8e8d2aaac564c552f753308bf0fc419a1f39bdc1d77f6e423e46e849  formal/scheduler-control/SchedulerControl.view.mjs
e33698f073ffbfaefa89d36367c109c2e3f9d9153378187a5a90f5aa89f6a712  formal/scheduler-control/repro.ts
22809b994bc14d53dabd4fe4f6c7f61769058e95d51dd94426631f365837c993  tools/formal-scheduler-control.mjs
```
