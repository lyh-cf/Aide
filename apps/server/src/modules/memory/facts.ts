// Keep symbols in identifiers, units and signed values. A terminal period is prose.
export function normalizeFactText(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/(?![#%&@/-]|\.(?=[\p{L}\p{N}]))[\s\p{P}]/gu, '')
}

export const negative = (text: string) => /不|没|别|非|无|勿|禁止|拒绝|\b(?:not|never|no|cannot)\b|n['’]t\b/iu.test(text)

const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const ownerWords =
  /^(?:用户|我|我的|本人|的|请|记住|把|是|为|在|了|更新|目前|现在|已经|特别|确实|真的|my|i|user|the|please|remember|really|very)$/iu
const genericTopicRelationToken =
  /^(?:喜欢|喜爱|偏好|倾向|习惯|希望|想要|需要|只|或|和|与|及|\b(?:like|likes|prefer|prefers|only|or|and)\b)$/iu

export function factTokens(value: string) {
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

export function substantiveFactTokens(value: string) {
  return [...factTokens(value)].filter(token => !genericTopicRelationToken.test(token))
}
