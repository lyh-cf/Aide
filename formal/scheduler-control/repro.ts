import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openScheduler } from '../../apps/server/src/modules/scheduler/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'

type AgentAction = 'pause' | 'cancel' | 'stop_future' | 'reconfigure_future' | 'busy' | 'manual_finished'

async function replayAgent(action: AgentAction) {
  const home = mkdtempSync(join(tmpdir(), `aide-scheduler-control-repro-agent-${action}-`))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const tasks = openDelegations(db)
    const chat = openChat(db, account.model, tasks)
    let now = 1_000_000
    const scheduler = openScheduler(db, { clock: () => now })
    const interval = action === 'manual_finished'
    const plan = { purpose: 'agent', kind: interval ? 'after_completion' : 'fixed_interval',
      everyMs: 10_000, timezone: 'Asia/Shanghai', firstBehavior: 'notify' } as const
    const makeDelegation = (label: string) => {
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, label, now)
      const terms = { goal: label, source: '联网搜索与已授权资料', budget: 0, deliverable: label, acceptance: '附原始链接', stop: '取消时停止' }
      return tasks.createScheduled(origin, terms, plan, now)!.id
    }
    const delegations = [makeDelegation('简报一'), makeDelegation('简报二')]
    const dueAt = interval ? now : now + plan.everyMs
    db.exec(`CREATE TEMP TABLE advances(delegation TEXT);
      CREATE TEMP TRIGGER count_advance AFTER UPDATE ON schedules
      BEGIN INSERT INTO advances VALUES(NEW.delegation); END;`)
    const writes = db.prepare('SELECT COUNT(*) FROM advances WHERE delegation=?').pluck()

    let releaseFirst!: () => void
    const firstHandlerGate = new Promise<void>((resolveFirst) => {
      releaseFirst = resolveFirst
    })
    const called: string[] = []
    const queued = db.prepare("SELECT id FROM task_runs WHERE delegation=? AND scheduledAt=? AND state='queued' AND attempts=0").pluck()
    const hooks: string[] = []
    let originalSlot = true
    let committedBeforeHandler = false
    scheduler.register('agent', async (delegation, _at, runId) => {
      called.push(delegation)
      if (called.length === 1) {
        committedBeforeHandler = !db.inTransaction && !!runId && queued.get(delegation, now) === runId &&
          scheduler.state(delegation)?.lastRun === now && writes.get(delegation) === 1
        await firstHandlerGate
      }
      return true
    }, {
      onClaim(delegation, at) {
        hooks.push(delegation)
        originalSlot &&= db.inTransaction && scheduler.state(delegation)?.nextRun === dueAt && writes.get(delegation) === 0
        return chat.claimScheduledRun(delegation, at)
      },
    })

    now += 11_000
    const ticking = scheduler.tick(now)
    await Promise.resolve()
    if (called.length !== 1 || !committedBeforeHandler)
      throw new Error('The first handler did not receive a committed queued run.')
    const other = delegations.find((delegation) => delegation !== called[0])!
    const finished = now + 25
    let accepted: boolean
    if (interval) {
      // Reproduce the persisted effects of a manual completion without a model call.
      db.transaction(() => {
        db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created,manual) VALUES('manual',?,?,'queued',?,1)")
          .run(other, now, now)
        db.exec("UPDATE task_runs SET state='running',attempts=1 WHERE id='manual'")
        db.prepare("UPDATE task_runs SET state='succeeded',finished=? WHERE id='manual'").run(finished)
        db.prepare('UPDATE schedules SET lastRun=? WHERE delegation=?').run(finished, other)
      }).immediate()
      accepted = true
    } else if (action === 'busy') accepted = chat.claimScheduledRun(other, now - 1) !== null
    else if (action === 'reconfigure_future') {
      accepted = scheduler.configure(
        other,
        { purpose: 'agent', kind: 'at', at: now + 60_000, timezone: 'Asia/Shanghai', firstBehavior: 'notify' },
        now,
      )
    } else accepted = chat.controlTask(other, action, now) === 202
    const writesBeforeRelease = Number(writes.get(other))
    releaseFirst()
    await ticking
    if (!accepted) throw new Error('The requested control or reconfiguration was not applied.')
    const dispatched = called.includes(other)
    const enqueued = !!queued.get(other, now)
    const state = scheduler.state(other)
    console.log(`[agent ${action}] 1. Scheduler claimed the first due agent handler and is awaiting it.`)
    console.log(`[agent ${action}] 2. Control/reconfigure(${action}) accepted=${accepted}; schedule status=${state?.status}, nextRun=${state?.nextRun}.`)
    const extraWrites = Number(writes.get(other)) - writesBeforeRelease
    console.log(`[agent ${action}] 3. Stale slot enqueued=${enqueued}, handler called=${dispatched}, schedule updates=${extraWrites}.`)
    return !originalSlot || hooks[0] !== called[0] || hooks.includes(other) !== (action === 'busy') ||
      enqueued || dispatched || extraWrites !== Number(interval) || state?.lastRun !== (interval ? finished : null) ||
      (interval && state?.nextRun !== finished + plan.everyMs)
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
    (await replayAgent('reconfigure_future')) ||
    (await replayAgent('busy')) ||
    (await replayAgent('manual_finished'))
  if (agentReproduced) {
    console.error(
      'The current code violates scheduler control or claim invariants. Exit 0 means the defect is present.',
    )
    return 0
  }
  console.log('Control and claim checks passed for pause, cancel, stop_future, reconfigure_future, busy and manual_finished.')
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
