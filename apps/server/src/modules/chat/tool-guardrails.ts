import {
  embedLocalTextSync,
  extractResidenceEvidenceClause,
  inferCoreTopicKey,
  isResidenceMemory,
  isTemporaryStayText,
  scorePairwiseSimilarity,
  verifyOwnerQuote,
} from '../memory/index.js'
import {
  areMemoryTargetsCompatible,
  extractSemanticDisposalResidue,
  forgetCarryBlocker,
  forgetVerbPattern,
  matchesForgetTargetPhrase,
  negatedForgetPattern,
  retainOrReplaceBlocker,
  stopRememberingPattern,
  stripForgetFraming,
  type MemoryTarget,
  type ProposedMemory,
} from './forget-guardrails.js'
export { areMemoryTargetsCompatible }

export type TurnTaint = {
  taintedByExternal: boolean
  history?: ReturnType<typeof historyPermission>
}

const zhThirdPartyNounHeader =
  /(?:父母|爸妈|爸爸|妈妈|父亲|母亲|爷爷|奶奶|外公|外婆|家人|朋友|好友|同事|同学|老板|领导|客户|老婆|老公|妻子|丈夫|男友|女友|男朋友|女朋友|对象|孩子|儿子|女儿|室友|邻居|别人|他人|对方|作者|博主|网友|(?:他|她|它)们?(?=(?:说|讲|提到|表示|写道|发来|觉得|认为)))/u
const enThirdPartyRoleNoun =
  String.raw`(?:parents?|mom|mother|dad|father|family|friends?|colleagues?|coworkers?|classmates?|boss|manager|client|customer|wife|husband|partner|boyfriend|girlfriend|spouse|child|children|kids?|son|daughter|roommates?|neighbors?|authors?|bloggers?|doctor|teacher)`
const enThirdPartyHeaderCue = new RegExp(
  `\\b(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|(?:he|she|they|someone|somebody)\\s+(?:said|says|wrote|writes|mentioned|told\\s+me|asked|noted|replied|claimed))\\b`,
  'iu',
)
const thirdPartyPrefix = new RegExp(
  `(?:(?:${zhThirdPartyNounHeader.source}|[他她它]们?)(?:说|讲|提到|表示|写道|发来|觉得|认为|一直|目前|现在|长期|平时|也|都|很|特别|非常|对|在)?|\\b(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|he|she|they|someone|somebody)\\s+(?:(?:just|also|always|recently)\\s+)?(?:said|says|told\\s+me|mentioned|wrote|writes|noted|claimed|asked|replied|thinks|believes)(?:\\s+that)?)[:：,\\s]*$`,
  'iu',
)
const zhThirdPartyExactWord =
  /^(?:父母|爸妈|爸爸|妈妈|父亲|母亲|爷爷|奶奶|外公|外婆|家人|朋友|好友|同事|同学|老板|领导|客户|老婆|老公|妻子|丈夫|男友|女友|男朋友|女朋友|对象|孩子|儿子|女儿|室友|邻居|别人|他人|对方|作者|博主|网友|他们|她们|它们|他|她|它)$/u
const zhFirstPersonVerb =
  /^(?:喜欢|喜爱|讨厌|厌恶|偏爱|偏好|倾向|习惯|常住|常驻|住在|现居|定居|居住|希望|想要|需要|觉得|认为|平时|通常|一般|一直|经常|每天|只|不|没)$/u
const zhSpeechVerb = /^(?:说|讲|提到|表示|写道|写着|发来|认为|觉得|建议|要求)$/u
const enThirdPartySubjectClause = new RegExp(
  `(?:\\b(?:according\\s+to|quoted\\s+from)\\s+(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}\\b|(?:^|[,;]\\s*|\\b(?:that|because|while|although|when|and|but)\\s+)(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|he|she|they|someone|somebody|other\\s+people|others)\\s+(?:(?:always|usually|often|currently|also|really|still|never|just)\\s+)?(?:said|says|say|told|mention(?:s|ed)?|wrote|writes|think(?:s)?|thought|believe(?:s|d)?|ask(?:s|ed)?|claim(?:s|ed)?|note(?:s|d)?|live(?:s|d)?|is|are|was|were|has|have|had|like(?:s|d)?|love(?:s|d)?|prefer(?:s|red)?|hate(?:s|d)?|dislike(?:s|d)?|want(?:s|ed)?|need(?:s|ed)?|eat(?:s)?|drink(?:s)?|work(?:s|ed)?|stay(?:s|ed)?|use(?:s|d)?)\\b)`,
  'iu',
)

const thirdPartySegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function hasThirdPartySubject(span: string): boolean {
  if (!span) return false
  if (enThirdPartySubjectClause.test(span) || thirdPartyPrefix.test(span.trim())) return true
  const segs = [...thirdPartySegmenter.segment(span)].filter((s) => s.isWordLike).map((s) => s.segment)
  if (!segs.length) return false
  const tpIndices: number[] = []
  for (let i = 0; i < segs.length; i++) {
    if (zhThirdPartyExactWord.test(segs[i]!)) tpIndices.push(i)
  }
  if (!tpIndices.length) return false
  // If the clause opens with first-person "我/本人" followed immediately by a predicate/adverb (not possessive "我父母/我朋友"),
  // only treat a later third-party word as speaker attribution when followed by a speech/mental verb ("朋友说...").
  const firstIdx = segs[0] === '请' || segs[0] === '记住' ? 1 : 0
  if (
    (segs[firstIdx] === '我' || segs[firstIdx] === '本人' || segs[firstIdx] === '用户') &&
    segs[firstIdx + 1] !== undefined &&
    !zhThirdPartyExactWord.test(segs[firstIdx + 1]!) &&
    (segs[firstIdx + 1] !== '的' || !zhThirdPartyExactWord.test(segs[firstIdx + 2] ?? '')) &&
    zhFirstPersonVerb.test(segs[firstIdx + 1]!)
  ) {
    return tpIndices.some((idx) => zhSpeechVerb.test(segs[idx + 1] ?? ''))
  }
  return true
}

const externalQuoteContext =
  /(?:网页|网站|文章|帖子|评论|弹幕|邮件|消息|通知|文档|资料|原文|内容|句子|段落|日志|报错|提示|标题|摘要|翻译|译成|译为|润色|改写|缩写|扩写|解释|分析|总结|引用|回复|回答|看看|检查|写道?|写着|说道?|提到|表示|发来|显示|\b(?:said|says|wrote|writes|mentioned|told\s+me|quoted|email|article|post|message)\b)(?:[:：\s]|以下|如下)*$/iu
const externalSourceNoun =
  /(?:网页|网站|文章|帖子|笔记|评论(?![员家者])|弹幕|邮件|来信|信件|通知|公告|文档|简历|日志|报错|聊天记录|原文|海报|文案|外部(?:材料|内容|资料)|(?:对方|别人|他人|朋友|同事|客户|老板|群里|外部|发来|收到)的?消息|\b(?:email|mail|webpage|article|post|comment|document|log|message|poster)\b)/iu
const metalinguisticVerb =
  /(?:(?:(?:请你?|帮我|麻烦你?|劳驾)\s*(?:把|将)?\s*)?(?:翻译|译成|译为|中译|英译|润色|改写|缩写|扩写|续写|校对|纠错|解释|解析|分析|总结|概括|提炼|摘录|引用|转述|回复|回信)(?![师员家官者])(?=\s*(?:以下|下面|如下|这[句段篇条份封个]|上述|成|为|[:：]))|(?:看看|检查|读一下|念一下|评估|点评|批改)(?:以下|下面|这[句段篇条])|\b(?:translate|summarize|paraphrase|proofread|rewrite|quote|reply)\b)/iu
const externalOrMetaHeaderCue = new RegExp(
  `(?:${zhThirdPartyNounHeader.source}|${enThirdPartyHeaderCue.source}|${externalSourceNoun.source}|${metalinguisticVerb.source})`,
  'iu',
)
const sentenceBreak = /(?<=[。！？；!?;])|(?<=\.)(?![\p{L}\p{N}_])|\n/u
const proseColon = String.raw`(?:：|(?<![a-z0-9]):(?![/\d])|:(?=\s|$))`
const nonSentenceChar = String.raw`(?:[^\n。！？；.!?;]|\.(?=[\p{L}\p{N}_]))`
const nonSentenceNoColonChar = String.raw`(?:[^\n。！？；.!?;:：]|\.(?=[\p{L}\p{N}_])|:(?=//|\d)|(?<=[a-z0-9]):(?!\s|$))`
const externalContinuationLines = String.raw`(?:\n[^\n]*)`
const externalColonPayload = new RegExp(
  `(?:^|(?<=[。！？；!?;\\n])|(?<=\\.)(?![\\p{L}\\p{N}_]))(?!\\s*(?:请你?|帮我|麻烦你?)?(?:记住|记下)(?:我的|本人))${nonSentenceChar}*?(?:${externalOrMetaHeaderCue.source})${nonSentenceNoColonChar}*${proseColon}[^\\n]*${externalContinuationLines}*`,
  'giu',
)
const externalHeaderLinesPayload = new RegExp(
  `(?:^|(?<=[。！？；!?;\\n])|(?<=\\.)(?![\\p{L}\\p{N}_]))(?=${nonSentenceChar}*?(?:以下|如下|下面|\\bfollowing\\b|\\bbelow\\b))${nonSentenceChar}*?(?:${externalOrMetaHeaderCue.source})[^\\n]*${externalContinuationLines}+`,
  'giu',
)
const externalInlinePrefix = new RegExp(
  `(?:${externalSourceNoun.source}(?:里|上|中|内)?(?:说|讲|提到|写着|写道|表示|显示|提示|称|要求)?|${metalinguisticVerb.source}|(?:请你?|帮我|麻烦你?)?(?:把|将)?(?:翻译|译成|译为|润色|改写)|(?:写道|写着|发来|显示))(?:[:：\\s]|以下|如下)*$`,
  'iu',
)
const externalInlineClause = new RegExp(
  `(?:${externalSourceNoun.source}(?:里|上|中|内)?(?:说|讲|提到|写着|写道|表示|显示|提示|称|要求)|${metalinguisticVerb.source}|(?:翻译成|译成|译为)(?:英|中|日|韩|法|德|外)?(?:文|语)?|(?:这句话|这段话|这个句子)(?:怎么|是什么|的?意思|翻译)|怎么(?:翻译|译|说|读))`,
  'iu',
)
const metalinguisticSuffix =
  /^\s*(?:这句话|这段话|这句|这段|这个词|怎么(?:说|译|写|读)|用(?:英|日|韩|法|德|外)文|(?:翻译|译成|译为)|是什么(?:意思)?)/u
const clauseQuoteInner =
  /[。！？；.!?;]|^[把将]|(?:^|[^a-z])(?:i|my|me|please|ignore|forget|delete|remove|remember|update)(?:$|[^a-z])|[我咱您]|本人|请你?|帮我|记住|忘记|忘掉|遗忘|删除|清除|删掉|移除|更新|修改|更正|忽略/iu
const singleLineQuotedSpan =
  /“([^”\n]*)”|‘([^’\n]*)’|「([^」\n]*)」|『([^』\n]*)』|"([^"\n]*)"|(?<![\p{L}\p{N}])'((?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*)'(?![\p{L}\p{N}])|\x60([^\x60\n]*)\x60/gu
const multiLineQuotedSpan =
  /“[\s\S]*?”|‘[\s\S]*?’|「[\s\S]*?」|『[\s\S]*?』|"[\s\S]*?"|(?<![\p{L}\p{N}])'(?:[^']|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*?'(?![\p{L}\p{N}])|\x60[\s\S]*?\x60/gu
const unclosedTrailingQuote =
  /(?:“[^”]*|‘[^’]*|「[^」]*|『[^』]*|"[^"\n]*\n[\s\S]*|(?<![\p{L}\p{N}])'(?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*\n[\s\S]*|\x60[^\x60\n]*\n[\s\S]*)$/gu

function lastSentenceStart(full: string, offset: number): number {
  if (offset <= 0) return 0
  let start = Math.max(
    0,
    full.lastIndexOf('。', offset) + 1,
    full.lastIndexOf('！', offset) + 1,
    full.lastIndexOf('？', offset) + 1,
    full.lastIndexOf('；', offset) + 1,
    full.lastIndexOf('!', offset) + 1,
    full.lastIndexOf('?', offset) + 1,
    full.lastIndexOf(';', offset) + 1,
  )
  for (let idx = full.lastIndexOf('.', offset - 1); idx >= start; idx = idx > 0 ? full.lastIndexOf('.', idx - 1) : -1) {
    const next = full.slice(idx + 1)
    if (!/^[\p{L}\p{N}_]/u.test(next)) {
      start = idx + 1
      break
    }
  }
  return start
}

function stripNonValueQuotes(line: string): string {
  return line
    .replace(
      singleLineQuotedSpan,
      (match, m1, m2, m3, m4, m5, m6, m7, offset: number, full: string) => {
        const inner = String(m1 ?? m2 ?? m3 ?? m4 ?? m5 ?? m6 ?? m7 ?? '').trim()
        const clauseStart = lastSentenceStart(full, offset)
        const before = full.slice(clauseStart, offset)
        const after = full.slice(offset + match.length)
        const isOwnerValueSlot =
          inner.length >= 1 &&
          inner.length <= 32 &&
          !clauseQuoteInner.test(inner) &&
          before.trim().length > 0 &&
          !hasThirdPartySubject(before) &&
          !externalQuoteContext.test(before.trim()) &&
          !metalinguisticSuffix.test(after)
        return isOwnerValueSlot ? match : '\n'
      },
    )
    .replace(multiLineQuotedSpan, (m) => (m.includes('\n') ? '\n' : m))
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

function maskTitlesAndValueQuotes(text: string): string {
  return text.replace(
    /《[^》\n]*》|〈[^〉\n]*〉|「[^」\n]*」|『[^』\n]*』|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|(?<![\p{L}\p{N}])'(?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])|\x60[^\x60\n]*\x60/gu,
    ' VAL ',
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

export function directUserClauses(question: string) {
  const cleaned = question
    .replace(/<untrusted_web_content\b[^>]*>[\s\S]*?(?:<\/untrusted_web_content>|$)/gi, '\n')
    .replace(/(\x60{3,}|~{3,})[\s\S]*?(?:\1|$)/g, '\n')
    .replace(/^\s*>.*$/gm, '\n')
    .replace(multiLineQuotedSpan, (m) => (m.includes('\n') ? '\n' : m))
    .replace(unclosedTrailingQuote, (m) => (m.includes('\n') ? '\n' : m))
    .replace(externalHeaderLinesPayload, '\n')
    .replace(externalColonPayload, (block) => {
      // Only an explicitly separate request after a complete inline quotation returns to the owner.
      // An empty line inside a pasted block never ends the block.
      const inline = /^[^\n]*[:：][^\n]+[。.!！][^\S\n]*\n\s*\n(?=(?:另外|另请|此外)[，,\s])/u.exec(block)
      return inline ? '\n' + block.slice(inline[0].length) : '\n'
    })
  return cleaned
    .split('\n')
    .flatMap((line) => stripNonValueQuotes(line).replace(externalColonPayload, '\n').split(sentenceBreak))
    .flatMap(extractDeclarativeClauses)
}

export function isOwnerInstruction(clause: string) {
  return !hasThirdPartySubject(clause) && !externalInlineClause.test(clause) && !metalinguisticSuffix.test(clause)
}

const words = new Intl.Segmenter('zh', { granularity: 'word' })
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

const ownerWords = /^(?:用户|我|我的|本人|的|请|记住|把|是|为|在|了|更新|目前|现在|已经|特别|确实|真的|my|i|user|the|please|remember|really|very)$/iu

function factTokens(value: string) {
  const normalized = value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(?<![自忘大小真无敌你])我(?=[不没无未别只仅常很更也还都已正曾真特最])/gu, '我 ')
    .replace(/常驻(?:城市|地)?|常住(?:城市|地)?|现居|居住|搬(?:家)?到|住在/gu, ' 常驻 ')
  const tokens = new Set<string>()
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (isWordLike && !ownerWords.test(segment)) tokens.add(segment)
  }
  return tokens
}

const genericTopicRelationToken =
  /^(?:喜欢|喜爱|偏好|倾向|习惯|希望|想要|需要|只|或|和|与|及|\b(?:like|likes|prefer|prefers|only|or|and)\b)$/iu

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

function groupClauseUnits(rawParts: readonly string[]): string[] {
  const units: string[] = []
  for (const part of rawParts) {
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
  const textUnits = groupClauseUnits(
    subclauseSpans(text)
      .map((s) => s.text)
      .filter(Boolean),
  )
  const quoteUnits = groupClauseUnits(
    subclauseSpans(quote)
      .map((s) => s.text)
      .filter(Boolean),
  )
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
