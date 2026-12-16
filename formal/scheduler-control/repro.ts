import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openResources } from '../../apps/server/src/modules/resources/index.js'
import { openResearch } from '../../apps/server/src/modules/research/index.js'
import { openScheduler } from '../../apps/server/src/modules/scheduler/index.js'

type ControlAction = 'pause' | 'cancel'

async function replay(action: ControlAction) {
  const home = mkdtempSync(join(tmpdir(), `aide-scheduler-control-repro-${action}-`))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const tasks = openDelegations(db)
    const resources = openResources(db, home, account.model.info)
    const research = openResearch(db, resources, account.model, tasks)
    let now = 1_000_000
    const scheduler = openScheduler(db, { clock: () => now })

    const makeDelegation = (label: string) => {
      const origin = randomUUID()
      tasks.propose({ id: origin, question: `请研究项目 ${label} 的源码` })
      const draft = tasks.list().find((item) => item.origin === origin)!
      tasks.confirm(draft.id, { ...draft.terms, source: `${label}@1` })
      return draft.id
    }

    const delegations = [makeDelegation('one'), makeDelegation('two')]
    const due = now + 10_000
    for (const delegation of delegations) {
      scheduler.configure(
        delegation,
        {
          purpose: 'observe',
          kind: 'fixed_interval',
          everyMs: 10_000,
          timezone: 'Asia/Shanghai',
          firstBehavior: 'baseline',
        },
        now,
      )
    }

    let releaseFirst!: () => void
    const firstHandlerGate = new Promise<void>((resolveFirst) => {
      releaseFirst = resolveFirst
    })
    const called: string[] = []
    scheduler.register('observe', async (delegation) => {
      called.push(delegation)
      if (called.length === 1) await firstHandlerGate
      return true
    })

    now = due + 1_000
    const ticking = scheduler.tick(now)
    await Promise.resolve()
    if (called.length !== 1) throw new Error('The first scheduled handler did not start.')
    const first = called[0]!
    const other = delegations.find((delegation) => delegation !== first)!

    const controlStatus = research.control(other, action)
    releaseFirst()
    const result = await ticking
    const pendingControl = db
      .prepare('SELECT control FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
      .pluck()
      .get(other)
    const state = scheduler.state(other)
    const dispatched = called.includes(other)
    const reproduced =
      controlStatus === 202 &&
      dispatched &&
      result.triggered.some((item) => item.delegation === other) &&
      pendingControl === action &&
      state?.lastRun === now

    console.log(`[${action}] 1. Scheduler claimed the first due handler and is awaiting it.`)
    console.log(`[${action}] 2. User requested ${action} for the other due schedule; control intent is committed.`)
    console.log(`[${action}] 3. First handler returned; the immediate claim transaction rechecked stop intent.`)
    console.log(`[${action}] 4. Stopped handler was called: ${dispatched}; lastRun stayed unset: ${state?.lastRun === null}.`)
    console.log(`[${action}] 5. Pending control remains: ${String(pendingControl)}.`)
    return reproduced
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

async function main() {
  const reproduced = (await replay('pause')) || (await replay('cancel'))
  if (reproduced) {
    console.error('The current code still reproduces NoDispatchAfterControlIntent. Exit 0 means the defect is present.')
    return 0
  }
  console.log('NoDispatchAfterControlIntent holds for pause and cancel: no stopped handler was dispatched.')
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
