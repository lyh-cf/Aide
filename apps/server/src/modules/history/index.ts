import type Database from 'better-sqlite3'
import { HistoryResult } from '@aide/contracts'
import { cjkBigrams, ftsQueryTokens, keywordFeatures } from '../../keywords.js'
import type { DelegationService } from '../delegation/index.js'
import type { MaterialService } from '../materials/index.js'
import type { MemoryService } from '../memory/index.js'
import type { ResearchService } from '../research/index.js'

type Evidence = typeof HistoryResult._output['evidence'][number]
type Temporal = 'then' | 'now' | 'compare'
type Terms = {
  goal: string
  source: string
  budget: number
  deliverable: string
  acceptance: string
  stop: string
}
type TurnRow = {
  id: string
  question: string
  answer: string
  created: number
}
type SearchContext = { at: number; day?: string; forModel?: boolean }
type Candidate = {
  id: string
  kind: Evidence['kind']
  objectId: string
  version: string | null
  delegation: string | null
  label: string
  text: string
  excerpt?: string
  at: number
  available: boolean
  decision: 'accepted' | 'rejected' | null
}

const minimumEvidenceScore = 2.5
const finality = /决定|确认|采纳|接受|否决|敲定|选定|拍板|定了/
const scopeNames = { global: '长期', delegation: '委托', exchange: '当前交流' } as const

function normalizeText(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function formatTime(at: number) {
  return at > 0
    ? new Date(at).toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    : '时间未知'
}

function truncate(text: string, query = '', max = 700) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const lower = clean.toLowerCase()
  const probes = [
    normalizeText(query),
    ...[...keywordFeatures(query)].sort((left, right) => right.length - left.length),
  ].filter((probe) => probe.length >= 2)
  const index = probes.map((probe) => lower.indexOf(probe)).filter((value) => value >= 0)[0]
  if (index === undefined) return clean.slice(0, max)
  const start = Math.max(0, index - 100)
  return (start ? '…' : '') + clean.slice(start, start + max)
}

function termsText(terms: Terms) {
  return [
    terms.goal,
    terms.source,
    `预算 ${terms.budget}`,
    terms.deliverable,
    terms.acceptance,
    terms.stop,
  ].join(' ')
}

function originalTime(db: Database.Database, turnId: string) {
  return Number(db.prepare('SELECT created FROM turns WHERE id=?').pluck().get(turnId) ?? 0)
}

function quoted(text: string) {
  return '\n\n' + text.split('\n').map((line) => (line ? '> ' + line : '>')).join('\n') + '\n\n'
}

export function openHistory(
  db: Database.Database,
  dependencies: {
    delegations: Pick<DelegationService, 'listScheduled'>
    materials: MaterialService
    research: ResearchService
    memory: MemoryService
  },
) {
  const { delegations, materials, research, memory } = dependencies

  function insufficient(temporal: Temporal): typeof HistoryResult._output {
    return HistoryResult.parse({
      status: 'insufficient',
      answer: '在当前授权、作用范围和时间有效记录中，没有找到足够可靠的依据。',
      gap: '未找到可核对来源；已过滤撤销资料、遗忘/删除记忆和其他委托范围。',
      temporal,
      evidence: [],
      choices: [],
    })
  }

  function ambiguity(question: string) {
    const query = normalizeText(question)
    if (query.length < 2) return []
    const matches = delegations.listScheduled().filter((delegation) => {
      const names = [
        delegation.terms.goal,
        ...delegation.revisions.map((revision) => revision.terms.goal),
      ].map(normalizeText)
      return names.some((name) => name.length >= 2 && (name.includes(query) || query.includes(name)))
    })
    if (matches.length < 2) return []
    return matches.map((delegation) => ({
      reference: {
        kind: 'delegation' as const,
        id: delegation.id,
        version: String(delegation.revision || 0),
      },
      label: `${delegation.terms.goal} · ${delegation.terms.source || delegation.id.slice(0, 8)}`,
      detail: `委托 v${delegation.revision || 0} · ${delegation.state} · ${formatTime(originalTime(db, delegation.origin))}`,
    }))
  }

  function* candidates(context: SearchContext): Generator<Candidate> {
    const rows = db
      .prepare(
        `SELECT t.id,t.question,t.answer,t.created
         FROM turns t
         WHERE t.memoryDisabled!=1 AND (t.history IS NULL OR t.history='')
           AND (t.state='done' OR t.answer!='')
         ORDER BY t.rowid`,
      )
      .iterate()
    for (const turn of rows as Iterable<TurnRow>) {
      yield {
        id: 'message:' + turn.id,
        kind: 'message',
        objectId: turn.id,
        version: null,
        delegation: null,
        label: '消息 · ' + turn.question.slice(0, 36),
        text: [turn.question, turn.answer].join('\n'),
        at: turn.created,
        available: true,
        decision: null,
      }
    }
    const tasks = delegations.listScheduled()
    for (const delegation of tasks) {
      for (const revision of delegation.revisions)
        yield {
          id: `delegation:${delegation.id}:${revision.revision}`,
          kind: 'delegation',
          objectId: delegation.id,
          version: String(revision.revision),
          delegation: delegation.id,
          label: `委托 v${revision.revision} · ${revision.terms.goal}`,
          text: termsText(revision.terms) + ' ' + delegation.state,
          at: revision.created,
          available: true,
          decision: 'accepted',
        }
    }
    for (const material of materials.list()) {
      for (const version of material.versions) {
        if (context.forModel && (version.id !== material.current?.id || !version.allowModel)) continue
        const read = materials.readVersion(version.id)
        if (!read) continue
        yield {
          id: 'material:' + version.id,
          kind: 'material',
          objectId: material.id,
          version: version.id,
          delegation: null,
          label: `资料 ${material.name} v${version.version}`,
          text: read.text,
          at: version.created,
          available: true,
          decision: null,
        }
      }
    }
    for (const delegation of tasks) {
      const versions = research.status(delegation.id)?.versions ?? []
      for (const [index, version] of versions.entries()) {
        const report = research.report(delegation.id, version.id)
        if (!report) continue
        yield {
          id: 'report:' + version.id,
          kind: 'report',
          objectId: delegation.id,
          version: version.id,
          delegation: delegation.id,
          label: `报告 v${versions.length - index} · ${delegation.terms.goal}`,
          text: report.markdown,
          at: version.created,
          available: true,
          decision: null,
        }
      }
    }
    const memories = context.forModel
      ? memory.modelCandidates({ at: context.at })
      : memory.history({ at: context.at }).memories
    for (const item of memories) {
      yield {
        id: 'memory:' + item.id,
        kind: 'memory',
        objectId: item.id,
        version: null,
        delegation: item.scope === 'delegation' ? item.scopeRef : null,
        label: `个人记忆 · ${scopeNames[item.scope]} · ${formatTime(item.validFrom)}`,
        text: `${item.text}\n${item.quote}`,
        excerpt: item.text === item.quote ? item.text : undefined,
        at: item.validFrom,
        available: true,
        decision: null,
      }
    }
  }

  function search(question: string, context: SearchContext) {
    const features = keywordFeatures(question)
    if (!features.size && !context.day) return []
    const phrase = normalizeText(question)
    const pairsOnly = [...features].every((term) => /^[\u4e00-\u9fff]{2}$/.test(term))
    function matches(text: string) {
      if (pairsOnly) return (term: string) => text.includes(term)
      const terms = keywordFeatures(text)
      return (term: string) => terms.has(term)
    }
    function containsPhrase(text: string) {
      if (phrase.length < 2) return false
      const lower = text.toLowerCase()
      return lower.includes(phrase) || (lower.includes(phrase[0]!) && normalizeText(lower).includes(phrase))
    }
    const day = context.day ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }) : null
    const documentFrequency = new Map<string, number>()
    let total = 0
    for (const item of candidates(context)) {
      if (day && day.format(item.at) !== context.day) continue
      total++
      const has = matches(item.text)
      for (const feature of features) {
        if (has(feature)) documentFrequency.set(feature, (documentFrequency.get(feature) ?? 0) + 1)
      }
    }
    const weights = [...features].map((feature) => ({
      feature,
      weight: Math.log((total + 1) / ((documentFrequency.get(feature) ?? 0) + 1)) + 1,
    }))
    type Hit = { item: Candidate; score: number }
    const compare = (left: Hit, right: Hit) =>
      right.score - left.score || right.item.at - left.item.at || left.item.id.localeCompare(right.item.id)
    const best: Hit[] = []
    for (const item of candidates(context)) {
      if (day && day.format(item.at) !== context.day) continue
      const has = matches(item.text)
      let score = 0
      for (const { feature, weight } of weights) if (has(feature)) score += weight
      if (containsPhrase(item.text)) score += 4
      if (!day && score < minimumEvidenceScore) continue
      const hit = { item, score }
      if (best.length === 5 && compare(hit, best[4]!) >= 0) continue
      const previous = best.findIndex((row) => row.item.kind === item.kind && row.item.objectId === item.objectId)
      if (previous >= 0) {
        if (compare(hit, best[previous]!) >= 0) continue
        best.splice(previous, 1)
      }
      best.push(hit)
      best.sort(compare)
      if (best.length > 5) best.pop()
    }
    return best.map(({ item }) => ({
      id: item.id,
      kind: item.kind,
      objectId: item.objectId,
      version: item.version,
      delegation: item.delegation,
      label: item.label,
      snippet: truncate(item.excerpt ?? item.text, question, 700),
      at: item.at,
      available: item.available,
      decision: item.decision,
    }))
  }

  function ask(input: {
    question: string
    temporal?: Temporal
    auto?: boolean
    day?: string
    forModel?: boolean
  }): typeof HistoryResult._output {
    const temporal = input.temporal ?? 'now'
    const choices = ambiguity(input.question)
    if (choices.length > 1)
      return HistoryResult.parse({
        status: 'ambiguous',
        answer: `找到 ${choices.length} 个同名或同样相关的委托，请先确认指向：${choices.map((item) => item.label).join('；')}`,
        gap: '指向不明，未自动选择或修改任何委托。',
        temporal,
        evidence: [],
        choices,
      })
    const hits = search(input.question, { at: Date.now(), day: input.day, forModel: input.forModel })
    if (!hits.length) return insufficient(temporal)
    const hasDecision = hits.some((item) => item.decision !== null)
    if (finality.test(input.question) && !hasDecision) {
      const top = hits[0]!
      return HistoryResult.parse({
        status: 'insufficient',
        answer: `找到 ${hits.length} 条相关历史内容，但没有可核验的接受、否决或已确认约定；最相关的是${top.label}（${formatTime(top.at)}）：${top.snippet}`,
        gap: '仅找到相关历史内容，没有可核验的最终决定记录。',
        temporal,
        evidence: hits,
        choices: [],
      })
    }
    const top = hits[0]!
    const decision = top.decision === 'accepted' ? '（已确认约定）' : ''
    const source = top.kind === 'memory' ? top.label : `${top.label}（${formatTime(top.at)}）`
    return HistoryResult.parse({
      status: 'related',
      answer: `找到 ${hits.length} 条相关记录。首条是${source}${decision}。${quoted(top.snippet).trimEnd()}`,
      gap: '相关记录未必包含你问的细节。',
      temporal,
      evidence: hits,
      choices: [],
    })
  }

  return {
    ask,
    sessionSearch: (input: SessionSearchInput) => sessionSearch(db, input),
  }
}

export type HistoryService = ReturnType<typeof openHistory>

export type SessionSearchInput = {
  query?: string | null
  scope?: 'topic' | 'all' | null
  currentTopic?: number
  excludeTurnId?: string | null
  aroundTurnId?: string | null
  window?: number | null
  limit?: number | null
}

export type SessionSearchHit = {
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: boolean
  created: number
  score: number
  questionSnippet: string
  answerSnippet: string
}

export type SessionWindowTurn = {
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: boolean
  created: number
  isTarget: boolean
  question: string
  answer: string
}

export type SessionSearchResult = {
  mode: 'query' | 'window'
  hits: SessionSearchHit[]
  windowTurns: SessionWindowTurn[]
}

function isLegacyLocalHistoryRow(history: string | null): boolean {
  if (!history) return false
  try {
    const parsed = JSON.parse(history) as { request?: unknown }
    return Boolean(parsed && typeof parsed === 'object' && parsed.request !== undefined && parsed.request !== null)
  } catch {
    return false
  }
}

export function syncTurnSearchIndex(db: Database.Database, turnId: string): void {
  const row = db
    .prepare(
      'SELECT rowid, id, question, answer, state, kind, memoryDisabled, history FROM turns WHERE id = ?',
    )
    .get(turnId) as
    | {
        rowid: number
        id: string
        question: string
        answer: string
        state: string
        kind: string
        memoryDisabled: number
        history: string | null
      }
    | undefined
  if (!row) {
    db.prepare('DELETE FROM turns_fts WHERE turn_id = ?').run(turnId)
    return
  }
  db.prepare('DELETE FROM turns_fts WHERE rowid = ?').run(row.rowid)
  const indexable =
    row.memoryDisabled === 0 &&
    (row.kind === 'chat' || row.kind === 'task') &&
    row.state !== 'writing' &&
    (row.state === 'done' || row.answer !== '') &&
    !isLegacyLocalHistoryRow(row.history)
  if (!indexable) return
  db.prepare(
    'INSERT INTO turns_fts(rowid, turn_id, question, answer, bigrams) VALUES (?, ?, ?, ?, ?)',
  ).run(row.rowid, row.id, row.question, row.answer, cjkBigrams(`${row.question}\n${row.answer}`))
}

export function ensureTurnsFtsIndex(db: Database.Database): void {
  const pending = db
    .prepare(
      "SELECT rowid, turn_id, question, answer FROM turns_fts WHERE bigrams MATCH 'ftspendingbigrams'",
    )
    .all() as { rowid: number; turn_id: string; question: string; answer: string }[]
  if (!pending.length) return
  const del = db.prepare('DELETE FROM turns_fts WHERE rowid = ?')
  const ins = db.prepare(
    'INSERT INTO turns_fts(rowid, turn_id, question, answer, bigrams) VALUES (?, ?, ?, ?, ?)',
  )
  const check = db.prepare('SELECT history FROM turns WHERE rowid = ?').pluck()
  db.transaction(() => {
    for (const row of pending) {
      del.run(row.rowid)
      const history = (check.get(row.rowid) as string | null | undefined) ?? null
      if (isLegacyLocalHistoryRow(history)) continue
      ins.run(
        row.rowid,
        row.turn_id,
        row.question,
        row.answer,
        cjkBigrams(`${row.question}\n${row.answer}`),
      )
    }
  })()
}

type RawFtsCandidate = {
  rowid: number
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: number
  created: number
  question: string
  answer: string
  bm25Score: number
}

export function sessionSearch(
  db: Database.Database,
  input: SessionSearchInput,
): SessionSearchResult {
  ensureTurnsFtsIndex(db)

  if (input.aroundTurnId && input.aroundTurnId.trim()) {
    const targetId = input.aroundTurnId.trim()
    const win = Math.min(5, Math.max(1, Math.trunc(input.window ?? 2)))
    const target = db
      .prepare(
        `SELECT t.rowid AS rowid, t.id AS id, t.topic AS topic, t.memoryDisabled AS memoryDisabled,
                t.kind AS kind, t.compacted AS compacted, t.created AS created,
                t.question AS question, t.answer AS answer, t.history AS history,
                COALESCE(c.title, CASE WHEN t.topic = 1 THEN '主对话' ELSE '话题 ' || t.topic END) AS topicTitle
         FROM turns t
         LEFT JOIN chat_topics c ON c.id = t.topic
         WHERE t.id = ?`,
      )
      .get(targetId) as
      | {
          rowid: number
          id: string
          topic: number
          memoryDisabled: number
          kind: string
          compacted: number
          created: number
          question: string
          answer: string
          history: string | null
          topicTitle: string
        }
      | undefined
    if (
      !target ||
      target.memoryDisabled === 1 ||
      (target.kind !== 'chat' && target.kind !== 'task') ||
      isLegacyLocalHistoryRow(target.history)
    ) {
      return { mode: 'window', hits: [], windowTurns: [] }
    }
    const exclude = input.excludeTurnId && input.excludeTurnId !== target.id ? input.excludeTurnId : ''
    const before = (
      db
        .prepare(
          `SELECT t.rowid AS rowid, t.id AS id, t.topic AS topic, t.kind AS kind,
                  t.compacted AS compacted, t.created AS created, t.question AS question,
                  t.answer AS answer, t.history AS history
           FROM turns t
           WHERE t.topic = ?
             AND t.rowid < ?
             AND t.memoryDisabled = 0
             AND t.kind IN ('chat', 'task')
             AND t.state != 'writing'
             AND (t.state = 'done' OR t.answer != '')
             AND t.id != ?
           ORDER BY t.rowid DESC
           LIMIT ?`,
        )
        .all(target.topic, target.rowid, exclude, win + 4) as {
        rowid: number
        id: string
        topic: number
        kind: 'chat' | 'task'
        compacted: number
        created: number
        question: string
        answer: string
        history: string | null
      }[]
    )
      .filter((r) => !isLegacyLocalHistoryRow(r.history))
      .slice(0, win)
      .reverse()

    const after = (
      db
        .prepare(
          `SELECT t.rowid AS rowid, t.id AS id, t.topic AS topic, t.kind AS kind,
                  t.compacted AS compacted, t.created AS created, t.question AS question,
                  t.answer AS answer, t.history AS history
           FROM turns t
           WHERE t.topic = ?
             AND t.rowid > ?
             AND t.memoryDisabled = 0
             AND t.kind IN ('chat', 'task')
             AND t.state != 'writing'
             AND (t.state = 'done' OR t.answer != '')
             AND t.id != ?
           ORDER BY t.rowid ASC
           LIMIT ?`,
        )
        .all(target.topic, target.rowid, exclude, win + 4) as {
        rowid: number
        id: string
        topic: number
        kind: 'chat' | 'task'
        compacted: number
        created: number
        question: string
        answer: string
        history: string | null
      }[]
    )
      .filter((r) => !isLegacyLocalHistoryRow(r.history))
      .slice(0, win)

    const toWindowTurn = (
      row: {
        id: string
        topic: number
        kind: 'chat' | 'task'
        compacted: number
        created: number
        question: string
        answer: string
      },
      isTarget: boolean,
    ): SessionWindowTurn => ({
      turnId: row.id,
      topicId: row.topic,
      topicTitle: target.topicTitle,
      kind: row.kind,
      compacted: Boolean(row.compacted),
      created: row.created,
      isTarget,
      question: row.question,
      answer: row.answer,
    })

    return {
      mode: 'window',
      hits: [],
      windowTurns: [
        ...before.map((r) => toWindowTurn(r, false)),
        toWindowTurn(
          {
            id: target.id,
            topic: target.topic,
            kind: target.kind as 'chat' | 'task',
            compacted: target.compacted,
            created: target.created,
            question: target.question,
            answer: target.answer,
          },
          true,
        ),
        ...after.map((r) => toWindowTurn(r, false)),
      ],
    }
  }

  const rawQuery = (input.query ?? '').trim()
  if (!rawQuery) return { mode: 'query', hits: [], windowTurns: [] }

  const limit = Math.min(20, Math.max(1, Math.trunc(input.limit ?? 8)))
  const topicFilter = input.scope === 'topic' && input.currentTopic ? input.currentTopic : null
  const excludeTurnId = input.excludeTurnId ?? null
  const tokens = ftsQueryTokens(rawQuery)
  const candidatesById = new Map<string, RawFtsCandidate>()

  if (tokens.length > 0) {
    const matchExpr = tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' OR ')
    const ftsRows = db
      .prepare(
        `SELECT
           t.rowid AS rowid,
           t.id AS turnId,
           t.topic AS topicId,
           COALESCE(c.title, CASE WHEN t.topic = 1 THEN '主对话' ELSE '话题 ' || t.topic END) AS topicTitle,
           t.kind AS kind,
           t.compacted AS compacted,
           t.created AS created,
           t.question AS question,
           t.answer AS answer,
           t.history AS history,
           -bm25(turns_fts, 0.0, 2.5, 1.5, 1.2) AS bm25Score
         FROM turns_fts
         JOIN turns t ON t.rowid = turns_fts.rowid
         LEFT JOIN chat_topics c ON c.id = t.topic
         WHERE turns_fts MATCH @matchExpr
           AND t.memoryDisabled = 0
           AND t.kind IN ('chat', 'task')
           AND t.state != 'writing'
           AND (t.state = 'done' OR t.answer != '')
           AND (@topicFilter IS NULL OR t.topic = @topicFilter)
           AND (@excludeTurnId IS NULL OR t.id != @excludeTurnId)`,
      )
      .all({ matchExpr, topicFilter, excludeTurnId }) as (RawFtsCandidate & { history: string | null })[]
    for (const row of ftsRows) {
      if (isLegacyLocalHistoryRow(row.history)) continue
      candidatesById.set(row.turnId, row)
    }
  }

  const hasSingleCharOrSymbol =
    tokens.length === 0 ||
    tokens.some((tok) => tok.length === 1 && /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(tok)) ||
    candidatesById.size < limit
  if (hasSingleCharOrSymbol) {
    const needle = rawQuery.toLowerCase()
    const escapedNeedle = needle.replace(/[\\%_]/g, '\\$&')
    const likeRows = db
      .prepare(
        `SELECT
           t.rowid AS rowid,
           t.id AS turnId,
           t.topic AS topicId,
           COALESCE(c.title, CASE WHEN t.topic = 1 THEN '主对话' ELSE '话题 ' || t.topic END) AS topicTitle,
           t.kind AS kind,
           t.compacted AS compacted,
           t.created AS created,
           t.question AS question,
           t.answer AS answer,
           t.history AS history,
           1.0 AS bm25Score
         FROM turns t
         LEFT JOIN chat_topics c ON c.id = t.topic
         WHERE t.memoryDisabled = 0
           AND t.kind IN ('chat', 'task')
           AND t.state != 'writing'
           AND (t.state = 'done' OR t.answer != '')
           AND (@topicFilter IS NULL OR t.topic = @topicFilter)
           AND (@excludeTurnId IS NULL OR t.id != @excludeTurnId)
           AND (lower(t.question) LIKE '%' || @escapedNeedle || '%' ESCAPE '\\'
             OR lower(t.answer) LIKE '%' || @escapedNeedle || '%' ESCAPE '\\')
         ORDER BY t.rowid DESC
         LIMIT 60`,
      )
      .all({ topicFilter, excludeTurnId, escapedNeedle }) as (RawFtsCandidate & { history: string | null })[]
    for (const row of likeRows) {
      if (isLegacyLocalHistoryRow(row.history)) continue
      if (!candidatesById.has(row.turnId)) candidatesById.set(row.turnId, row)
    }
  }

  const normalizedPhrase = normalizeText(rawQuery)
  const rawLower = rawQuery.toLowerCase()
  const compoundIds = rawLower.match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? []
  const singleCompoundOnly = compoundIds.length === 1 && compoundIds[0] === rawLower

  const scored = [...candidatesById.values()].flatMap((row) => {
    const qLower = row.question.toLowerCase()
    const aLower = row.answer.toLowerCase()
    const combinedLower = `${qLower}\n${aLower}`
    if (singleCompoundOnly && !combinedLower.includes(compoundIds[0]!)) {
      return []
    }
    const matchedTokens = tokens.filter((tok) => combinedLower.includes(tok)).length
    const coverage = tokens.length > 0 ? matchedTokens / tokens.length : 1
    let lexical = Math.max(0.1, Number.isFinite(row.bm25Score) ? row.bm25Score : 0.5) + coverage * 10
    for (const cid of compoundIds) {
      if (combinedLower.includes(cid)) lexical += 14
    }
    if (qLower.includes(rawLower)) lexical += 6
    if (aLower.includes(rawLower)) lexical += 4
    if (normalizedPhrase.length >= 2) {
      if (normalizeText(row.question).includes(normalizedPhrase)) lexical += 12
      if (normalizeText(row.answer).includes(normalizedPhrase)) lexical += 8
    }
    if (input.scope !== 'topic' && input.currentTopic !== undefined && row.topicId === input.currentTopic) {
      lexical += 1.5
    }
    const kindMultiplier = row.kind === 'task' ? 0.22 : 1.0
    const score = lexical * kindMultiplier
    return [{ row, score }]
  })

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      (left.row.kind === right.row.kind ? 0 : left.row.kind === 'chat' ? -1 : 1) ||
      right.row.created - left.row.created ||
      right.row.rowid - left.row.rowid,
  )

  const hits: SessionSearchHit[] = []
  const taskGroupCounts = new Map<string, number>()
  for (const { row, score } of scored) {
    if (hits.length >= limit) break
    if (row.kind === 'task') {
      const taskKey = row.question.replace(/（第 \d+ 次尝试）$/, '').trim().slice(0, 48)
      const seen = taskGroupCounts.get(taskKey) ?? 0
      if (seen >= 2) continue
      taskGroupCounts.set(taskKey, seen + 1)
    }
    hits.push({
      turnId: row.turnId,
      topicId: row.topicId,
      topicTitle: row.topicTitle,
      kind: row.kind,
      compacted: Boolean(row.compacted),
      created: row.created,
      score: Math.round(score * 1000) / 1000,
      questionSnippet: truncate(row.question, rawQuery, 260),
      answerSnippet: truncate(row.answer, rawQuery, 420),
    })
  }

  return { mode: 'query', hits, windowTurns: [] }
}
