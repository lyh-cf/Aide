import { evaluateQuietGate, notificationDecision } from '../outbox/index.js'
import { canonicalKey, openLedgers } from '../memory/index.js'
import { ledgerRecap, memoryRetrievalTools } from './memory-retrieval-tools.js'
import { createTurnTaint } from './taint-lock.js'
import { randomUUID } from 'node:crypto'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { singleFlight } from '../../single-flight.js'
import { redactSecrets, trackSecrets } from '../../inference-guard.js'
import { openNotifications } from '../notifications/index.js'
import { finishInTx, type Wait } from '../deferred/index.js'
import { resumeBackgroundDeferred, suspendBackgroundDeferred } from './deferred-background.js'
import { finishRunInTx, startTimerInTx, type SessionRun } from '../session-log/index.js'
import { estimateTurnTokens } from './compaction.js'
import { isNoReplyToken } from './delegation-baseline.js'
import type { Responder } from './response.js'
import { LIMITS, type ChatRuntime, type MainDeliveryEvent } from './runtime.js'
import { sessionSearchTool } from './session-search-tool.js'
import type { TimerActions } from './timer-actions.js'
import { timerReadTools } from './tools.js'
import { turnUsage } from './turn-output.js'

export const DEFAULT_DAILY_TIMER_RUN_CAP = 30
const MAX_ATTEMPTS = 3
type Timer = {
  id: string; topic: number; title: string; prompt: string; mode: 'remind' | 'check'
  origin_turn_id: string | null; origin_delegation_id: string | null; root_origin_id: string | null
  chain_depth: number; attempts: number; memory_disabled: number; tainted: number
  on_time: number; fire_at: number; status: string; retry_at: number
}

export function openTimerRunner(runtime: ChatRuntime, responder: Responder, { active, backgroundTimerTools }: TimerActions) {
  const { db, options, chatClock, model } = runtime
  const get = db.prepare<[string], Timer>('SELECT * FROM timers WHERE id=?')
  const cap = options.dailyTimerRunCap ?? DEFAULT_DAILY_TIMER_RUN_CAP
  const notifications = openNotifications(db)
  const owns = db.prepare(`SELECT 1 FROM timers t JOIN runs r ON r.timer_id=t.id AND r.attempt=t.attempts
    WHERE t.id=? AND t.status='running' AND t.attempts=? AND r.id=? AND r.state='running'`)

  // Initial claims belong to inbox consumption. Only this runner can claim a retry.
  function claim(id: string, at: number, status: 'pending' | 'retry') {
    if (!db.inTransaction) throw Error('跟进领取必须与指针结算同事务')
    const timer = get.get(id)
    if (!runtime.accepting() || active.has(id) || !timer || timer.status !== status ||
      timer.fire_at > at || timer.attempts >= MAX_ATTEMPTS || timer.retry_at > at ||
      (timer.mode === 'check' && !model.info().model)) return null
    const count = db.prepare("SELECT COUNT(*) FROM runs WHERE trigger_kind='timer' AND started_at>=?")
      .pluck().get(at - 86_400_000)
    if (Number(count) >= cap) return null
    const changed = db.prepare(`UPDATE timers SET status='running',attempts=attempts+1,
      fired_at=COALESCE(fired_at,?),retry_at=0 WHERE id=? AND status=? AND fire_at=? AND attempts=?`)
      .run(at, id, status, timer.fire_at, timer.attempts)
    if (changed.changes !== 1) throw Error('跟进领取未提交')
    return startTimerInTx(db, id, timer.topic, timer.attempts + 1, at).id
  }

  function claimTimerRun(id: string, at: number) {
    return claim(id, at, 'pending')
  }

  function enqueue(timer: Timer, title: string, text: string, action: string | null, failed = false, significance?: number) {
    const privateMode = Boolean(timer.memory_disabled)
    options.notify({
      timerId: timer.id, topic: timer.topic, significance: privateMode ? undefined : significance, kind: 'timer',
      title: privateMode ? '无痕跟进' : title,
      body: privateMode && !failed ? '无痕跟进已完成，点击查看' : text.slice(0, 240),
      action, dedupeKey: 'timer:' + timer.id + (failed ? ':failed' : ':done'),
      onTime: !failed && Boolean(timer.on_time),
    })
  }

  function failInTx(timer: Timer, now: number, interrupted: boolean) {
    const exhausted = timer.attempts >= MAX_ATTEMPTS
    const retryAt = exhausted ? 0 : now + (interrupted ? 0 : 60_000 * 2 ** (timer.attempts - 1))
    const changed = db.prepare(`UPDATE timers SET status=?,retry_at=?,finished_at=?,last_error=?
      WHERE id=? AND attempts=? AND status='running'`).run(exhausted ? 'failed' : 'retry',
        retryAt, exhausted ? now : null, interrupted ? '跟进执行中断' : '跟进执行失败', timer.id, timer.attempts)
    if (changed.changes !== 1) throw Error('跟进中断状态未提交')
    if (exhausted) enqueue(timer, redactSecrets(timer.title, runtime.forbiddenSecrets()), '跟进连续三次未完成，请检查模型连接或重新安排。', timer.origin_turn_id, true)
  }

  async function runTimer(id: string, at: number, runId: string, resumedWait?: Wait) {
    if (!db.open || !runtime.accepting() || active.has(id)) return false
    const timer = get.get(id)
    if (!timer || !owns.get(id, timer.attempts, runId)) return false
    const controller = new AbortController()
    active.set(id, { topic: timer.topic, controller })
    const { signal } = controller
    const valid = () => !signal.aborted && db.open && owns.get(id, timer.attempts, runId)
    const session: SessionRun = { id: runId, topic: timer.topic, turnId: null, generation: null }
    const turnId = randomUUID()
    const usage = turnUsage()
    const taint = createTurnTaint()
    if(timer.tainted) taint.mark('timer')
    const secrets = trackSecrets(runtime.forbiddenSecrets)
    try {
      let text = timer.prompt
      let readToolError = false
      const ledger = openLedgers(db, { topic: timer.topic, timer: id, sourceRun: session.id }, secrets.refresh, chatClock)
      const outcome = notificationDecision()
      if (timer.mode === 'check') {
        const rawReadTools = timerReadTools(options, taint)
        const tools = rawReadTools.map(tool => ({
          ...tool,
          async execute(args: Record<string, unknown>, toolSignal: AbortSignal) {
            try { return await tool.execute(args, toolSignal) }
            catch (err) { readToolError = true; throw err }
          },
        }))
        if (!timer.memory_disabled) tools.push(sessionSearchTool(runtime, turnId, timer.topic, taint, undefined, 'timer'))
        if (!timer.memory_disabled && runtime.memory) tools.push(...memoryRetrievalTools(runtime.memory, ledger,
          { exchange: timer.origin_turn_id ?? turnId }, taint, chatClock, 'timer', undefined, options.rerankMemories))
        tools.push(...backgroundTimerTools({
          kind: 'timer',
          timerId: id,
          runId: session.id,
          topic: timer.topic,
          memoryDisabled: Boolean(timer.memory_disabled),
          originDelegationId: timer.origin_delegation_id,
          rootOriginId: timer.root_origin_id ?? timer.origin_turn_id,
          chainDepth: timer.chain_depth,
          tainted: Boolean(timer.tainted),
          ownsAttempt: () => Boolean(valid()),
        }, taint))
        tools.push({
          name: 'notify_user', label: '判断是否提醒', ...outcome,
          description: '未达到条件时传 should_notify=false 或答 NO_REPLY。用 significance 表示重要性，有稳定链接或事件标识时附 source_url 或 event_key 用于跨跟进去重，并在最终答复中写明结果。',
        })
        if (resumedWait) {
          await resumeBackgroundDeferred(runtime, resumedWait, taint, tools, signal)
        }
        const recap = timer.memory_disabled ? '' : ledgerRecap(ledger, taint)
        const checkPrompt = [
          `现在执行一次跟进「${timer.title}」。用户不在场，只读核查，不要提问。未达到通知条件时只回复 NO_REPLY。`,
          recap,
          timer.prompt,
        ].filter(Boolean).join('\n')
        const result = await responder.respond(
          turnId, checkPrompt,
          [], timer.memory_disabled ? null : { exchange: timer.origin_turn_id ?? turnId },
          tools, LIMITS.task, signal, u => {
            if (!valid()) return
            usage.record(u)
            if (!db.prepare(`UPDATE timers SET calls=calls+1,input_tokens=input_tokens+?,output_tokens=output_tokens+?,
              cache_tokens=cache_tokens+?,cache_read_tokens=cache_read_tokens+?,cache_write_tokens=cache_write_tokens+?
              WHERE id=? AND status='running' AND attempts=?`)
              .run(u.input, u.output, u.cache, u.cacheRead, u.cacheWrite, id, timer.attempts).changes)
              throw Error('跟进用量未提交')
          },
          undefined, undefined, true, false, undefined, timer.topic, { timer: true, secrets }, taint, undefined, session,
        )
        if (result.stopReason === 'deferred' && result.deferred) {
          suspendBackgroundDeferred(runtime, result.deferred, {
            ownerKind: 'timer',
            runId: session.id,
            topic: timer.topic,
            timerId: id,
            title: timer.title,
            memoryDisabled: Boolean(timer.memory_disabled),
            actionLink: timer.origin_turn_id,
            meta: { timerId: id, attempts: timer.attempts },
            memoryRevisions: result.memoryRevisions,
            renderedMemoryIds: result.renderedMemoryIds,
          }, taint, resumedWait)
          return true
        }
        if (result.stopReason !== 'stop') throw Error('模型没有完成跟进')
        text = result.text
      }
      const gate = evaluateQuietGate({
        runKind: timer.mode, onTime: Boolean(timer.on_time), noReply: isNoReplyToken(text),
        explicitDeclined: outcome.declined(), explicitNotify: Boolean(outcome.chosen() && !outcome.declined()), significance: outcome.chosen()?.significance,
        effectiveThreshold: notifications.preferences().quietThreshold,
      })
      // Anthropic #003: do not mistake a failed external source read for a quiet day.
      if (!gate.deliver && readToolError) throw Error('跟进外部来源读取失败')
      let silent = !gate.deliver
      if (!silent && !text.trim()) throw Error('模型没有给出跟进结果')
      if (!valid()) return false
      const now = Math.max(chatClock(), at)
      const known = secrets.forSettlement()
      const answer = secrets.redact(text)
      const question = secrets.redact(timer.title)
      const tainted = taint.taintedByExternal || Boolean(session.tainted)
      const chosen = outcome.chosen()
      const rawAnswerUrl = answer.match(/https?:\/\/[^\s)）>]+/)?.[0]
      const safeUrl = (u?: string) => {
        if (!u) return undefined
        try { return canonicalKey(u, true) } catch { return undefined }
      }
      const explicitUrl = safeUrl(chosen?.source_url)
      const fallbackUrl = safeUrl(rawAnswerUrl)
      const explicitEventKey = chosen?.event_key?.trim() || undefined
      const reportUrl = explicitUrl ?? fallbackUrl
      const reportKey = explicitUrl ?? explicitEventKey ?? fallbackUrl ?? chosen?.headline ?? answer.trim().slice(0, 200)
      const delivery = db.transaction((): MainDeliveryEvent | null => {
        if (!valid()) throw Error('跟进状态已改变')
        if (!silent && !timer.memory_disabled && timer.mode === 'check') {
          const inserted = ledger.claim(now, tainted, {
            key: reportKey,
            title: (chosen?.headline || question).slice(0, 70),
            ...(reportUrl ? { source_url: reportUrl } : {}),
          })
          if (!timer.on_time && inserted === 0) {
            gate.reason = 'duplicate_reported'
            silent = true
          }
        }
        // Re-check after dedupe: a run with external read failures must never settle as silent done.
        if (silent && readToolError) throw Error('跟进外部来源读取失败')
        if (!silent) {
          const t = usage.totals
          const result = db.prepare(`INSERT INTO turns(id,topic,kind,state,question,answer,created,
            memoryDisabled,tainted,prompt_tokens,completion_tokens,total_tokens,estimated_tokens,
            input_tokens,output_tokens,cache_read_tokens,cache_write_tokens)
            VALUES(?,?,'task','done',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(turnId, timer.topic, question, answer,
              now, timer.memory_disabled, Number(tainted), t.lastPrompt, t.lastCompletion, t.total,
              estimateTurnTokens({ question, answer }), t.input, t.output, t.cacheRead, t.cacheWrite)
          if (result.changes !== 1) throw Error('跟进结果未提交')
          db.prepare('UPDATE chat_topics SET updated=MAX(updated,?) WHERE id=?').run(now, timer.topic)
        }
        if (resumedWait) finishInTx(db, resumedWait, now)
        if (!db.prepare(`UPDATE timers SET status='done',finished_at=?,result_turn_id=?,last_error=NULL
          WHERE id=? AND status='running' AND attempts=?`).run(now, silent ? null : turnId, id, timer.attempts).changes)
          throw Error('跟进终态未提交')
        finishRunInTx(db, session, silent ? 'silent' : 'delivered', now,
          { turnId: silent ? undefined : turnId, text: answer, tainted, secrets: known,
            ...(silent ? { reason: gate.reason, significance: gate.significance, threshold: gate.threshold } : {}) })
        if (silent) return null
        enqueue(timer, question, answer, turnId, false, gate.significance)
        if (timer.topic !== MAIN_TOPIC_ID || timer.memory_disabled) return null
        const event = { topic: timer.topic, significance: gate.significance, timerId: id, turnId, question, answer, artifacts: [], at: now, onTime: Boolean(timer.on_time) }
        runtime.emitMainDeliveryInTx(event)
        return event
      }).immediate()
      if (delivery) runtime.emitMainDelivery(delivery)
      return true
    } catch {
      if (valid()) db.transaction(() => {
        if (valid()) {
          if (resumedWait) finishInTx(db, resumedWait, Math.max(chatClock(), at))
          failInTx(timer, Math.max(chatClock(), at), false)
        }
      }).immediate()
      return false
    } finally {
      active.delete(id)
    }
  }

  function recoverInterrupted(now: number, includeActive: boolean) {
    db.transaction(() => {
      for (const timer of db.prepare<[], Timer>("SELECT * FROM timers WHERE status='running'").all())
        if (
          (includeActive || !active.has(timer.id)) &&
          !db.prepare("SELECT 1 FROM deferred_calls WHERE timer_id=? AND status IN ('approved','rejected')").get(timer.id)
        )
          failInTx(timer, now, true)
    }).immediate()
  }

  const recoverTimers = singleFlight(async (now: number = chatClock()) => {
    if (!db.open || !runtime.accepting()) return
    recoverInterrupted(now, false)
    const due = db.prepare<[number], { id: string }>(
      "SELECT id FROM timers WHERE status='retry' AND retry_at<=? AND attempts<3 ORDER BY retry_at,rowid").all(now)
    for (const { id } of due) {
      if (!db.open || !runtime.accepting()) break
      const runId = db.transaction(claim).immediate(id, now, 'retry')
      if (runId) await runTimer(id, now, runId)
    }
  })

  function interruptTimers() {
    try {
      if (db.open) recoverInterrupted(chatClock(), true)
    } finally {
      for (const attempt of active.values()) attempt.controller.abort()
    }
  }

  async function resumeDeferredTimer(timerId: string, wait: Wait) {
    await runTimer(timerId, chatClock(), wait.run_id, wait)
  }

  return { claimTimerRun, runTimer, recoverTimers, interruptTimers, resumeDeferredTimer }
}
