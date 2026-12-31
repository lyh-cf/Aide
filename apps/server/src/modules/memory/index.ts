import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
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
  STALE_SYNTHESIS_SQL,
  findCoreConflictCandidates,
  inferMemoryCategory,
  listEvidenceMap,
  numbersMatchEvidence,
  parseMemoryCategory,
  recordEvidenceInTx,
  resolveMemoryKind,
  resolveTurnStatementAt,
  revokeMergedTriggersInTx,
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
  activeOnnxModelKey, BGE_ZH_MANIFEST, DEFAULT_ONNX_MODEL_KEY, FALLBACK_MODEL_KEY, LOCAL_MODEL_KEY,
  MINILM_MANIFEST, ONNX_MODEL_KEY, clearQueryEmbeddingCache, computeRecencyDecay, deserializeEmbedding,
  dotFloat32, embedLocalBatchAsync, embedLocalBatchSync, embedLocalTextAsync, embedLocalTextSync,
  embedOnnxBatchAsync, embedOnnxTextAsync, getLocalEmbedderPid, getOnnxEmbedderPid, getOnnxManifestByModelKey,
  hasLocalOnnxWeights, invokeNativeAsyncForTest, isKnownOnnxModelKey, isLocalSemanticAvailable,
  isOnnxDownloading, isOnnxSemanticReady, mmrSelectWithBudget, normalizeSemanticText,
  peekCachedLocalEmbedding, peekCachedOnnxEmbedding, resolveLocalOnnxManifest, scoreHybridCandidates,
  scorePairwiseSimilarity, scoreVectorSimilarity, serializeEmbedding, setOnnxBackgroundPausePredicate,
  shutdownLocalEmbedder, shutdownOnnxEmbedder, triggerOnnxModelDownload, validStoredEmbedding,
  warmLocalSemanticAsync, type HybridScoredItem, type OnnxEncoderManifest, type ParsedEmbedding,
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
  expectedTargets?: readonly string[]
  canSupersede?: (target: typeof MemoryRecord._output) => boolean
  forgottenIndex?: ForgottenSuppressionIndex
}
import { normalizeTriggers, composeEmbeddingText, openRecall, type MemoryOptions } from './recall.js'
import {
  canonicalSlotKey,
  extractResidenceEvidenceClause,
  inferCoreTopicKey,
  isReservedIdentitySlot,
  isResidenceMemory,
  isTemporaryStayText,
  maxCoreSlotTimelineAt,
  type MemoryRevokeEvent,
  normalizeTopicKey,
  openSupersession,
  resolvePersistedTopicKey,
  sanitizeRequestedTopicKey,
  sweepExpiredActiveCoreInTx,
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
import {
  clearMemorySuppressionsInTx, contradictsActiveSafetyCore, createBatchRevisionTracker, findSafetyConflicts,
  fingerprint, isApprovedDeferredRemember, isSafetyConstraint, isSupersededBlocked, isTurnMemoryDisabled,
  listVisibleCoreSnapshot, loadActiveGlobalTextIndex, loadForgottenSuppressionIndex, maxForgottenSuppressionAt, recordManualFenceInTx,
  resolveFrozenSupportingQuote, suppressMemoryItemInTx, upsertSuppressionKeyInTx, validateReservedSlotAndReplace,
  validateTargetReplacement, verifySnapshotRowsLive, violatesTemporalOrder,
  type ActiveGlobalTextIndex, type BatchRevisionTracker, type BatchSnapshotEntry, type CoreSnapshotEntry,
  type ForgottenSuppressionIndex, type MemoryRevisionRef, type SafetyConflictRef,
} from './write-policy.js'
export {
  createBatchRevisionTracker, resolveTurnStatementAt,
  type ActiveGlobalTextIndex, type BatchRevisionTracker, type BatchSnapshotEntry, type CoreSnapshotEntry,
  type ForgottenSuppressionIndex, type MemoryRevisionRef, type SafetyConflictRef,
}
/** A resolved option is task context. Only free text can serve as a verbatim owner statement. */
export function clarificationOwnerText(db: Database.Database, turnId: string) {
  return resolveClarificationReply(db, turnId)?.ownerText
}
export { memoryOptOut, stopRememberingPattern } from './consent.js'
export { factGroundedInQuote } from './supersede.js'
export { buildCoreFirstBatch, formatShanghaiDay, verifyOwnerStatement } from './owner-evidence.js'
import { canonicalFactKey, factTokens, normalizeFactText, ownerWords, substantiveFactTokens } from './facts.js'
export { canonicalFactKey, factTokens, normalizeFactText, ownerWords, substantiveFactTokens }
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
    clock,
    (id, at) => recordManualFenceInTx(db, id, at),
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
    upsertSuppressionKeyInTx(db, fingerprint(text), reason, at)
  }
  function suppressEntry(item: { id?: string; text: string; quote?: string | null; sourceTurn?: string | null }, reason: string, at: number) {
    suppressMemoryItemInTx(db, item, reason, at)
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
    const reply = input.sourceTurn ? resolveClarificationReply(db, input.sourceTurn) : undefined
    const turnQuestion = reply ? reply.quoteContext(input.quote) : input.sourceTurn
      ? (db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(input.sourceTurn) as string | undefined)
      : undefined
    const forgottenAt = maxForgottenSuppressionAt(db, input, turnQuestion, callOptions.forgottenIndex)
    const canonKey = canonicalFactKey(input.text)
    const normFp = canonKey ? fingerprint(`canon:${canonKey}`) : fpText
    const spokenTurn = input.sourceTurn ? resolveTurnStatementAt(db, input.sourceTurn) : undefined
    const spokenAt = spokenTurn?.created
    if (
      (forgottenAt !== null && !callOptions.fresh && (callOptions.fromCheckpoint || !(spokenAt !== undefined && spokenAt > forgottenAt))) ||
      isSupersededBlocked(db, input, { fpText, fpQuote, normFp }, spokenTurn, callOptions.fresh)
    )
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '该事实已遗忘或纠正，迟到提取不能重新写入',
      })
    if (isTurnMemoryDisabled(db, [input.sourceTurn, input.exchange]))
      return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '临时交流禁止写入个人记忆；历史与附件仍保留' })
    const approved = origin === 'owner' && isApprovedDeferredRemember(db, callOptions.approvalId, input.sourceTurn, input)
    if (origin === 'owner' && input.sourceTurn) {
      if (typeof turnQuestion !== 'string') {
        if (!approved)
          return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '异步候选必须能在用户原话中逐字核验' })
      } else if ((!preview && !approved && !verifyOwnerQuote(turnQuestion, input.quote)) ||
          memoryOptOut(reply?.scopeText ?? turnQuestion)(input.quote, input.text, input.topicKey))
        return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '异步候选必须能在用户原话中逐字核验' })
    }
    if (origin !== 'owner' && input.supersedes)
      return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '外部线索与模型推断不得覆盖或取代已有记忆' })
    const scope = input.scope ?? (input.delegation ? 'delegation' : input.exchange ? 'exchange' : 'global')
    if (scope === 'delegation' && !input.delegation)
      return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '请指定这条偏好所属的委托' })
    let scopeRef: string | null = null
    if (scope === 'delegation') scopeRef = input.delegation!
    if (scope === 'exchange') {
      scopeRef = input.exchange ?? input.sourceTurn ?? 'current'
      if (!input.exchange && !input.sourceTurn)
        return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: '当前交流记忆需要交流标识' })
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
    const rawUserResidenceEvidence = [input.quote, residenceClause].filter(Boolean).join('\n')
    const residenceEvidence = turnQuestion ? rawUserResidenceEvidence || input.text : [input.text, rawUserResidenceEvidence].filter(Boolean).join('\n')
    const requestedTopicKey = sanitizeRequestedTopicKey(input.topicKey, residenceEvidence)
    const inferredSlot = inferCoreTopicKey(input.text)
    const safeInferredSlot =
      inferredSlot === 'slot:residence_city' && isTemporaryStayText(residenceEvidence) ? null : inferredSlot
    const effectiveTopicKey = resolvePersistedTopicKey(requestedTopicKey, input.text, tier === 'core' && origin === 'owner')
    const hasSourceTurn = Boolean(input.sourceTurn && !callOptions.fresh)
    if (!preview && !approved && origin === 'owner') {
      const targetOld = input.supersedes ? from(input.supersedes) : null
      if (tier === 'core' || (targetOld && targetOld.tier === 'core' && targetOld.origin === 'owner')) {
        const policyError = validateReservedSlotAndReplace({
          text: input.text, quote: input.quote, requestedTopicKey, inferredSlot: safeInferredSlot,
          residenceEvidence, turnQuestion, explicitOld: targetOld, isBackground: Boolean(callOptions.fromCheckpoint),
          hasSourceTurn, sourceTurn: input.sourceTurn,
        })
        if (policyError) return MemoryConsiderResult.parse({ status: 'rejected', memory: null, reason: policyError })
      }
    }
    // The delivery check reads targets now. Execution resolves them again under the write lock.
    function replacements(now: number) {
      const explicitOld = input.supersedes ? from(input.supersedes) : null
      if (input.supersedes && (!explicitOld || explicitOld.status !== 'active')) return null
      const matches = tier === 'core' ? matchingCore(input.text, effectiveTopicKey, now, '', residenceEvidence) : []
      if (!preview && !approved && explicitOld && matches.some((item) => item.id !== explicitOld.id)) {
        return null
      }
      const toSupersede = explicitOld ? [explicitOld, ...matches.filter((item) => item.id !== explicitOld.id)] : matches
      if (callOptions.expectedTargets !== undefined) {
        const expectedSet = new Set(callOptions.expectedTargets)
        const liveIds = toSupersede.map((m) => m.id)
        if (liveIds.length !== expectedSet.size || liveIds.some((id) => !expectedSet.has(id))) {
          return null
        }
      }
      if (!preview && !approved && origin === 'owner') {
        if (
          tier === 'core' &&
          (callOptions.fromCheckpoint || hasSourceTurn) &&
          findSafetyConflicts(db, now, input.text, {
            excludeIds: new Set(toSupersede.map((m) => m.id)),
            topicKey: effectiveTopicKey,
          }).length > 0
        ) {
          return null
        }
        const curGen = input.sourceTurn ? Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(input.sourceTurn) ?? 0) : 0
        for (const target of toSupersede) {
          const sameTurnSameGen = Boolean(
            input.sourceTurn &&
              target.sourceTurn === input.sourceTurn &&
              db
                .prepare("SELECT 1 FROM memory_evidence WHERE memory_id=? AND source_kind='turn' AND source_id=? AND source_rev=? LIMIT 1")
                .get(target.id, input.sourceTurn, curGen),
          )
          const targetErr = validateTargetReplacement(target, {
            text: input.text,
            quote: input.quote,
            requestedTopicKey,
            inferredSlot: safeInferredSlot,
            residenceEvidence,
            turnQuestion,
            isBackground: Boolean(callOptions.fromCheckpoint),
            isExplicit: Boolean(explicitOld && target.id === explicitOld.id),
            hasSourceTurn,
            sourceTurn: input.sourceTurn,
            sameTurnSameGen,
            incomingTier: tier,
            incomingScope: scope,
          })
          if (targetErr) return null
        }
      }
      if (!preview && !approved && origin === 'owner' && input.sourceTurn) {
        if (
          violatesTemporalOrder(db, toSupersede, {
            sourceTurn: input.sourceTurn,
            spokenAt,
            fromCheckpoint: callOptions.fromCheckpoint,
            fresh: callOptions.fresh,
            now,
            tier,
            effectiveTopicKey,
            text: input.text,
          })
        ) {
          return null
        }
      }
      if (callOptions.canSupersede && !toSupersede.every(callOptions.canSupersede)) return null
      return { explicitOld, toSupersede }
    }
    return { origin, scope, scopeRef, tier, effectiveTopicKey, spokenAt, approved, fpText, fpQuote, normFp, turnQuestion, replacements }
  }
  function canConsider(input: MemoryInputValue, callOptions: ConsiderOptions & { preview?: boolean } = {}) {
    const plan = planWrite(input, callOptions, callOptions.preview)
    if ('status' in plan) return false
    const now = clock()
    const targets = plan.replacements(now)
    if (!targets) return false
    if (callOptions.preview && !input.supersedes) {
      const incomingCanon = canonicalFactKey(input.text)
      if (targets.toSupersede.every((row) => row.text === input.text || canonicalFactKey(row.text) === incomingCanon)) {
        const activeTexts = db.prepare(`SELECT text FROM memories WHERE status='active' AND origin=?
          AND scope=? AND scopeRef IS ? AND tier=? AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
          AND (expiresAt IS NULL OR expiresAt>?)`)
          .pluck()
          .all(plan.origin, plan.scope, plan.scopeRef, plan.tier, now, now, now) as string[]
        if (activeTexts.some((t) => t === input.text || canonicalFactKey(t) === incomingCanon)) return false
      }
    }
    return true
  }
  function consider(input: MemoryInputValue, callOptions: ConsiderOptions = {}) {
    const plan = planWrite(input, callOptions)
    if ('status' in plan) return plan
    const { origin, scope, scopeRef, tier, effectiveTopicKey, spokenAt, approved, fpText, fpQuote, normFp, turnQuestion } = plan
    const triggers = normalizeTriggers(input.triggers)
    const importance = Math.min(10, Math.max(1, Math.round(input.importance ?? 5)))
    const composedText = composeEmbeddingText(input.text, triggers)
    const immediateEmb = resolveImmediateEmbedding(composedText, tier)
    const now = clock()
    const baseEffectiveFrom = origin === 'owner' && spokenAt !== undefined && spokenAt > 0 && spokenAt <= now ? spokenAt : now
    const id = randomUUID()
    const stored = db
      .transaction(() => {
        if (tier === 'core' && origin === 'owner') sweepExpiredActiveCoreInTx(db, now)
        const targets = plan.replacements(now)
        if (!targets) return null
        const { explicitOld, toSupersede } = targets
        const sameTurnEdit = Boolean(input.sourceTurn && toSupersede.some((m) => m.sourceTurn === input.sourceTurn))
        const maxSupersededFrom = toSupersede.reduce((mx, m) => Math.max(mx, m.validFrom), 0)
        const manualSlotFloor = (callOptions.fresh || approved || !input.sourceTurn) && tier === 'core' && origin === 'owner'
          ? maxCoreSlotTimelineAt(db, canonicalSlotKey(effectiveTopicKey, input.text)) : 0
        const effectiveFrom = sameTurnEdit ? Math.max(baseEffectiveFrom, maxSupersededFrom)
          : callOptions.fresh || approved || !input.sourceTurn ? Math.max(baseEffectiveFrom, maxSupersededFrom, manualSlotFloor) : baseEffectiveFrom
        for (const oldItem of toSupersede) {
          const oldValidUntil = Math.max(
            oldItem.validFrom,
            oldItem.validUntil !== null ? Math.min(oldItem.validUntil, effectiveFrom) : effectiveFrom,
          )
          if (db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(
            oldValidUntil,
            id,
            oldItem.id,
          ).changes !== 1) throw Error('记忆取代未提交')
          invalidateDocument(oldItem.id)
          if (oldItem.text.trim().toLowerCase() !== input.text.trim().toLowerCase()) {
            suppress(oldItem.text, 'superseded', effectiveFrom)
          }
        }
        db.prepare("DELETE FROM memory_suppressions WHERE fingerprint IN (?, ?, ?) AND reason='superseded'").run(
          fpText,
          fpQuote,
          normFp,
        )
        const primaryOld = toSupersede[0]
        const finalTopicKey =
          tier === 'core' && origin === 'owner' ? (effectiveTopicKey ?? primaryOld?.topicKey ?? null) : effectiveTopicKey
        const oldExpiries = toSupersede.map((m) => m.expiresAt).filter((n): n is number => n !== null)
        const minOldExpiry = oldExpiries.length ? Math.min(...oldExpiries) : null
        const expiresAt =
          minOldExpiry === null ? (input.validUntil ?? null) : Math.min(minOldExpiry, input.validUntil ?? minOldExpiry)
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
          effectiveFrom,
          expiresAt,
          expiresAt,
          now,
          immediateEmb.blob,
          immediateEmb.modelKey,
          finalCategory,
          finalKind,
        ).changes !== 1) throw Error('记忆写入未提交')
        const frozenQuote = resolveFrozenSupportingQuote(turnQuestion, input.quote, input.text)
        const defaultEvidence: EvidenceInsert[] = input.evidence?.length
          ? input.evidence.map((e) => (e.role === 'owner_statement' ? { ...e, quote: resolveFrozenSupportingQuote(turnQuestion, e.quote, input.text) } : e))
          : input.sourceTurn
            ? [{
                sourceKind: 'turn',
                sourceId: input.sourceTurn,
                sourceRev: Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(input.sourceTurn) ?? 0),
                role: 'owner_statement',
                quote: frozenQuote,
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
    const updatedKeeps: string[] = []
    const forgotten = db
      .transaction(() => {
        const item = from(id)
        if (!item || item.status === 'forgotten') return null
        const now = clock()
        const closedAt = Math.max(item.validFrom, Math.min(item.validUntil ?? now, now))
        if (db.prepare(
          "UPDATE memories SET status='forgotten',validUntil=?,forgottenTurn=COALESCE(?,forgottenTurn) WHERE id=? AND status!='forgotten'",
        ).run(closedAt, turn ?? null, id).changes !== 1) throw Error('记忆遗忘未提交')
        suppressEntry(item, 'forgotten', now)
        revokeMergedTriggersInTx(db, item, (keepId) => { syncMemoryFts(keepId); invalidateDocument(keepId); updatedKeeps.push(keepId) })
        return item
      })
      .immediate()
    if (forgotten) invalidateDocument(id)
    for (const keepId of updatedKeeps) enqueueDocument(keepId)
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
          const closeNext = Math.max(next.validFrom, Math.min(next.validUntil ?? now, now))
          if (db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
            closeNext,
            next.id,
          ).changes !== 1) throw Error('记忆恢复状态未提交')
          affectedIds.push(next.id)
          invalidateDocument(next.id)
          suppressEntry(next, 'forgotten', now)
        }
        const previous = item.supersedes ? from(item.supersedes) : null
        if (previous?.status === 'active') {
          const closePrev = Math.max(previous.validFrom, now)
          if (db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(
            closePrev,
            id,
            previous.id,
          ).changes !== 1) throw Error('记忆恢复取代未提交')
          affectedIds.push(previous.id)
          invalidateDocument(previous.id)
          suppress(previous.text, 'superseded', closePrev)
        }
        let restoredValidFrom = item.validFrom
        if (item.tier === 'core' && item.origin === 'owner') {
          sweepExpiredActiveCoreInTx(db, now)
          const slotFloor = maxCoreSlotTimelineAt(db, canonicalSlotKey(item.topicKey, item.text), new Set([id]))
          if (slotFloor > item.validFrom) restoredValidFrom = Math.max(now, slotFloor)
          const conflicts = matchingCore(item.text, item.topicKey, now, id)
          for (const c of conflicts) {
            const closeC = Math.max(c.validFrom, restoredValidFrom)
            if (db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
              closeC,
              c.id,
            ).changes !== 1) throw Error('记忆恢复冲突清理未提交')
            affectedIds.push(c.id)
            invalidateDocument(c.id)
            suppressEntry(c, 'forgotten', now)
          }
        }
        if (db.prepare("UPDATE memories SET status='active',validFrom=?,validUntil=expiresAt,supersededBy=NULL,contentRevision=contentRevision+1 WHERE id=?").run(restoredValidFrom, id).changes !== 1)
          throw Error('记忆恢复未提交')
        clearMemorySuppressionsInTx(db, item)
        recordManualFenceInTx(db, id, now)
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
    const updatedKeeps: string[] = []
    const removed = db
      .transaction(() => {
        const row = from(id)
        if (!row) return null
        suppressEntry(row, 'deleted', clock())
        revokeMergedTriggersInTx(db, row, (keepId) => { syncMemoryFts(keepId); invalidateDocument(keepId); updatedKeeps.push(keepId) })
        db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
        if (db.prepare('DELETE FROM memories WHERE id=?').run(id).changes !== 1) throw Error('记忆删除未提交')
        invalidateDocument(id)
        return row
      })
      .immediate()
    if (removed) clearQueryEmbeddingCache()
    for (const keepId of updatedKeeps) enqueueDocument(keepId)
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
        `SELECT m.* FROM memories m
         WHERE m.status!='forgotten' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND NOT ${STALE_SYNTHESIS_SQL}
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC`,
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
    listCoreSnapshot(opts?: { maxCore?: number; maxChars?: number }): CoreSnapshotEntry[] {
      return listVisibleCoreSnapshot(db, clock(), opts)
    },
    verifyCoreSnapshotUnchanged(entries: readonly { id: string; contentRevision: number }[]): boolean {
      return verifySnapshotRowsLive(db, clock(), entries)
    },
    loadActiveGlobalTexts(): ActiveGlobalTextIndex {
      return loadActiveGlobalTextIndex(db, clock())
    },
    loadForgottenIndex(): ForgottenSuppressionIndex {
      return loadForgottenSuppressionIndex(db)
    },
    snapshotMemoryRevisions(ids: readonly string[]): MemoryRevisionRef[] {
      if (!ids.length) return []
      return db
        .prepare('SELECT id, contentRevision FROM memories WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id ASC')
        .all(JSON.stringify([...new Set(ids)])) as MemoryRevisionRef[]
    },
    isSameTurnGeneration(memoryId: string, turnId: string): boolean {
      const curGen = Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(turnId) ?? 0)
      return Boolean(
        db
          .prepare("SELECT 1 FROM memory_evidence WHERE memory_id=? AND source_kind='turn' AND source_id=? AND source_rev=? LIMIT 1")
          .get(memoryId, turnId, curGen),
      )
    },
    dreamSummary: () => dreamSummary(db, clock()),
    visibleByIds: embeddings.visibleByIds,
    visibleSupersededPredecessors: embeddings.visibleSupersededPredecessors,
    previewSupersession(input: MemoryInputValue) {
      const plan = planWrite(input, {}, true)
      return 'status' in plan ? [] : plan.replacements(clock())?.toSupersede ?? []
    },
    findSafetyConflicts: (text: string, options?: { excludeIds?: ReadonlySet<string>; topicKey?: string | null }) =>
      findSafetyConflicts(db, clock(), text, options),
    contradictsActiveSafetyCore: (text: string, options?: { excludeIds?: ReadonlySet<string>; topicKey?: string | null }) =>
      contradictsActiveSafetyCore(db, clock(), text, options),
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
export { isReservedIdentitySlot, isSafetyConstraint, resolvePersistedTopicKey }
export type { MemoryRevokeEvent }
export type MemoryService = ReturnType<typeof openMemory>
