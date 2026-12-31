import type { Wait } from '../deferred/index.js'
import { openDeferredRunner } from './deferred-runner.js'
import { memoryRetrievalTools } from './memory-retrieval-tools.js'
import { openLedgers } from '../memory/index.js'
import type { Memory } from './memory-context.js'
import { finishCurrentTurnInTx, finishRunInTx, startTurnInTx, terminalCardText } from '../session-log/index.js'
import { InboxWriteError } from '../inbox/index.js'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Ask, MediaRef, safeSandboxFileName, type ModelFailure } from '@aide/contracts'
import { assertSafeModelText, SECRET_TRIPWIRE, trackSecrets } from '../../inference-guard.js'
import { type Picture } from '../attachments/index.js'
import type { ConverseUsage } from '../../adapters/pi/index.js'
import {
  MIN_RECENT_TURNS,
  STAGE2_PREPARED_RATIO,
  STAGE2_SAFETY_NET_RATIO,
  computeTopicContextEstimate,
  estimateTextTokens,
  estimateToolsTokens,
  estimateTurnTokens,
  loadActiveTopicTurns,
  resolveTailTokenBudget,
  resolveTopicContextBudget,
  runStage2TopicCompaction,
  type CompactionRunResult,
} from './compaction.js'
import { resetTopicArchiveInTx } from './checkpoint-state.js'
import {
  ARCHIVED_REPLAY_MAX_BYTES,
  isArchivedReplayTurn,
  projectRecentContext,
  projectionTaint,
  resolveRecentImages,
} from './recent-context.js'

import { type ChatRuntime, LIMITS } from './runtime.js'
import { createTurnTaint } from './taint-lock.js'

import { stripInvisibleUnicode } from '../../untrusted-content.js'
import type { RunTrace } from '../../adapters/langfuse/index.js'
import type { Responder } from './response.js'
import { createObservationLog } from './delegation-baseline.js'
import type { ActionTools } from './action-tools.js'
import { createClarifier, expandClarification } from './clarification.js'
import { supersedeParentCard } from '../clarification/index.js'
import { replayAssistantText, replayTurns } from '../history/index.js'
import { protectQuestion, redactReplay, redactTopic, type StoredReplay } from './history-secrets.js'
import { syncHistoryChunksToRetrieval } from './history-search-sync.js'
import { redactTurnOutput, turnUsage, WRITING_GENERATION } from './turn-output.js'
import { activeWindow, ParentSources } from './parent-sources.js'

export function formatMediaPointer(
  file: MediaRef,
  safeName: string,
  videoMeta?: { width: number; height: number; durationMs: number | null } | null,
): string {
  const parts = [`已附上文件: ${file.name}`, `attachment_id=${file.id}`, `mime=${file.mime}`, `size=${file.size}`]
  if (videoMeta) {
    parts.push(`尺寸=${videoMeta.width}x${videoMeta.height}`)
    if (videoMeta.durationMs) {
      parts.push(`时长=${(videoMeta.durationMs / 1000).toFixed(2)}s`)
    }
  }
  if (!/\.secret(?:\.|$)/i.test(file.name) && !/\.secret(?:\.|$)/i.test(safeName))
    parts.push(`沙盒只读路径=/inputs/${safeName}`)
  return `[${parts.join(' | ')}]`
}

export function openTurnRunner(
  runtime: ChatRuntime,
  responder: Responder,
  chatTools: ActionTools['chatTools'],
  timers: ActionTools['timers'],
  controlTask: Parameters<ActionTools['chatTools']>[0],
) {
  const { db, options, model, memory, answering, chatClock } = runtime
  const { respond, nonVisionModels, failureFor, resolveStableSystemPrefix } = responder
  const checkpoint = db.prepare('SELECT compaction_count,compacted_through_rowid FROM chat_topics WHERE id=?')
  const readCheckpoint = (topic: number) => checkpoint.get(topic) as { compaction_count: number; compacted_through_rowid: number }
  const recent = db.transaction((topic: number, id: string, secrets: readonly string[], sources: ParentSources) => ({
    ...projectRecentContext(db, topic, id, secrets, sources),
    epoch: readCheckpoint(topic).compaction_count,
  }))
  const compactingTopics = new Map<number, Promise<CompactionRunResult | null>>()
  const settledText = db.prepare(`SELECT id,question,answer,replayQuestion,replayAnswer,partial,state,stopped,
    json_array_length(files) AS fileCount, json_extract(image,'$.mode') AS imageMode
    FROM ${replayTurns} WHERE id=? AND state!='writing'`)
  const setEstimate = db.prepare('UPDATE turns SET estimated_tokens=? WHERE id=?')
  const setUsage = db.prepare(`UPDATE turns SET prompt_tokens=@lastPrompt, completion_tokens=@output, total_tokens=@total,
    input_tokens=@input, output_tokens=@output, cache_read_tokens=@cacheRead, cache_write_tokens=@cacheWrite
    WHERE ${WRITING_GENERATION}`)

  function repairBlockedHistory(topic: number, cause: unknown, tracked = trackSecrets(runtime.forbiddenSecrets)) {
    if (!db.open || !(cause instanceof Error) || cause.message !== SECRET_TRIPWIRE) return
    responder.discardParents(topic)
    const secrets = tracked.forSettlement()
    const redactedIds: string[] = []
    db.transaction(() => {
      redactTopic(db, topic, secrets)
      for (const row of loadActiveTopicTurns(db, topic)) {
        if (redactReplay(db, row, secrets)) redactedIds.push(row.id)
      }
    })()
    for (const redactedId of redactedIds) options.retrieval?.invalidateSource('history', redactedId)
  }

  // Run after the state update, in its transaction. The settlement trigger has now saved any partial text.
  function updateTurnEstimate(id: string, vision?: boolean) {
    const row = settledText.get(id) as StoredReplay & { imageMode: string | null; fileCount: number }
    const secrets = answering.get(id)?.secrets ?? trackSecrets(runtime.forbiddenSecrets)
    const known = secrets.forSettlement()
    if (redactReplay(db, row, known)) options.retrieval?.invalidateSource('history', id)
    redactTurnOutput(db, id, known)
    const answer = replayAssistantText(row)
    setEstimate.run(estimateTurnTokens({
      question: row.replayQuestion, answer, hasVisionImage: vision ?? row.imageMode === 'vision', fileCount: row.fileCount,
    }), id)
    return answer
  }

  function triggerTopicCompaction(
    topic: number,
    params: {
      budgetTokens?: number
      tailBudgetTokens?: number
      systemTokens?: number
      toolsTokens?: number
      excludeTurnId?: string | null
      memoryDisabled?: boolean
      focusHint?: string
      propagateError?: boolean
    } = {},
  ): Promise<CompactionRunResult | null> {
    const existing = compactingTopics.get(topic)
    if (existing) {
      // A private hard-limit turn can join a background job while its request is in flight.
      if (params.memoryDisabled) responder.discardParents(topic, 'memory')
      return existing
    }
    const budgetTokens = params.budgetTokens ?? resolveTopicContextBudget(options.compactionBudget)
    const tailBudgetTokens = params.tailBudgetTokens ?? resolveTailTokenBudget(budgetTokens, options.compactionTailTokens)
    const rawJob = runStage2TopicCompaction({
      db,
      topic,
      budgetTokens,
      tailBudgetTokens,
      systemTokens: params.systemTokens,
      toolsTokens: params.toolsTokens,
      memory,
      focusHint: params.focusHint,
      get modelConfig() { return model.connection() },
      onCheckpointAttempt: options.onCheckpointAttempt,
      forbiddenSecrets: runtime.forbiddenSecrets,
      excludeTurnId: params.excludeTurnId,
      memoryDisabled: params.memoryDisabled,
      selectParent: (turns, epoch) => {
        const last = turns.at(-1)!
        if (params.memoryDisabled && !last.memoryDisabled) return
        return responder.compactionParent(topic, Boolean(last.memoryDisabled), activeWindow(turns, epoch), last.id, turns.length)
      },
    }).then(result => {
      if (result) responder.discardParents(topic)
      return result
    })
    const safeJob = rawJob
      .catch(cause => {
        repairBlockedHistory(topic, cause)
        return null
      })
      .finally(() => {
        if (compactingTopics.get(topic) === safeJob) {
          compactingTopics.delete(topic)
        }
      })
    compactingTopics.set(topic, safeJob)
    return params.propagateError
      ? rawJob.catch(cause => {
          repairBlockedHistory(topic, cause)
          throw cause
        })
      : safeJob
  }

  function currentModelKey() {
    const conn = model.connection()
    return conn ? `${conn.base}|${conn.model}` : ''
  }

  async function extractImageText(id: string, signal: AbortSignal): Promise<Picture> {
    const ocr = await options.picture?.(id, 'text', signal)
    if (ocr && typeof ocr !== 'string' && ocr.mode === 'text') return ocr
    const reason = typeof ocr === 'string' ? ocr : '本机无法提取图中文字'
    return {
      mode: 'text',
      text: `（当前模型不支持视觉输入，本机识字结果：${reason}）`,
      truncated: false,
    }
  }

  function topicSafeFileNames(
    topic: number,
    currentFiles: readonly MediaRef[] = [],
    upToTurnId?: string,
  ): Map<string, string> {
    const mapping = new Map<string, string>()
    const used = new Set<string>()
    const maxRowid = upToTurnId
      ? (db.prepare('SELECT rowid FROM turns WHERE id=?').pluck().get(upToTurnId) as number | undefined)
      : undefined
    const rows = db
      .prepare('SELECT files FROM turns WHERE topic=? AND (? IS NULL OR rowid<=?) ORDER BY rowid ASC')
      .pluck()
      .all(topic, maxRowid ?? null, maxRowid ?? null) as (string | null)[]
    for (const raw of rows) {
      if (!raw) continue
      try {
        const parsed = MediaRef.array().safeParse(JSON.parse(raw))
        if (parsed.success) {
          for (const item of parsed.data) {
            if (!mapping.has(item.id)) {
              mapping.set(item.id, safeSandboxFileName(item.name, used))
            }
          }
        }
      } catch {}
    }
    for (const item of currentFiles) {
      if (!mapping.has(item.id)) {
        mapping.set(item.id, safeSandboxFileName(item.name, used))
      }
    }
    return mapping
  }

  async function resolvePointersForFiles(
    files: readonly MediaRef[],
    safeNames: ReadonlyMap<string, string>,
  ): Promise<string[]> {
    const lines: string[] = []
    for (const ref of files) {
      const safeName = safeNames.get(ref.id) ?? safeSandboxFileName(ref.name)
      let videoMeta: { width: number; height: number; durationMs: number | null } | null = null
      if (ref.mime.startsWith('video/') && options.attachments) {
        const header = await options.attachments.videoHeader(ref.id).catch(() => null)
        if (header && header !== 'unknown') {
          videoMeta = {
            width: header.width,
            height: header.height,
            durationMs: header.durationMs,
          }
        }
      }
      lines.push(stripInvisibleUnicode(formatMediaPointer(ref, safeName, videoMeta)))
    }
    return lines
  }

  // Commit the claim before the first attachment read, model request or tool call.
  const claim = db.prepare<[string], {
    topic: number; memoryDisabled: number; generation: number; question: string; image: string | null; files: string
    sourceChannel: string; unattended: number; secretBlocked: number
  }>(`UPDATE turns SET runPhase='running' WHERE id=? AND state='writing' AND runPhase='queued' AND stopped=0
    RETURNING topic, memoryDisabled, question, image, files, sourceChannel, unattended, secretBlocked,
      (SELECT generation FROM turn_output WHERE turn_id=turns.id) AS generation`)

  const start = db.transaction((id: string) => {
    const turn = claim.get(id)
    if (turn) return { ...turn, run: startTurnInTx(db, id, turn, chatClock(), runtime.forbiddenSecrets()) }
  })

  const stillQueued = db.prepare("SELECT 1 FROM turns WHERE id=? AND state='writing' AND runPhase='queued'")
  const failQueued = db.transaction((id: string, denied: boolean) => {
    const message = denied ? '通道已停用或收件人未获授权。' : '暂时无法领取对话，请重试。'
    const result = db.prepare(`UPDATE turns SET state='interrupted',runPhase='settled',failure=?
      WHERE id=? AND state='writing' AND runPhase='queued'`).run(JSON.stringify({ kind: 'other', message }), id)
    if (!result.changes) {
      if (stillQueued.get(id)) throw Error('对话中断未提交')
      return
    }
    updateTurnEstimate(id)
    if (denied) runtime.inbox?.rejectInTx(id)
    else runtime.inbox?.enqueueReplyInTx(id)
  })

  const interrupt = db.transaction((id: string, generation: number, failure: ModelFailure) => {
    const changed = db.prepare(`UPDATE turns SET state='interrupted',runPhase='settled',failure=?
      WHERE ${WRITING_GENERATION}`).run(JSON.stringify(failure), id, generation).changes
    if (!changed) return !db.prepare(`SELECT 1 FROM turns WHERE ${WRITING_GENERATION}`).get(id, generation)
    const active=db.prepare<[string],Wait>("SELECT * FROM deferred_calls WHERE turn_id=? AND status IN ('approved','rejected')").get(id)
    if(active) deferred.settle(active,'本次操作未完成。')
    finishCurrentTurnInTx(db, id, 'failed', chatClock())
    supersedeParentCard(db, id, chatClock())
    updateTurnEstimate(id)
    runtime.inbox?.enqueueReplyInTx(id)
    return true
  })

  async function settleFailure(id: string, generation: number, failure: ModelFailure, signal: AbortSignal) {
    for (let ms = 25; db.open && !signal.aborted; ms = Math.min(ms * 2, 1000)) {
      try {
        if (interrupt.immediate(id, generation, failure)) return
      } catch {
        // Keep the slot and the original failure. Only the settlement transaction is retried.
      }
      await delay(ms, undefined, { signal }).catch(() => {})
    }
  }

  let configuration = new AbortController()
  function wakeClaims() {
    configuration.abort()
    configuration = new AbortController()
  }

  const deferred = openDeferredRunner(runtime,controlTask,timers,produce)
  async function produce(id: string, signal: AbortSignal, wait?:Wait) {
    let current: ReturnType<typeof start>
    if(wait) {
      const turn=db.prepare<[string],NonNullable<ReturnType<typeof claim.get>>>(
        'SELECT topic,memoryDisabled,question,image,files,sourceChannel,unattended,secretBlocked FROM turns WHERE id=?').get(id)
      if(!turn) return
      current={...turn,generation:wait.generation,run:{id:wait.run_id,topic:turn.topic,turnId:id,generation:wait.generation}}
    }
    let attempt = 0
    while (!wait && db.open && !signal.aborted) {
      try {
        const access = runtime.inbox?.access(id)
        // Credentials can disappear while this slot waits behind an earlier answer.
        if (access !== 'deny' && (access === 'defer' || !model.info().model)) {
          await once(configuration.signal, 'abort', { signal }).catch(() => {})
          continue
        }
        if (access === 'deny' || attempt >= 3) {
          failQueued.immediate(id, access === 'deny')
          return
        }
        current = start.immediate(id)
        if (current) break
        if (!stillQueued.get(id)) return
      } catch {
        // If even interruption cannot be committed, keep this slot until storage recovers or shutdown aborts it.
      }
      await delay(Math.min(25 * 2 ** attempt, 1000), undefined, { signal }).catch(() => {})
      attempt++
    }
    if (!current || signal.aborted) return
    const { generation, run } = current
    const temporary = Boolean(current.memoryDisabled)
    const stop = new AbortController()
    const secrets = trackSecrets(runtime.forbiddenSecrets)
    answering.set(id, { stop, secrets })
    let trace: RunTrace | undefined
    let error: string | undefined
    let activeMode: Picture['mode'] | undefined
    try {
      const input = protectQuestion(Ask.parse({
        id, topic: current.topic, question: current.question, memoryDisabled: temporary,
        image: current.image ? JSON.parse(current.image) : undefined, files: JSON.parse(current.files),
      }), secrets.refresh())
      const turnFiles = input.files ?? []
      activeMode = input.image?.mode
      if (current.secretBlocked || input.secretBlocked) throw Error(SECRET_TRIPWIRE)
      if (stop.signal.aborted || !db.open) return
      assertSafeModelText(input.question, secrets.refresh())
      trace = options.observer?.start({
        name: 'answer-chat-message',
        session: `chat-topic-${current.topic}`,
        metadata: { feature: 'chat', turn: id, temporary },
        input: input.question,
      })

      const key = currentModelKey()
      const forceText = Boolean(key && nonVisionModels.has(key))
      let picture: Picture | undefined
      if (input.image && !wait) {
        const prepared = await options.picture?.(input.image.id, input.image.mode, stop.signal)
        if (stop.signal.aborted) return
        if (!prepared || typeof prepared === 'string') {
          const message = typeof prepared === 'string' ? prepared : '图片读取失败，请重新选择或重试。'
          await settleFailure(id, generation, { kind: 'other', message }, stop.signal)
          return
        }
        picture = forceText && prepared.mode === 'vision' ? await extractImageText(input.image.id, stop.signal) : prepared
        if (stop.signal.aborted) return
        activeMode = picture.mode
      }

      const sources = new ParentSources()
      const loadHistory = () => {
        // A safety-net compaction can replace the initial projection before any tool runs.
        sources.media.clear()
        sources.artifacts.clear()
        return recent(current.topic, input.id, secrets.refresh(), sources)
      }
      let history = loadHistory()
      const safeNames = topicSafeFileNames(current.topic, turnFiles, input.id)
      const currentPointers = turnFiles.length ? await resolvePointersForFiles(turnFiles, safeNames) : []
      if (stop.signal.aborted || !db.open) return
      const promptForHistory = () => [...currentPointers,
        expandClarification(db, input.id, input.question, history.messages)].join('\n')
      let expandedPrompt = promptForHistory()

      const memoryScope = temporary ? null : { exchange: input.id }
      if (stop.signal.aborted || !db.open) return
      const hasAttachmentInput = Boolean(input.image || picture || turnFiles.length > 0)
      const turnTaint = createTurnTaint(Boolean(history.taint.locked || hasAttachmentInput), () => {
        db.prepare(`UPDATE turns SET tainted=1 WHERE ${WRITING_GENERATION}`).run(id,generation)
      })
      turnTaint.hasAttachment = hasAttachmentInput
      turnTaint.externalHistoryTainted = Boolean(history.taint.external)
      const turnUnattended = Boolean(
        current.unattended ||
        current.sourceChannel !== 'web' ||
        options.unattended ||
        (options.channel && options.channel !== 'web'),
      )
      const observations = createObservationLog(secrets.refresh)
      const activeTools = chatTools(
        controlTask, input.id, temporary, current.topic, turnFiles, turnTaint, turnUnattended, observations, sources, generation,
      )
      const foreground = createClarifier(runtime, input.id, current.topic, generation, turnTaint)
      activeTools.push(foreground.tool)
      const retrieved = new Map<string, Memory & { contentRevision: number }>()
      if (memory && memoryScope) activeTools.push(...memoryRetrievalTools(memory,
        openLedgers(db, { topic: current.topic, sourceRun: run.id }, secrets.refresh, chatClock), memoryScope,
        turnTaint, chatClock, 'foreground', item => { if (!retrieved.has(item.id)) retrieved.set(item.id, item) },
        options.rerankMemories))
      if(wait) {
        await deferred.resume(wait,turnTaint,stop.signal,activeTools)
        if(turnTaint.freshReceipt) responder.evictTopicPrefix(current.topic)
        const prior=JSON.parse(wait.loop_state_json)
        turnTaint.priorActivityJson=JSON.stringify(JSON.parse(prior.priorActivityJson)
          .map((a:{status:string})=>a.status==='running'?{...a,status:turnTaint.resumeFrom?.isError?'error':'done'}:a))
      }
      const { system: stableSystem } = await resolveStableSystemPrefix({
        topic: current.topic,
        prompt: expandedPrompt,
        memoryScope,
        toolNames: activeTools.map((t) => t.name),
        background: false,
        turnId: input.id,
        now: chatClock(),
      })
      if (stop.signal.aborted || !db.open) return
      const systemTokens = estimateTextTokens(stableSystem)
      const toolsTokens = estimateToolsTokens(activeTools)
      const budgetTokens = resolveTopicContextBudget(options.compactionBudget)
      const tailBudgetTokens = resolveTailTokenBudget(budgetTokens, options.compactionTailTokens)
      if (history.epoch !== readCheckpoint(current.topic).compaction_count) {
        history = loadHistory()
        expandedPrompt = promptForHistory()
      }
      const preEstimate = computeTopicContextEstimate(db, {
        topic: current.topic,
        systemTokens,
        toolsTokens,
        renderedMessages: history.messages,
        outgoingPrompt: expandedPrompt,
        outgoingVisionImage: picture?.mode === 'vision',
        outgoingFileCount: turnFiles.length,
        excludeTurnId: input.id,
      })

      if (
        preEstimate.estimatedTokens >= budgetTokens * STAGE2_SAFETY_NET_RATIO &&
        preEstimate.activeTurns.length > MIN_RECENT_TURNS
      ) {
        await triggerTopicCompaction(current.topic, {
          memoryDisabled: temporary,
          budgetTokens,
          tailBudgetTokens,
          systemTokens,
          toolsTokens,
          excludeTurnId: input.id,
        })
        if (stop.signal.aborted || !db.open) return
        history = loadHistory()
        expandedPrompt = promptForHistory()
      }

      const replayBudgetBytes = isArchivedReplayTurn(db, current.topic, input.id)
        ? ARCHIVED_REPLAY_MAX_BYTES
        : undefined
      const recentWithPointers = history.messages.some((msg) => msg.role === 'user' && msg.files?.length)
        ? await Promise.all(
            history.messages.map(async (msg) => {
              if (msg.role !== 'user' || !msg.files?.length) return msg
              const pointers = await resolvePointersForFiles(msg.files, safeNames)

              return {
                ...msg,
                content: `${pointers.join('\n')}\n${msg.content}`,
              }
            }),
          )
        : history.messages
      if (stop.signal.aborted || !db.open) return

      const messages = await resolveRecentImages(
        recentWithPointers,
        options.picture,
        stop.signal,
        forceText,
        replayBudgetBytes,
      )
      if (stop.signal.aborted || !db.open) return

      if (messages.length < history.messages.length) {
        history.messages = history.messages.slice(history.messages.length - messages.length)
        expandedPrompt = promptForHistory()
      }
      const projectedTaint = projectionTaint(history.messages)
      if (!wait) {
        turnTaint.historyTainted = Boolean(projectedTaint.locked || hasAttachmentInput)
        turnTaint.externalHistoryTainted = projectedTaint.external
      } else if (projectedTaint.external) {
        turnTaint.historyTainted = true
        turnTaint.externalHistoryTainted = true
      }
      if (input.image) sources.media.add(input.image.id)
      for (const file of turnFiles) sources.media.add(file.id)
      // Pin the revisions read in the same transaction as the rendered messages, before inference.
      const revisions = history.messages.flatMap(m => m.turnId ? [{ id: m.turnId, generation: m.generation ?? null }] : [])
      revisions.push({ id: input.id, generation })
      const parentWindow = activeWindow(revisions, history.epoch)
      const usage = turnUsage()
      if(wait) Object.assign(usage.totals,JSON.parse(wait.loop_state_json).priorUsage)
      const recordTurnUsage = (call: ConverseUsage) => {
        if (stop.signal.aborted || !db.open) return
        usage.record(call)
        setUsage.run(usage.totals, input.id, generation)
      }

      if (!db.prepare(`UPDATE turns SET answer='',activity=?,tainted=?,history_tainted=? WHERE ${WRITING_GENERATION}`).run(
        turnTaint.priorActivityJson||'[]', Number(turnTaint.taintedByExternal),
        Number(Boolean(turnTaint.historyTainted)),
        input.id, generation,
      ).changes) return
      if (input.image) {
        db.prepare('UPDATE turn_output SET partial=NULL,seq=seq+1 WHERE turn_id=? AND generation=? AND partial IS NOT NULL')
          .run(input.id, generation)
      }
      const recentTaskNote = !temporary && history.recentTaskCount > 0
        ? `最近后台交付 ${history.recentTaskCount} 项（正文未自动载入主对话；仅当用户明确询问或追问后台交付时再用 session_search 查看，无关请求直接忽略）。`
        : undefined
      // Pi owns both image downgrade and transport retries inside a single response budget.
      const result = await respond(
        input.id,
        expandedPrompt,
        messages,
        memoryScope,
        activeTools,
        LIMITS.chat,
        stop.signal,
        recordTurnUsage,
        trace,
        picture,
        false,
        forceText,
        () => {
          if (picture?.mode === 'vision') activeMode = 'text'
        },
        current.topic,
        undefined,
        turnTaint,
        foreground,
        run,
        retrieved,
        recentTaskNote,
      )
      if (stop.signal.aborted || !db.open) return

      if(result.deferred) {
        try {
          deferred.suspend(result.deferred,id,run.id,generation,current.topic,temporary,turnTaint,usage.totals,
            revisions, history.epoch, result.memoryRevisions ?? [], sources, wait, result.renderedMemoryIds ?? [])
        } catch (error) {
          result.deferred.defer.bind?.(()=>{})()
          deferred.collect()
          throw error
        }
        return
      }
      const settle = db
        .transaction((): boolean => {
          const settled = db.prepare(`SELECT rowid, compacted, artifacts FROM turns WHERE ${WRITING_GENERATION}`)
            .get(input.id, generation) as
            | { rowid: number; compacted: number; artifacts: string }
            | undefined
          if (!settled) return false
          const card = terminalCardText(db, input.id, generation)
          const answerText = result.stopReason === 'stop' ? result.text : ''
          const nextState = card || (result.stopReason === 'stop' && (answerText.trim() || settled.artifacts !== '[]'))
            ? 'done' : 'interrupted'
          const { compacted_through_rowid: topicCompactedThrough, compaction_count } = readCheckpoint(current.topic)
          const invalidatedArchive =
            settled.compacted === 1 || (topicCompactedThrough > 0 && settled.rowid <= topicCompactedThrough)
          const { firstPrompt, lastCompletion } = usage.totals
          const committed = db.prepare(
            `UPDATE turns
           SET state = ?, runPhase='settled', answer = ?, memories = ?,
               compacted = CASE WHEN ? THEN 0 ELSE compacted END
           WHERE ${WRITING_GENERATION}`,
          ).run(
            nextState,
            answerText,
            JSON.stringify(answerText ? result.memories : []),
            Number(invalidatedArchive),
            input.id, generation,
          )
          if (!committed.changes) throw Error('对话结算未提交')
          const replayAnswer = updateTurnEstimate(input.id, activeMode === 'vision')
          finishRunInTx(db, run, nextState === 'done' ? 'delivered' : 'failed', chatClock(), {
            text: card || answerText, tainted: Boolean(turnTaint.taintedByExternal || turnTaint.historyTainted),
            reason: nextState === 'done' ? undefined : result.stopReason, secrets: secrets.forSettlement(),
          })
          if(wait) deferred.settle(wait,answerText||'本次操作未完成。')
          else runtime.inbox?.enqueueReplyInTx(input.id)
          if (invalidatedArchive) {
            resetTopicArchiveInTx(db, current.topic, chatClock())
          }

          const settledNow = chatClock()
          if (nextState === 'done') {
            if (!invalidatedArchive && history.epoch === compaction_count && firstPrompt > 0) {
              const completionDelta = lastCompletion > 0 && !card ? lastCompletion
                : Math.max(lastCompletion, estimateTextTokens(replayAnswer) + 6)
              db.prepare(
                `UPDATE chat_topics
               SET anchor_turn_id = ?,
                   anchor_prompt_tokens = ?,
                   estimated_tokens = ?,
                   updated = ?
               WHERE id = ?`,
              ).run(input.id, firstPrompt, firstPrompt + completionDelta, settledNow, current.topic)
            } else {
              const post = computeTopicContextEstimate(db, {
                topic: current.topic,
                systemTokens,
                toolsTokens,
              })
              db.prepare('UPDATE chat_topics SET estimated_tokens = ?, updated = ? WHERE id = ?').run(
                post.estimatedTokens,
                settledNow,
                current.topic,
              )
            }
          }
          return nextState === 'done'
        })
        .immediate
      let settledDone = false
      for (let ms = 25; db.open && !stop.signal.aborted; ms = Math.min(1000, ms * 2)) {
        try {
          settledDone = settle()
          break
        } catch (cause) {
          // A partial IM snapshot rolled the answer and final event back too. Retain the topic slot.
          if (!(cause instanceof InboxWriteError)) throw cause
          await delay(ms, undefined, { signal: stop.signal }).catch(() => {})
        }
      }

      if (settledDone && db.open) {
        if (!temporary && options.retrieval) {
          options.retrieval.invalidateSource('history', input.id)
          try {
            syncHistoryChunksToRetrieval(db, options.retrieval, secrets.forSettlement(), { topic: current.topic, maxTurns: 12 })
            void options.retrieval.backfillVectors('history', { maxChunks: 4 }).catch(() => 0)
          } catch {}
        }
        const postEstimate = computeTopicContextEstimate(db, {
          topic: current.topic,
          systemTokens,
          toolsTokens,
        })
        // An archived edit, a trimmed replay or a concurrent compaction may not cover the
        // archive range. Only a complete, settled foreground request can seed a fork.
        if (result.parent && parentWindow === activeWindow(postEstimate.activeTurns, postEstimate.compactionCount)) {
          sources.memories = result.parent.memories
          responder.rememberParent(current.topic, temporary, result.parent.frozen, parentWindow, result.parent.request, sources)
        }
        if (
          postEstimate.estimatedTokens >= budgetTokens * STAGE2_PREPARED_RATIO &&
          postEstimate.activeTurns.length > MIN_RECENT_TURNS
        ) {
          void triggerTopicCompaction(current.topic, {
            memoryDisabled: temporary,
            budgetTokens,
            tailBudgetTokens,
            systemTokens,
            toolsTokens,
          })
        }
      }
    } catch (cause) {
      if (stop.signal.aborted || !db.open) return
      const failure = failureFor(cause, model.connection()?.model ?? '', activeMode)
      repairBlockedHistory(current.topic, cause, secrets)
      model.report(failure)
      error = failure.message
      await settleFailure(id, generation, failure, stop.signal)
    } finally {
      if (answering.get(id)?.stop === stop) answering.delete(id)
      if (db.open) {
        db.transaction(() => {
          const row = db.prepare(`SELECT t.rowid, compacted, compaction_epoch_id FROM turns t JOIN turn_output o ON o.turn_id=t.id
            WHERE t.id=? AND o.generation=?`).get(id, generation) as
            | { rowid: number; compacted: number; compaction_epoch_id: string | null }
            | undefined
          const compactedThrough = (
            db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id=?').pluck().get(current.topic) as
              | number
              | undefined
          ) ?? 0
          if (row && (row.compacted === 1 || row.compaction_epoch_id !== null || (compactedThrough > 0 && row.rowid <= compactedThrough))) {
            resetTopicArchiveInTx(db, current.topic, chatClock())
          }
        }).immediate()
      }
      if (trace && db.open) {
        const row = db.prepare('SELECT answer,state,stopped FROM turns WHERE id=?').get(id) as
          | { answer: string; state: string; stopped: number }
          | undefined
        trace.end({
          output: row?.answer,
          ...(row?.stopped
            ? { warning: '用户停止了回答' }
            : error
              ? { error }
              : row?.state !== 'done'
                ? { warning: '回答没有完成' }
                : {}),
        })
      }
    }
  }

  return { deferred, produce, wakeClaims, triggerTopicCompaction, compactingTopics, updateTurnEstimate }
}
