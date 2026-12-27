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
type DueSlot = { delegation: string; plan: string; nextRun: number; revision: number; schedule_version: number }

export function openScheduler(
  db: Database.Database,
  options: { clock?: () => number } = {},
) {
  const clock = options.clock ?? Date.now
  const handlers = new Map<Purpose, ClaimOptions & { handler: Handler }>()
  const inFlight = new Set<string>()
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  // 计划到了结束时间、刚变为已到期时调用一次
  let expired: (delegation: string) => void = () => {}

  function register(purpose: Purpose, handler: Handler, { onClaim }: ClaimOptions = {}) {
    handlers.set(purpose, { handler, onClaim })
  }

  function onExpire(handler: (delegation: string) => void) {
    expired = handler
  }

  function scheduleRow(delegation: string) {
    return db
      .prepare(
        `SELECT s.status,s.plan,s.nextRun,s.lastRun,s.missed,s.revision,s.schedule_version
         FROM schedules s WHERE s.delegation=?`,
      )
      .get(delegation) as
      | {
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
        db.prepare("UPDATE delegations SET state='Active' WHERE id=? AND state='Completed'").run(delegation)
      }
      db.prepare(
        `INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed,schedule_version)
         VALUES(?,COALESCE((SELECT revision FROM delegations WHERE id=?),0),?,?,?,NULL,0,1)
         ON CONFLICT(delegation) DO UPDATE SET
           status=excluded.status,plan=excluded.plan,nextRun=excluded.nextRun,missed=0,
           schedule_version=schedules.schedule_version+1`,
      ).run(delegation, delegation, status, JSON.stringify(plan), nextRun)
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

  const claimSlot = db.transaction((
    row: DueSlot, at: number, kind: Plan['kind'], next: ReturnType<typeof advance>, onClaim: ClaimOptions['onClaim'],
  ) => {
    const current = scheduleRow(row.delegation)
    if (
      !current || current.status !== 'active' ||
      current.nextRun !== row.nextRun ||
      current.revision !== row.revision ||
      current.schedule_version !== row.schedule_version
    ) return null
    if (kind === 'after_completion' && syncDueInterval.run({ at, delegation: row.delegation }).changes) return null
    const runId = onClaim?.(row.delegation, at)
    if (runId === null) return null // Busy slots stay due. A cap pause belongs to the hook.
    const advanced = db.prepare(
      `UPDATE schedules SET nextRun=?,lastRun=?,missed=missed+?
       WHERE delegation=? AND status='active' AND nextRun=? AND revision=? AND schedule_version=?`,
    ).run(next.nextRun, at, next.missed, row.delegation, row.nextRun, row.revision, row.schedule_version)
    if (!advanced.changes) throw Error('领取后计划未推进')
    return { runId }
  })

  async function tick(at = clock()) {
    const triggered: { delegation: string; kind: Purpose }[] = []
    if (stopped) return { at, triggered }
    syncCompleted(at)
    const due = db
      .prepare(
        `SELECT s.delegation,s.plan,s.nextRun,d.revision,s.schedule_version
         FROM schedules s JOIN delegations d ON d.id=s.delegation
         WHERE s.status='active' AND d.state='Active' AND s.plan IS NOT NULL
           AND s.nextRun IS NOT NULL AND s.nextRun<=?`,
      )
      .all(at) as DueSlot[]
    const claimErrors: unknown[] = []
    for (const row of due) {
      // An earlier handler may have yielded to shutdown after the due scan.
      if (stopped) break
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      const registration = handlers.get(plan.purpose)
      if (!registration || inFlight.has(row.delegation)) continue
      const { handler, onClaim } = registration
      let claimed
      try {
        // Calendar catch-up can be expensive. Validate its input slot again under the write lock.
        const next = advance(plan, row.nextRun, at)
        claimed = claimSlot.immediate(row, at, plan.kind, next, onClaim)
      } catch (error) {
        // Report the failed claim after giving other due reminders a chance to run.
        claimErrors.push(error)
        continue
      }
      if (!claimed) continue
      inFlight.add(row.delegation)
      try {
        const handled = claimed.runId === undefined
          ? await handler(row.delegation, at)
          : await handler(row.delegation, at, claimed.runId)
        if (handled) triggered.push({ delegation: row.delegation, kind: plan.purpose })
      } catch {
        // A committed claim is recoverable even if the handler never started its attempt.
      } finally {
        inFlight.delete(row.delegation)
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

  async function startup() {
    if (stopped || timer) return stop
    timer = setInterval(() => void tick().catch(() => {}), 1000)
    timer.unref()
    await tick()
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

  return { configure, register, onExpire, tick, startup, stop, state }
}
export type SchedulerService = ReturnType<typeof openScheduler>
