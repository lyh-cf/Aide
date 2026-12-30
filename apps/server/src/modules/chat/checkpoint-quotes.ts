import type Database from 'better-sqlite3'
import { SECRET_TRIPWIRE } from '../../inference-guard.js'
import { resolveClarificationReply } from '../clarification/index.js'
import { AMOUNT_ANCHOR_RE, URL_ANCHOR_RE, extractAnchors } from './anchors.js'
import type { SummaryTurn } from './checkpoint-request.js'

export const CONSTRAINT_CLAUSE_RE =
  /(?:绝对不要|千万不要|不要推荐|不推荐|严禁|禁止|绝不|从不|一律|必须|务必|只住|只选|只看|只考虑|只用|不能|不可|上限|预算|过敏|忌口|不吃|决定|敲定|确认采用|约定)/u

export const selectionPrefix = '澄清选择：'

const CANCEL_CUE_SCAN_RE =
  /(?:取消(?!政策|条款|规定|规则)|不再要求|不再需要|解除|废止|作废|不再限制|不用再)/gu
const NEGATED_CANCEL_CLAUSE_RE =
  /(?:不要|别|勿|不能|不可|切忌|千万别|无需|不必|不用|并非|不是|没有|没|未曾|还未|暂不|先不|仍不|绝不|决不|不打算|不想|不会|没打算|并未|尚未)/u
const NEGATED_DIRECT_PREFIX_RE = /(?:不|未|不再)$/u
const ALLOWED_CANCEL_PREFIX_RE = /(?:免费|可|支持|允许)[^,，。！？!?;；\n]{0,6}$/u

export function hasCancelIntent(text: string): boolean {
  CANCEL_CUE_SCAN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CANCEL_CUE_SCAN_RE.exec(text)) !== null) {
    const rawPrefix = text.slice(0, match.index)
    const clausePrefix = rawPrefix.split(/[。！？!?\n；;，]|,(?!\d)/u).at(-1)?.trim() ?? ''
    const isCancelWord = match[0] === '取消'
    const negated =
      NEGATED_CANCEL_CLAUSE_RE.test(clausePrefix) ||
      NEGATED_DIRECT_PREFIX_RE.test(clausePrefix) ||
      (isCancelWord && ALLOWED_CANCEL_PREFIX_RE.test(clausePrefix))
    if (!negated) {
      CANCEL_CUE_SCAN_RE.lastIndex = 0
      return true
    }
  }
  CANCEL_CUE_SCAN_RE.lastIndex = 0
  return false
}

const QUESTION_ENDING_RE = /[?？]\s*$/u
const CLAUSE_FINAL_Q_RE = /(?:吗|么|呢|行不行|可以吗|好不好)[?？。!\s]*$/u
const INTERROGATIVE_ANYWHERE_RE =
  /(?:是否|要不要|还必须|还需要|还能不能|能不能|可不可以|在哪里|多少钱|怎么样|如果恢复|假如恢复)/u

export function isInterrogativeClause(text: string): boolean {
  const clean = text.trim()
  return QUESTION_ENDING_RE.test(clean) || CLAUSE_FINAL_Q_RE.test(clean) || INTERROGATIVE_ANYWHERE_RE.test(clean)
}

export type TrackedCheckpointQuote = {
  text: string
  epochNo: number
  role: 'amendment' | 'cancellation' | 'active' | 'general'
  itemId?: string
}

export function stripNonUserBoilerplate(question: string): string {
  return question
    .replace(/\[已附上文件:[^\]]+\]\n?/g, '')
    .replace(/\[附件视频：[^\]]+\]\n?/g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .trim()
}

export function quoteText(value: string) {
  const trimmed = value.trim()
  const bare = /^(?:「.*」|“.*”|".*"|『.*』)$/u.test(trimmed) ? trimmed.slice(1, -1) : trimmed
  return bare.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

// Compare within one owner message. Do not concatenate across turns or accept paraphrases.
export function verifiedQuotes(quotes: string[], owners: Iterable<string>) {
  const pending = new Set(quotes.map(quoteText).filter(Boolean))
  if (!pending.size) return []
  for (const source of owners) {
    const text = stripNonUserBoilerplate(source).normalize('NFC').replace(/\s+/gu, ' ')
    for (const quote of pending) if (text.includes(quote)) pending.delete(quote)
    if (!pending.size) break
  }
  return quotes.filter((item) => {
    const text = quoteText(item)
    return text && !pending.has(text)
  })
}

// Old checkpoints may predate verification. Recheck at most the retained quotes against
// archived owner text, including only free text from a clarification reply.
export function* archivedOwners(db: Database.Database, topic: number) {
  const rows = db
    .prepare(
      `SELECT t.id,t.question,r.id AS reply FROM turns t
    LEFT JOIN turn_clarifications r ON r.reply_turn_id=t.id
    WHERE t.topic=? AND t.compacted=1 AND t.kind='chat' AND t.tainted=0 AND t.history_tainted=0
      AND t.memoryDisabled=0 AND (t.failure IS NULL OR t.failure NOT LIKE ?) AND t.state!='writing'
    ORDER BY t.rowid DESC`,
    )
    .iterate(topic, `%${SECRET_TRIPWIRE}%`) as Iterable<{ id: string; question: string; reply: string | null }>
  for (const row of rows) yield row.reply ? (resolveClarificationReply(db, row.id)?.ownerText ?? '') : row.question
}

// Preserve semantic punctuation (., -, /, :) so `v1.23` and `v12.3` never collapse to the same key.
function normQuoteKey(text: string): string {
  return quoteText(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,，。！？!?;；、'"`「」『』“”‘’()（）\[\]【】<>《》]+/gu, '')
}

function quoteHasAnchorOrConstraint(text: string): boolean {
  URL_ANCHOR_RE.lastIndex = 0
  AMOUNT_ANCHOR_RE.lastIndex = 0
  const hit = CONSTRAINT_CLAUSE_RE.test(text) || URL_ANCHOR_RE.test(text) || AMOUNT_ANCHOR_RE.test(text)
  URL_ANCHOR_RE.lastIndex = 0
  AMOUNT_ANCHOR_RE.lastIndex = 0
  return hit
}

function quoteCanonicalForMatch(text: string): string {
  return normQuoteKey(text).replace(/(?:改为|改成|调整为|调整到|上调为|上调到|下调为|下调到|更改为|更新为|变更为)/gu, '')
}

function containsBounded(haystack: string, needle: string): boolean {
  if (!needle || !haystack) return false
  let idx = haystack.indexOf(needle)
  while (idx >= 0) {
    const before = idx > 0 ? haystack[idx - 1]! : ''
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length]! : ''
    const boundaryChar = /[0-9a-z.]/i
    const badLeft = boundaryChar.test(needle[0]!) && before !== '' && boundaryChar.test(before)
    const badRight = boundaryChar.test(needle.at(-1)!) && after !== '' && boundaryChar.test(after)
    if (!badLeft && !badRight) return true
    idx = haystack.indexOf(needle, idx + 1)
  }
  return false
}

function quoteMatchesAnyText(quote: string, candidates: readonly string[]): boolean {
  if (!candidates.length) return false
  const qNorm = quoteCanonicalForMatch(quote)
  if (!qNorm) return false
  for (const c of candidates) {
    const cNorm = quoteCanonicalForMatch(c)
    if (!cNorm || cNorm.length < 4) continue
    if (containsBounded(qNorm, cNorm) || containsBounded(cNorm, qNorm)) return true
  }
  return false
}

function findMatchingItemId(quote: string, items: readonly { id: string; text: string }[] | undefined): string | undefined {
  if (!items?.length) return undefined
  const qNorm = quoteCanonicalForMatch(quote)
  if (!qNorm) return undefined
  for (const item of items) {
    const cNorm = quoteCanonicalForMatch(item.text)
    if (cNorm.length >= 4 && (containsBounded(qNorm, cNorm) || containsBounded(cNorm, qNorm))) return item.id
  }
  return undefined
}

const AMEND_ONLY_CUE_RE = /(?:改为|改成|调整为|上调|下调|更改为|更新为|变更为|改为每周|上限.*调)/u

// Recency & lineage-aware Section 4 quote merger:
// 1. Current-epoch amendment/cancellation quotes first (ALWAYS pruning superseded amendment echoes like old "改为 900",
//    preserving only current-batch cancellation provenance quotes);
// 2. Active constraint quotes (newest first), pruning quotes contradicted by superseded/cancelled items;
// 3. Earlier unconflicted anchor/constraint quotes;
// 4. Remaining verified quotes.
export function mergeCheckpointQuotes(input: {
  epochNo: number
  priorQuotes: readonly string[]
  priorTracked?: readonly TrackedCheckpointQuote[]
  currentDeterministic: readonly string[]
  currentLlm: readonly string[]
  supersededItemIds: ReadonlySet<string>
  supersededTexts: readonly string[]
  activeConstraintTexts: readonly string[]
  activeItems?: readonly { id: string; text: string }[]
  contradictsActive?: (quote: string, active: string) => boolean
  maxQuotes?: number
}): { quotes: string[]; tracked: TrackedCheckpointQuote[] } {
  const maxQuotes = input.maxQuotes ?? 16
  const byKey = new Map<string, TrackedCheckpointQuote & { orderIdx: number }>()
  let nextOrderIdx = 0
  const priorTrackedMap = new Map((input.priorTracked ?? []).map((t) => [normQuoteKey(t.text), t]))
  const priorQuoteKeys = new Set(input.priorQuotes.map(normQuoteKey).filter(Boolean))
  const currentDeterministicCancelKeys = new Set(
    input.currentDeterministic
      .filter((q) => hasCancelIntent(quoteText(q)))
      .map(normQuoteKey)
      .filter(Boolean),
  )

  const isContradictedOldQuote = (rawQuote: string) => {
    const key = normQuoteKey(rawQuote)
    const tracked = priorTrackedMap.get(key)
    if (tracked?.itemId && input.supersededItemIds.has(tracked.itemId) && !quoteMatchesAnyText(rawQuote, input.activeConstraintTexts)) {
      return true
    }
    if (quoteMatchesAnyText(rawQuote, input.supersededTexts) && !quoteMatchesAnyText(rawQuote, input.activeConstraintTexts)) {
      return true
    }
    if (input.contradictsActive && input.activeConstraintTexts.length) {
      const bare = quoteText(rawQuote)
      if (bare && input.activeConstraintTexts.some((active) => input.contradictsActive!(bare, active))) {
        return true
      }
    }
    return false
  }

  const add = (entry: TrackedCheckpointQuote) => {
    const key = normQuoteKey(entry.text)
    if (!key) return
    const orderIdx = ++nextOrderIdx
    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { ...entry, orderIdx })
      return
    }
    const roleRank = { amendment: 4, cancellation: 4, active: 3, general: 1 }
    if (entry.epochNo > existing.epochNo || roleRank[entry.role] > roleRank[existing.role] || orderIdx > existing.orderIdx) {
      byKey.set(key, {
        ...existing,
        ...entry,
        role: roleRank[entry.role] >= roleRank[existing.role] ? entry.role : existing.role,
        epochNo: Math.max(entry.epochNo, existing.epochNo),
        orderIdx: Math.max(orderIdx, existing.orderIdx),
      })
    }
  }

  for (const [isDet, list] of [
    [false, input.currentLlm],
    [true, input.currentDeterministic],
  ] as const) {
    for (const q of list) {
      const bare = quoteText(q)
      if (!bare) continue
      const key = normQuoteKey(q)
      const isCancel = hasCancelIntent(bare)
      const isAmend = AMEND_ONLY_CUE_RE.test(bare)
      const isFreshCurrentCancel = isCancel && (isDet || !priorQuoteKeys.has(key) || currentDeterministicCancelKeys.has(key))
      // Prune ANY superseded quote (including old echoed "改为 900" quotes); keep only fresh current-epoch cancellation provenance.
      if (isContradictedOldQuote(q) && !isFreshCurrentCancel) continue
      const formatted = q.trim()
      const isActive = quoteMatchesAnyText(bare, input.activeConstraintTexts)
      const itemId = findMatchingItemId(bare, input.activeItems)
      add({
        text: formatted,
        epochNo: input.epochNo,
        role: isFreshCurrentCancel ? 'cancellation' : isAmend ? 'amendment' : isActive ? 'active' : 'general',
        ...(itemId ? { itemId } : {}),
      })
    }
  }

  for (const q of input.priorQuotes) {
    const key = normQuoteKey(q)
    if (!key) continue
    if (isContradictedOldQuote(q)) continue
    const tracked = priorTrackedMap.get(key)
    const itemId = tracked?.itemId ?? findMatchingItemId(q, input.activeItems)
    add({
      text: q.trim(),
      epochNo: tracked?.epochNo ?? Math.max(1, input.epochNo - 1),
      role: tracked?.role ?? (quoteHasAnchorOrConstraint(q) ? 'active' : 'general'),
      ...(itemId ? { itemId } : {}),
    })
  }

  const roleWeight = (entry: TrackedCheckpointQuote) => {
    if (entry.epochNo === input.epochNo && (entry.role === 'amendment' || entry.role === 'cancellation')) return 5
    if (entry.epochNo === input.epochNo && entry.role === 'active') return 4
    if (quoteMatchesAnyText(entry.text, input.activeConstraintTexts)) return 3
    if (quoteHasAnchorOrConstraint(entry.text)) return 2
    return 1
  }

  const ranked = [...byKey.values()].sort(
    (a, b) => roleWeight(b) - roleWeight(a) || b.epochNo - a.epochNo || b.orderIdx - a.orderIdx,
  )
  const selected = ranked.slice(0, maxQuotes)
  return {
    quotes: selected.map((s) => s.text),
    tracked: selected.map(({ orderIdx: _orderIdx, ...rest }) => rest),
  }
}

// Keep latest-turn chronological order so A -> B -> A deterministic revisions finish on A.
function pushLatestUnique(target: string[], value: string, maxItems: number) {
  const trimmed = value.trim()
  if (!trimmed) return
  const key = trimmed.toLowerCase()
  const idx = target.findIndex((item) => item.toLowerCase() === key)
  if (idx >= 0) target.splice(idx, 1)
  target.push(trimmed)
  if (target.length > maxItems) target.shift()
}

export function isCleanCompactionTurn(turn: SummaryTurn, allowIncognito = false): boolean {
  return (
    turn.kind === 'chat' &&
    !turn.tainted &&
    !turn.historyTainted &&
    !turn.secretBlocked &&
    (allowIncognito || !turn.memoryDisabled)
  )
}

export function collectDeterministicSummaryData(turns: readonly SummaryTurn[]) {
  const goals: string[] = []
  const constraints: string[] = []
  const quotes: string[] = []

  const allowIncognito = turns.length > 0 && turns.every((t) => Boolean(t.memoryDisabled))
  const cleanTurns = turns.filter((t) => isCleanCompactionTurn(t, allowIncognito))
  for (const turn of cleanTurns) {
    if (turn.clarification)
      pushLatestUnique(constraints, selectionPrefix + turn.clarification.replace(/\s+/g, ' '), 24)
    const cleanQ = stripNonUserBoilerplate(turn.ownerText ?? turn.question)
    if (!cleanQ) continue
    const rawClauses = cleanQ
      .split(/(?<=[。！？!?\n；;])/u)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isInterrogativeClause(s))
      .map((s) => s.replace(/[。！？!?\n；;]+$/u, '').trim())
      .filter(Boolean)
    const clauses = rawClauses.flatMap((part) => {
      const subs = part.split(/，+|,(?!\d)/u).map((s) => s.trim()).filter(Boolean)
      if (subs.length <= 1) return [part]
      // Merge subjectless verb-leading fragments (e.g. "改为 1300 元") onto their immediately preceding subject sub-clause.
      const mergedSubs: string[] = []
      for (const s of subs) {
        if (mergedSubs.length && /^(?:改为|改成|调整为|上调|下调|更改为|更新为|变更为|调高|调低|放宽为|收紧为|升级为|升级到)/u.test(s)) {
          mergedSubs[mergedSubs.length - 1] = `${mergedSubs.at(-1)!}，${s}`
        } else {
          mergedSubs.push(s)
        }
      }
      if (mergedSubs.length <= 1) return [part]
      const multiAmount =
        mergedSubs.filter((s) => {
          AMOUNT_ANCHOR_RE.lastIndex = 0
          const hit = AMOUNT_ANCHOR_RE.test(s)
          AMOUNT_ANCHOR_RE.lastIndex = 0
          return hit
        }).length >= 2
      return hasCancelIntent(part) || /(?:改为|改成|调整为|上调|下调|新增|保留)/u.test(part) || multiAmount ? mergedSubs : [part]
    })

    for (const clause of clauses) {
      if (CONSTRAINT_CLAUSE_RE.test(clause) || hasCancelIntent(clause)) {
        if (!turn.clarification) pushLatestUnique(constraints, clause.slice(0, 200), 24)
        pushLatestUnique(quotes, `「${clause.slice(0, 180)}」`, 24)
      } else if (extractAnchors(clause).some(([k]) => k === 'ids' || k === 'urls')) {
        pushLatestUnique(quotes, `「${clause.slice(0, 180)}」`, 24)
      }
    }

    const compactQ = cleanQ.replace(/\s+/g, ' ').trim()
    if (URL_ANCHOR_RE.test(compactQ) || AMOUNT_ANCHOR_RE.test(compactQ) || CONSTRAINT_CLAUSE_RE.test(compactQ) || hasCancelIntent(compactQ)) {
      URL_ANCHOR_RE.lastIndex = 0
      AMOUNT_ANCHOR_RE.lastIndex = 0
      pushLatestUnique(quotes, `「${compactQ.slice(0, 180)}」`, 24)
    }
    URL_ANCHOR_RE.lastIndex = 0
    AMOUNT_ANCHOR_RE.lastIndex = 0
  }

  for (const turn of cleanTurns.slice(-4)) {
    const cleanQ = stripNonUserBoilerplate(turn.ownerText ?? turn.question).replace(/\s+/g, ' ').trim()
    const goal = turn.clarification === undefined ? stripNonUserBoilerplate(turn.question) : cleanQ
    pushLatestUnique(goals, goal.replace(/\s+/g, ' ').slice(0, 160), 10)
    if (cleanQ) pushLatestUnique(quotes, `「${cleanQ.slice(0, 180)}」`, 24)
  }

  return { goals, constraints, quotes }
}
