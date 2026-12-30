// Keep symbols in identifiers, units and signed values. A terminal period is prose.
export function normalizeFactText(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/(?![#%&@/-]|\.(?=[\p{L}\p{N}]))[\s\p{P}]/gu, '')
}

// Boundary-preserving canonical fact key used identically by Dreaming merge, Flush dedup, and equivalence checks.
// Preserves internal numeric/list/identifier separators (18 != 1、8, 十八 != 十、八, XY != X_Y, _TEST != TEST, C != C++).
export function canonicalFactKey(text: string): string {
  const norm = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[−–—﹣－]/gu, '-')
    .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
    .trim()
    .replace(/[。！？!?;；.\s]+$/u, '')
  const body = norm.replace(/(?![#%&@/+_、,-]|\.(?=[\p{L}\p{N}]))[\s\p{P}]/gu, '')
  return JSON.stringify([body, extractAsciiIdentifiers(norm)])
}

export const negative = (text: string) =>
  /(?:不|没|从未|从没|未曾|尚未|(?<![特分区告个识类级派性])别(?![人处墅扭致])|(?<!非常)非(?!常)|无|勿|禁止|拒绝|\b(?:not|never|no|cannot)\b|n['’]t\b)/iu.test(
    text,
  )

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
    .replace(/常驻(?:城市|地)?|常住(?:城市|地)?|现居|居住|搬(?:家)?(?:到|去|至|回)|住在/gu, ' 常驻 ')
  const tokens = new Set<string>()
  for (const { segment, isWordLike } of words.segment(normalized)) {
    if (isWordLike && !ownerWords.test(segment)) tokens.add(segment)
  }
  return tokens
}

export function substantiveFactTokens(value: string) {
  return [...factTokens(value)].filter(token => !genericTopicRelationToken.test(token))
}

const asciiTechIdRe = /(?:[a-z_][a-z0-9_-]*(?:\.[a-z0-9_-]+)*[+#]*)|\d+(?:\.\d+)?/gi

// Extract exact ASCII technical identifiers & numbers (C++ != C, node.js != node, trailing sentence period excluded).
export function extractAsciiIdentifiers(text: string): string[] {
  const out: string[] = []
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(asciiTechIdRe)) {
    if (m[0]) out.push(m[0])
  }
  return out
}
