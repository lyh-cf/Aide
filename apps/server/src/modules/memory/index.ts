import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { MemoryConsiderResult, MemoryOrigin, MemoryRecord, MemoryTier, type MemoryCategory, type MemoryKind } from '@aide/contracts'
import {
  computeMemoryImpact,
  currentMemoryRecord,
  parseMemoryRow,
  reconcileMemorySearchIndex,
  scopeMemoryRows,
  syncMemoryFtsRow,
  type MemoryRow,
} from './storage-helpers.js'
import { memoryOptOut, verifyCrossTurnNegotiation } from './consent.js'
import {
  MEMORY_CATEGORY_LABELS,
  findCoreConflictCandidates,
  inferMemoryCategory,
  listEvidenceMap,
  numbersMatchEvidence,
  parseMemoryCategory,
  recordEvidenceInTx,
  resolveMemoryKind,
  stripClarificationPrompt,
  type EvidenceInsert,
} from './evidence.js'
import { keywordFeatures } from '../../keywords.js'
import { resolveClarificationReply } from '../clarification/index.js'
import {
  clearQueryEmbeddingCache,
  normalizeSemanticText,
} from './embedder.js'
export {
  activeOnnxModelKey,
  BGE_ZH_MANIFEST,
  DEFAULT_ONNX_MODEL_KEY,
  FALLBACK_MODEL_KEY,
  LOCAL_MODEL_KEY,
  MINILM_MANIFEST,
  ONNX_MODEL_KEY,
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  dotFloat32,
  embedLocalBatchAsync,
  embedLocalBatchSync,
  embedLocalTextAsync,
  embedLocalTextSync,
  embedOnnxBatchAsync,
  embedOnnxTextAsync,
  getLocalEmbedderPid,
  getOnnxEmbedderPid,
  getOnnxManifestByModelKey,
  hasLocalOnnxWeights,
  invokeNativeAsyncForTest,
  isKnownOnnxModelKey,
  isLocalSemanticAvailable,
  isOnnxDownloading,
  isOnnxSemanticReady,
  mmrSelectWithBudget,
  normalizeSemanticText,
  peekCachedLocalEmbedding,
  peekCachedOnnxEmbedding,
  resolveLocalOnnxManifest,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  serializeEmbedding,
  setOnnxBackgroundPausePredicate,
  shutdownLocalEmbedder,
  shutdownOnnxEmbedder,
  triggerOnnxModelDownload,
  validStoredEmbedding,
  warmLocalSemanticAsync,
  type HybridScoredItem,
  type OnnxEncoderManifest,
  type ParsedEmbedding,
} from './embedder.js'
export { keywordFeatures }
export type MemoryInputValue = {
  text: string
  quote: string
  scope?: 'exchange' | 'delegation' | 'global'
  tier?: MemoryTier
  origin?: MemoryOrigin
  category?: MemoryCategory
  memoryKind?: MemoryKind
  topicKey?: string
  importance?: number
  triggers?: string[]
  delegation?: string
  exchange?: string
  source: 'user' | 'click' | 'other-resume' | 'model'
  sourceTurn?: string
  validUntil?: number
  supersedes?: string
  evidence?: EvidenceInsert[]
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
  type MemoryRevokeEvent,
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
export { candidateSlotKey, slotEmbeddingInputs, verifyResidenceCityVerdict } from './supersede.js'
export type { EntityVerdict } from './city-gazetteer.js'
export type { CloudEmbedService, MemoryOptions } from './recall.js'
export { reconcileMemorySearchIndex }
const record = parseMemoryRow
const currentRecord = currentMemoryRecord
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
import { factTokens, normalizeFactText, ownerWords, substantiveFactTokens } from './facts.js'
export { factTokens, normalizeFactText, ownerWords, substantiveFactTokens }
const sentenceBreak = /(?<=[。！？；!?;])|(?<=\.)(?![\p{L}\p{N}_])|\n/u
export function verifyOwnerQuote(question: string, quote: string): boolean {
  if (!question || !quote) return false
  if (question.includes(quote)) return true
  const nq = normalizeSemanticText(quote)
  if (nq.length < 2) return false
  return normalizeSemanticText(question).includes(nq)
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
    recallHistoricalHint,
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
  const revocationListeners = new Set<(event: MemoryRevokeEvent) => void>()
  function bumpRevocation(event: MemoryRevokeEvent = { kind: 'hard_revoke', ids: [], global: true }) {
    if (event.kind !== 'add') revocationCounter++
    for (const listener of revocationListeners) listener(event)
  }
  function syncMemoryFts(id: string) {
    syncMemoryFtsRow(db, id)
  }
  const byId = db.prepare<[string], MemoryRow>('SELECT * FROM memories WHERE id=?')
  function from(id: string) {
    const row = byId.get(id)
    return row ? currentRecord(row, clock()) : null
  }
  function list() {
    const now = clock()
    const evidenceByMem = listEvidenceMap(db)
    return db
      .prepare<[], MemoryRow>('SELECT * FROM memories ORDER BY rowid DESC')
      .all()
      .map((row) => {
        const item = currentRecord(row, now)
        const ev = evidenceByMem.get(item.id)
        return ev?.length ? { ...item, evidence: ev } : item
      })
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
  const scopeRows = (input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null }) =>
    scopeMemoryRows(db, input)
  const impact = (input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null }) =>
    computeMemoryImpact(db, input, clock())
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
      const toSupersede = explicitOld ? [explicitOld, ...matches.filter((item) => item.id !== explicitOld.id)] : matches
      if (callOptions.fromCheckpoint && input.sourceTurn && toSupersede.length) {
        // An older checkpoint cannot roll back a later correction, including an inline edit or an explicit target.
        const rowid = db.prepare('SELECT rowid FROM turns WHERE id=?').pluck()
        const incoming = Number(rowid.get(input.sourceTurn))
        if (
          toSupersede.some((item) => {
            if (item.sourceTurn) {
              if (item.validFrom > item.created && spokenAt !== undefined && item.validFrom > spokenAt) return true
              return Number(rowid.get(item.sourceTurn)) > incoming
            }
            return Math.max(item.validFrom, item.created) >= (spokenAt ?? 0)
          })
        )
          return null
      }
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
        const finalCategory = parseMemoryCategory(input.category) ?? inferMemoryCategory(input.text, finalTopicKey)
        const finalKind = resolveMemoryKind(input.memoryKind, tier, origin, expiresAt)
        if (db.prepare(
          `INSERT INTO memories(
          id,scope,scopeRef,tier,origin,topicKey,supersededBy,importance,triggers,
          text,quote,source,sourceTurn,status,supersedes,validFrom,validUntil,expiresAt,
          created,embedding,embeddingModel,category,memoryKind
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          finalCategory,
          finalKind,
        ).changes !== 1) throw Error('记忆写入未提交')
        const defaultEvidence: EvidenceInsert[] = input.evidence?.length
          ? input.evidence
          : input.sourceTurn
            ? [{
                sourceKind: 'turn',
                sourceId: input.sourceTurn,
                sourceRev: Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(input.sourceTurn) ?? 0),
                role: 'owner_statement',
                quote: input.quote,
              }]
            : []
        if (defaultEvidence.length) recordEvidenceInTx(db, id, defaultEvidence, now)
        syncMemoryFts(id)
        return { replacedCoreIds: toSupersede.filter(isCore).map(m => m.id), addedCore: tier === 'core' && origin === 'owner' }
      })
      .immediate()
    if (!stored)
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '要取代的记忆不存在、已不再生效或与用户授权不符',
      })
    enqueueDocument(id)
    const srcTurn = callOptions.fresh || callOptions.fromCheckpoint ? undefined : input.sourceTurn
    if (stored.replacedCoreIds.length) bumpRevocation({ kind: 'soft_supersede', ids: stored.replacedCoreIds, sourceTurn: srcTurn })
    else if (stored.addedCore) bumpRevocation({ kind: 'add', ids: [id], sourceTurn: srcTurn })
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
    if (isCore(forgotten)) bumpRevocation({ kind: 'hard_revoke', ids: [id] })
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
        const affectedIds = [id]
        if (next?.status === 'active') {
          if (db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
            Math.min(next.validUntil ?? now, now),
            next.id,
          ).changes !== 1) throw Error('记忆恢复状态未提交')
          affectedIds.push(next.id)
          invalidateDocument(next.id)
          suppress(next.text, 'forgotten', now)
        }
        const previous = item.supersedes ? from(item.supersedes) : null
        if (previous?.status === 'active') {
          if (db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(
            now,
            id,
            previous.id,
          ).changes !== 1) throw Error('记忆恢复取代未提交')
          affectedIds.push(previous.id)
          invalidateDocument(previous.id)
          suppress(previous.text, 'superseded', now)
        }
        if (item.tier === 'core' && item.origin === 'owner') {
          const conflicts = matchingCore(item.text, item.topicKey, now, id)
          for (const c of conflicts) {
            if (db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
              Math.min(c.validUntil ?? now, now),
              c.id,
            ).changes !== 1) throw Error('记忆恢复冲突清理未提交')
            affectedIds.push(c.id)
            invalidateDocument(c.id)
            suppress(c.text, 'forgotten', now)
          }
        }
        if (db.prepare("UPDATE memories SET status='active',validUntil=expiresAt,supersededBy=NULL,contentRevision=contentRevision+1 WHERE id=?").run(id).changes !== 1)
          throw Error('记忆恢复未提交')
        db.prepare('DELETE FROM memory_suppressions WHERE fingerprint IN (?, ?)').run(
          fingerprint(item.text),
          fingerprint(item.quote || item.text),
        )
        const changedCore = isCore(item) || [next, previous].some(row => row?.status === 'active' && isCore(row))
        return { item: from(id), changedCore, affectedIds }
      })
      .immediate()
    if (restored) enqueueDocument(id)
    if (restored?.changedCore) bumpRevocation({ kind: 'hard_revoke', ids: restored.affectedIds, global: true })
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
        const del = input.scope === 'global'
          ? db.prepare("DELETE FROM memories WHERE scope='global' AND scopeRef IS NULL").run()
          : db.prepare('DELETE FROM memories WHERE scope=? AND scopeRef=?').run(input.scope, input.scopeRef)
        if (del.changes !== rows.length) throw Error('记忆批量删除未提交')
        return rows
      })
      .immediate()
    if (!removed) return 404
    clearQueryEmbeddingCache()
    const coreIds = removed.filter(isCore).map(r => r.id)
    if (coreIds.length) bumpRevocation({ kind: 'hard_revoke', ids: coreIds })
    return 204
  }
  function removeOne(id: string) {
    const removed = db
      .transaction(() => {
        const row = from(id)
        if (!row) return null
        suppressEntry(row, 'deleted', clock())
        db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
        if (db.prepare('DELETE FROM memories WHERE id=?').run(id).changes !== 1) throw Error('记忆删除未提交')
        invalidateDocument(id)
        return row
      })
      .immediate()
    if (removed) clearQueryEmbeddingCache()
    if (isCore(removed)) bumpRevocation({ kind: 'hard_revoke', ids: [id] })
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
    findConflictCandidates(text: string, category?: MemoryCategory) {
      return findCoreConflictCandidates(db, text, clock(), category, substantiveFactTokens)
    },
    listEvidence: (memoryIds?: readonly string[]) => listEvidenceMap(db, memoryIds),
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
    recallHistoricalHint,
    resolveDocumentEmbedding,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
    syncEmbeddings,
    revocationVersion: () => revocationCounter,
    onRevoke(listener: (event: MemoryRevokeEvent) => void) {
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
          if (delMem.run(id).changes !== 1) throw Error('记忆回滚未提交')
          invalidateDocument(id)
        }
        return rolledBack
      }).immediate()
      const coreIds = rows.filter(isCore).map(r => r.id)
      if (coreIds.length) bumpRevocation({ kind: 'hard_revoke', ids: coreIds, global: true })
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
export {
  MEMORY_CATEGORY_LABELS,
  inferMemoryCategory,
  numbersMatchEvidence,
  parseMemoryCategory,
  stripClarificationPrompt,
  verifyCrossTurnNegotiation,
  type EvidenceInsert,
}
export type { MemoryRevokeEvent }
export type MemoryService = ReturnType<typeof openMemory>
