import { beginArtifactAttempt } from './artifact-attempt.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ArtifactRef, MAIN_TOPIC_ID, SchedulePlan, Terms, shortDateTime } from '@aide/contracts'
import { describeModelFailure, type ConverseTool } from '../../adapters/pi/index.js'
import { estimateTurnTokens } from './compaction.js'
import { nextRunFor } from '../scheduler/index.js'

import { type ChatRuntime, type ActivityItem, LIMITS } from './runtime.js'
import { type TurnTaint } from './tool-guardrails.js'
import {
  discardAttemptMemories,
  formatComparisonRecap,
  hasRevisionCompletedCheck,
  isNoReplyToken,
  isRecurringPlan,
  readPreviousComparisonContext,
  readRollingDailyUsage,
  resolveDailyCaps,
  resolveSilentBaselineSnapshot,
  wrapToolsForBaselineObservation,
} from './delegation-baseline.js'
import type { Responder } from './response.js'
import type { WorkTools } from './tools.js'
import type { ActionTools } from './action-tools.js'
export { isNoReplyToken }

const NotifyArgs = z.object({
  worth_notifying: z.boolean(),
  headline: z.string().trim().min(1).max(200),
})

const RATINGS = {
  useful: { label: '有用', guide: '这次保持那次的做法' },
  not_useful: { label: '没用', guide: '这次按这个评价调整' },
} as const

export function openDelegationRunner(
  runtime: ChatRuntime,
  responder: Responder,
  workTools: WorkTools,
  backgroundMemoryTool: ActionTools['backgroundMemoryTool'],
) {
  const { db, model, memory, options, chatClock, emitMainDelivery } = runtime
  const { respond } = responder
  const MAX_ATTEMPTS = 3
  const activeAttempts = new Map<string, { delegation: string; controller: AbortController }>()

  function pauseForDailyCap(delegation: string, refAt: number) {
    return db
      .transaction(() => {
        const row = db
          .prepare(
            `SELECT d.state, d.terms, d.origin, d.capResetAt,
                  (SELECT t.turn FROM task_runs t WHERE t.delegation = d.id AND t.turn IS NOT NULL ORDER BY t.rowid DESC LIMIT 1) AS lastTurn
           FROM delegations d
           WHERE d.id = ?`,
          )
          .get(delegation) as
          | {
              state: string
              terms: string
              origin: string
              capResetAt: number | null
              lastTurn: string | null
            }
          | undefined
        if (!row || row.state !== 'Active') return false
        const goal = Terms.parse(JSON.parse(row.terms)).goal
        const checkedAt = Math.max(chatClock(), refAt)
        db.prepare(
          "UPDATE delegations SET state='Paused', lastCheckAt=?, lastCheckOutcome='cap_paused' WHERE id=? AND state='Active'",
        ).run(checkedAt, delegation)
        db.prepare("UPDATE schedules SET status='paused' WHERE delegation=? AND status='active'").run(delegation)
        const notice = `周期委托「${goal}」今日后台调用已达安全上限，已自动暂停以防异常消耗`
        options.notify?.({
          delegation,
          kind: 'task',
          title: notice,
          body: `${notice}。可在「委托与产物」中一键恢复或按需立即执行。`,
          dedupeKey: `cap:${delegation}:${row.capResetAt ?? 0}`,
          action: row.lastTurn ?? row.origin,
        })
        return true
      })
      .immediate()
  }

  async function runDelegation(delegation: string, at: number) {
    const meta = db
      .prepare(
        `SELECT d.state, d.capResetAt, s.plan
         FROM delegations d
         LEFT JOIN schedules s ON s.delegation = d.id
         WHERE d.id = ?`,
      )
      .get(delegation) as { state: string; capResetAt: number | null; plan: string | null } | undefined
    if (!meta || meta.state !== 'Active') return false
    const plan = meta.plan ? SchedulePlan.parse(JSON.parse(meta.plan)) : null
    if (isRecurringPlan(plan)) {
      const { callCap, runCap } = resolveDailyCaps(options)
      const usage = readRollingDailyUsage(db, delegation, at, meta.capResetAt)
      if (usage.calls >= callCap || usage.runs >= runCap) {
        pauseForDailyCap(delegation, at)
        return false
      }
    }
    const id = randomUUID()
    const inserted = db
      .prepare("INSERT OR IGNORE INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,'queued',?)")
      .run(id, delegation, at, chatClock())
    if (!inserted.changes) return false
    return execute(id)
  }

  function triggerDelegationNow(delegation: string, at = chatClock()) {
    const meta = db
      .prepare(
        `SELECT d.state, s.plan
         FROM delegations d
         JOIN schedules s ON s.delegation = d.id
         WHERE d.id = ?`,
      )
      .get(delegation) as { state: string; plan: string | null } | undefined
    if (!meta || !meta.plan) return { status: 404 as const }
    if (!['Active', 'Paused'].includes(meta.state)) return { status: 409 as const }
    if (!model.connection()) return { status: 422 as const }
    const queued = db
      .transaction(() => {
        const live = db
          .prepare("SELECT 1 FROM task_runs WHERE delegation=? AND state IN ('queued','running') LIMIT 1")
          .get(delegation)
        if (live) return null
        const maxScheduled = Number(
          db.prepare('SELECT COALESCE(MAX(scheduledAt), 0) FROM task_runs WHERE delegation=?').pluck().get(delegation) ?? 0,
        )
        const scheduledAt = Math.max(at, maxScheduled + 1)
        const runId = randomUUID()
        db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created,manual) VALUES(?,?,?,'queued',?,1)").run(
          runId,
          delegation,
          scheduledAt,
          at,
        )
        return runId
      })
      .immediate()
    if (!queued) return { status: 409 as const }
    const done = execute(queued, { manual: true })
    return { status: 202 as const, runId: queued, done }
  }

  async function runDelegationNow(delegation: string, at = chatClock()) {
    const triggered = triggerDelegationNow(delegation, at)
    if (triggered.status !== 202) return triggered.status
    await triggered.done
    return 200 as const
  }

  async function execute(runId: string, execOptions: { manual?: boolean } = {}) {
    const now = chatClock()
    const claimed = db
      .prepare(
        "UPDATE task_runs SET state='running',attempts=attempts+1,retryAt=NULL,lastError=NULL WHERE id=? AND state IN ('queued','retry') AND (retryAt IS NULL OR retryAt<=?)",
      )
      .run(runId, now)
    if (!claimed.changes) return false
    const run = db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId) as {
      delegation: string
      attempts: number
      scheduledAt: number
      manual: number
    }
    if (run.manual) execOptions = { ...execOptions, manual: true }
    const attempt = { delegation: run.delegation, controller: new AbortController() }
    const turn = randomUUID()
    const drafts = options.artifacts && beginArtifactAttempt(options.artifacts)
    activeAttempts.set(runId, attempt)
    try {
      const row = (
        execOptions.manual
          ? db
              .prepare(
                "SELECT terms, capResetAt, state FROM delegations WHERE id=? AND state IN ('Active','Paused')",
              )
              .get(run.delegation)
          : db
              .prepare("SELECT terms, capResetAt, state FROM delegations WHERE id=? AND state='Active'")
              .get(run.delegation)
      ) as { terms: string; capResetAt: number | null; state: string } | undefined
      if (!row) {
        db.prepare("UPDATE task_runs SET state='cancelled',finished=? WHERE id=?").run(now, runId)
        return false
      }
      if (!model.connection()) return settleFailure(runId, run, '模型未配置')
      const claimedAttempt = db
        .prepare('SELECT revision, schedule_version, schedule_plan FROM delegation_attempts WHERE run=? AND attempt=1')
        .get(runId) as { revision: number; schedule_version: number; schedule_plan: string | null } | undefined
      const claimedRevision = claimedAttempt?.revision
      const claimedScheduleVersion = claimedAttempt?.schedule_version ?? 1
      const activeRevision =
        claimedRevision ??
        (db.prepare('SELECT revision FROM delegations WHERE id=?').pluck().get(run.delegation) as number | undefined) ??
        1
      const revRow =
        claimedRevision !== undefined
          ? (db
              .prepare('SELECT terms, tainted FROM delegation_revisions WHERE delegation=? AND revision=?')
              .get(run.delegation, claimedRevision) as { terms: string; tainted: number } | undefined)
          : undefined
      const terms = Terms.parse(JSON.parse(revRow?.terms ?? row.terms))
      const rawPlanStr =
        claimedAttempt?.schedule_plan ??
        (db.prepare('SELECT plan FROM schedules WHERE delegation=?').pluck().get(run.delegation) as string | undefined) ??
        null
      const plan = rawPlanStr ? SchedulePlan.parse(JSON.parse(rawPlanStr)) : null
      const isRecurring = isRecurringPlan(plan)
      const hasPriorCompletedCheck = hasRevisionCompletedCheck(db, run.delegation, runId, activeRevision)
      const isInitialSilentBaseline =
        isRecurring && !execOptions.manual && !hasPriorCompletedCheck && plan?.firstBehavior === 'baseline'
      const explicitlyRequestedSilence =
        /\bNO_REPLY\b/.test(terms.deliverable) ||
        /\bNO_REPLY\b/.test(terms.acceptance) ||
        plan?.firstBehavior === 'baseline'
      const silenceEligible = isRecurring && (hasPriorCompletedCheck || explicitlyRequestedSilence)

      const previous = readPreviousComparisonContext(db, run.delegation, runId, activeRevision)
      const zone = plan?.timezone ?? 'Asia/Shanghai'
      const when = (at: number) =>
        new Date(at).toLocaleString('zh-CN', {
          timeZone: zone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        })
      const recap = formatComparisonRecap(previous, when)
      const silenceInstruction = isInitialSilentBaseline
        ? '\n首次静默建基协议：本次是周期委托的首次定时检查，计划设为「静默建立基准」。请采集并简明列出当前已有的内容与状态作为后续巡检的内部对比基准（不要创建产物，调用 notify_user 时将 worth_notifying 设为 false；系统会静默保存该基准快照，不向主对话发布消息，也不发送通知）。'
        : silenceEligible
          ? '\n静默协议：若与上次巡检基准或交付相比，确实没有任何满足关注门槛的新变化或高价值新动态，请不要调用 notify_user，也不要创建产物，直接且仅回复精确标记 NO_REPLY（系统会记录本次巡检正常并保持静默，不向主对话灌水）。只要有值得告知的新内容，正常撰写交付正文。'
          : ''
      const rated = db
        .prepare(
          `SELECT scheduledAt AS at, rating, note FROM task_runs
           WHERE delegation=? AND state='succeeded' AND rating IS NOT NULL AND id<>? ORDER BY rowid DESC LIMIT 1`,
        )
        .get(run.delegation, runId) as { at: number; rating: keyof typeof RATINGS; note: string } | undefined
      const note = rated?.note.replace(/[。.!！?？；;\s]+$/u, '')
      const review = rated
        ? `\n用户对 ${when(rated.at)} 那次交付的评价：${RATINGS[rated.rating].label}。${note ? `说明：${note}。` : ''}${RATINGS[rated.rating].guide}；评价与“要完成的工作”冲突时以“要完成的工作”为准。`
        : ''
      let decision: z.infer<typeof NotifyArgs> | null = null
      const notifyTool: ConverseTool = {
        name: 'notify_user',
        label: '判断是否提醒',
        description: isInitialSilentBaseline
          ? '本次是首次静默建基检查，请将 worth_notifying 设为 false，并用 headline 简述已记录的当前基准范围。'
          : isRecurring
            ? '交付前调用一次，说明这次结果是否值得主动提醒用户。出现上次巡检基准或交付之后的新变化、需要用户处理的事项' +
              (!hasPriorCompletedCheck ? '，或这是第一次交付' : '') +
              '时值得提醒；与上次相比没有新内容时直接回复 NO_REPLY 即可（或填 worth_notifying=false）。headline 用一句话概括这次结果，作为站内通知正文。'
            : '本次是一次性委托，请交付结果或说明未完成的原因，用 headline 概括本次交付。',
        parameters: {
          type: 'object',
          properties: {
            worth_notifying: { type: 'boolean' },
            headline: { type: 'string', description: '一句话概括这次结果，60 字以内' },
          },
          required: ['worth_notifying', 'headline'],
        },
        async execute(args) {
          const parsed = NotifyArgs.safeParse(args)
          if (!parsed.success) return '参数无效：需要 worth_notifying（布尔值）与 headline'
          decision = parsed.data
          return parsed.data.worth_notifying ? '已记录：会提醒用户。' : '已记录：本次无值得主动提醒的新变化。'
        },
      }
      const turnQuestion = `委托「${terms.goal}」${run.attempts > 1 ? `（第 ${run.attempts} 次尝试）` : ''}`
      let bufferedAnswer = ''
      let bufferedActivity: ActivityItem[] = []

      let error: string | null = null
      let delivered = ''
      const prompt = `现在执行委托「${terms.goal}」。用户不在场，不能向用户提问，直接完成工作并交付结果；做不到的部分说明原因与缺口。\n要完成的工作：${terms.deliverable}\n完成标准：${terms.acceptance}${recap}${silenceInstruction}${review}`
      const trace = options.observer?.start({
        name: 'run-background-delegation',
        session: `delegation-${run.delegation}`,
        metadata: { feature: 'background', delegation: run.delegation, run: runId, attempt: run.attempts },
        input: prompt,
      })
      let taskPromptTokens = 0
      let taskCompletionTokens = 0
      let taskTotalTokens = 0
      const originMeta = db
        .prepare('SELECT tainted, memoryDisabled FROM turns WHERE id=(SELECT origin FROM delegations WHERE id=?)')
        .get(run.delegation) as { tainted: number; memoryDisabled: number } | undefined
      const originTainted = Boolean(originMeta?.tainted)
      const originMemoryDisabled = Boolean(originMeta?.memoryDisabled)
      const taskTaint: TurnTaint = {
        taintedByExternal: originTainted || Boolean(revRow?.tainted) || Boolean(previous?.tainted),
      }
      const observedSnippets: string[] = []
      const backgroundTools = wrapToolsForBaselineObservation(
        [
          ...workTools(
            MAIN_TOPIC_ID,
            undefined,
            {
              turnId: turn,
              runId,
              delegationId: run.delegation,
              unattended: true,
              attempt: drafts,
            },
            taskTaint,
          ),
          ...(memory && !originMemoryDisabled ? [backgroundMemoryTool(turn, run.delegation, taskTaint)] : []),
          notifyTool,
        ],
        isRecurring && !previous,
        observedSnippets,
      )
      try {
        delivered = await respond(
          turn,
          prompt,
          [],
          originMemoryDisabled
            ? null
            : { delegation: run.delegation, query: [terms.goal, terms.deliverable, terms.acceptance].join('\n') },
          backgroundTools,
          LIMITS.task,
          attempt.controller.signal,
          (usage) => {
            if (usage.promptTokens > 0) taskPromptTokens = usage.promptTokens
            taskCompletionTokens += usage.completionTokens
            taskTotalTokens += usage.totalTokens
            db.prepare(
              "UPDATE task_runs SET calls=calls+1,inputTokens=inputTokens+?,outputTokens=outputTokens+?,cacheTokens=cacheTokens+? WHERE id=? AND state='running' AND attempts=?",
            ).run(usage.input, usage.output, usage.cache, runId, run.attempts)
          },
          trace,
          undefined,
          true,
          false,
          undefined,
          MAIN_TOPIC_ID,
          {
            onText: (delta) => {
              bufferedAnswer += delta
            },
            onActivity: (items) => {
              bufferedActivity = items.map((item) => ({ ...item }))
              db.prepare("UPDATE delegation_attempts SET tool_trace=? WHERE run=? AND attempt=? AND state='running'").run(
                JSON.stringify(bufferedActivity),
                runId,
                run.attempts,
              )
            },
          },
          taskTaint,
        )
      } catch (cause) {
        error = describeModelFailure(cause, model.connection()?.model ?? '').message
      }

      const answer = bufferedAnswer
      const settledArtifacts: ArtifactRef[] = []
      const hasArtifacts = Boolean(drafts?.size)
      if (!error && !answer.trim() && !hasArtifacts) error = '模型没有给出结果'
      const ownsAttempt = () =>
        !attempt.controller.signal.aborted &&
        db
          .prepare(
            "SELECT 1 FROM task_runs t JOIN delegations d ON d.id=t.delegation WHERE t.id=? AND t.state='running' AND t.attempts=? AND d.state IN (?, ?)",
          )
          .get(runId, run.attempts, row.state, execOptions.manual && row.state === 'Paused' ? 'Active' : row.state)
      const stillOwned = ownsAttempt()
      const chosen = decision as z.infer<typeof NotifyArgs> | null
      const noReply = isNoReplyToken(delivered) || isNoReplyToken(answer)
      // NO_REPLY or initial silent baseline explicitly aborts tentative artifact drafts; worth_notifying=false with real artifacts publishes silently without push alert.
      const silent =
        isInitialSilentBaseline ||
        (silenceEligible &&
          (noReply || (!execOptions.manual && !hasArtifacts && chosen?.worth_notifying === false)))

      if (!stillOwned || error) {
        discardAttemptMemories(db, memory, turn)
        trace?.end({
          output: answer,
          ...(error ? { error } : { warning: '执行期间委托被暂停、取消或重新开始，结果没有交付' }),
        })
        if (!stillOwned) {
          db.prepare("UPDATE task_runs SET state='cancelled',finished=? WHERE id=? AND state='running' AND attempts=?").run(
            chatClock(),
            runId,
            run.attempts,
          )
          return false
        }
        return settleFailure(runId, run, error!)
      }

      const settledAt = chatClock()
      const capRefAt = Math.max(settledAt, run.scheduledAt)

      if (silent) {
        const baselineSnapshot = resolveSilentBaselineSnapshot({
          hasPrevious: Boolean(previous),
          noReply,
          answer,
          headline: chosen?.headline,
          isNoReplyToken,
          observedSnippets,
        })
        trace?.end({ output: baselineSnapshot ? 'SILENT_BASELINE' : 'NO_REPLY' })
        db.transaction(() => {
          if (!ownsAttempt()) throw Error('委托状态已变化')
          db.prepare('UPDATE memories SET sourceTurn=NULL WHERE sourceTurn=?').run(turn)
          db.prepare(
            "UPDATE task_runs SET state='succeeded',outcome='no_change',turn=NULL,snapshot=?,snapshotTainted=?,finished=?,lastError=NULL WHERE id=?",
          ).run(
            baselineSnapshot,
            baselineSnapshot ? Number(taskTaint.taintedByExternal) : 0,
            settledAt,
            runId,
          )
          db.prepare(
            "UPDATE delegations SET lastCheckAt=?,lastCheckOutcome='no_change',silentChecksCount=silentChecksCount+1 WHERE id=?",
          ).run(settledAt, run.delegation)
          if (execOptions.manual) {
            db.prepare('UPDATE schedules SET lastRun=? WHERE delegation=?').run(settledAt, run.delegation)
          }
          finalizeOneShotIfSettled(run.delegation, runId, claimedRevision, claimedScheduleVersion, plan)
        }).immediate()
        if (!execOptions.manual && isRecurring) {
          const { callCap, runCap } = resolveDailyCaps(options)
          const usage = readRollingDailyUsage(db, run.delegation, capRefAt, row.capResetAt)
          if (usage.calls > callCap || usage.runs > runCap) {
            pauseForDailyCap(run.delegation, capRefAt)
          }
        }
        return true
      }

      const finalAnswer = noReply && !hasArtifacts
        ? isRecurring
          ? '这次委托没有收到模型的有效回复。可在「委托与产物」中点击立即执行重试。'
          : '这次委托没有收到模型的有效回复。如需重试，请在对话中重新发起一项委托。'
        : !noReply && answer.trim() ? answer : '已生成最新产物，请查看卡片预览。'
      const taskEst = estimateTurnTokens({
        question: turnQuestion,
        answer: finalAnswer,
      })
      const totalTok = taskTotalTokens || taskPromptTokens + taskCompletionTokens

      db.transaction(() => {
        if (!ownsAttempt()) throw Error('委托状态已变化')
        db.prepare(
          `INSERT INTO turns(
             id,question,answer,state,kind,topic,created,activity,artifacts,tainted,memoryDisabled,
             prompt_tokens,completion_tokens,total_tokens,estimated_tokens
           ) VALUES(?,?,?,'done','task',?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          turn,
          turnQuestion,
          finalAnswer,
          MAIN_TOPIC_ID,
          now,
          JSON.stringify(bufferedActivity.map(({ tool, label, status }) => ({ tool, label, status }))),
          JSON.stringify(settledArtifacts),
          Number(taskTaint.taintedByExternal),
          Number(originMemoryDisabled),
          taskPromptTokens,
          taskCompletionTokens,
          totalTok,
          taskEst,
        )
        if (drafts) settledArtifacts.push(...drafts.publish())
        db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(settledAt, MAIN_TOPIC_ID)
        db.prepare(
          "UPDATE task_runs SET state='succeeded',turn=?,outcome='delivered',finished=?,lastError=NULL WHERE id=?",
        ).run(turn, settledAt, runId)
        db.prepare("UPDATE delegations SET lastCheckAt=?,lastCheckOutcome='delivered' WHERE id=?").run(
          settledAt,
          run.delegation,
        )
        if (execOptions.manual) {
          db.prepare('UPDATE schedules SET lastRun=? WHERE delegation=?').run(settledAt, run.delegation)
        }
        finalizeOneShotIfSettled(run.delegation, runId, claimedRevision, claimedScheduleVersion, plan)
        const suppressRecurringAlert = silenceEligible && !execOptions.manual && chosen?.worth_notifying === false
        if (!suppressRecurringAlert)
          options.notify?.({
            delegation: run.delegation,
            kind: 'task',
            title: `${terms.goal} 已完成`,
            body: noReply ? finalAnswer : chosen?.headline ?? (delivered || finalAnswer).replace(/\s+/g, ' ').trim().slice(0, 160),
            dedupeKey: `task:${runId}`,
            action: turn,
            onTime: !!plan && !plan.immediate,
          })
      }).immediate()

      if (!execOptions.manual && isRecurring) {
        const { callCap, runCap } = resolveDailyCaps(options)
        const usage = readRollingDailyUsage(db, run.delegation, capRefAt, row.capResetAt)
        if (usage.calls > callCap || usage.runs > runCap) {
          pauseForDailyCap(run.delegation, capRefAt)
        }
      }

      trace?.end({ output: finalAnswer })
      if (!(silenceEligible && !execOptions.manual && chosen?.worth_notifying === false))
        emitMainDelivery({
          turnId: turn,
          question: turnQuestion,
          answer: finalAnswer,
          artifacts: settledArtifacts,
          delegationId: run.delegation,
          recurring: isRecurring,
          manual: Boolean(execOptions.manual),
          at: settledAt,
        })
      return true
    } catch (err) {
      if (!db.open) return false
      discardAttemptMemories(db, memory, turn)
      const owned = db
        .prepare("SELECT 1 FROM task_runs WHERE id=? AND state='running' AND attempts=?")
        .get(runId, run.attempts)
      return owned ? settleFailure(runId, run, err instanceof Error ? err.message : '产物交付失败') : false
    } finally {
      drafts?.discard()
      if (activeAttempts.get(runId) === attempt) activeAttempts.delete(runId)
    }
  }

  function finalizeOneShotIfSettled(
    delegationId: string,
    finishedRunId: string,
    claimedRevision: number | undefined,
    claimedScheduleVersion: number,
    fallbackPlan: typeof SchedulePlan._output | null,
  ) {
    const latest = db
      .prepare('SELECT plan, revision, status, nextRun, schedule_version FROM schedules WHERE delegation=?')
      .get(delegationId) as { plan: string; revision: number; status: string; nextRun: number | null; schedule_version: number } | undefined
    const latestPlan = latest ? SchedulePlan.parse(JSON.parse(latest.plan)) : fallbackPlan
    const hasOtherLiveRun = Boolean(
      db.prepare("SELECT 1 FROM task_runs WHERE delegation=? AND id<>? AND state IN ('queued','running','retry','paused') LIMIT 1").pluck().get(delegationId, finishedRunId),
    )
    const hasNewerPending = Boolean(
      latest && ((claimedRevision !== undefined && latest.revision > claimedRevision) || latest.schedule_version > claimedScheduleVersion) && latest.status === 'active' && latest.nextRun !== null,
    )
    const isAutoOneShot =
      latestPlan?.kind === 'at' || (latestPlan?.kind === 'once' && Boolean(latestPlan.immediate))
    if (!hasOtherLiveRun && !hasNewerPending && isAutoOneShot)
      db.prepare("UPDATE delegations SET state='Completed' WHERE id=? AND state='Active'").run(delegationId)
  }

  function settleFailure(runId: string, run: { delegation: string; attempts: number }, error: string) {
    const now = chatClock()
    if (run.attempts < MAX_ATTEMPTS) {
      db.prepare("UPDATE task_runs SET state='retry',retryAt=?,lastError=? WHERE id=?").run(now + 60000 * 2 ** (run.attempts - 1), error.slice(0, 500), runId)
      return false
    }
    db.transaction(() => {
      db.prepare("UPDATE task_runs SET state='failed',outcome='failed',finished=?,lastError=? WHERE id=?").run(now, error.slice(0, 500), runId)
      db.prepare("UPDATE delegations SET lastCheckAt=?,lastCheckOutcome='failed' WHERE id=?").run(now, run.delegation)
      const meta = db.prepare('SELECT terms, origin FROM delegations WHERE id=?').get(run.delegation) as { terms: string; origin: string }
      const claimedRev = db.prepare('SELECT revision FROM delegation_attempts WHERE run=? AND attempt=1').pluck().get(runId) as number | undefined
      const claimedTerms = claimedRev !== undefined
        ? (db.prepare('SELECT terms FROM delegation_revisions WHERE delegation=? AND revision=?').pluck().get(run.delegation, claimedRev) as string | undefined)
        : undefined
      const goal = Terms.parse(JSON.parse(claimedTerms ?? meta.terms)).goal
      options.notify?.({ delegation: run.delegation, kind: 'task', title: `${goal} 执行失败`, body: `已尝试 ${run.attempts} 次：${error.slice(0, 120)}`, dedupeKey: `task:${runId}`, action: meta.origin })
    }).immediate()
    return false
  }

  function controlTask(
    delegation: string,
    action: 'pause' | 'resume' | 'cancel' | 'stop_future',
    now = chatClock(),
  ): 202 | 204 | 409 | null {
    const row = db
      .prepare(
        'SELECT d.state AS state, d.lastCheckOutcome AS lastCheckOutcome, s.plan AS plan, s.status AS status FROM delegations d JOIN schedules s ON s.delegation=d.id WHERE d.id=?',
      )
      .get(delegation) as { state: string; lastCheckOutcome: string | null; plan: string; status: string } | undefined
    if (!row) return null
    const plan = SchedulePlan.parse(JSON.parse(row.plan))
    const status = db
      .transaction((): 202 | 204 | 409 => {
        if (action === 'pause') {
          if (row.state === 'Paused') return 204
          if (row.state !== 'Active') return 409
          db.prepare("UPDATE delegations SET state='Paused' WHERE id=?").run(delegation)
          db.prepare("UPDATE schedules SET status='paused' WHERE delegation=? AND status='active'").run(delegation)
          db.prepare(
            "UPDATE task_runs SET state='paused',retryAt=NULL WHERE delegation=? AND state IN ('queued','running','retry')",
          ).run(delegation)
          return 202
        }
        if (action === 'resume') {
          if (row.state === 'Active') return 204
          if (row.state !== 'Paused') return 409
          const maxScheduled = Number(
            db.prepare('SELECT COALESCE(MAX(scheduledAt), 0) FROM task_runs WHERE delegation=?').pluck().get(delegation) ??
              0,
          )
          const resetAt = Math.max(now, maxScheduled + 1)
          const restoredOutcome =
            row.lastCheckOutcome === 'cap_paused'
              ? ((db
                  .prepare(
                    "SELECT outcome FROM task_runs WHERE delegation=? AND outcome IN ('delivered','no_change','failed') ORDER BY rowid DESC LIMIT 1",
                  )
                  .pluck()
                  .get(delegation) as string | undefined) ?? null)
              : row.lastCheckOutcome
          db.prepare("UPDATE delegations SET state='Active',capResetAt=?,lastCheckOutcome=? WHERE id=?").run(
            resetAt,
            restoredOutcome,
            delegation,
          )
          if (row.status === 'paused') {
            const hasRuns = Boolean(
              db.prepare('SELECT 1 FROM task_runs WHERE delegation=? LIMIT 1').pluck().get(delegation),
            )
            if (plan.kind === 'at') {
              db.prepare("UPDATE schedules SET status='active' WHERE delegation=?").run(delegation)
            } else if (plan.kind === 'once') {
              db.prepare(
                "UPDATE schedules SET status='active',nextRun=CASE WHEN ?=1 AND ?=0 THEN COALESCE(nextRun,?) ELSE nextRun END WHERE delegation=?",
              ).run(Number(Boolean(plan.immediate)), Number(hasRuns), now, delegation)
            } else if (plan.kind === 'after_completion' && !hasRuns) {
              db.prepare("UPDATE schedules SET status='active',nextRun=COALESCE(nextRun,?) WHERE delegation=?").run(
                now,
                delegation,
              )
            } else {
              db.prepare("UPDATE schedules SET status='active',nextRun=? WHERE delegation=?").run(
                nextRunFor(plan, now, false),
                delegation,
              )
            }
          }
          db.prepare("UPDATE task_runs SET state='retry',retryAt=? WHERE delegation=? AND state='paused'").run(
            now,
            delegation,
          )
          return 202
        }
        if (row.state === 'Cancelled') return action === 'cancel' ? 204 : 409
        if (action === 'cancel') {
          db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(delegation)
          db.prepare("UPDATE schedules SET status='cancelled' WHERE delegation=?").run(delegation)
          db.prepare(
            "UPDATE task_runs SET state='cancelled',finished=? WHERE delegation=? AND state IN ('queued','running','retry','paused')",
          ).run(now, delegation)
          return 202
        }
        if (row.status === 'future_stopped') return 204
        db.prepare("UPDATE schedules SET status='future_stopped' WHERE delegation=?").run(delegation)
        return 202
      })
      .immediate()
    if (status === 202 && (action === 'pause' || action === 'cancel')) {
      for (const attempt of activeAttempts.values()) if (attempt.delegation === delegation) attempt.controller.abort()
    }
    return status
  }

  /** 找回中断的执行：进程退出时仍在运行的记录转为待重试，到期的重试重新执行。 */
  async function recoverDelegations() {
    const orphaned = db.prepare("SELECT id FROM task_runs WHERE state='running'").pluck().all() as string[]
    for (const id of orphaned) {
      if (activeAttempts.has(id)) continue
      const run = db.prepare('SELECT delegation,attempts FROM task_runs WHERE id=?').get(id) as {
        delegation: string
        attempts: number
      }
      if (run.attempts >= MAX_ATTEMPTS) settleFailure(id, run, '进程多次中断，已停止自动重试')
      else
        db.prepare("UPDATE task_runs SET state='retry',retryAt=?,lastError=? WHERE id=? AND state='running'").run(
          Date.now(),
          '服务重启，未完成的执行将重新开始',
          id,
        )
    }
    const due = db
      .prepare("SELECT id FROM task_runs WHERE state='queued' OR (state='retry' AND retryAt<=?)")
      .pluck()
      .all(chatClock()) as string[]
    await Promise.all(due.map((id) => execute(id)))
  }

  /** 后台委托到了结束时间：通知用户一次，「查看」跳到最后一次交付，没有交付时跳到建立它的那一轮。 */
  function notifyExpired(delegation: string) {
    const row = db
      .prepare(
        `SELECT d.terms,d.origin,s.plan,
                (SELECT t.turn FROM task_runs t WHERE t.delegation=d.id AND t.turn IS NOT NULL ORDER BY t.rowid DESC LIMIT 1) AS lastTurn
         FROM delegations d JOIN schedules s ON s.delegation=d.id WHERE d.id=?`,
      )
      .get(delegation) as { terms: string; origin: string; plan: string; lastTurn: string | null } | undefined
    if (!row) return
    const plan = SchedulePlan.parse(JSON.parse(row.plan))
    if (!plan.expiresAt) return
    options.notify?.({
      delegation,
      kind: 'task',
      title: `${Terms.parse(JSON.parse(row.terms)).goal} 已结束`,
      body: `已到结束时间 ${shortDateTime(plan.expiresAt, plan.timezone)}，之后不再执行。还需要的话，在对话里说一声，或在「委托与产物」里改计划。`,
      dedupeKey: `expired:${delegation}:${plan.expiresAt}`,
      action: row.lastTurn ?? row.origin,
    })
  }

  return { runDelegation, triggerDelegationNow, runDelegationNow, recoverDelegations, notifyExpired, controlTask }
}
