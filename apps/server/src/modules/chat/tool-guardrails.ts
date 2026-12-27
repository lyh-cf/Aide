import {
  directUserSentences,
  externalInlineClause,
  externalInlinePrefix,
  hasThirdPartySubject,
  metalinguisticSuffix,
  thirdPartyPrefix,
} from '../../external-source.js'
import type { delegationUrlProvenance } from './delegation-urls.js'
import {
  embedLocalTextSync,
  extractResidenceEvidenceClause,
  factTokens,
  inferCoreTopicKey,
  isResidenceMemory,
  isTemporaryStayText,
  ownerWords,
  scorePairwiseSimilarity,
  slotEmbeddingInputs,
  verifyOwnerQuote,
} from '../memory/index.js'
import {
  areMemoryTargetsCompatible,
  extractSemanticDisposalResidue,
  forgetCarryBlocker,
  forgetVerbPattern,
  matchesForgetTargetPhrase,
  negatedForgetPattern,
  replacementCandidates,
  retainOrReplaceBlocker,
  stopRememberingPattern,
  stripForgetFraming,
  targetEmbeddingInputs,
  type MemoryTarget,
  type ProposedMemory,
} from './forget-guardrails.js'
export { areMemoryTargetsCompatible }

export type TurnTaint = {
  taintedByExternal: boolean
  history?: ReturnType<typeof historyPermission>
  urls?: ReturnType<typeof delegationUrlProvenance>
}

const trailingPoliteTag =
  /[，,]\s*(?:好吗|行吗|可以吗|成吗|好不好|行不行|可以不|\bok(?:ay)?|\balright|\bwill\s+you|\bcan\s+you|\bcould\s+you)[?？!！。.\s]*$/iu
const politeMemoryRequestModal =
  /(?:请你?|帮我|麻烦你?|劳驾|(?:能|可以|能否|可否|能不能|可不可以|方便)(?:请你?|帮我|替我)?)\s*(?:记住|记下|记一下|忘记|忘掉|遗忘|删除|清除|删掉|移除|抹掉|去掉|更新|修改|更正|(?:把|将).+?(?:记住|记下|忘记|忘掉|遗忘|删除|清除|删掉|移除))/iu
const genuinePastOrWhCheck =
  /(?:了吗|了没有|过吗)[?？!！。.\s]*$|是不是|是否|有没有|什么[?？!！。.\s]*$|^(?:你|您)?(?:怎么|为什么|难道)/u

const leadingCourtesyConditional =
  /^(?:(?:如果|假如|假设|要是|倘若|若)\s*(?:可以|方便|行|不介意|没问题|允许|合适|(?:你|您)(?:方便|可以|不介意|能|愿意|这边方便)?)(?:的话)?[，,\s]+|(?:如果|假如|要是|若)(?:可以|方便|不介意)(?:的话)?\s*|\bif\s+(?:possible|convenient|ok(?:ay)?|that's\s+ok(?:ay)?|it's\s+ok(?:ay)?|you\s+(?:can|could|don't\s+mind|do\s+not\s+mind|would(?:\s+like)?))[,\s]+)(?=(?:请你?|帮我|麻烦你?|劳驾)?\s*(?:记住|记下|记一下|忘记|忘掉|遗忘|删除|清除|删掉|移除|更新|修改|更正|(?:把|将))|\b(?:please\s+)?(?:remember|forget|delete|remove|clear|erase|update)\b)/iu

function unwrapPoliteMemoryRequest(clause: string): string {
  const strippedCourtesy = clause.replace(leadingCourtesyConditional, '').trim()
  const base = strippedCourtesy || clause
  const withoutTag = base.replace(trailingPoliteTag, '').trim()
  if (withoutTag !== base) return withoutTag
  if (!genuinePastOrWhCheck.test(base) && politeMemoryRequestModal.test(base)) {
    return base
      .replace(/\s*(?:(?:好吗|行吗|可以吗|成吗|好不好|行不行|吗|呢|吧)[?？。！!.\s]*|[?？]+[。！!.\s]*)$/u, '')
      .trim()
  }
  const enModal = /^(?:can|could|would|will)\s+you\s+(?:please\s+)?((?:remember|forget|delete|remove|clear|erase|update)\b.+?)\s*[?？]+$/iu.exec(
    base,
  )
  if (enModal) return enModal[1]!.trim()
  return base
}

export function maskTitlesAndValueQuotes(text: string, capture?: (value: string) => string): string {
  return text.replace(
    /《[^》]*》|〈[^〉]*〉|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"(?:\\.|[^"\\])*"|(?<![a-zA-Z0-9])'(?:[^']|(?<=[a-zA-Z0-9])'(?=[a-zA-Z0-9]))*'(?![a-zA-Z0-9])|\x60[^\x60\n]*\x60/gu,
    match => capture ? capture(match.slice(1, -1)) : ' VAL ',
  )
}

function isInterrogativeSpan(spanText: string): boolean {
  const masked = maskTitlesAndValueQuotes(spanText)
  if (/[?？]/u.test(masked)) return true
  if (/^(?:请你?|帮我|麻烦你?|劳驾)?\s*(?:记住|记下|记一下)/u.test(masked)) return false
  return /(?:了吗|了没有|过吗|是吗|对吗)[。！!\s]*$|是不是|是否|有没有|^(?:你|您)?(?:怎么|为什么|难道)/u.test(masked)
}

const truthVerificationTag =
  /^(?:是(?:吗|不是|吧|么)|对(?:吗|不对|吧|么)|真的(?:吗|假的)?|没错吧|确定吗|\b(?:right|correct|true|isn't\s+it|aren't\s+i|am\s+i|do\s+i)\b)[?？!！。.\s]*$/iu
const nonAssertivePrefix =
  /^(?:(?:如果|假如|假设|要是|万一|倘若|假使|设想|倘使|若)|(?:你|您)(?:觉得|认为|猜|说|知道|记得|还记得|看看|想)|请问|\b(?:if|suppose|assuming|whether|what\s+if|in\s+case|do\s+you\s+(?:think|know|remember))\b)/iu

function commaSpans(text: string): { text: string; start: number; end: number }[] {
  const spans: { text: string; start: number; end: number }[] = []
  let start = 0
  const re = /[,，]/g
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    spans.push({ text: text.slice(start, m.index).trim(), start, end: m.index })
    start = m.index + m[0].length
  }
  spans.push({ text: text.slice(start).trim(), start, end: text.length })
  return spans
}

const courtesyConditionalOpener =
  /^(?:(?:如果|假如|假设|要是|倘若|若)\s*(?:可以|方便|行|不介意|没问题|允许|合适|(?:你|您)(?:方便|可以|不介意|能|愿意|这边方便)?)(?:的话)?|请问(?:一下)?|\bif\s+(?:possible|convenient|ok(?:ay)?|that's\s+ok(?:ay)?|it's\s+ok(?:ay)?|you\s+(?:can|could|don't\s+mind|do\s+not\s+mind|would(?:\s+like)?))\b)$/iu

function extractDeclarativeClauses(rawSentence: string): string[] {
  const unwrapped = unwrapPoliteMemoryRequest(rawSentence.trim())
  if (!unwrapped) return []
  const spans = commaSpans(unwrapped).filter((s) => s.text.length > 0)
  if (!spans.length) return []
  if (nonAssertivePrefix.test(spans[0]!.text)) {
    if (courtesyConditionalOpener.test(spans[0]!.text) && spans.length > 1) {
      const rest = unwrapPoliteMemoryRequest(unwrapped.slice(spans[1]!.start).trim())
      return rest ? extractDeclarativeClauses(rest) : []
    }
    return []
  }
  if (!isInterrogativeSpan(unwrapped)) {
    if (spans.length <= 1) return [unwrapped]
    let lastEnd = 0
    for (const span of spans) {
      if (nonAssertivePrefix.test(span.text)) break
      lastEnd = span.end
    }
    const sliced = unwrapped.slice(0, lastEnd).trim()
    return sliced ? [sliced] : []
  }
  if (spans.length < 2) return []
  const lastSpan = spans[spans.length - 1]!
  if (truthVerificationTag.test(lastSpan.text)) return []
  let lastEnd = 0
  for (const span of spans.slice(0, -1)) {
    const cleanedPart = unwrapPoliteMemoryRequest(span.text)
    if (!cleanedPart) continue
    if (isInterrogativeSpan(cleanedPart) || nonAssertivePrefix.test(cleanedPart)) break
    lastEnd = span.end
  }
  const sliced = unwrapped.slice(0, lastEnd).trim()
  return sliced ? [sliced] : []
}

export function directUserClauses(question: string, acceptSentence?: (sentence: string) => boolean) {
  const sentences = directUserSentences(question)
  return (acceptSentence ? sentences.filter(acceptSentence) : sentences).flatMap(extractDeclarativeClauses)
}

export function isOwnerInstruction(clause: string) {
  return !hasThirdPartySubject(clause) && !externalInlineClause.test(clause) && !metalinguisticSuffix.test(clause)
}

const affirmativeCompounds =
  /特别|分别|个别|级别|类别|性别|识别|区别|差别|告别|别墅|别致|别院|无比|无论|不妨|不仅|不但|不只|不止|不错|不少|不单|不光|\bnot\s+only\b/giu
const negationToken =
  /不|没|无|未|勿|莫|别|禁止|拒绝|切勿|忌口|\b(?:not|never|no|none|neither|without|cannot|can't|don't|doesn't|didn't|won't|wouldn't|shouldn't|isn't|aren't|wasn't|weren't)\b/iu
const aversionToken =
  /讨厌|厌恶|反感|排斥|憎恨|嫌弃|害怕|恐惧|过敏|忌讳|抵触|\b(?:hate|hates|dislike|dislikes|detest|detests|loathe|loathes|allergic)\b/iu
const restrictiveModifier = /(?:只|仅|唯一|必须|一定|绝|从不|永远|最|\b(?:only|solely|exclusively|must|never|always)\b)/giu
const clausePredicateCue =
  /[我你他她它]|用户|本人|喜欢|喜爱|讨厌|厌恶|反感|偏好|倾向|习惯|常住|常驻|住在|居住|定居|搬|考虑|推荐|希望|想要|需要|\b(?:i|my|you|he|she|they|we|user|like|likes|prefer|prefers|hate|hates|dislike|dislikes|live|lives|am|is|are|was|were|do|does|did|have|has|want|wants|need|needs)\b/iu

function hasNegation(value: string): boolean {
  const cleaned = value.normalize('NFKC').toLowerCase().replace(affirmativeCompounds, ' ')
  return negationToken.test(cleaned)
}

function hasAversion(value: string): boolean {
  return aversionToken.test(value.normalize('NFKC').toLowerCase())
}

function extractRestrictiveModifiers(value: string): string[] {
  return [...value.normalize('NFKC').toLowerCase().matchAll(restrictiveModifier)].map((m) => m[0])
}

const subclauseDelimiter =
  /(?<!\d),(?!\d)|[，;；]|\s+(?:but|however|although|though|whereas|yet|while)\s+|\s+and\s+(?=(?:i|my|we|our|he|she|they|it|user|not|never|no|don't|doesn't|didn't|can't|cannot|won't)\b)|(?:但是|可是|然而|而是|而且|并且)|(?<=.)而(?=不是|非)|(?<![信打说忙看听喘熬撑拗躲逃瞒骗争抢比赛斗好适])不过|(?<!不)但(?=[是我你他她它不没无未别只仅更偏还却也又喜常住想希需在要会能可\s])|(?<![退冷忘推了望胆])却|(?<=\S)\s*(?:虽然|尽管)/giu

function subclauseSpans(value: string): { text: string; start: number; end: number }[] {
  const spans: { text: string; start: number; end: number }[] = []
  let start = 0
  const re = new RegExp(subclauseDelimiter.source, subclauseDelimiter.flags)
  for (let m = re.exec(value); m !== null; m = re.exec(value)) {
    const raw = value.slice(start, m.index)
    const lead = raw.length - raw.trimStart().length
    const trimmed = raw.trim()
    if (trimmed) spans.push({ text: trimmed, start: start + lead, end: start + lead + trimmed.length })
    start = m.index + m[0].length
  }
  const tail = value.slice(start)
  const tailLead = tail.length - tail.trimStart().length
  const tailTrimmed = tail.trim()
  if (tailTrimmed) spans.push({ text: tailTrimmed, start: start + tailLead, end: start + tailLead + tailTrimmed.length })
  return spans
}

function enclosingSubclauseRange(clause: string, spanStart: number, spanEnd: number): { start: number; end: number } {
  const spans = subclauseSpans(clause)
  if (!spans.length) return { start: 0, end: clause.length }
  const first = spans.find((s) => s.end > spanStart) ?? spans[spans.length - 1]!
  let last = first
  for (const s of spans) {
    if (s.start < spanEnd) last = s
  }
  return { start: first.start, end: Math.max(first.end, last.end) }
}

function quoteMatchesClausePolarity(question: string, quote: string, text: string): boolean {
  const quoteParts = subclauseSpans(quote)
    .map((s) => s.text)
    .filter(Boolean)
  if (!quoteParts.length) return false
  return directUserClauses(question).some((clause) => {
    const checkAgainst = (lineText: string, parts: readonly string[]) => {
      if (!parts.every((p) => lineText.includes(p))) return false
      let searchFrom = 0
      for (const part of parts) {
        const idx = lineText.indexOf(part, searchFrom)
        if (idx < 0) return false
        searchFrom = idx + part.length
        const { start: subStart, end: subEnd } = enclosingSubclauseRange(lineText, idx, idx + part.length)
        const containingSubclause = lineText.slice(subStart, subEnd)
        const before = lineText.slice(subStart, idx).trim()
        const nonJointSub = containingSubclause.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
        if (((before && thirdPartyPrefix.test(before)) || hasThirdPartySubject(nonJointSub)) && !hasThirdPartySubject(text)) {
          return false
        }
        if (hasNegation(part) !== hasNegation(containingSubclause)) return false
      }
      return true
    }
    if (checkAgainst(clause, quoteParts)) return true
    const unquotedClause = clause.replace(quoteChars, '')
    const unquotedParts = quoteParts.map((p) => p.replace(quoteChars, '')).filter(Boolean)
    if (unquotedParts.length === quoteParts.length && checkAgainst(unquotedClause, unquotedParts)) return true
    if (verifyOwnerQuote(clause, quote) && !clause.includes(quote)) {
      const nonJointClause = clause.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
      if (hasThirdPartySubject(nonJointClause) && !hasThirdPartySubject(text)) return false
      return hasNegation(quote) === hasNegation(clause)
    }
    return false
  })
}

function factUnits(value: string): string[] {
  const units: string[] = []
  for (const { text: part } of subclauseSpans(value)) {
    const prev = units[units.length - 1]
    if (
      prev !== undefined &&
      !clausePredicateCue.test(part) &&
      hasNegation(prev) === hasNegation(part) &&
      hasAversion(prev) === hasAversion(part)
    ) {
      units[units.length - 1] = `${prev}, ${part}`
    } else {
      units.push(part)
    }
  }
  return units
}

export function ownerFactEmbeddingInputs(input: ProposedMemory, active: MemoryTarget[], forms: string[], key: string | null) {
  const { text, quote = '', replaces } = input
  const variants = [text, quote, ...forms]
  const values = [...new Set([...variants, ...variants.map(v => v.replace(quoteChars, ''))].filter(Boolean))]
  const units = values.flatMap(factUnits)
  const targets = replacementCandidates(active, replaces, key)
  const slots = [...values, '用户' + text, ...units].flatMap(slotEmbeddingInputs)
  return [...targetEmbeddingInputs(quote, targets), ...targets.flatMap(m => slotEmbeddingInputs(m.text)), ...values, ...units, ...slots]
}

const geoSuffixOnly = /^[市省州县区国港岛湾山湖江河]$/u
const colorChars = /[红绿黑白黄蓝紫灰青金银]/gu

function dotVec(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) sum += a[i]! * b[i]!
  return sum
}

type AsymmetricRoles = { primary: Set<string>; secondary: Set<string> }

function extractAsymmetricRoles(unit: string): AsymmetricRoles | null {
  const norm = unit.normalize('NFKC').toLowerCase()
  const pair = (primaryPart: string, secondaryPart: string): AsymmetricRoles | null => {
    const primary = factTokens(primaryPart)
    const secondary = factTokens(secondaryPart)
    for (const shared of ['喜欢', '偏爱', '倾向', '选择', '更', 'prefer', 'prefers', 'like', 'likes', '常驻']) {
      primary.delete(shared)
      secondary.delete(shared)
    }
    return primary.size > 0 && secondary.size > 0 ? { primary, secondary } : null
  }
  const preposed = /^(?:比起|相比(?:于)?|相对于)\s*(.+?)\s*(?:我|用户|本人)?\s*更?(?:喜欢|偏爱|倾向|选择|选)\s*(.+)$/u.exec(
    norm,
  )
  if (preposed) return pair(preposed[2]!, preposed[1]!)
  const fromTo = /(?:从\s*(.+?)\s*(?:搬|迁|移|改|换|转)+(?:家)?(?:到|去|至)?\s*(.+)|\bfrom\s+(.+?)\s+(?:moved?\s+)?to\s+(.+))$/iu.exec(
    norm,
  )
  if (fromTo) return pair(fromTo[2] ?? fromTo[4]!, fromTo[1] ?? fromTo[3]!)
  const inferior = /^(.+?)\s*(?:不如|差于|弱于|少于|低于|\b(?:less\s+than|worse\s+than)\b)\s*(.+)$/iu.exec(norm)
  if (inferior) return pair(inferior[2]!, inferior[1]!)
  const superior =
    /^(.+?)\s*(?:胜过|优于|强于|多于|高于|大于|优先于|先于|早于|而不是|而非|代替|取代|\b(?:more\s+than|better\s+than|rather\s+than|instead\s+of|over)\b)\s*(.+)$/iu.exec(
      norm,
    )
  if (superior) return pair(superior[1]!, superior[2]!)
  const preferTo = /\bprefer(?:s|red)?\s+(.+?)\s+to\s+(.+)$/iu.exec(norm)
  if (preferTo) return pair(preferTo[1]!, preferTo[2]!)
  const biMore = /^(.+?)\s*比\s*(.+?)(?:更|$)/u.exec(norm)
  if (biMore) return pair(biMore[1]!, biMore[2]!)
  return null
}

function preservesRelationalRoles(quoteUnit: string, textUnit: string): boolean {
  const qRoles = extractAsymmetricRoles(quoteUnit)
  const tRoles = extractAsymmetricRoles(textUnit)
  if (!qRoles || !tRoles) return true
  for (const tok of tRoles.primary) {
    if (qRoles.secondary.has(tok) && !qRoles.primary.has(tok)) return false
  }
  for (const tok of tRoles.secondary) {
    if (qRoles.primary.has(tok) && !qRoles.secondary.has(tok)) return false
  }
  return true
}

function subclauseSupportsFactUnit(quoteUnit: string, textUnit: string): boolean {
  if (hasNegation(quoteUnit) !== hasNegation(textUnit) || hasAversion(quoteUnit) !== hasAversion(textUnit)) return false
  if (!preservesRelationalRoles(quoteUnit, textUnit)) return false
  const qNorm = quoteUnit.normalize('NFKC').toLowerCase()
  for (const mod of extractRestrictiveModifiers(textUnit)) {
    if (!qNorm.includes(mod)) return false
  }
  const tTokens = factTokens(textUnit)
  const qTokens = factTokens(quoteUnit)
  if (!tTokens.size || !qTokens.size) return false
  const missing = [...tTokens].filter((tok) => !qTokens.has(tok) && !(tok.length >= 2 && qNorm.includes(tok)))
  if (!missing.length) return true
  if (missing.some((tok) => /^[a-z0-9_./:-]+$/iu.test(tok) || /^\d/u.test(tok))) return false

  const textEmb = embedLocalTextSync(textUnit)
  const quoteEmb = embedLocalTextSync(quoteUnit)
  const textMax = textEmb.tokens.filter(
    (x) =>
      !ownerWords.test(x.token) &&
      !textEmb.tokens.some((other) => other.token !== x.token && other.token.includes(x.token)),
  )
  const quoteCandidates = quoteEmb.tokens.filter((x) => !ownerWords.test(x.token))
  if (!textMax.length || !quoteCandidates.length) return false

  for (const ta of textMax) {
    if (qTokens.has(ta.token) || qNorm.includes(ta.token)) continue
    const taColors = [...ta.token.matchAll(colorChars)].map((m) => m[0]).join('')
    let supported = false
    for (const tb of quoteCandidates) {
      if (tb.token.includes(ta.token)) {
        supported = true
        break
      }
      const tbColors = [...tb.token.matchAll(colorChars)].map((m) => m[0]).join('')
      if (taColors && tbColors && taColors !== tbColors) continue
      const sim = dotVec(ta.vec, tb.vec)
      const sharedChars = [...ta.token].filter((ch) => tb.token.includes(ch) && !geoSuffixOnly.test(ch))
      if (sim >= 0.8 || (sharedChars.length > 0 && sim >= 0.55)) {
        supported = true
        break
      }
    }
    if (!supported) return false
  }
  return scorePairwiseSimilarity(tTokens, textEmb, qTokens, quoteEmb) >= 0.45
}

export function isConsistentOwnerFact(text: string, quote: string, topicKey?: string | null, question?: string): boolean {
  const nonJointQuote = quote.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
  if (hasThirdPartySubject(nonJointQuote) && !hasThirdPartySubject(text)) return false
  if (question !== undefined && !quoteMatchesClausePolarity(question, quote, text)) return false
  const textAll = factTokens(text)
  const quoteAll = factTokens(quote)
  if (!textAll.size || !quoteAll.size) return false
  if (
    isResidenceMemory(topicKey, text) ||
    inferCoreTopicKey(text) === 'slot:residence_city' ||
    inferCoreTopicKey('用户' + text) === 'slot:residence_city'
  ) {
    if (isTemporaryStayText(quote) || isTemporaryStayText(text)) return false
    const cleanQuote = quote
      .replace(
        /^(?:记住一条[^:：]*[:：]|(?:请你?|帮我|麻烦你?)?记住[:：,\s，]*|(?:请你?|帮我|麻烦你?|把|将|更新|更正|修改)+)/u,
        '',
      )
      .trim()
    if (!quoteAll.has('常驻') && inferCoreTopicKey(cleanQuote) !== 'slot:residence_city') {
      return false
    }
  }
  const textUnits = factUnits(text)
  const quoteUnits = factUnits(quote)
  if (!textUnits.length || !quoteUnits.length) return false
  return textUnits.every((textUnit) => {
    if (!factTokens(textUnit).size) return true
    return quoteUnits.some((quoteUnit) => subclauseSupportsFactUnit(quoteUnit, textUnit))
  })
}
function faithfulFact(text: string, quote: string, clause: string) {
  const idx = clause.indexOf(quote)
  if (idx < 0) return false
  // Do not split on ':' or '：' because speaker attribution ("朋友说：我常住上海") precedes the colon.
  const { start: subclauseStart, end: subclauseEnd } = enclosingSubclauseRange(clause, idx, idx + quote.length)
  const fullSubclause = clause.slice(subclauseStart, subclauseEnd).trim()
  const before = clause.slice(subclauseStart, idx).trim()
  const after = clause.slice(idx + quote.length, subclauseEnd).trim()
  const nonJointClause = fullSubclause.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
  const nonJointQuote = quote.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
  if (
    ((before && thirdPartyPrefix.test(before)) || hasThirdPartySubject(nonJointQuote) || hasThirdPartySubject(nonJointClause)) &&
    !hasThirdPartySubject(text)
  ) {
    return false
  }
  if (
    ((before && externalInlinePrefix.test(before)) ||
      (after && metalinguisticSuffix.test(after)) ||
      externalInlineClause.test(fullSubclause)) &&
    !externalInlineClause.test(text)
  ) {
    return false
  }
  if (inferCoreTopicKey(text) === 'slot:residence_city' || inferCoreTopicKey('用户' + text) === 'slot:residence_city') {
    if (isTemporaryStayText(extractResidenceEvidenceClause(clause, quote)) || isTemporaryStayText(text)) return false
    const statement = fullSubclause
      .replace(/^(?:记住一条[^:：]*[:：]|(?:请你?|帮我|麻烦你?)?记住[:：,\s，]*|(?:请你?|帮我|麻烦你?|把|将|更新|更正|修改)+)/u, '')
      .trim()
    if (inferCoreTopicKey(statement) !== 'slot:residence_city') return false
  }
  return isConsistentOwnerFact(text, quote, undefined, clause)
}

const quoteChars = /(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])|[“”‘「」『』"`\x60]/gu

export function isDirectOwnerQuote(question: string, quote: string): boolean {
  if (!quote) return false
  const hasDirectSpan = (clause: string, needle: string): boolean => {
    if (!needle || !verifyOwnerQuote(clause, needle)) return false
    const idx = clause.indexOf(needle)
    if (idx < 0) {
      return !hasThirdPartySubject(clause) && !externalInlineClause.test(clause)
    }
    const { start: subStart, end: subEnd } = enclosingSubclauseRange(clause, idx, idx + needle.length)
    const fullSubclause = clause.slice(subStart, subEnd).trim()
    const before = clause.slice(subStart, idx).trim()
    const after = clause.slice(idx + needle.length, subEnd).trim()
    const nonJointClause = fullSubclause.replace(/(?:我|本人)(?:和|与|跟|同)[^,，；;。！？]*?(?:都|一起|一块)/gu, '我')
    if ((before && thirdPartyPrefix.test(before)) || (!hasThirdPartySubject(needle) && hasThirdPartySubject(nonJointClause))) {
      return false
    }
    if (
      (before && externalInlinePrefix.test(before)) ||
      (after && metalinguisticSuffix.test(after)) ||
      externalInlineClause.test(fullSubclause)
    ) {
      return false
    }
    return true
  }
  return directUserClauses(question).some((line) => {
    if (/^(?:请)?(?:别|不要|不用|无需|禁止|忘记|忘掉|删除)/u.test(line)) return false
    if (hasDirectSpan(line, quote)) return true
    const unquotedLine = line.replace(quoteChars, '')
    const unquotedQuote = quote.replace(quoteChars, '')
    return unquotedQuote.length >= 2 && hasDirectSpan(unquotedLine, unquotedQuote)
  })
}

export function isVerifiedOwnerStatement(question: string, text: string, quote: string): boolean {
  if (!quote) return false
  return directUserClauses(question).some((line) => {
    if (/^(?:请)?(?:别|不要|不用|无需|禁止|忘记|忘掉|删除)/u.test(line)) return false
    if (line.includes(quote) && verifyOwnerQuote(line, quote) && faithfulFact(text, quote, line)) return true
    const unquotedLine = line.replace(quoteChars, '')
    const unquotedQuote = quote.replace(quoteChars, '')
    return (
      unquotedQuote.length >= 2 &&
      unquotedLine.includes(unquotedQuote) &&
      verifyOwnerQuote(unquotedLine, unquotedQuote) &&
      faithfulFact(text, unquotedQuote, unquotedLine)
    )
  })
}

export function isSupportedInferredStatement(question: string, text: string): boolean {
  if (inferCoreTopicKey(text) !== null || inferCoreTopicKey('用户' + text) !== null) return false
  const proposed = factTokens(text)
  if (!proposed.size) return false
  return directUserClauses(question).some((line) => {
    if (/^(?:请)?(?:别|不要|不用|无需|禁止|忘记|忘掉|删除)/u.test(line)) return false
    if (hasThirdPartySubject(line) && !hasThirdPartySubject(text)) return false
    if (externalInlineClause.test(line) && !externalInlineClause.test(text)) return false
    if (!verifyOwnerQuote(line, line)) return false
    return isConsistentOwnerFact(text, line)
  })
}

export function historyPermission(question: string) {
  const direct = directUserClauses(question)
  return {
    allowForget(item: MemoryTarget, activePeers?: readonly MemoryTarget[]) {
      return direct.some((line) => {
        if (externalInlineClause.test(line) || metalinguisticSuffix.test(line)) return false
        let carryForgetIntent = false
        for (const { text: subclause } of subclauseSpans(line)) {
          if (!subclause) continue
          const hasStopRemembering = new RegExp(stopRememberingPattern.source, 'iu').test(subclause)
          if (
            externalInlineClause.test(subclause) ||
            metalinguisticSuffix.test(subclause) ||
            (hasThirdPartySubject(subclause) && !hasThirdPartySubject(item.text)) ||
            /^(?:我|本人)(?:刚才|好像|可能|差点|已经|不小心)?(?:忘了|忘记了)/u.test(subclause) ||
            negatedForgetPattern.test(subclause) ||
            (!hasStopRemembering && retainOrReplaceBlocker.test(subclause))
          ) {
            carryForgetIntent = false
            continue
          }
          const hasIntent = hasStopRemembering || new RegExp(forgetVerbPattern.source, 'iu').test(subclause)
          if (hasIntent) {
            carryForgetIntent = true
            if (matchesForgetTargetPhrase(stripForgetFraming(subclause), item, activePeers)) return true
            continue
          }
          const semanticResidue = extractSemanticDisposalResidue(subclause, item)
          if (semanticResidue !== null) {
            carryForgetIntent = true
            if (matchesForgetTargetPhrase(semanticResidue, item, activePeers)) return true
            continue
          }
          if (carryForgetIntent && !forgetCarryBlocker.test(subclause)) {
            const contTarget = stripForgetFraming(
              subclause.replace(/^(?:还有|以及|和|与|及|跟|\b(?:and|also)\b)\s*/iu, ''),
            )
            if (matchesForgetTargetPhrase(contTarget, item, activePeers)) return true
          } else {
            carryForgetIntent = false
          }
        }
        return false
      })
    },
    allowRemember(input: ProposedMemory, list: () => MemoryTarget[]) {
      const { text, quote } = input
      if (!quote || !isVerifiedOwnerStatement(question, text, quote)) return false
      return areMemoryTargetsCompatible(input, list)
    },
  }
}

export { EXTERNAL_TAINT_TOOL_NAMES, guardTools, wrapToolsWithSpillover } from './tool-loop-guard.js'
