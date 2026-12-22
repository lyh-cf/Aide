import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openScheduler } from '../../apps/server/src/modules/scheduler/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'

type AgentAction = 'pause' | 'cancel' | 'stop_future' | 'reconfigure_future'

async function replayAgent(action: AgentAction) {
  const home = mkdtempSync(join(tmpdir(), `aide-scheduler-control-repro-agent-${action}-`))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const tasks = openDelegations(db)
    const chat = openChat(db, account.model, tasks)
    let now = 1_000_000
    const scheduler = openScheduler(db, { clock: () => now })
    const plan = { purpose: 'agent', kind: 'fixed_interval', everyMs: 10_000, timezone: 'Asia/Shanghai', firstBehavior: 'notify' } as const
    const makeDelegation = (label: string) => {
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, label, now)
      const terms = { goal: label, source: '联网搜索与已授权资料', budget: 0, deliverable: label, acceptance: '附原始链接', stop: '取消时停止' }
      return tasks.createScheduled(origin, terms, plan, now)!.id
    }
    const delegations = [makeDelegation('简报一'), makeDelegation('简报二')]

    let releaseFirst!: () => void
    const firstHandlerGate = new Promise<void>((resolveFirst) => {
      releaseFirst = resolveFirst
    })
    const called: string[] = []
    scheduler.register('agent', async (delegation) => {
      called.push(delegation)
      if (called.length === 1) await firstHandlerGate
      return true
    })

    now += 11_000
    const ticking = scheduler.tick(now)
    await Promise.resolve()
    if (called.length !== 1) throw new Error('The first scheduled agent handler did not start.')
    const other = delegations.find((delegation) => delegation !== called[0])!
    const accepted =
      action === 'reconfigure_future'
        ? scheduler.configure(
            other,
            { purpose: 'agent', kind: 'at', at: now + 60_000, timezone: 'Asia/Shanghai', firstBehavior: 'notify' },
            now,
          )
        : chat.controlTask(other, action, now) === 202
    releaseFirst()
    await ticking
    const dispatched = called.includes(other)
    const state = scheduler.state(other)
    console.log(`[agent ${action}] 1. Scheduler claimed the first due agent handler and is awaiting it.`)
    console.log(`[agent ${action}] 2. Control/reconfigure(${action}) accepted=${accepted}; schedule status=${state?.status}, nextRun=${state?.nextRun}.`)
    console.log(`[agent ${action}] 3. First handler returned; stale due handler was called: ${dispatched}; lastRun stayed unset: ${state?.lastRun === null}.`)
    return accepted && dispatched
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

async function main() {
  const agentReproduced =
    (await replayAgent('pause')) ||
    (await replayAgent('cancel')) ||
    (await replayAgent('stop_future')) ||
    (await replayAgent('reconfigure_future'))
  if (agentReproduced) {
    console.error(
      `The current code reproduces NoDispatchAfterAgentStop or NoStaleDispatchAfterReconfigure. Exit 0 means the defect is present.`,
    )
    return 0
  }
  console.log('NoDispatchAfterAgentStop and NoStaleDispatchAfterReconfigure hold for pause, cancel, stop_future, and reconfigure_future.')
  console.log('Fixed state observed; this reproducer exits 1 when the defect no longer reproduces.')
  return 1
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 2
  },
)
