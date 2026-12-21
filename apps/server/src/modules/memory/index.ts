import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import {
  MemoryConsiderResult,
  MemoryDeletionImpact,
  MemoryInlineUpdate,
  MemoryOrigin,
  MemoryRecord,
  MemoryTier,
} from '@aide/contracts'
import { cjkBigrams, ftsQueryTokens, keywordFeatures } from '../../keywords.js'
import {
  LOCAL_MODEL_KEY,
  cacheCloudQueryEmbedding,
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalBatchSync,
  embedLocalTextAsync,
  embedLocalTextSync,
  getCachedCloudQueryEmbedding,
  getLocalEmbedderPid,
  invokeNativeAsyncForTest,
  isLocalSemanticAvailable,
  mmrSelectWithBudget,
  normalizeSemanticText,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  serializeEmbedding,
  shutdownLocalEmbedder,
  warmLocalSemanticAsync,
  type HybridScoredItem,
  type ParsedEmbedding,
} from './embedder.js'

export {
  LOCAL_MODEL_KEY,
  clearQueryEmbeddingCache,
  computeRecencyDecay,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalBatchSync,
  embedLocalTextAsync,
  embedLocalTextSync,
  getLocalEmbedderPid,
  invokeNativeAsyncForTest,
  isLocalSemanticAvailable,
  keywordFeatures,
  mmrSelectWithBudget,
  normalizeSemanticText,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  scorePairwiseSimilarity,
  scoreVectorSimilarity,
  serializeEmbedding,
  shutdownLocalEmbedder,
  warmLocalSemanticAsync,
  type HybridScoredItem,
  type ParsedEmbedding,
}

export type MemoryInputValue = {
  text: string
  quote: string
  scope?: 'exchange' | 'delegation' | 'global'
  tier?: MemoryTier
  origin?: MemoryOrigin
  topicKey?: string
  importance?: number
  triggers?: string[]
  delegation?: string
  exchange?: string
  source: 'user' | 'click' | 'other-resume' | 'model'
  sourceTurn?: string
  validUntil?: number
  materialVersion?: string
  supersedes?: string
  reviewDays?: number
}

export type CloudEmbedService = {
  connection: () => { base: string; model: string; key: string } | null
  embed: (
    texts: string[],
    signal?: AbortSignal,
  ) => Promise<{ modelKey: string; vectors: Float32Array[] } | null>
}

export type MemoryOptions = {
  embedding?: CloudEmbedService
}

const DAY = 86_400_000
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

export function verifyOwnerQuote(question: string, quote: string): boolean {
  if (!question || !quote) return false
  if (question.includes(quote)) return true
  const nq = normalizeSemanticText(quote)
  if (nq.length < 2) return false
  return normalizeSemanticText(question).includes(nq)
}

export function normalizeTopicKey(raw?: string | null): string | null {
  if (!raw) return null
  const cleaned = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .slice(0, 120)
  return cleaned || null
}

const RESIDENCE_SLOT_RE =
  /^(?:用户|我|本人)(?:目前|现在|长期|以后|今后|一直)?(?:的?常驻城市(?:是|为)|常驻(?:在|于)?|定居(?:在|于)?|一直住在|长期住在|住在|居住在)\s*[\u4e00-\u9fff]{2,12}/u
const COMMUTE_SLOT_RE =
  /^(?:我的|用户|本人)?(?:日常|平时)?通勤(?:工具|方式)(?:是|为|改成了?)/u
const LANGUAGE_SLOT_RE =
  /^(?:以后|默认|始终|一律)(?:给我的?(?:东西|回复|回答|输出))?(?:一律|默认|全部|只)?用(?:中文|英文|英语|日文)/u

export function inferCoreTopicKey(text: string): string | null {
  const trimmed = text.trim()
  if (RESIDENCE_SLOT_RE.test(trimmed)) return 'slot:residence_city'
  if (COMMUTE_SLOT_RE.test(trimmed)) return 'slot:commute_mode'
  if (LANGUAGE_SLOT_RE.test(trimmed)) return 'slot:reply_language'
  return null
}

function normalizeTriggers(triggers?: readonly string[] | null): string[] {
  if (!triggers?.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of triggers) {
    const t = raw.trim().slice(0, 80)
    if (!t) continue
    const key = t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
    if (out.length >= 16) break
  }
  return out
}

function composeEmbeddingText(text: string, triggers?: readonly string[] | null): string {
  return triggers && triggers.length ? `${text}\n${triggers.join(' ')}` : text
}

export function openMemory(
  db: Database.Database,
  materialAvailable?: (version: string, forModel?: boolean) => boolean,
  options: MemoryOptions = {},
) {
  let revocationCounter = 0
  const docEmbeddingCache = new Map<string, ParsedEmbedding>()
  const localFallbackCache = new Map<string, ParsedEmbedding>()
  const pendingCloudTasks = new Set<Promise<void>>()

  function bumpRevocation() {
    revocationCounter++
  }

  function syncMemoryFts(id: string) {
    db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
    const row = db
      .prepare('SELECT rowid, id, text, triggers FROM memories WHERE id = ?')
      .get(id) as { rowid: number; id: string; text: string; triggers: string } | undefined
    if (!row) return
    let trigList: string[] = []
    try {
      const parsed = JSON.parse(row.triggers)
      if (Array.isArray(parsed)) trigList = parsed.filter((x): x is string => typeof x === 'string')
    } catch {}
    const trigText = trigList.join(' ')
    db.prepare(
      'INSERT INTO memories_fts(rowid, memory_id, text, triggers_text, bigrams) VALUES (?, ?, ?, ?, ?)',
    ).run(
      row.rowid,
      row.id,
      row.text,
      trigText,
      cjkBigrams(trigText ? `${row.text}\n${trigText}` : row.text),
    )
  }

  function scheduleCloudBackfill(id: string, composedText: string) {
    const cloud = options.embedding
    if (!cloud?.connection()) return
    const task = (async () => {
      try {
        if (!db.open) return
        const res = await cloud.embed([composedText])
        if (!res || !res.vectors[0] || !db.open) return
        const parsed: ParsedEmbedding = {
          kind: 'cloud_dense',
          dim: res.vectors[0].length,
          dense: res.vectors[0],
          tokens: [],
          modelKey: res.modelKey,
        }
        const blob = serializeEmbedding(parsed)
        const updated = db
          .prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
          .run(blob, res.modelKey, id).changes
        if (updated) {
          docEmbeddingCache.set(id, parsed)
        }
      } catch {}
    })()
    pendingCloudTasks.add(task)
    void task.finally(() => pendingCloudTasks.delete(task))
  }

  function writeLocalEmbeddingSync(id: string, text: string, triggers: readonly string[]): ParsedEmbedding {
    const composed = composeEmbeddingText(text, triggers)
    const emb = embedLocalTextSync(composed)
    const blob = serializeEmbedding(emb)
    db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?').run(
      blob,
      emb.modelKey,
      id,
    )
    docEmbeddingCache.set(id, emb)
    localFallbackCache.set(id, emb)
    scheduleCloudBackfill(id, composed)
    return emb
  }

  function resolveDocumentEmbedding(
    item: typeof MemoryRecord._output,
    preferModelKey?: string | null,
  ): ParsedEmbedding {
    const cached = docEmbeddingCache.get(item.id)
    if (cached && (!preferModelKey || cached.modelKey === preferModelKey)) {
      return cached
    }
    const row = db
      .prepare('SELECT embedding, embeddingModel FROM memories WHERE id = ?')
      .get(item.id) as { embedding: Buffer | null; embeddingModel: string | null } | undefined
    if (row?.embedding) {
      const parsed = deserializeEmbedding(row.embedding, row.embeddingModel)
      if (parsed) {
        docEmbeddingCache.set(item.id, parsed)
        if (parsed.kind === 'colbert_local') localFallbackCache.set(item.id, parsed)
        if (!preferModelKey || parsed.modelKey === preferModelKey) return parsed
      }
    }
    if (preferModelKey === LOCAL_MODEL_KEY) {
      const localCached = localFallbackCache.get(item.id)
      if (localCached) return localCached
      const computed = embedLocalTextSync(composeEmbeddingText(item.text, item.triggers))
      localFallbackCache.set(item.id, computed)
      if (!row?.embedding) {
        db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?').run(
          serializeEmbedding(computed),
          computed.modelKey,
          item.id,
        )
        docEmbeddingCache.set(item.id, computed)
      }
      return computed
    }
    return writeLocalEmbeddingSync(item.id, item.text, item.triggers)
  }

  function resolveActiveCloudModelKey(): string | null {
    const conn = options.embedding?.connection()
    return conn ? `cloud:${conn.base}|${conn.model}` : null
  }

  function resolveQueryEmbeddingSync(query: string): ParsedEmbedding {
    const cloudKey = resolveActiveCloudModelKey()
    if (cloudKey) {
      const cachedCloud = getCachedCloudQueryEmbedding(query, cloudKey)
      if (cachedCloud) return cachedCloud
    }
    return embedLocalTextSync(query)
  }

  async function prepareTextEmbedding(
    text: string,
    triggers?: readonly string[] | null,
  ): Promise<ParsedEmbedding> {
    const normalized = normalizeTriggers(triggers)
    return embedLocalTextAsync(composeEmbeddingText(text, normalized))
  }

  function resolveImmediateEmbedding(
    composed: string,
    tier: MemoryTier,
  ): { emb: ParsedEmbedding | null; blob: Buffer | null; modelKey: string | null } {
    const cached = peekCachedLocalEmbedding(composed)
    const emb = cached ?? (tier === 'episodic' ? embedLocalTextSync(composed) : null)
    return emb
      ? { emb, blob: serializeEmbedding(emb), modelKey: emb.modelKey }
      : { emb: null, blob: null, modelKey: null }
  }

  async function prepareLocalDocEmbeddings(): Promise<void> {
    while (db.open) {
      const missing = db
        .prepare(
          "SELECT id, text, triggers FROM memories WHERE status = 'active' AND embedding IS NULL LIMIT 64",
        )
        .all() as { id: string; text: string; triggers: string }[]
      if (!missing.length) return
      const composed = missing.map((m) => {
        let trigs: string[] = []
        try {
          const p = JSON.parse(m.triggers)
          if (Array.isArray(p)) trigs = p.filter((x): x is string => typeof x === 'string')
        } catch {}
        return composeEmbeddingText(m.text, trigs)
      })
      const batch = await embedLocalBatchAsync(composed)
      if (!db.open || batch.length !== missing.length) return
      const stmt = db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
      db.transaction(() => {
        for (let i = 0; i < missing.length; i++) {
          const emb = batch[i]!
          stmt.run(serializeEmbedding(emb), emb.modelKey, missing[i]!.id)
          docEmbeddingCache.set(missing[i]!.id, emb)
          localFallbackCache.set(missing[i]!.id, emb)
        }
      }).immediate()
      if (missing.length < 64) return
    }
  }

  async function prepareQueryEmbedding(query: string, signal?: AbortSignal): Promise<void> {
    const trimmed = query.trim()
    if (!trimmed) return
    const cloud = options.embedding
    const conn = cloud?.connection()
    if (cloud && conn) {
      const cloudKey = `cloud:${conn.base}|${conn.model}`
      let cloudReady = Boolean(getCachedCloudQueryEmbedding(trimmed, cloudKey))
      if (!cloudReady) {
        const qRes = await cloud.embed([trimmed], signal)
        if (qRes && qRes.vectors[0]) {
          cacheCloudQueryEmbedding(trimmed, qRes.modelKey, qRes.vectors[0])
          cloudReady = true
        }
      }
      if (cloudReady) {
        if (!db.open) return
        const missing = db
          .prepare(
            "SELECT id, text, triggers FROM memories WHERE status = 'active' AND (embeddingModel IS NULL OR embeddingModel != ?) LIMIT 64",
          )
          .all(cloudKey) as { id: string; text: string; triggers: string }[]
        if (!missing.length) return
        const texts = missing.map((m) => {
          let trigs: string[] = []
          try {
            const p = JSON.parse(m.triggers)
            if (Array.isArray(p)) trigs = p.filter((x): x is string => typeof x === 'string')
          } catch {}
          return composeEmbeddingText(m.text, trigs)
        })
        const batch = await cloud.embed(texts, signal)
        if (!batch || batch.vectors.length !== missing.length || !db.open) return
        const stmt = db.prepare(
          'UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?',
        )
        db.transaction(() => {
          for (let i = 0; i < missing.length; i++) {
            const vec = batch.vectors[i]!
            const parsed: ParsedEmbedding = {
              kind: 'cloud_dense',
              dim: vec.length,
              dense: vec,
              tokens: [],
              modelKey: batch.modelKey,
            }
            stmt.run(serializeEmbedding(parsed), batch.modelKey, missing[i]!.id)
            docEmbeddingCache.set(missing[i]!.id, parsed)
          }
        }).immediate()
        return
      }
    }
    await embedLocalTextAsync(trimmed)
    await prepareLocalDocEmbeddings()
  }

  async function syncEmbeddings(): Promise<void> {
    if (pendingCloudTasks.size > 0) {
      await Promise.allSettled([...pendingCloudTasks])
    }
  }

  function from(id: string) {
    const row = db.prepare('SELECT * FROM memories WHERE id=?').get(id)
    return row ? currentRecord(row, Date.now()) : null
  }

  function list() {
    const now = Date.now()
    return db
      .prepare('SELECT * FROM memories ORDER BY rowid DESC')
      .all()
      .map((row) => currentRecord(row, now))
  }

  function suppress(text: string, reason: string, at: number) {
    const key = fingerprint(text)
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
            .prepare("SELECT * FROM memories WHERE scope='global' AND scopeRef IS NULL")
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
    const count = (status: string) => rows.filter((row) => row.status === status).length
    const active = count('active')
    const expired = count('expired')
    const superseded = count('superseded')
    const forgotten = count('forgotten')
    const sourceTurns = new Set(rows.map((row) => row.sourceTurn).filter(Boolean)).size
    const materials = new Set(rows.map((row) => row.materialVersion).filter(Boolean)).size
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
        '索引：同步清理对应的全文与语义向量索引；之后重建只会读取剩余有效记忆。',
        '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理；已发送给模型提供方的请求无法撤回。',
        '对话：保留原消息与附件，只删除所选范围的个人记忆原文。',
        '防重建：保留不可逆的事实抑制指纹，使迟到提取任务不能重新写入这些记忆。',
      ],
    })
  }

  function consider(
    input: MemoryInputValue,
    callOptions: { fresh?: boolean; origin?: MemoryOrigin } = {},
  ) {
    const origin: MemoryOrigin = callOptions.origin ?? input.origin ?? 'owner'
    if (origin === 'owner' && input.source !== 'user')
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
    if (suppressedAt !== null && !callOptions.fresh && !(spokenAt !== undefined && spokenAt > suppressedAt))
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
    if (origin === 'owner' && input.sourceTurn) {
      const question = db
        .prepare('SELECT question FROM turns WHERE id=?')
        .pluck()
        .get(input.sourceTurn) as string | undefined
      if (typeof question !== 'string' || !verifyOwnerQuote(question, input.quote))
        return MemoryConsiderResult.parse({
          status: 'rejected',
          memory: null,
          reason: '异步候选必须能在用户原话中逐字核验',
        })
    }
    if (origin !== 'owner' && input.supersedes) {
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '外部线索与模型推断不得覆盖或取代已有记忆',
      })
    }

    const rejection = /不感兴趣|没兴趣|不喜欢|不要推荐|不合适/.test(input.quote + input.text)
    const explicitDurable = /绝对不要|千万不要|绝不|从不|永远不|一律不/.test(input.quote)
    const longTerm = /以后|长期|一直|始终|今后/.test(input.quote + input.text) && /我/.test(input.quote + input.text)

    let scope = input.scope
    if (origin !== 'owner') {
      scope = input.delegation ? 'delegation' : (input.scope ?? 'global')
    } else if (!scope) {
      if (input.tier === 'episodic') scope = input.delegation ? 'delegation' : 'global'
      else if (rejection) scope = 'exchange'
      else if (longTerm) scope = 'global'
      else
        return MemoryConsiderResult.parse({
          status: 'clarify',
          memory: null,
          reason: '请确认这是只影响当前交流、当前委托还是长期偏好',
        })
    }

    if (origin === 'owner' && input.tier === undefined) {
      if (scope === 'global' && !input.scope && !longTerm)
        return MemoryConsiderResult.parse({
          status: 'clarify',
          memory: null,
          reason: '长期记忆需要用户明确、稳定的陈述',
        })
      if (scope === 'global' && input.scope === 'global' && rejection && !explicitDurable)
        return MemoryConsiderResult.parse({
          status: 'clarify',
          memory: null,
          reason: '一次拒绝通常只影响当前对象，请确认是否要设为长期偏好',
        })
    }

    if (scope === 'delegation' && !input.delegation)
      return MemoryConsiderResult.parse({
        status: 'clarify',
        memory: null,
        reason: '请指定这条偏好所属的委托',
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

    const tier: MemoryTier =
      origin !== 'owner' || scope !== 'global' || input.validUntil !== undefined
        ? 'episodic'
        : (input.tier ?? 'core')

    const triggers = normalizeTriggers(input.triggers)
    const importance = Math.min(10, Math.max(1, Math.round(input.importance ?? 5)))
    const requestedTopicKey = normalizeTopicKey(input.topicKey)
    const effectiveTopicKey =
      tier === 'core' && origin === 'owner'
        ? (requestedTopicKey ?? inferCoreTopicKey(input.text))
        : requestedTopicKey

    const composedText = composeEmbeddingText(input.text, triggers)
    const immediateEmb = resolveImmediateEmbedding(composedText, tier)

    const now = Date.now()
    const id = randomUUID()
    const stored = db.transaction(() => {
      const explicitOld = input.supersedes ? from(input.supersedes) : null
      if (input.supersedes && (!explicitOld || explicitOld.status !== 'active')) {
        return null
      }

      const topicOldRow =
        tier === 'core' && origin === 'owner' && effectiveTopicKey
          ? (db
              .prepare(
                "SELECT * FROM memories WHERE status='active' AND tier='core' AND origin='owner' AND topicKey=?",
              )
              .get(effectiveTopicKey) as unknown)
          : undefined
      const topicOld = topicOldRow ? currentRecord(topicOldRow, now) : null

      const toSupersede: (typeof MemoryRecord._output)[] = []
      if (explicitOld && explicitOld.status === 'active') toSupersede.push(explicitOld)
      if (topicOld && topicOld.status === 'active' && topicOld.id !== explicitOld?.id) {
        toSupersede.push(topicOld)
      }

      for (const oldItem of toSupersede) {
        db.prepare(
          "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?",
        ).run(now, id, oldItem.id)
        if (oldItem.text.trim().toLowerCase() !== input.text.trim().toLowerCase()) {
          suppress(oldItem.text, 'superseded', now)
        }
      }

      const primaryOld = explicitOld ?? topicOld
      const finalTopicKey =
        tier === 'core' && origin === 'owner'
          ? (effectiveTopicKey ?? primaryOld?.topicKey ?? null)
          : effectiveTopicKey

      const reviewAt =
        scope !== 'global'
          ? null
          : input.reviewDays
            ? now + input.reviewDays * DAY
            : explicitOld?.reviewAt
              ? now + REVIEW_DAYS * DAY
              : null
      const expiresAt =
        explicitOld?.expiresAt == null
          ? (input.validUntil ?? null)
          : Math.min(explicitOld.expiresAt, input.validUntil ?? explicitOld.expiresAt)

      db.prepare(
        `INSERT INTO memories(
          id,scope,scopeRef,tier,origin,topicKey,supersededBy,importance,triggers,
          text,quote,source,sourceTurn,status,supersedes,validFrom,validUntil,expiresAt,
          materialVersion,reviewAt,created,embedding,embeddingModel
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        id,
        scope,
        scopeRef,
        tier,
        origin,
        finalTopicKey,
        null,
        importance,
        JSON.stringify(triggers),
        input.text,
        input.quote,
        origin === 'owner' ? input.source : 'model',
        input.sourceTurn ?? null,
        'active',
        primaryOld?.id ?? null,
        now,
        expiresAt,
        expiresAt,
        input.materialVersion ?? null,
        reviewAt,
        now,
        immediateEmb.blob,
        immediateEmb.modelKey,
      )
      syncMemoryFts(id)
      return id
    }).immediate()

    if (!stored)
      return MemoryConsiderResult.parse({
        status: 'rejected',
        memory: null,
        reason: '要取代的记忆不存在或已不再生效',
      })

    if (immediateEmb.emb) {
      docEmbeddingCache.set(id, immediateEmb.emb)
      localFallbackCache.set(id, immediateEmb.emb)
    }
    scheduleCloudBackfill(id, composedText)
    if (callOptions.fresh) bumpRevocation()

    return MemoryConsiderResult.parse({
      status: 'stored',
      memory: from(id),
      reason: null,
    })
  }

  function supersede(
    id: string,
    text: string,
    quote: string,
    extra: { topicKey?: string; triggers?: string[] } = {},
  ) {
    const triggers = extra.triggers ? normalizeTriggers(extra.triggers) : null
    const result = db.transaction(() => {
      const old = from(id)
      if (!old || old.status !== 'active') return null
      const now = Date.now()
      const next = randomUUID()
      const finalTriggers = triggers ?? old.triggers
      const composedNext = composeEmbeddingText(text, finalTriggers)
      const immediateNextEmb = resolveImmediateEmbedding(composedNext, old.tier)
      const nextTopicKey =
        old.tier === 'core' && old.origin === 'owner'
          ? (normalizeTopicKey(extra.topicKey) ?? old.topicKey ?? inferCoreTopicKey(text))
          : (normalizeTopicKey(extra.topicKey) ?? old.topicKey)

      db.prepare(
        "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=? AND status!='forgotten'",
      ).run(now, next, id)
      if (old.text.trim().toLowerCase() !== text.trim().toLowerCase()) {
        suppress(old.text, 'superseded', now)
      }

      if (old.tier === 'core' && old.origin === 'owner' && nextTopicKey) {
        const others = db
          .prepare(
            "SELECT id,text FROM memories WHERE status='active' AND tier='core' AND origin='owner' AND topicKey=? AND id!=?",
          )
          .all(nextTopicKey, id) as { id: string; text: string }[]
        for (const other of others) {
          db.prepare(
            "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?",
          ).run(now, next, other.id)
          if (other.text.trim().toLowerCase() !== text.trim().toLowerCase()) {
            suppress(other.text, 'superseded', now)
          }
        }
      }

      db.prepare(
        `INSERT INTO memories(
          id,scope,scopeRef,tier,origin,topicKey,supersededBy,importance,triggers,
          text,quote,source,status,supersedes,validFrom,validUntil,expiresAt,
          materialVersion,reviewAt,created,embedding,embeddingModel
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
        now,
        old.expiresAt,
        old.expiresAt,
        old.materialVersion,
        old.reviewAt === null ? null : now + REVIEW_DAYS * DAY,
        now,
        immediateNextEmb.blob,
        immediateNextEmb.modelKey,
      )
      syncMemoryFts(next)
      if (immediateNextEmb.emb) {
        docEmbeddingCache.set(next, immediateNextEmb.emb)
        localFallbackCache.set(next, immediateNextEmb.emb)
      }
      scheduleCloudBackfill(next, composedNext)
      return from(next)
    }).immediate()
    if (result) bumpRevocation()
    return result
  }

  function updateInline(id: string, input: typeof MemoryInlineUpdate._output) {
    const updated = db.transaction(() => {
      const current = from(id)
      if (!current || current.status !== 'active') return null
      const now = Date.now()
      const nextText = input.text.trim()
      const nextTriggers = input.triggers ? normalizeTriggers(input.triggers) : current.triggers
      const nextImportance =
        input.importance !== undefined
          ? Math.min(10, Math.max(1, Math.round(input.importance)))
          : current.importance
      const nextExpiresAt =
        input.validUntil !== undefined ? input.validUntil : current.expiresAt
      const nextTier: MemoryTier =
        current.origin !== 'owner' || current.scope !== 'global' || nextExpiresAt !== null
          ? 'episodic'
          : current.tier
      const requestedKey =
        input.topicKey !== undefined ? normalizeTopicKey(input.topicKey) : current.topicKey
      const nextTopicKey =
        nextTier === 'core' && current.origin === 'owner'
          ? (requestedKey ?? inferCoreTopicKey(nextText))
          : requestedKey

      if (nextTier === 'core' && current.origin === 'owner' && nextTopicKey) {
        const others = db
          .prepare(
            "SELECT id,text FROM memories WHERE status='active' AND tier='core' AND origin='owner' AND topicKey=? AND id!=?",
          )
          .all(nextTopicKey, id) as { id: string; text: string }[]
        for (const other of others) {
          db.prepare(
            "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?",
          ).run(now, id, other.id)
          if (other.text.trim().toLowerCase() !== nextText.toLowerCase()) {
            suppress(other.text, 'superseded', now)
          }
        }
      }

      const composedInline = composeEmbeddingText(nextText, nextTriggers)
      const immediateInlineEmb = resolveImmediateEmbedding(composedInline, nextTier)
      const nextQuote =
        current.sourceTurn === null && current.quote === current.text ? nextText : current.quote

      db.prepare(
        `UPDATE memories
         SET text = ?, quote = ?, tier = ?, topicKey = ?, importance = ?, triggers = ?,
             validUntil = ?, expiresAt = ?, embedding = ?, embeddingModel = ?
         WHERE id = ? AND status = 'active'`,
      ).run(
        nextText,
        nextQuote,
        nextTier,
        nextTopicKey,
        nextImportance,
        JSON.stringify(nextTriggers),
        nextExpiresAt,
        nextExpiresAt,
        immediateInlineEmb.blob,
        immediateInlineEmb.modelKey,
        id,
      )
      syncMemoryFts(id)
      if (immediateInlineEmb.emb) {
        docEmbeddingCache.set(id, immediateInlineEmb.emb)
        localFallbackCache.set(id, immediateInlineEmb.emb)
      } else {
        docEmbeddingCache.delete(id)
        localFallbackCache.delete(id)
      }
      scheduleCloudBackfill(id, composedInline)
      return from(id)
    }).immediate()
    if (updated) bumpRevocation()
    return updated
  }

  function promote(id: string, input: { topicKey?: string; text?: string } = {}) {
    const promoted = db.transaction(() => {
      const current = from(id)
      if (!current || current.status !== 'active') return null
      const now = Date.now()
      const nextText = input.text?.trim() || current.text
      const nextTopicKey =
        normalizeTopicKey(input.topicKey) ?? current.topicKey ?? inferCoreTopicKey(nextText)

      let supersededPriorId: string | null = current.supersedes
      if (nextTopicKey) {
        const others = db
          .prepare(
            "SELECT id,text FROM memories WHERE status='active' AND tier='core' AND origin='owner' AND topicKey=? AND id!=?",
          )
          .all(nextTopicKey, id) as { id: string; text: string }[]
        for (const other of others) {
          db.prepare(
            "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?",
          ).run(now, id, other.id)
          supersededPriorId = other.id
          if (other.text.trim().toLowerCase() !== nextText.toLowerCase()) {
            suppress(other.text, 'superseded', now)
          }
        }
      }

      const composedPromoted = composeEmbeddingText(nextText, current.triggers)
      const immediatePromotedEmb = resolveImmediateEmbedding(composedPromoted, 'core')

      db.prepare(
        `UPDATE memories
         SET scope = 'global', scopeRef = NULL, tier = 'core', origin = 'owner',
             source = 'user', topicKey = ?, text = ?, supersedes = ?,
             validUntil = NULL, expiresAt = NULL, reviewAt = NULL,
             embedding = ?, embeddingModel = ?
         WHERE id = ? AND status = 'active'`,
      ).run(
        nextTopicKey,
        nextText,
        supersededPriorId,
        immediatePromotedEmb.blob,
        immediatePromotedEmb.modelKey,
        id,
      )
      syncMemoryFts(id)
      if (immediatePromotedEmb.emb) {
        docEmbeddingCache.set(id, immediatePromotedEmb.emb)
        localFallbackCache.set(id, immediatePromotedEmb.emb)
      } else {
        docEmbeddingCache.delete(id)
        localFallbackCache.delete(id)
      }
      scheduleCloudBackfill(id, composedPromoted)
      return from(id)
    }).immediate()
    if (promoted) bumpRevocation()
    return promoted
  }

  function review(id: string) {
    const item = from(id)
    if (!item || item.status !== 'active' || item.reviewAt === null) return null
    db.prepare("UPDATE memories SET reviewAt=? WHERE id=? AND status='active'").run(
      Date.now() + REVIEW_DAYS * DAY,
      id,
    )
    return from(id)
  }

  function forget(id: string, turn?: string) {
    const ok = db.transaction(() => {
      const item = from(id)
      if (!item || item.status === 'forgotten') return false
      const now = Date.now()
      db.prepare(
        "UPDATE memories SET status='forgotten',validUntil=?,forgottenTurn=COALESCE(?,forgottenTurn) WHERE id=? AND status!='forgotten'",
      ).run(Math.min(item.validUntil ?? now, now), turn ?? null, id)
      suppress(item.text, 'forgotten', now)
      return true
    }).immediate()
    if (ok) bumpRevocation()
    return ok
  }

  function restore(id: string) {
    const restored = db.transaction(() => {
      const item = from(id)
      const now = Date.now()
      if (!item || item.status === 'active' || (item.expiresAt !== null && item.expiresAt <= now))
        return null
      const next = db.prepare('SELECT * FROM memories WHERE supersedes=?').get(id) as any
      if (next?.status === 'superseded') return null
      if (next?.status === 'active') {
        db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
          Math.min(next.validUntil ?? now, now),
          next.id,
        )
        suppress(next.text, 'forgotten', now)
      }
      const previous = item.supersedes ? from(item.supersedes) : null
      if (previous?.status === 'active') {
        db.prepare(
          "UPDATE memories SET status='superseded',validUntil=?,supersededBy=? WHERE id=?",
        ).run(now, id, previous.id)
        suppress(previous.text, 'superseded', now)
      }
      if (item.tier === 'core' && item.origin === 'owner' && item.topicKey) {
        const conflicts = db
          .prepare(
            "SELECT id,text,validUntil FROM memories WHERE status='active' AND tier='core' AND origin='owner' AND topicKey=? AND id!=?",
          )
          .all(item.topicKey, id) as { id: string; text: string; validUntil: number | null }[]
        for (const c of conflicts) {
          db.prepare("UPDATE memories SET status='forgotten',validUntil=? WHERE id=?").run(
            Math.min(c.validUntil ?? now, now),
            c.id,
          )
          suppress(c.text, 'forgotten', now)
        }
      }
      db.prepare(
        "UPDATE memories SET status='active',validUntil=expiresAt,supersededBy=NULL WHERE id=?",
      ).run(id)
      db.prepare('DELETE FROM memory_suppressions WHERE fingerprint=?').run(fingerprint(item.text))
      return from(id)
    }).immediate()
    if (restored) bumpRevocation()
    return restored
  }

  function remove(
    input: {
      scope: 'exchange' | 'delegation' | 'global'
      scopeRef?: string | null
    },
    confirm: boolean,
  ) {
    if (!confirm) return 400
    const status = db.transaction(() => {
      const rows = scopeRows(input)
      if (!rows.length) return 404
      const now = Date.now()
      for (const row of rows) {
        suppress(row.text, 'deleted', now)
        docEmbeddingCache.delete(row.id)
        localFallbackCache.delete(row.id)
        db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(row.id)
      }
      if (input.scope === 'global')
        db.prepare("DELETE FROM memories WHERE scope='global' AND scopeRef IS NULL").run()
      else
        db.prepare('DELETE FROM memories WHERE scope=? AND scopeRef=?').run(
          input.scope,
          input.scopeRef,
        )
      return 204
    }).immediate()
    if (status === 204) bumpRevocation()
    return status
  }

  function removeOne(id: string) {
    const removed = db.transaction(() => {
      const row = db.prepare('SELECT id,text FROM memories WHERE id=?').get(id) as
        | { id: string; text: string }
        | undefined
      if (!row) return false
      suppress(row.text, 'deleted', Date.now())
      db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id)
      db.prepare('DELETE FROM memories WHERE id=?').run(id)
      docEmbeddingCache.delete(id)
      localFallbackCache.delete(id)
      return true
    }).immediate()
    if (removed) bumpRevocation()
    return removed
  }

  function resolve(
    input: {
      delegation?: string
      exchange?: string
      at?: number
    } = {},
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
    return { at, memories: rows.map(record) }
  }

  type ModelScope = {
    delegation?: string
    exchange?: string
    at?: number
    tier?: MemoryTier
  }

  function* modelCandidates(input: ModelScope = {}) {
    const at = input.at ?? Date.now()
    const rows = db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND (? IS NULL OR m.tier=?)
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC, m.rowid DESC`,
      )
      .iterate(
        at,
        at,
        input.delegation ?? null,
        input.exchange ?? null,
        input.tier ?? null,
        input.tier ?? null,
      )
    for (const row of rows) {
      const item = record(row)
      if (item.materialVersion && !materialAvailable?.(item.materialVersion, true)) continue
      yield item
    }
  }

  function ftsBoostMap(query: string): Map<string, number> {
    const map = new Map<string, number>()
    const tokens = ftsQueryTokens(query)
    if (!tokens.length) return map
    const matchExpr = tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' OR ')
    try {
      const rows = db
        .prepare(
          `SELECT memory_id AS id, -bm25(memories_fts, 0.0, 2.5, 2.0, 1.4) AS score
           FROM memories_fts
           WHERE memories_fts MATCH ?
           LIMIT 64`,
        )
        .all(matchExpr) as { id: string; score: number }[]
      for (const row of rows) {
        if (Number.isFinite(row.score) && row.score > 0) {
          map.set(row.id, row.score)
        }
      }
    } catch {}
    return map
  }

  function recall(input: {
    query: string
    tier?: MemoryTier
    delegation?: string
    exchange?: string
    at?: number
    limit?: number
    budgetChars?: number
    minRelevance?: number
    mmrLambda?: number
    renderLength?: (item: typeof MemoryRecord._output) => number
  }): {
    items: HybridScoredItem<typeof MemoryRecord._output>[]
    omitted: boolean
  } {
    const now = input.at ?? Date.now()
    const rawCandidates = [...modelCandidates({
      delegation: input.delegation,
      exchange: input.exchange,
      at: now,
      tier: input.tier,
    })]
    if (!rawCandidates.length) return { items: [], omitted: false }

    const queryEmb = resolveQueryEmbeddingSync(input.query)
    const preferKey = queryEmb.kind === 'cloud_dense' ? queryEmb.modelKey : LOCAL_MODEL_KEY
    const ftsScores = ftsBoostMap(input.query)

    const prepared = rawCandidates.map((item) => ({
      item,
      id: item.id,
      text: item.text,
      triggers: item.triggers,
      tier: item.tier,
      validFrom: item.validFrom,
      importance: item.importance,
      embedding: resolveDocumentEmbedding(item, preferKey),
      ftsBoost: ftsScores.get(item.id) ?? 0,
      pinnedBoost: item.scope === 'exchange' || item.scope === 'delegation' ? 0.35 : 0,
    }))

    const { scored } = scoreHybridCandidates(prepared, input.query, queryEmb, now)
    const withLengths = scored.map((entry) => ({
      ...entry,
      renderedLength: input.renderLength ? input.renderLength(entry.item) : entry.item.text.length,
    }))

    const { selected, omitted } = mmrSelectWithBudget(withLengths, {
      budgetChars: input.budgetChars ?? 4000,
      limit: input.limit,
      minRelevance: input.minRelevance ?? 0,
      lambda: input.mmrLambda ?? 0.75,
    })

    return { items: selected, omitted }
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
          item.sourceTurn ?? (item.scope === 'exchange' ? item.scopeRef : null)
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

  function suppressed(text: string) {
    return Boolean(
      db.prepare('SELECT 1 FROM memory_suppressions WHERE fingerprint=?').get(fingerprint(text)),
    )
  }

  async function considerAsync(
    input: MemoryInputValue,
    callOptions: { fresh?: boolean; origin?: MemoryOrigin } = {},
  ) {
    await prepareTextEmbedding(input.text, input.triggers)
    return consider(input, callOptions)
  }

  async function recallAsync(input: Parameters<typeof recall>[0]) {
    await prepareQueryEmbedding(input.query)
    return recall(input)
  }

  return {
    list,
    consider,
    considerAsync,
    suppressed,
    supersede,
    updateInline,
    promote,
    review,
    forget,
    restore,
    impact,
    remove,
    removeOne,
    resolve,
    modelCandidates,
    contextForModel,
    history,
    rebuild,
    recall,
    recallAsync,
    resolveDocumentEmbedding,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
    syncEmbeddings,
    revocationVersion: () => revocationCounter,
  }
}

export type MemoryService = ReturnType<typeof openMemory>
