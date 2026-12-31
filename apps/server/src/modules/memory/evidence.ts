import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  MemoryCategory,
  type MemoryEvidenceRecord,
  type MemoryEvidenceRole,
  type MemoryKind,
} from '@aide/contracts'
import { negative, normalizeFactText } from './facts.js'

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  travel: '出行与住宿',
  comms: '沟通与写作',
  schedule: '日程与时间约束',
  diet: '饮食与健康',
  work: '工作与技术',
  learning: '学习与成长',
  lifestyle: '个人生活',
  device_home: '设备与家庭',
  other: '其他',
}

export type EvidenceInsert = {
  sourceKind: 'turn' | 'memory'
  sourceId: string
  sourceRev: number
  role: MemoryEvidenceRole
  quote: string
}

const signedNumberRe = /(?<![A-Za-z0-9_])[-+]?\d+(?:\.\d+)?|\d+(?:\.\d+)?/g
const compoundZhNumeralRe = /[零〇一二两三四五六七八九十百千万亿]*(?:十|百|千|万|亿)[零〇一二两三四五六七八九十百千万亿]*/gu
const thousandsCommaRe = /(?<=\d),(?=\d{3}(?!\d))/g

// Every signed Arabic number and compound Chinese numeral occurring in a proposed owner fact must appear verbatim in its evidence.
export function numbersMatchEvidence(text: string, evidence: string): boolean {
  const normText = text.normalize('NFKC').replace(/[−–—﹣－]/gu, '-').replace(thousandsCommaRe, '')
  const normEv = evidence.normalize('NFKC').replace(/[−–—﹣－]/gu, '-').replace(thousandsCommaRe, '')
  const digitsInText = normText.match(signedNumberRe) ?? []
  if (digitsInText.length) {
    const evDigits = new Set(normEv.match(signedNumberRe) ?? [])
    for (const num of digitsInText) {
      if (!evDigits.has(num)) return false
    }
  }
  const zhNumsInText = normText.match(compoundZhNumeralRe) ?? []
  if (zhNumsInText.length) {
    const evZhNums = new Set(normEv.match(compoundZhNumeralRe) ?? [])
    for (const num of zhNumsInText) {
      if (!evZhNums.has(num)) return false
    }
  }
  return true
}

export function stripClarificationPrompt(answer: string): string {
  return answer.replace(/\[已向用户确认关键偏好：[\s\S]*$/u, '').trim()
}

// Fallback closed-enum category assignment when caller omits an explicit category.
// Used solely for navigation directory grouping, never for authorization or slot supersession.
export function inferMemoryCategory(text: string, topicKey?: string | null): MemoryCategory {
  const combined = `${topicKey ?? ''} ${text}`.toLowerCase()
  if (/(?:hotel|flight|travel|trip|seat|train|commute|酒店|民宿|航班|飞机|高铁|过道|靠窗|出差|旅游|旅行|通勤|地铁|单车|自行车|驾车|打车)/u.test(combined))
    return 'travel'
  if (/(?:email|mail|reply|tone|comms|write|邮件|回复|落款|结论|沟通|措辞|称呼|简体中文|英文原版)/u.test(combined))
    return 'comms'
  if (/(?:schedule|meeting|standup|calendar|deadline|周会|例会|开会|日程|周一|周二|周三|周四|周五|时间表|排期|年假|休假)/u.test(combined))
    return 'schedule'
  if (/(?:allerg|diet|food|coffee|caffeine|sleep|med|dentist|过敏|忌口|香菜|坚果|花生|辣|咖啡|茶|拿铁|饮品|饮食|睡觉|失眠|齿科|拔牙|医生|体检|拉伸|运动|训练|跑步|骑行|游泳)/u.test(combined))
    return 'diet'
  if (/(?:editor|tech_stack|backend|code|deploy|project|work|neovim|vscode|rust|java|typescript|obsidian|notion|编程|代码|技术栈|编辑器|架构|项目|北极星|上线|发布|生产环境|数据库|笔记工具)/u.test(combined))
    return 'work'
  if (/(?:exam|study|learn|read|book|doc|考试|复习|备考|学习|读书|小说|纸质书|文档|课程)/u.test(combined))
    return 'learning'
  if (/(?:nas|router|server|home|car|suv|tax|family|kid|daughter|son|pet|cat|dog|家里|家庭|设备|服务器|内网|路由器|车|保养|个税|报税|女儿|儿子|孩子|小学|猫|狗|宠物|卧室|客厅|阳台)/u.test(combined))
    return 'device_home'
  if (/(?:camp|budget|expense|movie|hobby|露营|帐篷|开销|记账|预算|电影|绿植|拍照|练琴|烘焙|影院|包裹|书签|常驻|常住|名字)/u.test(combined))
    return 'lifestyle'
  return 'other'
}

export function resolveMemoryKind(
  explicit: MemoryKind | undefined,
  tier: 'core' | 'episodic',
  origin: 'owner' | 'assistant_inferred' | 'external_untrusted',
  expiresAt: number | null,
): MemoryKind {
  if (explicit) return explicit
  if (origin === 'external_untrusted' || expiresAt !== null) return 'ephemeral'
  return tier === 'core' || origin === 'owner' ? 'durable' : 'ephemeral'
}

export function parseMemoryCategory(raw?: string | null): MemoryCategory | undefined {
  if (!raw) return undefined
  const parsed = MemoryCategory.safeParse(raw.trim().toLowerCase())
  return parsed.success ? parsed.data : undefined
}

export function recordEvidenceInTx(
  db: Database.Database,
  memoryId: string,
  entries: readonly EvidenceInsert[],
  now: number,
) {
  if (!entries.length) return
  const ins = db.prepare(`INSERT INTO memory_evidence(id,memory_id,source_kind,source_id,source_rev,role,quote,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
  for (const e of entries) {
    if (ins.run(randomUUID(), memoryId, e.sourceKind, e.sourceId, e.sourceRev, e.role, e.quote.slice(0, 1000), now).changes !== 1)
      throw Error('记忆证据未提交')
  }
}

type EvidenceDbRow = {
  id: string
  memory_id: string
  source_kind: 'turn' | 'memory'
  source_id: string
  source_rev: number
  role: MemoryEvidenceRole
  quote: string
  created_at: number
}

function toRecord(row: EvidenceDbRow): MemoryEvidenceRecord {
  return {
    id: row.id,
    memoryId: row.memory_id,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceRev: row.source_rev,
    role: row.role,
    quote: row.quote,
    createdAt: row.created_at,
  }
}

export function listEvidenceMap(db: Database.Database, memoryIds?: readonly string[]): Map<string, MemoryEvidenceRecord[]> {
  const rows = memoryIds?.length
    ? (db.prepare(`SELECT * FROM memory_evidence WHERE memory_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, rowid ASC`)
        .all(JSON.stringify(memoryIds)) as EvidenceDbRow[])
    : (db.prepare('SELECT * FROM memory_evidence ORDER BY created_at ASC, rowid ASC').all() as EvidenceDbRow[])
  const map = new Map<string, MemoryEvidenceRecord[]>()
  for (const row of rows) {
    if (row.source_kind === 'memory' && row.role === 'assistant_proposal') continue
    const list = map.get(row.memory_id) ?? []
    list.push(toRecord(row))
    map.set(row.memory_id, list)
  }
  return map
}

// SQL predicate identifying assistant_inferred records whose direct OR transitive synthesis/turn evidence is no longer valid.
export const STALE_SYNTHESIS_SQL = `(
  m.origin='assistant_inferred' AND m.id IN (
    WITH RECURSIVE stale_mem(id) AS (
      SELECT DISTINCT e.memory_id
      FROM memory_evidence e
      JOIN memories target ON target.id=e.memory_id AND target.origin='assistant_inferred'
      LEFT JOIN memories src ON e.source_kind='memory' AND src.id=e.source_id
        AND src.status='active' AND src.contentRevision=e.source_rev
      LEFT JOIN turns t ON e.source_kind='turn' AND t.id=e.source_id
        AND t.memoryDisabled=0 AND t.tainted=0 AND t.history_tainted=0
      LEFT JOIN turn_output o ON e.source_kind='turn' AND o.turn_id=e.source_id
      WHERE NOT (e.source_kind='memory' AND e.role='assistant_proposal')
        AND ((e.source_kind='memory' AND src.id IS NULL)
         OR (e.source_kind='turn' AND (t.id IS NULL OR COALESCE(o.generation,0)!=e.source_rev)))
      UNION
      SELECT DISTINCT e.memory_id
      FROM memory_evidence e
      JOIN stale_mem sm ON e.source_kind='memory' AND e.source_id=sm.id
      JOIN memories target ON target.id=e.memory_id AND target.origin='assistant_inferred'
      WHERE e.role!='assistant_proposal'
    )
    SELECT id FROM stale_mem
  )
)`

export function invalidateStaleSynthesesInTx(db: Database.Database, now: number): number {
  return db
    .prepare(
      `UPDATE memories SET status='expired', validUntil=COALESCE(validUntil, ?)
       WHERE id IN (SELECT m.id FROM memories m WHERE m.status='active' AND ${STALE_SYNTHESIS_SQL})`,
    )
    .run(now).changes
}

export function resolveTurnStatementAt(db: Database.Database, turnId: string): { rowid: number; created: number } | undefined {
  const turn = db
    .prepare('SELECT rowid, created, question, secretBlocked FROM turns WHERE id=?')
    .get(turnId) as { rowid: number; created: number; question: string; secretBlocked: number } | undefined
  if (!turn) return undefined
  const events = db
    .prepare(
      `SELECT created_at, kind, json_extract(payload_json, '$.text') AS text, json_extract(payload_json, '$.textSha256') AS textSha256
       FROM session_events
       WHERE turn_id=? AND (kind='user_message' OR (kind='system_notice' AND json_extract(payload_json, '$.event')='turn_edited'))
       ORDER BY seq DESC`,
    )
    .all(turnId) as { created_at: number; kind: string; text: string | null; textSha256: string | null }[]
  if (!events.length) return { rowid: turn.rowid, created: turn.created }
  const targetText = turn.secretBlocked ? '[REDACTED_SECRET]' : turn.question
  const targetHash = createHash('sha256').update(turn.question).digest('hex')
  const matchesCurrent = (e: { kind: string; text: string | null; textSha256: string | null }) =>
    e.kind === 'system_notice' ? e.textSha256 === targetHash : e.text === targetText
  if (!matchesCurrent(events[0]!)) {
    return { rowid: turn.rowid, created: Math.max(turn.created, events[0]!.created_at) }
  }
  let earliestSame = events[0]!.created_at
  for (let i = 1; i < events.length; i++) {
    if (!matchesCurrent(events[i]!)) break
    earliestSame = Math.min(earliestSame, events[i]!.created_at)
  }
  const hasPriorDiff = events.some((e) => !matchesCurrent(e)) || events.some((e) => e.kind === 'system_notice')
  return { rowid: turn.rowid, created: hasPriorDiff ? earliestSame : turn.created }
}

type TriggerProvenancePayload = { triggers: string[] }

function parseTriggerProvenance(quote: string): string[] {
  try {
    const parsed = JSON.parse(quote) as Partial<TriggerProvenancePayload>
    return Array.isArray(parsed.triggers) ? parsed.triggers.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())) : []
  } catch {
    return []
  }
}

export function syncManualTriggersProvenanceInTx(
  db: Database.Database,
  memoryId: string,
  contentRevision: number,
  triggers: readonly string[],
  now: number,
) {
  const existing = db
    .prepare("SELECT source_id, source_rev, quote FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND role='assistant_proposal'")
    .all(memoryId) as { source_id: string; source_rev: number; quote: string }[]
  if (!existing.length) return
  const keptLower = new Set(triggers.map((t) => t.trim().toLowerCase()).filter(Boolean))
  const inheritedLower = new Set<string>()
  const ins = db.prepare(
    `INSERT INTO memory_evidence(id,memory_id,source_kind,source_id,source_rev,role,quote,created_at)
     VALUES(?,?,'memory',?,?,'assistant_proposal',?,?)`,
  )
  for (const r of existing) {
    if (r.source_id === memoryId) continue
    const stillKept = parseTriggerProvenance(r.quote).filter((tr) => keptLower.has(tr.trim().toLowerCase()))
    db.prepare("DELETE FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND source_id=? AND role='assistant_proposal'").run(memoryId, r.source_id)
    if (stillKept.length) {
      for (const tr of stillKept) inheritedLower.add(tr.trim().toLowerCase())
      if (ins.run(randomUUID(), memoryId, r.source_id, r.source_rev, JSON.stringify({ triggers: stillKept }), now).changes !== 1) {
        throw Error('触发词来源同步未提交')
      }
    }
  }
  const manualOwn = triggers.filter((tr) => !inheritedLower.has(tr.trim().toLowerCase()))
  db.prepare("DELETE FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND source_id=? AND role='assistant_proposal'").run(memoryId, memoryId)
  if (ins.run(randomUUID(), memoryId, memoryId, contentRevision, JSON.stringify({ triggers: manualOwn }), now).changes !== 1) {
    throw Error('人工触发词来源未提交')
  }
}

export function recordMergeTriggerProvenanceInTx(
  db: Database.Database,
  keep: { id: string; contentRevision: number; triggers: readonly string[] },
  others: readonly { id: string; contentRevision: number; triggers: readonly string[] }[],
  extraTriggers: readonly string[],
  now: number,
) {
  const existingKeepRows = db
    .prepare("SELECT source_id, quote FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND role='assistant_proposal'")
    .all(keep.id) as { source_id: string; quote: string }[]
  const ins = db.prepare(
    `INSERT INTO memory_evidence(id,memory_id,source_kind,source_id,source_rev,role,quote,created_at)
     VALUES(?,?,'memory',?,?,'assistant_proposal',?,?)`,
  )
  const otherTriggerLower = new Set(others.flatMap((o) => o.triggers).map((t) => t.trim().toLowerCase()).filter(Boolean))
  const keepOwnLower = new Set(keep.triggers.map((t) => t.trim().toLowerCase()).filter(Boolean))
  const pureExtra = extraTriggers.filter((t) => {
    const low = t.trim().toLowerCase()
    return low && (keepOwnLower.has(low) || !otherTriggerLower.has(low))
  })
  const ownCombined = [...new Set([...keep.triggers, ...pureExtra].map((t) => t.trim()).filter(Boolean))]
  if (!existingKeepRows.length) {
    if (ins.run(randomUUID(), keep.id, keep.id, keep.contentRevision, JSON.stringify({ triggers: ownCombined }), now).changes !== 1) {
      throw Error('归并自身触发词来源未提交')
    }
  } else if (pureExtra.length) {
    const ownRow = existingKeepRows.find((r) => r.source_id === keep.id)
    const prevOwn = ownRow ? parseTriggerProvenance(ownRow.quote) : []
    const mergedOwn = [...new Set([...prevOwn, ...pureExtra].map((t) => t.trim()).filter(Boolean))]
    db.prepare("DELETE FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND source_id=? AND role='assistant_proposal'").run(keep.id, keep.id)
    if (ins.run(randomUUID(), keep.id, keep.id, keep.contentRevision, JSON.stringify({ triggers: mergedOwn }), now).changes !== 1) {
      throw Error('归并扩展触发词来源未提交')
    }
  }
  const bySource = new Map<string, { rev: number; triggers: Set<string> }>()
  for (const r of existingKeepRows) {
    if (r.source_id === keep.id) continue
    bySource.set(r.source_id, { rev: 1, triggers: new Set(parseTriggerProvenance(r.quote)) })
  }
  for (const other of others) {
    const otherProv = db
      .prepare("SELECT source_id, source_rev, quote FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND role='assistant_proposal'")
      .all(other.id) as { source_id: string; source_rev: number; quote: string }[]
    if (otherProv.length) {
      for (const p of otherProv) {
        const entry = bySource.get(p.source_id) ?? { rev: p.source_rev, triggers: new Set<string>() }
        for (const tr of parseTriggerProvenance(p.quote)) entry.triggers.add(tr)
        bySource.set(p.source_id, entry)
      }
    } else if (other.triggers.length) {
      const entry = bySource.get(other.id) ?? { rev: other.contentRevision, triggers: new Set<string>() }
      for (const tr of other.triggers) entry.triggers.add(tr)
      bySource.set(other.id, entry)
    }
  }
  for (const [srcId, entry] of bySource) {
    if (srcId === keep.id) continue
    db.prepare("DELETE FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND source_id=? AND role='assistant_proposal'").run(keep.id, srcId)
    if (entry.triggers.size) {
      if (ins.run(randomUUID(), keep.id, srcId, entry.rev, JSON.stringify({ triggers: [...entry.triggers] }), now).changes !== 1) {
        throw Error('归并继承触发词来源未提交')
      }
    }
  }
}

export function revokeMergedTriggersInTx(
  db: Database.Database,
  removed: { id: string; supersededBy?: string | null; triggers?: readonly string[] },
  onUpdatedKeep: (keepId: string) => void,
) {
  const affectedRows = db
    .prepare("SELECT DISTINCT memory_id FROM memory_evidence WHERE source_kind='memory' AND source_id=? AND role='assistant_proposal'")
    .pluck()
    .all(removed.id) as string[]
  if (affectedRows.length) {
    const del = db.prepare("DELETE FROM memory_evidence WHERE source_kind='memory' AND source_id=? AND role='assistant_proposal'").run(removed.id)
    if (del.changes < 1) throw Error('归并触发词来源撤销未提交')
    for (const targetId of affectedRows) {
      if (targetId === removed.id) continue
      const target = db.prepare('SELECT id, triggers, status FROM memories WHERE id=?').get(targetId) as
        | { id: string; triggers: string; status: string }
        | undefined
      if (!target || target.status === 'forgotten') continue
      const remaining = db
        .prepare("SELECT source_id, quote FROM memory_evidence WHERE memory_id=? AND source_kind='memory' AND role='assistant_proposal' ORDER BY rowid ASC")
        .all(targetId) as { source_id: string; quote: string }[]
      const next: string[] = []
      const seen = new Set<string>()
      for (const r of remaining) {
        if (r.source_id !== targetId) {
          const srcStatus = db.prepare('SELECT status FROM memories WHERE id=?').pluck().get(r.source_id) as string | undefined
          if (!srcStatus || srcStatus === 'forgotten') continue
        }
        for (const tr of parseTriggerProvenance(r.quote)) {
          const key = tr.trim().toLowerCase()
          if (key && !seen.has(key)) {
            seen.add(key)
            next.push(tr)
          }
        }
      }
      const nextJson = JSON.stringify(next)
      if (nextJson === target.triggers) continue
      if (
        db
          .prepare('UPDATE memories SET triggers=?, contentRevision=contentRevision+1, embedding=NULL, embeddingModel=NULL WHERE id=?')
          .run(nextJson, targetId).changes !== 1
      ) {
        throw Error('归并触发词更新未提交')
      }
      onUpdatedKeep(targetId)
    }
  }
}

export function isTurnMemoryDisabled(db: Database.Database, turnIds: readonly (string | undefined)[]): boolean {
  for (const turnId of new Set(turnIds.filter((id): id is string => Boolean(id)))) {
    if (db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(turnId) === 1) return true
  }
  return false
}

export function isApprovedDeferredRemember(
  db: Database.Database,
  approvalId: string | undefined,
  sourceTurn: string | undefined,
  input: unknown,
): boolean {
  if (!approvalId || !db.inTransaction) return false
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM deferred_calls d JOIN event_inbox i ON i.dedupe_key='defer:'||d.id
         WHERE d.id=?
           AND ((d.owner_kind='turn' AND d.turn_id=?) OR (d.owner_kind IN ('task_run','timer') AND d.turn_id IS NULL))
           AND d.tool_name='remember' AND d.kind='taint_approval'
           AND d.status='approved' AND i.state='claimed' AND d.effect_result_json IS NULL
           AND json_extract(d.command_json,'$.input')=json(?)`,
      )
      .get(approvalId, sourceTurn ?? '', JSON.stringify(input)),
  )
}

const GENERIC_CONFLICT_FILLERS =
  /^(?:平时|日常|一般|通常|每天|每日|总是|经常|以后|之后|尽量|不要|不能|避免|改成|改为|改用|换成|换用|不再|已经|目前|现在|之前|以前|永远|使用|采用|选择|进行|最近|近期|always|usually|often|never|now|currently|avoid|use|using)$/iu

// Lightweight pre-write conflict candidate lookup for foreground `remember` without nested LLM calls.
// Returns active global owner core memories that strongly overlap on domain/subject tokens or category+salient terms,
// so the active foreground model can decide whether to pass `replaces` or `allow_coexist=true`.
export function findCoreConflictCandidates(
  db: Database.Database,
  text: string,
  now: number,
  category?: MemoryCategory,
  substantive: (value: string) => string[] = () => [],
): { id: string; text: string; topicKey: string | null }[] {
  const incomingNorm = normalizeFactText(text)
  const incomingTokens = new Set(substantive(text).filter(t => t.length >= 2 && !GENERIC_CONFLICT_FILLERS.test(t)))
  if (!incomingTokens.size) return []
  const rows = db
    .prepare<[number], { id: string; text: string; topicKey: string | null; category: string }>(
      `SELECT id, text, topicKey, category FROM memories
       WHERE tier='core' AND origin='owner' AND status='active' AND scope='global' AND scopeRef IS NULL
         AND (validUntil IS NULL OR validUntil>?) ORDER BY rowid DESC LIMIT 64`,
    )
    .all(now)
  const effectiveCategory = category ?? inferMemoryCategory(text)
  const scored: { id: string; text: string; topicKey: string | null; score: number }[] = []
  for (const row of rows) {
    if (normalizeFactText(row.text) === incomingNorm) continue
    const existingTokens = substantive(row.text).filter(t => t.length >= 2 && !GENERIC_CONFLICT_FILLERS.test(t))
    if (!existingTokens.length) continue
    const overlap = existingTokens.filter(t => incomingTokens.has(t))
    const overlapRatio = overlap.length / Math.min(incomingTokens.size, existingTokens.length)
    const polarityFlip = negative(text) !== negative(row.text)
    const sameCat = row.category === effectiveCategory && effectiveCategory !== 'other'
    // Require clear topical overlap (>=2 shared domain tokens, or >=1 shared domain token with same non-other category + high ratio/polarity flip)
    if (overlap.length >= 2 || (overlap.length >= 1 && sameCat && (overlapRatio >= 0.5 || polarityFlip))) {
      scored.push({
        id: row.id,
        text: row.text,
        topicKey: row.topicKey,
        score: overlap.length + (sameCat ? 0.5 : 0) + (polarityFlip ? 0.5 : 0),
      })
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 3).map(({ id, text: t, topicKey }) => ({ id, text: t, topicKey }))
}

