import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Ask, Delegation, DeletionImpact, SchedulePlan, ScheduleState, Terms } from '@aide/contracts'
import { nextRunFor } from '../scheduler/index.js'

export type DraftKind = 'research' | 'jobs' | 'tracking'

const fieldLabels: Record<keyof typeof Terms._output, string> = {
  goal: '研究目标',
  source: '项目与版本',
  budget: '费用上限',
  deliverable: '交付物',
  acceptance: '验收条件',
  stop: '终止条件',
}
function changes(
  before: typeof Terms._output,
  after: typeof Terms._output,
) {
  return (Object.keys(fieldLabels) as (keyof typeof Terms._output)[])
    .filter((key) => before[key] !== after[key])
    .map(
      (key) =>
        `${fieldLabels[key]}：${String(before[key])} → ${String(after[key])}`,
    )
}

export function openDelegations(db: Database.Database) {
  const list = () =>
    db
      .prepare(
        `SELECT d.id,d.origin,d.state,d.revision,json(d.terms) AS terms,r.control AS control,
          COALESCE(r.state,(SELECT r2.state FROM runs r2 WHERE r2.delegation=d.id AND r2.revision=d.revision ORDER BY r2.rowid DESC LIMIT 1),
            (SELECT CASE t.state WHEN 'retry' THEN 'retry_scheduled' ELSE t.state END FROM task_runs t WHERE t.delegation=d.id ORDER BY t.rowid DESC LIMIT 1)) AS runState,
          CASE WHEN s.status='future_stopped' THEN 1 ELSE 0 END AS futureStopped,
          s.status AS scheduleStatus,s.plan AS schedulePlan,s.nextRun AS scheduleNextRun,
          s.lastRun AS scheduleLastRun,s.missed AS scheduleMissed
         FROM delegations d LEFT JOIN runs r ON r.delegation=d.id AND r.revision=d.revision
          AND r.state NOT IN ('succeeded','cancelled','failed')
         LEFT JOIN schedules s ON s.delegation=d.id
         ORDER BY CASE WHEN r.control IN ('pause','cancel') THEN 0
          WHEN r.state='waiting_for_input' THEN 0
          WHEN r.state IN ('running','queued') THEN 1 ELSE 2 END, d.rowid DESC`,
      )
      .all()
      .map((raw) => {
        const row = raw as {
          id: string
          terms: string
          futureStopped: number
          scheduleStatus: string | null
          schedulePlan: string | null
          scheduleNextRun: number | null
          scheduleLastRun: number | null
          scheduleMissed: number | null
        }
        const current = Terms.parse(JSON.parse(row.terms))
        const revisions = db
          .prepare(
            'SELECT revision,terms,created FROM agreements WHERE delegation=? ORDER BY revision',
          )
          .all(row.id) as { revision: number; terms: string; created: number }[]
        const pendingRaw = db
          .prepare(
            'SELECT * FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL ORDER BY rowid DESC LIMIT 1',
          )
          .get(row.id) as
          | {
              id: string
              baseRevision: number
              terms: string
              created: number
              requiresConfirmation: number
              confirmedAt: number | null
            }
          | undefined
        const pending = pendingRaw
          ? {
              id: pendingRaw.id,
              baseRevision: pendingRaw.baseRevision,
              terms: Terms.parse(JSON.parse(pendingRaw.terms)),
              created: pendingRaw.created,
              requiresConfirmation: !!pendingRaw.requiresConfirmation,
              confirmed: pendingRaw.confirmedAt !== null,
              changes: changes(current, Terms.parse(JSON.parse(pendingRaw.terms))),
            }
          : null
        const schedule = row.schedulePlan
          ? ScheduleState.parse({
              ...JSON.parse(row.schedulePlan),
              status: row.scheduleStatus,
              nextRun: row.scheduleNextRun,
              lastRun: row.scheduleLastRun,
              missed: row.scheduleMissed ?? 0,
            })
          : null
        const usage = db
          .prepare(
            'SELECT COUNT(*) AS runs,SUM(calls) AS calls,SUM(inputTokens) AS inputTokens,SUM(outputTokens) AS outputTokens,SUM(cacheTokens) AS cacheTokens FROM task_runs WHERE delegation=?',
          )
          .get(row.id) as { runs: number; calls: number | null; inputTokens: number | null; outputTokens: number | null; cacheTokens: number | null }
        const latestTurn = db
          .prepare("SELECT turn FROM task_runs WHERE delegation=? AND state='succeeded' AND turn IS NOT NULL ORDER BY rowid DESC LIMIT 1")
          .pluck()
          .get(row.id) as string | undefined
        return Delegation.parse({
          latestTurn: latestTurn ?? null,
          ...row,
          terms: current,
          futureStopped: !!row.futureStopped,
          schedule,
          usage: usage.runs
            ? {
                runs: usage.runs,
                calls: usage.calls ?? 0,
                inputTokens: usage.inputTokens ?? 0,
                outputTokens: usage.outputTokens ?? 0,
                cacheTokens: usage.cacheTokens ?? 0,
              }
            : null,
          revisions: revisions.map((item) => ({
            ...item,
            terms: JSON.parse(item.terms),
          })),
          pending,
        })
      })
  /** 三类专用委托的草稿约定：目标与对象来自用户，交付物、验收与终止条件按类型固定。 */
  function draftTerms(kind: DraftKind, goal: string, source: string) {
    const fixed = {
      research: {
        deliverable: 'Markdown 研究报告',
        acceptance: '逐条引用固定版本源码，区分 SDK 与应用实现，标注证据缺口。',
        stop: '完成验收、预算耗尽或授权撤销时停止。',
      },
      jobs: {
        deliverable: '持续岗位匹配清单（附原始岗位链接、匹配依据与能力缺口）',
        acceptance: '先按公开城市与方向条件过滤，再依据有效简历版本本地匹配，区分采集异常与无新增。',
        stop: '主动暂停、取消或到达计划终止条件时停止。',
      },
      tracking: {
        deliverable: '设计影响追踪提醒（列出受影响报告版本、旧结论、新发布证据与待核实处）',
        acceptance: '绑定确切报告版本与原结论，无关常规更新保持安静，仅在命中关键设计变化时通知并支持一键继续研究。',
        stop: '主动停止追踪、取消委托或计划到期时停止。',
      },
    }[kind]
    return Terms.parse({ goal, source, budget: 0, ...fixed })
  }
  function inferProposalTerms(question: string): {
    kind: DraftKind
    reply: string
    terms: typeof Terms._output
  } | null {
    const isResearch =
      /(请|帮我|交给你|委托|明早|睡前)/.test(question) &&
      /(读|研究|分析|梳理|调研).{0,24}(源码|源代码|代码库|仓库|开源项目)/s.test(
        question,
      )
    if (isResearch) {
      return {
        kind: 'research',
        reply: '请指定要研究的项目与版本。确认前不会执行。',
        terms: draftTerms('research', question, ''),
      }
    }
    const isJobs =
      (/(请|帮我|替我|委托|持续|长期|以后|结合.{0,10}简历)/.test(question) &&
        /(关注|追踪|筛选|盯着|留意|监控|推荐|匹配).{0,24}(岗位|职位|招聘|机会)/s.test(
          question,
        )) ||
      (/简历/.test(question) &&
        /(筛选|关注|追踪|推荐|匹配).{0,20}(岗位|职位|招聘)/s.test(question))
    if (isJobs) {
      const knownCompany =
        /\b(stripe|anthropic|cloudflare|vercel|figma|linear)\b/i.exec(
          question,
        )?.[1]?.toLowerCase() ?? ''
      return {
        kind: 'jobs',
        reply:
          '已为你起草持续岗位筛选约定。确认目标来源后即可绑定简历版本并在本地匹配在招岗位；确认前不会后台运行。',
        terms: draftTerms('jobs', question, knownCompany),
      }
    }
    const isTracking =
      /(以后|后续|持续|长期|接下来).{0,20}(帮我|替我)?(关注|盯着|追踪|留意|监控)(它|这个|该|此|项目|仓库|版本|发布|设计|报告)/.test(
        question,
      ) ||
      /影响.{0,16}(设计|结论|报告|架构).{0,16}(更新|变化|发布)?.{0,12}(再)?告诉我/.test(
        question,
      )
    if (isTracking) {
      const latestSource =
        list().find((d) => d.state === 'Active' && d.terms.source)?.terms
          .source ?? ''
      return {
        kind: 'tracking',
        reply:
          '已起草基于研究结论的持续追踪约定。确认追踪对象并绑定报告版本与原结论后生效；确认前不会后台轮询。',
        terms: draftTerms('tracking', question, latestSource),
      }
    }
    return null
  }
  function reference(id: string) {
    const question = db
      .prepare('SELECT question FROM turns WHERE id=?')
      .pluck()
      .get(id)
    if (typeof question !== 'string') return false
    const inferred = inferProposalTerms(question)
    const terms =
      inferred?.terms ??
      Terms.parse({
        goal: question,
        source: '',
        budget: 0,
        deliverable: 'Markdown 研究报告',
        acceptance: '逐条引用固定版本源码，区分 SDK 与应用实现，标注证据缺口。',
        stop: '完成验收、预算耗尽或授权撤销时停止。',
      })
    db.prepare(
      "INSERT OR IGNORE INTO delegations(id,origin,state,terms) VALUES(?,?,'Draft',?)",
    ).run(randomUUID(), id, JSON.stringify(terms))
    return true
  }
  function discard(id: string) {
    return (
      db.prepare("DELETE FROM delegations WHERE id=? AND state='Draft'").run(id)
        .changes === 1
    )
  }
  const propose = db.transaction((input: typeof Ask._output) => {
    const inferred = inferProposalTerms(input.question)
    if (!inferred) return false
    db.prepare(
      "INSERT INTO turns(id,question,answer,state,kind,topic,created) SELECT ?,?,?,'done','proposal',topic,? FROM current_topic",
    ).run(input.id, input.question, inferred.reply, Date.now())
    db.prepare(
      "INSERT OR IGNORE INTO delegations(id,origin,state,terms) VALUES(?,?,'Draft',?)",
    ).run(randomUUID(), input.id, JSON.stringify(inferred.terms))
    return true
  })
  const confirm = db.transaction((id: string, terms: typeof Terms._output, plan?: typeof SchedulePlan._output) => {
    if (!terms.source) return 400
    const body = JSON.stringify(terms)
    const changed = db
      .prepare(
        "UPDATE delegations SET state='Active',terms=?,revision=1 WHERE id=? AND state='Draft'",
      )
      .run(body, id)
    if (!changed.changes) {
      const existing = db
        .prepare(
          'SELECT terms FROM agreements WHERE delegation=? AND revision=1',
        )
        .pluck()
        .get(id)
      return existing === body ? 204 : 409
    }
    db.prepare('INSERT INTO agreements VALUES(?,1,?,?)').run(
      id,
      body,
      Date.now(),
    )
    const storedPlan = SchedulePlan.parse(
      plan ??
        ({
          purpose: 'research',
          kind: 'once',
          timezone: 'Asia/Shanghai',
          at: null,
          everyMs: null,
          timeOfDay: null,
          weekdays: null,
          expiresAt: null,
          firstBehavior: 'baseline',
        } as const),
    )
    const nextRun =
      plan && storedPlan.kind !== 'after_completion'
        ? nextRunFor(storedPlan, Date.now(), false)
        : null
    db.prepare(
      `INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed)
       VALUES(?,1,?,?,?,NULL,0)
       ON CONFLICT(delegation) DO UPDATE SET
         revision=excluded.revision,status=excluded.status,plan=excluded.plan,nextRun=excluded.nextRun,missed=0`,
    ).run(
      id,
      plan ? 'active' : 'awaiting_access',
      JSON.stringify(storedPlan),
      nextRun,
    )
    if (storedPlan.purpose === 'research')
      db.prepare(
        'INSERT INTO runs(id,delegation,revision,created) VALUES(?,?,1,?)',
      ).run(randomUUID(), id, Date.now())
    return 204
  })
  /** 对话中直接生效的定时委托：约定、计划一并提交，不创建研究 Run，用户可随时取消。 */
  const createScheduled = db.transaction(
    (origin: string, terms: typeof Terms._output, plan: typeof SchedulePlan._output, at: number) => {
      const nextRun = nextRunFor(plan, at, false)
      if (nextRun === null) return null
      const id = randomUUID()
      const body = JSON.stringify(terms)
      const inserted = db
        .prepare(
          "INSERT OR IGNORE INTO delegations(id,origin,state,terms,revision) VALUES(?,?,'Active',?,1)",
        )
        .run(id, origin, body)
      if (!inserted.changes) return null
      db.prepare('INSERT INTO agreements VALUES(?,1,?,?)').run(id, body, at)
      db.prepare(
        "INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed) VALUES(?,1,'active',?,?,NULL,0)",
      ).run(id, JSON.stringify(plan), nextRun)
      return { id, nextRun }
    },
  )
  function proposeRevision(id: string, terms: typeof Terms._output) {
    return db.transaction(() => {
      const task = db
        .prepare('SELECT state,revision,terms FROM delegations WHERE id=?')
        .get(id) as { state: string; revision: number; terms: string } | undefined
      if (!task || !['Active', 'Paused'].includes(task.state)) return 409
      if (JSON.stringify(terms) === task.terms) return 204
      if (
        db
          .prepare(
            'SELECT 1 FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL',
          )
          .get(id)
      )
        return 409
      const current = Terms.parse(JSON.parse(task.terms))
      const requiresConfirmation =
        terms.budget > current.budget || terms.source !== current.source
      db.prepare(
        'INSERT INTO revisions(id,delegation,baseRevision,terms,created,requiresConfirmation) VALUES(?,?,?,?,?,?)',
      ).run(randomUUID(), id, task.revision, JSON.stringify(terms), Date.now(), requiresConfirmation ? 1 : 0)
      return 202
    }).immediate()
  }
  function confirmRevision(id: string, revisionId: string) {
    return db.transaction(() => {
      const row = db
        .prepare(
          'SELECT confirmedAt,appliedAt,abandonedAt FROM revisions WHERE id=? AND delegation=?',
        )
        .get(revisionId, id) as
        | {
            confirmedAt: number | null
            appliedAt: number | null
            abandonedAt: number | null
          }
        | undefined
      if (!row) return 404
      if (row.abandonedAt !== null) return 409
      if (row.confirmedAt !== null) return 202
      db.prepare(
        'UPDATE revisions SET confirmedAt=? WHERE id=? AND delegation=? AND confirmedAt IS NULL AND abandonedAt IS NULL',
      ).run(Date.now(), revisionId, id)
      return 202
    }).immediate()
  }
  function discardRevision(id: string, revisionId: string) {
    return db.transaction(() => {
      const row = db
        .prepare(
          'SELECT appliedAt,abandonedAt FROM revisions WHERE id=? AND delegation=?',
        )
        .get(revisionId, id) as
        | {
            appliedAt: number | null
            abandonedAt: number | null
          }
        | undefined
      if (!row) return 404
      if (row.appliedAt !== null) return 409
      if (row.abandonedAt !== null) return 204
      db.prepare(
        'UPDATE revisions SET abandonedAt=? WHERE id=? AND delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL',
      ).run(Date.now(), revisionId, id)
      return 204
    }).immediate()
  }
  function applyRevision(id: string) {
    return db.transaction(() => {
      const task = db
        .prepare('SELECT state,revision FROM delegations WHERE id=?')
        .get(id) as { state: string; revision: number } | undefined
      if (!task || task.state === 'Cancelled') return false
      const pending = db
        .prepare(
          'SELECT * FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL AND confirmedAt IS NOT NULL ORDER BY rowid LIMIT 1',
        )
        .get(id) as
        | {
            id: string
            baseRevision: number
            terms: string
          }
        | undefined
      if (!pending) return false
      const newRevision = task.revision + 1
      const created = Date.now()
      db.prepare('INSERT INTO agreements VALUES(?,?,?,?)').run(
        id,
        newRevision,
        pending.terms,
        created,
      )
      db.prepare('UPDATE delegations SET revision=?,terms=? WHERE id=?').run(
        newRevision,
        pending.terms,
        id,
      )
      const plan = db.prepare('SELECT plan FROM schedules WHERE delegation=?').pluck().get(id)
      if (typeof plan === 'string' && SchedulePlan.parse(JSON.parse(plan)).purpose === 'agent') {
        db.prepare('UPDATE schedules SET revision=? WHERE delegation=?').run(newRevision, id)
        db.prepare('UPDATE revisions SET appliedAt=? WHERE id=?').run(created, pending.id)
        return true
      }
      const latest = db
        .prepare('SELECT * FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
        .get(id) as
        | {
            id: string
            state: string
            selected: string | null
            reserved: number
          }
        | undefined
      const live =
        latest && !['succeeded','cancelled','failed'].includes(latest.state)
      if (live) {
        db.prepare(
          "UPDATE runs SET state='cancelled',control=NULL,gap=? WHERE id=? AND state NOT IN ('succeeded','cancelled','failed')",
        ).run('约定已更新，正在按新版本继续', latest!.id)
        db.prepare(
          "UPDATE decisions SET status='superseded',resolvedAt=? WHERE run=? AND status='pending'",
        ).run(created, latest!.id)
      }
      const nextRun = randomUUID()
      if (live) {
        db.prepare(
          "UPDATE grants SET run=? WHERE delegation=? AND scope='once' AND run=? AND revoked IS NULL",
        ).run(nextRun, id, latest!.id)
      }
      db.prepare(
        'INSERT INTO runs(id,delegation,revision,state,selected,reserved,created) VALUES(?,?,?,?,?,?,?)',
      ).run(
        nextRun,
        id,
        newRevision,
        task.state === 'Paused' ? 'paused' : 'queued',
        live ? latest!.selected : null,
        live ? latest!.reserved : 0,
        created,
      )
      db.prepare('UPDATE schedules SET revision=? WHERE delegation=?').run(
        newRevision,
        id,
      )
      db.prepare('UPDATE revisions SET appliedAt=? WHERE id=?').run(
        created,
        pending.id,
      )
      return true
    }).immediate()
  }
  function pendingRevisionIds() {
    return db
      .prepare(
        "SELECT DISTINCT delegation FROM revisions WHERE appliedAt IS NULL AND abandonedAt IS NULL AND confirmedAt IS NOT NULL",
      )
      .pluck()
      .all() as string[]
  }

  function impact(id: string) {
    if (!db.prepare('SELECT 1 FROM delegations WHERE id=?').get(id)) return null
    const live = db
      .prepare(
        `SELECT state FROM runs WHERE delegation=? AND state IN ('running','queued','waiting_for_input','retry_scheduled')
         UNION ALL SELECT state FROM task_runs WHERE delegation=? AND state='running' LIMIT 1`,
      )
      .pluck()
      .get(id, id) as string | undefined
    const taskRuns = Number(
      db.prepare('SELECT COUNT(*) FROM task_runs WHERE delegation=?').pluck().get(id),
    )
    const resources = Number(
      db.prepare('SELECT COUNT(*) FROM grants WHERE delegation=?').pluck().get(id),
    )
    const files = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM sources WHERE grantId IN (SELECT id FROM grants WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const reports = db
      .prepare('SELECT draft FROM runs WHERE delegation=? AND report IS NOT NULL')
      .pluck()
      .all(id) as (string | null)[]
    const citations = reports.reduce(
      (sum, draft) =>
        sum +
          (draft?.match(
            /^[ \t]*(?:>[ \t]*)?(?:(?:[-+*]|\d+[.)])[ \t]+)?(?:\*\*|__)?\[(?:\*\*|__)?(?:SDK|应用)(?:\*\*|__)?\]/gm,
          )?.length ?? 0),
      0,
    )
    const evidence = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM run_events WHERE run IN (SELECT id FROM runs WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const notices = Number(
      db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM notifications WHERE delegation=?) +
             (SELECT COUNT(*) FROM notification_queue WHERE delegation=?) +
             (SELECT COUNT(*) FROM inbox_notifications WHERE delegation=?)`,
        )
        .pluck()
        .get(id, id, id),
    )
    const followups = Number(
      db
        .prepare('SELECT COUNT(*) FROM report_followups WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const reworks = Number(
      db
        .prepare('SELECT COUNT(*) FROM rework_requests WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const materialReferences = Number(
      db
        .prepare('SELECT COUNT(*) FROM material_references WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const materialSnapshots = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM material_run_snapshots WHERE reference IN (SELECT id FROM material_references WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const observationSources = Number(
      db.prepare('SELECT COUNT(*) FROM observation_sources WHERE delegation=?').pluck().get(id),
    )
    const jobProfiles = Number(
      db.prepare('SELECT COUNT(*) FROM job_profiles WHERE delegation=?').pluck().get(id),
    )
    const jobMatches = Number(
      db.prepare('SELECT COUNT(*) FROM job_matches WHERE delegation=?').pluck().get(id),
    )
    const tracks = Number(
      db
        .prepare('SELECT COUNT(*) FROM report_tracks WHERE delegation=? OR reportDelegation=?')
        .pluck()
        .get(id, id),
    )
    const continues = Number(
      db
        .prepare(
          `SELECT COUNT(*) FROM tracking_continues
           WHERE delegation=? OR notification IN (SELECT id FROM inbox_notifications WHERE delegation=?)`,
        )
        .pluck()
        .get(id, id),
    )
    return DeletionImpact.parse({
      id,
      canDelete: !live,
      reason: live ? '当前 Run 尚未停止，请先暂停或取消并等待确认' : null,
      resources,
      files,
      reports: reports.length,
      citations,
      evidence,
      notices,
      effects: [
        '原件：不修改或删除主机、上传原件。',
        `成果：删除 ${reports.length} 份报告文件与版本记录、${followups} 条报告追问和 ${reworks} 条返工请求。`,
        `引用：删除 ${citations} 条引用定位与 ${evidence} 条执行证据，旧引用链接将失效。`,
        `索引：当前无独立检索索引；删除 ${resources} 项授权及 ${files} 个资料快照。`,
        `资料引用：删除 ${materialReferences} 条委托引用与 ${materialSnapshots} 条运行快照；上传原件和版本保留。`,
        `持续工作：删除 ${observationSources} 个观察来源及其检查、对象和变化记录，${jobProfiles} 条岗位配置、${jobMatches} 条岗位评估、${tracks} 条报告追踪和 ${continues} 条续研记录。`,
        ...(taskRuns ? [`后台执行：删除 ${taskRuns} 条后台执行记录；已写进对话的执行结果保留。`] : []),
        '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理。',
        '对话：保留原消息，仅删除委托及其资料和成果。',
      ],
    })
  }
  function remove(id: string, confirm: boolean) {
    if (!confirm) return 400
    const files = db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM delegations WHERE id=?').get(id)) return 404
      if (!impact(id)!.canDelete) return 409
      const grants = db
        .prepare('SELECT id FROM grants WHERE delegation=?')
        .pluck()
        .all(id) as string[]
      const reports = db
        .prepare('SELECT report FROM runs WHERE delegation=? AND report IS NOT NULL')
        .pluck()
        .all(id) as string[]
      db.prepare(
        'DELETE FROM material_run_snapshots WHERE reference IN (SELECT id FROM material_references WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM material_references WHERE delegation=?').run(id)
      db.prepare('DELETE FROM notifications WHERE delegation=?').run(id)
      db.prepare(
        `DELETE FROM tracking_continues
         WHERE delegation=? OR notification IN (SELECT id FROM inbox_notifications WHERE delegation=?)`,
      ).run(id, id)
      db.prepare('DELETE FROM report_tracks WHERE delegation=? OR reportDelegation=?').run(id, id)
      db.prepare('DELETE FROM job_feedback WHERE delegation=?').run(id)
      db.prepare('DELETE FROM job_matches WHERE delegation=?').run(id)
      db.prepare('DELETE FROM job_profiles WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM observation_changes WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare(
        'DELETE FROM observation_objects WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare(
        'DELETE FROM observation_checks WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM observation_sources WHERE delegation=?').run(id)
      db.prepare('DELETE FROM notification_queue WHERE delegation=?').run(id)
      db.prepare('DELETE FROM inbox_notifications WHERE delegation=?').run(id)
      db.prepare('DELETE FROM decisions WHERE delegation=?').run(id)
      db.prepare('DELETE FROM report_followups WHERE delegation=?').run(id)
      db.prepare('DELETE FROM rework_requests WHERE delegation=?').run(id)
      db.prepare('DELETE FROM revisions WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM run_events WHERE run IN (SELECT id FROM runs WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM runs WHERE delegation=?').run(id)
      db.prepare('DELETE FROM task_runs WHERE delegation=?').run(id)
      db.prepare('DELETE FROM schedules WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM sources WHERE grantId IN (SELECT id FROM grants WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM grants WHERE delegation=?').run(id)
      db.prepare('DELETE FROM agreements WHERE delegation=?').run(id)
      db.prepare('DELETE FROM delegations WHERE id=?').run(id)
      return { grants, reports }
    }).immediate()
    if (typeof files === 'number') return files
    const root = dirname(db.name)
    for (const grant of files.grants)
      rmSync(join(root, 'sources', grant), { recursive: true, force: true })
    for (const report of files.reports)
      rmSync(join(root, 'reports', report + '.md'), { force: true })
    return 204
  }
  return {
    list,
    proposeRevision,
    confirmRevision,
    discardRevision,
    applyRevision,
    pendingRevisionIds,
    impact,
    remove,
    save(id: string, terms: typeof Terms._output) {
      return (
        db
          .prepare(
            "UPDATE delegations SET terms=? WHERE id=? AND state='Draft'",
          )
          .run(JSON.stringify(terms), id).changes === 1
      )
    },
    reference,
    discard,
    confirm: (
      id: string,
      terms: typeof Terms._output,
      plan?: typeof SchedulePlan._output,
    ) => confirm.immediate(id, terms, plan),
    propose: (input: typeof Ask._output) => propose.immediate(input),
    /** 模型起草的专用委托：每个对话轮次最多一项，确认前不执行。 */
    draft(origin: string, kind: DraftKind, goal: string, source: string) {
      const terms = draftTerms(kind, goal, source)
      return (
        db
          .prepare("INSERT OR IGNORE INTO delegations(id,origin,state,terms) VALUES(?,?,'Draft',?)")
          .run(randomUUID(), origin, JSON.stringify(terms)).changes === 1
      )
    },
    createScheduled: (
      origin: string,
      terms: typeof Terms._output,
      plan: typeof SchedulePlan._output,
      at = Date.now(),
    ) => createScheduled.immediate(origin, terms, plan, at),
  }
}
export type DelegationService = ReturnType<typeof openDelegations>
