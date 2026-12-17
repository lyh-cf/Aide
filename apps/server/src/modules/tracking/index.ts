import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ReportTrack, ReportTrackInput, SchedulePlan, TrackingContinueResult } from '@aide/contracts'
import type { DelegationService } from '../delegation/index.js'
import type { NotificationService } from '../notifications/index.js'
import type { ObservationService } from '../observations/index.js'
import type { ResearchService } from '../research/index.js'

type TrackRow = {
  delegation: string
  id: string
  reportDelegation: string
  reportVersion: string
  conclusion: string
  keywords: string
  created: number
}

function normalize(value: unknown) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, ' ')
    .trim()
}

export function openTracking(
  db: Database.Database,
  dependencies: {
    delegations: DelegationService
    observations: ObservationService
    notifications: NotificationService
    research: ResearchService
    configureSchedule: (delegation: string, plan: typeof SchedulePlan._output) => boolean
  },
) {
  const { delegations, observations, notifications, research, configureSchedule } = dependencies
  // 委托只有默认的手动研究计划时，改为每天 09:00 检查来源，否则追踪永远不会自动检查
  function ensureDailyCheck(delegation: string) {
    const raw = db.prepare('SELECT plan FROM schedules WHERE delegation=?').pluck().get(delegation)
    const plan = raw ? SchedulePlan.safeParse(JSON.parse(String(raw))) : null
    if (plan?.success && !(plan.data.purpose === 'research' && plan.data.kind === 'once'))
      return 'kept' as const
    const daily = SchedulePlan.parse({
      purpose: 'track',
      kind: 'calendar',
      timezone: 'Asia/Shanghai',
      timeOfDay: '09:00',
      firstBehavior: 'baseline',
    })
    return configureSchedule(delegation, daily) ? ('daily' as const) : ('kept' as const)
  }
  function row(delegation: string) {
    return db.prepare('SELECT * FROM report_tracks WHERE delegation=?').get(delegation) as
      | TrackRow
      | undefined
  }

  function configure(input: typeof ReportTrackInput._output) {
    if (!research.report(input.reportDelegation, input.reportVersion)) return null
    const id = row(input.delegation)?.id ?? randomUUID()
    db.prepare(
      `INSERT INTO report_tracks(delegation,id,reportDelegation,reportVersion,conclusion,keywords,created)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(delegation) DO UPDATE SET
         reportDelegation=excluded.reportDelegation,reportVersion=excluded.reportVersion,
         conclusion=excluded.conclusion,keywords=excluded.keywords,created=excluded.created`,
    ).run(
      input.delegation,
      id,
      input.reportDelegation,
      input.reportVersion,
      input.conclusion,
      JSON.stringify(input.keywords),
      Date.now(),
    )
    return { id, schedule: ensureDailyCheck(input.delegation) }
  }

  function list(delegation: string) {
    const item = row(delegation)
    return item
      ? ReportTrack.parse({ ...item, keywords: JSON.parse(item.keywords) })
      : null
  }

  function handlePending(delegation: string, at = Date.now()) {
    const track = row(delegation)
    if (!track) return 0
    const keywords = JSON.parse(track.keywords) as string[]
    let handled = 0
    for (const change of observations.pendingChanges(delegation)) {
      const item = JSON.parse(change.value) as {
        title: string
        company?: string | null
        city?: string | null
        url?: string | null
        summary?: string | null
      }
      const text = normalize(
        `${item.title} ${item.company ?? ''} ${item.city ?? ''} ${item.summary ?? ''}`,
      )
      const matched = keywords.find((keyword) =>
        text.includes(normalize(keyword)),
      )
      if (matched) {
        notifications.enqueue(
          {
            delegation,
            changeId: change.id,
            kind: 'tracking-impact',
            title: `可能影响旧结论：${item.title}`,
            body: `旧结论：${track.conclusion}\n新证据：${[item.title, item.url].filter(Boolean).join(' · ')}\n命中关注词：${matched}\n仍需核对：该更新是否真正推翻原结论。`,
            dedupeKey: `track:${track.id}:${change.fingerprint}:${item.title}`,
            digestGroup: delegation,
            action: `continue:${track.id}`,
          },
          at,
        )
        observations.markChange(
          change.id,
          { important: true, tracking: track.id, matched },
          'notified',
        )
      } else {
        observations.markChange(
          change.id,
          { important: false, tracking: track.id },
          'analyzed',
        )
      }
      handled += 1
    }
    return handled
  }

  function continueFromNotification(notificationId: string) {
    const notification = db
      .prepare('SELECT id,delegation,changeId,action,title FROM inbox_notifications WHERE id=?')
      .get(notificationId) as
      | { id: string; delegation: string; changeId: string | null; action: string | null; title: string }
      | undefined
    if (!notification?.action?.startsWith('continue:')) return null
    const existing = db
      .prepare('SELECT delegation,origin FROM tracking_continues WHERE notification=?')
      .get(notificationId) as { delegation: string; origin: string } | undefined
    if (existing) return TrackingContinueResult.parse(existing)
    const trackingId = notification.action.slice('continue:'.length)
    const track = db
      .prepare('SELECT * FROM report_tracks WHERE id=?')
      .get(trackingId) as TrackRow | undefined
    if (!track) return null
    const change = notification.changeId
      ? (db
          .prepare('SELECT value FROM observation_changes WHERE id=?')
          .get(notification.changeId) as { value: string } | undefined)
      : undefined
    const evidence = change ? (JSON.parse(change.value) as { title: string; url?: string }) : null
    const origin = randomUUID()
    const question = `请研究这个固定版本源码：核对旧结论“${track.conclusion}”是否被新证据“${evidence?.title ?? notification.title}”推翻，并说明仍需核实处${evidence?.url ? `（${evidence.url}）` : ''}。`
    // Keep the proposal heuristic away from technical words in the evidence
    // (for example 删除/取消); save the complete evidence-bearing goal and
    // turn text after the draft exists.
    const proposal = '请研究这个固定版本源码并核对通知中的旧结论与新证据'
    if (!delegations.propose({ id: origin, question: proposal })) return null
    const draft = delegations.list().find((item) => item.origin === origin)
    if (!draft) return null
    if (!delegations.save(draft.id, { ...draft.terms, goal: question })) return null
    db.prepare("UPDATE turns SET question=? WHERE id=? AND kind='proposal'").run(
      question,
      origin,
    )
    db.prepare(
      'INSERT INTO tracking_continues(notification,delegation,origin) VALUES(?,?,?)',
    ).run(notificationId, draft.id, origin)
    return TrackingContinueResult.parse({ delegation: draft.id, origin })
  }

  return { configure, list, handlePending, continueFromNotification }
}
export type TrackingService = ReturnType<typeof openTracking>
