import { openLedgers } from '../memory/index.js'
import { memoryRetrievalTools } from './memory-retrieval-tools.js'
import { createTurnTaint } from './taint-lock.js'
import { randomUUID } from 'node:crypto'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { z } from 'zod'
import { trackSecrets } from '../../inference-guard.js'
import { openNotifications } from '../notifications/index.js'
import { finishRunInTx, startTimerInTx, type SessionRun } from '../session-log/index.js'
import type { ConverseTool } from '../../adapters/pi/index.js'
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
  origin_turn_id: string | null; attempts: number; memory_disabled: number; tainted: number
  on_time: number; fire_at: number; status: string; retry_at: number
}

const decision = z.object({
  should_notify: z.boolean().optional(),
  worth_notifying: z.boolean().optional(),
  headline: z.string().max(200).optional(),
}).refine(d => (d.should_notify ?? d.worth_notifying) != null &&
  (d.should_notify == null || d.worth_notifying == null || d.should_notify === d.worth_notifying))

function notificationDecision() {
  let declined = false
  const tool: ConverseTool = {
    name: 'notify_user', label: '判断是否提醒',
    description: '跟进未达到通知条件时传 should_notify=false 或直接答 NO_REPLY。需要提醒时请在最终答复中写明结果。',
    acceptsDelivery: args => decision.safeParse(args).success,
    parameters: {
      type: 'object',
      properties: {
        should_notify: { type: 'boolean' }, worth_notifying: { type: 'boolean' }, headline: { type: 'string' },
      },
    },
    async execute(args) {
      const choice = decision.parse(args)
      declined ||= (choice.should_notify ?? choice.worth_notifying) === false
      return declined ? '本次保持静默。' : '已记录提醒决定。'
    },
  }
  return { tool, declined: () => declined }
}

export function openTimerRunner(runtime: ChatRuntime, responder: Responder, { active }: TimerActions) {
  const { db, options, chatClock, model } = runtime
  const get = db.prepare<[string], Timer>('SELECT * FROM timers WHERE id=?')
  const cap = options.dailyTimerRunCap ?? DEFAULT_DAILY_TIMER_RUN_CAP
  const notifications = openNotifications(db)
  const notify = options.notify ?? ((input: Parameters<typeof notifications.enqueue>[0]) => notifications.enqueue(input, chatClock()))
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

  function enqueue(timer: Timer, text: string, action: string | null, failed = false) {
    const privateMode = Boolean(timer.memory_disabled)
    notify({
      timerId: timer.id, topic: timer.topic, kind: 'timer',
      title: privateMode ? '无痕跟进' : timer.title,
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
    if (exhausted) enqueue(timer, '跟进连续三次未完成，请检查模型连接或重新安排。', timer.origin_turn_id, true)
  }

  async function runTimer(id: string, at: number, runId: string) {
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
      const ledger = openLedgers(db, { topic: timer.topic, timer: id, sourceRun: session.id }, secrets.refresh, chatClock)
      let silent = false
      if (timer.mode === 'check') {
        const outcome = notificationDecision()
        const tools = timerReadTools(options, taint)
        if (!timer.memory_disabled) tools.push(sessionSearchTool(runtime, turnId, timer.topic, taint, undefined, 'timer'))
        if (!timer.memory_disabled && runtime.memory) tools.push(...memoryRetrievalTools(runtime.memory, ledger,
          { exchange: timer.origin_turn_id ?? turnId }, taint, chatClock, 'timer'))
        tools.push(outcome.tool)
        const result = await responder.respond(
          turnId, `现在执行一次跟进「${timer.title}」。用户不在场，只读核查，不要提问。未达到通知条件时只回复 NO_REPLY。\n${timer.prompt}`,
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
        if (result.stopReason !== 'stop') throw Error('模型没有完成跟进')
        text = result.text
        silent = outcome.declined() || isNoReplyToken(text)
        if (!silent && !text.trim()) throw Error('模型没有给出跟进结果')
      }
      if (!valid()) return false
      const now = Math.max(chatClock(), at)
      const known = secrets.forSettlement()
      const answer = secrets.redact(text)
      const question = secrets.redact(timer.title)
      const tainted = taint.taintedByExternal || Boolean(session.tainted)
      const delivery = db.transaction((): MainDeliveryEvent | null => {
        if (!valid()) throw Error('跟进状态已改变')
        if (!silent) {
          if (!timer.memory_disabled && timer.mode === 'check') ledger.claim(now, tainted, { key: answer.trim().slice(0, 512), title: question.slice(0, 70) })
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
        if (!db.prepare(`UPDATE timers SET status='done',finished_at=?,result_turn_id=?,last_error=NULL
          WHERE id=? AND status='running' AND attempts=?`).run(now, silent ? null : turnId, id, timer.attempts).changes)
          throw Error('跟进终态未提交')
        finishRunInTx(db, session, silent ? 'silent' : 'delivered', now,
          { turnId: silent ? undefined : turnId, text: answer, tainted, secrets: known })
        if (silent) return null
        enqueue(timer, answer, turnId)
        if (timer.topic !== MAIN_TOPIC_ID || timer.memory_disabled) return null
        const event = { timerId: id, turnId, question, answer, artifacts: [], at: now, onTime: Boolean(timer.on_time) }
        runtime.emitMainDeliveryInTx(event)
        return event
      }).immediate()
      if (delivery) runtime.emitMainDelivery(delivery)
      return true
    } catch {
      if (valid()) db.transaction(() => {
        if (valid()) failInTx(timer, Math.max(chatClock(), at), false)
      }).immediate()
      return false
    } finally {
      active.delete(id)
    }
  }

  function recoverInterrupted(now: number, includeActive: boolean) {
    db.transaction(() => {
      for (const timer of db.prepare<[], Timer>("SELECT * FROM timers WHERE status='running'").all())
        if (includeActive || !active.has(timer.id)) failInTx(timer, now, true)
    }).immediate()
  }

  async function recoverTimers(now = chatClock()) {
    if (!db.open || !runtime.accepting()) return
    recoverInterrupted(now, false)
    const due = db.prepare<[number], { id: string }>(
      "SELECT id FROM timers WHERE status='retry' AND retry_at<=? AND attempts<3 ORDER BY retry_at,rowid").all(now)
    for (const { id } of due) {
      if (!db.open || !runtime.accepting()) break
      const runId = db.transaction(claim).immediate(id, now, 'retry')
      if (runId) await runTimer(id, now, runId)
    }
  }

  function interruptTimers() {
    try {
      if (db.open) recoverInterrupted(chatClock(), true)
    } finally {
      for (const attempt of active.values()) attempt.controller.abort()
    }
  }

  return { claimTimerRun, runTimer, recoverTimers, interruptTimers }
}
