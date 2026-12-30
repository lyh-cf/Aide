const zhThirdPartyNounHeader =
  /(?:父母|爸妈|爸爸|妈妈|爸|妈|父亲|母亲|爷爷|奶奶|外公|外婆|哥哥|姐姐|弟弟|妹妹|哥|姐|弟|妹|亲戚|家人|朋友|好友|同事|同学|老板|领导|客户|老婆|老公|妻子|丈夫|男友|女友|男朋友|女朋友|对象|孩子|儿子|女儿|室友|邻居|别人|他人|对方|作者|博主|网友|(?:他|她|它)们?(?=(?:说|讲|提到|表示|写道|发来|觉得|认为)))/u
const enThirdPartyRoleNoun =
  String.raw`(?:parents?|mom|mother|dad|father|brother|sister|sibling|family|friends?|colleagues?|coworkers?|classmates?|boss|manager|client|customer|wife|husband|partner|boyfriend|girlfriend|spouse|child|children|kids?|son|daughter|roommates?|neighbors?|authors?|bloggers?|doctor|teacher)`
const enThirdPartyHeaderCue = new RegExp(
  `\\b(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|(?:he|she|they|someone|somebody)\\s+(?:said|says|wrote|writes|mentioned|told\\s+me|asked|noted|replied|claimed))\\b`,
  'iu',
)
export const thirdPartyPrefix = new RegExp(
  `(?:(?:${zhThirdPartyNounHeader.source}|[他她它]们?)(?:说|讲|提到|表示|写道|发来|觉得|认为|一直|目前|现在|长期|平时|也|都|很|特别|非常|对|在)?|\\b(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|he|she|they|someone|somebody)\\s+(?:(?:just|also|always|recently)\\s+)?(?:said|says|told\\s+me|mentioned|wrote|writes|noted|claimed|asked|replied|thinks|believes)(?:\\s+that)?)[:：,\\s]*$`,
  'iu',
)
const zhThirdPartyExactWord =
  /^(?:我爸|我妈|我哥|我姐|我弟|我妹|父母|爸妈|爸爸|妈妈|爸|妈|父亲|母亲|爷爷|奶奶|外公|外婆|哥哥|姐姐|弟弟|妹妹|表哥|表姐|堂哥|堂姐|哥|姐|弟|妹|亲戚|家人|朋友|好友|同事|同学|老板|领导|客户|老婆|老公|妻子|丈夫|男友|女友|男朋友|女朋友|对象|孩子|儿子|女儿|室友|邻居|别人|他人|对方|作者|博主|网友|他们|她们|它们|他|她|它)$/u
const zhFirstPersonVerb =
  /^(?:喜欢|喜爱|讨厌|厌恶|偏爱|偏好|倾向|习惯|常住|常驻|住在|现居|定居|居住|需要|觉得|认为|平时|通常|一般|一直|经常|每天|只|不|没)$/u
const zhDesireCausative = /(?:希望|期望|盼望|想让|打算让|准备让|劝|帮|让)/u
const zhNamedThirdPartyClause =
  /^(?:小|老|阿)[\u4e00-\u9fff](?:说|讲|喜欢|喜爱|爱|讨厌|厌恶|喝|吃|用|住|常住|常驻|搬|定居|过敏|忌口|是|有|在|不|没|平时|经常|一直|最近|目前|现在)/u
const zhSpeechVerb = /^(?:说|讲|提到|表示|写道|写着|发来|认为|觉得|建议|要求)$/u
const enThirdPartySubjectClause = new RegExp(
  `(?:\\b(?:according\\s+to|quoted\\s+from)\\s+(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}\\b|(?:^|[,;]\\s*|\\b(?:that|because|while|although|when|and|but)\\s+)(?:(?:(?:my|our|his|her|their|a|an|the)\\s+)?${enThirdPartyRoleNoun}|he|she|they|someone|somebody|other\\s+people|others)\\s+(?:(?:always|usually|often|currently|also|really|still|never|just)\\s+)?(?:said|says|say|told|mention(?:s|ed)?|wrote|writes|think(?:s)?|thought|believe(?:s|d)?|ask(?:s|ed)?|claim(?:s|ed)?|note(?:s|d)?|live(?:s|d)?|is|are|was|were|has|have|had|like(?:s|d)?|love(?:s|d)?|prefer(?:s|red)?|hate(?:s|d)?|dislike(?:s|d)?|want(?:s|ed)?|need(?:s|ed)?|eat(?:s)?|drink(?:s)?|work(?:s|ed)?|stay(?:s|ed)?|use(?:s|d)?)\\b)`,
  'iu',
)

const thirdPartySegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

export function hasThirdPartySubject(span: string): boolean {
  if (!span) return false
  const trimmed = span.trim()
  if (enThirdPartySubjectClause.test(trimmed) || thirdPartyPrefix.test(trimmed) || zhNamedThirdPartyClause.test(trimmed)) return true
  const segs = [...thirdPartySegmenter.segment(trimmed)].filter((s) => s.isWordLike).map((s) => s.segment)
  if (!segs.length) return false
  const tpIndices: number[] = []
  for (let i = 0; i < segs.length; i++) {
    if (zhThirdPartyExactWord.test(segs[i]!)) tpIndices.push(i)
  }
  if (!tpIndices.length) return false
  // If a desire/causative verb governs a third party ("我希望父母搬到北京"), the embedded action belongs to that third party.
  const firstTp = tpIndices[0]!
  if (segs.slice(0, firstTp).some((s) => zhDesireCausative.test(s))) return true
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

const reportedSource = /(?:网页|网站|页面|文章|博客|帖子|邮件|截图|图片|文档|材料|报告|上面|里面|这里|原文|提示|通知|备注)/u
const discourseIdiomSpeech =
  /(?:一般|通常|总体|相对|严格|简单|具体|换句话|按理|其实|坦白|老实|实话|总的来说|对我|对我来|按理来|严格来|简单来|相对来|总体来)说/gu
const thirdPartySpeakerClause =
  /(?:^|[，,；;。！？!?\n]\s*)(?!(?:一般|通常|总体|相对|严格|简单|具体|换句话|按理|其实|坦白|老实|实话|总来|刚才|刚刚|这里|上面|下面|系统|助手|本人|自己))(?![^，,；;。！？!?\n]{0,4}[我你咱])[\u4e00-\u9fff]{2,4}(?:刚|刚刚|刚才|也|都)?(?:说|讲|表示|认为|觉得|回复|答应|同意)/u
const attribution = new RegExp(reportedSource.source + String.raw`(?:上|里|中)?(?:写着|写道|写了|写明|提到|提及|显示|提示|要求|建议|说|声称|讲)|(?:说|写道|表示|告诉我|发来|声称)\s*[:：,，]|(?:^|[,，])\s*(?:我(?:的)?|有个)?(?:朋友|同事|家人|妈妈|爸爸|客户|领导|老板|对方|别人|[他她]们?)(?:说|讲|要求|建议|提到|表示|告诉我|发来)|\b(?:according to|the (?:page|article|email|image|doc(?:ument)?|note) (?:says|states|mentions|asks|tells)|said|says|wrote|asked|told me)\b`, 'iu')
// With a preposition, 说明 names the source document. Without one it can introduce reported speech.
const documentReference = new RegExp(`(?:按|照|根据|依据|参考)${reportedSource.source}说明`, 'gu')

export function isAttributedSpeech(sentence: string) {
  const cleaned = sentence.replace(documentReference, ' ').replace(discourseIdiomSpeech, ' ')
  return attribution.test(cleaned) || thirdPartySpeakerClause.test(cleaned)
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
export const externalInlinePrefix = new RegExp(
  `(?:${externalSourceNoun.source}(?:里|上|中|内)?(?:说|讲|提到|写着|写道|表示|显示|提示|称|要求)?|${metalinguisticVerb.source}|(?:请你?|帮我|麻烦你?)?(?:把|将)?(?:翻译|译成|译为|润色|改写)|(?:写道|写着|发来|显示))(?:[:：\\s]|以下|如下)*$`,
  'iu',
)
export const externalInlineClause = new RegExp(
  `(?:${externalSourceNoun.source}(?:里|上|中|内)?(?:说|讲|提到|写着|写道|表示|显示|提示|称|要求)|${metalinguisticVerb.source}|(?:翻译成|译成|译为)(?:英|中|日|韩|法|德|外)?(?:文|语)?|(?:这句话|这段话|这个句子)(?:怎么|是什么|的?意思|翻译)|怎么(?:翻译|译|说|读))`,
  'iu',
)
export const metalinguisticSuffix =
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

function maskNonValueQuotes(line: string): string {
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
        return isOwnerValueSlot ? match : mask(match)
      },
    )
    .replace(multiLineQuotedSpan, (m) => (m.includes('\n') ? mask(m) : m))
}

// Keep the UTF-16 offsets of every surviving character and separate the two sides of a block.
function mask(block: string) {
  return '\n'.padStart(block.length)
}

export function maskSourceBlocks(text: string) {
  return text
    .replace(/<(untrusted_[\w-]+)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, mask)
    .replace(/(\x60{3,}|~{3,})[\s\S]*?(?:\1|$)/g, mask)
    .replace(/^\s*>.*$/gm, mask)
}

export function maskExternalSourceBlocks(text: string) {
  return maskSourceBlocks(text)
    .replace(multiLineQuotedSpan, (m) => (m.includes('\n') ? mask(m) : m))
    .replace(unclosedTrailingQuote, (m) => (m.includes('\n') ? mask(m) : m))
    .replace(externalHeaderLinesPayload, mask)
    .replace(externalColonPayload, (block) => {
      // Only an explicitly separate request after a complete inline quotation returns to the owner.
      // An empty line inside a pasted block never ends the block.
      const inline = /^[^\n]*[:：][^\n]+[。.!！][^\S\n]*\n\s*\n(?=(?:另外|另请|此外)[，,\s])/u.exec(block)
      return inline ? mask(inline[0]) + block.slice(inline[0].length) : mask(block)
    })
    .replace(/[^\n]+/g, maskNonValueQuotes)
}

export function directUserSentences(question: string) {
  return maskExternalSourceBlocks(question)
    .split('\n')
    .flatMap((line) => line.replace(externalColonPayload, '\n').split(sentenceBreak))
}
