import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { CompactionEpoch } from '@aide/contracts'
import { estimateTextTokens } from './token-budget.js'
import type { ParsedCheckpointSections, SummaryTurn } from './checkpoint-request.js'
import { formatEvidenceRefLines, mergeEvidenceRefs, type CheckpointEvidenceRef } from './checkpoint-evidence.js'
import type { TrackedCheckpointQuote } from './checkpoint-quotes.js'
import {
  EXPLICIT_AMEND_RE,
  KEEP_UNCHANGED_RE,
  batchHasFreshReenableEvidence,
  deltaGroundedInBatch,
  extractDistinctiveTokens,
  extractNumericTokens,
  extractVersionTokens,
  findLatestCancelTurnIndex,
  findUniqueAmendTarget,
  hasBoundPolarityConflict,
  hasCancelIntent,
  hasDistinctiveConflict,
  hasExtraDistinctiveEntity,
  hasMetricFamily,
  hasReenableIntent,
  normStateKey,
  parseDirective,
  sameDistinctiveEntities,
  scoreAmendMatch,
} from './checkpoint-delta.js'

export type CheckpointItem = {
  id: string
  section: 'goal' | 'constraint'
  text: string
  revision: number
  status: 'active' | 'cancelled'
  epochNo: number
}

export type EpochIndexEntry = {
  epochNo: number
  turnCount: number
  firstTurnId: string
  lastTurnId: string
  preview: string
}

export type CheckpointState = {
  version: 1 | 2
  items: CheckpointItem[]
  epochs: EpochIndexEntry[]
  quotes?: TrackedCheckpointQuote[]
  evidenceRefs?: CheckpointEvidenceRef[]
  supersededTexts?: string[]
}

export type StoredEpochRow = {
  id: string
  topic: number
  epoch_no: number
  prev_epoch_id: string | null
  summary: string
  state_json: string
  member_ids_json: string
  member_count: number
  through_rowid: number
  created_at: number
  invalidated_at: number | null
}

export function emptyCheckpointState(): CheckpointState {
  return { version: 2, items: [], epochs: [], quotes: [], evidenceRefs: [], supersededTexts: [] }
}

export function parseCheckpointState(raw?: string | null): CheckpointState {
  if (!raw) return emptyCheckpointState()
  try {
    const parsed = JSON.parse(raw) as Partial<CheckpointState>
    if (parsed && (parsed.version === 1 || parsed.version === 2) && Array.isArray(parsed.items) && Array.isArray(parsed.epochs)) {
      return {
        version: parsed.version,
        items: parsed.items.filter(
          (item): item is CheckpointItem =>
            Boolean(item && typeof item.id === 'string' && typeof item.text === 'string' && (item.section === 'goal' || item.section === 'constraint')),
        ),
        epochs: parsed.epochs.filter(
          (e): e is EpochIndexEntry =>
            Boolean(e && typeof e.epochNo === 'number' && typeof e.firstTurnId === 'string' && typeof e.lastTurnId === 'string'),
        ),
        quotes: Array.isArray(parsed.quotes)
          ? parsed.quotes.filter((q): q is TrackedCheckpointQuote => Boolean(q && typeof q.text === 'string' && typeof q.epochNo === 'number'))
          : [],
        evidenceRefs: Array.isArray(parsed.evidenceRefs)
          ? parsed.evidenceRefs.filter((r): r is CheckpointEvidenceRef => Boolean(r && typeof r.turnId === 'string' && typeof r.label === 'string'))
          : [],
        supersededTexts: Array.isArray(parsed.supersededTexts)
          ? parsed.supersededTexts.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).slice(-24)
          : [],
      }
    }
  } catch {}
  return emptyCheckpointState()
}

// Annotate Section 1 & Section 2 lines inside standalone compactor input with `[id=... rev=...]` in place,
// avoiding duplicating active goals/constraints while keeping stored foreground summaries clean.
export function annotatePriorSummaryForCompactor(priorSummary: string, state: CheckpointState): { text: string; annotated: boolean } {
  const active = state.items.filter((i) => i.status === 'active')
  if (!priorSummary.trim() || !active.length) return { text: priorSummary, annotated: false }
  const goalsByNorm = new Map<string, CheckpointItem>()
  const constraintsByNorm = new Map<string, CheckpointItem>()
  for (const item of active) {
    const key = normStateKey(item.text)
    if (!key) continue
    if (item.section === 'goal') goalsByNorm.set(key, item)
    else constraintsByNorm.set(key, item)
  }
  let section: 'goal' | 'constraint' | 'other' = 'other'
  let annotatedCount = 0
  const out = priorSummary.split('\n').map((line) => {
    const trimmed = line.trim()
    if (/^#{1,3}\s*(?:1[.、\s]*)?当前目标与待办/u.test(trimmed)) {
      section = 'goal'
      return line
    }
    if (/^#{1,3}\s*(?:2[.、\s]*)?已确认结论与约束/u.test(trimmed)) {
      section = 'constraint'
      return line
    }
    if (/^#{1,3}\s+/u.test(trimmed)) {
      section = 'other'
      return line
    }
    if (section === 'other' || !/^[-*•]\s+/u.test(trimmed)) return line
    const body = trimmed.replace(/^[-*•]\s+/u, '').trim()
    const match = (section === 'goal' ? goalsByNorm : constraintsByNorm).get(normStateKey(body))
    if (!match) return line
    annotatedCount++
    return `- [id=${match.id} rev=${match.revision}] ${body}`
  })
  return { text: out.join('\n'), annotated: annotatedCount > 0 }
}

export function loadLatestEpoch(db: Database.Database, topic: number): StoredEpochRow | null {
  const row = db
    .prepare(
      `SELECT id, topic, epoch_no, prev_epoch_id, summary, state_json, member_ids_json,
              member_count, through_rowid, created_at, invalidated_at
       FROM compaction_epochs
       WHERE topic = ? AND invalidated_at IS NULL
       ORDER BY epoch_no DESC, rowid DESC LIMIT 1`,
    )
    .get(topic) as StoredEpochRow | undefined
  return row ?? null
}

export function buildNextCheckpointStateWithDelta(
  prev: CheckpointState,
  input: {
    epochNo: number
    goals: readonly string[]
    constraints: readonly string[]
    llmGoals?: readonly string[]
    llmConstraints?: readonly string[]
    turnsToCompact: readonly SummaryTurn[]
    evidenceRefs?: readonly CheckpointEvidenceRef[]
  },
): { state: CheckpointState; supersededItemIds: Set<string>; newSupersededTexts: string[] } {
  const items: CheckpointItem[] = prev.items.map((item) => ({ ...item }))
  const priorRevById = new Map(prev.items.map((i) => [i.id, i.revision]))
  const supersededItemIds = new Set<string>()
  const llmTouchedIds = new Set<string>()
  const llmConsumedTexts: string[] = []
  const cancelledInThisBatch = new Map<string, number>()
  const cancelOrder = new Map<string, number>()
  let cancelSeq = 0
  const newSupersededTexts: string[] = []
  const supersededNorms = new Set((prev.supersededTexts ?? []).map(normStateKey).filter(Boolean))
  const allowIncognito = input.turnsToCompact.length > 0 && input.turnsToCompact.every((t) => Boolean(t.memoryDisabled))
  const cleanOwnerTexts = input.turnsToCompact
    .filter((t) => t.kind === 'chat' && !t.tainted && !t.historyTainted && !t.secretBlocked && (allowIncognito || !t.memoryDisabled))
    .map((t) => t.ownerText ?? t.question)

  const recordSupersededText = (text: string) => {
    newSupersededTexts.push(text)
    const norm = normStateKey(text)
    if (norm) supersededNorms.add(norm)
  }

  const recordLlmTouch = (id: string, ...texts: string[]) => {
    llmTouchedIds.add(id)
    for (const t of texts) if (t) llmConsumedTexts.push(t)
    const touched = items.find((item) => item.id === id)
    if (touched?.section === 'constraint') {
      for (const g of items) {
        if (g.section !== 'goal' || g.status !== 'active') continue
        if (sameDistinctiveEntities(g.text, touched.text) && scoreAmendMatch(g.text, touched.text, true) >= 0) {
          llmTouchedIds.add(g.id)
          llmConsumedTexts.push(g.text)
        }
      }
    }
  }

  const hasNewValueBeyond = (existingText: string, candidateText: string) => {
    const oldNums = extractNumericTokens(existingText)
    const newNums = extractNumericTokens(candidateText)
    for (const n of newNums) if (!oldNums.has(n)) return true
    const oldVers = extractVersionTokens(existingText)
    const newVers = extractVersionTokens(candidateText)
    for (const v of newVers) if (!oldVers.has(v)) return true
    return false
  }

  const syncMirroredGoals = (oldConstraintText: string, mode: 'cancel' | 'update', updatedText?: string) => {
    for (const g of items) {
      if (g.section !== 'goal' || g.status !== 'active') continue
      if (!sameDistinctiveEntities(g.text, oldConstraintText) || scoreAmendMatch(g.text, oldConstraintText, true) < 0) continue
      if (mode === 'cancel') {
        recordSupersededText(g.text)
        g.status = 'cancelled'
        g.revision++
        g.epochNo = input.epochNo
        cancelOrder.set(g.id, ++cancelSeq)
      } else if (updatedText && normStateKey(g.text) !== normStateKey(updatedText)) {
        recordSupersededText(g.text)
        g.text = updatedText
        g.revision++
        g.epochNo = input.epochNo
      }
    }
  }

  const contradictsActiveConstraint = (text: string) =>
    items.some(
      (a) =>
        a.section === 'constraint' &&
        a.status === 'active' &&
        sameDistinctiveEntities(a.text, text) &&
        scoreAmendMatch(a.text, text, true) >= 0 &&
        (hasNewValueBeyond(a.text, text) || hasNewValueBeyond(text, a.text)),
    )

  const groundingScopeFor = (section: 'goal' | 'constraint', targetId: string | undefined, targetText: string, newText: string) => {
    const allowed = new Set([...extractDistinctiveTokens(targetText), ...extractDistinctiveTokens(newText)])
    const competing = new Set<string>()
    const otherSets: Set<string>[] = []
    for (const item of items) {
      if (item.id === targetId || item.section !== section) continue
      const toks = extractDistinctiveTokens(item.text)
      if (toks.size) otherSets.push(toks)
      for (const tok of toks) if (!allowed.has(tok)) competing.add(tok)
    }
    return { competing, otherSets }
  }

  const recordCancel = (item: CheckpointItem) => {
    const oldText = item.text
    supersededItemIds.add(item.id)
    recordSupersededText(oldText)
    item.status = 'cancelled'
    item.revision++
    item.epochNo = input.epochNo
    cancelOrder.set(item.id, ++cancelSeq)
    const cancelPos = findLatestCancelTurnIndex(cleanOwnerTexts, oldText)
    cancelledInThisBatch.set(item.id, cancelPos >= 0 ? cancelPos : Math.max(0, cleanOwnerTexts.length - 1) * 100_000 + 99_999)
    if (item.section === 'constraint') syncMirroredGoals(oldText, 'cancel')
  }

  const applyOne = (section: 'goal' | 'constraint', rawText: string, source: 'llm' | 'deterministic') => {
    const parsed = parseDirective(rawText)
    if (!parsed) return

    if (parsed.echoedId && items.some((i) => i.id === parsed.echoedId)) return

    const isCancel = parsed.structured
      ? parsed.op === 'cancel'
      : hasCancelIntent(parsed.text) && !hasReenableIntent(parsed.text)
    const cleanText = parsed.text.trim()
    const cleanNorm = normStateKey(cleanText)

    // 1. Versioned ID/rev target match first (only for explicit update/cancel, never for [新增])
    if (parsed.targetId && parsed.op !== 'add') {
      const target = items.find((item) => item.id === parsed.targetId && item.section === section && item.status === 'active')
      if (!target) return
      const revValid =
        parsed.expectedRev === undefined ||
        target.revision === parsed.expectedRev ||
        (llmTouchedIds.has(target.id) && priorRevById.get(target.id) === parsed.expectedRev)
      if (!revValid) return
      if (!isCancel && cleanText && normStateKey(target.text) === cleanNorm) {
        target.epochNo = Math.max(target.epochNo, input.epochNo)
        if (source === 'llm') recordLlmTouch(target.id, target.text)
        return
      }
      // Reject wrong-ID entity/dimension mismatch symmetrically (e.g. 上海 targeting 通用 ID OR 通用 targeting 上海 ID).
      if (!isCancel && cleanText && scoreAmendMatch(target.text, cleanText, true) < 0) return
      if (
        !isCancel &&
        cleanText &&
        !sameDistinctiveEntities(target.text, cleanText) &&
        items.some((other) => other.id !== target.id && other.section === section && sameDistinctiveEntities(other.text, cleanText))
      ) {
        return
      }
      if (isCancel && cleanText && (hasDistinctiveConflict(target.text, cleanText) || hasExtraDistinctiveEntity(target.text, cleanText) || hasBoundPolarityConflict(target.text, cleanText))) return
      if (section === 'goal' && !isCancel && cleanText && contradictsActiveConstraint(cleanText)) return
      const scope = groundingScopeFor(section, target.id, target.text, cleanText)
      if (!deltaGroundedInBatch(input.turnsToCompact.length, cleanOwnerTexts, target.text, cleanText, isCancel, scope.competing, scope.otherSets)) return
      if (source === 'llm') recordLlmTouch(target.id, target.text, cleanText)
      if (isCancel) {
        const cancelIdx = findLatestCancelTurnIndex(cleanOwnerTexts, target.text)
        if (cancelIdx >= 0 && batchHasFreshReenableEvidence(cleanOwnerTexts, target.text, cancelIdx)) return
        recordCancel(target)
      } else if (cleanText) {
        const oldText = target.text
        supersededItemIds.add(target.id)
        recordSupersededText(oldText)
        target.text = cleanText
        target.revision++
        target.epochNo = input.epochNo
        if (target.section === 'constraint') syncMirroredGoals(oldText, 'update', cleanText)
      }
      return
    }

    if (!cleanText) return

    // 2. Active item match (exact first, then unique highest-score non-conflicting distinctive match)
    const activeItems = items.filter((item) => item.status === 'active')
    const isKeepUnchanged =
      !parsed.structured &&
      !isCancel &&
      (KEEP_UNCHANGED_RE.test(cleanText) || (/(?:取消|解除|废止|作废)/u.test(cleanText) && !hasCancelIntent(cleanText)))
    const isReenable = !parsed.structured && !isCancel && hasReenableIntent(cleanText)
    // Route plain LLM value updates on an exact-entity active item (e.g. "酒店预算 1100 元" or interrogative "酒店预算 1300 元")
    // through Step 2 grounding so grounded updates replace in-place and ungrounded/interrogative values never create dual-active items.
    const exactEntityActive =
      source === 'llm' && !parsed.structured && !isCancel && !isKeepUnchanged && !isReenable && !parsed.explicitAmend && hasMetricFamily(cleanText)
        ? activeItems.find(
            (a) =>
              a.section === section &&
              hasMetricFamily(a.text) &&
              sameDistinctiveEntities(a.text, cleanText) &&
              scoreAmendMatch(a.text, cleanText, true) >= 0 &&
              (hasNewValueBeyond(a.text, cleanText) || hasNewValueBeyond(cleanText, a.text)),
          )
        : undefined
    const rawExisting =
      findUniqueAmendTarget(
        activeItems,
        section,
        cleanText,
        parsed.explicitAmend || isCancel || isKeepUnchanged || isReenable,
      ) ?? exactEntityActive
    const hasCancelledExactMatch = items.some(
      (i) => i.status === 'cancelled' && i.section === section && sameDistinctiveEntities(i.text, cleanText),
    )
    const existing =
      rawExisting &&
      hasExtraDistinctiveEntity(rawExisting.text, cleanText) &&
      (isCancel || isReenable || hasCancelledExactMatch)
        ? undefined
        : rawExisting
    if (existing) {
      if ((isKeepUnchanged || isReenable) && !hasNewValueBeyond(existing.text, cleanText)) {
        existing.epochNo = Math.max(existing.epochNo, input.epochNo)
        return
      }
      if (isCancel) {
        const scope = groundingScopeFor(section, existing.id, existing.text, cleanText)
        if (!deltaGroundedInBatch(input.turnsToCompact.length, cleanOwnerTexts, existing.text, cleanText, true, scope.competing, scope.otherSets)) return
        const cancelPos = findLatestCancelTurnIndex(cleanOwnerTexts, existing.text)
        // If a strictly later clause/turn in the same batch explicitly re-enabled this item, do NOT leave it cancelled!
        if (cancelPos >= 0 && batchHasFreshReenableEvidence(cleanOwnerTexts, existing.text, cancelPos)) return
        // ADR 186: never let deterministic heuristics override an item already revised by the LLM in this batch.
        if (source === 'deterministic' && llmTouchedIds.has(existing.id)) return
        if (source === 'llm') recordLlmTouch(existing.id, existing.text, cleanText)
        recordCancel(existing)
      } else if (normStateKey(existing.text) !== cleanNorm) {
        // ADR 186: never let deterministic heuristics override an LLM revision, nor let a plain non-delta old-value echo
        // roll back an explicit revision (while still allowing genuine model-less 900 -> 1100 -> 900 reversals!).
        if (source === 'deterministic' && llmTouchedIds.has(existing.id)) return
        if (!parsed.explicitAmend && (llmTouchedIds.has(existing.id) || supersededNorms.has(cleanNorm))) return
        if (section === 'goal' && contradictsActiveConstraint(cleanText)) return
        const scope = groundingScopeFor(section, existing.id, existing.text, cleanText)
        if (!deltaGroundedInBatch(input.turnsToCompact.length, cleanOwnerTexts, existing.text, cleanText, false, scope.competing, scope.otherSets)) return
        if (source === 'llm') recordLlmTouch(existing.id, existing.text, cleanText)
        const oldText = existing.text
        supersededItemIds.add(existing.id)
        recordSupersededText(oldText)
        existing.text = cleanText
        existing.revision++
        existing.epochNo = input.epochNo
        if (existing.section === 'constraint') syncMirroredGoals(oldText, 'update', cleanText)
      } else {
        existing.epochNo = Math.max(existing.epochNo, input.epochNo)
        // Only explicit amendments mark llmTouchedIds on an unchanged value; passive carry-over echoes must NOT block deterministic cancels!
        if (source === 'llm' && parsed.explicitAmend) recordLlmTouch(existing.id, existing.text)
      }
      return
    }

    if (isCancel) return

    // 3. Explicit re-enable check against cancelled items with identical distinctive entities BEFORE superseded-echo suppression!
    const cancelledItems = items.filter((item) => item.status === 'cancelled' && sameDistinctiveEntities(item.text, cleanText))
    const cancelledMatch = findUniqueAmendTarget(cancelledItems, section, cleanText, true)
    if (cancelledMatch) {
      const afterIdx = cancelledInThisBatch.get(cancelledMatch.id) ?? -1
      if (!batchHasFreshReenableEvidence(cleanOwnerTexts, cleanText, afterIdx)) return
      cancelledMatch.status = 'active'
      cancelledMatch.text = cleanText
      cancelledMatch.revision++
      cancelledMatch.epochNo = input.epochNo
      cancelledInThisBatch.delete(cancelledMatch.id)
      if (source === 'llm') recordLlmTouch(cancelledMatch.id, cleanText)
      return
    }

    if (source === 'deterministic' && llmTouchedIds.size > 0) {
      const matchesConsumed = llmConsumedTexts.some((t) => sameDistinctiveEntities(t, cleanText) && scoreAmendMatch(t, cleanText, true) >= 0)
      if (matchesConsumed) return
    }

    // Deduplicate same-entity, same-value paraphrases (require IDENTICAL distinctive entity sets so e.g.
    // "上海酒店预算 800 元" is NEVER swallowed by "酒店预算 800 元", while "酒店预算上限 800 元" deduplicates cleanly).
    const sameValueActive = activeItems.find(
      (a) =>
        a.section === section &&
        sameDistinctiveEntities(a.text, cleanText) &&
        scoreAmendMatch(a.text, cleanText, true) >= 0 &&
        !hasNewValueBeyond(a.text, cleanText) &&
        !hasNewValueBeyond(cleanText, a.text),
    )
    if (sameValueActive) {
      sameValueActive.epochNo = Math.max(sameValueActive.epochNo, input.epochNo)
      if (source === 'llm' && parsed.explicitAmend) recordLlmTouch(sameValueActive.id, sameValueActive.text)
      return
    }

    // Never add a Goal contradicting an exact-entity active constraint (even on first compaction or with [更新]/[新增]).
    if (section === 'goal' && contradictsActiveConstraint(cleanText)) return

    // Never re-add a superseded value for an exact-entity active item.
    if (supersededNorms.has(cleanNorm)) return
    const allSuperseded = [...(prev.supersededTexts ?? []), ...newSupersededTexts]
    if (!parsed.explicitAmend) {
      const sameSubjectActive = activeItems.find((a) => sameDistinctiveEntities(a.text, cleanText) && scoreAmendMatch(a.text, cleanText, true) >= 0)
      if (sameSubjectActive && normStateKey(sameSubjectActive.text) !== cleanNorm && allSuperseded.length) {
        const cleanNums = extractNumericTokens(cleanText)
        const activeNums = extractNumericTokens(sameSubjectActive.text)
        const cleanVers = extractVersionTokens(cleanText)
        const activeVers = extractVersionTokens(sameSubjectActive.text)
        const echoesOld = allSuperseded.some((old) => {
          if (!sameDistinctiveEntities(old, cleanText) || scoreAmendMatch(old, cleanText, true) < 0) return false
          const oldNums = extractNumericTokens(old)
          const oldVers = extractVersionTokens(old)
          const numOverlap = [...cleanNums].some((n) => oldNums.has(n) && !activeNums.has(n))
          const verOverlap = [...cleanVers].some((v) => oldVers.has(v) && !activeVers.has(v))
          return numOverlap || verOverlap || (!cleanNums.size && !cleanVers.size)
        })
        if (echoesOld) return
      }
    }

    if (section === 'goal') {
      const cancelledConstraint = findUniqueAmendTarget(
        items.filter((i) => i.section === 'constraint' && i.status === 'cancelled' && sameDistinctiveEntities(i.text, cleanText)),
        'constraint',
        cleanText,
        true,
      )
      if (cancelledConstraint) return
    }

    // If an exact-entity metric constraint or Goal already exists with a different value (and compatible bound polarity),
    // require turn-batch grounding before adding a new contradicting LLM constraint (blocks interrogative [新增]/plain echoes
    // while allowing grounded complementary bounds like "[新增] 酒店预算下限 500 元").
    if (source === 'llm' && section === 'constraint' && hasMetricFamily(cleanText)) {
      const sibling = activeItems.find(
        (a) =>
          hasMetricFamily(a.text) &&
          sameDistinctiveEntities(a.text, cleanText) &&
          scoreAmendMatch(a.text, cleanText, true) >= 0 &&
          (hasNewValueBeyond(a.text, cleanText) || hasNewValueBeyond(cleanText, a.text)),
      )
      if (sibling) {
        const scope = groundingScopeFor(sibling.section, sibling.id, sibling.text, cleanText)
        if (!deltaGroundedInBatch(input.turnsToCompact.length, cleanOwnerTexts, sibling.text, cleanText, false, scope.competing, scope.otherSets)) {
          return
        }
      }
    }

    const newId = `${section[0]}${input.epochNo}-${items.length + 1}`
    items.push({
      id: newId,
      section,
      text: cleanText,
      revision: 1,
      status: 'active',
      epochNo: input.epochNo,
    })
    if (section === 'constraint') syncMirroredGoals(cleanText, 'update', cleanText)
    if (source === 'llm') recordLlmTouch(newId, cleanText)
  }

  const llmGoals = input.llmGoals ?? []
  const llmConstraints = input.llmConstraints ?? []
  const isDelta = (s: string) => {
    const p = parseDirective(s)
    if (!p) return false
    if (p.structured) return p.op === 'update' || p.op === 'cancel'
    return hasCancelIntent(p.text) || EXPLICIT_AMEND_RE.test(p.text)
  }
  for (const c of llmConstraints.filter(isDelta)) applyOne('constraint', c, 'llm')
  for (const c of llmConstraints.filter((s) => !isDelta(s))) applyOne('constraint', c, 'llm')
  for (const c of input.constraints) applyOne('constraint', c, 'deterministic')

  for (const g of llmGoals.filter(isDelta)) applyOne('goal', g, 'llm')
  for (const g of llmGoals.filter((s) => !isDelta(s))) applyOne('goal', g, 'llm')
  for (const g of input.goals) applyOne('goal', g, 'deterministic')

  const activeGoals = items
    .filter((i) => i.section === 'goal' && i.status === 'active')
    .sort((a, b) => b.epochNo - a.epochNo || b.revision - a.revision)
    .slice(0, 12)
  const activeConstraints = items
    .filter((i) => i.section === 'constraint' && i.status === 'active')
    .sort((a, b) => b.epochNo - a.epochNo || b.revision - a.revision)
    .slice(0, 28)
  const cancelled = items
    .filter((i) => i.status === 'cancelled')
    .sort((a, b) => b.epochNo - a.epochNo || (cancelOrder.get(b.id) ?? -1) - (cancelOrder.get(a.id) ?? -1) || b.revision - a.revision)
    .slice(0, 16)

  const previewSource = activeConstraints[0]?.text ?? activeGoals[0]?.text ?? '无新增可信结论'
  const nextEpoch: EpochIndexEntry = {
    epochNo: input.epochNo,
    turnCount: input.turnsToCompact.length,
    firstTurnId: input.turnsToCompact[0]?.id ?? '',
    lastTurnId: input.turnsToCompact.at(-1)?.id ?? '',
    preview: previewSource.replace(/\s+/g, ' ').slice(0, 60),
  }
  const epochs = [...prev.epochs.filter((e) => e.epochNo < input.epochNo), nextEpoch].slice(-16)
  const evidenceRefs = mergeEvidenceRefs(prev.evidenceRefs ?? [], input.evidenceRefs ?? [], input.epochNo)
  const dedupeSuperseded = (list: readonly string[]) => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const s of list) {
      const k = normStateKey(s)
      if (!k || seen.has(k)) continue
      seen.add(k)
      out.push(s)
    }
    return out
  }
  const uniqueNewSuperseded = dedupeSuperseded(newSupersededTexts)
  const supersededTexts = dedupeSuperseded([...(prev.supersededTexts ?? []), ...uniqueNewSuperseded]).slice(-32)

  return {
    state: {
      version: 2,
      items: [...activeGoals, ...activeConstraints, ...cancelled],
      epochs,
      quotes: prev.quotes ?? [],
      evidenceRefs,
      supersededTexts,
    },
    supersededItemIds,
    newSupersededTexts: uniqueNewSuperseded,
  }
}

export function buildNextCheckpointState(
  prev: CheckpointState,
  input: Parameters<typeof buildNextCheckpointStateWithDelta>[1],
): CheckpointState {
  return buildNextCheckpointStateWithDelta(prev, input).state
}

export function formatEpochTocLine(epochs: readonly EpochIndexEntry[]): string {
  if (!epochs.length) return ''
  const parts = epochs
    .slice(-8)
    .map((e) => `E${e.epochNo}(${e.turnCount}轮, turn_id=${e.firstTurnId})`)
  return `归档代次：${parts.join(' → ')}`
}

export function renderBudgetedCheckpoint(input: {
  goals: readonly string[]
  constraints: readonly string[]
  anchorLines: readonly string[]
  evidenceRefs?: readonly CheckpointEvidenceRef[]
  quotes: readonly string[]
  epochs: readonly EpochIndexEntry[]
  budgetTokens: number
  footer: string
}): string {
  const renderList = (items: readonly string[]) => (items.length ? items.map((item) => `- ${item}`).join('\n') : '- （暂无）')
  const render = (sections: ParsedCheckpointSections) =>
    [
      '<checkpoint>',
      '## 1. 当前目标与待办',
      renderList(sections.goals),
      '',
      '## 2. 已确认结论与约束',
      renderList(sections.constraints),
      '',
      '## 3. 精确锚点',
      renderList(sections.anchorLines),
      '',
      '## 4. 关键用户原话',
      renderList(sections.quotes),
      '',
      input.footer,
      '</checkpoint>',
    ].join('\n')

  const emptySections: ParsedCheckpointSections = { goals: [], constraints: [], anchorLines: [], quotes: [] }
  const totalBudget = Math.max(120, Math.floor(input.budgetTokens * 0.75) - estimateTextTokens(render(emptySections)))
  const evidenceLines = formatEvidenceRefLines(input.evidenceRefs ?? [])
  const tocLine = formatEpochTocLine(input.epochs)
  const fullAnchors = [...evidenceLines, ...input.anchorLines, ...(tocLine ? [tocLine] : [])]

  const candidates: Record<keyof ParsedCheckpointSections, readonly string[]> = {
    goals: input.goals,
    constraints: input.constraints,
    anchorLines: fullAnchors,
    quotes: input.quotes,
  }
  const shares: Record<keyof ParsedCheckpointSections, number> = {
    goals: 0.2,
    constraints: 0.4,
    anchorLines: 0.25,
    quotes: 0.15,
  }

  const sections: ParsedCheckpointSections = { goals: [], constraints: [], anchorLines: [], quotes: [] }
  const taken = new Map<keyof ParsedCheckpointSections, Set<number>>([
    ['goals', new Set()],
    ['constraints', new Set()],
    ['anchorLines', new Set()],
    ['quotes', new Set()],
  ])
  let usedTotal = 0

  for (const key of ['anchorLines', 'constraints', 'goals', 'quotes'] as const) {
    let sectionLimit = Math.floor(totalBudget * shares[key])
    const list = candidates[key]
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!
      const cost = estimateTextTokens('- ' + item + '\n')
      if (cost > sectionLimit || usedTotal + cost > totalBudget) continue
      sections[key].push(item)
      taken.get(key)!.add(i)
      sectionLimit -= cost
      usedTotal += cost
    }
  }

  let surplus = totalBudget - usedTotal
  for (const key of ['anchorLines', 'constraints', 'goals', 'quotes'] as const) {
    const list = candidates[key]
    const seen = taken.get(key)!
    for (let i = 0; i < list.length && surplus > 0; i++) {
      if (seen.has(i)) continue
      const item = list[i]!
      const cost = estimateTextTokens('- ' + item + '\n')
      if (cost > surplus) continue
      sections[key].push(item)
      seen.add(i)
      surplus -= cost
    }
  }

  return render(sections)
}

export function recordCompactionEpochInTx(
  db: Database.Database,
  input: {
    topic: number
    epochNo: number
    prevEpochId: string | null
    summary: string
    state: CheckpointState
    turns: readonly { id: string; generation: number | null }[]
    throughRowid: number
    now: number
  },
): { epochId: string; marked: number } {
  const epochId = randomUUID()
  const memberIds = input.turns.map((t) => t.id)
  if (
    db
      .prepare(
        `INSERT INTO compaction_epochs(
           id, topic, epoch_no, prev_epoch_id, summary, state_json, member_ids_json,
           member_count, through_rowid, created_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        epochId,
        input.topic,
        input.epochNo,
        input.prevEpochId,
        input.summary,
        JSON.stringify(input.state),
        JSON.stringify(memberIds),
        memberIds.length,
        input.throughRowid,
        input.now,
      ).changes !== 1
  ) {
    throw Error('检查点代次记录未提交')
  }

  const markOne = db.prepare(
    `UPDATE turns
     SET compacted = 1, compaction_epoch_id = ?, compacted_generation = ?
     WHERE id = ? AND topic = ? AND compacted = 0 AND kind = 'chat' AND state != 'writing'
     RETURNING id`,
  )
  let marked = 0
  for (const t of input.turns) {
    const row = markOne.get(epochId, t.generation ?? 0, t.id, input.topic) as { id: string } | undefined
    if (!row || row.id !== t.id) throw Error('归档成员标记未提交')
    marked++
  }
  return { epochId, marked }
}

export function invalidateCompactionEpochsInTx(db: Database.Database, topic: number, now: number): number {
  const invalidated = db
    .prepare('UPDATE compaction_epochs SET invalidated_at = COALESCE(invalidated_at, ?) WHERE topic = ? AND invalidated_at IS NULL')
    .run(now, topic).changes
  db.prepare('UPDATE turns SET compaction_epoch_id = NULL, compacted_generation = NULL WHERE topic = ? AND compaction_epoch_id IS NOT NULL').run(topic)
  return invalidated
}

export function resetTopicArchiveInTx(db: Database.Database, topic: number, now: number): number {
  const invalidated = invalidateCompactionEpochsInTx(db, topic, now)
  db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND compacted != 0').run(topic)
  db.prepare(
    `UPDATE chat_topics
     SET compacted_through_rowid = 0,
         checkpoint_summary = '',
         checkpoint_anchors = '[]',
         anchor_turn_id = NULL,
         anchor_prompt_tokens = 0
     WHERE id = ?`,
  ).run(topic)
  return invalidated
}

export function listTopicEpochs(db: Database.Database, topic: number): CompactionEpoch[] {
  const rows = db
    .prepare(
      `SELECT id, topic, epoch_no, prev_epoch_id, summary, member_count, through_rowid, created_at, invalidated_at
       FROM compaction_epochs
       WHERE topic = ? AND invalidated_at IS NULL
       ORDER BY epoch_no DESC, rowid DESC LIMIT 32`,
    )
    .all(topic) as Omit<StoredEpochRow, 'state_json' | 'member_ids_json'>[]
  return rows.map((row) => ({
    id: row.id,
    topic: row.topic,
    epochNo: row.epoch_no,
    prevEpochId: row.prev_epoch_id,
    summary: row.summary,
    memberCount: row.member_count,
    throughRowid: row.through_rowid,
    createdAt: row.created_at,
  }))
}
