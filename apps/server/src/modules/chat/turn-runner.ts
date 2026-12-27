import { MediaRef, safeSandboxFileName } from '@aide/contracts'
import { assertSafeModelText, SECRET_TRIPWIRE, trackSecrets } from '../../inference-guard.js'
import { type Picture } from '../attachments/index.js'
import { isVisionUnsupportedError, type ConverseUsage } from '../../adapters/pi/index.js'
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
import {
  ARCHIVED_REPLAY_MAX_BYTES,
  isArchivedReplayTurn,
  recentContext,
  resolveRecentImages,
} from './recent-context.js'

import { type ChatRuntime, LIMITS } from './runtime.js'
import { historyPermission, type TurnTaint } from './tool-guardrails.js'
import { delegationUrlProvenance } from './delegation-urls.js'
import { stripInvisibleUnicode } from '../../untrusted-content.js'
import type { Responder } from './response.js'
import { createObservationLog } from './delegation-baseline.js'
import type { ActionTools } from './action-tools.js'
import { createClarifier, expandClarification } from './clarification.js'
import { supersedeParentCard } from '../clarification/index.js'
import { clarificationOwnerText } from '../memory/index.js'
import { replayAssistantText, replayTurns } from '../history/index.js'
import { redactReplay, redactTopic, type GuardedAsk, type StoredReplay } from './history-secrets.js'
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
  controlTask: Parameters<ActionTools['chatTools']>[0],
) {
  const { db, options, model, memory, answering, chatClock } = runtime
  const { respond, nonVisionModels, failureFor, resolveStableSystemPrefix } = responder
  const checkpoint = db.prepare('SELECT compaction_count,compacted_through_rowid FROM chat_topics WHERE id=?')
  const readCheckpoint = (topic: number) => checkpoint.get(topic) as { compaction_count: number; compacted_through_rowid: number }
  const recent = db.transaction((topic: number, id: string, secrets: readonly string[], sources: ParentSources) => ({
    messages: recentContext(db, topic, id, secrets, sources),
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
    db.transaction(() => {
      redactTopic(db, topic, secrets)
      for (const row of loadActiveTopicTurns(db, topic)) redactReplay(db, row, secrets)
    })()
  }

  // Run after the state update, in its transaction. The settlement trigger has now saved any partial text.
  function updateTurnEstimate(id: string, vision?: boolean) {
    const row = settledText.get(id) as StoredReplay & { imageMode: string | null; fileCount: number }
    const secrets = answering.get(id)?.secrets ?? trackSecrets(runtime.forbiddenSecrets)
    const known = secrets.forSettlement()
    redactReplay(db, row, known)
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
    const job = runStage2TopicCompaction({
      db,
      topic,
      budgetTokens,
      tailBudgetTokens,
      systemTokens: params.systemTokens,
      toolsTokens: params.toolsTokens,
      memory,
      get modelConfig() { return model.connection() },
      onCheckpointAttempt: options.onCheckpointAttempt,
      forbiddenSecrets: runtime.forbiddenSecrets,
      excludeTurnId: params.excludeTurnId,
      selectParent: (turns, epoch) => {
        const last = turns.at(-1)!
        if (params.memoryDisabled && !last.memoryDisabled) return
        return responder.compactionParent(topic, Boolean(last.memoryDisabled), activeWindow(turns, epoch), last.id, turns.length)
      },
    })
      .then(result => {
        if (result) responder.discardParents(topic)
        return result
      })
      .catch(cause => {
        repairBlockedHistory(topic, cause)
        return null
      })
      .finally(() => {
        if (compactingTopics.get(topic) === job) {
          compactingTopics.delete(topic)
        }
      })
    compactingTopics.set(topic, job)
    return job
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

  async function produce(input: GuardedAsk, turnOptions?: { channel?: string; unattended?: boolean }) {
    if (!db.open) return
    const current = db.prepare(`SELECT topic,memoryDisabled,files,generation FROM turns JOIN turn_output ON turn_id=id
      WHERE id=? AND state='writing'`).get(input.id) as
      | { topic: number; memoryDisabled: number; files: string | null; generation: number }
      | undefined
    if (!current) return
    const { generation } = current
    const temporary = Boolean(current.memoryDisabled)
    const turnFiles =
      input.files ?? (current.files ? (MediaRef.array().safeParse(JSON.parse(current.files)).data ?? []) : [])
    const stop = new AbortController()
    const secrets = trackSecrets(runtime.forbiddenSecrets)
    answering.set(input.id, { stop, secrets })
    const trace = options.observer?.start({
      name: 'answer-chat-message',
      session: `chat-topic-${current.topic}`,
      metadata: { feature: 'chat', turn: input.id, temporary },
      input: input.question,
    })
    let error: string | undefined
    let activeMode: Picture['mode'] | undefined = input.image?.mode
    try {
      if (input.secretBlocked) throw Error(SECRET_TRIPWIRE)
      if (stop.signal.aborted || !db.open) return
      assertSafeModelText(input.question, secrets.refresh())

      const key = currentModelKey()
      const forceText = Boolean(key && nonVisionModels.has(key))
      let picture: Picture | undefined
      if (input.image) {
        const prepared = await options.picture?.(input.image.id, input.image.mode, stop.signal)
        if (stop.signal.aborted) return
        if (!prepared || typeof prepared === 'string') {
          const message = typeof prepared === 'string' ? prepared : '图片读取失败，请重新选择或重试。'
          db.transaction(() => {
            const changed = db.prepare(`UPDATE turns SET state='interrupted',failure=? WHERE ${WRITING_GENERATION}`).run(
              JSON.stringify({ kind: 'other', message }),
              input.id, generation,
            ).changes
            if (changed) {
              supersedeParentCard(db, input.id, chatClock())
              updateTurnEstimate(input.id)
            }
          }).immediate()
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
      if (memory && memoryScope) {
        await memory.prepareQueryEmbedding(expandedPrompt, stop.signal)
      }
      if (stop.signal.aborted || !db.open) return
      const taintedHistory = db
        .prepare(
          "SELECT 1 FROM turns WHERE topic=? AND rowid<(SELECT rowid FROM turns WHERE id=?) AND (tainted=1 OR history_tainted=1 OR image IS NOT NULL OR files!='[]') AND state!='writing' AND kind IN ('chat','task') LIMIT 1",
        )
        .get(current.topic, input.id)
      const hasAttachmentInput = Boolean(input.image || picture || turnFiles.length > 0)
      const urls = delegationUrlProvenance(db, input.id)
      currentPointers.forEach(urls.observe)
      if (picture?.mode === 'text') urls.observe(picture.text)
      const turnTaint: TurnTaint = {
        urls,
        taintedByExternal: false,
        history: taintedHistory || hasAttachmentInput
          ? historyPermission(clarificationOwnerText(db, input.id) ?? input.question) : undefined,
      }
      const turnUnattended = Boolean(
        turnOptions?.unattended ||
        (turnOptions?.channel && turnOptions.channel !== 'web') ||
        options.unattended ||
        (options.channel && options.channel !== 'web'),
      )
      const observations = createObservationLog(secrets.refresh)
      const activeTools = chatTools(
        controlTask, input.id, temporary, current.topic, turnFiles, turnTaint, turnUnattended, observations, sources,
      )
      const foreground = createClarifier(runtime, input.id, current.topic, generation, turnTaint)
      activeTools.push(foreground.tool)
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
              pointers.forEach(urls.observe)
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
      if (history.messages.some(message => message.taintedArtifact))
        turnTaint.history ??= historyPermission(clarificationOwnerText(db, input.id) ?? input.question)
      if (input.image) sources.media.add(input.image.id)
      for (const file of turnFiles) sources.media.add(file.id)
      // Pin the revisions read in the same transaction as the rendered messages, before inference.
      const revisions = history.messages.flatMap(m => m.turnId ? [{ id: m.turnId, generation: m.generation ?? null }] : [])
      revisions.push({ id: input.id, generation })
      const parentWindow = activeWindow(revisions, history.epoch)
      let usage = turnUsage()
      const recordTurnUsage = (call: ConverseUsage) => {
        if (stop.signal.aborted || !db.open) return
        usage.record(call)
        setUsage.run(usage.totals, input.id, generation)
      }

      let toolUsedVision = false
      let effectivePicture = picture
      if (!db.prepare(`UPDATE turns SET answer='',activity='[]',tainted=?,history_tainted=? WHERE ${WRITING_GENERATION}`).run(
        Number(turnTaint.taintedByExternal),
        Number(Boolean(turnTaint.history)),
        input.id, generation,
      ).changes) return
      if (input.image) {
        db.prepare('UPDATE turn_output SET partial=NULL,seq=seq+1 WHERE turn_id=? AND generation=? AND partial IS NOT NULL')
          .run(input.id, generation)
      }
      let result: Awaited<ReturnType<typeof respond>>
      try {
        result = await respond(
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
            toolUsedVision = true
          },
          current.topic,
          undefined,
          turnTaint,
          foreground,
        )
      } catch (cause) {
        if (stop.signal.aborted) return
        const hadVision = picture?.mode === 'vision' || toolUsedVision || messages.some((m) => Boolean(m.image))
        if (!hadVision || !isVisionUnsupportedError(cause)) throw cause
        if (key) nonVisionModels.add(key)
        const fallbackPicture =
          input.image && picture?.mode === 'vision' ? await extractImageText(input.image.id, stop.signal) : picture
        if (stop.signal.aborted) return
        effectivePicture = fallbackPicture
        if (fallbackPicture?.mode === 'text') urls.observe(fallbackPicture.text)
        activeMode = fallbackPicture?.mode
        const fallbackMessages = await resolveRecentImages(
          recentWithPointers,
          options.picture,
          stop.signal,
          true,
          replayBudgetBytes,
        )
        if (stop.signal.aborted) return
        usage = turnUsage()
        if (!db.prepare(`UPDATE turns SET answer='',activity='[]',artifacts='[]' WHERE ${WRITING_GENERATION}`)
          .run(input.id, generation).changes) return
        result = await respond(
          input.id,
          expandedPrompt,
          fallbackMessages,
          memoryScope,
          activeTools,
          LIMITS.chat,
          stop.signal,
          recordTurnUsage,
          trace,
          fallbackPicture,
          false,
          true,
          undefined,
          current.topic,
          undefined,
          turnTaint,
          foreground,
        )
      }
      if (stop.signal.aborted || !db.open) return

      const settledDone = db
        .transaction((): boolean => {
          const settled = db.prepare(`SELECT rowid, compacted, artifacts FROM turns WHERE ${WRITING_GENERATION}`)
            .get(input.id, generation) as
            | { rowid: number; compacted: number; artifacts: string }
            | undefined
          if (!settled) return false
          const card = db.prepare('SELECT 1 FROM turn_clarifications WHERE parent_turn_id=? AND parent_generation=?')
            .get(input.id, generation)
          const answerText = result.stopReason === 'stop' ? result.text : ''
          const nextState = card || (result.stopReason === 'stop' && (answerText.trim() || settled.artifacts !== '[]'))
            ? 'done' : 'interrupted'
          const { compacted_through_rowid: topicCompactedThrough, compaction_count } = readCheckpoint(current.topic)
          const invalidatedArchive =
            settled.compacted === 1 || (topicCompactedThrough > 0 && settled.rowid <= topicCompactedThrough)
          const { firstPrompt, lastCompletion } = usage.totals
          db.prepare(
            `UPDATE turns
           SET state = ?, answer = ?, memories = ?,
               compacted = CASE WHEN ? THEN 0 ELSE compacted END
           WHERE ${WRITING_GENERATION}`,
          ).run(
            nextState,
            answerText,
            JSON.stringify(answerText ? result.memories : []),
            Number(invalidatedArchive),
            input.id, generation,
          )
          const replayAnswer = updateTurnEstimate(input.id, effectivePicture?.mode === 'vision')
          if (invalidatedArchive) {
            db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND compacted != 0').run(current.topic)
            db.prepare(
              `UPDATE chat_topics
               SET compacted_through_rowid = 0,
                   checkpoint_summary = '',
                   checkpoint_anchors = '[]',
                   anchor_turn_id = NULL,
                   anchor_prompt_tokens = 0
               WHERE id = ?`,
            ).run(current.topic)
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
        .immediate()

      if (settledDone && db.open) {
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
      db.transaction(() => {
        const changed = db.prepare(`UPDATE turns SET state='interrupted',failure=? WHERE ${WRITING_GENERATION}`).run(
          JSON.stringify(failure),
          input.id, generation,
        ).changes
        if (changed) {
          supersedeParentCard(db, input.id, chatClock())
          updateTurnEstimate(input.id)
        }
      }).immediate()
    } finally {
      if (answering.get(input.id)?.stop === stop) answering.delete(input.id)
      if (db.open) {
        db.transaction(() => {
          const row = db.prepare(`SELECT t.rowid, compacted FROM turns t JOIN turn_output o ON o.turn_id=t.id
            WHERE t.id=? AND o.generation=?`).get(input.id, generation) as
            | { rowid: number; compacted: number }
            | undefined
          const compactedThrough = (
            db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id=?').pluck().get(current.topic) as
              | number
              | undefined
          ) ?? 0
          if (row && (row.compacted === 1 || (compactedThrough > 0 && row.rowid <= compactedThrough))) {
            db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND compacted != 0').run(current.topic)
            db.prepare(
              `UPDATE chat_topics
               SET compacted_through_rowid = 0,
                   checkpoint_summary = '',
                   checkpoint_anchors = '[]',
                   anchor_turn_id = NULL,
                   anchor_prompt_tokens = 0
               WHERE id = ?`,
            ).run(current.topic)
          }
        }).immediate()
      }
      if (trace && db.open) {
        const row = db.prepare('SELECT answer,state,stopped FROM turns WHERE id=?').get(input.id) as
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

  return { produce, triggerTopicCompaction, compactingTopics, updateTurnEstimate }
}
