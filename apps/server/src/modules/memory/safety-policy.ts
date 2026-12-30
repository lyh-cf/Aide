import type Database from 'better-sqlite3'
import { normalizeFactText } from './facts.js'

export type SafetyConflictRef = {
  id: string
  text: string
  topicKey: string | null
  contentRevision: number
}

export type MemoryRevisionRef = {
  id: string
  contentRevision: number
}

const safetyKeyRe =
  /(?:allerg(?:y|ies|en|ens)|medical|dietary_(?:taboo|restriction)|food_allergy|taboo|contraindicat|intoleran|anaphylax|medication|health_safety)/iu

const safetyDomainKeywordRe =
  /(?:过敏|忌口|不忌|禁忌|禁食|禁吃|忌食|饮食限制|没有限制|无限制|饮食自由|不能吃|不可吃|不能碰|不可碰|严禁吃|禁止吃|什么都可以吃|什么都能吃|都可以吃|都能吃|随便吃|什么都吃|任何食物|所有食物|不耐受|休克|中毒|致敏|呼吸困难|喘不上气|气短|胸闷|喉咙紧|喉咙肿|窒息|喉头水肿|水肿|皮疹|发疹|起疹|荨麻疹|红肿|发肿|发痒|呕吐|腹泻|昏迷|晕倒|急救|肾上腺素|医嘱|处方|服药|用药|吃药|降压药|禁用|\ballerg(?:y|ies|ic|ens?)\b|\btaboo\b|\bcontraindicat|\bintoleran|\banaphylax|\bhives\b|\bepipen\b|\bmedication\b|\bmedical\b|\bdietary\s+restrictions?\b|\bno\s+food\s+restrictions?\b|\b(?:cannot|can't|must\s+not)\s+eat\b|\bcan\s+eat\s+(?:anything|everything)\b|\bshortness\s+of\s+breath\b|\bbreathing\s+difficulty\b)/iu

const multiCharNoiseRe =
  /(?:过敏反应|过敏|忌口|禁忌|禁食|禁吃|忌食|不耐受|休克|中毒|致敏|呼吸困难|喘不上气|气短|胸闷|喉咙紧|喉咙肿|窒息|喉头水肿|水肿|皮疹|发疹|起疹|荨麻疹|红肿|发肿|发痒|呕吐|腹泻|昏迷|晕倒|急救|肾上腺素|医嘱|处方|服药|用药|吃药|禁用|脱敏|严重|轻度|重度|高度|极度|轻微|有点|非常|特别|极其|完全|彻底|平时|日常|一直|现在|目前|如今|以前|以后|今后|每天|每日|没有|可以|不能|不可|不要|不得|严禁|禁止|避开|避免|远离|不吃|没事|没问题|安全|任何|所有|全部|东西|反应|食物|食品|饮食|菜品|但是|可是|然而|所以|因此|以及|并且|而且|同时|另外|还有|只能|仅能|不再|解除|恢复|允许|放心|随便|正常|自由)/giu

const particleSplitRe =
  /[\s\p{P}\p{S}]+|[我对有的了会是在很太都也还又再并且而和与及或但却只仅不没能要吃喝碰用到给把被让从向往就才已仍这那它他她点时分秒天日周月年次粒片颗]+/gu

const enStopwordRe =
  /^(?:i|my|me|am|is|are|was|were|to|of|in|on|at|for|and|or|but|with|not|no|longer|any|all|now|can|cannot|safely|eat|eating|drink|avoid|food|anything|everything|allergic|allergy|allergies|allergen|intolerant|intolerance|taboo|severe|severely|mild|mildly|reaction|reactions|anaphylaxis|medical|medication|medicine|take|taking|drug|drugs|have|has|had|do|does|did|don't|can't)$/i

/**
 * Conservative fail-closed safety-domain detector (zero natural-language clearance exemption).
 * Shared identically by core pinning, background hard-blocking, and foreground DeferredCallCard escalation.
 */
export function isSafetyConstraint(text: string, topicKey?: string | null): boolean {
  if (topicKey && safetyKeyRe.test(topicKey)) return true
  return safetyDomainKeywordRe.test(text)
}

function extractSafetyContentTokens(text: string): string[] {
  const cleaned = text.normalize('NFKC').toLowerCase().replace(multiCharNoiseRe, ' ')
  const tokens: string[] = []
  for (const part of cleaned.split(particleSplitRe)) {
    const t = part.trim()
    if (!t || /^\d+(?:\.\d+)?$/.test(t) || enStopwordRe.test(t)) continue
    if (/^[a-z0-9_+#.-]+$/.test(t) && t.length < 2) continue
    tokens.push(t)
  }
  return [...new Set(tokens)]
}

/**
 * Fail-closed safety conflict detection (zero NLP clearance/substance exemption):
 * 1) If `text` itself belongs to the safety/allergy/medical domain and ANY active safety core exists,
 *    ALL active safety core records are frozen as conflicts (background blocked; foreground DeferredCallCard).
 * 2) Otherwise (non-safety-keyword statements like "我吃花生没事" or "我吃虾仁没事"), any substance substring
 *    overlap (including 1-char CJK allergens like "虾" in "虾仁") freezes the overlapping safety core record(s).
 * Deterministically ordered by `id ASC` so DeferredCallCard CAS can freeze and verify the exact conflict set.
 */
export function findSafetyConflicts(
  db: Database.Database,
  now: number,
  text: string,
  options: { excludeIds?: ReadonlySet<string>; topicKey?: string | null } = {},
): SafetyConflictRef[] {
  const rows = db
    .prepare(
      `SELECT id, text, topicKey, contentRevision FROM memories
       WHERE status='active' AND tier='core' AND origin='owner' AND scope='global' AND scopeRef IS NULL
         AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
       ORDER BY id ASC`,
    )
    .all(now, now) as SafetyConflictRef[]
  const activeSafety = rows.filter((r) => !options.excludeIds?.has(r.id) && isSafetyConstraint(r.text, r.topicKey))
  if (!activeSafety.length) return []
  if (isSafetyConstraint(text, options.topicKey)) return activeSafety

  const newTokens = extractSafetyContentTokens(text)
  const newTokenSet = new Set(newTokens)
  const normNew = normalizeFactText(text)
  const conflicts: SafetyConflictRef[] = []
  for (const r of activeSafety) {
    const oldTokens = extractSafetyContentTokens(r.text)
    const normOld = normalizeFactText(r.text)
    const hit =
      oldTokens.some((tok) => newTokenSet.has(tok) || normNew.includes(tok)) ||
      newTokens.some((tok) => normOld.includes(tok))
    if (hit) conflicts.push(r)
  }
  return conflicts
}

export function contradictsActiveSafetyCore(
  db: Database.Database,
  now: number,
  text: string,
  options: { excludeIds?: ReadonlySet<string>; topicKey?: string | null } = {},
): boolean {
  return findSafetyConflicts(db, now, text, options).length > 0
}
