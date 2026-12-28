import { finishSandboxInTx, recordSandboxInTx } from '../inbox/index.js'
import { logSandboxInTx } from '../session-log/index.js'
import { rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { assertSafeModelText, assertSafeOutputStream, isSecretFailure, SECRET_TRIPWIRE, trackSecrets } from '../../inference-guard.js'
import { plainMarkdown, telegramMessages } from '../../outbound-markdown.js'
import { singleFlight } from '../../single-flight.js'
import { assertSafeAttachmentMetadata } from '../artifacts/index.js'
import { beginArtifactAttempt, type ArtifactAttempt } from './artifact-attempt.js'
import { estimateTurnTokens } from './compaction.js'
import type { ChatRuntime } from './runtime.js'
import type { turnUsage } from './turn-output.js'

// The private fallback and the reviewed summary use the same turn. Recovery
// always verifies the files and never replays the script or the summarizer.
export type SandboxCompletion = {
  turnId: string
  topic: number
  jobId: string
  question: string
  answer: string
  failure: string | null
  memoryDisabled: number
  originTurnId?: string
  delegationId?: string
  totals: ReturnType<typeof turnUsage>['totals']
  outputs: { attachmentId: string; title: string; artifactId?: string; created?: boolean }[]
}

const outputUnavailable = '沙盒输出文件已删除或不可用，本次未能交付。'
type Secrets = ReturnType<typeof trackSecrets>

export function releaseSandboxOutputs({ options }: ChatRuntime, ids: Set<string>) {
  // Ownership, shared drafts and remaining references are checked by the stores.
  if (options.artifacts) return options.artifacts.discardUnpublished([], ids)
  for (const id of ids) {
    const path = options.attachments?.releaseArtifactBlob(id)
    if (path) rmSync(path, { force: true })
  }
}

export function checkSandboxText(answer: string, secrets: readonly string[]) {
  assertSafeModelText(answer, secrets)
  // Formatting and download-name normalization can join fragments absent from the raw output.
  assertSafeModelText(plainMarkdown(answer), secrets)
  for (const part of telegramMessages(answer)) {
    assertSafeModelText(part.text, secrets)
    assertSafeModelText(part.fallback, secrets)
  }
}

export async function checkSandboxFiles(
  { options }: ChatRuntime,
  outputs: readonly (SandboxCompletion['outputs'][number] & { version?: number; summary?: string })[],
  secrets: readonly string[], signal?: AbortSignal,
) {
  const versions = new Map<string, { version: number; attachmentId: string }>()
  for (const output of outputs) {
    signal?.throwIfAborted()
    assertSafeModelText(output.title, secrets)
    const preview = options.artifacts?.previewAttachment(output)
    if (options.artifacts && !preview) return outputUnavailable
    if (preview) {
      const id = output.artifactId ?? output.attachmentId
      const prior = versions.get(id)
      const version = output.version ?? (prior?.attachmentId === output.attachmentId ? prior.version : (prior?.version ?? 0) + 1)
      versions.set(id, { version, attachmentId: output.attachmentId })
      assertSafeAttachmentMetadata(preview, secrets, version, id)
      if (preview.content !== null) {
        assertSafeModelText(preview.content, secrets)
        assertSafeModelText(Buffer.from(preview.content).toString('latin1'), secrets)
        continue
      }
    }
    // Non-inline originals may still contain UTF-8. Check the verified stream
    // with enough overlap to catch credentials split across chunk boundaries.
    const original = await (preview ? preview.openOriginal(signal) : options.attachments?.download(output.attachmentId, { signal }))
    if (!original) return outputUnavailable
    try {
      assertSafeModelText(original.file.name, secrets)
      await assertSafeOutputStream(original.stream, original.file.bytes, secrets, undefined, signal)
    } finally {
      original.stream.destroy()
    }
  }
  return null
}

async function review(runtime: ChatRuntime, result: SandboxCompletion, tracker: Secrets, signal?: AbortSignal) {
  let failure = result.failure
  if (!failure) {
    try {
      let secrets: readonly string[]
      do {
        secrets = tracker.refresh()
        checkSandboxText(result.answer, secrets)
        failure = await checkSandboxFiles(runtime, result.outputs, secrets, signal)
      } while (!failure && tracker.refresh() !== secrets)
    } catch (cause) {
      if (signal?.aborted) return
      if (!isSecretFailure(cause)) throw cause
      failure = cause.message
    }
  }
  return failure ? { ...result, failure, answer: '', outputs: [] } : result
}

function serialize({ turnId, topic, ...snapshot }: SandboxCompletion) {
  return JSON.stringify(snapshot)
}

export function saveSandboxCompletion({ db, chatClock }: ChatRuntime, result: SandboxCompletion) {
  const payload = serialize(result)
  db.transaction(() => {
    const saved = db.prepare(`INSERT INTO sandbox_completions(turnId,topic,payload) VALUES(?,?,?)
      ON CONFLICT(turnId) DO UPDATE SET payload=excluded.payload
      WHERE topic=excluded.topic AND payload->>'jobId'=excluded.payload->>'jobId'`)
      .run(result.turnId, result.topic, payload)
    if (!saved.changes) throw Error('沙盒后台结果未保存')
    recordSandboxInTx(db, result.turnId, result.topic, chatClock())
  }).immediate()
  return payload
}

function settle(runtime: ChatRuntime, result: SandboxCompletion, payload: string, drafts?: ArtifactAttempt) {
  const { db, chatClock, emitMainDeliveryInTx, emitMainDelivery } = runtime
  const { turnId, topic, question, failure, jobId, originTurnId } = result
  const answer = failure ?? result.answer
  const at = chatClock()
  const delivery = db.transaction(() => {
    // Dequeue and publish together. A concurrent recovery or deleted topic leaves nothing to claim.
    if (!db.prepare('DELETE FROM sandbox_completions WHERE turnId=? AND topic=? AND payload=?')
      .run(turnId, topic, payload).changes) return null
    const currentOriginDisabled = originTurnId
      ? Number(Boolean(db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(originTurnId)))
      : 0
    const memoryDisabled = Boolean(result.memoryDisabled || currentOriginDisabled)
    const { lastPrompt, input, output, cacheRead, cacheWrite, total } = result.totals
    db.prepare(
      `INSERT INTO turns(id,question,topic,created,answer,prompt_tokens,completion_tokens,total_tokens,
        input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,
        estimated_tokens,state,kind,tainted,memoryDisabled,failure)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'done','task',1,?,?)`,
    ).run(
      turnId, question, topic, at, answer, lastPrompt, output, total, input, output, cacheRead, cacheWrite,
      estimateTurnTokens({ question, answer }), Number(memoryDisabled),
      failure ? JSON.stringify({ kind: 'other', message: failure }) : null,
    )
    finishSandboxInTx(db, turnId, topic, at)
    logSandboxInTx(db, turnId, topic, at, answer, Boolean(failure))
    db.prepare('UPDATE chat_topics SET updated=? WHERE id=?').run(at, topic)
    const artifacts = !failure && drafts ? drafts.publish() : []
    runtime.options.notify?.({
      kind: 'sandbox', topic, memoryDisabled, title: failure ? '后台任务未完成' : '后台任务已完成',
      body: [answer.slice(0, 160), ...artifacts.map(a => a.title)].join(' · '), artifacts,
      dedupeKey: 'sandbox:' + turnId, action: turnId, onTime: false,
    })
    if (topic !== MAIN_TOPIC_ID || memoryDisabled) return null
    const event = { topic, memoryDisabled, turnId, question, answer, artifacts, backgroundJobId: jobId, at }
    emitMainDeliveryInTx(event)
    return event
  }).immediate()
  if (delivery) emitMainDelivery(delivery)
}

export async function submitSandboxCompletion(
  runtime: ChatRuntime, result: SandboxCompletion, drafts?: ArtifactAttempt, tracker = trackSecrets(runtime.forbiddenSecrets),
  signal?: AbortSignal,
) {
  const { db } = runtime
  const { topic } = result
  const originals = new Set(result.outputs.map(file => file.attachmentId))
  async function stage() {
    const reviewed = await review(runtime, result, tracker, signal)
    if (!reviewed || signal?.aborted || !db.open || !db.prepare('SELECT 1 FROM chat_topics WHERE id=?').get(topic)) return
    result = reviewed
    return saveSandboxCompletion(runtime, result)
  }
  function releaseRejected() {
    if (result.failure) {
      drafts?.discard()
      releaseSandboxOutputs(runtime, originals)
    }
  }
  let payload
  try {
    payload = await stage()
  } catch {
    console.error('沙盒后台结果暂时无法保存，将重试写入')
    // Retain the draft outside the FIFO. Recovery re-enters the topic queue to publish it.
    return async () => {
      for (let backoff = 250; db.open; backoff = Math.min(30_000, backoff * 2)) {
        await delay(backoff, undefined, { ref: false })
        if (!db.open) return
        try {
          await stage()
        } catch {
          continue
        }
        releaseRejected()
        return
      }
    }
  }
  if (!payload || signal?.aborted) return
  releaseRejected()
  try {
    settle(runtime, result, payload, drafts)
  } catch {
    console.error('沙盒后台结果结算失败，将重试交付')
  }
}

export function openSandboxRecovery(runtime: ChatRuntime) {
  const rejectedTurns = new Set<string>()
  return singleFlight(() => recoverSandboxCompletions(runtime, rejectedTurns))
}

async function recoverSandboxCompletions(runtime: ChatRuntime, rejectedTurns: Set<string>) {
  const { db, options, enqueueTopicTask } = runtime
  const pending = db.prepare<[], { turnId: string; topic: number }>(
    `SELECT c.turnId,c.topic FROM sandbox_completions c JOIN event_inbox i ON i.dedupe_key='sandbox:'||c.turnId
      WHERE i.source='sandbox' AND i.source_class='system' AND i.state='pending' ORDER BY i.seq`,
  ).all()
  // Topic deletion also drops its pending completions.
  for (const id of rejectedTurns) if (!pending.some(row => row.turnId === id)) rejectedTurns.delete(id)
  const settled = await Promise.allSettled(pending.map(({ turnId, topic }) => enqueueTopicTask(topic, null, async signal => {
    if (!db.open) return
    let payload = db.prepare('SELECT payload FROM sandbox_completions WHERE turnId=?').pluck().get(turnId) as string | undefined
    if (!payload) return
    const pendingResult: SandboxCompletion = { ...JSON.parse(payload), turnId, topic }
    const result = await review(runtime, rejectedTurns.has(turnId)
      ? { ...pendingResult, failure: SECRET_TRIPWIRE } : pendingResult, trackSecrets(runtime.forbiddenSecrets), signal)
    if (!result || signal.aborted || !db.open) return
    if (result.failure && (pendingResult.answer || pendingResult.outputs.length || !pendingResult.failure)) {
      // Commit rejection independently. An outbox rollback must never restore unsafe output.
      if (result.failure === SECRET_TRIPWIRE) rejectedTurns.add(turnId)
      const safe = serialize(result)
      if (!db.prepare('UPDATE sandbox_completions SET payload=? WHERE turnId=? AND topic=? AND payload=?')
        .run(safe, turnId, topic, payload).changes) return
      rejectedTurns.delete(turnId)
      payload = safe
      releaseSandboxOutputs(runtime, new Set(pendingResult.outputs.map(file => file.attachmentId)))
    }
    const drafts = options.artifacts && beginArtifactAttempt(options.artifacts)
    try {
      for (const output of result.outputs) {
        if (!output.artifactId) continue
        if (!drafts) throw Error('产物服务尚未就绪')
        drafts.registerAttachment({ ...output, turnId, delegationId: result.delegationId }, output.created)
      }
      settle(runtime, result, payload, drafts)
    } finally {
      drafts?.discard()
    }
  })))
  const failed = settled.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
}
