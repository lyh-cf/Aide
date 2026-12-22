import { Ask, MediaRef, safeSandboxFileName } from '@aide/contracts'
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
import { historyPermission, type TurnTaint, wrapToolsWithSpillover } from './tool-guardrails.js'
import type { Responder } from './response.js'
import { createObservationLog } from './delegation-baseline.js'
import type { ActionTools } from './action-tools.js'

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
  const { respond, nonVisionModels, failureFor, resolveStableSystemPrefix, spilloverStore } = responder
  const recent = db.transaction((topic: number, id: string) => recentContext(db, topic, id))
  const compactingTopics = new Map<number, Promise<CompactionRunResult | null>>()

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
    if (existing) return existing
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
      modelConfig: model.connection(),
      excludeTurnId: params.excludeTurnId,
    })
      .catch(() => null)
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
      lines.push(formatMediaPointer(ref, safeName, videoMeta))
    }
    return lines
  }

  async function produce(input: typeof Ask._output, turnOptions?: { channel?: string; unattended?: boolean }) {
    if (!db.open) return
    const current = db.prepare('SELECT topic,memoryDisabled,files FROM turns WHERE id=?').get(input.id) as
      | { topic: number; memoryDisabled: number; files: string | null }
      | undefined
    if (!current) return
    const temporary = Boolean(current.memoryDisabled)
    const turnFiles =
      input.files ?? (current.files ? (MediaRef.array().safeParse(JSON.parse(current.files)).data ?? []) : [])
    const stop = new AbortController()
    answering.set(input.id, stop)
    const trace = options.observer?.start({
      name: 'answer-chat-message',
      session: `chat-topic-${current.topic}`,
      metadata: { feature: 'chat', turn: input.id, temporary },
      input: input.question,
    })
    let error: string | undefined
    let activeMode: Picture['mode'] | undefined = input.image?.mode
    try {
      const pendingCompaction = compactingTopics.get(current.topic)
      if (pendingCompaction) {
        await pendingCompaction.catch(() => null)
      }
      if (stop.signal.aborted || !db.open) return

      const key = currentModelKey()
      const forceText = Boolean(key && nonVisionModels.has(key))
      let picture: Picture | undefined
      if (input.image) {
        const prepared = await options.picture?.(input.image.id, input.image.mode, stop.signal)
        if (stop.signal.aborted) return
        if (!prepared || typeof prepared === 'string') {
          const message = typeof prepared === 'string' ? prepared : '图片读取失败，请重新选择或重试。'
          db.transaction(() => {
            db.prepare("UPDATE turns SET state='interrupted',failure=? WHERE id=? AND state='writing'").run(
              JSON.stringify({ kind: 'other', message }),
              input.id,
            )
          }).immediate()
          return
        }
        picture = forceText && prepared.mode === 'vision' ? await extractImageText(input.image.id, stop.signal) : prepared
        if (stop.signal.aborted) return
        activeMode = picture.mode
      }

      const safeNames = topicSafeFileNames(current.topic, turnFiles, input.id)
      const currentPointers = turnFiles.length ? await resolvePointersForFiles(turnFiles, safeNames) : []
      if (stop.signal.aborted || !db.open) return
      const baseExpanded = input.question
      const expandedPrompt = currentPointers.length ? `${currentPointers.join('\n')}\n${baseExpanded}` : baseExpanded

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
      const turnTaint: TurnTaint = {
        taintedByExternal: false,
        history: taintedHistory || hasAttachmentInput ? historyPermission(input.question) : undefined,
      }
      const turnUnattended = Boolean(
        turnOptions?.unattended ||
        (turnOptions?.channel && turnOptions.channel !== 'web') ||
        options.unattended ||
        (options.channel && options.channel !== 'web'),
      )
      const observations = createObservationLog()
      const activeTools = chatTools(
        controlTask, input.id, temporary, current.topic, turnFiles, turnTaint, turnUnattended, observations,
      )
      const wrappedForEstimate = wrapToolsWithSpillover(activeTools, spilloverStore)
      const { system: stableSystem } = await resolveStableSystemPrefix({
        topic: current.topic,
        prompt: expandedPrompt,
        memoryScope,
        toolNames: wrappedForEstimate.map((t) => t.name),
        background: false,
        turnId: input.id,
        now: chatClock(),
      })
      const systemTokens = estimateTextTokens(stableSystem)
      const toolsTokens = estimateToolsTokens(wrappedForEstimate)
      const budgetTokens = resolveTopicContextBudget(options.compactionBudget)
      const tailBudgetTokens = resolveTailTokenBudget(budgetTokens, options.compactionTailTokens)
      let rawRecent = recent(current.topic, input.id)
      const preEstimate = computeTopicContextEstimate(db, {
        topic: current.topic,
        systemTokens,
        toolsTokens,
        renderedMessages: rawRecent,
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
        rawRecent = recent(current.topic, input.id)
      }

      const replayBudgetBytes = isArchivedReplayTurn(db, current.topic, input.id)
        ? ARCHIVED_REPLAY_MAX_BYTES
        : undefined
      const recentWithPointers = rawRecent.some((msg) => msg.role === 'user' && msg.files?.length)
        ? await Promise.all(
            rawRecent.map(async (msg) => {
              if (msg.role !== 'user' || !msg.files?.length) return msg
              const pointers = await resolvePointersForFiles(msg.files, safeNames)
              return {
                ...msg,
                content: `${pointers.join('\n')}\n${msg.content}`,
              }
            }),
          )
        : rawRecent
      if (stop.signal.aborted || !db.open) return

      const messages = await resolveRecentImages(
        recentWithPointers,
        options.picture,
        stop.signal,
        forceText,
        replayBudgetBytes,
      )
      if (stop.signal.aborted || !db.open) return
      db.prepare("UPDATE turns SET answer='',activity='[]' WHERE id=? AND state='writing'").run(input.id)

      let firstPromptTokens = 0
      let lastPromptTokens = 0
      let lastCompletionTokens = 0
      let sumCompletionTokens = 0
      let sumTotalTokens = 0
      const resetTurnUsage = () => {
        firstPromptTokens = 0
        lastPromptTokens = 0
        lastCompletionTokens = 0
        sumCompletionTokens = 0
        sumTotalTokens = 0
      }
      const recordTurnUsage = (u: ConverseUsage) => {
        if (u.promptTokens > 0) {
          if (firstPromptTokens === 0) firstPromptTokens = u.promptTokens
          lastPromptTokens = u.promptTokens
        }
        if (u.completionTokens > 0) {
          lastCompletionTokens = u.completionTokens
          sumCompletionTokens += u.completionTokens
        }
        if (u.totalTokens > 0) {
          sumTotalTokens += u.totalTokens
        }
      }

      let toolUsedVision = false
      let effectivePicture = picture
      db.prepare("UPDATE turns SET answer='',tainted=?,history_tainted=? WHERE id=? AND state='writing'").run(
        Number(turnTaint.taintedByExternal),
        Number(Boolean(taintedHistory || hasAttachmentInput)),
        input.id,
      )
      try {
        await respond(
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
        activeMode = fallbackPicture?.mode
        const fallbackMessages = await resolveRecentImages(
          recentWithPointers,
          options.picture,
          stop.signal,
          true,
          replayBudgetBytes,
        )
        if (stop.signal.aborted) return
        resetTurnUsage()
        db.prepare("UPDATE turns SET answer='',activity='[]',artifacts='[]' WHERE id=? AND state='writing'").run(input.id)
        await respond(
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
        )
      }
      if (stop.signal.aborted || !db.open) return

      const settledDone = db
        .transaction((): boolean => {
          const settled = db.prepare('SELECT rowid, compacted, answer, artifacts, state FROM turns WHERE id=?').get(input.id) as
            | { rowid: number; compacted: number; answer: string; artifacts: string; state: string }
            | undefined
          if (!settled || settled.state !== 'writing') return false
          const answerText = settled.answer ?? ''
          const nextState = answerText.trim().length > 0 || settled.artifacts !== '[]' ? 'done' : 'interrupted'
          const turnEstimate = estimateTurnTokens({
            question: input.question,
            answer: answerText,
            hasVisionImage: effectivePicture?.mode === 'vision',
            fileCount: turnFiles.length,
          })
          const topicCompactedThrough = (
            db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id = ?').pluck().get(current.topic) as
              | number
              | undefined
          ) ?? 0
          const invalidatedArchive =
            settled.compacted === 1 || (topicCompactedThrough > 0 && settled.rowid <= topicCompactedThrough)
          db.prepare(
            `UPDATE turns
           SET state = ?,
               compacted = CASE WHEN ? THEN 0 ELSE compacted END,
               prompt_tokens = ?,
               completion_tokens = ?,
               total_tokens = ?,
               estimated_tokens = ?
           WHERE id = ? AND state = 'writing'`,
          ).run(
            nextState,
            Number(invalidatedArchive),
            lastPromptTokens,
            sumCompletionTokens,
            sumTotalTokens || lastPromptTokens + sumCompletionTokens,
            turnEstimate,
            input.id,
          )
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
            if (!invalidatedArchive && firstPromptTokens > 0) {
              const completionDelta = lastCompletionTokens > 0 ? lastCompletionTokens : estimateTextTokens(answerText) + 6
              db.prepare(
                `UPDATE chat_topics
               SET anchor_turn_id = ?,
                   anchor_prompt_tokens = ?,
                   estimated_tokens = ?,
                   updated = ?
               WHERE id = ?`,
              ).run(input.id, firstPromptTokens, firstPromptTokens + completionDelta, settledNow, current.topic)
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
      model.report(failure)
      error = failure.message
      db.transaction(() => {
        db.prepare("UPDATE turns SET state='interrupted',failure=? WHERE id=? AND state='writing'").run(
          JSON.stringify(failure),
          input.id,
        )
      }).immediate()
    } finally {
      if (answering.get(input.id) === stop) answering.delete(input.id)
      if (db.open) {
        db.transaction(() => {
          const row = db.prepare('SELECT rowid, compacted FROM turns WHERE id=?').get(input.id) as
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

  return { produce, triggerTopicCompaction, compactingTopics }
}
