import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/src/database.js'
import { openLedgers } from '../../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../../apps/server/src/modules/notifications/index.js'
import { computeEffectiveThreshold, evaluateQuietGate, openImDispatcher } from '../../apps/server/src/modules/outbox/index.js'

type Event = {
  label: string; key: string; positive: boolean; significance: number; noReply: boolean
  runKind: 'remind' | 'alert' | 'patrol'
}

// Fixed model outputs, independent labels. The second observation of each
// already delivered item has high confidence but no new information.
function examples() {
  const cases: Event[] = []
  function add(label: string, scores: number[], positive: boolean, runKind: Event['runKind'] = 'patrol') {
    scores.forEach((significance, i) => cases.push({
      label, positive, significance, runKind, key: (label === '重复' ? '新进展' : label) + i,
      noReply: label === '无变化',
    }))
  }
  add('准时提醒', [0, 0.1, 0.25, 0.4], true, 'remind')
  add('连续读取失败', [0, 0.1], true, 'alert')
  add('新进展', [0.74, 0.75, 0.87, 0.9, 0.94, 0.97, 0.8, 0.73, 0.7, 0.94, 0.86, 0.83, 0.95, 0.78], true)
  add('无变化', Array(15).fill(0.1), false)
  add('页面微调', [0.12, 0.31, 0.25, 0.39, 0.49, 0.44, 0.55, 0.6, 0.66, 0.67], false)
  add('重复', Array(8).fill(0.95), false)
  add('传闻', [0.3, 0.43, 0.5, 0.52, 0.64, 0.68, 0.71], false)
  return cases
}

async function trial() {
  const home = mkdtempSync(join(tmpdir(), 'aide-quiet-eval-'))
  const db = openDatabase(home)
  const now = Date.parse('2031-03-04T03:00:00Z')
  let release!: () => void
  const slow = new Promise<void>(resolve => { release = resolve })
  try {
    const owner = randomUUID()
    db.prepare("INSERT INTO delegations(id,origin,state,terms) VALUES(?,'origin','Active','{}')").run(owner)
    db.exec("INSERT INTO turns(id,kind,question,state) VALUES('rated','task','上次交付','done')")
    db.prepare(`INSERT INTO task_runs(id,delegation,state,scheduledAt,created,finished,turn,rating)
      VALUES('prior',?,'succeeded',1,1,1,'rated','not_useful')`).run(owner)
    db.exec("INSERT INTO delegation_attempts(run,attempt,revision,state,started) VALUES('prior',1,1,'succeeded',1)")
    const web = openNotifications(db)
    const base = web.preferences().quietThreshold
    const effective = computeEffectiveThreshold(db, base, owner, 1)
    const cases = examples()
    const im = openImDispatcher(db, {
      recipients: channel => channel === 'telegram' ? ['a','b','c','d','e'] : [],
      closed: () => false, clock: () => now, onError: () => {},
      failure: () => ({ message: 'synthetic', retryable: false }),
      deliver: async (_, __, { progress }) => { await slow; progress.confirm('["text:0"]') },
    })
    db.transaction(() => im.enqueueInTx('slow', '合成消息', [], false)).immediate()
    const sending = im.flushIm()
    await Promise.resolve()
    const busy = db.prepare("SELECT COUNT(*) FROM outbox WHERE state='sending'").pluck().get()
    function score(arm: 'NO_REPLY' | 'default' | 'calibrated') {
      let tp = 0, fp = 0, missedUrgent = 0
      const errors: string[] = []
      for (const [i, e] of cases.entries()) {
        const gate = evaluateQuietGate({ ...e, effectiveThreshold: arm === 'calibrated' ? effective : base })
        const delivered = arm === 'NO_REPLY' ? !e.noReply : gate.deliver && db.transaction(() => {
          const ledger = openLedgers(db, { delegation: owner, topic: 1 }, () => [], () => now)
          if (!ledger.claim(now, false, { title: e.label, key: arm + ':' + e.key })) return false
          if (arm === 'calibrated') web.enqueue({
            delegation: owner, kind: 'task', title: e.label, body: e.key, dedupeKey: 'event:' + i, onTime: e.runKind === 'remind',
          }, now)
          return true
        }).immediate()
        if (delivered) e.positive ? tp++ : fp++
        if (!delivered && e.runKind !== 'patrol') missedUrgent++
        if (delivered !== e.positive) errors.push(e.label + ':' + i)
      }
      return { tp, fp, missedUrgent, precision: tp / Math.max(1, tp + fp), far: fp / 40, errors }
    }
    const baseline = score('NO_REPLY'), defaultGate = score('default'), calibrated = score('calibrated')
    const start = performance.now()
    const projected = web.dispatch(now)
    const webMs = performance.now() - start
    const blocked = web.overview().pending
    release()
    await sending
    const failed = cases.length !== 60 || busy !== 4 || projected !== calibrated.tp + calibrated.fp || blocked !== 0 ||
      calibrated.precision < 0.9 || calibrated.far > 0.05 || calibrated.missedUrgent !== 0 ||
      calibrated.precision <= defaultGate.precision || defaultGate.precision <= baseline.precision
    return { cases: cases.length, baseline, defaultGate, calibrated, effective, busy, projected, blocked, webMs, failed }
  } finally {
    release()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

export async function evaluateSlice5(trials: number) {
  const runs = []
  for (let i = 0; i < trials; i++) runs.push(await trial())
  const { webMs, failed, ...sample } = runs[0]!
  return { slice: 5, trials, errors: runs.filter(r => r.failed).length, ...sample,
    maxWebDispatchMs: Math.max(...runs.map(r => r.webMs)), blockedByIm: runs.reduce((n, r) => n + r.blocked, 0) }
}
