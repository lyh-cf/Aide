import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { recover, recoverAll, supervise } from './recovery.mjs'

const [home, action] = process.argv.slice(2)

async function waitForCrash(stage) {
  const command = once(process, 'message', { signal: AbortSignal.timeout(20000) })
  process.send({ stage })
  const [message] = await command
  assert.equal(message, 'close')
}

async function run() {
  const { engine, record, release } = supervise(home)
  try {
    if (action === 'registered') return await waitForCrash(action)
    const policy = { auto: 'auto', timer: 'timer', bounded: 'bounded', stalled: 'bounded', unstarted: 'bounded' }[action] ?? 'manual'
    const id = engine.create(action === 'stalled' ? 'stalled' : 'hold', policy)
    if (action === 'created') return await waitForCrash(action)
    record(id)
    if (action === 'deadline') {
      const waiting = engine.hold(id)
      await waiting.ready
      const before = engine.state(id)
      const outcome = await Promise.race([delay(100, 'timeout'), waiting.closed.then(() => 'exited')])
      if (outcome === 'timeout') engine.remove(id, 'hold')
      return { before, outcome, clientExit: await waiting.closed, remaining: engine.owned().length }
    }
    if (action === 'unstarted') return await waitForCrash(action)
    assert.ok(['running', 'auto', 'timer', 'bounded', 'stalled'].includes(action))
    engine.start(id)
    assert.equal(engine.state(id), 'running 0')
    if (policy !== 'manual') {
      const digest = engine.readResult(id)
      const stopped = action === 'stalled' && engine.stopped(id)
      process.send({ stage: action, digest, stopped })
      await once(process, 'message', { signal: AbortSignal.timeout(10000) })
      return
    }
    await waitForCrash(action)
    engine.remove(id)
  } finally {
    release()
  }
}

if (action === 'scan') {
  process.send(recoverAll(home))
} else if (action === 'recover' || action === 'interrupt') {
  const result = recover(home, action === 'interrupt' ? () => process.kill(process.pid, 'SIGKILL') : undefined)
  process.send(result)
} else {
  const result = await run()
  if (result) process.send(result)
}
