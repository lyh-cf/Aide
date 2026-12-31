import {
  emitSchedulePointerInTx, emitTimerPointerInTx, settleTimerPointerInTx, scheduleKey, timerKey,
  type SchedulePointer, type TimerPointer,
} from '../inbox/index.js'
import type Database from 'better-sqlite3'
import { SchedulePlan, ScheduleState } from '@aide/contracts'

type Plan = typeof SchedulePlan._output
type Purpose = Plan['purpose']

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string) {
  let value = formatters.get(timeZone)
  if (!value) {
    value = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, value)
  }
  return value
}

function localParts(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(ms))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
  }
}

function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
) {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const local = localParts(guess, timeZone)
  const asUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
  )
  const corrected = guess + (guess - asUtc)
  const check = localParts(corrected, timeZone)
  if (
    check.year === year &&
    check.month === month &&
    check.day === day &&
    check.hour === hour &&
    check.minute === minute
  )
    return corrected
  return corrected + (guess - asUtc)
}

export function nextRunFor(plan: Plan, from: number, inclusive = false) {
  if (plan.kind === 'once' || plan.kind === 'after_completion') return null
  if (plan.kind === 'at') {
    if (!plan.at) return null
    return inclusive ? (plan.at >= from ? plan.at : null) : plan.at > from ? plan.at : null
  }
  if (plan.kind === 'fixed_interval') {
    if (!plan.everyMs) return null
    const anchor = plan.at ?? from
    if (anchor > from || (inclusive && anchor === from)) return anchor
    const delta = Math.max(0, from - anchor)
    const steps = inclusive
      ? Math.ceil(delta / plan.everyMs)
      : Math.floor(delta / plan.everyMs) + 1
    return anchor + steps * plan.everyMs
  }
  const [hour, minute] = (plan.timeOfDay ?? '09:00')
    .split(':')
    .map(Number) as [number, number]
  const base = localParts(from, plan.timezone)
  for (let offset = 0; offset <= 14; offset++) {
    const date = new Date(Date.UTC(base.year, base.month - 1, base.day + offset))
    const weekday = date.getUTCDay()
    if (plan.weekdays?.length && !plan.weekdays.includes(weekday)) continue
    const candidate = zonedToUtc(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      hour,
      minute,
      plan.timezone,
    )
    if (inclusive ? candidate >= from : candidate > from) return candidate
  }
  return null
}

function advance(plan: Plan, due: number, now: number) {
  if (
    plan.kind === 'once' ||
    plan.kind === 'at' ||
    plan.kind === 'after_completion'
  )
    return { nextRun: null, missed: 0 }
  let next = nextRunFor(plan, due, false)
  let missed = 0
  while (next !== null && next <= now) {
    const following = nextRunFor(plan, next, false)
    if (following === null) break
    next = following
    missed += 1
  }
  return { nextRun: next, missed }
}

type Handler = (delegation: string, at: number, claimedRunId?: string) => boolean | Promise<boolean>
type ClaimOptions = { onClaim?: (delegation: string, at: number) => string | null }
type TimerRegistration = {
  handler: (id: string, at: number, runId: string) => boolean | Promise<boolean>
  onClaim: (id: string, at: number) => string | null
}
type Pending = { id: string; source: 'timer' | 'delegation'; target: string; key: string; payload: string; topic: number }

export function openScheduler(
  db: Database.Database,
  options: { clock?: () => number; maxSlowConcurrency?: number } = {},
) {
  const clock = options.clock ?? Date.now
  const maxSlowConcurrency = Math.max(1, options.maxSlowConcurrency ?? 3)
  const handlers = new Map<Purpose, ClaimOptions & { handler: Handler }>()
  const inFlight = new Set<string>()
  const inFlightTimers = new Set<string>()
  const activeRuns = new Set<Promise<void>>()
  let activeSlow = 0
  let dispatching = false
  let timerRegistration: TimerRegistration | undefined
  function registerTimer(handler: TimerRegistration['handler'], { onClaim }: Pick<TimerRegistration, 'onClaim'>) {
    timerRegistration = { handler, onClaim }
  }
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  // 计划到了结束时间、刚变为已到期时调用一次
  let expired: (delegation: string) => void = () => {}
  const timerMode = db.prepare<[string], string>('SELECT mode FROM timers WHERE id=?').pluck()
  const isFastTimer = (ptr: Pending) => ptr.source === 'timer' && timerMode.get(ptr.target) === 'remind'

  function register(purpose: Purpose, handler: Handler, { onClaim }: ClaimOptions = {}) {
    handlers.set(purpose, { handler, onClaim })
  }

  function onExpire(handler: (delegation: string) => void) {
    expired = handler
  }

  function scheduleRow(delegation: string) {
    return db
      .prepare(
        `SELECT s.status,s.plan,s.nextRun,s.lastRun,s.missed,s.revision,s.schedule_version,d.state,d.revision AS currentRevision
         FROM schedules s JOIN delegations d ON d.id=s.delegation WHERE s.delegation=?`,
      )
      .get(delegation) as
      | {
          state: string
          currentRevision: number
          status: string
          plan: string | null
          nextRun: number | null
          lastRun: number | null
          missed: number
          revision: number
          schedule_version: number
        }
      | undefined
  }

  function configure(delegation: string, input: Plan, at = clock()) {
    const parsed = SchedulePlan.safeParse(input)
    if (!parsed.success) return false
    const plan = parsed.data.kind === 'once' ? { ...parsed.data, immediate: false } : parsed.data
    const state = db
      .prepare('SELECT state FROM delegations WHERE id=?')
      .pluck()
      .get(delegation) as string | undefined
    if (!state || state === 'Cancelled') return false
    try {
      nextRunFor(plan, at, false)
    } catch {
      return false
    }
    const hasPriorOrLiveRun = Boolean(
      db.prepare('SELECT 1 FROM task_runs WHERE delegation=? LIMIT 1').pluck().get(delegation),
    )
    const computedNext = nextRunFor(plan, at, false)
    if (plan.kind === 'at' && computedNext === null) return false
    if (state === 'Completed' && plan.kind === 'once') return false
    const nextRun =
      plan.kind === 'after_completion'
        ? !hasPriorOrLiveRun || state === 'Completed'
          ? at
          : null
        : computedNext
    const status = state === 'Paused' ? 'paused' : 'active'
    db.transaction(() => {
      if (state === 'Completed') {
        if (db.prepare("UPDATE delegations SET state='Active' WHERE id=? AND state='Completed'").run(delegation).changes !== 1)
          throw Error('委托重新激活未提交')
      }
      if (db.prepare(
        `INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed,schedule_version)
         VALUES(?,COALESCE((SELECT revision FROM delegations WHERE id=?),0),?,?,?,NULL,0,1)
         ON CONFLICT(delegation) DO UPDATE SET
           status=excluded.status,plan=excluded.plan,nextRun=excluded.nextRun,missed=0,
           schedule_version=schedules.schedule_version+1`,
      ).run(delegation, delegation, status, JSON.stringify(plan), nextRun).changes !== 1) throw Error('委托改期未提交')
    }).immediate()
    return true
  }

  // The latest run may have finished during another handler's await. Use the same
  // completion and version checks both before the due scan and under the claim lock.
  const completedIntervals = `SELECT s.delegation,s.nextRun,s.revision,s.schedule_version,
      t.finished + (s.plan->>'everyMs') AS following
    FROM schedules s JOIN delegations d ON d.id=s.delegation
    JOIN task_runs t ON t.rowid=(SELECT MAX(rowid) FROM task_runs WHERE delegation=s.delegation)
    LEFT JOIN delegation_attempts a ON a.run=t.id AND a.attempt=1
    WHERE s.status='active' AND d.state='Active' AND s.plan->>'kind'='after_completion'
      AND t.state IN ('succeeded','failed') AND t.finished IS NOT NULL
      AND (s.nextRun IS NULL OR (s.nextRun<=@at AND t.finished>=s.nextRun
        AND COALESCE(a.schedule_version,t.claimed_schedule_version,s.schedule_version)=s.schedule_version
        AND COALESCE(a.revision,t.claimed_revision,s.revision)=s.revision))`
  const syncIntervals = (filter: string) => db.prepare(`UPDATE schedules AS current SET nextRun=slot.following
    FROM (${completedIntervals} ${filter}) AS slot
    WHERE current.delegation=slot.delegation AND current.nextRun IS slot.nextRun
      AND current.revision=slot.revision AND current.schedule_version=slot.schedule_version`)
  const syncAllIntervals = syncIntervals('')
  const syncDueInterval = syncIntervals('AND s.delegation=@delegation')

  function syncCompleted(at: number) {
    syncAllIntervals.run({ at })
    for (const row of db
      .prepare(
        `SELECT s.delegation,s.plan FROM schedules s JOIN delegations d ON d.id=s.delegation
         WHERE s.status='active' AND s.plan IS NOT NULL`,
      )
      .all() as { delegation: string; plan: string }[]) {
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      if (
        plan.expiresAt &&
        plan.expiresAt <= at &&
        db
          .prepare(
            "UPDATE schedules SET status='expired',nextRun=NULL WHERE delegation=? AND status='active'",
          )
          .run(row.delegation).changes
      ) {
        try {
          expired(row.delegation)
        } catch {
          console.error('到期通知失败')
        }
      }
    }
  }


  const schedulesDue = db.prepare<[number], SchedulePointer>(`
    SELECT s.delegation,s.plan,s.nextRun,d.revision,s.schedule_version AS scheduleVersion
    FROM schedules s JOIN delegations d ON d.id=s.delegation
    WHERE s.status='active' AND d.state='Active' AND s.plan IS NOT NULL
      AND s.nextRun IS NOT NULL AND s.nextRun<=? ORDER BY s.nextRun,s.rowid`)
  const timersDue = db.prepare<[number], TimerPointer>(`SELECT id AS timerId,topic,fire_at AS fireAt
    FROM timers WHERE status='pending' AND fire_at<=? ORDER BY fire_at,rowid`)

  function emitDue(at = clock()) {
    const schedules: string[] = []
    const timers: string[] = []
    if (stopped) return { at, schedules, timers }
    syncCompleted(at)
    return db.transaction(() => {
      for (const slot of schedulesDue.all(at)) {
        if (!inFlight.has(slot.delegation) && handlers.has(SchedulePlan.parse(JSON.parse(slot.plan)).purpose))
          schedules.push(emitSchedulePointerInTx(db, { ...slot, at }))
      }
      if (timerRegistration) {
        for (const timer of timersDue.all(at)) {
          if (!inFlightTimers.has(timer.timerId)) timers.push(emitTimerPointerInTx(db, { ...timer, at }))
        }
      }
      return { at, schedules, timers }
    }).immediate()
  }

  // Another tick may have consumed or cancelled this same snapshot while a handler awaited.
  const pending = db.prepare(`SELECT 1 FROM event_inbox WHERE id=? AND state='pending'`)
  function discard(id: string, at: number) {
    settleTimerPointerInTx(db, id, 'cancelled', at)
    return null
  }

  const claimSlot = db.transaction((
    ptr: Pending, row: SchedulePointer, at: number, kind: Plan['kind'],
    next: ReturnType<typeof advance>, onClaim: ClaimOptions['onClaim'],
  ) => {
    if (!pending.get(ptr.id)) return null
    const current = scheduleRow(ptr.target)
    if (
      !current || current.status !== 'active' || current.state !== 'Active' ||
      current.nextRun !== row.nextRun || current.plan !== row.plan ||
      current.revision !== row.revision || current.currentRevision !== row.revision ||
      current.schedule_version !== row.scheduleVersion ||
      row.delegation !== ptr.target || scheduleKey(row) !== ptr.key || row.nextRun > at
    ) return discard(ptr.id, at)
    if (kind === 'after_completion' && syncDueInterval.run({ at, delegation: row.delegation }).changes)
      return discard(ptr.id, at)
    const runId = onClaim?.(row.delegation, at)
    if (runId === null) {
      if (scheduleRow(row.delegation)?.status !== 'active') return discard(ptr.id, at)
      return null
    }
    const advanced = db.prepare(
      `UPDATE schedules SET nextRun=?,lastRun=?,missed=missed+?
       WHERE delegation=? AND status='active' AND nextRun=? AND revision=? AND schedule_version=?`,
    ).run(next.nextRun, at, next.missed, row.delegation, row.nextRun, row.revision, row.scheduleVersion)
    if (advanced.changes !== 1) throw Error('领取后计划未推进')
    settleTimerPointerInTx(db, ptr.id, 'done', at)
    return { runId }
  })

  const claimTimer = db.transaction((ptr: Pending, at: number, onClaim: TimerRegistration['onClaim']) => {
    if (!pending.get(ptr.id)) return null
    const row: TimerPointer = JSON.parse(ptr.payload)
    const valid = db.prepare("SELECT 1 FROM timers WHERE id=? AND topic=? AND status='pending' AND fire_at=?")
    if (row.timerId !== ptr.target || row.topic !== ptr.topic || row.fireAt > at || timerKey(row) !== ptr.key ||
      !valid.get(ptr.target, ptr.topic, row.fireAt)) return discard(ptr.id, at)
    const runId = onClaim(ptr.target, at)
    if (runId === null) {
      if (!valid.get(ptr.target, ptr.topic, row.fireAt)) return discard(ptr.id, at)
      return null
    }
    settleTimerPointerInTx(db, ptr.id, 'done', at)
    return runId
  })

  function orderDue(due: Pending[]) {
    const fast: Pending[] = []
    const slow: Pending[] = []
    for (const ptr of due) (isFastTimer(ptr) ? fast : slow).push(ptr)
    return { fast, slow, ordered: [...fast, ...slow] }
  }

  function trackBackground(work: Promise<void>) {
    activeRuns.add(work)
    void work.finally(() => { activeRuns.delete(work) })
  }

  function dispatch(at = clock()) {
    if (stopped || dispatching) return { at, launched: 0 }
    dispatching = true
    let launched = 0
    const claimErrors: unknown[] = []
    try {
      emitDue(at)
      if (stopped) return { at, launched }
      const rawDue = db.prepare<[number], Pending>(`SELECT id,source,external_id AS target,dedupe_key AS key,
        payload_json AS payload,topic FROM event_inbox WHERE state='pending' AND source_class='timer'
        AND source IN ('delegation','timer') AND available_at<=? ORDER BY seq`).all(at)
      const { fast, slow } = orderDue(rawDue)
      for (const ptr of fast) {
        if (stopped) break
        const id = ptr.target
        if (!timerRegistration || inFlightTimers.has(id)) continue
        let runId
        try {
          runId = claimTimer.immediate(ptr, at, timerRegistration.onClaim)
        } catch (error) {
          claimErrors.push(error)
          continue
        }
        if (!runId) continue
        inFlightTimers.add(id)
        launched++
        const reg = timerRegistration
        trackBackground(Promise.resolve().then(() => reg.handler(id, at, runId)).then(() => {}, () => {}).finally(() => {
          inFlightTimers.delete(id)
        }))
      }
      for (const ptr of slow) {
        if (stopped || activeSlow >= maxSlowConcurrency) break
        const id = ptr.target
        if (ptr.source === 'timer') {
          if (!timerRegistration || inFlightTimers.has(id)) continue
          let runId
          try {
            runId = claimTimer.immediate(ptr, at, timerRegistration.onClaim)
          } catch (error) {
            claimErrors.push(error)
            continue
          }
          if (!runId) continue
          inFlightTimers.add(id)
          activeSlow++
          launched++
          const reg = timerRegistration
          trackBackground(Promise.resolve().then(() => reg.handler(id, at, runId)).then(() => {}, () => {}).finally(() => {
            inFlightTimers.delete(id)
            activeSlow--
            if (!stopped && db.open) queueMicrotask(() => { try { dispatch() } catch {} })
          }))
          continue
        }
        if (inFlight.has(id)) continue
        const row: SchedulePointer = JSON.parse(ptr.payload)
        const plan = SchedulePlan.parse(JSON.parse(row.plan))
        const registration = handlers.get(plan.purpose)
        if (!registration) continue
        const { handler, onClaim } = registration
        let claimed
        try {
          const next = advance(plan, row.nextRun, at)
          claimed = claimSlot.immediate(ptr, row, at, plan.kind, next, onClaim)
        } catch (error) {
          claimErrors.push(error)
          continue
        }
        if (!claimed) continue
        inFlight.add(id)
        activeSlow++
        launched++
        const runId = claimed.runId
        trackBackground(Promise.resolve().then(() => (runId === undefined ? handler(id, at) : handler(id, at, runId))).then(() => {}, () => {}).finally(() => {
          inFlight.delete(id)
          activeSlow--
          if (!stopped && db.open) queueMicrotask(() => { try { dispatch() } catch {} })
        }))
      }
    } finally {
      dispatching = false
    }
    if (claimErrors.length) throw claimErrors[0]
    return { at, launched }
  }

  async function tick(at = clock()) {
    const triggered: { delegation: string; kind: Purpose }[] = []
    emitDue(at)
    if (stopped) return { at, triggered }
    const due = db.prepare<[number], Pending>(`SELECT id,source,external_id AS target,dedupe_key AS key,
      payload_json AS payload,topic FROM event_inbox WHERE state='pending' AND source_class='timer'
      AND source IN ('delegation','timer') AND available_at<=? ORDER BY seq`).all(at)
    const claimErrors: unknown[] = []
    for (const ptr of due) {
      if (stopped) break
      const id = ptr.target
      if (ptr.source === 'timer') {
        if (!timerRegistration || inFlightTimers.has(id)) continue
        let runId
        try {
          runId = claimTimer.immediate(ptr, at, timerRegistration.onClaim)
        } catch (error) {
          claimErrors.push(error)
          continue
        }
        if (!runId) continue
        inFlightTimers.add(id)
        try {
          await timerRegistration.handler(id, at, runId)
        } catch {
          // Timer recovery owns an interrupted attempt from here on.
        } finally {
          inFlightTimers.delete(id)
        }
        continue
      }
      if (inFlight.has(id)) continue
      const row: SchedulePointer = JSON.parse(ptr.payload)
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      const registration = handlers.get(plan.purpose)
      if (!registration) continue
      const { handler, onClaim } = registration
      let claimed
      try {
        const next = advance(plan, row.nextRun, at)
        claimed = claimSlot.immediate(ptr, row, at, plan.kind, next, onClaim)
      } catch (error) {
        claimErrors.push(error)
        continue
      }
      if (!claimed) continue
      inFlight.add(id)
      try {
        const handled = claimed.runId === undefined ? await handler(id, at) : await handler(id, at, claimed.runId)
        if (handled) triggered.push({ delegation: id, kind: plan.purpose })
      } catch {
        // A committed claim is recoverable even if the handler never started its attempt.
      } finally {
        inFlight.delete(id)
      }
    }
    if (claimErrors.length) throw claimErrors[0]
    return { at, triggered }
  }

  function stop() {
    stopped = true
    clearInterval(timer)
    timer = undefined
  }

  async function drain() {
    while (activeRuns.size) await Promise.allSettled([...activeRuns])
  }

  async function startup() {
    if (stopped || timer) return stop
    timer = setInterval(() => { try { dispatch() } catch {} }, 1000)
    timer.unref()
    try { dispatch() } catch {}
    return stop
  }

  function state(delegation: string): typeof ScheduleState._output | null {
    const row = scheduleRow(delegation)
    if (!row?.plan) return null
    return ScheduleState.parse({
      ...JSON.parse(row.plan),
      status: row.status,
      nextRun: row.nextRun,
      lastRun: row.lastRun,
      missed: row.missed,
    })
  }

  return { configure, register, registerTimer, emitDue, onExpire, dispatch, drain, tick, startup, stop, state }
}
export type SchedulerService = ReturnType<typeof openScheduler>
