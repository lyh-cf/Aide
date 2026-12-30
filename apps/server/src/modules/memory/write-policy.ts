import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import type { MemoryRecord } from '@aide/contracts'
import { directUserSentences, hasThirdPartySubject } from '../../external-source.js'
import { STALE_SYNTHESIS_SQL, isApprovedDeferredRemember, isTurnMemoryDisabled } from './evidence.js'
export { isApprovedDeferredRemember, isTurnMemoryDisabled }
import { canonicalFactKey, factTokens, normalizeFactText } from './facts.js'
import { buildCoreFirstBatch, splitClauseSpans } from './owner-evidence.js'
import {
  contradictsActiveSafetyCore,
  findSafetyConflicts,
  isSafetyConstraint,
  type MemoryRevisionRef,
  type SafetyConflictRef,
} from './safety-policy.js'
export { contradictsActiveSafetyCore, findSafetyConflicts, isSafetyConstraint, type MemoryRevisionRef, type SafetyConflictRef }
import {
  canonicalSlotKey,
  inferCoreTopicKey,
  isResidenceMemory,
  isResidenceTopicKey,
  isTemporaryStayText,
  nonCityDwellingPattern,
  normalizeTopicKey,
  verifyResidenceCityVerdict,
} from './supersede.js'

export type CoreSnapshotEntry = {
  id: string
  text: string
  quote: string
  topicKey: string | null
  category: string
  validFrom: number
  contentRevision: number
  tier: 'core'
  origin: 'owner'
  scope: 'global'
}

export const fingerprint = (text: string) => createHash('sha256').update(text.trim().toLowerCase()).digest('hex')

export function listVisibleCoreSnapshot(
  db: Database.Database,
  now: number,
  options: { maxCore?: number; maxChars?: number } = {},
): CoreSnapshotEntry[] {
  const rows = db
    .prepare(
      `SELECT m.id, m.text, m.quote, m.topicKey, m.category, m.validFrom, m.contentRevision, m.tier, m.origin, m.scope
       FROM memories m
       WHERE m.status='active' AND m.tier='core' AND m.origin='owner' AND m.scope='global' AND m.scopeRef IS NULL
         AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
         AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
       ORDER BY m.created DESC, m.importance DESC, m.rowid DESC`,
    )
    .all(now, now) as CoreSnapshotEntry[]
  return buildCoreFirstBatch(rows, {
    maxCore: options.maxCore ?? 64,
    maxEpisodic: 0,
    maxTotal: options.maxCore ?? 64,
    maxChars: options.maxChars ?? 10_000,
  })
}

export function verifySnapshotRowsLive(
  db: Database.Database,
  now: number,
  entries: readonly { id: string; contentRevision: number }[],
): boolean {
  if (!entries.length) return true
  const ids = [...new Set(entries.map((e) => e.id))]
  const liveRows = db
    .prepare(
      `SELECT m.id, m.contentRevision
       FROM memories m
       WHERE m.id IN (SELECT value FROM json_each(?))
         AND m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
         AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         AND NOT ${STALE_SYNTHESIS_SQL}`,
    )
    .all(JSON.stringify(ids), now, now) as { id: string; contentRevision: number }[]
  if (liveRows.length !== ids.length) return false
  const liveRev = new Map(liveRows.map((r) => [r.id, r.contentRevision]))
  return entries.every((e) => liveRev.get(e.id) === e.contentRevision)
}

export type ActiveGlobalTextIndex = {
  has: (text: string, tier: 'core' | 'episodic', origin?: 'owner' | 'assistant_inferred' | 'external_untrusted') => boolean
  add: (id: string, text: string, tier: 'core' | 'episodic', origin: 'owner' | 'assistant_inferred' | 'external_untrusted') => void
  remove: (id: string) => void
}

export function loadActiveGlobalTextIndex(db: Database.Database, now: number): ActiveGlobalTextIndex {
  const rows = db
    .prepare(
      `SELECT id, text, tier, origin FROM memories m
       WHERE m.status='active' AND m.scope='global' AND m.scopeRef IS NULL AND m.origin!='external_untrusted'
         AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
         AND NOT ${STALE_SYNTHESIS_SQL}`,
    )
    .all(now, now) as { id: string; text: string; tier: 'core' | 'episodic'; origin: 'owner' | 'assistant_inferred' }[]
  const activeById = new Map<string, { text: string; key: string; tier: 'core' | 'episodic'; origin: 'owner' | 'assistant_inferred' }>()
  for (const r of rows) {
    activeById.set(r.id, { text: r.text, key: canonicalFactKey(r.text), tier: r.tier, origin: r.origin })
  }

  return {
    has(text, tier, origin) {
      const key = canonicalFactKey(text)
      for (const entry of activeById.values()) {
        if (tier === 'core' && entry.tier !== 'core') continue
        if (origin === 'owner' && entry.origin !== 'owner') continue
        if (entry.text === text || entry.key === key) return true
      }
      return false
    },
    add(id, text, tier, origin) {
      if (origin === 'external_untrusted') return
      activeById.set(id, { text, key: canonicalFactKey(text), tier, origin })
    },
    remove(id) {
      activeById.delete(id)
    },
  }
}

export type BatchSnapshotEntry = {
  id: string
  tier?: string
  origin?: string
  scope?: string
  text: string
  topicKey?: string | null
  contentRevision?: number
}

export type BatchRevisionTracker = {
  resolvePlan: (input: {
    visibleSnap: readonly BatchSnapshotEntry[]
    replacesId?: string
    slot: string | null
    topicKey?: string
    text: string
  }) => {
    rawExpected: string[]
    resolvedSupersedes?: string
    resolvedExpected: string[]
  }
  isAuthorizedTarget: (
    targetId: string,
    visibleSnapById: ReadonlyMap<string, BatchSnapshotEntry>,
    verifyLiveRev: (id: string, rev: number) => boolean,
  ) => boolean
  recordCommit: (input: {
    newId: string
    newTopicKey: string | null
    newText: string
    replacesId?: string
    rawExpected: readonly string[]
    supersededId?: string | null
  }) => void
}

function keysForSlotLineage(topicKey: string | null | undefined, text: string): string[] {
  const keys: string[] = []
  const cSlot = canonicalSlotKey(topicKey, text)
  if (cSlot) keys.push(`slot:${cSlot}`)
  const normKey = normalizeTopicKey(topicKey)
  if (normKey) keys.push(`key:${normKey}`)
  const canonText = canonicalFactKey(text)
  if (canonText) keys.push(`text:${canonText}`)
  return [...new Set(keys)]
}

export function createBatchRevisionTracker(): BatchRevisionTracker {
  const idLineage = new Map<string, string>()
  const slotLineage = new Map<string, string>()
  const batchCreated = new Map<string, number>()

  function resolveLatestId(id: string): string {
    let cur = id
    const seen = new Set<string>()
    while (idLineage.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = idLineage.get(cur)!
    }
    return cur
  }

  return {
    resolvePlan({ visibleSnap, replacesId, slot, topicKey, text }) {
      const rawExpected: string[] = []
      if (replacesId) {
        rawExpected.push(replacesId)
      } else {
        const normKey = topicKey ? normalizeTopicKey(topicKey) : null
        const canonText = canonicalFactKey(text)
        for (const r of visibleSnap) {
          if (r.tier && r.tier !== 'core') continue
          if (r.origin && r.origin !== 'owner') continue
          if (r.scope && r.scope !== 'global') continue
          const rSlot = canonicalSlotKey(r.topicKey, r.text)
          const rKey = normalizeTopicKey(r.topicKey)
          if (
            (slot && rSlot === slot) ||
            (normKey && (rKey === normKey || rSlot === normKey)) ||
            (canonText && canonicalFactKey(r.text) === canonText)
          ) {
            rawExpected.push(r.id)
          }
        }
      }
      const resolvedSupersedes = replacesId ? resolveLatestId(replacesId) : undefined
      const expectedSet = new Set(rawExpected.map(resolveLatestId))
      if (!replacesId) {
        for (const lk of keysForSlotLineage(topicKey ?? slot, text)) {
          const batchId = slotLineage.get(lk)
          if (batchId) expectedSet.add(resolveLatestId(batchId))
        }
      }
      return { rawExpected, resolvedSupersedes, resolvedExpected: [...expectedSet] }
    },
    isAuthorizedTarget(targetId, visibleSnapById, verifyLiveRev) {
      const createdRev = batchCreated.get(targetId)
      if (createdRev !== undefined) return verifyLiveRev(targetId, createdRev)
      const snap = visibleSnapById.get(targetId)
      if (!snap) return false
      if (snap.contentRevision !== undefined) return verifyLiveRev(targetId, snap.contentRevision)
      return true
    },
    recordCommit({ newId, newTopicKey, newText, replacesId, rawExpected, supersededId }) {
      batchCreated.set(newId, 1)
      if (replacesId) idLineage.set(resolveLatestId(replacesId), newId)
      for (const origId of rawExpected) idLineage.set(resolveLatestId(origId), newId)
      if (supersededId) idLineage.set(resolveLatestId(supersededId), newId)
      for (const lk of keysForSlotLineage(newTopicKey, newText)) {
        slotLineage.set(lk, newId)
      }
    },
  }
}

export function recordManualFenceInTx(db: Database.Database, memoryId: string, now: number) {
  upsertSuppressionKeyInTx(db, fingerprint(`manual-fence:${memoryId}`), 'manual_fence', now)
}

export function getManualFence(db: Database.Database, memoryId: string): number | null {
  return (
    (db
      .prepare("SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint=? AND reason='manual_fence'")
      .pluck()
      .get(fingerprint(`manual-fence:${memoryId}`)) as number | null) ?? null
  )
}

function quoteMatchesClause(clause: string, quote: string): boolean {
  const canonClause = canonicalFactKey(clause)
  const canonQuote = canonicalFactKey(quote)
  if (canonClause && canonQuote && canonClause === canonQuote) return true
  const idx = clause.indexOf(quote)
  if (idx < 0) return false
  const before = idx > 0 ? clause[idx - 1]! : ''
  const after = idx + quote.length < clause.length ? clause[idx + quote.length]! : ''
  const first = quote[0] ?? ''
  const last = quote.at(-1) ?? ''
  if (/[A-Za-z0-9_+#]/.test(before) && /[A-Za-z0-9_+#]/.test(first)) return false
  if (/[A-Za-z0-9_+#]/.test(last) && /[A-Za-z0-9_+#]/.test(after)) return false
  return true
}

function supportingClausesForQuote(question: string | undefined, quote: string): string[] {
  if (!question || !quote) return []
  const out: string[] = []
  for (const sentence of directUserSentences(question)) {
    for (const c of splitClauseSpans(sentence)) {
      if (quoteMatchesClause(c.text, quote)) out.push(c.text)
    }
  }
  return out
}

function locateSupportingClauseFingerprints(turnId: string | null | undefined, question: string | undefined, quote: string): string[] {
  if (!turnId) return []
  return [...new Set(supportingClausesForQuote(question, quote).map((c) => fingerprint(`turn-clause:${turnId}:${canonicalFactKey(c)}`)))]
}

function canonicalForgetStem(text: string): string {
  const stripped = text.trim().replace(/^(?:我的?|用户的?|本人的?)/u, '').trim()
  return stripped.length >= 2 ? canonicalFactKey(stripped) : ''
}

const genericAcceptanceStemRe =
  /^(?:好的|好啊|好吧|可以|行|行吧|同意|赞成|接受|确认|采用|采纳|按这个|按你说的|照你说的|就这样|就这么办|就定|定下来|用这个|没问题|没有问题|听你的|ok|okay|yes|yeah|yep|sure|agreed)$/iu

function isGenericAcceptanceQuote(quote?: string | null): boolean {
  if (!quote || !quote.trim()) return true
  const norm = normalizeFactText(quote)
  return norm.length < 2 || genericAcceptanceStemRe.test(norm)
}

export function resolveFrozenSupportingQuote(turnQuestion: string | undefined, quote: string, factText?: string): string {
  if (!turnQuestion || !quote || isGenericAcceptanceQuote(quote)) return quote
  const clauses = supportingClausesForQuote(turnQuestion, quote)
  const containing = clauses.filter((c) => c.includes(quote) && c.length > quote.length)
  if (!containing.length) return quote
  if (containing.length === 1) return containing[0]!
  if (factText) {
    const factToks = [...factTokens(factText)]
    if (factToks.length) {
      const scored = containing.map((c) => {
        const nc = normalizeFactText(c)
        return { c, hits: factToks.filter((tok) => nc.includes(tok)).length }
      })
      const bestHits = Math.max(...scored.map((s) => s.hits))
      if (bestHits > 0) {
        const best = scored.filter((s) => s.hits === bestHits).map((s) => s.c)
        return [...new Set(best)].join('\n').slice(0, 1000)
      }
    }
  }
  return [...new Set(containing)].join('\n').slice(0, 1000)
}

function collectFactStems(
  item: { text: string; quote?: string | null; evidence?: readonly { role: string; quote?: string }[] },
  turnQuestion?: string,
  frozenQuotes: readonly string[] = [],
): string[] {
  const isAcceptance = item.evidence?.some((e) => e.role === 'owner_acceptance') || isGenericAcceptanceQuote(item.quote)
  const stems = new Set<string>()
  const stemText = canonicalForgetStem(item.text)
  if (stemText) stems.add(stemText)
  if (!isAcceptance) {
    const expandedFrozen = frozenQuotes.flatMap((q) => q.split('\n').map((s) => s.trim()).filter(Boolean))
    if (expandedFrozen.length) {
      // Frozen evidence is authoritative: never re-expand a short raw quote over mutable turnQuestion.
      for (const fq of expandedFrozen) {
        if (!isGenericAcceptanceQuote(fq)) {
          const stemQ = canonicalForgetStem(fq)
          if (stemQ) stems.add(stemQ)
        }
      }
      return [...stems]
    }
    const q = item.quote ?? ''
    if (q) {
      if (!isGenericAcceptanceQuote(q)) {
        const stemQ = canonicalForgetStem(q)
        if (stemQ) stems.add(stemQ)
      }
      if (turnQuestion) {
        for (const clause of supportingClausesForQuote(turnQuestion, q)) {
          if (!isGenericAcceptanceQuote(clause)) {
            const stemClause = canonicalForgetStem(clause)
            if (stemClause) stems.add(stemClause)
          }
        }
      }
    }
  }
  return [...stems]
}

export function collectSuppressionKeys(
  db: Database.Database,
  item: { id?: string; text: string; quote?: string | null; sourceTurn?: string | null; evidence?: readonly { role: string; quote?: string }[] },
  turnQuestion?: string,
): { rawKeys: string[]; clauseKeys: string[] } {
  const rawSet = new Set<string>([fingerprint(item.text)])
  const canonText = canonicalFactKey(item.text)
  if (canonText) rawSet.add(fingerprint(`canon:${canonText}`))

  let qText = turnQuestion
  if (qText === undefined && item.sourceTurn) {
    qText = (db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(item.sourceTurn) as string | undefined) ?? undefined
  }
  const frozenQuotes = item.id
    ? (db.prepare("SELECT quote FROM memory_evidence WHERE memory_id=? AND role='owner_statement'").pluck().all(item.id) as string[])
    : []
  for (const stem of collectFactStems(item, qText, frozenQuotes)) {
    rawSet.add(fingerprint(`stem:${stem}`))
  }
  const clauseKeys = locateSupportingClauseFingerprints(item.sourceTurn, qText, item.quote || item.text)
  return { rawKeys: [...rawSet], clauseKeys }
}

export function upsertSuppressionKeyInTx(db: Database.Database, key: string, reason: string, at: number) {
  if (db.prepare('UPDATE memory_suppressions SET reason=?,createdAt=MAX(createdAt,?) WHERE fingerprint=?').run(reason, at, key).changes) {
    return
  }
  if (
    db.prepare('INSERT INTO memory_suppressions(id,fingerprint,reason,createdAt) VALUES(?,?,?,?)').run(randomUUID(), key, reason, at)
      .changes !== 1
  ) {
    throw Error('记忆抑制记录未提交')
  }
}

export function suppressMemoryItemInTx(
  db: Database.Database,
  item: { id?: string; text: string; quote?: string | null; sourceTurn?: string | null },
  reason: string,
  at: number,
) {
  if (reason === 'forgotten') {
    // Forgotten rows and their frozen `memory_evidence` quotes remain in SQLite, so keep 1 suppression row per forgotten item
    // while `maxForgottenSuppressionAt` matches against the immutable frozen evidence even after `chat.edit()`.
    upsertSuppressionKeyInTx(db, fingerprint(item.text), reason, at)
    return
  }
  const { rawKeys, clauseKeys } = collectSuppressionKeys(db, item)
  for (const key of rawKeys) upsertSuppressionKeyInTx(db, key, reason, at)
  if (reason !== 'superseded') {
    for (const key of clauseKeys) upsertSuppressionKeyInTx(db, key, reason, at)
  }
}

export function clearMemorySuppressionsInTx(
  db: Database.Database,
  item: { id?: string; text: string; quote?: string | null; sourceTurn?: string | null },
) {
  const { rawKeys, clauseKeys } = collectSuppressionKeys(db, item)
  const all = [...rawKeys, ...clauseKeys]
  if (!all.length) return
  db.prepare('DELETE FROM memory_suppressions WHERE fingerprint IN (SELECT value FROM json_each(?))').run(JSON.stringify(all))
}

export type ForgottenSuppressionIndex = {
  stemMaxAt: Map<string, number>
  bySourceTurn: Map<string, { quote: string; text: string; at: number }[]>
}

export function loadForgottenSuppressionIndex(db: Database.Database): ForgottenSuppressionIndex {
  const rows = db
    .prepare(
      `SELECT m.id, m.text, m.quote, m.sourceTurn, COALESCE(m.validUntil, m.created) AS at, t.question AS turnQuestion,
              GROUP_CONCAT(e.quote, char(30)) AS frozenJoined
       FROM memories m
       LEFT JOIN turns t ON t.id = m.sourceTurn
       LEFT JOIN memory_evidence e ON e.memory_id = m.id AND e.role = 'owner_statement'
       WHERE m.status='forgotten'
       GROUP BY m.id`,
    )
    .all() as {
    id: string
    text: string
    quote: string
    sourceTurn: string | null
    at: number
    turnQuestion: string | null
    frozenJoined: string | null
  }[]
  const stemMaxAt = new Map<string, number>()
  const bySourceTurn = new Map<string, { quote: string; text: string; at: number }[]>()
  for (const row of rows) {
    const rowFrozen = row.frozenJoined ? row.frozenJoined.split('\x1e').filter(Boolean) : []
    for (const stem of collectFactStems(row, row.turnQuestion ?? undefined, rowFrozen)) {
      const prev = stemMaxAt.get(stem)
      if (prev === undefined || row.at > prev) stemMaxAt.set(stem, row.at)
    }
    if (row.sourceTurn) {
      const list = bySourceTurn.get(row.sourceTurn) ?? []
      list.push({ quote: row.quote, text: row.text, at: row.at })
      bySourceTurn.set(row.sourceTurn, list)
    }
  }
  return { stemMaxAt, bySourceTurn }
}

export function maxForgottenSuppressionAt(
  db: Database.Database,
  item: { id?: string; text: string; quote?: string | null; sourceTurn?: string | null; evidence?: readonly { role: string }[] },
  turnQuestion?: string,
  cachedIndex?: ForgottenSuppressionIndex,
): number | null {
  const { rawKeys, clauseKeys } = collectSuppressionKeys(db, item, turnQuestion)
  const incomingStems = collectFactStems(item, turnQuestion)
  const allKeys = [...new Set([...rawKeys, ...clauseKeys])]
  let best = db
    .prepare(
      "SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint IN (SELECT value FROM json_each(?)) AND reason NOT IN ('superseded','manual_fence')",
    )
    .pluck()
    .get(JSON.stringify(allKeys)) as number | null
  const idx = cachedIndex ?? loadForgottenSuppressionIndex(db)
  for (const stem of incomingStems) {
    const at = idx.stemMaxAt.get(stem)
    if (at !== undefined) best = best !== null ? Math.max(best, at) : at
  }
  if (item.sourceTurn && clauseKeys.length) {
    const sameTurn = idx.bySourceTurn.get(item.sourceTurn)
    if (sameTurn?.length) {
      const incomingClauseSet = new Set(clauseKeys)
      for (const row of sameTurn) {
        if (locateSupportingClauseFingerprints(item.sourceTurn, turnQuestion, row.quote || row.text).some((k) => incomingClauseSet.has(k))) {
          best = best !== null ? Math.max(best, row.at) : row.at
        }
      }
    }
  }
  return best
}

const explicitResidenceCityExtract =
  /(?:住在|住于|常住(?:在|于)?|常驻(?:在|于)?|现居(?:在|于)?|定居(?:在|于)?|长期生活在|搬(?:家)?(?:到|去|至|回)|\b(?:live(?:s|d)?\s+in|moved\s+(?:back\s+)?to|based\s+in))\s*([\u4e00-\u9fff]{2,8}|[A-Za-z][A-Za-z\s'-]{1,24})/giu

function hasVerifiedResidenceCityMention(text: string): boolean {
  explicitResidenceCityExtract.lastIndex = 0
  for (const hit of text.matchAll(explicitResidenceCityExtract)) {
    const raw = (hit[1] ?? '').trim().replace(/(?:定居|常住|常驻|长期生活|工作生活|生活|工作)?(?:了)?$/u, '')
    if (!raw) continue
    if (verifyResidenceCityVerdict(raw) === 'verified') return true
    for (let len = Math.min(raw.length, 4); len >= 2; len--) {
      const prefix = raw.slice(0, len)
      const rest = raw.slice(len)
      if (/^(?:工作|生活|发展|定居|常住|常驻|了|$)/u.test(rest) && verifyResidenceCityVerdict(prefix) === 'verified') {
        return true
      }
    }
  }
  return false
}

export function validateTargetReplacement(
  oldItem: typeof MemoryRecord._output,
  input: {
    text: string
    quote: string
    requestedTopicKey: string | null
    inferredSlot: string | null
    residenceEvidence: string
    turnQuestion?: string
    isBackground: boolean
    isExplicit: boolean
    hasSourceTurn?: boolean
    sourceTurn?: string
    sameTurnSameGen?: boolean
    incomingTier?: 'core' | 'episodic'
    incomingScope?: 'exchange' | 'delegation' | 'global'
  },
): string | null {
  if (oldItem.tier !== 'core' || oldItem.origin !== 'owner') return null
  const { text, requestedTopicKey, inferredSlot, residenceEvidence, isBackground, isExplicit, hasSourceTurn, sameTurnSameGen, incomingTier, incomingScope } = input
  if ((incomingTier && incomingTier !== 'core') || (incomingScope && incomingScope !== 'global')) {
    return '临时或非全局记忆不得取代已有全局核心画像'
  }
  const normReq = normalizeTopicKey(requestedTopicKey)
  const targetSlot = canonicalSlotKey(oldItem.topicKey, oldItem.text)
  const targetIsReserved = targetSlot === 'slot:residence_city' || targetSlot === 'slot:preferred_name'

  if (targetSlot === 'slot:residence_city') {
    if (isTemporaryStayText(residenceEvidence) || nonCityDwellingPattern.test(text) || nonCityDwellingPattern.test(residenceEvidence)) {
      return '非有效常驻城市陈述不能取代常驻城市核心画像'
    }
    if (inferredSlot !== 'slot:residence_city' && (isBackground || !hasVerifiedResidenceCityMention(text))) {
      return '非有效常驻城市陈述不能取代常驻城市核心画像'
    }
  }
  if (targetSlot === 'slot:preferred_name' && inferredSlot !== 'slot:preferred_name') {
    return '非有效姓名陈述不能取代姓名核心画像'
  }

  const oldNormKey = normalizeTopicKey(oldItem.topicKey)
  if (isExplicit && oldNormKey && normReq && oldNormKey !== normReq && !targetIsReserved) {
    return '显式取代目标与新主题键不一致，已拒绝跨键覆盖'
  }

  if (
    !isExplicit &&
    !targetIsReserved &&
    (isBackground || (hasSourceTurn && !sameTurnSameGen)) &&
    canonicalFactKey(oldItem.text) !== canonicalFactKey(text)
  ) {
    return '覆盖非内置槽位的既有核心画像必须显式指定取代目标 ID'
  }

  if (isSafetyConstraint(oldItem.text, oldItem.topicKey)) {
    if (isBackground) {
      return '安全与过敏禁忌核心记忆不得由后台自动提取静默覆盖或解除，需用户在对话或设置中显式修改'
    }
    if (hasSourceTurn) {
      return '修改、解除或变更已有安全/过敏核心记忆需要用户显式确认'
    }
  }
  return null
}

export function validateReservedSlotAndReplace(input: {
  text: string
  quote: string
  requestedTopicKey: string | null
  inferredSlot: string | null
  residenceEvidence: string
  turnQuestion?: string
  explicitOld: typeof MemoryRecord._output | null
  isBackground: boolean
  hasSourceTurn?: boolean
  sourceTurn?: string
}): string | null {
  const { text, quote, requestedTopicKey, inferredSlot, residenceEvidence, turnQuestion, explicitOld, isBackground } = input
  const normReq = normalizeTopicKey(requestedTopicKey)
  const targetSlot = explicitOld ? canonicalSlotKey(explicitOld.topicKey, explicitOld.text) : null

  const touchesResidence =
    isResidenceTopicKey(normReq) ||
    inferredSlot === 'slot:residence_city' ||
    Boolean(explicitOld && isResidenceMemory(explicitOld.topicKey, explicitOld.text))

  if (touchesResidence) {
    if (isTemporaryStayText(residenceEvidence)) {
      return '临时差旅或酒店住宿不能覆盖常驻城市画像'
    }
    if (nonCityDwellingPattern.test(text) || nonCityDwellingPattern.test(residenceEvidence)) {
      return '非城市住宅或区域表述不能写入或覆盖常驻城市画像'
    }
    if (hasThirdPartySubject(quote || text) || (turnQuestion && hasThirdPartySubject(residenceEvidence))) {
      return '他人居住信息不能写入或覆盖本人常驻城市画像'
    }
    const cityProven = inferredSlot === 'slot:residence_city' || (!isBackground && hasVerifiedResidenceCityMention(text))
    if (!cityProven) {
      return '常驻城市写入或取代必须基于已验证的真实城市永久居住陈述'
    }
  }

  const touchesName =
    normReq === 'slot:preferred_name' ||
    normReq === 'preferred_name' ||
    inferredSlot === 'slot:preferred_name' ||
    targetSlot === 'slot:preferred_name'

  if (touchesName && inferredSlot !== 'slot:preferred_name') {
    return '姓名槽位写入或取代必须提供本人有效姓名陈述'
  }

  if (!explicitOld) return null
  return validateTargetReplacement(explicitOld, { ...input, isExplicit: true })
}

export function isSupersededBlocked(
  db: Database.Database,
  input: { text: string; quote?: string; sourceTurn?: string },
  fps: { fpText: string; fpQuote: string; normFp: string },
  spokenTurn?: { rowid: number; created: number },
  fresh?: boolean,
): boolean {
  if (fresh) return false
  const supersededAt = db
    .prepare("SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint IN (?, ?, ?) AND reason='superseded'")
    .pluck()
    .get(fps.fpText, fps.fpQuote, fps.normFp) as number | null
  if (supersededAt === null) return false
  const spokenAt = spokenTurn?.created
  if (spokenAt !== undefined && spokenAt > supersededAt) return false
  if (spokenTurn !== undefined) {
    const latestSuperseder = db
      .prepare(
        `SELECT t.rowid AS turnRowid, n.id AS supersederId, n.sourceTurn AS supersederTurn
         FROM memories m
         JOIN memories n ON n.id = m.supersededBy
         LEFT JOIN turns t ON t.id = n.sourceTurn
         WHERE m.status='superseded'
           AND (lower(trim(m.text))=lower(trim(@t)) OR lower(trim(m.quote))=lower(trim(@t))
                OR lower(trim(m.text))=lower(trim(@q)) OR lower(trim(m.quote))=lower(trim(@q)))
         ORDER BY COALESCE(t.rowid, 0) DESC, n.rowid DESC LIMIT 1`,
      )
      .get({ t: input.text, q: input.quote || input.text }) as
      | { turnRowid: number | null; supersederId: string; supersederTurn: string | null }
      | undefined
    if (latestSuperseder) {
      if (latestSuperseder.turnRowid !== null && spokenTurn.rowid > latestSuperseder.turnRowid) {
        return false
      }
      if (input.sourceTurn && latestSuperseder.supersederTurn === input.sourceTurn) {
        const curGen = Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(input.sourceTurn) ?? 0)
        const supRev = db
          .prepare("SELECT MAX(source_rev) FROM memory_evidence WHERE memory_id=? AND source_kind='turn' AND source_id=?")
          .pluck()
          .get(latestSuperseder.supersederId, input.sourceTurn) as number | null
        if (supRev !== null && curGen > supRev) return false
      }
    }
  }
  return true
}

export function violatesTemporalOrder(
  db: Database.Database,
  toSupersede: readonly (typeof MemoryRecord._output)[],
  input: {
    sourceTurn?: string
    spokenAt?: number
    fromCheckpoint?: boolean
    fresh?: boolean
    now: number
    tier?: 'core' | 'episodic'
    effectiveTopicKey?: string | null
    text?: string
  },
): boolean {
  if (!input.sourceTurn || input.fresh) return false
  const { spokenAt, fromCheckpoint, now } = input
  const currentGen = Number(db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(input.sourceTurn) ?? 0)
  // Foreground synthetic test turns with created=0 anchor to `now`; real turns (including chat.edit() which updates turns.created) use spokenAt.
  const effectiveSpoken =
    !fromCheckpoint && (spokenAt === undefined || spokenAt <= 0 || spokenAt > now) ? now : spokenAt
  if (effectiveSpoken === undefined || effectiveSpoken <= 0 || effectiveSpoken > now) return true

  const rowidStmt = db.prepare('SELECT rowid FROM turns WHERE id=?').pluck()
  const incomingRowid = Number(rowidStmt.get(input.sourceTurn))

  for (const item of toSupersede) {
    const manualFence = getManualFence(db, item.id)
    if (manualFence !== null) {
      if (fromCheckpoint ? effectiveSpoken <= manualFence : effectiveSpoken < manualFence) return true
    }
    if (item.sourceTurn === input.sourceTurn) {
      const recordedRev = db
        .prepare("SELECT MAX(source_rev) FROM memory_evidence WHERE memory_id=? AND source_kind='turn' AND source_id=?")
        .pluck()
        .get(item.id, input.sourceTurn) as number | null
      if (recordedRev === null) return true
      if (fromCheckpoint ? currentGen <= recordedRev : currentGen < recordedRev) return true
      continue
    }
    if (item.sourceTurn) {
      if (item.validFrom > effectiveSpoken) return true
      if (item.validFrom === effectiveSpoken && Number(rowidStmt.get(item.sourceTurn)) >= incomingRowid) return true
    } else {
      if (item.validFrom > effectiveSpoken) return true
      if (fromCheckpoint && item.validFrom >= effectiveSpoken) return true
    }
  }

  // P1-C: Prevent a late write or clock-rolled-back write from retroactively overlapping a closed/forgotten/newer historical interval on the same canonical core slot (including key aliases like residence_city vs slot:residence_city).
  if (input.tier === 'core' && (input.effectiveTopicKey || input.text)) {
    const targetKey = canonicalSlotKey(input.effectiveTopicKey, input.text ?? '')
    if (targetKey) {
      const supersededIds = new Set(toSupersede.map((m) => m.id))
      const historyRows = db
        .prepare(
          `SELECT id, text, topicKey, sourceTurn, status, validFrom, validUntil
           FROM memories
           WHERE tier='core' AND origin='owner' AND scope='global' AND scopeRef IS NULL
             AND status IN ('active','superseded','forgotten','expired')`,
        )
        .all() as {
        id: string
        text: string
        topicKey: string | null
        sourceTurn: string | null
        status: string
        validFrom: number
        validUntil: number | null
      }[]
      const revStmt = db.prepare("SELECT MAX(source_rev) FROM memory_evidence WHERE memory_id=? AND source_kind='turn' AND source_id=?").pluck()
      for (const h of historyRows) {
        if (supersededIds.has(h.id)) continue
        if (canonicalSlotKey(h.topicKey, h.text) !== targetKey) continue
        // Allow consecutive edits of the same sourceTurn whose prior generations were already superseded.
        if (h.sourceTurn === input.sourceTurn && h.status === 'superseded') {
          const hRev = revStmt.get(h.id, input.sourceTurn) as number | null
          if (hRev !== null && currentGen > hRev) continue
        }
        if (h.validFrom > effectiveSpoken) return true
        if (h.status !== 'active' && h.validFrom <= effectiveSpoken && (h.validUntil === null || h.validUntil > effectiveSpoken)) {
          return true
        }
      }
    }
  }

  return false
}
