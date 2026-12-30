import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { MemoryRecord, type MemoryCategory, type MemoryInlineUpdate, type MemoryTier } from '@aide/contracts'
import { embedLocalBatchSync, type ParsedTokenVector } from './embedder.js'
import { verifyCityEntity, verifyEnNameEntity, verifyZhNameMeta, type EntityVerdict } from './city-gazetteer.js'
import { inferMemoryCategory, numbersMatchEvidence, parseMemoryCategory, syncManualTriggersProvenanceInTx } from './evidence.js'
import { canonicalFactKey, factTokens, negative, normalizeFactText, substantiveFactTokens } from './facts.js'
import { composeEmbeddingText, normalizeTriggers, type openRecall } from './recall.js'

// Only intrinsic single-valued owner identity attributes auto-infer a canonical slot without an explicit topicKey.
// Context-dependent preferences (reply language, reply length, commute mode, work locations, timezones) can coexist
// across situations ("工作时用中文" + "旅行时用英文") and must only supersede when an explicit topicKey or supersedes id matches.
const chinesePermanentCityTarget =
  String.raw`(?!(?:[一二三四五六七八九十百千万两几]+\s*(?:个|套|栋|间|座|处|层|楼|室|号|平|天|周|星期|礼拜|年|月)|(?:这|那|哪|每|某)(?:里|儿|边|个|套|栋|处|座)?|自己|我的?|父母的?|爸妈的?|家里的?|朋友的?|公司的?|学校的?))(?![\u4e00-\u9fff]{1,8}(?:区|县|镇|乡|村|街道|街|路|大道|巷|弄|胡同|园区|小区|社区|院|楼|层|室|栋|房|屋|群|间|馆|店|厅|吧|组|部|司|台|网|圈)(?:定居|常住|常驻|长期生活)?了?[。.\s]*$)(?![\u4e00-\u9fff]{0,8}(?:的|房子|房屋|屋子|住宅|楼房|平房|农村|乡下|胡同|弄堂|巷子|街区|社区))([\u4e00-\u9fff]{2,8}?(?:市)?)`
const residenceCityFrame = new RegExp(
  `^(?:用户的?|我的|本人的?|用户|我|本人)(?:自己|目前|现在|长期|一直|刚|已经|又|以后|今后|上个?月|最近)?(?:(?:(?:常驻(?:城市|地)?|常住(?:城市|地)?)(?:是|为|在|于|更新为|改为|：|:)|常驻(?:在|于)?\\s*|常住(?:在|于)?\\s*|现居(?:在|于)?\\s*|长期生活在\\s*|长期居住(?:在|于)?\\s*|永久居住(?:在|于)?\\s*|长期住在\\s*|永久住在\\s*|一直住在\\s*|定居(?:在|于)?\\s*|搬家(?:到|去|至|回)\\s*)${chinesePermanentCityTarget}(?:定居|常住|常驻|长期生活)?(?:了)?|(?<![现正存所实])在${chinesePermanentCityTarget}(?:定居|常住|常驻|长期生活|长期居住)(?:了)?|搬(?:到|去|至|回)\\s*${chinesePermanentCityTarget}(?:定居|常住|常驻|长期生活)(?:了)?)[。.\s]*$`,
  'u',
)
const cityTargetCache = new Map<string, EntityVerdict>()

export function verifyResidenceCityVerdict(rawTarget: string): EntityVerdict {
  const target = rawTarget.trim()
  const cached = cityTargetCache.get(target)
  if (cached !== undefined) return cached
  const [emb] = embedLocalBatchSync([target])
  const nativeIsPlace = emb?.kind === 'colbert_local' ? Boolean(emb.isPlace) : null
  const result = verifyCityEntity(target, nativeIsPlace)
  if (cityTargetCache.size >= 512) cityTargetCache.clear()
  cityTargetCache.set(target, result)
  return result
}

function isVerifiedGeographicCity(rawTarget: string): boolean {
  // Three-state fail-closed: 'unknown' and 'rejected' never auto-supersede core residence slot.
  return verifyResidenceCityVerdict(rawTarget) === 'verified'
}

const zhEquativeNameFrame = /^(?:我的|用户的?|本人的?)名字(?:是|叫|为)\s*(.+?)[。.\s]*$/u
const enEquativeNameFrame = /^(?:[Mm]y|[Uu]ser(?:'s)?)\s+name\s+is\s+(.+?)[。.\s]*$/u
const zhWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const NAME_META_CONCEPTS =
  '秘密 保密 隐私 昵称 网名 代号 艺名 笔名 英文 中文 汉字 父母 爸妈 爷爷 奶奶 外公 外婆 老师 家人 朋友 自己 本人 起名 取名 改名 来源 意思 含义 随便 普通 常见 好听 难写 生僻 复杂 罕见 奇怪 好记 知道 存在 透露 公开'
let cachedMetaTokens: ParsedTokenVector[] | null = null
const nameTargetCache = new Map<string, boolean>()

function getMetaConceptTokens(): ParsedTokenVector[] {
  if (!cachedMetaTokens) {
    const [emb] = embedLocalBatchSync([NAME_META_CONCEPTS])
    cachedMetaTokens = (emb?.tokens ?? []).filter((tk) => tk.token.length >= 2)
  }
  return cachedMetaTokens
}

function tokenDot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) sum += a[i]! * b[i]!
  return sum
}

function unquoteNameTarget(raw: string): { target: string; quoted: boolean } {
  const trimmed = raw.trim()
  const match = /^[“"「『'](.+)[”"」』']$/u.exec(trimmed)
  return match ? { target: match[1]!.trim(), quoted: true } : { target: trimmed, quoted: false }
}

function isStructuredChinesePersonalName(rawTarget: string): boolean {
  const cached = nameTargetCache.get(rawTarget)
  if (cached !== undefined) return cached
  const { target, quoted } = unquoteNameTarget(rawTarget)
  const decide = (): boolean => {
    if (!/^[\u4e00-\u9fff]{2,6}(?:·[\u4e00-\u9fff]{1,6})?$/u.test(target)) return false
    // Reject Mandarin cleft / nominalized relative / genitive constructions ("是父母取的", "是保密的").
    if (!quoted && target.includes('的')) return false
    // Reject quantifier-classifier descriptions ("单字", "两个字", "复姓") and grammatical negation/existential predicates.
    if (
      /^(?:[一二三四五六七八九十两几单双多]+个?(?:字|汉字|词|音节)|复姓|没有|不是|不知道|不清楚|不存在|不详|暂无|未定)$/u.test(
        target,
      )
    ) {
      return false
    }
    if (/^(?:昵称|网名|假名|真名|代号|艺名|笔名|小名|乳名|全名|姓名|英文名|中文名)$/u.test(target)) {
      return false
    }
    const words = [...zhWordSegmenter.segment(target)].filter((s) => s.isWordLike).map((s) => s.segment)
    if (words.some((w) => /^(?:什么|谁|哪个|哪一个|怎么|啥)$/u.test(w))) return false
    if (/^(?:很|非常|特别|比较|相当|十分)/u.test(target)) return false
    if (words.length >= 2 && /^(?:太|挺|真|好|不|没)$/u.test(words[0]!) && words[1]!.length >= 2) {
      return false
    }
    if (/^(?:父母|爸妈|爸爸|妈妈|爷爷|奶奶|外公|外婆|家人|老师|朋友|自己)/u.test(target)) return false
    const metaTokens = getMetaConceptTokens()
    const nativeTokens = metaTokens.length > 0 ? (embedLocalBatchSync([target])[0]?.tokens ?? null) : null
    return verifyZhNameMeta(target, words, nativeTokens, metaTokens) === 'verified'
  }
  const result = decide()
  if (nameTargetCache.size >= 512) nameTargetCache.clear()
  nameTargetCache.set(rawTarget, result)
  return result
}

function isStructuredLatinPersonalName(rawTarget: string): boolean {
  const { target } = unquoteNameTarget(rawTarget)
  const cached = nameTargetCache.get(`en:${target}`)
  if (cached !== undefined) return cached
  const [emb] = embedLocalBatchSync([target])
  const nativeIsPerson = emb?.kind === 'colbert_local' ? Boolean(emb.isPerson) : null
  const result = verifyEnNameEntity(target, nativeIsPerson) === 'verified'
  if (nameTargetCache.size >= 512) nameTargetCache.clear()
  nameTargetCache.set(`en:${target}`, result)
  return result
}

const slotNames = new Set(['residence_city', 'preferred_name'])

export const conditionalQualifierPattern =
  /(?:的时候|之时|期间|场合|(?:工作|办公|上班|出差|旅行|旅游|周末|平日|工作日|假期|白天|晚上|夜间|晴天|雨天|夏天|冬天|春天|秋天|写代码|编程|聊天|开会|英文|中文)时|(?:如果|要是|若|当|每当|遇到|针对)\S{1,12}时?|\b(?:when|while|during|if)\b)/iu
export const nonCityDwellingPattern =
  /(?:\d+\s*(?:楼|层|室|号楼|栋|单元|弄|平|平米|㎡)|[一二三四五六七八九十百千万两顶底半]+\s*(?:楼|层|室|号楼|栋|单元)|地下室|阁楼|宿舍|寝室|公寓|别墅|平房|出租屋|合租屋|(?:老|新|本|同|隔壁)?小区|校园|校区|园区|院子|大院|老家|家里|父母家|朋友家|隔壁|楼上|楼下|对门|海边|江边|湖边|河边|山里|山上|山脚|村里|乡下|郊区|郊外|市中心|市区|城里|内环|中环|外环|附近|旁边|对面|办公室|工位|公司|总部|分部|分公司|部门|团队|小组|项目组|新址|门店|厂区|车间|实验室|教室|座位|桌位|岗位|职位|(?:搬(?:家)?(?:到|去|至)\s*(?:新的|隔壁|楼上|楼下|对面|这边|那边|这里|那里))|(?:\bmoved\s+to\s+(?:a|an|the|my|our|their|his|her|another|other)\b)|\b(?:floor|story|storey|room|apt|apartment|dorm|dormitory|building|unit|campus|suburb|downtown|office|desk|team|department|org|company|branch|lab|seat|role|position)\b)/iu

const explicitTravelLodgingPattern =
  /旅行|旅游|出游|出差|旅途|度假|酒店|宾馆|民宿|旅馆|旅店|客栈|青旅|短租|暂住|临时|短期|住宿|入住|借宿|旅居|\b(?:hotel|hostel|airbnb|motel|inn|travel(?:ing|ling)?|vacation|holiday|trip|temporar(?:y|ily)|short[- ]term|visiting)\b/iu
const durationStayPattern =
  /(?:住|待|留)\s*(?:几天|几周|几个月|[一二三四五六七八九十两\d]+\s*(?:天|周|星期|礼拜|个?月))|\bfor\s+(?:a\s+few|several|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:days?|weeks?|months?)\b/iu
export const permanentResidenceMarker =
  /(?:常驻|常住|长期生活在|长期居住|永久居住|长期住在|永久住在|一直住在|定居|现居|搬(?:家)?(?:到|去|至|回)|\b(?:moved\s+(?:back\s+)?to|permanently\s+(?:in|based\s+in))\b)/iu
const residenceClauseSplitter = /[,，;；。！？!?\n]+|\s+(?:but|while|although|though)\s+|(?:但是|不过|可是|然而)/iu

function isSingleClausePermanentResidence(clause: string): boolean {
  return (
    permanentResidenceMarker.test(clause) &&
    !explicitTravelLodgingPattern.test(clause) &&
    !durationStayPattern.test(clause)
  )
}

export function isSingleClauseTemporaryStay(clause: string): boolean {
  if (explicitTravelLodgingPattern.test(clause)) return true
  return durationStayPattern.test(clause)
}

export function isTemporaryStayText(text: string): boolean {
  const norm = text.normalize('NFKC')
  const clauses = norm
    .split(residenceClauseSplitter)
    .map((c) => c.trim())
    .filter(Boolean)
  if (!clauses.length) return false
  if (clauses.some(isSingleClausePermanentResidence)) return false
  return clauses.some(isSingleClauseTemporaryStay)
}

export function extractResidenceEvidenceClause(sentence: string, quote: string): string {
  if (!sentence || !quote) return sentence
  const idx = sentence.indexOf(quote)
  if (idx < 0) return sentence
  const subStart =
    Math.max(
      sentence.lastIndexOf(',', idx),
      sentence.lastIndexOf('，', idx),
      sentence.lastIndexOf(';', idx),
      sentence.lastIndexOf('；', idx),
    ) + 1
  let subEnd = sentence.length
  for (const sep of [',', '，', ';', '；']) {
    const pos = sentence.indexOf(sep, idx + quote.length)
    if (pos >= 0 && pos < subEnd) subEnd = pos
  }
  const subclause = sentence.slice(subStart, subEnd).trim()
  if (subStart === 0 || permanentResidenceMarker.test(subclause)) return subclause
  return sentence.slice(0, subEnd).trim()
}

export function normalizeTopicKey(raw?: string | null): string | null {
  if (!raw) return null
  const cleaned = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .slice(0, 120)
  return cleaned || null
}

const residenceKeyAlias = /^(?:slot:)?(?:residence(?:_city|_location|_place)?|home_city|living_city)$/u

export function isResidenceTopicKey(raw?: string | null): boolean {
  const normalized = normalizeTopicKey(raw)
  return normalized !== null && residenceKeyAlias.test(normalized)
}

export function sanitizeRequestedTopicKey(raw?: string | null, text?: string): string | null {
  const normalized = normalizeTopicKey(raw)
  if (!normalized) return null
  if (isResidenceTopicKey(normalized) && text && isTemporaryStayText(text)) return null
  return normalized
}

function explicitSlotKey(rawKey?: string | null, text?: string): string | null {
  const safe = sanitizeRequestedTopicKey(rawKey, text)
  if (!safe) return null
  if (isResidenceTopicKey(safe)) return 'slot:residence_city'
  const bare = safe.startsWith('slot:') ? safe.slice(5) : safe
  return slotNames.has(bare) ? `slot:${bare}` : safe
}

export function canonicalSlotKey(rawKey?: string | null, text?: string): string | null {
  const inferred = text && !isTemporaryStayText(text) ? inferCoreTopicKey(text) : null
  if (inferred) return inferred
  return explicitSlotKey(rawKey, text)
}

export function resolvePersistedTopicKey(requested: string | null, text: string, isCoreOwner: boolean): string | null {
  if (!isCoreOwner) return requested
  const inferred = isTemporaryStayText(text) ? null : inferCoreTopicKey(text)
  if (inferred && (!requested || explicitSlotKey(requested, '') !== inferred)) return inferred
  return requested ?? inferred
}

export function isResidenceMemory(topicKey?: string | null, text?: string): boolean {
  if (isResidenceTopicKey(topicKey)) return true
  return Boolean(text && inferCoreTopicKey(text) === 'slot:residence_city')
}

export function isReservedIdentitySlot(topicKey?: string | null, text?: string): boolean {
  const slot = canonicalSlotKey(topicKey, text)
  return slot === 'slot:residence_city' || slot === 'slot:preferred_name'
}

export function sweepExpiredActiveCoreInTx(db: Database.Database, now: number) {
  db.prepare(
    "UPDATE memories SET status='expired' WHERE status='active' AND tier='core' AND origin='owner' AND validUntil IS NOT NULL AND validUntil<=?",
  ).run(now)
}

export function maxCoreSlotTimelineAt(
  db: Database.Database,
  targetSlot: string | null,
  excludeIds: ReadonlySet<string> = new Set(),
): number {
  if (!targetSlot) return 0
  const rows = db
    .prepare(
      `SELECT id, text, topicKey, status, validFrom, validUntil
       FROM memories
       WHERE tier='core' AND origin='owner' AND scope='global' AND scopeRef IS NULL
         AND status IN ('active','superseded','forgotten','expired')`,
    )
    .all() as { id: string; text: string; topicKey: string | null; status: string; validFrom: number; validUntil: number | null }[]
  let floor = 0
  for (const row of rows) {
    if (excludeIds.has(row.id)) continue
    if (canonicalSlotKey(row.topicKey, row.text) !== targetSlot) continue
    if (row.validFrom > floor) floor = row.validFrom
    // Only closed historical intervals contribute their validUntil; active rows' validUntil is a future expiry deadline.
    if (row.status !== 'active' && row.validUntil !== null && row.validUntil > floor) floor = row.validUntil
  }
  return floor
}

function slotCandidate(text: string) {
  const normalized = text
    .normalize('NFKC')
    .trim()
    .replace(/^(?:请)?(?:帮我)?记住[,:，：\s]*/u, '')
  if (conditionalQualifierPattern.test(normalized)) return null
  const city = residenceCityFrame.exec(normalized)
  if (city && !isTemporaryStayText(normalized) && !nonCityDwellingPattern.test(normalized))
    return { kind: 'city', key: 'slot:residence_city', value: (city[1] ?? city[2] ?? city[3])! } as const
  if (/[?？]/u.test(normalized)) return null
  const zh = zhEquativeNameFrame.exec(normalized)
  if (zh) return { kind: 'zhName', key: 'slot:preferred_name', value: zh[1]! } as const
  const en = enEquativeNameFrame.exec(normalized)
  if (en) return { kind: 'enName', key: 'slot:preferred_name', value: en[1]! } as const
  return null
}

// Shortlist before warming embeddings. Only canonicalSlotKey verifies a match.
export function candidateSlotKey(rawKey: string | null | undefined, text: string) {
  return explicitSlotKey(rawKey, text) ?? slotCandidate(text)?.key ?? null
}

export function slotEmbeddingInputs(text: string): string[] {
  const candidate = slotCandidate(text)
  if (!candidate) return []
  if (candidate.kind === 'city') return [candidate.value]
  const { target } = unquoteNameTarget(candidate.value)
  return candidate.kind === 'zhName' && !cachedMetaTokens ? [target, NAME_META_CONCEPTS] : [target]
}

export function inferCoreTopicKey(text: string): string | null {
  const candidate = slotCandidate(text)
  if (!candidate) return null
  const verify = candidate.kind === 'city' ? isVerifiedGeographicCity
    : candidate.kind === 'zhName' ? isStructuredChinesePersonalName : isStructuredLatinPersonalName
  return verify(candidate.value) ? candidate.key : null
}

const clauseSplit = /[，,；;。！？!?\n]+/u

export function factGroundedInQuote(text: string, quote: string, context?: string) {
  const evidence = normalizeFactText(quote)
  const fact = normalizeFactText(text)
  if (!fact || !evidence) return false
  const negText = negative(text)
  const clauses = (context ?? quote).split(clauseSplit).map(c => c.trim()).filter(Boolean)
  const quoteClauses = quote.split(clauseSplit).map(c => c.trim()).filter(Boolean)
  const matched = clauses.filter(c => {
    const nc = normalizeFactText(c)
    return nc && (nc.includes(evidence) || quoteClauses.some(qc => {
      const nqc = normalizeFactText(qc)
      return nqc && (nc.includes(nqc) || nqc.includes(nc))
    }))
  })
  const pool = matched.length ? matched : [quote]
  const slot = inferCoreTopicKey(text)
  const tokens = substantiveFactTokens(text)
  const supports = (clause: string) => {
    if (negative(clause) !== negText) return false
    if (!numbersMatchEvidence(text, clause)) return false
    const norm = normalizeFactText(clause)
    if (slot === 'slot:residence_city') {
      const [entity] = slotEmbeddingInputs(text)
      return !!entity && norm.includes(normalizeFactText(entity)) &&
        (inferCoreTopicKey(clause) === slot || factTokens(clause).has('常驻') || /定居|长期生活/u.test(clause))
    }
    if (slot === 'slot:preferred_name') {
      const [entity] = slotEmbeddingInputs(text)
      return !!entity && norm.includes(normalizeFactText(entity)) &&
        (inferCoreTopicKey(clause) === slot || /名字|叫我|称呼|称为|\bname\b/iu.test(clause))
    }
    if (norm.includes(fact)) return true
    return tokens.filter(token => norm.includes(token)).length >= Math.max(1, Math.ceil(tokens.length / 2))
  }
  if (pool.some(supports)) return true
  return pool.length > 1 && pool.every(c => negative(c) === negText) && supports(pool.join(''))
}

export type MemoryRevokeEvent = {
  kind: 'hard_revoke' | 'soft_supersede' | 'add'
  ids: string[]
  sourceTurn?: string
  global?: boolean
}

export function openSupersession(
  db: Database.Database,
  recall: ReturnType<typeof openRecall>,
  from: (id: string) => typeof MemoryRecord._output | null,
  suppress: (text: string, reason: string, at: number) => void,
  syncMemoryFts: (id: string) => void,
  bumpRevocation: (event?: MemoryRevokeEvent) => void,
  clock: () => number = Date.now,
  recordManualFence?: (id: string, at: number) => void,
) {
  const { resolveImmediateEmbedding, invalidateDocument, enqueueDocument } = recall

  // Only owner/global records may be core. Do not filter by validFrom<=now here so active unique-key rows are never missed under clock skew.
  function matchingCore(text: string, key: string | null, now: number, except = '', evidenceText = text) {
    const rows = db
      .prepare(
        `SELECT * FROM memories m
         WHERE m.tier='core' AND m.origin='owner' AND m.status='active' AND m.scope='global' AND m.scopeRef IS NULL
           AND m.id!=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND NOT EXISTS(SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         ORDER BY m.rowid DESC`,
      )
      .all(except, now)
    const canonical = canonicalFactKey(text)
    const temporaryEvidence = isTemporaryStayText(evidenceText)
    const safeKey = explicitSlotKey(key, evidenceText)
    const rawSlot = inferCoreTopicKey(text)
    const slot = rawSlot === 'slot:residence_city' && temporaryEvidence ? null : rawSlot
    const newCanonical = safeKey ?? slot
    const newReserved =
      !temporaryEvidence && (newCanonical === 'slot:residence_city' || newCanonical === 'slot:preferred_name' || slot === 'slot:residence_city' || slot === 'slot:preferred_name')
        ? (slot ?? newCanonical)
        : null
    return rows.map((row) => MemoryRecord.parse(row)).filter((old) => {
      if (temporaryEvidence && isResidenceMemory(old.topicKey, old.text)) return false
      const oldSlot = canonicalSlotKey(old.topicKey, old.text)
      const oldReserved = oldSlot === 'slot:residence_city' || oldSlot === 'slot:preferred_name' ? oldSlot : null
      if (newReserved !== null && oldReserved !== null) return newReserved === oldReserved
      const oldExplicit = explicitSlotKey(old.topicKey, old.text)
      if (safeKey !== null && oldExplicit !== null) return oldExplicit === newCanonical
      if (oldExplicit !== null && oldExplicit === newCanonical) return true
      if (canonical !== '' && canonical === canonicalFactKey(old.text)) return true
      const candidate = slotCandidate(old.text)?.key ?? null
      return candidate !== null && (candidate === slot || candidate === newCanonical) && candidate === inferCoreTopicKey(old.text)
    })
  }

  function replaceMatches(id: string, text: string, key: string | null, now: number, closeFloor = now) {
    sweepExpiredActiveCoreInTx(db, now)
    const matches = matchingCore(text, key, now, id)
    for (const other of matches) {
      const closeAt = Math.max(other.validFrom, now, closeFloor)
      if (db.prepare("UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?").run(closeAt, id, other.id).changes !== 1)
        throw Error('记忆取代未提交')
      invalidateDocument(other.id)
      if (other.text.trim().toLowerCase() !== text.trim().toLowerCase()) suppress(other.text, 'superseded', closeAt)
    }
    return { primaryId: matches[0]?.id, replacedIds: matches.map(m => m.id) }
  }

  function supersede(id: string, text: string, quote: string, extra: { topicKey?: string; category?: MemoryCategory; triggers?: string[] } = {}) {
    const triggers = extra.triggers ? normalizeTriggers(extra.triggers) : null
    const result = db
      .transaction(() => {
        const old = from(id)
        if (!old || old.status !== 'active') return null
        if (
          old.tier === 'core' &&
          old.origin === 'owner' &&
          isResidenceMemory(old.topicKey, old.text) &&
          (isTemporaryStayText(text) || isTemporaryStayText(quote))
        ) {
          return null
        }
        const now = clock()
        const next = randomUUID()
        const finalTriggers = triggers ?? old.triggers
        const composedNext = composeEmbeddingText(text, finalTriggers)
        const immediateNextEmb = resolveImmediateEmbedding(composedNext, old.tier)
        const safeRequested =
          extra.topicKey !== undefined
            ? sanitizeRequestedTopicKey(extra.topicKey, `${text}\n${quote}`)
            : sanitizeRequestedTopicKey(old.topicKey, `${text}\n${quote}`)
        const nextTopicKey = resolvePersistedTopicKey(safeRequested, text, old.tier === 'core' && old.origin === 'owner')

        const slotFloor =
          old.tier === 'core' && old.origin === 'owner'
            ? maxCoreSlotTimelineAt(db, canonicalSlotKey(nextTopicKey, text))
            : 0
        const closeOldAt = Math.max(old.validFrom, now, slotFloor)
        if (db.prepare(
          "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=? AND status!='forgotten'",
        ).run(closeOldAt, next, id).changes !== 1) throw Error('记忆取代未提交')
        invalidateDocument(id)
        if (old.text.trim().toLowerCase() !== text.trim().toLowerCase()) {
          suppress(old.text, 'superseded', closeOldAt)
        }

        const matched = old.tier === 'core' && old.origin === 'owner' ? replaceMatches(next, text, nextTopicKey, now, closeOldAt) : { primaryId: undefined, replacedIds: [] }

        const nextCategory = parseMemoryCategory(extra.category) ?? (old.category !== 'other' ? old.category : inferMemoryCategory(text, nextTopicKey))
        if (db.prepare(
          `INSERT INTO memories(
          id,scope,scopeRef,tier,origin,topicKey,supersededBy,importance,triggers,
          text,quote,source,status,supersedes,validFrom,validUntil,expiresAt,
          created,embedding,embeddingModel,category,memoryKind
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          next,
          old.scope,
          old.scopeRef,
          old.tier,
          old.origin === 'owner' ? 'owner' : old.origin,
          nextTopicKey,
          null,
          old.importance,
          JSON.stringify(finalTriggers),
          text,
          quote,
          'user',
          'active',
          id,
          closeOldAt,
          old.expiresAt,
          old.expiresAt,
          now,
          immediateNextEmb.blob,
          immediateNextEmb.modelKey,
          nextCategory,
          old.memoryKind,
        ).changes !== 1) throw Error('记忆写入未提交')
        syncMemoryFts(next)
        return { item: from(next), replacedIds: [id, ...matched.replacedIds] }
      })
      .immediate()
    if (result?.item) enqueueDocument(result.item.id)
    if (result?.item?.tier === 'core') bumpRevocation({ kind: 'hard_revoke', ids: result.replacedIds, global: true })
    return result?.item ?? null
  }

  function updateInline(id: string, input: typeof MemoryInlineUpdate._output) {
    const updated = db
      .transaction(() => {
        const current = from(id)
        if (!current || current.status !== 'active') return null
        const now = clock()
        const nextText = input.text.trim()
        const nextTriggers = input.triggers ? normalizeTriggers(input.triggers) : current.triggers
        const nextImportance =
          input.importance !== undefined ? Math.min(10, Math.max(1, Math.round(input.importance))) : current.importance
        const nextExpiresAt = input.validUntil !== undefined ? input.validUntil : current.expiresAt
        const nextTier: MemoryTier =
          current.origin !== 'owner' || current.scope !== 'global' || nextExpiresAt !== null ? 'episodic' : current.tier
        const requestedKey =
          input.topicKey !== undefined
            ? sanitizeRequestedTopicKey(input.topicKey, nextText)
            : sanitizeRequestedTopicKey(current.topicKey, nextText)
        const nextTopicKey = resolvePersistedTopicKey(requestedKey, nextText, nextTier === 'core' && current.origin === 'owner')

        const textChanged = nextText !== current.text
        if (textChanged && current.text.trim().toLowerCase() !== nextText.trim().toLowerCase()) {
          suppress(current.text, 'superseded', now)
        }
        const keyChanged = nextTopicKey !== current.topicKey
        const slotFloor =
          nextTier === 'core' && current.origin === 'owner'
            ? maxCoreSlotTimelineAt(db, canonicalSlotKey(nextTopicKey, nextText), new Set([id]))
            : 0
        const nextValidFrom = textChanged || keyChanged ? Math.max(now, current.validFrom, slotFloor) : Math.max(current.validFrom, slotFloor)
        const matched = nextTier === 'core' ? replaceMatches(id, nextText, nextTopicKey, now, nextValidFrom) : { primaryId: undefined, replacedIds: [] }
        const supersededPriorId = matched.primaryId ?? current.supersedes
        const composedInline = composeEmbeddingText(nextText, nextTriggers)
        const immediateInlineEmb = resolveImmediateEmbedding(composedInline, nextTier)
        const nextSourceTurn = textChanged ? null : current.sourceTurn
        const nextQuote = textChanged || (current.sourceTurn === null && current.quote === current.text) ? nextText : current.quote

        const nextCategory = parseMemoryCategory(input.category) ?? (current.category !== 'other' && !textChanged ? current.category : inferMemoryCategory(nextText, nextTopicKey))
        if (db.prepare(
          `UPDATE memories
         SET text = ?, quote = ?, sourceTurn = ?, validFrom = ?, tier = ?, topicKey = ?, supersedes = ?, importance = ?, triggers = ?,
             validUntil = ?, expiresAt = ?, embedding = ?, embeddingModel = ?, category = ?, contentRevision = contentRevision + 1
         WHERE id = ? AND status = 'active'`,
        ).run(
          nextText,
          nextQuote,
          nextSourceTurn,
          nextValidFrom,
          nextTier,
          nextTopicKey,
          supersededPriorId,
          nextImportance,
          JSON.stringify(nextTriggers),
          nextExpiresAt,
          nextExpiresAt,
          immediateInlineEmb.blob,
          immediateInlineEmb.modelKey,
          nextCategory,
          id,
        ).changes !== 1) throw Error('记忆更新未提交')
        if (input.triggers !== undefined) {
          const newRev = Number(db.prepare('SELECT contentRevision FROM memories WHERE id=?').pluck().get(id) ?? 1)
          syncManualTriggersProvenanceInTx(db, id, newRev, nextTriggers, now)
        }
        recordManualFence?.(id, now)
        syncMemoryFts(id)
        return { item: from(id), wasCore: current.tier === 'core', affectedIds: [id, ...matched.replacedIds] }
      })
      .immediate()
    if (updated) enqueueDocument(id)
    if (updated?.wasCore) bumpRevocation({ kind: 'hard_revoke', ids: updated.affectedIds, global: true })
    return updated?.item ?? null
  }

  function promote(id: string, input: { topicKey?: string; category?: MemoryCategory; text?: string } = {}) {
    const promoted = db
      .transaction(() => {
        const current = from(id)
        if (!current || current.status !== 'active') return null
        const now = clock()
        const nextText = input.text?.trim() || current.text
        const safeRequested =
          input.topicKey !== undefined
            ? sanitizeRequestedTopicKey(input.topicKey, nextText)
            : sanitizeRequestedTopicKey(current.topicKey, nextText)
        const nextTopicKey = resolvePersistedTopicKey(safeRequested, nextText, true)

        const textChanged = nextText !== current.text
        const nextSourceTurn = textChanged ? null : current.sourceTurn
        const slotFloor = maxCoreSlotTimelineAt(db, canonicalSlotKey(nextTopicKey, nextText), new Set([id]))
        const nextValidFrom = Math.max(now, current.validFrom, slotFloor)
        const matched = replaceMatches(id, nextText, nextTopicKey, now, nextValidFrom)
        const supersededPriorId = matched.primaryId ?? current.supersedes
        const composedPromoted = composeEmbeddingText(nextText, current.triggers)
        const immediatePromotedEmb = resolveImmediateEmbedding(composedPromoted, 'core')

        const nextCategory = parseMemoryCategory(input.category) ?? (current.category !== 'other' && !textChanged ? current.category : inferMemoryCategory(nextText, nextTopicKey))
        if (db.prepare(
          `UPDATE memories
         SET scope = 'global', scopeRef = NULL, tier = 'core', origin = 'owner',
             source = 'user', sourceTurn = ?, validFrom = ?, topicKey = ?, text = ?, supersedes = ?,
             validUntil = NULL, expiresAt = NULL, category = ?, memoryKind = 'durable',
             embedding = ?, embeddingModel = ?, contentRevision = contentRevision + 1
         WHERE id = ? AND status = 'active'`,
        ).run(
          nextSourceTurn,
          nextValidFrom,
          nextTopicKey,
          nextText,
          supersededPriorId,
          nextCategory,
          immediatePromotedEmb.blob,
          immediatePromotedEmb.modelKey,
          id,
        ).changes !== 1) throw Error('记忆提升未提交')
        recordManualFence?.(id, now)
        syncMemoryFts(id)
        return { item: from(id), affectedIds: [id, ...matched.replacedIds] }
      })
      .immediate()
    if (promoted?.item) {
      enqueueDocument(id)
      bumpRevocation({ kind: 'hard_revoke', ids: promoted.affectedIds, global: true })
    }
    return promoted?.item ?? null
  }

  return { supersede, updateInline, promote, matchingCore }
}
