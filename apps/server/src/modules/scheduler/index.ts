import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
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

type Handler = (delegation: string, at: number) => boolean | Promise<boolean>

export function openScheduler(
  db: Database.Database,
  options: { clock?: () => number } = {},
) {
  const clock = options.clock ?? Date.now
  const handlers = new Map<Purpose, Handler>()
  // 计划到了结束时间、刚变为已到期时调用一次
  let expired: (delegation: string) => void = () => {}

  function register(purpose: Purpose, handler: Handler) {
    handlers.set(purpose, handler)
  }

  function onExpire(handler: (delegation: string) => void) {
    expired = handler
  }

  function scheduleRow(delegation: string) {
    return db
      .prepare(
        `SELECT s.status,s.plan,s.nextRun,s.lastRun,s.missed,s.revision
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
        }
      | undefined
  }

  function configure(delegation: string, input: Plan, at = clock()) {
    const parsed = SchedulePlan.safeParse(input)
    if (!parsed.success) return false
    const plan = parsed.data
    const state = db
      .prepare('SELECT state FROM delegations WHERE id=?')
      .pluck()
      .get(delegation) as string | undefined
    if (!state) return false
    try {
      nextRunFor(plan, at, false)
    } catch {
      return false
    }
    const nextRun =
      plan.kind === 'after_completion' ? null : nextRunFor(plan, at, false)
    const status =
      state === 'Cancelled'
        ? 'cancelled'
        : state === 'Paused'
          ? 'paused'
          : state === 'Draft'
            ? 'awaiting_access'
            : 'active'
    db.prepare(
      `INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed)
       VALUES(?,COALESCE((SELECT revision FROM delegations WHERE id=?),0),?,?,?,NULL,0)
       ON CONFLICT(delegation) DO UPDATE SET
         status=excluded.status,plan=excluded.plan,nextRun=excluded.nextRun,missed=0`,
    ).run(delegation, delegation, status, JSON.stringify(plan), nextRun)
    return true
  }

  function syncCompleted(at: number) {
    const rows = db
      .prepare(
        `SELECT s.delegation,s.plan FROM schedules s JOIN delegations d ON d.id=s.delegation
         WHERE s.status='active' AND d.state='Active' AND s.plan IS NOT NULL AND s.nextRun IS NULL`,
      )
      .all() as { delegation: string; plan: string }[]
    for (const row of rows) {
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      if (plan.kind !== 'after_completion' || !plan.everyMs) continue
      const latest = db
        .prepare(
          "SELECT state,finished FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(row.delegation) as { state: string; finished: number | null } | undefined
      if (latest?.state === 'succeeded' && latest.finished) {
        db.prepare(
          "UPDATE schedules SET nextRun=? WHERE delegation=? AND status='active' AND nextRun IS NULL",
        ).run(latest.finished + plan.everyMs, row.delegation)
      }
    }
    for (const row of db
      .prepare(
        `SELECT s.delegation,s.plan FROM schedules s JOIN delegations d ON d.id=s.delegation
         WHERE s.status IN ('active','awaiting_access') AND s.plan IS NOT NULL`,
      )
      .all() as { delegation: string; plan: string }[]) {
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      if (
        plan.expiresAt &&
        plan.expiresAt <= at &&
        db
          .prepare(
            "UPDATE schedules SET status='expired',nextRun=NULL WHERE delegation=? AND status IN ('active','awaiting_access')",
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

  async function tick(at = clock()) {
    syncCompleted(at)
    const due = db
      .prepare(
        `SELECT s.delegation,s.plan,s.nextRun,s.missed,d.state,d.revision
         FROM schedules s JOIN delegations d ON d.id=s.delegation
         WHERE s.status='active' AND d.state='Active' AND s.plan IS NOT NULL
           AND s.nextRun IS NOT NULL AND s.nextRun<=?
           AND NOT EXISTS (
             SELECT 1 FROM runs r WHERE r.delegation=s.delegation
               AND r.control IN ('pause','cancel')
           )`,
      )
      .all(at) as {
      delegation: string
      plan: string
      nextRun: number
      missed: number
      revision: number
    }[]
    const triggered: { delegation: string; kind: string; run?: string }[] = []
    for (const row of due) {
      const plan = SchedulePlan.parse(JSON.parse(row.plan))
      const handler = handlers.get(plan.purpose)
      if (plan.purpose !== 'research' && !handler) continue
      const next = advance(plan, row.nextRun, at)
      const claimed = db.transaction(() => {
        const current = scheduleRow(row.delegation)
        if (
          !current ||
          current.status !== 'active' ||
          current.nextRun !== row.nextRun
        )
          return null
        const stopping = db
          .prepare(
            "SELECT 1 FROM runs WHERE delegation=? AND control IN ('pause','cancel') LIMIT 1",
          )
          .get(row.delegation)
        if (stopping) return null
        if (plan.purpose === 'research') {
          const live = db
            .prepare(
              "SELECT 1 FROM runs WHERE delegation=? AND state NOT IN ('succeeded','cancelled','failed') LIMIT 1",
            )
            .get(row.delegation)
          if (live) return null
          const run = randomUUID()
          db.prepare(
            "INSERT INTO runs(id,delegation,revision,state,reserved,created) VALUES(?,?,?,'queued',0,?)",
          ).run(run, row.delegation, row.revision, at)
          db.prepare(
            'UPDATE schedules SET nextRun=?,lastRun=?,missed=missed+? WHERE delegation=? AND nextRun=?',
          ).run(next.nextRun, at, next.missed, row.delegation, row.nextRun)
          return { kind: 'research', run }
        }
        db.prepare(
          'UPDATE schedules SET nextRun=?,lastRun=?,missed=missed+? WHERE delegation=? AND nextRun=?',
        ).run(next.nextRun, at, next.missed, row.delegation, row.nextRun)
        return { kind: plan.purpose }
      }).immediate()
      if (!claimed) continue
      if (claimed.kind === 'research') {
        triggered.push({ delegation: row.delegation, kind: claimed.kind, run: claimed.run })
        continue
      }
      try {
        const handled = await handler!(row.delegation, at)
        if (handled) triggered.push({ delegation: row.delegation, kind: claimed.kind })
      } catch {
        // The purpose handler owns failure coverage and backoff. The slot is
        // still advanced once, so a failed background fetch never hot-loops.
      }
    }
    return { at, triggered }
  }

  async function startup() {
    const timer = setInterval(() => void tick().catch(() => {}), 1000)
    timer.unref()
    await tick()
    return () => clearInterval(timer)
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

  return { configure, register, onExpire, tick, startup, state }
}
export type SchedulerService = ReturnType<typeof openScheduler>
