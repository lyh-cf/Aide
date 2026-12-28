import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { MemoryConsiderResult, MemoryDeletionImpact, MemoryOrigin, MemoryRecord, MemoryTier } from '@aide/contracts'
import { memoryOptOut } from './consent.js'
import { keywordFeatures } from '../../keywords.js'
import { resolveClarificationReply } from '../clarification/index.js'
import {
  LOCAL_MODEL_KEY,
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalBatchSync,
  embedLocalTextAsync,
  embedLocalTextSync,
  getLocalEmbedderPid,
  invokeNativeAsyncForTest,
  isLocalSemanticAvailable,
  mmrSelectWithBudget,
  normalizeSemanticText,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  serializeEmbedding,
  shutdownLocalEmbedder,
  warmLocalSemanticAsync,
  type HybridScoredItem,
  type ParsedEmbedding,
} from './embedder.js'
export {
  LOCAL_MODEL_KEY,
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalBatchSync,
  embedLocalTextAsync,
  embedLocalTextSync,
  getLocalEmbedderPid,
  invokeNativeAsyncForTest,
  isLocalSemanticAvailable,
  keywordFeatures,
  mmrSelectWithBudget,
  normalizeSemanticText,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  serializeEmbedding,
  shutdownLocalEmbedder,
  warmLocalSemanticAsync,
  type HybridScoredItem,
  type ParsedEmbedding,
}
export type MemoryInputValue = {
  text: string
  quote: string
  scope?: 'exchange' | 'delegation' | 'global'
  tier?: MemoryTier
  origin?: MemoryOrigin
  topicKey?: string
  importance?: number
  triggers?: string[]
  delegation?: string
  exchange?: string
  source: 'user' | 'click' | 'other-resume' | 'model'
  sourceTurn?: string
  validUntil?: number
  supersedes?: string
}
export type ConsiderOptions = {
  approvalId?: string
  fresh?: boolean
  origin?: MemoryOrigin
  fromCheckpoint?: boolean
  canSupersede?: (target: typeof MemoryRecord._output) => boolean
}
import { normalizeTriggers, composeEmbeddingText, openRecall, type MemoryOptions } from './recall.js'
import {
  canonicalSlotKey,
  extractResidenceEvidenceClause,
  inferCoreTopicKey,
  isResidenceMemory,
  isTemporaryStayText,
  normalizeTopicKey,
  openSupersession,
  sanitizeRequestedTopicKey,
} from './supersede.js'
export {
  canonicalSlotKey,
  extractResidenceEvidenceClause,
  inferCoreTopicKey,
  isResidenceMemory,
  isTemporaryStayText,
  normalizeTopicKey,
  sanitizeRequestedTopicKey,
}
export { candidateSlotKey, slotEmbeddingInputs } from './supersede.js'
export type { CloudEmbedService, MemoryOptions } from './recall.js'
interface MemoryRow extends Omit<typeof MemoryRecord._output, 'triggers'> {
  triggers: string
  embedding: Buffer | null
  embeddingModel: string | null
}
const record = (row: MemoryRow) => MemoryRecord.parse(row)
function currentRecord(row: MemoryRow, now: number) {
  const item = record(row)
  if (item.status === 'active' && item.validUntil !== null && item.validUntil <= now) item.status = 'expired'
  return item
}
function isCore(item?: { tier: string } | null) {
  return item?.tier === 'core'
}
const fingerprint = (text: string) => createHash('sha256').update(text.trim().toLowerCase()).digest('hex')
/** A resolved option is task context. Only free text can serve as a verbatim owner statement. */
export function clarificationOwnerText(db: Database.Database, turnId: string) {
  return resolveClarificationReply(db, turnId)?.ownerText
}
export { memoryOptOut, stopRememberingPattern } from './consent.js'
export { factGroundedInQuote } from './supersede.js'
export { factTokens, normalizeFactText, ownerWords, substantiveFactTokens } from './facts.js'
const sentenceBreak = /(?<=[。！？；!?;])|(?<=\.)(?![\p{L}\p{N}_])|\n/u
export function verifyOwnerQuote(question: string, quote: string): boolean {
  if (!question || !quote) return false
  if (question.includes(quote)) return true
  const nq = normalizeSemanticText(quote)
  if (nq.length < 2) return false
  return normalizeSemanticText(question).includes(nq)
}
const memorySearchRows = `SELECT rowid,id,text,triggers_text,cjk_bigrams(text||char(10)||triggers_text) AS bigrams
  FROM (SELECT rowid,id,text,COALESCE((
    SELECT group_concat(value,' ') FROM json_each(CASE WHEN json_valid(triggers) THEN triggers ELSE '[]' END)
    WHERE type='text' AND typeof(key)='integer'
  ),'') AS triggers_text FROM memories)`
const indexMemoryRows = `INSERT INTO memories_fts(rowid,memory_id,text,triggers_text,bigrams) ${memorySearchRows}`
export function reconcileMemorySearchIndex(db: Database.Database) {
  return db.transaction(() => {
    const drift = db.prepare(`SELECT 1 FROM (${memorySearchRows}) expected
      LEFT JOIN memories_fts f ON f.rowid=expected.rowid
      WHERE f.rowid IS NULL OR (f.memory_id,f.text,f.triggers_text,f.bigrams) IS NOT
        (expected.id,expected.text,expected.triggers_text,expected.bigrams)
      UNION ALL
      SELECT 1 FROM memories_fts f LEFT JOIN memories m ON m.rowid=f.rowid
      WHERE m.rowid IS NULL LIMIT 1`).get()
    if (!drift) return false
    db.exec(`DELETE FROM memories_fts; ${indexMemoryRows}`)
    return true
  }).immediate()
}
export function openMemory(db: Database.Database, options: MemoryOptions = {}) {
  const clock = options.clock ?? Date.now
  let revocationCounter = 0
  const embeddings = openRecall(db, options)
  const {
    invalidateDocument,
    enqueueDocument,
    resolveImmediateEmbedding,
    ftsBoostMap,
    modelCandidates,
    contextForModel,
    recall,
    recallAsync,
    resolveDocumentEmbedding,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
    syncEmbeddings,
  } = embeddings
  const { supersede, updateInline, promote, matchingCore } = openSupersession(
    db,
    embeddings,
    from,
    suppress,
    syncMemoryFts,
    bumpRevocation,
  )
  const revocationListeners = new Set<(sourceTurn?: string) => void>()
  function bumpRevocation(sourceTurn?: string) {
    revocationCounter++
    for (const listener of revocationListeners) listener(sourceTurn)
  }
  function syncMemoryFts(id: string) {
    db.prepare('DELETE FROM memories_fts WHERE memory_id=?').run(id)
    db.prepare(indexMemoryRows + ' WHERE id=?').run(id)
  }
  const byId = db.prepare<[string], MemoryRow>('SELECT * FROM memories WHERE id=?')
  function from(id: string) {
    const row = byId.get(id)
    return row ? currentRecord(row, clock()) : null
  }
  function list() {
    const now = clock()
    return db
      .prepare<[], MemoryRow>('SELECT * FROM memories ORDER BY rowid DESC')
      .all()
      .map((row) => currentRecord(row, now))
  }
  function suppress(text: string, reason: string, at: number) {
    const key = fingerprint(text)
    if (
      db
        .prepare('UPDATE memory_suppressions SET reason=?,createdAt=MAX(createdAt,?) WHERE fingerprint=?')
        .run(reason, at, key).changes
    )
      return
    if (db.prepare('INSERT INTO memory_suppressions(id,fingerprint,reason,createdAt) VALUES(?,?,?,?)').run(
      randomUUID(),
      key,
      reason,
      at,
    ).changes !== 1) throw Error('记忆抑制记录未提交')
  }
  function suppressEntry(item: { text: string; quote?: string | null }, reason: string, at: number) {
    suppress(item.text, reason, at)
    if (item.quote && item.quote.trim() && fingerprint(item.quote) !== fingerprint(item.text)) {
      suppress(item.quote, reason, at)
    }
  }
  function scopeRows(input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null }) {
    if (input.scope === 'global')
      return input.scopeRef
        ? []
        : db.prepare<[], MemoryRow>("SELECT * FROM memories WHERE scope='global' AND scopeRef IS NULL").all()
    if (!input.scopeRef) return []
    return db.prepare<[string, string], MemoryRow>('SELECT * FROM memories WHERE scope=? AND scopeRef=?')
      .all(input.scope, input.scopeRef)
  }
  function impact(input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null }) {
    const now = clock()
    const rows = scopeRows(input).map((row) => currentRecord(row, now))
    const count = (status: string) => rows.filter((row) => row.status === status).length
    const active = count('active')
    const expired = count('expired')
    const superseded = count('superseded')
    const forgotten = count('forgotten')
    const sourceTurns = new Set(rows.map((row) => row.sourceTurn).filter(Boolean)).size
    const supersessions = rows.filter((row) => row.supersedes).length
    const label = input.scope === 'global' ? '长期' : input.scope === 'delegation' ? '委托' : '交流'
    const scopeRef = input.scope === 'global' ? null : (input.scopeRef ?? null)
    return MemoryDeletionImpact.parse({
      scope: input.scope,
      scopeRef,
      canDelete: rows.length > 0,
      reason: rows.length > 0 ? null : '该范围内没有可删除的记忆',
      memories: rows.length,
      active,
      expired,
      superseded,
      forgotten,
      sourceTurns,
      supersessions,
      effects: [
        `原始记忆：永久删除 ${rows.length} 条${label}记忆的原文与原话依据（生效 ${active}、已过期 ${expired}、已取代 ${superseded}、已遗忘 ${forgotten}）。`,
        `引用：删除 ${rows.length} 条原始记忆与 ${supersessions} 条取代关系；保留 ${sourceTurns} 个来源对话和委托本身，不修改其他范围的记忆。`,
        '索引：同步清理对应的全文与语义向量索引；之后重建只会读取剩余有效记忆。',
        '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理；已发送给模型提供方的请求无法撤回。',
        '对话：保留原消息与附件，只删除所选范围的个人记忆原文。',
        '防重建：保留不可逆的事实抑制指纹，使迟到提取任务不能重新写入这些记忆。',
      ],
    })
  }
  function planWrite(input: MemoryInputValue, callOptions: ConsiderOptions, preview = false) {
    const origin: MemoryOrigin = callOptions.origin ?? input.origin ?? 'owner'
    if (origin === 'owner' && input.source !== 'user')
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '只有用户明确陈述可形成记忆；点击、他人简历与模型建议不写入',
      })
    const fpText = fingerprint(input.text)
    const fpQuote = fingerprint(input.quote || input.text)
    const forgottenBySuppression = db
      .prepare("SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint IN (?, ?) AND reason!='superseded'")
      .pluck()
      .get(fpText, fpQuote) as number | null
    const supersededBySuppression = db
      .prepare("SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint IN (?, ?) AND reason='superseded'")
      .pluck()
      .get(fpText, fpQuote) as number | null
    const forgottenByRow = db
      .prepare(
        "SELECT MAX(COALESCE(validUntil, created)) FROM memories WHERE status='forgotten' AND (lower(trim(text))=lower(trim(@t)) OR lower(trim(quote))=lower(trim(@t)) OR lower(trim(text))=lower(trim(@q)) OR lower(trim(quote))=lower(trim(@q)))",
      )
      .pluck()
      .get({ t: input.text, q: input.quote || input.text }) as number | null
    const forgottenAt =
      forgottenBySuppression !== null && forgottenByRow !== null
        ? Math.max(forgottenBySuppression, forgottenByRow)
        : (forgottenBySuppression ?? forgottenByRow)
    const spokenTurn = input.sourceTurn
      ? (db.prepare('SELECT rowid, created FROM turns WHERE id=?').get(input.sourceTurn) as
          | { rowid: number; created: number }
          | undefined)
      : undefined
    const spokenAt = spokenTurn?.created
    if (forgottenAt !== null && !callOptions.fresh && !(spokenAt !== undefined && spokenAt > forgottenAt))
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '该事实已遗忘或纠正，迟到提取不能重新写入',
      })
    if (supersededBySuppression !== null && !callOptions.fresh) {
      let newerThanSupersession = spokenAt !== undefined && spokenAt > supersededBySuppression
      if (!newerThanSupersession && spokenTurn !== undefined) {
        const latestSuperseder = db
          .prepare(
            `SELECT n.sourceTurn AS turnId, n.created AS created, t.rowid AS turnRowid
             FROM memories m
             JOIN memories n ON n.id = m.supersededBy
             LEFT JOIN turns t ON t.id = n.sourceTurn
             WHERE m.status='superseded'
               AND (lower(trim(m.text))=lower(trim(@t)) OR lower(trim(m.quote))=lower(trim(@t))
                    OR lower(trim(m.text))=lower(trim(@q)) OR lower(trim(m.quote))=lower(trim(@q)))
             ORDER BY COALESCE(t.rowid, 0) DESC, n.rowid DESC LIMIT 1`,
          )
          .get({ t: input.text, q: input.quote || input.text }) as
          | { turnId: string | null; created: number; turnRowid: number | null }
          | undefined
        if (latestSuperseder && latestSuperseder.turnRowid !== null && spokenTurn.rowid > latestSuperseder.turnRowid) {
          newerThanSupersession = true
        }
      }
      if (!newerThanSupersession) {
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '该事实已遗忘或纠正，迟到提取不能重新写入',
        })
      }
    }
    const contextTurnIds = new Set(
      [input.sourceTurn, input.exchange].filter((id): id is string => typeof id === 'string' && id.length > 0),
    )
    for (const turnId of contextTurnIds) {
      const disabled = db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(turnId)
      if (disabled === 1)
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '临时交流禁止写入个人记忆；历史与附件仍保留',
        })
    }
    const reply = input.sourceTurn ? resolveClarificationReply(db, input.sourceTurn) : undefined
    const turnQuestion = reply ? reply.quoteContext(input.quote) : input.sourceTurn
      ? (db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(input.sourceTurn) as string | undefined)
      : undefined
    if (origin === 'owner' && input.sourceTurn) {
      // Only an exact, claimed decision may authorize the proposal shown on a card.
      const approved = callOptions.approvalId && db.inTransaction && db.prepare(`
        SELECT 1 FROM deferred_calls d JOIN event_inbox i ON i.dedupe_key='defer:'||d.id
        WHERE d.id=? AND d.turn_id=? AND d.tool_name='remember' AND d.kind='taint_approval'
          AND d.status='approved' AND i.state='claimed' AND d.effect_result_json IS NULL
          AND json_extract(d.command_json,'$.input')=json(?)`).get(callOptions.approvalId,input.sourceTurn,JSON.stringify(input))
      if (typeof turnQuestion !== 'string' || (!preview && !approved && !verifyOwnerQuote(turnQuestion, input.quote)) ||
          memoryOptOut(reply?.scopeText ?? turnQuestion)(input.quote, input.text, input.topicKey))
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '异步候选必须能在用户原话中逐字核验',
        })
    }
    if (origin !== 'owner' && input.supersedes) {
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '外部线索与模型推断不得覆盖或取代已有记忆',
      })
    }
    const scope = input.scope ?? (input.delegation ? 'delegation' : input.exchange ? 'exchange' : 'global')
    if (scope === 'delegation' && !input.delegation)
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '请指定这条偏好所属的委托',
      })
    let scopeRef: string | null = null
    if (scope === 'delegation') scopeRef = input.delegation!
    if (scope === 'exchange') {
      scopeRef = input.exchange ?? input.sourceTurn ?? 'current'
      if (!input.exchange && !input.sourceTurn)
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '当前交流记忆需要交流标识',
        })
    }
    const tier: MemoryTier =
      origin !== 'owner' || scope !== 'global' || input.validUntil !== undefined ? 'episodic' : (input.tier ?? 'core')
    const supportingSentence =
      turnQuestion && input.quote
        ? (turnQuestion
            .split(sentenceBreak)
            .find((part) => part.includes(input.quote)) ?? '')
        : ''
    const residenceClause = supportingSentence
      ? extractResidenceEvidenceClause(supportingSentence, input.quote)
      : ''
    const residenceEvidence = [input.text, input.quote, residenceClause].filter(Boolean).join('\n')
    const requestedTopicKey = sanitizeRequestedTopicKey(input.topicKey, residenceEvidence)
    const inferredSlot = inferCoreTopicKey(input.text)
    const safeInferredSlot =
      inferredSlot === 'slot:residence_city' && isTemporaryStayText(residenceEvidence) ? null : inferredSlot
    const effectiveTopicKey =
      tier === 'core' && origin === 'owner' ? (requestedTopicKey ?? safeInferredSlot) : requestedTopicKey
    if (input.supersedes && isTemporaryStayText(residenceEvidence)) {
      const targetOld = from(input.supersedes)
      if (targetOld && isResidenceMemory(targetOld.topicKey, targetOld.text)) {
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '临时差旅或酒店住宿不能覆盖常驻城市画像',
        })
      }
    }
    // The delivery check reads targets now. Execution resolves them again under the write lock.
    function replacements(now: number) {
      const explicitOld = input.supersedes ? from(input.supersedes) : null
      if (input.supersedes && (!explicitOld || explicitOld.status !== 'active')) return null
      const matches = tier === 'core' ? matchingCore(input.text, effectiveTopicKey, now, '', residenceEvidence) : []
      if (callOptions.fromCheckpoint && input.sourceTurn && matches.length) {
        // An older checkpoint cannot roll back a later correction, including an inline edit or one made while the model was running.
        const rowid = db.prepare('SELECT rowid FROM turns WHERE id=?').pluck()
        const incoming = Number(rowid.get(input.sourceTurn))
        if (
          matches.some((item) => {
            if (item.sourceTurn) {
              if (item.validFrom > item.created && spokenAt !== undefined && item.validFrom > spokenAt) return true
              return Number(rowid.get(item.sourceTurn)) > incoming
            }
            return Math.max(item.validFrom, item.created) >= (spokenAt ?? 0)
          })
        )
          return null
      }
      const toSupersede = explicitOld ? [explicitOld, ...matches.filter((item) => item.id !== explicitOld.id)] : matches
      if (callOptions.canSupersede && !toSupersede.every(callOptions.canSupersede)) return null
      return { explicitOld, toSupersede }
    }
    return { origin, scope, scopeRef, tier, effectiveTopicKey, spokenAt, fpText, fpQuote, replacements }
  }
  function canConsider(input: MemoryInputValue, callOptions: ConsiderOptions & { preview?: boolean } = {}) {
    const plan = planWrite(input, callOptions, callOptions.preview)
    if ('status' in plan) return false
    const now = clock()
    const targets = plan.replacements(now)
    if (!targets) return false
    if (callOptions.preview && !input.supersedes && targets.toSupersede.every(row => row.text === input.text)) {
      const duplicate = db.prepare(`SELECT 1 FROM memories WHERE status='active' AND text=? AND origin=?
        AND scope=? AND scopeRef IS ? AND tier=? AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
        AND (expiresAt IS NULL OR expiresAt>?) LIMIT 1`)
        .get(input.text, plan.origin, plan.scope, plan.scopeRef, plan.tier, now, now, now)
      if (duplicate) return false
    }
    return true
  }
  function consider(input: MemoryInputValue, callOptions: ConsiderOptions = {}) {
    const plan = planWrite(input, callOptions)
    if ('status' in plan) return plan
    const { origin, scope, scopeRef, tier, effectiveTopicKey, spokenAt, fpText, fpQuote } = plan
    const triggers = normalizeTriggers(input.triggers)
    const importance = Math.min(10, Math.max(1, Math.round(input.importance ?? 5)))
    const composedText = composeEmbeddingText(input.text, triggers)
    const immediateEmb = resolveImmediateEmbedding(composedText, tier)
    const now = clock()
    const id = randomUUID()
    const stored = db
      .transaction(() => {
        const targets = plan.replacements(now)
        if (!targets) return null
        const { explicitOld, toSupersede } = targets
        for (const oldItem of toSupersede) {
          if (db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(
            now,
            id,
            oldItem.id,
          ).changes !== 1) throw Error('记忆取代未提交')
          invalidateDocument(oldItem.id)
          if (oldItem.text.trim().toLowerCase() !== input.text.trim().toLowerCase()) {
            suppress(oldItem.text, 'superseded', spokenAt ?? now)
          }
        }
        db.prepare("DELETE FROM memory_suppressions WHERE fingerprint IN (?, ?) AND reason='superseded'").run(
          fpText,
          fpQuote,
        )
        const primaryOld = toSupersede[0]
        const finalTopicKey =
          tier === 'core' && origin === 'owner' ? (effectiveTopicKey ?? primaryOld?.topicKey ?? null) : effectiveTopicKey
        const expiresAt =
          explicitOld?.expiresAt == null
            ? (input.validUntil ?? null)
            : Math.min(explicitOld.expiresAt, input.validUntil ?? explicitOld.expiresAt)
        if (db.prepare(
          `INSERT INTO memories(
          id,scope,scopeRef,tier,origin,topicKey,supersededBy,importance,triggers,
          text,quote,source,sourceTurn,status,supersedes,validFrom,validUntil,expiresAt,
          created,embedding,embeddingModel
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          id,
          scope,
          scopeRef,
          tier,
          origin,
          finalTopicKey,
          null,
          importance,
          JSON.stringify(triggers),
          input.text,
          input.quote,
          origin === 'owner' ? input.source : 'model',
          input.sourceTurn ?? null,
          'active',
          primaryOld?.id ?? null,
          now,
          expiresAt,
          expiresAt,
          now,
          immediateEmb.blob,
          immediateEmb.modelKey,
        ).changes !== 1) throw Error('记忆写入未提交')
        syncMemoryFts(id)
        return { replacedCore: toSupersede.some(isCore) }
      })
      .immediate()
    if (!stored)
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '要取代的记忆不存在、已不再生效或与用户授权不符',
      })
    enqueueDocument(id)
    if (stored.replacedCore) bumpRevocation(callOptions.fresh || callOptions.fromCheckpoint ? undefined : input.sourceTurn)
    return MemoryConsiderResult.parse({
      status: 'stored',
      memory: from(id),
      reason: null,
    })
  }
  function forget(id: string, turn?: string) {
    const forgotten = db
      .transaction(() => {
        const item = from(id)
        if (!item || item.status === 'forgotten') return null
        const now = clock()
        if (db.prepare(
          "UPDATE memories SET status='forgotten',validUntil=?,forgottenTurn=COALESCE(?,forgottenTurn) WHERE id=? AND status!='forgotten'",
        ).run(Math.min(item.validUntil ?? now, now), turn ?? null, id).changes !== 1) throw Error('记忆遗忘未提交')
        suppress(item.text, 'forgotten', now)
        return item
      })
      .immediate()
    if (forgotten) invalidateDocument(id)
    if (isCore(forgotten)) bumpRevocation()
    return Boolean(forgotten)
  }
  function restore(id: string) {
    const restored = db
      .transaction(() => {
        const item = from(id)
        const now = clock()
        if (!item || item.status === 'active' || (item.expiresAt !== null && item.expiresAt <= now)) return null
        const next = (item.supersededBy ? byId.get(item.supersededBy) : undefined)
          ?? db.prepare<[string], MemoryRow>('SELECT * FROM memories WHERE supersedes=?').get(id)
        if (next?.status === 'superseded') return null
        if (next?.status === 'active') {
          db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
            Math.min(next.validUntil ?? now, now),
            next.id,
          )
          invalidateDocument(next.id)
          suppress(next.text, 'forgotten', now)
        }
        const previous = item.supersedes ? from(item.supersedes) : null
        if (previous?.status === 'active') {
          db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(
            now,
            id,
            previous.id,
          )
          invalidateDocument(previous.id)
          suppress(previous.text, 'superseded', now)
        }
        if (item.tier === 'core' && item.origin === 'owner') {
          const conflicts = matchingCore(item.text, item.topicKey, now, id)
          for (const c of conflicts) {
            db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
              Math.min(c.validUntil ?? now, now),
              c.id,
            )
            invalidateDocument(c.id)
            suppress(c.text, 'forgotten', now)
          }
        }
        db.prepare("UPDATE memories SET status='active',validUntil=expiresAt,supersededBy=NULL,contentRevision=contentRevision+1 WHERE id=?").run(id)
        db.prepare('DELETE FROM memory_suppressions WHERE fingerprint IN (?, ?)').run(
          fingerprint(item.text),
          fingerprint(item.quote || item.text),
        )
        const changedCore = isCore(item) || [next, previous].some(row => row?.status === 'active' && isCore(row))
        return { item: from(id), changedCore }
      })
      .immediate()
    if (restored) enqueueDocument(id)
    if (restored?.changedCore) bumpRevocation()
    return restored?.item ?? null
  }
  function remove(
    input: {
      scope: 'exchange' | 'delegation' | 'global'
      scopeRef?: string | null
    },
    confirm: boolean,
  ) {
    if (!confirm) return 400
    const removed = db
      .transaction(() => {
        const rows = scopeRows(input)
        if (!rows.length) return null
        const now = clock()
        for (const row of rows) {
          suppressEntry(row, 'deleted', now)
          invalidateDocument(row.id)
          db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(row.id)
        }
        if (input.scope === 'global') db.prepare("DELETE FROM memories WHERE scope='global' AND scopeRef IS NULL").run()
        else db.prepare('DELETE FROM memories WHERE scope=? AND scopeRef=?').run(input.scope, input.scopeRef)
        return rows
      })
      .immediate()
    if (!removed) return 404
    clearQueryEmbeddingCache()
    if (removed.some(isCore)) bumpRevocation()
    return 204
  }
  function removeOne(id: string) {
    const removed = db
      .transaction(() => {
        const row = from(id)
        if (!row) return null
        suppressEntry(row, 'deleted', clock())
        db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
        db.prepare('DELETE FROM memories WHERE id=?').run(id)
        invalidateDocument(id)
        return row
      })
      .immediate()
    if (removed) clearQueryEmbeddingCache()
    if (isCore(removed)) bumpRevocation()
    return Boolean(removed)
  }
  function resolve(
    input: {
      delegation?: string
      exchange?: string
      at?: number
    } = {},
  ) {
    const at = input.at ?? clock()
    const rows = db
      .prepare<[number, number, string, string], MemoryRow>(
        `SELECT * FROM memories
         WHERE status!='forgotten' AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
           AND (scope='global' OR (scope='delegation' AND scopeRef=?) OR (scope='exchange' AND scopeRef=?))
         ORDER BY CASE scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, created DESC`,
      )
      .all(at, at, input.delegation ?? '', input.exchange ?? '')
    return { at, memories: rows.map(record) }
  }
  function suppressed(text: string) {
    return Boolean(db.prepare('SELECT 1 FROM memory_suppressions WHERE fingerprint=?').get(fingerprint(text)))
  }
  async function considerAsync(
    input: MemoryInputValue,
    callOptions: ConsiderOptions = {},
  ) {
    await prepareTextEmbedding(input.text, input.triggers)
    return consider(input, callOptions)
  }
  const service = {
    list,
    dreamSummary: () => dreamSummary(db, clock()),
    visibleByIds: embeddings.visibleByIds,
    previewSupersession(input: MemoryInputValue) {
      const plan = planWrite(input, {}, true)
      return 'status' in plan ? [] : plan.replacements(clock())?.toSupersede ?? []
    },
    canConsider,
    consider,
    considerAsync,
    suppressed,
    supersede,
    updateInline,
    promote,
    forget,
    restore,
    impact,
    remove,
    removeOne,
    resolve,
    ftsBoostMap,
    modelCandidates,
    contextForModel,
    recall,
    recallAsync,
    resolveDocumentEmbedding,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
    syncEmbeddings,
    revocationVersion: () => revocationCounter,
    onRevoke(listener: (sourceTurn?: string) => void) {
      revocationListeners.add(listener)
      return () => {
        revocationListeners.delete(listener)
      }
    },
    settleSilentMemories(turnId: string) {
      // A successful silent check has no public turn to link to.
      db.prepare("UPDATE memories SET sourceTurn=NULL WHERE sourceTurn=? AND tier='episodic'").run(turnId)
    },
    rollbackTurnMemories(turnId: string) {
      const rows = db.transaction(() => {
        const rolledBack = db.prepare('SELECT id,tier FROM memories WHERE sourceTurn=?').all(turnId) as
          { id: string; tier: string }[]
        const delFts = db.prepare('DELETE FROM memories_fts WHERE memory_id=?')
        const delMem = db.prepare('DELETE FROM memories WHERE id=?')
        for (const { id } of rolledBack) {
          delFts.run(id)
          delMem.run(id)
          invalidateDocument(id)
        }
        return rolledBack
      }).immediate()
      if (rows.some(isCore)) bumpRevocation()
      return rows.length
    },
  }
  return {
    ...service, runDream: createDreamRunner(db, service, verifyOwnerQuote, id => {
      syncMemoryFts(id)
      invalidateDocument(id)
      enqueueDocument(id)
    }, clock)
  }
}
import { createDreamRunner, dreamSummary } from './dreaming.js'
export { recoverInterruptedDreams, dreamSummary } from './dreaming.js'
export { openLedgers, canonicalKey, type Report } from './state-ledgers.js'
export type MemoryService = ReturnType<typeof openMemory>
