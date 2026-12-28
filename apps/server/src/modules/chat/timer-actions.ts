import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { FollowupTimer, FollowupTimers, shortDateTime } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import { cancelTimerPointersInTx } from '../inbox/index.js'
import { assertSafeModelText } from '../../inference-guard.js'
import type { ChatRuntime } from './runtime.js'
import { approval, type TurnTaint } from './taint-lock.js'

const TimerArgs = z.strictObject({
  title: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(4000),
  mode: FollowupTimer.shape.mode.default('check'),
  fire_at: z.union([z.iso.datetime({ offset: true }).transform(Date.parse), z.number().int()]).nullish(),
  delay_minutes: z.number().positive().nullish(),
  timezone: FollowupTimer.shape.timezone.default('Asia/Shanghai'),
}).refine(p => (p.fire_at != null) !== (p.delay_minutes != null))
const live = "status IN ('pending','running','retry')"
const fields = `id,topic,title,mode,fire_at AS fireAt,timezone,status,memory_disabled AS memoryDisabled,
  on_time AS onTime,attempts,retry_at AS retryAt,result_turn_id AS resultTurnId`
type Parent = { topic: number; tainted: number; memoryDisabled: number; history_tainted: number }

export function openTimerActions(runtime: ChatRuntime) {
  const { db, chatClock, options } = runtime
  const active = new Map<string, { topic: number; controller: AbortController }>()
  const parent = db.prepare<[string, number], Parent>(`SELECT topic,tainted,memoryDisabled,history_tainted
    FROM turns t WHERE id=? AND kind='chat' AND state='writing' AND runPhase='running' AND stopped=0
    AND COALESCE((SELECT generation FROM turn_output WHERE turn_id=t.id),0)=?`)

  function listTimers() {
    return FollowupTimers.parse(db.prepare(`SELECT ${fields} FROM timers
      ORDER BY CASE WHEN ${live} THEN 0 ELSE 1 END,fire_at,created_at,rowid`).all())
  }

  function cancelInTx(id: string, now: number) {
    const result = db.prepare(`UPDATE timers SET status='cancelled',finished_at=? WHERE id=? AND ${live}`).run(now, id)
    if (!result.changes) {
      const row = db.prepare('SELECT status FROM timers WHERE id=?').pluck().get(id)
      if (!row) return 404
      if (row === 'cancelled') return 204
      if (row === 'done' || row === 'failed') return 409
      throw Error('取消跟进未提交')
    }
    cancelTimerPointersInTx(db, 'timer', id, now)
    return 204
  }

  function cancelTimer(id: string, now = chatClock()) {
    const status = db.transaction(cancelInTx).immediate(id, now)
    if (status === 204) active.get(id)?.controller.abort()
    return status
  }

  function cancelEditedTimersInTx(origin: string) {
    const ids = db.prepare(`SELECT id FROM timers WHERE origin_turn_id=? AND ${live}`).pluck().all(origin) as string[]
    for (const id of ids) cancelInTx(id, chatClock())
    return ids
  }

  function abortTimers(ids: string[]) {
    for (const id of ids) active.get(id)?.controller.abort()
  }

  const byGeneration = "origin_turn_id=? AND origin_generation=? AND status!='cancelled'"
  function existingEffect(origin: string, generation: number, index: number) {
    return db.prepare(`SELECT ${fields} FROM timers WHERE ${byGeneration} AND effect_index=?`).get(origin, generation, index)
  }
  function atTurnLimit(origin: string, generation: number, index: number) {
    return index >= 3 || !!db.prepare(`SELECT 1 FROM timers WHERE ${byGeneration} LIMIT 1 OFFSET 2`).get(origin, generation)
  }

  function abortTopicTimers(topic: number) {
    for (const attempt of active.values()) if (attempt.topic === topic) attempt.controller.abort()
  }

  function timerTools(origin: string, taint: TurnTaint, generation = 0): ConverseTool[] {

    function authorize() {
      const row = parent.get(origin, generation)
      if (!row || !runtime.accepting()) return '本轮对话已结束。'
      return row
    }
    const createFollowupTimer = db.transaction((args: Record<string, unknown>) => {
      const row = authorize()
      if (typeof row === 'string') return row
      const parsed = TimerArgs.safeParse(args)
      if (!parsed.success) return '请核对标题、内容和时间，仅提供带时区的 fire_at 或相对分钟数 delay_minutes。'
      const { title, prompt, mode, timezone, fire_at, delay_minutes } = parsed.data
      const existing = existingEffect(origin, generation, taint.timerEffectIndex)
      if (existing) return FollowupTimer.parse(existing)
      const now = chatClock()
      const fireAt = fire_at ?? now + Math.round(delay_minutes! * 60_000)
      const min = options.minTimerDelayMs ?? 60_000
      if (!Number.isSafeInteger(fireAt) || fireAt - now < min || fireAt - now > 365 * 86_400_000)
        return `请将跟进时间设在 ${min / 1000} 秒后至 365 天内。`
      if (atTurnLimit(origin, generation, taint.timerEffectIndex)) return '每条消息最多安排 3 个跟进。'
      if (db.prepare(`SELECT 1 FROM timers WHERE ${live} LIMIT 1 OFFSET 19`).get())
        return '已有 20 个跟进正在等待或执行，请先取消不需要的跟进。'
      assertSafeModelText(title + '\n' + prompt, runtime.forbiddenSecrets())
      if(taint.isPrivilegedLocked()) return approval(taint,{name:'set_followup_timer',title,prompt,mode,timezone,fireAt,
        index:taint.timerEffectIndex},'安排跟进 '+title,args)
      const value = db.prepare(`INSERT INTO timers(id,topic,origin_turn_id,origin_generation,effect_index,title,prompt,mode,
        fire_at,timezone,tainted,memory_disabled,on_time,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        RETURNING ${fields}`).get(randomUUID(), row.topic, origin, generation, taint.timerEffectIndex, title, prompt, mode,
          fireAt, timezone, row.tainted, row.memoryDisabled, Number(mode === 'remind'), now)
      return FollowupTimer.parse(value)
    })
    return [
      {
        name: 'set_followup_timer', label: '安排跟进',
        description: '仅按用户明确要求安排一次跟进。remind 到点原样提醒，check 到时只读核查，有必要时才通知。每轮最多 3 项，最远 365 天。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '简短标题' },
            prompt: { type: 'string', description: '提醒正文或独立可执行的核查指令与通知条件' },
            mode: { type: 'string', enum: ['remind', 'check'] },
            fire_at: { type: 'string', description: '含时区偏移的 ISO 8601 时间，与 delay_minutes 二选一' },
            delay_minutes: { type: 'number', description: '相对当前的分钟数，至少一分钟' },
            timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' },
          },
          required: ['title', 'prompt', 'mode'],
        },
        async execute(args, signal) {
          signal.throwIfAborted()
          const timer = createFollowupTimer.immediate(args)
          if (typeof timer === 'string' || 'text' in timer) return timer
          taint.timerEffectIndex++
          return `已登记「${timer.title}」，${shortDateTime(timer.fireAt, timer.timezone)}（${timer.timezone}），id=${timer.id}。`
        },
      },
      {
        name: 'list_timers', label: '查看跟进', description: '列出当前话题同一记忆模式下仍在等待或执行的跟进及其 id。',
        parameters: { type: 'object', properties: {} },
        async execute(_, signal) {
          signal.throwIfAborted()
          const row = parent.get(origin, generation)
          if (!row) return '本轮对话已结束。'
          const items = db.prepare<[number, number], { tainted: number }>(
            `SELECT ${fields},tainted FROM timers WHERE topic=? AND memory_disabled=? AND ${live} ORDER BY fire_at`)
            .all(row.topic, row.memoryDisabled)
          if (items.some(item => item.tainted)) {
            taint.mark('list_timers')
            db.prepare('UPDATE turns SET tainted=1 WHERE id=?').run(origin)
          }
          return JSON.stringify(FollowupTimers.parse(items))
        },
      },
      {
        name: 'cancel_timer', label: '取消跟进', description: '仅按用户明确要求，取消当前话题中 list_timers 返回的指定跟进。',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        async execute(args, signal) {
          signal.throwIfAborted()
          const id = z.uuid().safeParse(args.id)
          if (!id.success) return '请先用 list_timers 核对跟进编号。'
          const result = db.transaction(() => {
            const row = authorize()
            if (typeof row === 'string') return row
            if (!db.prepare('SELECT 1 FROM timers WHERE id=? AND topic=? AND memory_disabled=?')
              .get(id.data, row.topic, row.memoryDisabled)) return '当前话题未找到该跟进。'
            if(taint.isPrivilegedLocked()) return approval(taint,{name:'cancel_timer',id:id.data,
              target:db.prepare('SELECT * FROM timers WHERE id=?').get(id.data)},'取消跟进')
            return cancelInTx(id.data, chatClock())
          }).immediate()
          if (typeof result !== 'number') return result
          if (result !== 204) return '该跟进已结束。'
          active.get(id.data)?.controller.abort()
          return '已取消跟进。'
        },
      },
    ]
  }
  return { abortTimers, existingEffect, atTurnLimit, cancelInTx, timerTools, listTimers, cancelTimer, cancelEditedTimersInTx, abortTopicTimers, active }
}

export type TimerActions = ReturnType<typeof openTimerActions>
