import { RATEABLE, pendingReply, pendingRecovery, TURNS, type TurnRow, parseTurn } from './turn-projection.js'
import { advanceGenerationInTx, InboxWriteError, recordWebInTx } from '../inbox/index.js'
import { finishCurrentTurnInTx, recoverForegroundInTx } from '../session-log/index.js'
import { recoverDeferred } from '../deferred/index.js'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fetchPublicPage } from '../search/index.js'
import Database from 'better-sqlite3'
import { z } from 'zod'
import {
  Ask,
  ChatTopic,
  ChatTopics,
  DeliveryFeedback,
  MAIN_TOPIC_ID,
  Timeline,
  Turn,
  TurnSourceChannel,
  timelinePageSize,
  type CreateTopicInput,
  type SubmitClarification,
  type TimelineQuery,
  type TimelineSearch,
  type TimelineMatches,
} from '@aide/contracts'
import type { Account } from '../account/index.js'
import { redactClarificationCredentials, supersedeParentCard } from '../clarification/index.js'
import { syncTurnSearchIndex, timelineCandidates } from '../history/index.js'
import { type MemoryService } from '../memory/index.js'
import { MIN_EPISODIC_RELEVANCE, buildCoreProfileSnapshot, recallEpisodicContext } from './memory-context.js'
import {
  CHECKPOINT_FOOTER,
  DEFAULT_TAIL_TOKENS,
  DEFAULT_TOPIC_CONTEXT_TOKENS,
  MIN_RECENT_TURNS,
  PROMPT_CACHE_TTL_MS,
  estimateTextTokens,
  estimateTurnTokens,
  listTopicEpochs,
  parseCheckpointSections,
  readTopicCompactionState,
  resolveTopicContextBudget,
  type CompactionRunResult,
  type TopicCompactionState,
} from './compaction.js'
import { invalidateCompactionEpochsInTx, resetTopicArchiveInTx } from './checkpoint-state.js'
import { archivedImageMarker, recentContext } from './recent-context.js'
import { extractDurableMemories } from './memory-flush.js'
export {
  MIN_EPISODIC_RELEVANCE,
  buildCoreProfileSnapshot,
  extractDurableMemories,
  recallEpisodicContext,
  recentContext,
}

export {
  CHECKPOINT_FOOTER,
  DEFAULT_TAIL_TOKENS,
  DEFAULT_TOPIC_CONTEXT_TOKENS,
  MIN_RECENT_TURNS,
  PROMPT_CACHE_TTL_MS,
  archivedImageMarker,
  estimateTextTokens,
  estimateTurnTokens,
  parseCheckpointSections,
  type CompactionRunResult,
  type TopicCompactionState,
}

export { extractExactAnchors, type ExactAnchors } from './anchors.js'
export type { CheckpointAttempt } from './checkpoint-request.js'

import { createChatRuntime, type ChatOptions, type MainDeliveryEvent, type AskTurnOptions } from './runtime.js'
import { openResponder } from './response.js'
import { openWorkTools } from './tools.js'
import { openActionTools } from './action-tools.js'
import { openDelegationRunner } from './delegation-runner.js'
import { openSandboxRecovery, releaseSandboxOutputs } from './sandbox-settlement.js'
import { openTimerRunner } from './timer-runner.js'
export { DEFAULT_DAILY_TIMER_RUN_CAP } from './timer-runner.js'
import { openTurnRunner } from './turn-runner.js'
import { protectQuestion } from './history-secrets.js'
import { acceptChatReply, submitCard } from './clarification.js'
export { formatClarificationForChannel } from './clarification.js'
import type { NotificationService } from '../notifications/index.js'
export {
  DEFAULT_DAILY_BG_RUN_CAP,
  DEFAULT_DAILY_BG_CALL_CAP,
  type MainDeliveryEvent,
  type AskTurnOptions,
} from './runtime.js'
export { isNoReplyToken } from './delegation-runner.js'
export { formatMediaPointer } from './turn-runner.js'
export { wrapToolsWithSpillover } from './tool-loop-guard.js'
export {
  buildSystemPrompt,
  collectRuntimeCapabilities,
  resolveActiveTools,
  type RuntimeCapabilitySnapshot,
} from './capability-registry.js'

type ChatServices = ChatOptions & {
  db: Database.Database
  account: Pick<Account, 'model' | 'profile'>
  delegations: Parameters<typeof createChatRuntime>[2]
  notifications?: Pick<NotificationService, 'enqueue'>
  memory?: MemoryService
}

type NewQuestion = Omit<typeof Ask._output, 'id'>
type ChatSession = Chat & { ask(input: NewQuestion, options?: AskTurnOptions): Promise<typeof Turn._output> }
export function openChat(services: ChatServices): ChatSession
export function openChat(...args: Parameters<typeof createChatRuntime>): Chat
export function openChat(...args: [ChatServices] | Parameters<typeof createChatRuntime>): Chat {
  if (args.length !== 1) return assembleChat(createChatRuntime(...args))
  const { db, account, delegations, memory, notifications, ...options } = args[0]
  const chat = assembleChat(
    createChatRuntime(db, account.model, delegations, memory, () => account.profile(), {
      ...options,
      notify: options.notify ?? notifications?.enqueue,
      fetchPage:
        options.fetchPage ??
        ((url, signal, onNavigation) => fetchPublicPage(url, { signal, onNavigation, fixtureOrigin: process.env.AIDE_TEST_PAGE_ORIGIN })),
    }),
  )
  function ask(input: typeof Ask._output, opts?: AskTurnOptions): ReturnType<Chat['ask']>
  function ask(input: NewQuestion, opts?: AskTurnOptions): Promise<typeof Turn._output>
  function ask(input: NewQuestion | typeof Ask._output, opts?: AskTurnOptions) {
    if ('id' in input) return chat.ask(input, opts)
    return chat.askAndWait(Ask.parse({ ...input, id: randomUUID() }), opts).then(({ turn, status }) => {
      if (!turn) throw Error('消息未能写入，状态码 ' + status)
      return turn
    })
  }
  return { ...chat, ask }
}

function assembleChat(runtime: ReturnType<typeof createChatRuntime>) {
  const { db, options, model, chatClock, mainDeliveryListeners, answering, enqueueTopicTask, topicSlotReleases, turnCompletions } = runtime
  const responder = openResponder(runtime)
  const workTools = openWorkTools(runtime, responder)
  const { chatTools, backgroundMemoryTool, timers } = openActionTools(runtime, workTools)
  const timerRunner = openTimerRunner(runtime, responder, timers)
  const { claimScheduledRun, runDelegation, triggerDelegationNow, runDelegationNow, recoverDelegations, interruptDelegations, notifyExpired, controlTask, resumeDeferredRun } =
    openDelegationRunner(runtime, responder, workTools, backgroundMemoryTool, timers)
  const { deferred, produce, wakeClaims, compactingTopics, triggerTopicCompaction, updateTurnEstimate } =
    openTurnRunner(runtime, responder, chatTools, timers, controlTask)
  deferred.bindBackgroundHandlers({
    resumeTaskRun: resumeDeferredRun,
    resumeTimer: timerRunner.resumeDeferredTimer,
  })
  const expireTimer = setInterval(() => {
    if (db.open && runtime.accepting()) deferred.expire(chatClock())
  }, 60_000)
  expireTimer.unref?.()
  const recoverRunning = db.transaction(() => {
    for (const id of recoverForegroundInTx(db, chatClock())) updateTurnEstimate(id)
  })

  const deferredTopics = new Set<number>()
  const deferredTurns = new Set<string>()
  const awaitingReply = db.prepare(`SELECT 1 FROM event_inbox i WHERE i.turn_id=? AND ${pendingReply}`)

  // Reserve the FIFO slot first. A failed registration must neither publish the old
  // interruption nor let a successor read history before the new generation settles.
  async function recoverInSlot(id: string, signal: AbortSignal) {
    for (let ms = 25; db.open && !signal.aborted && runtime.accepting(); ms = Math.min(ms * 2, 1000)) {
      try {
        if (!awaitingReply.get(id)) return
        if (restart(id, undefined, true) === 202) return produce(id, signal)
      } catch {
        // The whole generation change rolled back. Retry only registration, never inference.
      }
      await delay(ms, undefined, { signal }).catch(() => {})
    }
  }

  function schedule(topic: number, id: string, recovering = false) {
    if (turnCompletions.has(id)) return
    if (deferredTopics.has(topic)) {
      deferredTurns.add(id)
      return
    }
    void enqueueTopicTask(topic, id, signal => recovering ? recoverInSlot(id, signal) : produce(id, signal)).catch(() => {
      // A failed database write can leave a durable admission for startup recovery.
      if (db.open) console.error('对话执行状态写入失败')
    })
  }

  function get(id: string) {
    const row = db.prepare<[string], TurnRow>(`${TURNS} WHERE u.id=?`).get(id)
    return row ? parseTurn(row) : undefined
  }

  async function waitForTurn(id: string) {
    const scheduled = turnCompletions.get('defer:' + get(id)?.deferred?.id) ?? turnCompletions.get(id)
    if (scheduled) {
      const stopped = await scheduled
      if (stopped) return stopped
    }
    return db.open ? get(id) : undefined
  }

  // Merge unfinished IM recoveries with never-started work before registering any successors.
  // No network or model operation runs in the SQLite scan.
  const pending = db.prepare<[], { id: string; topic: number; bound: number; state: string }>(`
    SELECT t.id,t.topic,t.state,i.turn_id IS NOT NULL AS bound
    FROM turns t LEFT JOIN event_inbox i ON i.turn_id=t.id AND ${pendingReply}
    WHERE t.kind='chat' AND t.stopped=0 AND
      ((t.state='writing' AND t.runPhase='queued') OR
       (t.state='interrupted' AND i.turn_id IS NOT NULL))
    ORDER BY t.admissionSeq,t.rowid`)
  function resumeQueued(resumeTimers = true) {
    if (!db.open || !runtime.accepting()) return
    wakeClaims()
    deferred.recover()
    const configured = Boolean(model.info().model)
    deferredTopics.clear()
    deferredTurns.clear()
    const inbox = runtime.inbox
    for (const { id, topic, state, bound } of pending.all()) {
      if (turnCompletions.has(id)) continue
      if (deferredTopics.has(topic) || !configured || (bound && (!inbox || inbox.access(id) === 'defer'))) {
        deferredTopics.add(topic)
        deferredTurns.add(id)
        continue
      }
      if (state === 'interrupted') inbox?.recover(id)
      else schedule(topic, id)
    }
    inbox?.wake()
    if (resumeTimers && configured) void timerRunner.recoverTimers().catch(() => console.error('跟进恢复失败'))
  }
  recoverRunning.immediate()
  resumeQueued(false)

  function restartOutput(id: string, preservePartial = false) {
    db.prepare(`UPDATE turns SET prompt_tokens=0,completion_tokens=0,total_tokens=0,
      input_tokens=0,output_tokens=0,cache_read_tokens=0,cache_write_tokens=0 WHERE id=?`).run(id)
    const reply = db.prepare(`SELECT t.id, t.state FROM turn_clarifications c JOIN turns t ON t.id=c.reply_turn_id
      LEFT JOIN turn_output o ON o.turn_id=c.parent_turn_id
      WHERE c.parent_turn_id=? AND c.parent_generation=COALESCE(o.generation,0)`).get(id) as
      { id: string; state: string } | undefined
    const changed = db.prepare(`INSERT INTO turn_output(turn_id,generation) VALUES(?,1)
      ON CONFLICT(turn_id) DO UPDATE SET generation=generation+1,seq=0,progress_json='[]',draft_json=NULL,
        partial=CASE WHEN ? THEN partial END`).run(id, Number(preservePartial))
    if (!changed.changes) throw Error('对话代次未更新')
    supersedeParentCard(db, id, chatClock())
    // The reply itself did not change, but its projected question just lost the previous card.
    if (reply && reply.state !== 'writing') {
      syncTurnSearchIndex(db, reply.id)
      options.retrieval?.invalidateSource('history', reply.id)
      updateTurnEstimate(reply.id)
    }
    options.retrieval?.invalidateSource('history', id)
  }

  const timeline = (topic?: number) =>
    Timeline.parse(
      (topic === undefined
        ? db.prepare<[], TurnRow>(`${TURNS} ORDER BY u.rowid`).all()
        : db.prepare<[number], TurnRow>(`${TURNS} WHERE u.topic=? ORDER BY u.rowid`).all(topic)
      ).map(parseTurn),
    )

  function listTopics() {
    const rows = db
      .prepare(
        `SELECT c.id, c.kind, COALESCE(NULLIF(c.title,''),'新话题') AS title, c.created,
            MAX(c.updated, COALESCE(MAX(t.created), 0)) AS updated,
            COUNT(t.id) AS turns
          FROM chat_topics c
          LEFT JOIN turns t ON t.topic = c.id
          GROUP BY c.id
          ORDER BY CASE WHEN c.kind = 'main' THEN 0 ELSE 1 END, updated DESC, c.id DESC`,
      )
      .all()
    return ChatTopics.parse(rows)
  }

  const createTopic = db.transaction((input?: string | typeof CreateTopicInput._output) => {
    const rawTitle = typeof input === 'string' ? input : input?.title
    const now = chatClock()
    const title = rawTitle?.trim() || '新话题'
    const info = db
      .prepare("INSERT INTO chat_topics(kind,title,created,updated) VALUES('thread',?,?,?)")
      .run(rawTitle?.trim() ?? '', now, now)
    const id = Number(info.lastInsertRowid)
    return ChatTopic.parse({
      id,
      kind: 'thread',
      title,
      created: now,
      updated: now,
      turns: 0,
    })
  })

  function renameTopic(id: number, title: string) {
    if (id === MAIN_TOPIC_ID) return 'forbidden' as const
    const now = chatClock()
    const changed = db
      .prepare("UPDATE chat_topics SET title=?,updated=? WHERE id=? AND kind='thread'")
      .run(title.trim(), now, id).changes
    if (!changed) return null
    return listTopics().find((t) => t.id === id) ?? null
  }

  function deleteTopic(id: number): 204 | 404 | 409 {
    if (id === MAIN_TOPIC_ID) return 409
    const exists = db.prepare("SELECT 1 FROM chat_topics WHERE id=? AND kind='thread'").get(id)
    if (!exists) return 404
    const hasDependentDelegation = db
      .prepare('SELECT 1 FROM delegations d JOIN turns t ON t.id=d.origin WHERE t.topic=? LIMIT 1')
      .get(id)
    if (hasDependentDelegation) return 409
    const writingIds = db.prepare("SELECT id FROM turns WHERE topic=?").pluck().all(id) as string[]
    const originals = db.transaction(() => {
      const pending = db.prepare(`SELECT DISTINCT f.value->>'attachmentId'
        FROM sandbox_completions c, json_each(c.payload,'$.outputs') f WHERE c.topic=?`).pluck().all(id) as string[]
      db.prepare('DELETE FROM turns WHERE topic=?').run(id)
      if (!db.prepare("DELETE FROM chat_topics WHERE id=? AND kind='thread'").run(id).changes)
        throw Error('话题删除未提交')
      return new Set(pending)
    }).immediate()
    deferred.collect()
    timers.abortTopicTimers(id)
    for (const turnId of writingIds) {
      deferred.release(turnId)
      answering.get(turnId)?.stop.abort()
      topicSlotReleases.get(turnId)?.()
    }
    releaseSandboxOutputs(runtime, originals)
    responder.evictTopicPrefix(id)
    return 204
  }

  const page = db.transaction(({ topic, start, around, limit = timelinePageSize }: typeof TimelineQuery._output) => {
    let activeTopic = topic ?? MAIN_TOPIC_ID
    let targetRowid: number | undefined
    if (around) {
      const found = db.prepare('SELECT rowid, topic FROM turns WHERE id=?').get(around) as
        | { rowid: number; topic: number }
        | undefined
      if (!found) return null
      targetRowid = found.rowid
      activeTopic = found.topic
    } else if (activeTopic !== MAIN_TOPIC_ID && !db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(activeTopic)) {
      return null
    }
    const total = db.prepare('SELECT COUNT(*) FROM turns WHERE topic=?').pluck().get(activeTopic) as number
    const latest = start === undefined && !around
    let offset = start ?? Math.max(0, total - timelinePageSize)
    const position = db.prepare('SELECT COUNT(*) FROM turns WHERE topic=? AND rowid < ?').pluck()
    if (targetRowid !== undefined) {
      offset = Math.max(0, Number(position.get(activeTopic, targetRowid)) - timelinePageSize / 2)
    }
    const ids = db
      .prepare('SELECT rowid FROM turns WHERE topic=? ORDER BY rowid LIMIT ? OFFSET ?')
      .pluck()
      .all(activeTopic, limit, offset) as number[]
    const indexes = new Map(ids.map((rowid, i) => [rowid, offset + i]))
    if (latest && offset > 0 && ids.length > 0) {
      const pinned = db
        .prepare(
          `SELECT rowid FROM turns u WHERE topic=? AND rowid < ? AND (state='writing' OR (${pendingRecovery}) OR
            id IN (SELECT turn_id FROM deferred_calls WHERE topic=u.topic AND status IN ('pending','approved','rejected')) OR
            id IN (SELECT parent_turn_id FROM turn_clarifications WHERE topic=u.topic AND status='pending'))
        UNION SELECT u.rowid FROM delegations d JOIN turns u ON u.id=d.origin WHERE u.topic=? AND u.rowid < ?`,
        )
        .pluck()
        .all(activeTopic, ids[0], activeTopic, ids[0]) as number[]
      for (const rowid of pinned) indexes.set(rowid, Number(position.get(activeTopic, rowid)))
    }
    const get = db.prepare<[number], TurnRow>(`${TURNS} WHERE u.rowid=?`)
    const prior = db.prepare('SELECT created FROM turns WHERE topic=? AND rowid < ? ORDER BY rowid DESC LIMIT 1').pluck()
    const DAY_GAP_MS = 6 * 3600_000
    const entries = [...indexes]
      .sort((a, b) => a[0] - b[0])
      .map(([rowid, index]) => {
        const turn = parseTurn(get.get(rowid)!)
        const prevCreated = prior.get(activeTopic, rowid) as number | undefined
        const topicStart =
          prevCreated === undefined || (turn.created > 0 && prevCreated > 0 && turn.created - prevCreated >= DAY_GAP_MS)
        return { index, topicStart, turn }
      })
    // Read the cursor in the same SQLite snapshot as the newest page.
    const chatVersion = latest ? Number(db.prepare('SELECT chat FROM progress').pluck().get()) : undefined
    return { topic: activeTopic, total, entries, chatVersion }
  })

  function searchTimeline({ term, skip }: typeof TimelineSearch._output) {
    const items: typeof TimelineMatches._output.items = []
    const needle = term.toLowerCase()
    function snippet(text: string) {
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) return text.slice(0, 64)
      const start = Math.max(0, at - 24)
      return (start ? '…' : '') + text.slice(start, at + term.length + 40)
    }
    let total = 0
    const rows = timelineCandidates(db, needle)
    for (const row of rows as Iterable<(typeof items)[number]>) {
      if (!(row.question + ' ' + row.answer).toLowerCase().includes(needle)) continue
      if (total++ < skip || items.length >= timelinePageSize) continue
      items.push({
        id: row.id,
        topic: row.topic,
        created: row.created,
        question: snippet(row.question),
        answer: snippet(row.answer),
      })
    }
    return { total, items }
  }

  function memoryTurnTimes() {
    return db
      .prepare(
        `SELECT id,created FROM turns WHERE id IN
      (SELECT sourceTurn FROM memories WHERE sourceTurn IS NOT NULL)`,
      )
      .all()
  }

  function deriveTopicTitle(rawQuestion: string): string {
    const stripped = rawQuestion.replace(/^\[附件视频：[^\n]+?\]\n?/i, '')
    const body = stripped
      .split('\n')
      .filter((line) => !line.startsWith('> ') && line !== '>')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!body) {
      const docMatch = /^\[附件(?:文档|视频)：([^\n]+?)（/i.exec(rawQuestion)
      return docMatch?.[1]?.slice(0, 32) || '新话题'
    }
    return body.length > 32 ? body.slice(0, 31).replace(/[\uD800-\uDBFF]$/, '') + '…' : body
  }

  function resolveTurnSourceChannel(turnOptions?: AskTurnOptions): TurnSourceChannel {
    if (turnOptions?.sourceChannel) return turnOptions.sourceChannel
    const parsed = TurnSourceChannel.safeParse(turnOptions?.channel)
    return parsed.success ? parsed.data : 'web'
  }

  function ask(input: typeof Ask._output, turnOptions?: AskTurnOptions): 202 | 204 | 404 | 409 | 422 | 503 {
    if (!runtime.accepting()) return 503
    // Older clients may have classified SVG uploads as vision inputs.
    const upload = input.image && options.attachments?.find(input.image.id)
    if (upload?.type === 'image/svg+xml') {
      const files = (input.files ?? []).filter(file => file.id !== upload.id)
      files.push({ id: upload.id, name: upload.name, mime: upload.type, size: upload.bytes, sha256: upload.digest })
      if (!Ask.shape.files.safeParse(files).success) return 422
      input = { ...input, image: undefined, files }
    }
    const guarded = protectQuestion(input, runtime.forbiddenSecrets())
    const targetTopic = guarded.topic ?? MAIN_TOPIC_ID
    const sourceChannel = resolveTurnSourceChannel(turnOptions)
    const image = guarded.image ? JSON.stringify(guarded.image) : null
    const files = JSON.stringify(guarded.files ?? [])
    const prior = db.prepare<[string], Pick<TurnRow, 'question' | 'memoryDisabled' | 'image' | 'files' | 'topic' | 'state'> &
      { inherited: number; runPhase: string }>(`SELECT question,memoryDisabled,image,files,topic,state,runPhase,
        EXISTS(SELECT 1 FROM turn_clarifications c JOIN turns p ON p.id=c.parent_turn_id
          WHERE c.reply_turn_id=t.id AND p.memoryDisabled=1) AS inherited
      FROM turns t WHERE id=?`).get(guarded.id)
    if (prior) {
      if (
        prior.question !== guarded.question ||
        prior.image !== image ||
        (prior.files ?? '[]') !== files ||
        prior.topic !== targetTopic ||
        Boolean(prior.memoryDisabled) !== Boolean(guarded.memoryDisabled || prior.inherited)
      )
        return 409
      if (prior.state === 'writing' && !turnCompletions.has(guarded.id)) {
        if (prior.runPhase !== 'queued') return 409
        resumeQueued()
      }
      return 204
    }
    const topicRow =
      targetTopic === MAIN_TOPIC_ID
        ? { id: MAIN_TOPIC_ID, title: '主对话' }
        : (db.prepare("SELECT id,title FROM chat_topics WHERE id=? AND kind='thread'").get(targetTopic) as
            | { id: number; title: string }
            | undefined)
    if (!topicRow) return 404
    if (!model.info().model) return 422
    if (sourceChannel === 'web' && targetTopic === MAIN_TOPIC_ID) runtime.inbox?.flushReadyImBeforeWeb()
    if (deferredTopics.has(targetTopic)) resumeQueued()
    const now = chatClock()
    db.transaction(() => {
      const hasPriorTurns =
        targetTopic !== MAIN_TOPIC_ID &&
        !topicRow.title &&
        Boolean(db.prepare('SELECT 1 FROM turns WHERE topic=? LIMIT 1').pluck().get(targetTopic))
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,memoryDisabled,created,image,files,sourceChannel) VALUES(?,?,'writing',?,?,?,?,?,?)",
      ).run(guarded.id, guarded.question, targetTopic, guarded.memoryDisabled ? 1 : 0, now, image, files, sourceChannel)
      if (!db.prepare('INSERT INTO turn_output(turn_id) VALUES(?)').run(guarded.id).changes)
        throw new InboxWriteError('对话代次未登记')
      const turn = acceptChatReply(db, targetTopic, guarded, now)
      if (targetTopic !== MAIN_TOPIC_ID && !topicRow.title && !hasPriorTurns) {
        const titleSeed =
          guarded.files?.[0] && !guarded.question.trim() ? guarded.files[0].name.slice(0, 32) : deriveTopicTitle(guarded.question)
        db.prepare('UPDATE chat_topics SET title=?,updated=? WHERE id=?').run(titleSeed, now, targetTopic)
      } else {
        db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(now, targetTopic)
      }
      runtime.recordAdmission(turn, turnOptions?.unattended)
      // Bind the inbox row in the same transaction that consumes a pending clarification.
      if (sourceChannel === 'web') recordWebInTx(db, turn.id, targetTopic, now)
      turnOptions?.onTurnInserted?.(guarded.id)
    }).immediate()
    schedule(targetTopic, guarded.id)
    return 202
  }

  function restart(id: string, edit?: string, recovering = false): 202 | 400 | 404 | 409 | 422 | 503 {
    if (!runtime.accepting()) return 503
    const row = db.prepare<[string], Pick<TurnRow, 'topic' | 'question' | 'state' | 'kind' | 'image' | 'files' | 'memoryDisabled'> &
      { reply: number; unattended: number }>(`SELECT topic,question,state,kind,image,files,memoryDisabled,unattended,
        EXISTS(SELECT 1 FROM turn_clarifications WHERE reply_turn_id=t.id) AS reply FROM turns t WHERE id=?`).get(id)
    if (!row) return edit === undefined ? 422 : 404
    const resuming=row.state==='writing' && edit!==undefined && deferred.active(id)
    if (row.kind !== 'chat' || (row.state === 'writing' && !resuming)) return 409
    if (!recovering && awaitingReply.get(id)) return 409
    const input = Ask.safeParse({
      id, topic: row.topic, memoryDisabled: Boolean(row.memoryDisabled),
      question: edit === undefined ? row.question : row.reply ? redactClarificationCredentials(edit) : edit,
      image: row.image ? JSON.parse(row.image) : undefined, files: JSON.parse(row.files),
    })
    if (!input.success) return edit === undefined ? 422 : 400
    if (!model.info().model) return 422
    const guarded = protectQuestion(input.data, runtime.forbiddenSecrets())
    const preserve = edit === undefined && row.state === 'interrupted' && row.image !== null
    let cancelledIds: string[] = []
    const updated = db.transaction(() => {
      if (recovering && !advanceGenerationInTx(db, id)) return false
      const result = db.prepare(`UPDATE turns SET question=@question, state='writing',
          answer=CASE WHEN @preserve THEN answer ELSE '' END, activity='[]', artifacts='[]',
          tainted=CASE WHEN @preserve AND answer!='' THEN tainted ELSE 0 END,
          history_tainted=CASE WHEN @preserve AND answer!='' THEN history_tainted ELSE 0 END,
          tool_trace='[]', stopped=0, failure=NULL, memories=NULL
        WHERE id=@id AND kind='chat' AND (state IN ('done','interrupted') OR @resuming=1)`)
        .run({ question: guarded.question, preserve: Number(preserve), id,resuming:Number(Boolean(resuming)) })
      if (!result.changes) {
        if (recovering) throw Error('通道恢复代次未提交')
        return false
      }
      deferred.cancel(id)
      // An edited IM prompt cleared its unsent approval. Bind the batch to the new answer.
      if (edit !== undefined && !recovering) advanceGenerationInTx(db, id)
      restartOutput(id, preserve)
      if (edit !== undefined && !recovering) {
        const editedGen = Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(id) ?? 0)
        const textSha256 = createHash('sha256').update(guarded.question).digest('hex')
        if (
          db.prepare(
            `INSERT INTO session_events(topic,run_id,turn_id,generation,kind,payload_json,tainted,created_at)
             VALUES(?,NULL,?,?,'system_notice',?,0,?)`,
          ).run(row.topic, id, editedGen, JSON.stringify({ event: 'turn_edited', textSha256 }), chatClock()).changes !== 1
        ) {
          throw Error('编辑时间记录未提交')
        }
      }
      runtime.recordAdmission(guarded, Boolean(row.unattended), recovering)
      if (edit === undefined) {
        // A replay of unchanged input inherits its committed effects, including absolute fire times.
        db.prepare(`UPDATE timers SET origin_generation=origin_generation+1 WHERE origin_turn_id=?
          AND origin_generation=(SELECT generation-1 FROM turn_output WHERE turn_id=?) AND status!='cancelled'`).run(id, id)
      } else {
        cancelledIds = timers.cancelEditedTimersInTx(id)
        db.prepare('DELETE FROM turn_effect_receipts WHERE turnId=?').run(id)
        // Fence late timeline snapshots carrying the old selection without changing its stored provenance.
        db.prepare(`UPDATE turn_output SET seq=seq+1 WHERE (turn_id,generation) IN (
          SELECT parent_turn_id,parent_generation FROM turn_clarifications WHERE reply_turn_id=?)`).run(id)
      }
      db.prepare('UPDATE turns SET embedding=NULL,embeddingModel=NULL,embeddingRev=0 WHERE id=?').run(id)
      db.prepare('UPDATE chat_topics SET anchor_turn_id=NULL,anchor_prompt_tokens=0 WHERE anchor_turn_id=?').run(id)
      const archived = db.prepare(`SELECT 1 FROM turns t JOIN chat_topics c ON c.id=t.topic
        WHERE t.id=? AND (t.compacted=1 OR t.rowid<=c.compacted_through_rowid)`).get(id)
      if (archived) {
        invalidateCompactionEpochsInTx(db, row.topic, chatClock())
        db.prepare('UPDATE turns SET compacted=1 WHERE id=?').run(id)
        db.prepare('UPDATE turns SET compacted=0 WHERE topic=? AND id!=? AND compacted!=0').run(row.topic, id)
        db.prepare(`UPDATE chat_topics SET compacted_through_rowid=0,checkpoint_summary='',checkpoint_anchors='[]',
          anchor_turn_id=NULL,anchor_prompt_tokens=0 WHERE id=?`).run(row.topic)
      }
      return true
    }).immediate()
    if (!updated) return 409
    timers.abortTimers(cancelledIds)
    if(resuming) answering.get(id)?.stop.abort()
    deferred.release(id)
    if (!recovering) schedule(row.topic, id)
    return 202
  }

  function stop(id: string) {
    const changed = db
      .transaction(() => {
        const archived = db
          .prepare(
            `SELECT t.topic FROM turns t JOIN chat_topics c ON c.id=t.topic
             WHERE t.id=? AND (t.compacted=1 OR t.compaction_epoch_id IS NOT NULL OR t.rowid<=c.compacted_through_rowid)`,
          )
          .get(id) as { topic: number } | undefined
        const count = db
          .prepare(`UPDATE turns AS u SET state='interrupted',runPhase='settled',stopped=1,compacted=0
            WHERE id=? AND kind='chat' AND (state='writing' OR (${pendingRecovery}) OR EXISTS(SELECT 1 FROM deferred_calls WHERE turn_id=u.id AND status IN ('pending','approved','rejected')))`)
          .run(id).changes
        if (count) {
          if (archived) resetTopicArchiveInTx(db, archived.topic, chatClock())
          deferred.cancel(id)
          supersedeParentCard(db, id, chatClock())
          updateTurnEstimate(id)
          finishCurrentTurnInTx(db, id, 'cancelled', chatClock())
          runtime.inbox?.enqueueReplyInTx(id)
        }
        return count
      })
      .immediate()
    if (!changed) return 409
    deferred.release(id)
    const controller = answering.get(id)?.stop
    topicSlotReleases.get(id)?.(get(id))
    controller?.abort()
    if (deferredTurns.has(id)) resumeQueued()
    return 202
  }

  return {
    ...timerRunner,
    listTimers: timers.listTimers,
    cancelTimer: timers.cancelTimer,
    claimScheduledRun,
    runDelegation,
    triggerDelegationNow,
    runDelegationNow,
    onMainDeliveryInTx: runtime.onMainDeliveryInTx,
    onHealthAlertInTx: runtime.onHealthAlertInTx,
    onMainDelivery(listener: (delivery: MainDeliveryEvent) => void | Promise<void>) {
      mainDeliveryListeners.add(listener)
      return () => {
        mainDeliveryListeners.delete(listener)
      }
    },
    recoverDelegations,
    recoverSandboxCompletions: openSandboxRecovery(runtime),
    notifyExpired,
    controlTask,
    stop,
    get,
    ask,
    waitForTurn,
    resolveDeferredCall:deferred.resolve, correlateDeferred:deferred.correlate,
    listPendingDeferred: deferred.listPending,
    expireDeferredCalls: deferred.expire,
    resumeQueued,
    bindInbox: runtime.bindInbox,
    modelConfigured: () => Boolean(model.info().model),
    awaitingConfiguration: (id: string) => deferredTurns.has(id),
    accepting: runtime.accepting,
    beginShutdown: runtime.beginShutdown,
    async shutdown(timeoutMs?: number) {
      clearInterval(expireTimer)
      runtime.beginShutdown()
      timerRunner.interruptTimers()
      if (db.open) interruptDelegations()
      await deferred.drainBackground(timeoutMs)
      await runtime.shutdown(timeoutMs, () => { if (db.open) recoverRunning.immediate() })
      if (db.open) db.transaction(() => recoverDeferred(db)).immediate()
    },
    waitForOutput: responder.waitForOutput,
    submitClarification(parentId: string, payload: SubmitClarification) {
      if (!runtime.accepting()) return 503 as const
      if (db.prepare('SELECT 1 FROM turns WHERE id=? AND topic=?').get(parentId, MAIN_TOPIC_ID))
        runtime.inbox?.flushReadyImBeforeWeb()
      const input = submitCard(runtime, parentId, payload)
      if (typeof input === 'number') return input
      schedule(input.topic!, input.id)
      return 202 as const
    },
    timeline,
    listTopics,
    createTopic: (input?: string | typeof CreateTopicInput._output) => createTopic.immediate(input),
    renameTopic,
    deleteTopic,
    page: (query: typeof TimelineQuery._output) => page(query),
    searchTimeline,
    memoryTurnTimes,
    topicStatus(topic = MAIN_TOPIC_ID) {
      return readTopicCompactionState(db, topic, resolveTopicContextBudget(options.compactionBudget))
    },
    topicEpochs(topic = MAIN_TOPIC_ID) {
      const status = readTopicCompactionState(db, topic, resolveTopicContextBudget(options.compactionBudget))
      if (!status) return null
      return {
        topic: status.topicId,
        compactionCount: status.compactionCount,
        estimatedTokens: status.estimatedTokens,
        budgetTokens: status.budgetTokens,
        activeTurns: status.activeTurns,
        compactedTurns: status.compactedTurns,
        epochs: listTopicEpochs(db, topic),
      }
    },
    prefixCacheSize: () => responder.cachedTopicPrefixCount(),
    async waitForCompaction(topic?: number) {
      if (topic !== undefined) {
        await (compactingTopics.get(topic) ?? Promise.resolve(null))
        return
      }
      await Promise.all([...compactingTopics.values()])
    },
    compactTopic(topic = MAIN_TOPIC_ID, focusHint?: string, memoryDisabled?: boolean) {
      return triggerTopicCompaction(topic, { ...(focusHint ? { focusHint } : {}), ...(memoryDisabled ? { memoryDisabled: true } : {}) })
    },
    compactTopicStrict(topic = MAIN_TOPIC_ID, focusHint?: string, memoryDisabled?: boolean) {
      return triggerTopicCompaction(topic, { ...(focusHint ? { focusHint } : {}), ...(memoryDisabled ? { memoryDisabled: true } : {}), propagateError: true })
    },
    /** 用户评价一次后台交付，null 清除评价；只有还会再执行的委托的成功交付可以评价。 */
    rateDelivery(id: string, feedback: z.infer<typeof DeliveryFeedback> | null) {
      const changed = db
        .prepare(`UPDATE task_runs SET rating=?,note=? WHERE turn=? AND state='succeeded' AND delegation IN (${RATEABLE})`)
        .run(feedback?.rating ?? null, feedback?.note ?? '', id).changes
      return changed ? 204 : 409
    },
    async retryAndWait(id: string) {
      const current = get(id)
      if (!current) return { status: 404, turn: undefined }
      if (current.state === 'interrupted') {
        if (!current.stopped && awaitingReply.get(id)) {
          if (!runtime.accepting()) return { status: 503 as const, turn: undefined }
          schedule(current.topic, id, true)
        } else {
          const status = restart(id)
          if (status !== 202) return { status, turn: undefined }
        }
      }
      const turn = await waitForTurn(id)
      return { status: 200, turn }
    },
    retry: (id: string) => restart(id),
    edit: (id: string, question: string) => restart(id, question),
    async askAndWait(input: typeof Ask._output, turnOptions?: AskTurnOptions) {
      const status = ask(input, turnOptions)
      if (status !== 202 && status !== 204) return { status, turn: undefined }
      const turn = await waitForTurn(input.id)
      if (turn?.state === 'writing') return { status: 503 as const, turn: undefined }
      return { status: status === 202 ? 200 as const : status, turn }
    },
  }
}
export type Chat = ReturnType<typeof assembleChat>
