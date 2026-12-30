import { hasCancelIntent, isInterrogativeClause, stripNonUserBoilerplate } from './checkpoint-quotes.js'

export { hasCancelIntent }

export type DeltaMatchableItem = {
  id: string
  section: 'goal' | 'constraint'
  text: string
  revision: number
  status: 'active' | 'cancelled'
  epochNo: number
}

export function normStateKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s,，。！？!?;；、'"`「」『』“”‘’()（）\[\]【】]+/gu, '')
}

type MetricFamily = 'money' | 'version' | 'time' | 'count' | 'generic'

const METRIC_FAMILY_BY_TOKEN = new Map<string, MetricFamily>([
  ['预算', 'money'],
  ['总预算', 'money'],
  ['上限', 'money'],
  ['下限', 'money'],
  ['价格', 'money'],
  ['费用', 'money'],
  ['金额', 'money'],
  ['成本', 'money'],
  ['总价', 'money'],
  ['单价', 'money'],
  ['版本', 'version'],
  ['版本号', 'version'],
  ['时间', 'time'],
  ['日期', 'time'],
  ['天数', 'time'],
  ['次数', 'count'],
  ['频率', 'count'],
  ['限制', 'generic'],
  ['要求', 'generic'],
  ['标准', 'generic'],
  ['每晚', 'generic'],
  ['每周', 'generic'],
  ['每天', 'generic'],
  ['每月', 'generic'],
  ['最多', 'generic'],
  ['至少', 'generic'],
  ['不超过', 'generic'],
  ['不低于', 'generic'],
  ['超过', 'generic'],
  ['低于', 'generic'],
  ['高于', 'generic'],
  ['少于', 'generic'],
  ['多于', 'generic'],
  ['大于', 'generic'],
  ['小于', 'generic'],
  ['最高', 'generic'],
  ['最低', 'generic'],
])

const STOP_RE =
  /^(?:用户|我|我的|决定|确认|采用|改为|改成|更新|调整|上调|下调|调高|调低|提高|降低|增加|减少|涨到|降到|调至|升至|降至|放宽|收紧|不要|别把|不要把|没有|尚未|并未|暂不|先不|禁止|必须|目前|现在|以后|以及|或者|一个|每次|不再|需要|取消|解除|作废|废止|初始|硬性|约束|规则|追加|经费|财务|已经|还是|重新|启用|恢复|支持|允许|不变|维持|保持|控制|保留|沿用|照旧|以内|以下|以上|左右|之内|大约|之前|原来|原先|先前|此前|上述|刚才|那个|这个|这条|那条|这项|那项|新增|添加|加上|补充|设定|设置)$/u

const SINGLE_CHAR_SKIP_RE = /^(?:的|了|把|将|在|和|与|或|是|元|块|刀|个|次|条|项|每|再|又|也|都|还|就|只|不|没|无|请|要|让|给|对|到|为|从|按|以|这|那|一|二|两|三|四|五|六|七|八|九|十)$/u
const MONEY_UNIT_RE = /(?:[$¥￥€£]|(?:美元|人民币|RMB|USD|CNY|元|块|刀))/iu
const TIME_UNIT_RE = /(?:日期|时间|天数|晚数|时长|入住|退房|截止|排期|周[一二三四五六日天]|几[天晚月周])/u
const VERSION_UNIT_RE = /(?:\bv?\d+\.\d+(?:\.\d+)?\b|版本)/i

type BoundPolarity = 'upper' | 'lower' | 'neutral'
const UPPER_BOUND_RE = /(?:上限|最高|不超过|最多|以内|以下)/u
const LOWER_BOUND_RE = /(?:下限|最低|不低于|至少|以上)/u

function detectBoundPolarity(text: string): BoundPolarity {
  const upper = UPPER_BOUND_RE.test(text)
  const lower = LOWER_BOUND_RE.test(text)
  if (upper && !lower) return 'upper'
  if (lower && !upper) return 'lower'
  return 'neutral'
}

export function hasBoundPolarityConflict(a: string, b: string): boolean {
  const pa = detectBoundPolarity(a)
  const pb = detectBoundPolarity(b)
  return pa !== 'neutral' && pb !== 'neutral' && pa !== pb
}

type TokenSets = {
  all: Set<string>
  distinctive: Set<string>
  metricFamilies: Set<Exclude<MetricFamily, 'generic'>>
  boundPolarity: BoundPolarity
}

function extractTokenSets(text: string): TokenSets {
  const cleaned = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^(?:澄清选择：|\[(?:新增|更新|变更|取消|id=)[^\]]*\])\s*/u, '')
    .replace(/\bv?\d+(?:\.\d+)+\b/gi, '')
    .replace(/\d+(?:,\d{3})*(?:\.\d+)?/g, '')
  const words = new Intl.Segmenter('zh', { granularity: 'word' })
  const all = new Set<string>()
  const distinctive = new Set<string>()
  const metricFamilies = new Set<Exclude<MetricFamily, 'generic'>>()
  if (MONEY_UNIT_RE.test(text)) metricFamilies.add('money')
  if (TIME_UNIT_RE.test(text)) metricFamilies.add('time')
  if (VERSION_UNIT_RE.test(text)) metricFamilies.add('version')

  const pushToken = (tok: string) => {
    if (tok.length < 2 || STOP_RE.test(tok)) return
    all.add(tok)
    const family = METRIC_FAMILY_BY_TOKEN.get(tok)
    if (!family) {
      distinctive.add(tok)
    } else if (family !== 'generic') {
      metricFamilies.add(family)
    }
  }

  let cjkSingleRun = ''
  const flushRun = () => {
    if (cjkSingleRun.length >= 2) pushToken(cjkSingleRun)
    cjkSingleRun = ''
  }
  for (const { segment, isWordLike } of words.segment(cleaned)) {
    if (!isWordLike) {
      flushRun()
      continue
    }
    if (segment.length === 1 && /[\u4e00-\u9fff]/u.test(segment) && !SINGLE_CHAR_SKIP_RE.test(segment)) {
      cjkSingleRun += segment
      continue
    }
    flushRun()
    pushToken(segment)
  }
  flushRun()
  return { all, distinctive, metricFamilies, boundPolarity: detectBoundPolarity(text) }
}

export function extractNumericTokens(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.normalize('NFKC').matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)) {
    out.add(m[0].replace(/,/g, ''))
  }
  return out
}

export function extractVersionTokens(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(/\bv?(\d+\.\d+(?:\.\d+)?)\b/g)) {
    out.add(m[1]!)
  }
  return out
}

export const EXPLICIT_AMEND_RE =
  /^\[(?:更新|变更)(?:\s+[^\]]+)?\]|(?:改为|改成|调整为|上调|下调|提高到|提高为|降低到|降低为|涨到|降到|调至|升至|降至|更改为|更新为|变更为|调高|调低|放宽为|收紧为|升级为|升级到)/u
const REENABLE_SCAN_RE = /(?:重新启用|恢复|再次要求|重新要求|改回|还是要|仍然需要|继续要求)/gu
const NEGATED_REENABLE_PREFIX_RE =
  /(?:不要再|不要|别再|别|勿|不再|不能|不可|无需|不必|不用|并非|不是|没有|没|未|不打算|不想|不会|不)$/u
export const KEEP_UNCHANGED_RE = /^(?:保留|维持|保持|继续保留|沿用|照旧)|(?:不变|保持不变|维持不变|照旧|不改|维持原样)$/u
const UNCHANGED_CUE_RE = /(?:不变|保持不变|维持不变|照旧|不改|维持原样)/u

export function hasReenableIntent(text: string): boolean {
  REENABLE_SCAN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = REENABLE_SCAN_RE.exec(text)) !== null) {
    const clausePrefix = text.slice(0, match.index).split(/[。！？!?\n；;，]|,(?!\d)/u).at(-1)?.trim() ?? ''
    if (!NEGATED_REENABLE_PREFIX_RE.test(clausePrefix)) {
      REENABLE_SCAN_RE.lastIndex = 0
      return true
    }
  }
  REENABLE_SCAN_RE.lastIndex = 0
  return false
}

export function extractDistinctiveTokens(text: string): Set<string> {
  return extractTokenSets(text).distinctive
}

export function hasMetricFamily(text: string): boolean {
  return extractTokenSets(text).metricFamilies.size > 0
}

export type ParsedDirective = {
  op: 'add' | 'update' | 'cancel'
  structured: boolean
  echoedId?: string
  targetId?: string
  expectedRev?: number
  explicitAmend: boolean
  text: string
}

export function parseDirective(raw: string): ParsedDirective | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const bareEcho = trimmed.match(/^\[id\s*=\s*([a-zA-Z0-9_-]+)(?:\s+rev(?:ision)?\s*=\s*\d+)?\]\s*(.+)$/u)
  if (bareEcho) {
    const rest = bareEcho[2]!.trim()
    return rest ? { op: 'add', structured: false, echoedId: bareEcho[1]!, explicitAmend: false, text: rest } : null
  }
  const structured = trimmed.match(/^\[(更新|变更|取消|新增)(?:\s+([^\]]+))?\]\s*(.*)$/u)
  if (structured) {
    const verb = structured[1]!
    const attrs = structured[2] ?? ''
    const rest = (structured[3] ?? '').trim()
    const op = verb === '取消' ? 'cancel' : verb === '新增' ? 'add' : 'update'
    const idMatch = op === 'add' ? null : attrs.match(/\bid\s*=\s*([a-zA-Z0-9_-]+)/u)
    const revMatch = op === 'add' ? null : attrs.match(/\brev(?:ision)?\s*=\s*(\d+)/u)
    return {
      op,
      structured: true,
      targetId: idMatch?.[1],
      expectedRev: revMatch ? Number(revMatch[1]) : undefined,
      explicitAmend: op === 'update' || op === 'cancel',
      text: rest,
    }
  }
  return {
    op: 'add',
    structured: false,
    explicitAmend: EXPLICIT_AMEND_RE.test(trimmed) || hasCancelIntent(trimmed),
    text: trimmed,
  }
}

export function hasDistinctiveConflict(a: string, b: string): boolean {
  const aSets = extractTokenSets(a)
  const bSets = extractTokenSets(b)
  let aOnly = 0
  let bOnly = 0
  for (const t of aSets.distinctive) if (!bSets.distinctive.has(t)) aOnly++
  for (const t of bSets.distinctive) if (!aSets.distinctive.has(t)) bOnly++
  if (aOnly > 0 && bOnly > 0) return true
  if (aSets.distinctive.size > 0 && bSets.distinctive.size === 0) return true
  if (aSets.distinctive.size === 0 && bSets.distinctive.size > 0) return true
  return false
}

export function sameDistinctiveEntities(a: string, b: string): boolean {
  const aSets = extractTokenSets(a)
  const bSets = extractTokenSets(b)
  if (aSets.distinctive.size !== bSets.distinctive.size) return false
  for (const t of aSets.distinctive) if (!bSets.distinctive.has(t)) return false
  return true
}

export function hasExtraDistinctiveEntity(base: string, candidate: string): boolean {
  const baseSets = extractTokenSets(base)
  const candSets = extractTokenSets(candidate)
  for (const t of candSets.distinctive) if (!baseSets.distinctive.has(t)) return true
  return false
}

export function scoreAmendMatch(older: string, newer: string, explicitAmend: boolean): number {
  const oldNorm = normStateKey(older)
  const newNorm = normStateKey(newer)
  if (!oldNorm || !newNorm) return -1
  if (oldNorm === newNorm) return 1000
  if (!explicitAmend) return -1
  // Opposite bound polarities (e.g. 上限 900 元 vs 下限 500 元) are complementary range bounds, never replacements.
  if (hasBoundPolarityConflict(older, newer)) return -1
  const oldSets = extractTokenSets(older)
  const newSets = extractTokenSets(newer)
  if (!oldSets.all.size || !newSets.all.size) return -1
  let distinctiveOverlap = 0
  let oldOnly = 0
  let newOnly = 0
  for (const t of oldSets.distinctive) {
    if (newSets.distinctive.has(t)) distinctiveOverlap++
    else oldOnly++
  }
  for (const t of newSets.distinctive) {
    if (!oldSets.distinctive.has(t)) newOnly++
  }
  // Symmetric distinctive conflict (e.g. 北京酒店 vs 上海酒店, 酒店预算 vs 机票预算, 酒店游泳池 vs 酒店早餐) MUST NEVER match!
  if (oldOnly > 0 && newOnly > 0) return -1
  if (oldSets.distinctive.size > 0 && newSets.distinctive.size === 0) return -1
  if (oldSets.distinctive.size === 0 && newSets.distinctive.size > 0) return -1

  // Disjoint metric dimensions (e.g. 酒店泳池 vs 酒店预算, 酒店预算 vs 酒店日期) MUST NEVER match!
  let oldMetricOnly = 0
  let newMetricOnly = 0
  for (const f of oldSets.metricFamilies) if (!newSets.metricFamilies.has(f)) oldMetricOnly++
  for (const f of newSets.metricFamilies) if (!oldSets.metricFamilies.has(f)) newMetricOnly++
  if (oldMetricOnly > 0 && newMetricOnly > 0) return -1
  if ((oldOnly > 0 && newMetricOnly > 0) || (newOnly > 0 && oldMetricOnly > 0)) return -1

  let allOverlap = 0
  for (const t of oldSets.all) if (newSets.all.has(t)) allOverlap++
  const ratio = allOverlap / Math.min(oldSets.all.size, newSets.all.size)
  if (oldSets.distinctive.size > 0) {
    if (distinctiveOverlap >= 1 && (ratio >= 0.5 || allOverlap >= 2)) {
      const exactBonus = oldOnly === 0 && newOnly === 0 ? 15 : -oldOnly * 5 - newOnly * 2
      return distinctiveOverlap * 20 + allOverlap * 4 + Math.round(ratio * 10) + exactBonus
    }
    return -1
  }
  return allOverlap >= 1 && ratio >= 0.5 ? allOverlap * 5 + Math.round(ratio * 10) : -1
}

export function findUniqueAmendTarget<T extends DeltaMatchableItem>(
  candidates: readonly T[],
  section: 'goal' | 'constraint',
  cleanText: string,
  explicitAmend: boolean,
): T | undefined {
  const cleanNorm = normStateKey(cleanText)
  const exact = candidates.find((item) => item.section === section && normStateKey(item.text) === cleanNorm)
  if (exact) return exact
  if (!explicitAmend) return undefined
  const scored = candidates
    .filter((item) => item.section === section)
    .map((item) => ({ item, score: scoreAmendMatch(item.text, cleanText, true) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score)
  if (!scored.length) return undefined
  if (scored.length >= 2 && scored[0]!.score === scored[1]!.score) return undefined
  return scored[0]!.item
}

function splitSentencesWithPunct(text: string): string[] {
  return text
    .split(/(?<=[。！？!?\n；;])/u)
    .map((s) => s.trim())
    .filter(Boolean)
}

function splitClausesWithPunct(text: string): string[] {
  // Never split thousands separators like "1,300" (comma followed by digit)!
  return text
    .split(/(?<=[。！？!?\n；;，])|(?<=,)(?!\d)/u)
    .map((s) => s.trim())
    .filter(Boolean)
}

function extractCancelTargetSpan(clause: string): string {
  const clean = clause.replace(/[。，,；;！？!?\s]+$/u, '').trim()
  const ba = clean.match(/(?:把|将)\s*(.+?)\s*(?:取消|解除|废止|作废|撤销|去掉|删掉|移除|拿掉)/u)
  if (ba?.[1]?.trim()) return ba[1].trim()
  const afterVerb = clean.match(
    /(?:取消|解除|废止|作废|撤销|免除|免去|去掉|删掉|移除|拿掉|不再需要|不需要|不再要求|不再限制|不用再|不要再|别再|无需再|无需)\s*(.+)$/u,
  )
  if (afterVerb?.[1]?.trim() && !/^[了啦吧啊呀呢吗么。，,；;！？!?\s]+$/u.test(afterVerb[1].trim())) {
    return afterVerb[1].trim()
  }
  return (
    clean
      .replace(/(?:取消|解除|废止|作废|撤销|免除|免去|去掉|删掉|移除|拿掉|不再需要|不需要|不再要求|不再限制|不用再|不要再|别再|无需再|无需).*$/u, '')
      .trim() || clean
  )
}

function clauseMatchesTarget(
  clause: string,
  targetSets: TokenSets,
  opts?: {
    strictCancelScope?: boolean
    allowedExtraDistinctive?: ReadonlySet<string>
    competingEntities?: ReadonlySet<string>
    otherItemEntitySets?: readonly ReadonlySet<string>[]
  },
): boolean {
  const lower = clause.normalize('NFKC').toLowerCase()
  const clauseSets = extractTokenSets(clause)
  // Opposite bound polarities (e.g. 取消/修改下限 vs 上限 target) MUST NEVER match!
  if (targetSets.boundPolarity !== 'neutral' && clauseSets.boundPolarity !== 'neutral' && targetSets.boundPolarity !== clauseSets.boundPolarity) {
    return false
  }
  // Disjoint metric dimensions on the same entity (e.g. "酒店预算" {money} vs "取消酒店入住日期" {time}) MUST NEVER match!
  if (targetSets.metricFamilies.size > 0 && clauseSets.metricFamilies.size > 0) {
    const metricOverlap = [...targetSets.metricFamilies].some((f) => clauseSets.metricFamilies.has(f))
    if (!metricOverlap) return false
  }
  // If the clause explicitly names a distinctive entity owned by ANOTHER checkpoint item (e.g. "上海" when updating general "酒店预算"),
  // reject grounding against the broader/unrelated item!
  if (opts?.competingEntities?.size) {
    for (const tok of clauseSets.distinctive) {
      if (opts.competingEntities.has(tok)) return false
    }
  }
  if (targetSets.distinctive.size > 0) {
    let matchedTarget = 0
    let missingTarget = 0
    for (const tok of targetSets.distinctive) {
      if (lower.includes(tok)) matchedTarget++
      else missingTarget++
    }
    if (matchedTarget === 0) return false
    if (missingTarget > 0) {
      if (targetSets.metricFamilies.size === 0 && clauseSets.metricFamilies.size > 0) return false
      for (const tok of clauseSets.distinctive) {
        if (!targetSets.distinctive.has(tok) && !opts?.allowedExtraDistinctive?.has(tok)) return false
      }
      // A strictly broader clause matching an existing unscoped item (e.g. "酒店预算改为 1100 元" when general "酒店预算" exists)
      // MUST NOT ground mutating a narrower scoped item ("上海酒店预算") whose qualifier ("上海") is omitted from the clause!
      if (
        opts?.otherItemEntitySets?.some(
          (other) =>
            other.size > 0 &&
            other.size < targetSets.distinctive.size &&
            other.size === clauseSets.distinctive.size &&
            [...other].every((t) => clauseSets.distinctive.has(t)),
        )
      ) {
        return false
      }
    }
    // For cancellations, inspect the cancelled object span (e.g. "取消上海酒店预算" -> "上海酒店预算")
    // so a narrower scoped cancel NEVER cancels a broader unscoped item ("酒店预算 900 元") while
    // conversational prefixes ("老板说取消酒店预算") and re-enablement ("想了下还是重新启用…") still work.
    if (opts?.strictCancelScope) {
      const scopeSets = extractTokenSets(extractCancelTargetSpan(clause))
      for (const tok of scopeSets.distinctive) {
        if (!targetSets.distinctive.has(tok)) return false
      }
    }
    return true
  }
  const hasAny = [...targetSets.all].some((tok) => lower.includes(tok))
  if (!hasAny) return false
  const checkSets = opts?.strictCancelScope ? extractTokenSets(extractCancelTargetSpan(clause)) : clauseSets
  for (const tok of checkSets.distinctive) {
    if (!opts?.allowedExtraDistinctive?.has(tok)) return false
  }
  return true
}

export function deltaGroundedInBatch(
  turnsCount: number,
  cleanOwnerTexts: readonly string[],
  targetText: string,
  newText: string,
  isCancel: boolean,
  competingEntities?: ReadonlySet<string>,
  otherItemEntitySets?: readonly ReadonlySet<string>[],
): boolean {
  if (turnsCount === 0) return true
  if (!cleanOwnerTexts.length) return false
  const targetSets = extractTokenSets(targetText)
  const newSets = extractTokenSets(newText)
  const allowedDistinctive = new Set([...targetSets.distinctive, ...newSets.distinctive])

  if (isCancel) {
    for (const raw of cleanOwnerTexts) {
      const clean = stripNonUserBoilerplate(raw)
      if (!clean) continue
      for (const sentence of splitSentencesWithPunct(clean)) {
        if (isInterrogativeClause(sentence)) continue
        for (const clause of splitClausesWithPunct(sentence)) {
          if (isInterrogativeClause(clause)) continue
          if (!hasCancelIntent(clause)) continue
          if (clauseMatchesTarget(clause, targetSets, { strictCancelScope: true, competingEntities, otherItemEntitySets })) return true
        }
      }
    }
    return false
  }

  const oldNums = extractNumericTokens(targetText)
  const newNums = extractNumericTokens(newText)
  const addedNums = [...newNums].filter((n) => !oldNums.has(n))
  const oldVers = extractVersionTokens(targetText)
  const newVers = extractVersionTokens(newText)
  const addedVers = [...newVers].filter((v) => !oldVers.has(v))
  const addedTokens = [...newSets.all].filter((t) => !targetSets.all.has(t))

  const hasAllAddedValues = (text: string) => {
    const nums = extractNumericTokens(text)
    const vers = extractVersionTokens(text)
    return addedNums.every((n) => nums.has(n)) && addedVers.every((v) => vers.has(v))
  }

  for (const raw of cleanOwnerTexts) {
    const clean = stripNonUserBoilerplate(raw)
    if (!clean) continue
    for (const sentence of splitSentencesWithPunct(clean)) {
      if (isInterrogativeClause(sentence)) continue
      const clauses = splitClausesWithPunct(sentence)

      for (const clause of clauses) {
        if (isInterrogativeClause(clause) || UNCHANGED_CUE_RE.test(clause)) continue
        if (!clauseMatchesTarget(clause, targetSets, { allowedExtraDistinctive: allowedDistinctive, competingEntities, otherItemEntitySets })) continue
        const lower = clause.normalize('NFKC').toLowerCase()
        if (addedNums.length || addedVers.length) {
          if (hasAllAddedValues(clause)) return true
        } else if (addedTokens.some((tok) => lower.includes(tok)) || EXPLICIT_AMEND_RE.test(clause)) {
          return true
        }
      }

      if (addedNums.length || addedVers.length) {
        const targetMentionedWithoutUnchanged = clauses.some(
          (c) =>
            !isInterrogativeClause(c) &&
            !UNCHANGED_CUE_RE.test(c) &&
            clauseMatchesTarget(c, targetSets, { competingEntities, otherItemEntitySets }),
        )
        if (targetMentionedWithoutUnchanged) {
          for (const clause of clauses) {
            if (isInterrogativeClause(clause) || UNCHANGED_CUE_RE.test(clause)) continue
            if (!hasAllAddedValues(clause)) continue
            const cSets = extractTokenSets(clause)
            const hasForeignEntity = [...cSets.distinctive].some((t) => !allowedDistinctive.has(t))
            if (!hasForeignEntity) return true
          }
        }
      }
    }
  }
  return false
}

// True when a quote discusses the same subject as an active constraint but carries a disjoint numeric/version value.
export function isQuoteContradictedByActive(quote: string, activeConstraint: string): boolean {
  if (scoreAmendMatch(activeConstraint, quote, true) < 0) return false
  const aNums = extractNumericTokens(activeConstraint)
  const qNums = extractNumericTokens(quote)
  const aVers = extractVersionTokens(activeConstraint)
  const qVers = extractVersionTokens(quote)
  if (aNums.size > 0 && qNums.size > 0 && ![...qNums].some((n) => aNums.has(n))) return true
  if (aVers.size > 0 && qVers.size > 0 && ![...qVers].some((v) => aVers.has(v))) return true
  return false
}

export function findLatestCancelTurnIndex(cleanOwnerTexts: readonly string[], itemText: string): number {
  const sets = extractTokenSets(itemText)
  let latest = -1
  for (let i = 0; i < cleanOwnerTexts.length; i++) {
    const clean = stripNonUserBoilerplate(cleanOwnerTexts[i]!)
    if (!clean) continue
    let cursor = 0
    for (const sentence of splitSentencesWithPunct(clean)) {
      const sentStart = cursor
      cursor += sentence.length
      if (isInterrogativeClause(sentence)) continue
      let cOff = sentStart
      for (const clause of splitClausesWithPunct(sentence)) {
        cOff += clause.length
        if (isInterrogativeClause(clause) || !hasCancelIntent(clause)) continue
        if (clauseMatchesTarget(clause, sets, { strictCancelScope: true })) {
          latest = i * 100_000 + Math.min(99_999, cOff)
        }
      }
    }
  }
  return latest
}

export function batchHasFreshReenableEvidence(
  cleanOwnerTexts: readonly string[],
  itemText: string,
  afterPos: number,
): boolean {
  const sets = extractTokenSets(itemText)
  const probes = sets.distinctive.size ? sets.distinctive : sets.all
  if (!probes.size) return false
  for (let i = 0; i < cleanOwnerTexts.length; i++) {
    const clean = stripNonUserBoilerplate(cleanOwnerTexts[i]!)
    if (!clean) continue
    let cursor = 0
    for (const sentence of splitSentencesWithPunct(clean)) {
      const sentStart = cursor
      cursor += sentence.length
      if (isInterrogativeClause(sentence)) continue
      let cOff = sentStart
      for (const clause of splitClausesWithPunct(sentence)) {
        cOff += clause.length
        const pos = i * 100_000 + Math.min(99_999, cOff)
        if (pos <= afterPos) continue
        if (isInterrogativeClause(clause)) continue
        if (hasCancelIntent(clause) && !hasReenableIntent(clause)) continue
        if (!clauseMatchesTarget(clause, sets)) continue
        const lower = clause.normalize('NFKC').toLowerCase()
        let overlap = 0
        for (const t of probes) if (lower.includes(t)) overlap++
        if (
          overlap >= Math.min(2, probes.size) &&
          (hasReenableIntent(clause) || (afterPos < 0 && /(?:必须|务必)/u.test(clause) && !hasCancelIntent(clause)))
        ) {
          return true
        }
      }
    }
  }
  return false
}
