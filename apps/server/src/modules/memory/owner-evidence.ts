import { directUserSentences, hasThirdPartySubject, isAttributedSpeech } from '../../external-source.js'
import { memoryOptOut } from './consent.js'
import { numbersMatchEvidence } from './evidence.js'
import { extractAsciiIdentifiers, factTokens, negative, normalizeFactText } from './facts.js'
import {
  conditionalQualifierPattern,
  inferCoreTopicKey,
  isResidenceTopicKey,
  isSingleClauseTemporaryStay,
  nonCityDwellingPattern,
  normalizeTopicKey,
  permanentResidenceMarker,
  slotEmbeddingInputs,
  verifyResidenceCityVerdict,
} from './supersede.js'

const shanghaiDayFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
export function formatShanghaiDay(ms: number): string {
  return shanghaiDayFmt.format(ms)
}

export type OwnerStatementInput = {
  ownerText: string
  scopeText?: string
  text: string
  quote: string
  topicKey?: string | null
  verifyOwnerQuote: (sentence: string, quote: string) => boolean
}

export type OwnerStatementResult =
  | {
      ok: true
      text: string
      quote: string
      evidenceSpan: string
      slot: string | null
      effectiveTopicKey?: string
    }
  | { ok: false; reason: string }

const clauseDelimiter = /(?:[，；;。！？!?\n]|(?<!\d),|,(?!\d{3}(?!\d)))+/gu
const thousandsCommaRe = /(?<=\d),(?=\d{3}(?!\d))/g
const contrastSplitRe =
  /(?:但是|不过(?!敏|关|滤|度|期|来|去|了|多|少|分|好|错)|可是|然而|但|却|\b(?:but|however|yet|whereas)\b)/iu
const doubleNegationPattern =
  /(?:(?:并?不是|并非|绝非|绝不|从来没(?:有)?|从没|从未)\s*(?:不|没|无|非)|\b(?:not\s+(?:un|in|dis)\w+|never\s+not|not\s+not)\b)/iu
const questionClausePattern = /[?？]|(?:吗|呢|吧)[。!！\s]*$/u
const explicitFirstPersonPrefix = /^(?:我|本人|用户|咱)/u
const firstPersonPronoun = /(?:我|本人|咱|用户|\b(?:i|my|me)\b)/iu
const priorEntityIntroducerRe =
  /(?:认识|结识|遇到|碰到|介绍|提到|聊起|有个|有一[个位名]|带[着了]?[一两三几]?[个位名]|教[一两三几]?[个位名]|一[位名][\u4e00-\u9fff]{1,6})/u
const pendingFutureResidenceRe =
  /(?:(?:还在|正在|尚未|还没|等|待|一旦|只要|除非)[\u4e00-\u9fff]{0,10}(?:审批|办理|申请|审核|通过|获批|批准|批下来|办好|完成|结束|决定|确定)|(?:正在考虑|在考虑|考虑|计划|打算|准备|预计|希望|想要|明年|后年|未来|将来)[\u4e00-\u9fff]{0,8}(?:搬|定居|常住|常驻|移居)|\b(?:considering\s+moving|plan(?:ning)?\s+to|will\s+move|once\s+approved|pending\s+approval|after\s+approval)\b)/iu
const ownerNamingFrameRe = /(?:叫|名字|姓名|称呼|喊我|名唤|\bname\b|\bcall\s+me\b)/iu

function hasPriorEntityIntroducer(clauses: readonly ClauseSpan[], bound: ClauseSpan): boolean {
  if (firstPersonPronoun.test(bound.text)) return false
  for (const prev of clauses) {
    if (prev.start >= bound.start) break
    if (priorEntityIntroducerRe.test(prev.text)) return true
  }
  return false
}
const residenceDestExtractor =
  /(?:(?:常驻(?:城市|地)?|常住(?:城市|地)?)(?:是|为|在|于|更新为|改为|：|:)?|长期生活在|长期居住(?:在|于)?|永久居住(?:在|于)?|长期住在|永久住在|一直住在|定居(?:在|于)?|现居(?:于|在)?|搬家(?:到|去|至|回)|搬(?:到|去|至|回)|住在|住于|居住(?:在|于)?|\b(?:moved\s+(?:back\s+)?to|permanently\s+(?:in|based\s+in)|live(?:s|d)?\s+(?:permanently\s+)?in))\s*([\u4e00-\u9fff]{2,12}|[A-Za-z][A-Za-z\s'-]{1,30})|(?<![现正存所实])在([\u4e00-\u9fff]{2,8}市?)(?:定居|常住|常驻|长期生活|长期居住)/giu
const grammaticalFiller =
  /^(?:不|没|没有|别|不要|千万别|千万不要|绝对不|绝对不要|切勿|勿|非|无|禁止|拒绝|不再|已经|已|改为|改成|改用|换成|换用|迁到|迁移到|全面|彻底|完全|直接|先|尽量|必须|一定|应该|会|都|就|也|还|只|很|非常|特别|比较|相当|平时|日常|以后|今后|目前|现在|最近|刚|刚刚|顺便|对了|另外|其实|安排|给我|帮我|麻烦|给|做|用|按|写|来|not|never|no|cannot|don't|do|always|usually|often|now|currently|just|already|switched|changed|moved|use|using)$/iu

type ClauseSpan = { text: string; start: number; end: number }

export function splitClauseSpans(sentence: string): ClauseSpan[] {
  const spans: ClauseSpan[] = []
  const pushPiece = (raw: string, base: number) => {
    let offset = 0
    for (const part of raw.split(contrastSplitRe)) {
      const pos = raw.indexOf(part, offset)
      const trimmed = part.trim()
      if (trimmed) {
        const lead = part.indexOf(trimmed)
        spans.push({ text: trimmed, start: base + pos + lead, end: base + pos + lead + trimmed.length })
      }
      offset = pos + part.length
    }
  }
  let last = 0
  for (const m of sentence.matchAll(clauseDelimiter)) {
    const end = m.index ?? 0
    pushPiece(sentence.slice(last, end), last)
    last = end + m[0].length
  }
  pushPiece(sentence.slice(last), last)
  return spans
}

function locateQuoteMatches(
  ownerText: string,
  quote: string,
  verifyOwnerQuote: (sentence: string, quote: string) => boolean,
) {
  const matches: {
    sentence: string
    clauses: ClauseSpan[]
    spanClauses: ClauseSpan[]
    spanText: string
    thirdParty: boolean
    sentenceIsQuestion: boolean
  }[] = []
  for (const sentence of directUserSentences(ownerText)) {
    if (!verifyOwnerQuote(sentence, quote)) continue
    const clauses = splitClauseSpans(sentence)
    const sentenceIsQuestion = /[?？]\s*$/u.test(sentence.trim())
    const sentenceThirdParty = isAttributedSpeech(sentence)
    let searchFrom = 0
    let foundDirect = false
    while (searchFrom <= sentence.length) {
      const pos = sentence.indexOf(quote, searchFrom)
      if (pos < 0) break
      foundDirect = true
      const end = pos + quote.length
      const overlapping = clauses.filter((c) => c.end > pos && c.start < end)
      const spanClauses = overlapping.length ? overlapping : [{ text: sentence.trim(), start: 0, end: sentence.length }]
      const spanText = spanClauses.map((c) => c.text).join('，')
      const spanOmitsSubject = !explicitFirstPersonPrefix.test(spanClauses[0]!.text)
      const thirdParty =
        sentenceThirdParty ||
        spanClauses.some((c) => hasThirdPartySubject(c.text)) ||
        (spanOmitsSubject && hasThirdPartySubject(sentence))
      matches.push({ sentence, clauses, spanClauses, spanText, thirdParty, sentenceIsQuestion })
      searchFrom = pos + Math.max(1, quote.length)
    }
    if (!foundDirect) {
      const normQ = normalizeFactText(quote)
      const overlapping = clauses.filter((c) => {
        const nc = normalizeFactText(c.text)
        return nc && (nc.includes(normQ) || normQ.includes(nc))
      })
      const spanClauses = overlapping.length ? overlapping : [{ text: sentence.trim(), start: 0, end: sentence.length }]
      const spanText = spanClauses.map((c) => c.text).join('，')
      const thirdParty = sentenceThirdParty || spanClauses.some((c) => hasThirdPartySubject(c.text)) || hasThirdPartySubject(sentence)
      matches.push({ sentence, clauses, spanClauses, spanText, thirdParty, sentenceIsQuestion })
    }
  }
  return matches
}

function stripTrailingResidenceSuffix(dest: string): string {
  return dest
    .trim()
    .replace(/(?:定居|常住|常驻|长期生活|长期居住)?(?:了)?$/u, '')
    .replace(/市$/u, '')
    .trim()
}

function extractVerifiedExplicitResidenceCity(text: string): string | null {
  if (negative(text) || isSingleClauseTemporaryStay(text) || nonCityDwellingPattern.test(text) || conditionalQualifierPattern.test(text)) {
    return null
  }
  residenceDestExtractor.lastIndex = 0
  for (const hit of text.matchAll(residenceDestExtractor)) {
    const raw = stripTrailingResidenceSuffix(hit[1] ?? hit[2] ?? '')
    if (raw && verifyResidenceCityVerdict(raw) === 'verified') return raw
  }
  return null
}

function tokenMatchesClause(token: string, scNorm: string, scTokens: ReadonlySet<string>, scLower: string, scAsciiIds: ReadonlySet<string>): boolean {
  if (/^[a-z0-9_]+$/i.test(token)) {
    if (scAsciiIds.has(token.toLowerCase())) return true
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![a-z0-9_+#.-])${escaped}(?![a-z0-9_+#.-])`, 'i').test(scLower)
  }
  if (scTokens.has(token)) return true
  if (token.length < 2) return false
  return scNorm.includes(token)
}

function clauseSupportsFactClause(tc: string, sc: string, isFinalInQuestion: boolean): boolean {
  if (isFinalInQuestion || questionClausePattern.test(sc)) return false
  if (!numbersMatchEvidence(tc, sc)) return false
  const scDoubleNeg = doubleNegationPattern.test(sc)
  const tcDoubleNeg = doubleNegationPattern.test(tc)
  if (scDoubleNeg !== tcDoubleNeg) return false
  if ((!scDoubleNeg && negative(sc)) !== (!tcDoubleNeg && negative(tc))) return false

  const tcNoComma = tc.normalize('NFKC').replace(thousandsCommaRe, '')
  const cTokens = [...factTokens(tcNoComma)].filter((t) => !grammaticalFiller.test(t))
  if (!cTokens.length) return false

  const scNoComma = sc.normalize('NFKC').replace(thousandsCommaRe, '')
  const scNorm = normalizeFactText(scNoComma)
  const scTokens = factTokens(scNoComma)
  const scLower = scNoComma.toLowerCase()
  const tcAsciiIds = extractAsciiIdentifiers(tcNoComma)
  const scAsciiIds = new Set(extractAsciiIdentifiers(scNoComma))
  if (!tcAsciiIds.every((id) => scAsciiIds.has(id))) return false
  const cjkOnly = cTokens.filter((tok) => !/^[a-z0-9_]+$/i.test(tok))
  return cjkOnly.every((tok) => tokenMatchesClause(tok, scNorm, scTokens, scLower, scAsciiIds))
}

export function verifyOwnerStatement(input: OwnerStatementInput): OwnerStatementResult {
  const text = input.text.trim()
  const quote = input.quote.trim()
  if (text.length < 2 || quote.length < 2 || quote.length >= 600) return { ok: false, reason: 'invalid_length' }
  if (memoryOptOut(input.scopeText ?? input.ownerText)(quote, text, input.topicKey)) return { ok: false, reason: 'opted_out' }

  const matches = locateQuoteMatches(input.ownerText, quote, input.verifyOwnerQuote)
  if (!matches.length) return { ok: false, reason: 'quote_not_found' }

  const firstPol = negative(matches[0]!.spanText)
  const firstTp = matches[0]!.thirdParty
  if (matches.some((m) => negative(m.spanText) !== firstPol || m.thirdParty !== firstTp)) return { ok: false, reason: 'ambiguous_quote' }
  const cleanMatches = matches.filter((m) => !m.thirdParty)
  if (!cleanMatches.length) return { ok: false, reason: 'third_party_subject' }

  const requestedNormKey = input.topicKey ? normalizeTopicKey(input.topicKey) ?? undefined : undefined
  const hasOwnSentence = cleanMatches.some((m) => firstPersonPronoun.test(m.sentence) && !hasThirdPartySubject(m.sentence))

  let resolvedText = text
  let slot = inferCoreTopicKey(resolvedText)
  if (!slot && isResidenceTopicKey(requestedNormKey) && !explicitFirstPersonPrefix.test(resolvedText) && hasOwnSentence) {
    const prefixed = `我${resolvedText}`
    if (inferCoreTopicKey(prefixed) === 'slot:residence_city') {
      resolvedText = prefixed
      slot = 'slot:residence_city'
    }
  }

  // Deterministic reserved-slot verification: verified geographic city (non-temporary, non-conditional) or verified personal name.
  if (slot === 'slot:residence_city' || isResidenceTopicKey(requestedNormKey)) {
    if (negative(resolvedText)) return { ok: false, reason: 'unverified_residence_slot' }
    const explicitCity = slot !== 'slot:residence_city' && isResidenceTopicKey(requestedNormKey) ? extractVerifiedExplicitResidenceCity(resolvedText) : null
    if (slot !== 'slot:residence_city' && !explicitCity) return { ok: false, reason: 'unverified_residence_slot' }
    const entity = slot === 'slot:residence_city' ? slotEmbeddingInputs(resolvedText)[0] : explicitCity
    const targetBare = entity ? normalizeFactText(stripTrailingResidenceSuffix(entity)) : ''
    if (!targetBare) return { ok: false, reason: 'missing_residence_entity' }
    for (const m of cleanMatches) {
      if (!firstPersonPronoun.test(m.sentence) || hasThirdPartySubject(m.sentence) || conditionalQualifierPattern.test(m.sentence) || pendingFutureResidenceRe.test(m.sentence)) continue
      const lastClause = m.clauses.at(-1)
      const bound = m.spanClauses.find(
        (c) =>
          !hasThirdPartySubject(c.text) &&
          !hasPriorEntityIntroducer(m.clauses, c) &&
          !negative(c.text) &&
          !questionClausePattern.test(c.text) &&
          !(m.sentenceIsQuestion && c === lastClause) &&
          !isSingleClauseTemporaryStay(c.text) &&
          !nonCityDwellingPattern.test(c.text) &&
          (permanentResidenceMarker.test(c.text) || Boolean(explicitCity && /(?:住在|住于|居住|live)/iu.test(c.text))) &&
          normalizeFactText(c.text).includes(targetBare) &&
          numbersMatchEvidence(resolvedText, c.text),
      )
      if (bound) {
        return { ok: true, text: resolvedText, quote, evidenceSpan: bound.text, slot: 'slot:residence_city', effectiveTopicKey: 'slot:residence_city' }
      }
    }
    return { ok: false, reason: 'residence_clause_unproven' }
  }

  if (slot === 'slot:preferred_name' || requestedNormKey === 'slot:preferred_name' || requestedNormKey === 'preferred_name') {
    if (slot !== 'slot:preferred_name' || negative(resolvedText)) return { ok: false, reason: 'unverified_name_slot' }
    const [entity] = slotEmbeddingInputs(resolvedText)
    const normEntity = entity ? normalizeFactText(entity.replace(/[’‘]/gu, "'")) : ''
    if (!normEntity) return { ok: false, reason: 'missing_name_entity' }
    for (const m of cleanMatches) {
      if (!firstPersonPronoun.test(m.sentence) || hasThirdPartySubject(m.sentence)) continue
      const lastClause = m.clauses.at(-1)
      const bound = m.spanClauses.find(
        (c) =>
          !hasThirdPartySubject(c.text) &&
          !hasPriorEntityIntroducer(m.clauses, c) &&
          !negative(c.text) &&
          !questionClausePattern.test(c.text) &&
          !(m.sentenceIsQuestion && c === lastClause) &&
          ownerNamingFrameRe.test(c.text) &&
          normalizeFactText(c.text.replace(/[’‘]/gu, "'")).includes(normEntity) &&
          numbersMatchEvidence(resolvedText, c.text),
      )
      if (bound) {
        return { ok: true, text: resolvedText, quote, evidenceSpan: bound.text, slot: 'slot:preferred_name', effectiveTopicKey: 'slot:preferred_name' }
      }
    }
    return { ok: false, reason: 'name_clause_unproven' }
  }

  const textClauses = resolvedText.split(clauseDelimiter).map((c) => c.trim()).filter(Boolean)
  if (!textClauses.length) return { ok: false, reason: 'empty_text' }
  for (const m of cleanMatches) {
    const lastClause = m.clauses.at(-1)
    const supported = textClauses.every((tc) =>
      m.spanClauses.some((sc) => clauseSupportsFactClause(tc, sc.text, m.sentenceIsQuestion && sc === lastClause)),
    )
    if (supported) {
      return { ok: true, text: resolvedText, quote, evidenceSpan: m.spanText, slot: null, effectiveTopicKey: requestedNormKey }
    }
  }
  return { ok: false, reason: 'fact_ungrounded' }
}

export type CoreFirstRow = {
  id: string
  tier: string
  origin: string
  scope: string
  importance?: number
  text: string
  validFrom: number
}

/**
 * Core-first partitioning: guarantees active global owner core memories are always surfaced
 * to Dreaming / Memory-Flush prompts while bounding episodic items to keep reasoning fast.
 */
export function buildCoreFirstBatch<T extends CoreFirstRow>(
  rows: readonly T[],
  options: { maxCore?: number; maxEpisodic?: number; maxTotal?: number; maxChars?: number } = {},
): T[] {
  const maxCore = options.maxCore ?? 64
  const maxEpisodic = options.maxEpisodic ?? 24
  const maxTotal = options.maxTotal ?? maxCore + maxEpisodic
  const maxChars = options.maxChars ?? 11_000

  const coreRows = rows.filter((r) => r.tier === 'core' && r.origin === 'owner' && r.scope === 'global')
  const otherRows = rows.filter((r) => !(r.tier === 'core' && r.origin === 'owner' && r.scope === 'global'))

  const selected: T[] = []
  let chars = 0
  let episodicCount = 0

  for (const r of coreRows) {
    if (selected.length >= maxCore || selected.length >= maxTotal) break
    const cost = r.text.length + 96
    if (selected.length > 0 && chars + cost > maxChars) break
    selected.push(r)
    chars += cost
  }
  for (const r of otherRows) {
    if (episodicCount >= maxEpisodic || selected.length >= maxTotal) break
    const cost = r.text.length + 96
    if (selected.length > 0 && chars + cost > maxChars) break
    selected.push(r)
    chars += cost
    episodicCount++
  }
  return selected
}
