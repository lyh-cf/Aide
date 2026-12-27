import { randomUUID } from 'node:crypto'
import { fetchPublicPage } from '../search/index.js'
import Database from 'better-sqlite3'
import { z } from 'zod'
import {
  Ask,
  ChatTopic,
  ChatTopics,
  DeliveryFeedback,
  MAIN_TOPIC_ID,
  MediaRef,
  Timeline,
  Turn,
  TurnSourceChannel,
  timelinePageSize,
  type ClarificationStatus,
  type CreateTopicInput,
  type SubmitClarification,
  type TimelineQuery,
  type TimelineSearch,
  type TimelineMatches,
} from '@aide/contracts'
import type { Account } from '../account/index.js'
import { displayedSelection, recoverUnsettledTurns, redactClarificationCredentials, supersedeParentCard } from '../clarification/index.js'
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
  parseCheckpointSections,
  readTopicCompactionState,
  resolveTopicContextBudget,
  type CompactionRunResult,
  type TopicCompactionState,
} from './compaction.js'
import { archivedImageMarker, recentContext } from './recent-context.js'
import { extractDurableMemories } from './memory-flush.js'
import { historyPermission } from './tool-guardrails.js'
export {
  MIN_EPISODIC_RELEVANCE,
  buildCoreProfileSnapshot,
  extractDurableMemories,
  historyPermission,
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
import { openTurnRunner } from './turn-runner.js'
import { protectQuestion, type GuardedAsk } from './history-secrets.js'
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
export { wrapToolsWithSpillover } from './tool-guardrails.js'
export {
  buildSystemPrompt,
  collectRuntimeCapabilities,
  resolveActiveTools,
  type RuntimeCapabilitySnapshot,
} from './capability-registry.js'

const RATEABLE = `SELECT d.id FROM delegations d JOIN schedules s ON s.delegation=d.id
  WHERE d.state IN ('Active','Paused') AND s.status IN ('active','paused')`
// 每轮对话连同它作为后台交付的评价
const TURNS = `SELECT u.id, u.topic, u.kind, u.question, u.answer, u.state, u.memoryDisabled, u.created,
    u.activity, u.stopped, u.failure, u.memories, u.image, u.files, u.artifacts, u.tainted, u.sourceChannel,
    r.id IS NOT NULL AS rateable, r.rating, r.note,
    o.generation, o.seq, o.progress_json, o.draft_json, o.partial,
    c.id AS clarification_id, c.status AS clarification_status, c.intro, c.questions_json, c.selection_json, c.reply_turn_id,
    rep.question AS reply_question
  FROM turns u
  LEFT JOIN turn_output o ON o.turn_id=u.id
  LEFT JOIN turn_clarifications c ON c.parent_turn_id=u.id AND c.parent_generation=COALESCE(o.generation,0)
  LEFT JOIN turns rep ON rep.id=c.reply_turn_id
  LEFT JOIN task_runs r ON r.turn=u.id AND r.state='succeeded' AND r.delegation IN (${RATEABLE})`

interface TurnRow extends Pick<typeof Turn._output, 'id' | 'topic' | 'kind' | 'question' | 'answer' | 'state' | 'created' | 'sourceChannel'> {
  memoryDisabled: number
  activity: string
  stopped: number
  failure: string | null
  memories: string | null
  image: string | null
  files: string
  artifacts: string
  tainted: number
  rateable: number
  rating: typeof DeliveryFeedback._output['rating'] | null
  note: string | null
  generation: number | null
  seq: number | null
  progress_json: string | null
  draft_json: string | null
  partial: string | null
  clarification_id: string | null
  clarification_status: ClarificationStatus | null
  intro: string | null
  questions_json: string | null
  selection_json: string | null
  reply_turn_id: string | null
  reply_question: string | null
}

function parseClarification(row: TurnRow) {
  if (!row.clarification_id) return null
  if (row.questions_json === null || row.clarification_status === null) throw Error('澄清卡记录不完整')
  const questions = JSON.parse(row.questions_json)
  return {
    id: row.clarification_id,
    intro: row.intro ?? '',
    questions,
    ...displayedSelection(row.clarification_status, questions, JSON.parse(row.selection_json ?? '[]'), row.reply_question),
    replyTurnId: row.reply_turn_id,
  }
}

function parseTurn(row: TurnRow) {
  const delivery = row.rateable ? { feedback: row.rating ? { rating: row.rating, note: row.note } : null } : null
  return Turn.parse({
    ...row,
    image: row.image ? JSON.parse(row.image) : undefined,
    files: row.files ? JSON.parse(row.files) : [],
    artifacts: row.artifacts ? JSON.parse(row.artifacts) : [],
    generation: row.generation ?? 0,
    seq: row.seq ?? 0,
    progress: row.progress_json ?? [],
    draft: row.draft_json ?? null,
    partial: row.partial ?? null,
    clarification: parseClarification(row),
    delivery,
  })
}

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
  const { db, options, model, chatClock, mainDeliveryListeners, answering, enqueueTopicTask, topicSlotReleases } = runtime
  const responder = openResponder(runtime)
  const workTools = openWorkTools(runtime, responder)
  const { chatTools, backgroundMemoryTool } = openActionTools(runtime, workTools)
  const { claimScheduledRun, runDelegation, triggerDelegationNow, runDelegationNow, recoverDelegations, notifyExpired, controlTask } =
    openDelegationRunner(runtime, responder, workTools, backgroundMemoryTool)
  const { produce, compactingTopics, triggerTopicCompaction, updateTurnEstimate } =
    openTurnRunner(runtime, responder, chatTools, controlTask)
  db.transaction(() => {
    for (const id of recoverUnsettledTurns(db)) updateTurnEstimate(id)
  }).immediate()

  function restartOutput(id: string, preservePartial = false) {
    db.prepare(`UPDATE turns SET prompt_tokens=0,completion_tokens=0,total_tokens=0,
      input_tokens=0,output_tokens=0,cache_read_tokens=0,cache_write_tokens=0 WHERE id=?`).run(id)
    const reply = db.prepare(`SELECT t.id, t.state FROM turn_clarifications c JOIN turns t ON t.id=c.reply_turn_id
      LEFT JOIN turn_output o ON o.turn_id=c.parent_turn_id
      WHERE c.parent_turn_id=? AND c.parent_generation=COALESCE(o.generation,0)`).get(id) as
      { id: string; state: string } | undefined
    db.prepare(`INSERT INTO turn_output(turn_id,generation) VALUES(?,1)
      ON CONFLICT(turn_id) DO UPDATE SET generation=generation+1,seq=0,progress_json='[]',draft_json=NULL,
        partial=CASE WHEN ? THEN partial END`).run(id, Number(preservePartial))
    supersedeParentCard(db, id, chatClock())
    // The reply itself did not change, but its projected question just lost the previous card.
    if (reply && reply.state !== 'writing') {
      syncTurnSearchIndex(db, reply.id)
      updateTurnEstimate(reply.id)
    }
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
    const writingIds = db.prepare("SELECT id FROM turns WHERE topic=? AND state='writing'").pluck().all(id) as string[]
    for (const turnId of writingIds) answering.get(turnId)?.stop.abort()
    const originals = db.transaction(() => {
      const pending = db.prepare(`SELECT DISTINCT f.value->>'attachmentId'
        FROM sandbox_completions c, json_each(c.payload,'$.outputs') f WHERE c.topic=?`).pluck().all(id) as string[]
      db.prepare('DELETE FROM turns WHERE topic=?').run(id)
      db.prepare("DELETE FROM chat_topics WHERE id=? AND kind='thread'").run(id)
      return new Set(pending)
    }).immediate()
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
          `SELECT rowid FROM turns WHERE topic=? AND rowid < ? AND (state='writing' OR
            id IN (SELECT parent_turn_id FROM turn_clarifications WHERE topic=turns.topic AND status='pending'))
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
    return { topic: activeTopic, total, entries }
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

  function admitTurn(
    input: GuardedAsk,
    turnOptions?: AskTurnOptions,
  ): { status: 204 | 404 | 409 | 422 } |
     { status: 202; input: GuardedAsk; targetTopic: number; sourceChannel: TurnSourceChannel } {
    // Older clients may have classified SVG uploads as vision inputs.
    const upload = input.image && options.attachments?.find(input.image.id)
    if (upload?.type === 'image/svg+xml') {
      const files = (input.files ?? []).filter(file => file.id !== upload.id)
      files.push({ id: upload.id, name: upload.name, mime: upload.type, size: upload.bytes, sha256: upload.digest })
      if (!Ask.shape.files.safeParse(files).success) return { status: 422 }
      input = { ...input, image: undefined, files }
    }
    input = protectQuestion(input, runtime.forbiddenSecrets())
    const targetTopic = input.topic ?? MAIN_TOPIC_ID
    const sourceChannel = resolveTurnSourceChannel(turnOptions)
    const image = input.image ? JSON.stringify(input.image) : null
    const files = JSON.stringify(input.files ?? [])
    const prior = db.prepare(`SELECT question,memoryDisabled,image,files,topic,
        EXISTS(SELECT 1 FROM turn_clarifications c JOIN turns p ON p.id=c.parent_turn_id
          WHERE c.reply_turn_id=t.id AND p.memoryDisabled=1) AS inherited
      FROM turns t WHERE id=?`).get(input.id) as
      | { question: string; memoryDisabled: number; inherited: number; image: string | null; files: string | null; topic: number }
      | undefined
    if (prior) {
      if (
        prior.question !== input.question ||
        prior.image !== image ||
        (prior.files ?? '[]') !== files ||
        prior.topic !== targetTopic ||
        Boolean(prior.memoryDisabled) !== Boolean(input.memoryDisabled || prior.inherited)
      )
        return { status: 409 }
      return { status: 204 }
    }
    const topicRow =
      targetTopic === MAIN_TOPIC_ID
        ? { id: MAIN_TOPIC_ID, title: '主对话' }
        : (db.prepare("SELECT id,title FROM chat_topics WHERE id=? AND kind='thread'").get(targetTopic) as
            | { id: number; title: string }
            | undefined)
    if (!topicRow) return { status: 404 }
    if (!model.info().model) return { status: 422 }
    const now = chatClock()
    const accepted = db.transaction(() => {
      const hasPriorTurns =
        targetTopic !== MAIN_TOPIC_ID &&
        !topicRow.title &&
        Boolean(db.prepare('SELECT 1 FROM turns WHERE topic=? LIMIT 1').pluck().get(targetTopic))
      db.prepare(
        "INSERT INTO turns(id,question,state,topic,memoryDisabled,created,image,files,sourceChannel) VALUES(?,?,'writing',?,?,?,?,?,?)",
      ).run(input.id, input.question, targetTopic, input.memoryDisabled ? 1 : 0, now, image, files, sourceChannel)
      db.prepare('INSERT INTO turn_output(turn_id) VALUES(?)').run(input.id)
      const turn = acceptChatReply(db, targetTopic, input, now)
      if (targetTopic !== MAIN_TOPIC_ID && !topicRow.title && !hasPriorTurns) {
        const titleSeed =
          input.files?.[0] && !input.question.trim() ? input.files[0].name.slice(0, 32) : deriveTopicTitle(input.question)
        db.prepare('UPDATE chat_topics SET title=?,updated=? WHERE id=?').run(titleSeed, now, targetTopic)
      } else {
        db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(now, targetTopic)
      }
      // Bind the inbox row in the same transaction that consumes a pending clarification.
      turnOptions?.onTurnInserted?.(input.id)
      return turn
    }).immediate()
    return { status: 202, targetTopic, sourceChannel, input: accepted }
  }

  function stop(id: string) {
    const changed = db
      .transaction(() => {
        const count = db
          .prepare("UPDATE turns SET state='interrupted',stopped=1,compacted=0 WHERE id=? AND state='writing' AND kind='chat'")
          .run(id).changes
        if (count) {
          supersedeParentCard(db, id, chatClock())
          updateTurnEstimate(id)
        }
        return count
      })
      .immediate()
    if (!changed) return 409
    answering.get(id)?.stop.abort()
    topicSlotReleases.get(id)?.()
    return 202
  }

  return {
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
    waitForOutput: responder.waitForOutput,
    submitClarification(parentId: string, payload: SubmitClarification) {
      const input = submitCard(runtime, parentId, payload)
      if (typeof input === 'number') return input
      void enqueueTopicTask(input.topic!, input.id, () => produce(input))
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
    prefixCacheSize: () => responder.cachedTopicPrefixCount(),
    async waitForCompaction(topic?: number) {
      if (topic !== undefined) {
        await (compactingTopics.get(topic) ?? Promise.resolve(null))
        return
      }
      await Promise.all([...compactingTopics.values()])
    },
    compactTopic(topic = MAIN_TOPIC_ID) {
      return triggerTopicCompaction(topic)
    },
    get(id: string) {
      const row = db.prepare<[string], TurnRow>(`${TURNS} WHERE u.id=?`).get(id)
      return row ? parseTurn(row) : undefined
    },

    /** 用户评价一次后台交付，null 清除评价；只有还会再执行的委托的成功交付可以评价。 */
    rateDelivery(id: string, feedback: z.infer<typeof DeliveryFeedback> | null) {
      const changed = db
        .prepare(`UPDATE task_runs SET rating=?,note=? WHERE turn=? AND state='succeeded' AND delegation IN (${RATEABLE})`)
        .run(feedback?.rating ?? null, feedback?.note ?? '', id).changes
      return changed ? 204 : 409
    },
    async retryAndWait(id: string) {
      const current = this.get(id)
      if (!current) return { status: 404, turn: undefined }
      if (current.state === 'interrupted') {
        const status = this.retry(id)
        if (status !== 202) return { status, turn: undefined }
      }
      // Queue the read behind the retry (or an existing writer) without replacing its stop handle.
      const turn = await enqueueTopicTask(current.topic, null, async () => this.get(id))
      return { status: 200, turn }
    },
    retry(id: string) {
      const row = db.prepare('SELECT * FROM turns WHERE id=?').get(id) as
        | {
            id: string
            topic: number
            sourceChannel?: string
            question: string
            state: string
            memoryDisabled: number
            kind: string
            image: string | null
            files: string | null
          }
        | undefined
      if (row && row.kind !== 'chat') return 409
      const parsedFiles = row?.files ? (JSON.parse(row.files) as MediaRef[]) : []
      const input = row
        ? Ask.safeParse({
            id: row.id,
            topic: row.topic,
            question: row.question,
            image: row.image ? JSON.parse(row.image) : undefined,
            ...(parsedFiles.length ? { files: parsedFiles } : {}),
            memoryDisabled: row.memoryDisabled === 1,
          })
        : null
      if (!input?.success || !model.info().model) return 422
      const guarded = protectQuestion(input.data, runtime.forbiddenSecrets())
      const targetTopic = row?.topic ?? MAIN_TOPIC_ID
      const invalidateCheckpoint = (topicId: number, turnId: string) => {
        db.prepare('UPDATE chat_topics SET anchor_turn_id = NULL, anchor_prompt_tokens = 0 WHERE anchor_turn_id = ?').run(
          turnId,
        )
        const turnMeta = db.prepare('SELECT rowid, compacted FROM turns WHERE id=?').get(turnId) as
          | { rowid: number; compacted: number }
          | undefined
        const compactedThrough =
          (db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id=?').pluck().get(topicId) as
            | number
            | undefined) ?? 0
        if (turnMeta && (turnMeta.compacted === 1 || (compactedThrough > 0 && turnMeta.rowid <= compactedThrough))) {
          db.prepare('UPDATE turns SET compacted = 1 WHERE id = ?').run(turnId)
          db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND id != ? AND compacted != 0').run(topicId, turnId)
          db.prepare(
            `UPDATE chat_topics
             SET compacted_through_rowid = 0,
                 checkpoint_summary = '',
                 checkpoint_anchors = '[]',
                 anchor_turn_id = NULL,
                 anchor_prompt_tokens = 0
             WHERE id = ?`,
          ).run(topicId)
        }
      }
      const updated = db
        .transaction(() => {
          const count = db
            .prepare(
              "UPDATE turns SET question=?,state='writing',answer=CASE WHEN state='done' OR image IS NULL THEN '' ELSE answer END,activity='[]',artifacts='[]',tainted=CASE WHEN state='done' OR image IS NULL OR answer='' THEN 0 ELSE tainted END,history_tainted=CASE WHEN state='done' OR image IS NULL OR answer='' THEN 0 ELSE history_tainted END,tool_trace='[]',stopped=0,failure=NULL,memories=NULL WHERE id=? AND kind='chat' AND state IN ('done','interrupted')",
            )
            .run(guarded.question, id).changes
          if (count) {
            restartOutput(id, row?.state === 'interrupted' && row.image !== null)
            invalidateCheckpoint(targetTopic, id)
          }
          return count
        })
        .immediate()
      if (!updated) return 409
      const src = row?.sourceChannel
      void enqueueTopicTask(targetTopic, id, () =>
        produce(guarded, { channel: src, unattended: Boolean(src && src !== 'web') }),
      )
      return 202
    },
    edit(id: string, question: string) {
      const row = db.prepare(`SELECT t.*, EXISTS(SELECT 1 FROM turn_clarifications WHERE reply_turn_id=t.id) AS reply
        FROM turns t WHERE id=?`).get(id) as
        | {
            id: string
            reply: number
            topic: number
            sourceChannel?: string
            memoryDisabled: number
            kind: string
            image: string | null
            files: string | null
          }
        | undefined
      if (!row) return 404
      if (row.kind !== 'chat') return 409
      const parsedFiles = row.files ? (JSON.parse(row.files) as MediaRef[]) : []
      const input = Ask.safeParse({
        id: row.id,
        topic: row.topic,
        question: row.reply ? redactClarificationCredentials(question) : question,
        image: row.image ? JSON.parse(row.image) : undefined,
        ...(parsedFiles.length ? { files: parsedFiles } : {}),
        memoryDisabled: row.memoryDisabled === 1,
      })
      if (!input.success) return 400
      if (!model.info().model) return 422
      const guarded = protectQuestion(input.data, runtime.forbiddenSecrets())
      const targetTopic = row.topic ?? MAIN_TOPIC_ID
      const updated = db
        .transaction(() => {
          const count = db
            .prepare(
              "UPDATE turns SET question=?,state='writing',answer='',activity='[]',artifacts='[]',tainted=0,history_tainted=0,tool_trace='[]',stopped=0,failure=NULL,memories=NULL WHERE id=? AND kind='chat' AND state IN ('done','interrupted')",
            )
            .run(guarded.question, id).changes
          if (count) {
            restartOutput(id)
            // Fence late timeline snapshots carrying the old selection without changing its stored provenance.
            db.prepare(`UPDATE turn_output SET seq=seq+1 WHERE (turn_id,generation) IN (
              SELECT parent_turn_id,parent_generation FROM turn_clarifications WHERE reply_turn_id=?)`).run(id)
            db.prepare(
              'UPDATE chat_topics SET anchor_turn_id = NULL, anchor_prompt_tokens = 0 WHERE anchor_turn_id = ?',
            ).run(id)
            const turnMeta = db.prepare('SELECT rowid, compacted FROM turns WHERE id=?').get(id) as
              | { rowid: number; compacted: number }
              | undefined
            const compactedThrough =
              (db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id=?').pluck().get(targetTopic) as
                | number
                | undefined) ?? 0
            if (turnMeta && (turnMeta.compacted === 1 || (compactedThrough > 0 && turnMeta.rowid <= compactedThrough))) {
              db.prepare('UPDATE turns SET compacted = 1 WHERE id = ?').run(id)
              db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND id != ? AND compacted != 0').run(
                targetTopic,
                id,
              )
              db.prepare(
                `UPDATE chat_topics
                 SET compacted_through_rowid = 0,
                     checkpoint_summary = '',
                     checkpoint_anchors = '[]',
                     anchor_turn_id = NULL,
                     anchor_prompt_tokens = 0
                 WHERE id = ?`,
              ).run(targetTopic)
            }
          }
          return count
        })
        .immediate()
      if (!updated) return 409
      const src = row.sourceChannel
      void enqueueTopicTask(targetTopic, id, () =>
        produce(guarded, { channel: src, unattended: Boolean(src && src !== 'web') }),
      )
      return 202
    },
    ask(input: typeof Ask._output, turnOptions?: AskTurnOptions) {
      const admitted = admitTurn(input, turnOptions)
      if (admitted.status !== 202) return admitted.status
      void enqueueTopicTask(admitted.targetTopic, input.id, () =>
        produce(admitted.input, {
          channel: admitted.sourceChannel,
          unattended: Boolean(turnOptions?.unattended || admitted.sourceChannel !== 'web'),
        }),
      )
      return 202
    },
    async askAndWait(
      input: typeof Ask._output,
      turnOptions?: AskTurnOptions,
    ): Promise<{ status: 200 | 204 | 404 | 409 | 422; turn: typeof Turn._output | undefined }> {
      const targetTopic = input.topic ?? MAIN_TOPIC_ID
      input = protectQuestion(input, runtime.forbiddenSecrets())
      const result = await enqueueTopicTask(targetTopic, input.id, async () => {
        const admitted = admitTurn(input, turnOptions)
        if (admitted.status !== 202) {
          return {
            status: admitted.status,
            turn: this.get(input.id),
          }
        }
        await produce(admitted.input, {
          channel: admitted.sourceChannel,
          unattended: Boolean(turnOptions?.unattended || admitted.sourceChannel !== 'web'),
        })
        return {
          status: 200 as const,
          turn: this.get(input.id),
        }
      })
      return result ?? { status: 204, turn: this.get(input.id) }
    },
  }
}
export type Chat = ReturnType<typeof assembleChat>
