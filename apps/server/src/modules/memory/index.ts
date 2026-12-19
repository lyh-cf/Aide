import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import {
  MemoryConsiderResult,
  MemoryDeletionImpact,
  MemoryRecord,
} from '@aide/contracts'

type MemoryInputValue = {
  text: string
  quote: string
  scope?: 'exchange' | 'delegation' | 'global'
  delegation?: string
  exchange?: string
  source: 'user' | 'click' | 'other-resume' | 'model'
  sourceTurn?: string
  validUntil?: number
  materialVersion?: string
  supersedes?: string
  reviewDays?: number
}
const DAY = 86_400_000
// 用户确认或更正一条需要复查的记忆后，隔多少天再问
const REVIEW_DAYS = 30
const record = (row: unknown) => MemoryRecord.parse(row)
function currentRecord(row: unknown, now: number) {
  const item = record(row)
  if (item.status === 'active' && item.validUntil !== null && item.validUntil <= now)
    item.status = 'expired'
  if (item.expiresAt !== null && item.reviewAt !== null && item.reviewAt >= item.expiresAt)
    item.reviewAt = null
  return item
}
const fingerprint = (text: string) =>
  createHash('sha256').update(text.trim().toLowerCase()).digest('hex')

export function openMemory(
  db: Database.Database,
  materialAvailable?: (version: string, forModel?: boolean) => boolean,
) {
  function from(id: string) {
    const row = db.prepare('SELECT * FROM memories WHERE id=?').get(id)
    return row ? currentRecord(row, Date.now()) : null
  }
  function list() {
    const now = Date.now()
    return db.prepare('SELECT * FROM memories ORDER BY rowid DESC').all().map((row) => currentRecord(row, now))
  }
  function suppress(text: string, reason: string, at: number) {
    const key = fingerprint(text)
    // 只保留最近一次的遗忘时间，用来区分迟到写入与之后重新说出的事
    if (
      db
        .prepare('UPDATE memory_suppressions SET reason=?,createdAt=MAX(createdAt,?) WHERE fingerprint=?')
        .run(reason, at, key).changes
    )
      return
    db.prepare(
      'INSERT INTO memory_suppressions(id,fingerprint,reason,createdAt) VALUES(?,?,?,?)',
    ).run(randomUUID(), key, reason, at)
  }
  function scopeRows(input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null }) {
    if (input.scope === 'global')
      return input.scopeRef
        ? []
        : (db
            .prepare(
              "SELECT * FROM memories WHERE scope='global' AND scopeRef IS NULL",
            )
            .all() as any[])
    if (!input.scopeRef) return []
    return db
      .prepare('SELECT * FROM memories WHERE scope=? AND scopeRef=?')
      .all(input.scope, input.scopeRef) as any[]
  }
  function impact(input: {
    scope: 'exchange' | 'delegation' | 'global'
    scopeRef?: string | null
  }) {
    const now = Date.now()
    const rows = scopeRows(input).map((row) => currentRecord(row, now))
    const count = (status: string) =>
      rows.filter((row) => row.status === status).length
    const active = count('active')
    const expired = count('expired')
    const superseded = count('superseded')
    const forgotten = count('forgotten')
    const sourceTurns = new Set(
      rows.map((row) => row.sourceTurn).filter(Boolean),
    ).size
    const materials = new Set(
      rows.map((row) => row.materialVersion).filter(Boolean),
    ).size
    const supersessions = rows.filter((row) => row.supersedes).length
    const label =
      input.scope === 'global' ? '长期' : input.scope === 'delegation' ? '委托' : '交流'
    const scopeRef = input.scope === 'global' ? null : input.scopeRef ?? null
    return MemoryDeletionImpact.parse({
      scope: input.scope,
      scopeRef,
      canDelete: rows.length > 0,
      reason: rows.length > 0 ? null : '该范围内没有可删除的记忆',
      memories: rows.length,
      active,
      expired,
      superseded,
      forgotten,
      sourceTurns,
      materials,
      supersessions,
      effects: [
        `原始记忆：永久删除 ${rows.length} 条${label}记忆的原文与原话依据（生效 ${active}、已过期 ${expired}、已取代 ${superseded}、已遗忘 ${forgotten}）。`,
        `引用：删除 ${rows.length} 条原始记忆与 ${supersessions} 条取代关系；保留 ${sourceTurns} 个来源对话、${materials} 个资料版本和委托本身，不修改其他范围的记忆。`,
        '索引：当前没有独立的持久化记忆索引或摘要；之后重建只会读取剩余有效记忆。',
        '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理；已发送给模型提供方的请求无法撤回。',
        '对话：保留原消息与附件，只删除所选范围的个人记忆原文。',
        '防重建：保留不可逆的事实抑制指纹，使迟到提取任务不能重新写入这些记忆。',
      ],
    })
  }
  // fresh：用户此刻在设置中亲手提交，不是从旧记录写入
  function consider(input: MemoryInputValue, options: { fresh?: boolean } = {}) {
    if (input.source !== 'user')
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '只有用户明确陈述可形成记忆；点击、他人简历与模型建议不写入',
      })
    if (
      input.materialVersion &&
      materialAvailable &&
      !materialAvailable(input.materialVersion)
    )
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '资料版本已撤权或不可用，不能据此写入记忆',
      })
    const suppressedAt = db
      .prepare('SELECT MAX(createdAt) FROM memory_suppressions WHERE fingerprint=?')
      .pluck()
      .get(fingerprint(input.text)) as number | null
    const spokenAt = input.sourceTurn
      ? (db.prepare('SELECT created FROM turns WHERE id=?').pluck().get(input.sourceTurn) as number | undefined)
      : undefined
    if (suppressedAt !== null && !options.fresh && !(spokenAt !== undefined && spokenAt > suppressedAt))
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '该事实已遗忘或纠正，迟到提取不能重新写入',
      })
    const contextTurnIds = new Set(
      [input.sourceTurn, input.exchange].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      ),
    )
    for (const turnId of contextTurnIds) {
      const disabled = db
        .prepare('SELECT memoryDisabled FROM turns WHERE id=?')
        .pluck()
        .get(turnId)
      if (disabled === 1)
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '临时交流禁止写入个人记忆；历史与附件仍保留',
        })
    }
    if (
      input.sourceTurn) {
      const question = db
        .prepare('SELECT question FROM turns WHERE id=?')
        .pluck()
        .get(input.sourceTurn) as string | undefined
      if (typeof question !== 'string' || !question.includes(input.quote))
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '异步候选必须能在用户原话中逐字核验',
        })
    }
    const rejection = /不感兴趣|没兴趣|不喜欢|不要推荐|不合适/.test(input.quote + input.text)
    const longTerm = /以后|长期|一直|始终|今后/.test(input.quote + input.text) && /我/.test(input.quote + input.text)
    let scope = input.scope
    if (!scope) {
      if (rejection) scope = 'exchange'
      else if (longTerm) scope = 'global'
      else
        return MemoryConsiderResult.parse({
          status: 'clarify',
          memory: null,
          reason: '请确认这是只影响当前交流、当前委托还是长期偏好',
        })
    }
    if (scope === 'global' && !input.scope && !longTerm)
      return MemoryConsiderResult.parse({
        status: 'clarify',
        memory: null,
        reason: '长期记忆需要用户明确、稳定的陈述',
      })
    if (scope === 'delegation' && !input.delegation)
      return MemoryConsiderResult.parse({
        status: 'clarify',
        memory: null,
        reason: '请指定这条偏好所属的委托',
      })
    if (scope === 'global' && input.scope === 'global' && rejection)
      return MemoryConsiderResult.parse({
        status: 'clarify',
        memory: null,
        reason: '一次拒绝通常只影响当前对象，请确认是否要设为长期偏好',
      })
    let scopeRef: string | null = null
    if (scope === 'delegation') scopeRef = input.delegation!
    if (scope === 'exchange') {
      scopeRef = input.exchange ?? input.sourceTurn ?? 'current'
      if (!input.exchange && !input.sourceTurn)
        return MemoryConsiderResult.parse({
          status: 'clarify',
          memory: null,
          reason: '当前交流记忆需要交流标识',
        })
    }
    const now = Date.now()
    const id = randomUUID()
    const stored = db.transaction(() => {
      const old = input.supersedes ? from(input.supersedes) : null
      if (input.supersedes) {
        if (!old || old.status !== 'active') return false
        db.prepare("UPDATE memories SET status='superseded',validUntil=? WHERE id=?").run(now, old.id)
        suppress(old.text, 'superseded', now)
      }
      // 复查只针对长期记忆；没给天数时，取代一条需要复查的记忆也要复查
      const reviewAt =
        scope !== 'global'
          ? null
          : input.reviewDays
            ? now + input.reviewDays * DAY
            : old?.reviewAt
              ? now + REVIEW_DAYS * DAY
              : null
      const expiresAt = old?.expiresAt == null
        ? input.validUntil ?? null
        : Math.min(old.expiresAt, input.validUntil ?? old.expiresAt)
      db.prepare(
        'INSERT INTO memories(id,scope,scopeRef,text,quote,source,sourceTurn,status,supersedes,validFrom,validUntil,expiresAt,materialVersion,reviewAt,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(
        id,
        scope,
        scopeRef,
        input.text,
        input.quote,
        input.source,
        input.sourceTurn ?? null,
        'active',
        input.supersedes ?? null,
        now,
        expiresAt,
        expiresAt,
        input.materialVersion ?? null,
        reviewAt,
        now,
      )
      return true
    }).immediate()
    if (!stored)
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '要取代的记忆不存在或已不再生效',
      })
    return MemoryConsiderResult.parse({
      status: 'stored',
      memory: from(id),
      reason: null,
    })
  }
  function supersede(id: string, text: string, quote: string) {
    return db.transaction(() => {
      const old = from(id)
      if (!old || old.status !== 'active') return null
      const now = Date.now()
      db.prepare(
        "UPDATE memories SET status='superseded',validUntil=? WHERE id=? AND status!='forgotten'",
      ).run(now, id)
      suppress(old.text, 'superseded', now)
      const next = randomUUID()
      db.prepare(
        'INSERT INTO memories(id,scope,scopeRef,text,quote,source,status,supersedes,validFrom,validUntil,expiresAt,materialVersion,reviewAt,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(
        next,
        old.scope,
        old.scopeRef,
        text,
        quote,
        'user',
        'active',
        id,
        now,
        old.expiresAt,
        old.expiresAt,
        old.materialVersion,
        old.reviewAt === null ? null : now + REVIEW_DAYS * DAY,
        now,
      )
      return from(next)
    }).immediate()
  }
  // 用户确认一条需要复查的记忆仍然成立，过一段时间再问
  function review(id: string) {
    const item = from(id)
    if (!item || item.status !== 'active' || item.reviewAt === null) return null
    db.prepare("UPDATE memories SET reviewAt=? WHERE id=? AND status='active'").run(Date.now() + REVIEW_DAYS * DAY, id)
    return from(id)
  }
  // 忘掉只是归档：原文保留，可以恢复；在对话里忘掉时记下是哪一轮，恢复后仍保留，回答下方据此列出
  function forget(id: string, turn?: string) {
    return db.transaction(() => {
      const item = from(id)
      if (!item || item.status === 'forgotten') return false
      const now = Date.now()
      db.prepare(
        "UPDATE memories SET status='forgotten',validUntil=?,forgottenTurn=COALESCE(?,forgottenTurn) WHERE id=? AND status!='forgotten'",
      ).run(Math.min(item.validUntil ?? now, now), turn ?? null, id)
      suppress(item.text, 'forgotten', now)
      return true
    }).immediate()
  }
  // 把忘掉或被更正的一条恢复为生效，同一件事始终只有一条生效：
  // 恢复被更正的旧记忆时，更正后的新记忆归档；恢复一条更正时，它更正的旧记忆重新标为已取代
  function restore(id: string) {
    return db.transaction(() => {
      const item = from(id)
      const now = Date.now()
      if (!item || item.status === 'active' || (item.expiresAt !== null && item.expiresAt <= now)) return null
      // 更正过的记忆（不论之后是否又被忘掉）：后面那条又更正过时不能越过；后面那条生效时归档它
      const next = db.prepare('SELECT * FROM memories WHERE supersedes=?').get(id) as any
      if (next?.status === 'superseded') return null
      if (next?.status === 'active') {
        db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(Math.min(next.validUntil ?? now, now), next.id)
        suppress(next.text, 'forgotten', now)
      }
      const previous = item.supersedes ? from(item.supersedes) : null
      if (previous?.status === 'active') {
        db.prepare("UPDATE memories SET status='superseded',validUntil=? WHERE id=?").run(now, previous.id)
        suppress(previous.text, 'superseded', now)
      }
      db.prepare("UPDATE memories SET status='active',validUntil=expiresAt WHERE id=?").run(id)
      db.prepare('DELETE FROM memory_suppressions WHERE fingerprint=?').run(fingerprint(item.text))
      return from(id)
    }).immediate()
  }
  function remove(
    input: {
      scope: 'exchange' | 'delegation' | 'global'
      scopeRef?: string | null
    },
    confirm: boolean,
  ) {
    if (!confirm) return 400
    return db.transaction(() => {
      const rows = scopeRows(input)
      if (!rows.length) return 404
      const now = Date.now()
      for (const row of rows) suppress(row.text, 'deleted', now)
      if (input.scope === 'global')
        db.prepare(
          "DELETE FROM memories WHERE scope='global' AND scopeRef IS NULL",
        ).run()
      else
        db.prepare('DELETE FROM memories WHERE scope=? AND scopeRef=?').run(
          input.scope,
          input.scopeRef,
        )
      return 204
    }).immediate()
  }
  function resolve(input: {
    delegation?: string
    exchange?: string
    at?: number
  } = {}) {
    const at = input.at ?? Date.now()
    const rows = db
      .prepare(
        `SELECT * FROM memories
         WHERE status!='forgotten' AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
           AND (scope='global' OR (scope='delegation' AND scopeRef=?) OR (scope='exchange' AND scopeRef=?))
         ORDER BY CASE scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, created DESC`,
      )
      .all(at, at, input.delegation ?? '', input.exchange ?? '') as any[]
    return { at, memories: rows.map(record) }
  }
  type ModelScope = { delegation?: string; exchange?: string; at?: number }

  function* modelCandidates(input: ModelScope) {
    const at = input.at ?? Date.now()
    const rows = db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC, m.rowid DESC`,
      )
      .iterate(at, at, input.delegation ?? null, input.exchange ?? null)
    for (const row of rows) {
      const item = record(row)
      if (item.materialVersion && !materialAvailable?.(item.materialVersion, true)) continue
      yield item
    }
  }

  function contextForModel(input: ModelScope = {}) {
    const at = input.at ?? Date.now()
    return { at, memories: [...modelCandidates({ ...input, at })] }
  }
  function history(
    input: { delegation?: string; exchange?: string; at?: number } = {},
  ) {
    const at = input.at ?? Date.now()
    const rows = db
      .prepare(
        `SELECT * FROM memories
         WHERE status!='forgotten' AND validFrom<=? AND (validUntil IS NULL OR validUntil>?)
           AND (scope='global' OR (scope='delegation' AND scopeRef=?) OR (scope='exchange' AND scopeRef=?))
         ORDER BY CASE scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, created DESC`,
      )
      .all(at, at, input.delegation ?? '', input.exchange ?? '') as any[]
    const memories = rows
      .map(record)
      .filter((item) => {
        const turnId =
          item.sourceTurn ??
          (item.scope === 'exchange' ? item.scopeRef : null)
        if (turnId) {
          const disabled = db
            .prepare('SELECT memoryDisabled FROM turns WHERE id=?')
            .pluck()
            .get(turnId)
          if (disabled === 1) return false
        }
        if (
          item.materialVersion &&
          materialAvailable &&
          !materialAvailable(item.materialVersion)
        )
          return false
        return true
      })
    return { at, memories }
  }
  function rebuild(input: { delegation?: string; exchange?: string } = {}) {
    return contextForModel(input)
  }
  // 已遗忘、已纠正或已删除的事实
  function suppressed(text: string) {
    return Boolean(
      db.prepare('SELECT 1 FROM memory_suppressions WHERE fingerprint=?').get(fingerprint(text)),
    )
  }
  return {
    list,
    consider,
    suppressed,
    supersede,
    review,
    forget,
    restore,
    impact,
    remove,
    resolve,
    modelCandidates,
    contextForModel,
    history,
    rebuild,
  }
}
export type MemoryService = ReturnType<typeof openMemory>
