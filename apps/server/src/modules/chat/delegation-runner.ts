import { finalizeOneShotIfSettled, patrolStatements } from '../delegation/index.js'
import { computeEffectiveThreshold, evaluateQuietGate, notificationDecision, preferencesFor, recentFeedback } from '../outbox/index.js'
import { canonicalKey, openLedgers } from '../memory/index.js'
import { ledgerRecap, memoryRetrievalTools } from './memory-retrieval-tools.js'
import { claimAttempt, notifyExpiredDelegation, pauseDelegationForDailyCap } from './delegation-helpers.js'
import { cancelByDelegationInTx, finishInTx, type Wait } from '../deferred/index.js'
import { resumeBackgroundDeferred, suspendBackgroundDeferred } from './deferred-background.js'
import { finishRunInTx } from '../session-log/index.js'
import { beginArtifactAttempt } from './artifact-attempt.js'
import { checkSandboxFiles } from './sandbox-settlement.js'
import { redactSecrets, trackSecrets } from '../../inference-guard.js'
import { randomUUID } from 'node:crypto'
import { ArtifactRef, MAIN_TOPIC_ID, SchedulePlan, Terms } from '@aide/contracts'
import { singleFlight } from '../../single-flight.js'
import { describeModelFailure, type ConverseTool } from '../../adapters/pi/index.js'
import { estimateTurnTokens } from './compaction.js'
import { turnUsage } from './turn-output.js'
import { nextRunFor } from '../scheduler/index.js'
import { type ChatRuntime, type ActivityItem, LIMITS } from './runtime.js'
import { createTurnTaint } from './taint-lock.js'
import {
  discardAttemptMemories,
  formatComparisonRecap,
  isNoReplyToken,
  isRecurringPlan,
  readPreviousComparisonContext,
  readRollingDailyUsage,
  resolveDailyCaps,
  createObservationLog,
  captureLocalBaseline,
  privateSnapshot,
} from './delegation-baseline.js'
import type { Responder } from './response.js'
import type { WorkTools } from './tools.js'
import type { ActionTools } from './action-tools.js'
export { isNoReplyToken }
const RATINGS = {
  useful: { label: '有用', guide: '这次保持那次的做法' },
  not_useful: { label: '没用', guide: '这次按这个评价调整' },
} as const
export function openDelegationRunner(
  runtime: ChatRuntime,
  responder: Responder,
  workTools: WorkTools,
  backgroundMemoryTool: ActionTools['backgroundMemoryTool'],
  timers?: ActionTools['timers'],
) {
  const { db, model, memory, options, chatClock, emitMainDeliveryInTx, emitMainDelivery } = runtime
  function privacy(delegation: string) {
    const origin = db.prepare<[string], { memoryDisabled: number }>(
      'SELECT t.memoryDisabled FROM turns t JOIN delegations d ON d.origin=t.id WHERE d.id=?').get(delegation)
    return { topic: MAIN_TOPIC_ID, memoryDisabled: Boolean(origin?.memoryDisabled) }
  }
  const { respond } = responder
  const MAX_ATTEMPTS = 3
  const RECOVERY_CONCURRENCY = 3
  const activeAttempts = new Map<string, { delegation: string; controller: AbortController }>()

  const pauseForDailyCap = (delegation: string, refAt: number) =>
    pauseDelegationForDailyCap(runtime, delegation, refAt, activeAttempts)
  // Manual requests exclude all live work. Automatic slots belong to a particular schedule and revision.
  const busy = db.prepare(
    `SELECT 1 FROM task_runs t JOIN delegations d ON d.id=t.delegation
     LEFT JOIN schedules s ON s.delegation=t.delegation
     LEFT JOIN delegation_attempts a ON a.run=t.id AND a.attempt=1
     WHERE t.delegation=? AND t.state IN ('queued','running','deferred','retry')
       AND (?=1 OR COALESCE(a.revision,t.claimed_revision) IS NULL OR
         (COALESCE(a.schedule_version,t.claimed_schedule_version)=COALESCE(s.schedule_version,1)
          AND (t.manual=1 OR COALESCE(a.revision,t.claimed_revision)=d.revision))) LIMIT 1`,
  )
  // better-sqlite3 uses a savepoint inside tick's immediate transaction.
  const enqueueScheduled = db.transaction((delegation: string, at: number, source: 'scheduler' | 'direct'): string | null => {
    if (busy.get(delegation, 0)) return null
    const meta = db
      .prepare(
        `SELECT d.capResetAt, d.revision, s.schedule_version, s.plan, s.nextRun
         FROM delegations d JOIN schedules s ON s.delegation=d.id AND s.revision=d.revision
         WHERE d.id=? AND d.state='Active' AND s.status='active'`,
      )
      .get(delegation) as { capResetAt: number | null; revision: number; schedule_version: number; plan: string; nextRun: number | null } | undefined
    if (!meta) return null
    const plan = SchedulePlan.parse(JSON.parse(meta.plan))
    if (isRecurringPlan(plan)) {
      const { callCap, runCap } = resolveDailyCaps(options)
      const usage = readRollingDailyUsage(db, delegation, at, meta.capResetAt)
      if (usage.calls >= callCap || usage.runs >= runCap) {
        pauseForDailyCap(delegation, at)
        return null
      }
    }
    const id = randomUUID()
    const inserted = db
      .prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,created,
                claimed_revision,claimed_schedule_version,claimed_schedule_plan)
                VALUES(?,?,?,'queued',?,?,?,?) ON CONFLICT(delegation,scheduledAt) DO NOTHING`)
      .run(id, delegation, at, chatClock(), meta.revision, meta.schedule_version, meta.plan)
    if (!inserted.changes) return null
    // tick advances its own slot. A direct automatic call owns only the matching one-shot.
    if (source === 'direct' && meta.nextRun === at && (plan.kind === 'at' || plan.kind === 'once')) {
      const advanced = db.prepare(`UPDATE schedules SET nextRun=NULL,lastRun=?
        WHERE delegation=? AND status='active' AND nextRun=? AND revision=? AND schedule_version=?`)
        .run(at, delegation, at, meta.revision, meta.schedule_version)
      if (!advanced.changes) throw Error('领取后计划未推进')
    }
    return id
  }).immediate

  function claimScheduledRun(delegation: string, at: number) {
    return enqueueScheduled(delegation, at, 'scheduler')
  }

  async function runDelegation(
    delegation: string,
    at: number,
    claim?: string | null | { claimedRunId?: string | null },
  ) {
    const claimedRunId = typeof claim === 'object' && claim !== null ? claim.claimedRunId : claim
    const id = claimedRunId === undefined ? enqueueScheduled(delegation, at, 'direct') : claimedRunId
    return id ? execute(id, { scheduled: { delegation, at } }) : false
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
        if (busy.get(delegation, 1)) return null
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
  const { firstAttempt, recordHealth } = patrolStatements(db)

  async function execute(runId: string, execOptions: {
    manual?: boolean
    scheduled?: { delegation: string; at: number }
    recoveryAt?: number
    resumedWait?: Wait
  } = {}) {
    if (!runtime.accepting()) return false
    const connection = model.connection()
    if (!connection) return false
    const now = chatClock()
    const resumedWait = execOptions.resumedWait
    const claimed = resumedWait
      ? (() => {
          const run = db.prepare('SELECT * FROM task_runs WHERE id=? AND state=\'running\'').get(runId) as
            { delegation: string; attempts: number; scheduledAt: number; manual: number } | undefined
          if (!run) return undefined
          return { run, session: { id: resumedWait.run_id, topic: resumedWait.topic, turnId: null as string | null, generation: null as number | null } }
        })()
      : claimAttempt(db, runId, now, execOptions)
    if (!claimed) return false
    const { run, session } = claimed
    if (run.manual) execOptions = { ...execOptions, manual: true }
    const attempt = { delegation: run.delegation, controller: new AbortController() }
    const turn = randomUUID()
    const drafts = options.artifacts && beginArtifactAttempt(options.artifacts)
    activeAttempts.set(runId, attempt)
    try {
      const row = db.prepare(`SELECT terms,capResetAt,state,revision FROM delegations
        WHERE id=? AND (state='Active' OR (?=1 AND state='Paused'))`)
        .get(run.delegation, Number(Boolean(execOptions.manual))) as
        { terms: string; capResetAt: number | null; state: string; revision: number } | undefined
      if (!row) {
        db.prepare("UPDATE task_runs SET state='cancelled',finished=? WHERE id=?").run(now, runId)
        return false
      }
      const secrets = trackSecrets(runtime.forbiddenSecrets, connection.key)
      secrets.refresh()
      const claimedAttempt = firstAttempt(runId)
      const claimedRevision = claimedAttempt?.revision
      const claimedScheduleVersion = claimedAttempt?.schedule_version ?? 1
      const activeRevision = claimedRevision ?? row.revision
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
      const onTime = !isRecurring && Boolean(plan && !plan.immediate)
      const topic = session.topic
      const previous = readPreviousComparisonContext(db, run.delegation, runId, activeRevision)
      const hasBaseline = Boolean(previous)
      const isInitialSilentBaseline =
        isRecurring && !execOptions.manual && !hasBaseline && plan?.firstBehavior === 'baseline'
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
      const silenceInstruction = !isRecurring ? '' : isInitialSilentBaseline
        ? '\n首次静默建基协议：采集并列出当前内容作为内部基准。不要创建产物，本次静默保存，不向用户发送。'
        : hasBaseline
          ? '\n静默协议：对关注新变化的周期委托，若相比基准无实质新增，优先只回复 NO_REPLY，不要创建产物。即使旧条款写了“没有新增就写今日无新增”，也仅在用户明确要求每次收到空报告时才发送。达到提醒门槛时直接交付新内容。'
          : '\n首次检查还没有基准。默认交付首期快照并建立基准。若未达到用户指定的触发条件，可只回复 NO_REPLY，系统私下记录本次观察。'
      const [rated] = recentFeedback(db, run.delegation, activeRevision)
      const note = rated?.note.replace(/[。.!！?？；;\s]+$/u, '')
      const review = rated
        ? `\n用户对 ${when(rated.at)} 那次交付的评价：${RATINGS[rated.rating].label}。${note ? `说明：${note}。` : ''}${RATINGS[rated.rating].guide}；评价与“要完成的工作”冲突时以“要完成的工作”为准。`
        : ''
      const decision = notificationDecision()
      const notifyTool: ConverseTool = {
        name: 'notify_user',
        ...decision,
        label: '判断是否提醒',
        description:
          '交付前调用一次，按本轮任务说明与静默协议判断这次结果是否值得主动提醒用户。无需提醒时回复 NO_REPLY 或填 worth_notifying=false；值得提醒时用 significance（0.0-0.25 无变化，0.30-0.55 传闻或未达线，0.75-0.95 重大进展或命中阈值）、headline 及可选 source_url/event_key 概括结果。',
      }
      const turnQuestion = `委托「${terms.goal}」${run.attempts > 1 ? `（第 ${run.attempts} 次尝试）` : ''}`
      let bufferedActivity: ActivityItem[] = []
      let error: string | null = null
      let answer = ''
      const prompt = `现在执行委托「${terms.goal}」。用户不在场，不能向用户提问，直接完成工作并交付结果；做不到的部分说明原因与缺口。\n要完成的工作：${terms.deliverable}\n完成标准：${terms.acceptance}${recap}${silenceInstruction}${review}`
      const trace = options.observer?.start({
        name: 'run-background-delegation',
        session: `delegation-${run.delegation}`,
        metadata: { feature: 'background', delegation: run.delegation, run: runId, attempt: run.attempts },
        input: prompt,
      })
      const taskUsage = turnUsage()
      const originMeta = db
        .prepare('SELECT id, tainted, memoryDisabled FROM turns WHERE id=(SELECT origin FROM delegations WHERE id=?)')
        .get(run.delegation) as { id: string; tainted: number; memoryDisabled: number } | undefined
      const originTainted = Boolean(originMeta?.tainted)
      let originMemoryDisabled = Boolean(originMeta?.memoryDisabled)
      const taskTaint = createTurnTaint()
      if(originTainted || revRow?.tainted || previous?.tainted) {
        taskTaint.mark('delegation')
      }
      const ownsAttempt = () =>
        !attempt.controller.signal.aborted &&
        db
          .prepare(
            "SELECT 1 FROM task_runs t JOIN delegations d ON d.id=t.delegation WHERE t.id=? AND t.state='running' AND t.attempts=? AND d.state IN (?, ?)",
          )
          .get(runId, run.attempts, row.state, execOptions.manual && row.state === 'Paused' ? 'Active' : row.state)
      const ledger = openLedgers(db, {
        topic, delegation: run.delegation, sourceRun: session.id,
        ownsAttempt: () => Boolean(ownsAttempt() && db.prepare('SELECT 1 FROM delegations WHERE id=? AND revision=?').get(run.delegation, activeRevision))
      }, secrets.refresh, chatClock)
      const state = originMemoryDisabled ? '' : ledgerRecap(ledger, taskTaint)
      const observations = createObservationLog()
      const localSnippets: string[] = []
      const tools = workTools(
        topic,
        undefined,
        { turnId: turn, runId, delegationId: run.delegation, unattended: true, attempt: drafts, secrets },
        taskTaint,
        isRecurring ? observations : undefined,
      )
      const backgroundTools = [
        ...(isRecurring && !previous ? captureLocalBaseline(tools, localSnippets) : tools),
        ...(memory && !originMemoryDisabled ? [backgroundMemoryTool(turn, run.delegation, taskTaint),
        ...memoryRetrievalTools(memory, ledger, { delegation: run.delegation }, taskTaint, chatClock, 'delegation',
          undefined, options.rerankMemories)] : []),
        ...(timers ? timers.backgroundTimerTools({
          kind: 'delegation',
          delegationId: run.delegation,
          runId: session.id,
          topic,
          memoryDisabled: originMemoryDisabled,
          rootOriginId: originMeta?.id ?? null,
          tainted: Boolean(originTainted || revRow?.tainted || previous?.tainted),
          ownsAttempt: () => Boolean(ownsAttempt()),
        }, taskTaint) : []),
        notifyTool,
      ]
      if (resumedWait) {
        await resumeBackgroundDeferred(runtime, resumedWait, taskTaint, backgroundTools, attempt.controller.signal)
      }
      let suspendedDefer = false
      try {
        const result = await respond(
          turn,
          [prompt, state].filter(Boolean).join('\n'),
          [],
          originMemoryDisabled
            ? null
            : { delegation: run.delegation, query: [terms.goal, terms.deliverable, terms.acceptance].join('\n') },
          backgroundTools,
          LIMITS.task,
          attempt.controller.signal,
          (usage) => {
            taskUsage.record(usage)
            db.prepare(
              `UPDATE task_runs SET calls=calls+1,inputTokens=inputTokens+?,outputTokens=outputTokens+?,
               cacheTokens=cacheTokens+?,cacheReadTokens=cacheReadTokens+?,cacheWriteTokens=cacheWriteTokens+?
               WHERE id=? AND state='running' AND attempts=?`,
            ).run(usage.input, usage.output, usage.cache, usage.cacheRead, usage.cacheWrite, runId, run.attempts)
          },
          trace,
          undefined,
          true,
          false,
          undefined,
          topic,
          {
            secrets,
            onActivity: (items) => {
              bufferedActivity = items.map((item) => ({ ...item }))
              db.prepare("UPDATE delegation_attempts SET tool_trace=? WHERE run=? AND attempt=? AND state='running'").run(
                JSON.stringify(bufferedActivity.map(({ browser, ...item }) => item)),
                runId,
                run.attempts,
              )
            },
          },
          taskTaint,
          undefined,
          session,
        )
        if (result.stopReason === 'deferred' && result.deferred) {
          const originTurn = db.prepare('SELECT origin FROM delegations WHERE id=?').pluck().get(run.delegation) as string | undefined
          suspendBackgroundDeferred(runtime, result.deferred, {
            ownerKind: 'task_run',
            runId: session.id,
            topic,
            taskRunId: runId,
            delegationId: run.delegation,
            title: terms.goal,
            memoryDisabled: originMemoryDisabled,
            actionLink: originTurn ?? null,
            meta: { runId, delegation: run.delegation, attempts: run.attempts, manual: Boolean(execOptions.manual) },
            memoryRevisions: result.memoryRevisions,
            renderedMemoryIds: result.renderedMemoryIds,
          }, taskTaint, resumedWait)
          suspendedDefer = true
        } else if (result.stopReason === 'stop') {
          answer = result.text
        } else if (!observations.readFailed) {
          error = result.stopReason === 'length' ? '模型回复被截断' : '模型未完成回复'
        }
      } catch (cause) {
        error = describeModelFailure(cause, model.connection()?.model ?? '').message
      }
      if (suspendedDefer) {
        trace?.end({ output: 'DEFERRED' })
        return true
      }
      const settledArtifacts: ArtifactRef[] = []
      const hasArtifacts = Boolean(drafts?.size)
      const stillOwned = ownsAttempt()
      const chosen = decision.chosen()
      const noReply = isNoReplyToken(answer)
      const declined = (chosen?.should_notify ?? chosen?.worth_notifying) === false
      const readFailed = observations.readFailed
      const gate = evaluateQuietGate({
        runKind: isRecurring ? 'patrol' : execOptions.manual ? 'manual' : 'oneshot',
        manual: Boolean(execOptions.manual), onTime,
        isInitialBaseline: isInitialSilentBaseline, initialSnapshot: !hasBaseline && plan?.firstBehavior === 'notify',
        noReply, explicitDeclined: declined, explicitNotify: Boolean(chosen && !declined), significance: chosen?.significance,
        effectiveThreshold: computeEffectiveThreshold(db, preferencesFor(db).quietThreshold, run.delegation, activeRevision),
      })
      const silent = !gate.deliver
      if (!error && !readFailed && !answer && !hasArtifacts && !silent) error = '模型没有给出结果'
      if (!stillOwned || error) {
        discardAttemptMemories(db, memory, turn)
        trace?.end({
          output: answer,
          ...(error ? { error } : { warning: '执行期间委托被暂停、取消或重新开始，结果没有交付' }),
        })
        if (!stillOwned) {
          if (!runtime.accepting() && resumedWait) return false
          db.prepare("UPDATE task_runs SET state='cancelled',finished=? WHERE id=? AND state='running' AND attempts=?").run(
            chatClock(),
            runId,
            run.attempts,
          )
          return false
        }
        if (resumedWait) db.transaction(() => finishInTx(db, resumedWait, chatClock())).immediate()
        return settleFailure(runId, run, error!)
      }
      const snapshot = observations.snapshot(previous?.observation?.snapshot)
      const recordOutcome = (outcome: 'no_change' | 'delivered' | 'read_failed', observed: string | null, settledAt: number) => {
        originMemoryDisabled ||= privacy(run.delegation).memoryDisabled
        if (resumedWait) finishInTx(db, resumedWait, settledAt)
        const settled = db.prepare(
          `UPDATE task_runs SET state='succeeded',outcome=?,turn=?,snapshot=?,snapshotTainted=?,finished=?,lastError=NULL
           WHERE id=?`,
        ).run(outcome, outcome === 'delivered' ? turn : null, observed, Number(Boolean(observed) && taskTaint.taintedByExternal), settledAt, runId)
        if (!settled.changes) throw Error('委托未结算')
        finishRunInTx(db, session, outcome === 'delivered' ? 'delivered' : outcome === 'no_change' ? 'silent' : 'failed',
          settledAt, {
            turnId: outcome === 'delivered' ? turn : undefined, text: outcome === 'delivered' ? finalAnswer : undefined,
            reason: outcome === 'read_failed' ? outcome : outcome === 'no_change' ? gate.reason : undefined,
            significance: gate.significance, threshold: gate.threshold, tainted: taskTaint.taintedByExternal,
            secrets: secrets.forSettlement(),
          })
        const health = recordHealth({ at: settledAt, outcome, delegation: run.delegation, runId })
        let afterCommit: (() => void) | undefined
        if (outcome === 'read_failed' && health?.consecutiveReadFailures === 3) {
          const alert = {
            delegation: run.delegation, kind: 'task', action: health.origin, topic, memoryDisabled: originMemoryDisabled,
            title: `${Terms.parse(JSON.parse(health.terms)).goal} 连续 3 次读取失败`,
            body: '连续 3 次未能读取到有效外部内容，请检查目标网页是否变更或受限，或在「委托与产物」中调整或暂停。',
            dedupeKey: `read_failed_streak:${run.delegation}:${health.readFailedAlertEpoch}`,
          }
          options.notify?.(alert)
          if (!originMemoryDisabled && topic === MAIN_TOPIC_ID) afterCommit = runtime.emitHealthAlertInTx(alert)
        }
        if (execOptions.manual) {
          db.prepare('UPDATE schedules SET lastRun=? WHERE delegation=? AND schedule_version=?')
            .run(settledAt, run.delegation, claimedScheduleVersion)
        }
        finalizeOneShotIfSettled(db, run.delegation)
        if (!execOptions.manual && isRecurring) {
          const capRefAt = Math.max(settledAt, run.scheduledAt)
          const { callCap, runCap } = resolveDailyCaps(options)
          const usage = readRollingDailyUsage(db, run.delegation, capRefAt, row.capResetAt)
          if ((usage.calls > callCap || usage.runs > runCap) &&
            db.prepare('SELECT 1 FROM schedules WHERE delegation=? AND schedule_version=?').get(run.delegation, claimedScheduleVersion)) {
            pauseForDailyCap(run.delegation, capRefAt)
          }
        }
        return afterCommit
      }
      if (readFailed || silent) {
        const baselineSnapshot = readFailed ? null : snapshot ?? (previous ? null : privateSnapshot(answer, chosen?.headline, localSnippets))
        const afterCommit = db.transaction(() => {
          if (!ownsAttempt()) throw Error('委托状态已变化')
          if (readFailed) discardAttemptMemories(db, memory, turn)
          else memory?.settleSilentMemories(turn)
          return recordOutcome(readFailed ? 'read_failed' : 'no_change', baselineSnapshot, chatClock())
        }).immediate()
        afterCommit?.()
        trace?.end({ output: readFailed ? 'READ_FAILED' : baselineSnapshot ? 'SILENT_BASELINE' : 'NO_REPLY' })
        return true
      }
      const finalAnswer = noReply && !hasArtifacts
        ? '这次委托没有收到模型的有效回复。如需重试，请在对话中重新发起一项委托。'
        : !noReply && answer ? answer : '已生成报告，随消息附上。'
      const taskEst = estimateTurnTokens({
        question: turnQuestion,
        answer: finalAnswer,
      })
      const { lastPrompt, input, output, cacheRead, cacheWrite, total } = taskUsage.totals
      // File I/O stays outside the write lock. A rotation during the scan requires a fresh pass.
      let reviewed: readonly string[]
      do {
        reviewed = secrets.refresh()
        if (!drafts?.files.length) break
        const failure = await checkSandboxFiles(runtime, drafts.files, reviewed, attempt.controller.signal)
        if (failure) throw Error(failure)
      } while (secrets.refresh() !== reviewed)
      const settledAt = chatClock()
      const delivery = db.transaction(() => {
        if (!ownsAttempt()) throw Error('委托状态已变化')
        originMemoryDisabled ||= privacy(run.delegation).memoryDisabled
        if (!originMemoryDisabled && !execOptions.manual && (ledger.stagedCount || isRecurring)) {
          const headline = chosen?.headline?.trim()
          const safeUrl = (u?: string) => {
            if (!u) return undefined
            try { return canonicalKey(u, true) } catch { return undefined }
          }
          const explicitUrl = safeUrl(chosen?.source_url)
          const fallbackUrl = safeUrl(finalAnswer.match(/https?:\/\/[^\s)）>]+/)?.[0])
          const explicitEventKey = chosen?.event_key?.trim() || undefined
          const reportUrl = explicitUrl ?? fallbackUrl
          const key = explicitUrl ?? explicitEventKey ?? fallbackUrl ?? headline
          const inserted = ledger.claim(settledAt, taskTaint.taintedByExternal,
            key ? { key, title: (headline || key).slice(0, 70), ...(reportUrl ? { source_url: reportUrl } : {}) } : undefined)
          if (isRecurring && (ledger.stagedCount || key) && !inserted) {
            gate.reason = 'duplicate_reported'
            memory?.settleSilentMemories(turn)
            return { silent: true, after: recordOutcome('no_change', snapshot, settledAt) }
          }
        }
        db.prepare(
          `INSERT INTO turns(
             id,question,answer,state,kind,topic,created,activity,artifacts,tainted,memoryDisabled,
             prompt_tokens,completion_tokens,total_tokens,estimated_tokens,
             input_tokens,output_tokens,cache_read_tokens,cache_write_tokens
           ) VALUES(?,?,?,'done','task',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          turn,
          turnQuestion,
          finalAnswer,
          topic,
          now,
          JSON.stringify(bufferedActivity.map(({ id, ...item }) => item)),
          JSON.stringify(settledArtifacts),
          Number(taskTaint.taintedByExternal),
          Number(originMemoryDisabled),
          lastPrompt, output, total, taskEst,
          input, output, cacheRead, cacheWrite,
        )
        if (drafts) settledArtifacts.push(...drafts.publish(reviewed))
        db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(settledAt, topic)
        const event = {
          turnId: turn,
          question: turnQuestion,
          answer: finalAnswer,
          artifacts: settledArtifacts,
          delegationId: run.delegation,
          recurring: isRecurring,
          topic, memoryDisabled: originMemoryDisabled, significance: gate.significance, onTime,
          manual: Boolean(execOptions.manual),
          at: settledAt,
        }
        if (!originMemoryDisabled && topic === MAIN_TOPIC_ID) emitMainDeliveryInTx(event)
        recordOutcome('delivered', snapshot, settledAt)
        options.notify?.({
          delegation: run.delegation,
          kind: 'task',
          title: `${terms.goal} 已完成`,
          body: noReply ? finalAnswer : chosen?.headline ?? finalAnswer.replace(/\s+/g, ' ').trim().slice(0, 160),
          dedupeKey: `task:${runId}`,
          action: turn,
          topic, memoryDisabled: originMemoryDisabled, significance: gate.significance, onTime, artifacts: settledArtifacts,
        })
        return event
      }).immediate()
      if ('silent' in delivery) { delivery.after?.(); trace?.end({ output: 'NO_REPLY' }); return true }
      if (!originMemoryDisabled && topic === MAIN_TOPIC_ID) emitMainDelivery(delivery)
      trace?.end({ output: finalAnswer })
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

  function settleFailure(runId: string, run: { delegation: string; attempts: number }, error: string) {
    const now = chatClock()
    if (run.attempts < MAX_ATTEMPTS) {
      db.prepare("UPDATE task_runs SET state='retry',retryAt=?,lastError=? WHERE id=?").run(now + 60000 * 2 ** (run.attempts - 1), error.slice(0, 500), runId)
      return false
    }
    db.transaction(() => {
      db.prepare("UPDATE task_runs SET state='failed',outcome='failed',finished=?,lastError=? WHERE id=?").run(now, error.slice(0, 500), runId)
      recordHealth({ at: now, outcome: 'failed', delegation: run.delegation, runId })
      finalizeOneShotIfSettled(db, run.delegation)
      const claimedRev = firstAttempt(runId)?.revision
      const meta = db.prepare('SELECT terms, origin FROM delegations WHERE id=?').get(run.delegation) as { terms: string; origin: string }
      const claimedTerms = claimedRev !== undefined
        ? (db.prepare('SELECT terms FROM delegation_revisions WHERE delegation=? AND revision=?').pluck().get(run.delegation, claimedRev) as string | undefined)
        : undefined
      const goal = Terms.parse(JSON.parse(claimedTerms ?? meta.terms)).goal
      options.notify?.({ ...privacy(run.delegation), delegation: run.delegation, kind: 'task', title: redactSecrets(`${goal} 执行失败`, runtime.forbiddenSecrets()), body: `已尝试 ${run.attempts} 次：${error.slice(0, 120)}`, dedupeKey: `task:${runId}`, action: meta.origin })
    }).immediate()
    return false
  }

  function controlTask(
    delegation: string,
    action: 'pause' | 'resume' | 'cancel' | 'stop_future',
    now = chatClock(), after?:VoidFunction[],
  ): 202 | 204 | 409 | null {
    const row = db
      .prepare(
        'SELECT d.state,s.plan,s.status FROM delegations d JOIN schedules s ON s.delegation=d.id WHERE d.id=?',
      )
      .get(delegation) as { state: string; plan: string; status: string } | undefined
    if (!row) return null
    const plan = SchedulePlan.parse(JSON.parse(row.plan))
    function checked(result: { changes: number }) {
      if (result.changes !== 1) throw Error('委托控制未提交')
    }
    function assertNoRuns(filter: string) {
      if (db.prepare('SELECT 1 FROM task_runs WHERE delegation=? AND ' + filter).get(delegation))
        throw Error('委托运行状态未完整提交')
    }
    let cancelledTimerIds: string[] = []
    const status = db
      .transaction((): 202 | 204 | 409 => {
        if (action === 'pause') {
          if (row.state === 'Paused') return 204
          if (row.state !== 'Active') return 409
          checked(db.prepare("UPDATE delegations SET state='Paused' WHERE id=?").run(delegation))
          if (row.status === 'active') checked(db.prepare("UPDATE schedules SET status='paused' WHERE delegation=? AND status='active'").run(delegation))
          cancelByDelegationInTx(db, delegation, now, false)
          if (timers) cancelledTimerIds = timers.cancelDelegationTimersInTx(delegation, now)
          db.prepare(
            "UPDATE task_runs SET state='paused',retryAt=NULL WHERE delegation=? AND state IN ('queued','running','deferred','retry')",
          ).run(delegation)
          assertNoRuns("state IN ('queued','running','deferred','retry')")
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
          // Only restore the accepted snapshot if a manual check has not replaced the cap marker.
          checked(db.prepare(`UPDATE delegations SET state='Active',capResetAt=?,
            lastCheckAt=CASE WHEN lastCheckOutcome='cap_paused' THEN preCapCheckAt ELSE lastCheckAt END,
            lastCheckOutcome=CASE WHEN lastCheckOutcome='cap_paused' THEN preCapCheckOutcome ELSE lastCheckOutcome END,
            preCapCheckAt=NULL,preCapCheckOutcome=NULL WHERE id=?`).run(resetAt, delegation))
          if (row.status === 'paused') {
            const hasRuns = Boolean(
              db.prepare('SELECT 1 FROM task_runs WHERE delegation=? LIMIT 1').pluck().get(delegation),
            )
            if (plan.kind === 'at') {
              checked(db.prepare("UPDATE schedules SET status='active' WHERE delegation=?").run(delegation))
            } else if (plan.kind === 'once') {
              checked(db.prepare(
                "UPDATE schedules SET status='active',nextRun=CASE WHEN ?=1 AND ?=0 THEN COALESCE(nextRun,?) ELSE nextRun END WHERE delegation=?",
              ).run(Number(Boolean(plan.immediate)), Number(hasRuns), now, delegation))
            } else if (plan.kind === 'after_completion' && !hasRuns) {
              checked(db.prepare("UPDATE schedules SET status='active',nextRun=COALESCE(nextRun,?) WHERE delegation=?").run(
                now,
                delegation,
              ))
            } else {
              checked(db.prepare("UPDATE schedules SET status='active',nextRun=? WHERE delegation=?").run(
                nextRunFor(plan, now, false),
                delegation,
              ))
            }
          }
          db.prepare("UPDATE task_runs SET state='retry',retryAt=? WHERE delegation=? AND state='paused' AND attempts < 3")
            .run(now, delegation)
          const exhausted = db.prepare<[string], { id: string; attempts: number }>(
            "SELECT id,attempts FROM task_runs WHERE delegation=? AND state='paused' AND attempts >= 3").all(delegation)
          for (const run of exhausted) settleFailure(run.id, { delegation, attempts: run.attempts }, '执行多次中断，已停止自动重试')
          assertNoRuns("state='paused'")
          return 202
        }
        if (row.state === 'Cancelled') return action === 'cancel' ? 204 : 409
        if (action === 'cancel') {
          checked(db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(delegation))
          checked(db.prepare("UPDATE schedules SET status='cancelled' WHERE delegation=?").run(delegation))
          cancelByDelegationInTx(db, delegation, now, false)
          if (timers) cancelledTimerIds = timers.cancelDelegationTimersInTx(delegation, now)
          db.prepare(
            "UPDATE task_runs SET state='cancelled',finished=? WHERE delegation=? AND state IN ('queued','running','deferred','retry','paused')",
          ).run(now, delegation)
          assertNoRuns("state IN ('queued','running','deferred','retry','paused')")
          return 202
        }
        if (row.status === 'future_stopped') return 204
        checked(db.prepare("UPDATE schedules SET status='future_stopped' WHERE delegation=?").run(delegation))
        return 202
      })
      .immediate()
    if (status === 202 && (action === 'pause' || action === 'cancel')) {
      const abort=()=>{
        for (const attempt of activeAttempts.values()) if (attempt.delegation === delegation) attempt.controller.abort()
        if (timers && cancelledTimerIds.length) timers.abortTimers(cancelledTimerIds)
      }
      if(after) after.push(abort)
      else abort()
    }
    return status
  }

  function recoverAttempt(id: string, at: number) {
    if (db.prepare("SELECT 1 FROM deferred_calls WHERE task_run_id=? AND status IN ('approved','rejected')").get(id)) return
    const run = db.prepare<[string], { delegation: string; attempts: number }>(
      "SELECT delegation,attempts FROM task_runs WHERE id=? AND state='running'").get(id)
    if (!run) return
    if (run.attempts >= MAX_ATTEMPTS) settleFailure(id, run, '进程多次中断，已停止自动重试')
    else if (!db.prepare("UPDATE task_runs SET state='retry',retryAt=?,lastError=? WHERE id=? AND state='running'")
      .run(at, '服务重启，未完成的执行将重新开始', id).changes) throw Error('委托未回队')
  }
  function interruptDelegations() {
    db.transaction(() => {
      for (const id of activeAttempts.keys()) recoverAttempt(id, chatClock())
    }).immediate()
    for (const attempt of activeAttempts.values()) attempt.controller.abort()
  }
  /** 接续已领取但未开始的任务、进程退出时中断的执行以及到期的重试。 */
  const recoverDelegations = singleFlight(async (at: number = chatClock()) => {
    const orphaned = db.prepare("SELECT id FROM task_runs WHERE state='running'").pluck().all() as string[]
    for (const id of orphaned) if (!activeAttempts.has(id)) recoverAttempt(id, at)
    if (!model.connection()) return
    const due = db
      .prepare("SELECT id FROM task_runs WHERE state='queued' OR (state='retry' AND retryAt<=?) ORDER BY rowid")
      .pluck()
      .all(at) as string[]
    const pending = due.values()
    async function worker() {
      for (const id of pending) {
        if (!db.open) break
        await execute(id, { recoveryAt: at })
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(due.length, RECOVERY_CONCURRENCY) }, worker))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  })
  const notifyExpired = (delegation: string) => notifyExpiredDelegation(runtime, delegation)
  async function resumeDeferredRun(taskRunId: string, wait: Wait) {
    await execute(taskRunId, { resumedWait: wait })
  }
  return { claimScheduledRun, runDelegation, triggerDelegationNow, runDelegationNow, recoverDelegations, interruptDelegations, notifyExpired, controlTask, resumeDeferredRun }
}
