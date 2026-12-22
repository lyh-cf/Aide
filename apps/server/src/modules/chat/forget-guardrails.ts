import {
  canonicalSlotKey,
  embedLocalBatchSync,
  embedLocalTextSync,
  inferCoreTopicKey,
  isResidenceMemory,
  isTemporaryStayText,
  keywordFeatures,
  normalizeTopicKey,
  type ParsedEmbedding,
} from '../memory/index.js'

type TokenVec = ParsedEmbedding['tokens'][number]

export type MemoryTarget = { id: string; text: string; quote: string; topicKey: string | null; status: string }
export type ProposedMemory = { text: string; quote?: string; replaces?: string | null; topic_key?: string | null }

const words = new Intl.Segmenter('zh', { granularity: 'word' })
const ownerWords =
  /^(?:用户|我|我的|本人|的|请|记住|把|是|为|在|了|更新|目前|现在|已经|特别|确实|真的|my|i|user|the|please|remember|really|very)$/iu
const genericTopicRelationToken =
  /^(?:喜欢|喜爱|偏好|倾向|习惯|希望|想要|需要|只|或|和|与|及|\b(?:like|likes|prefer|prefers|only|or|and)\b)$/iu
const cjkIdeograph = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u

function foldDiacritics(value: string): string {
  return value.normalize('NFD').replace(/\p{M}+/gu, '')
}

function normalizeResidenceVerb(value: string) {
  return value.replace(/常驻(?:城市|地)?|常住(?:城市|地)?|现居|居住|定居|搬(?:家)?到|住在/gu, '住')
}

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

const multilingualMetaFiller =
  /(?<![\p{L}\p{N}])(?:my|the|this|that|memory|memories|preference|preferences|record|records|about|please|forget|delete|remove|clear|erase|drop|mi|mis|tu|tus|su|sus|el|la|los|las|lo|un|una|unos|unas|por|para|con|sobre|acerca|del|de|al|favor|preferencia|preferencias|recuerdo|recuerdos|memoria|memorias|dato|datos|gusto|gustos|ma|mon|mes|ta|ton|tes|sa|son|ses|le|les|du|des|au|aux|pour|sur|souvenir|souvenirs|meine|mein|meinen|meiner|meinem|deine|dein|der|die|das|den|dem|ein|eine|einen|fur|uber|vorliebe|erinnerung|bitte|minha|meu|meus|minhas|sua|seu|uma|pelo|pela|lembranca|mia|mio|miei|mie|il|gli|della|dello|delle|degli|preferenza|ricordo|мое|мою|мой|мои|моих|память|воспоминание|предпочтение|о|об|про|пожалуйста)(?![\p{L}\p{N}])/giu

function cleanTargetPhrase(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(
      /我的?|用户的?|本人的?|这条|那条|这个|那个|上述|刚才|之前|所有|有关|关于|相关|记忆库?|记住|记录|信息|偏好|喜欢|习惯|个人资料|画像|内容|事情/gu,
      ' ',
    )
    .replace(/(?:の|に関する|についての)?(?:記憶|記録|情報|好み|設定)?(?:を|は|が|も|から)(?=\s|$)/gu, ' ')
    .replace(/(?:에\s*대한|관련)?\s*(?:기억|기록|정보|취향)(?:을|를|은|는|이|가|도)?(?=\s|$)/gu, ' ')
    .replace(/(?<=[가-힣])(?:을|를|은|는)(?=\s|$)/gu, ' ')
    .replace(multilingualMetaFiller, ' ')
    .replace(
      /(?<![\p{L}\p{N}])(?:préférence|préférences|mémoire|mémoires|für|über|lembrança|preferência|моё)(?![\p{L}\p{N}])/giu,
      ' ',
    )
}

function targetTokens(value: string) {
  return keywordFeatures(cleanTargetPhrase(value))
}

function specificTargetWords(value: string) {
  const tokens: string[] = []
  for (const { segment, isWordLike } of words.segment(cleanTargetPhrase(value))) {
    if (isWordLike && !ownerWords.test(segment)) tokens.push(segment)
  }
  return tokens
}

function phoneticNormalize(rawLatin: string): string {
  return foldDiacritics(rawLatin)
    .toLowerCase()
    .replace(/[^a-z]/g, '')
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/qu/g, 'kw')
    .replace(/ch/g, 'c')
    .replace(/sh/g, 's')
    .replace(/zh/g, 'z')
    .replace(/c(?=[aou]|$)/g, 'k')
    .replace(/c(?=[ei])/g, 's')
    .replace(/ei/g, 'e')
    .replace(/eo/g, 'o')
    .replace(/ou/g, 'o')
    .replace(/([a-z])\1+/g, '$1')
}

function editDistance(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
      prev = temp
    }
  }
  return dp[n]!
}

const phoneticCache = new Map<string, string[]>()
const nonLatinScript = /[^\u0000-\u024f\u1e00-\u1eff\s\p{P}\p{N}]/u

function latinToPhoneticCandidates(latin: string): string[] {
  if (!latin) return []
  const rawParts = latin.split(/[^a-z]+/).filter(Boolean)
  const candidates = new Set<string>()
  for (let i = 0; i < rawParts.length; i++) {
    const one = phoneticNormalize(rawParts[i]!)
    if (one.length >= 4) candidates.add(one)
    if (i + 1 < rawParts.length) {
      const two = phoneticNormalize(rawParts[i]! + rawParts[i + 1]!)
      if (two.length >= 4) candidates.add(two)
    }
    if (i + 2 < rawParts.length) {
      const three = phoneticNormalize(rawParts[i]! + rawParts[i + 1]! + rawParts[i + 2]!)
      if (three.length >= 4) candidates.add(three)
    }
  }
  return [...candidates]
}

function warmPhoneticBatch(texts: readonly string[]) {
  const uncachedNonLatin = [...new Set(texts.map((t) => t.trim()).filter((t) => t && !phoneticCache.has(t) && nonLatinScript.test(t)))]
  if (!uncachedNonLatin.length) return
  const embeddings = embedLocalBatchSync(uncachedNonLatin)
  for (let i = 0; i < uncachedNonLatin.length; i++) {
    const key = uncachedNonLatin[i]!
    const latin = (embeddings[i]?.latin ?? foldDiacritics(key).toLowerCase()).trim()
    if (phoneticCache.size >= 512) phoneticCache.clear()
    phoneticCache.set(key, latinToPhoneticCandidates(latin))
  }
}

function extractPhoneticCandidates(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  const hit = phoneticCache.get(trimmed)
  if (hit) return hit
  const latin = nonLatinScript.test(trimmed)
    ? (embedLocalTextSync(trimmed).latin ?? foldDiacritics(trimmed).toLowerCase()).trim()
    : foldDiacritics(trimmed).toLowerCase().trim()
  const result = latinToPhoneticCandidates(latin)
  if (phoneticCache.size >= 512) phoneticCache.clear()
  phoneticCache.set(trimmed, result)
  return result
}

function crossScriptCognateScore(reqWords: readonly string[], item: MemoryTarget): number {
  const rawItemText = `${item.text} ${item.quote}`
  const reqHasCjk = reqWords.some((w) => cjkIdeograph.test(w))
  const itemHasCjk = cjkIdeograph.test(rawItemText)
  // Only bridge when request and memory differ in script (e.g. Spanish/Japanese/Korean/Russian vs Chinese/English).
  if (reqHasCjk && itemHasCjk) return 0
  const itemPhonetic = extractPhoneticCandidates(rawItemText)
  if (!itemPhonetic.length) return 0
  let total = 0
  for (const rw of reqWords) {
    const reqCandidates = extractPhoneticCandidates(rw)
    if (!reqCandidates.length) return 0
    let bestSim = 0
    for (const rc of reqCandidates) {
      for (const ic of itemPhonetic) {
        if (rc[0] !== ic[0]) continue
        const maxLen = Math.max(rc.length, ic.length)
        if (Math.abs(rc.length - ic.length) > 2) continue
        const sim = 1 - editDistance(rc, ic) / maxLen
        if (sim > bestSim) bestSim = sim
      }
    }
    if (bestSim < 0.72) return 0
    total += Math.round(bestSim * 4)
  }
  const itemCleanChars = Math.max(1, cleanTargetPhrase(item.text).replace(/[^\p{L}\p{N}]+/gu, '').length)
  const specificityBonus = Math.round(100 / (itemCleanChars + 1))
  return total * 100 + specificityBonus
}

export function targetMatchScore(request: string, item: MemoryTarget): number {
  const rawCombined = `${item.text} ${item.quote} ${item.topicKey ?? ''}`
  const haystack = normalizeResidenceVerb(rawCombined.normalize('NFKC').toLowerCase())
  const foldedHaystack = foldDiacritics(haystack)
  const normalizedReq = normalizeResidenceVerb(request)
  const reqWords = specificTargetWords(normalizedReq)
  if (!reqWords.length) return 0
  const itemWords = factTokens(normalizeResidenceVerb(rawCombined))
  const foldedItemWords = new Set([...itemWords].map(foldDiacritics))
  const lexicalMatched = reqWords.every((w) => {
    const fw = foldDiacritics(w)
    return w.length === 1
      ? itemWords.has(w)
      : itemWords.has(w) || haystack.includes(w) || (fw.length >= 3 && (foldedItemWords.has(fw) || foldedHaystack.includes(fw)))
  })
  if (lexicalMatched) {
    let wordHits = 0
    for (const w of reqWords) {
      const fw = foldDiacritics(w)
      if (itemWords.has(w) || foldedItemWords.has(fw)) wordHits += w.length >= 2 ? 3 : 2
      else wordHits += 1
    }
    const reqFeats = targetTokens(normalizedReq)
    const targetFeats = targetTokens(haystack)
    let featHits = 0
    for (const token of reqFeats) {
      if (token.length >= 2 && targetFeats.has(token)) featHits += 1
    }
    return wordHits + featHits
  }
  return crossScriptCognateScore(reqWords, item)
}

export function namesTarget(request: string, item: MemoryTarget, peers?: readonly MemoryTarget[]) {
  if (peers && peers.length > 1) {
    const reqWords = specificTargetWords(normalizeResidenceVerb(request))
    if (reqWords.length > 0 && !reqWords.some((w) => cjkIdeograph.test(w))) {
      warmPhoneticBatch([...reqWords, ...peers.map((p) => `${p.text} ${p.quote}`)])
    }
  }
  const score = targetMatchScore(request, item)
  if (score <= 0) return false
  if (!peers || peers.length <= 1) return true
  return peers.every((other) => other.id === item.id || score > targetMatchScore(request, other))
}

const multilingualForgetVerbs =
  String.raw`(?<![\p{L}\p{N}])(?:forget|delete|remove|clear|erase|drop|discard|purge|wipe|omit|cancel|scrub|scratch|get\s+rid\s+of|do\s+away\s+with|olv[ií]da(?:r|lo|la|los|las)?|olvide(?:n|s)?|b[oó]rra(?:r|lo|la|los|las)?|elim[ií]na(?:r|lo|la|los|las)?|suprim(?:e|a|ir)|esqueç(?:a|am)|esquec(?:e|er)|apag(?:a|ue|ar)|exclu(?:a|ir)|dimentic(?:a|are|alo|ala)|cancell(?:a|are|alo|ala)|rimuov(?:i|ere)|oublie(?:r|z|-le|-la|-les)?|supprime(?:r|z|-le|-la|-les)?|efface(?:r|z|-le|-la|-les)?|vergiss|vergessen|lösch(?:e|en)?|entfern(?:e|en)?|забудь(?:те)?|удали(?:те|ть)?|сотри(?:те)?)(?![\p{L}\p{N}])|(?:忘れ(?:て(?:ください|おいて|くれ)?|ちゃって|る|ろ)|削除(?:して(?:ください|おいて|くれ)?|する)|消去(?:して|する)|消し(?:て(?:ください|おいて|くれ)?|ろ))|(?:잊어(?:\s*줘|\s*주세요|버려)?|삭제(?:\s*해(?:\s*줘|\s*주세요)?|하(?:세요|라))|지워(?:\s*줘|\s*주세요|버려)?)`

const productiveZhDisposalVerb =
  String.raw`(?:忘记|遗忘|删除|剔除|清除|清理|抹除|抹去|擦除|撤销|划掉|废除|移除|去掉|去除|拿掉|拿走|丢掉|丢弃|抛弃|作废|取消)(?:一下|一下子|掉|了|吧)?|(?:忘|删|撤|划|除|弃)(?:一下|一下子|掉|了|去|除|吧)|(?:清|抹|擦)(?:一下|一下子|掉|了|去|除|空|光|干净|吧)|(?:不要|不用|算)了`

export const forgetVerbPattern = new RegExp(`(?:${productiveZhDisposalVerb}|${multilingualForgetVerbs})`, 'giu')
export const stopRememberingPattern =
  /(?:不要|不用|不必|无需|不需要|不再|别|不想让你?)\s*再?\s*(?:记住?|记着|保留|留着|保存|记录|存着?)|\b(?:stop|don't|do\s+not|no\s+longer)\s+(?:remember(?:ing)?|keep(?:ing)?|stor(?:e|ing)|sav(?:e|ing))\b/giu
export const negatedForgetPattern =
  /(?:不要|不用|不必|无需|不需要|别|禁止|切勿|不能|不可|不想让你?)(?!\s*再?\s*(?:记住?|记着|保留|留着|保存|记录|存着?))[^,，;；]*?(?:忘记|忘掉|忘了|忘一下|遗忘|删除|删掉|删去|删了|删一下|剔除|清除|清掉|清空|清了|清一下|抹掉|抹去|抹除|抹了|抹一下|擦除|擦掉|擦了|撤掉|撤销|撤了|划掉|废除|移除|去掉|拿掉|拿走|丢掉|作废|取消)|^(?:请你?|帮我|麻烦你?)?\s*(?:不要|不用|别|禁止|切勿)\s*(?:把|将)|\b(?:don't|do\s+not|never)\b(?!\s+(?:remember(?:ing)?|keep(?:ing)?|stor(?:e|ing)|sav(?:e|ing)))[^,;]*?\b(?:forget|delete|remove|clear|erase|drop|discard|purge|wipe|omit|cancel|scrub|scratch|get\s+rid\s+of)\b|(?<![\p{L}\p{N}])(?:no\s+(?:olvides|olvide|borres|elimines)|n[’']oublie(?:z)?\s+pas|ne\s+(?:supprime(?:z)?|efface(?:z)?)\s+pas|vergiss\s+nicht|nicht\s+(?:vergessen|löschen)|não\s+(?:esqueça|apague)|non\s+(?:dimenticare|cancellare)|не\s+(?:забывай(?:те)?|удаляй(?:те)?))(?![\p{L}\p{N}])|(?:忘れないで|削除しないで|消さないで)|(?:잊지\s*마|삭제하지\s*마|지우지\s*마)/iu
export const retainOrReplaceBlocker =
  /(?:保留|留着|留下|维持|保持|记住|记下|保存|改成|改为|换成|更新为?|修改为|更正为|置顶|收藏|发给|告诉|展示|显示|列出|导出|\b(?:keep|retain|save|preserve|remember|pin|star|bookmark|change\s+to|replace\s+with|update|show|send|export|guarda|recuerda|souviens|merke)\b)/iu
export const forgetCarryBlocker =
  /(?:保留|留着|留下|维持|保持|记住|记下|保存|改成|改为|换成|更新|喜欢|喜爱|讨厌|常住|常驻|住在|现居|定居|\b(?:keep|retain|save|preserve|remember|update|change|replace|like|prefer|live)\b)/iu

const DISPOSAL_CONCEPTS =
  '删除 删掉 遗忘 忘记 清除 抹除 剔除 撤销 作废 取消 移除 丢弃 擦除 forget delete remove erase clear discard purge wipe omit'
let cachedDisposalTokens: TokenVec[] | null = null

function getDisposalConceptTokens(): TokenVec[] {
  if (!cachedDisposalTokens) {
    const [emb] = embedLocalBatchSync([DISPOSAL_CONCEPTS])
    cachedDisposalTokens = (emb?.tokens ?? []).filter((tk) => tk.token.length >= 2)
  }
  return cachedDisposalTokens
}

function tokenDot(a: Float32Array, b: Float32Array): number {
  let s = 0
  for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i]! * b[i]!
  return s
}

export function extractSemanticDisposalResidue(subclause: string, item: MemoryTarget): string | null {
  const itemText = `${item.text} ${item.quote}`.normalize('NFKC').toLowerCase()
  const itemFeats = targetTokens(itemText)
  const clauseFeats = targetTokens(subclause)
  let sharedTargetCue = false
  for (const tok of clauseFeats) {
    if (tok.length >= 2 && itemFeats.has(tok)) {
      sharedTargetCue = true
      break
    }
  }
  if (!sharedTargetCue && cjkIdeograph.test(itemText) === cjkIdeograph.test(subclause)) return null
  const emb = embedLocalTextSync(subclause)
  if (!emb.tokens.length) return null
  const disposalTokens = getDisposalConceptTokens()
  if (!disposalTokens.length) return null
  const matchedVerbs: string[] = []
  for (const tk of emb.tokens) {
    if (tk.token.length < 2) continue
    if (itemText.includes(tk.token)) continue
    for (const dt of disposalTokens) {
      if (tk.lang === dt.lang && tokenDot(tk.vec, dt.vec) >= 0.72) {
        matchedVerbs.push(tk.token)
        break
      }
    }
  }
  if (!matchedVerbs.length) return null
  let stripped = subclause
  for (const verb of matchedVerbs) {
    stripped = stripped.replaceAll(verb, ' ')
  }
  return stripForgetFraming(stripped)
}

export function stripForgetFraming(subclause: string): string {
  return subclause
    .replace(stopRememberingPattern, ' ')
    .replace(forgetVerbPattern, ' ')
    .replace(/从\s*(?:我的?|用户的?|本人的?|个人)?\s*(?:记忆库?|记录|档案|个人资料|资料库?|画像)\s*(?:里面|里头|之中|当中|里|中)?/giu, ' ')
    .replace(/(?<=住)\s*在?(?:哪里|哪儿|哪个城市|哪)(?=$|[\s，,。！!？?])/gu, ' ')
    .replace(/(?<=叫)\s*什么(?:名字)?(?=$|[\s，,。！!？?])/gu, ' ')
    .replace(
      /^(?:\s*(?:请你?|帮我|麻烦你?|劳驾|我想让你?|我希望你?|希望你?|让你?|能不能|可以|替我|彻底|完全|永久|直接|马上|立即|现在|以后|把|将|\b(?:i\s+want\s+you\s+to|i'd\s+like\s+you\s+to|i\s+hope\s+you(?:\s+can|\s+will)?|could\s+you|can\s+you|would\s+you|help\s+me|please|por\s+favor|s'il\s+(?:te|vous)\s+pla[îi]t|bitte|completely|permanently|now)\b))+|\s*(?:吧|呀|啊|啦|了)[。！!.\s]*$/giu,
      ' ',
    )
    .replace(/(?:^|\s)(?:把|将)(?=\s|我的?|用户的?|本人的?|[“"‘'「『])/gu, ' ')
    .replace(/\b(?:where\s+i\s+live|what\s+my\s+name\s+is|from\s+(?:my\s+)?memories|in\s+(?:my\s+)?memory)\b/giu, (m) =>
      /live/i.test(m) ? ' live ' : /name/i.test(m) ? ' name ' : ' ',
    )
}

const coordConjunctionSegment = /^(?:、|&|and|以及|还有|和|与|及|跟)$/iu
const disjunctiveAlternative = /\bor\b|或者|或是|还是|(?<!或)或(?![者是许])/iu

export function splitCoordinatedTargets(targetPhrase: string): string[] {
  const parts: string[] = []
  let current = ''
  for (const { segment } of words.segment(targetPhrase)) {
    if (coordConjunctionSegment.test(segment.trim())) {
      if (current.trim()) parts.push(current.trim())
      current = ''
    } else current += segment
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

export function matchesForgetTargetPhrase(
  targetPhrase: string,
  item: MemoryTarget,
  activePeers?: readonly MemoryTarget[],
): boolean {
  if (disjunctiveAlternative.test(targetPhrase) && activePeers && activePeers.length > 1) {
    const parts = targetPhrase.split(/\bor\b|或者|或是|还是|或/iu).map((s) => s.trim()).filter(Boolean)
    if (activePeers.filter((peer) => parts.some((alt) => namesTarget(alt, peer, activePeers))).length > 1) return false
  }
  if (namesTarget(targetPhrase, item, activePeers)) return true
  const coordParts = splitCoordinatedTargets(targetPhrase)
  return coordParts.length > 1 && coordParts.some((part) => namesTarget(part, item, activePeers))
}

function sharesSubstantiveTopic(quote: string, item: MemoryTarget): boolean {
  const quoteTokens = factTokens(quote)
  const itemTokens = factTokens(`${item.text} ${item.quote}`)
  for (const tok of quoteTokens) {
    if (tok.length >= 2 && !genericTopicRelationToken.test(tok) && itemTokens.has(tok)) return true
  }
  return false
}

export function areMemoryTargetsCompatible(
  input: ProposedMemory, list: () => MemoryTarget[], options: { allowSharedTopic?: boolean } = {},
): boolean {
  const { text, quote, replaces } = input
  if (!quote) return false
  const key = normalizeTopicKey(input.topic_key)
  if (!key && !replaces) return true
  const canonicalKey = canonicalSlotKey(key, text)
  const slot = inferCoreTopicKey(text)
  const targets = list().filter(
    (m) =>
      m.status === 'active' &&
      (m.id === replaces || (canonicalKey !== null && canonicalSlotKey(m.topicKey, m.text) === canonicalKey)),
  )
  return targets.every((m) => {
    const targetSlot = canonicalSlotKey(m.topicKey, m.text)
    if ((targetSlot === 'slot:residence_city' || isResidenceMemory(m.topicKey, m.text)) && isTemporaryStayText(text))
      return false
    return (slot !== null && slot === targetSlot) || namesTarget(quote, m) ||
      (options.allowSharedTopic === true && sharesSubstantiveTopic(quote, m))
  })
}
