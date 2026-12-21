import type Database from 'better-sqlite3'
import type { MemoryService } from '../memory/index.js'

export const DEFAULT_TOPIC_CONTEXT_TOKENS = 128_000
export const DEFAULT_TAIL_TOKENS = 16_000
export const MIN_RECENT_TURNS = 4
export const PROMPT_CACHE_TTL_MS = 5 * 60_000
export const STAGE1_TTL_RATIO = 0.5
export const STAGE1_FORCE_RATIO = 0.7
export const STAGE2_PREPARED_RATIO = 0.75
export const STAGE2_SAFETY_NET_RATIO = 0.85
export const VISION_IMAGE_TOKENS = 1_100
const MESSAGE_FRAMING_TOKENS = 6

export type TopicCompactionState = {
  topicId: number
  anchorTurnId: string | null
  anchorPromptTokens: number
  estimatedTokens: number
  checkpointSummary: string
  compactedThroughRowid: number
  compactionCount: number
  activeTurns: number
  compactedTurns: number
  budgetTokens: number
}

export type ActiveTurnRow = {
  rowid: number
  id: string
  question: string
  answer: string
  kind: 'chat' | 'task'
  state: string
  created: number
  memoryDisabled: number
  image: string | null
  files: string | null
  activity: string | null
  history: string | null
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  estimated_tokens: number
}

export type ExactAnchors = {
  urls: string[]
  paths: string[]
  versions: string[]
  amounts: string[]
  ids: string[]
}

export type CompactionRunResult = {
  topicId: number
  compactedTurns: number
  keptTailTurns: number
  compactedThroughRowid: number
  compactionCount: number
  flushedMemories: string[]
  checkpointSummary: string
  estimatedTokensAfter: number
}

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  )
}

function isAsciiPunctOrDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  )
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0
  let units = 0
  for (const ch of text) {
    const code = ch.codePointAt(0)!
    if (isCjkCodePoint(code)) units += 1.05
    else if (code > 0xffff) units += 1.3
    else if (code > 0x7f) units += 0.8
    else if (isAsciiPunctOrDigit(code)) units += 0.36
    else units += 0.28
  }
  return Math.ceil(units)
}

export function estimateTurnTokens(input: {
  question: string
  answer: string
  hasVisionImage?: boolean
  fileCount?: number
}): number {
  return (
    MESSAGE_FRAMING_TOKENS * 2 +
    estimateTextTokens(input.question) +
    estimateTextTokens(input.answer) +
    (input.hasVisionImage ? VISION_IMAGE_TOKENS : 0) +
    (input.fileCount ?? 0) * 32
  )
}

export function estimateToolsTokens(
  tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[],
): number {
  if (!tools.length) return 0
  const serialized = JSON.stringify(
    tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
  )
  return estimateTextTokens(serialized)
}

export function resolveTopicContextBudget(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 400) {
    return Math.trunc(override)
  }
  const fromEnv = Number(process.env.AIDE_TOPIC_CONTEXT_TOKENS)
  if (Number.isFinite(fromEnv) && fromEnv >= 400) {
    return Math.trunc(fromEnv)
  }
  return DEFAULT_TOPIC_CONTEXT_TOKENS
}

export function resolveTailTokenBudget(topicBudget: number, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 100) {
    return Math.trunc(override)
  }
  return Math.min(DEFAULT_TAIL_TOKENS, Math.max(300, Math.floor(topicBudget * 0.25)))
}

function isLegacyHistoryTurn(history: string | null): boolean {
  if (!history) return false
  try {
    const parsed = JSON.parse(history) as { request?: unknown }
    return Boolean(parsed && typeof parsed === 'object' && parsed.request !== undefined && parsed.request !== null)
  } catch {
    return false
  }
}

function parseVisionFlag(rawImage: string | null): boolean {
  if (!rawImage) return false
  try {
    const parsed = JSON.parse(rawImage) as { mode?: string }
    return parsed?.mode !== 'text'
  } catch {
    return false
  }
}

function parseFileCount(rawFiles: string | null): number {
  if (!rawFiles || rawFiles === '[]') return 0
  try {
    const parsed = JSON.parse(rawFiles)
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

export function loadActiveTopicTurns(
  db: Database.Database,
  topic: number,
  excludeTurnId?: string | null,
): ActiveTurnRow[] {
  const topicMeta = db
    .prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id = ?')
    .get(topic) as { compacted_through_rowid: number } | undefined
  const floorRowid = topicMeta?.compacted_through_rowid ?? 0
  const rows = db
    .prepare(
      `SELECT rowid, id, question, answer, kind, state, created, memoryDisabled,
              image, files, activity, history,
              prompt_tokens, completion_tokens, total_tokens, estimated_tokens
       FROM turns
       WHERE topic = ?
         AND compacted = 0
         AND rowid > ?
         AND kind IN ('chat', 'task')
         AND state != 'writing'
         AND (? IS NULL OR id != ?)
       ORDER BY rowid ASC`,
    )
    .all(topic, floorRowid, excludeTurnId ?? null, excludeTurnId ?? null) as ActiveTurnRow[]
  return rows.filter((r) => !isLegacyHistoryTurn(r.history))
}

function singleTurnEstimate(row: ActiveTurnRow): number {
  if (row.estimated_tokens > 0) return row.estimated_tokens
  return estimateTurnTokens({
    question: row.question,
    answer: row.answer,
    hasVisionImage: parseVisionFlag(row.image),
    fileCount: parseFileCount(row.files),
  })
}

export function computeTopicContextEstimate(
  db: Database.Database,
  input: {
    topic: number
    systemTokens?: number
    toolsTokens?: number
    renderedMessages?: readonly {
      content: string
      image?: { mode?: 'text' | 'vision' }
      files?: readonly unknown[]
    }[]
    outgoingPrompt?: string
    outgoingVisionImage?: boolean
    outgoingFileCount?: number
    excludeTurnId?: string | null
  },
): {
  anchored: boolean
  anchorTurnId: string | null
  anchorPromptTokens: number
  deltaTokens: number
  estimatedTokens: number
  activeTurns: ActiveTurnRow[]
  lastTurnAt: number
  checkpointSummary: string
  compactedThroughRowid: number
  compactionCount: number
} {
  const topicRow = db
    .prepare(
      `SELECT anchor_turn_id, anchor_prompt_tokens, checkpoint_summary,
              compacted_through_rowid, compaction_count
       FROM chat_topics WHERE id = ?`,
    )
    .get(input.topic) as
    | {
        anchor_turn_id: string | null
        anchor_prompt_tokens: number
        checkpoint_summary: string
        compacted_through_rowid: number
        compaction_count: number
      }
    | undefined

  const activeTurns = loadActiveTopicTurns(db, input.topic, input.excludeTurnId)
  const lastTurnAt = activeTurns.at(-1)?.created ?? 0
  const outgoingTokens =
    (input.outgoingPrompt
      ? MESSAGE_FRAMING_TOKENS + estimateTextTokens(input.outgoingPrompt)
      : 0) +
    (input.outgoingVisionImage ? VISION_IMAGE_TOKENS : 0) +
    (input.outgoingFileCount ?? 0) * 32

  const anchorId = topicRow?.anchor_turn_id ?? null
  const anchorPrompt = topicRow?.anchor_prompt_tokens ?? 0
  const anchorIndex =
    anchorId && anchorPrompt > 0 ? activeTurns.findIndex((t) => t.id === anchorId) : -1

  if (anchorIndex >= 0) {
    const anchorTurn = activeTurns[anchorIndex]!
    const anchorCompletion =
      anchorTurn.completion_tokens > 0
        ? anchorTurn.completion_tokens
        : MESSAGE_FRAMING_TOKENS + estimateTextTokens(anchorTurn.answer)
    let deltaAfter = 0
    for (let i = anchorIndex + 1; i < activeTurns.length; i++) {
      deltaAfter += singleTurnEstimate(activeTurns[i]!)
    }
    const deltaTokens = anchorCompletion + deltaAfter + outgoingTokens
    return {
      anchored: true,
      anchorTurnId: anchorId,
      anchorPromptTokens: anchorPrompt,
      deltaTokens,
      estimatedTokens: anchorPrompt + deltaTokens,
      activeTurns,
      lastTurnAt,
      checkpointSummary: topicRow?.checkpoint_summary ?? '',
      compactedThroughRowid: topicRow?.compacted_through_rowid ?? 0,
      compactionCount: topicRow?.compaction_count ?? 0,
    }
  }

  const checkpointSummary = topicRow?.checkpoint_summary ?? ''
  let historyTokens = 0
  if (input.renderedMessages) {
    for (const msg of input.renderedMessages) {
      historyTokens +=
        MESSAGE_FRAMING_TOKENS +
        estimateTextTokens(msg.content) +
        (msg.image && msg.image.mode !== 'text' ? VISION_IMAGE_TOKENS : 0) +
        (msg.files?.length ?? 0) * 32
    }
  } else {
    const checkpointTokens = checkpointSummary ? estimateTextTokens(checkpointSummary) + 48 : 0
    historyTokens += checkpointTokens
    for (const row of activeTurns) {
      historyTokens += singleTurnEstimate(row)
    }
  }
  const baseOverhead = (input.systemTokens ?? 0) + (input.toolsTokens ?? 0)
  const estimatedTokens = baseOverhead + historyTokens + outgoingTokens
  return {
    anchored: false,
    anchorTurnId: null,
    anchorPromptTokens: 0,
    deltaTokens: historyTokens + outgoingTokens,
    estimatedTokens,
    activeTurns,
    lastTurnAt,
    checkpointSummary,
    compactedThroughRowid: topicRow?.compacted_through_rowid ?? 0,
    compactionCount: topicRow?.compaction_count ?? 0,
  }
}

export function shouldRunStage1Pruning(input: {
  activeTokens: number
  budgetTokens: number
  lastTurnAt: number
  now: number
}): boolean {
  if (input.budgetTokens <= 0) return false
  const ratio = input.activeTokens / input.budgetTokens
  if (ratio > STAGE1_FORCE_RATIO) return true
  if (ratio > STAGE1_TTL_RATIO && input.lastTurnAt > 0 && input.now - input.lastTurnAt > PROMPT_CACHE_TTL_MS) {
    return true
  }
  return false
}

export function selectRecentTailCount(
  turns: readonly { question: string; answer: string; image?: unknown; files?: readonly unknown[] }[],
  tailBudgetTokens: number,
  minTurns = MIN_RECENT_TURNS,
): number {
  if (turns.length <= minTurns) return turns.length
  let count = 0
  let tokens = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!
    const cost = estimateTurnTokens({
      question: t.question,
      answer: t.answer,
      hasVisionImage: Boolean(t.image),
      fileCount: t.files?.length ?? 0,
    })
    if (count >= minTurns && tokens + cost > tailBudgetTokens) break
    if (turns.length - (count + 1) < 1 && count >= minTurns) break
    tokens += cost
    count++
  }
  return Math.max(minTurns, Math.min(turns.length, count))
}

const ATTACHED_DOC_MARKER =
  /\[附件文档：([^\n]+?)（资料 id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})）\]\n?/i

export function condenseOlderUserContent(
  content: string,
  readMaterialLength?: (versionId: string) => number | null,
): string {
  const match = ATTACHED_DOC_MARKER.exec(content)
  if (!match) return content
  const [marker, fileName, versionId] = match
  const totalChars = readMaterialLength?.(versionId!) ?? null
  const stub = `[历史附件文档已折叠：《${fileName}》 | 资料版本 id=${versionId}${totalChars !== null ? ` | 共 ${totalChars} 字` : ''}；如需核对原文请调用 read_material(id="${versionId}")]`
  const before = content.slice(0, match.index)
  const after = content.slice(match.index + marker.length)
  const rest = (before + after).trim()
  return rest ? `${before}${stub}\n${after.trimStart()}` : stub
}

export function condenseOlderAssistantContent(input: {
  turnId: string
  content: string
  toolNames: readonly string[]
}): string {
  const { turnId, content, toolNames } = input
  if (content.length <= 2_000) return content

  const spilloverMatch = /spillover:[a-zA-Z0-9_-]+/.exec(content)
  const spilloverNote = spilloverMatch ? ` | 溢出原件=${spilloverMatch[0]}` : ''

  let condensed = content.replace(/```[\s\S]{1600,}?```/g, (block) => {
    const firstLine = block.split('\n')[0] ?? '```'
    return `${firstLine}\n[早期代码块/工具输出已折叠，原长 ${block.length} 字${spilloverNote}；如需核对请调用 session_search(around_turn_id="${turnId}")]\n\`\`\``
  })

  if (condensed.length > 2_000 && toolNames.length > 0) {
    const head = condensed.slice(0, 640).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
    const tail = condensed.slice(-320).replace(/^[\uDC00-\uDFFF]/, '').trimStart()
    const toolsLabel = [...new Set(toolNames)].slice(0, 4).join(', ')
    condensed = `${head}\n[早期工具长输出已折叠：turn_id=${turnId} | 工具=${toolsLabel} | 原长 ${content.length} 字${spilloverNote}；如需核对完整原文请调用 session_search(around_turn_id="${turnId}")]\n${tail}`
  }

  return condensed
}

function stripNonUserBoilerplate(question: string): string {
  return question
    .replace(ATTACHED_DOC_MARKER, '')
    .replace(/\[已附上文件:[^\]]+\]\n?/g, '')
    .replace(/\[附件视频：[^\]]+\]\n?/g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .trim()
}

function normalizeFactComparison(text: string): string {
  return text.trim().toLowerCase().replace(/[。．.！!？?；;，,\s]+$/u, '')
}

const EXPLICIT_REMEMBER_RE = /^(?:请?帮我|麻烦)?记住[:：，,\s]+(.{4,200})$/u
const DURABLE_PERSONAL_RE =
  /(?:我|本人|我家|我们家).*(?:常驻|定居|长期住|一直住|住在|老家在|过敏|忌口|不吃|吃素|乳糖不耐|左撇子|是[^\s，,。]{1,18}(?:工程师|程序员|开发者|设计师|产品经理|架构师|研究员|老师|医生|律师|学生))/u
const DURABLE_PREFERENCE_RE =
  /(?:以后|长期|一直|始终|今后|平时|常年|一贯|每次|一概|一律|永远).*(?:只住|只看|只选|只考虑|只用|偏好|喜欢|习惯|不要推荐|不推荐|不住|不选|不看|不考虑|不要|必须|优先)/u
const UNIVERSAL_NEGATIVE_RE =
  /(?:绝对不要|千万不要|一律不要|永远不要|严禁推荐|绝不接受|从不考虑)[^\n。！？!?]{2,120}/u

export function extractDurableUserCandidates(question: string): { text: string; quote: string }[] {
  const clean = stripNonUserBoilerplate(question)
  if (!clean) return []
  const clauses = clean
    .split(/[。！？!?\n；;]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 220)
  const out: { text: string; quote: string }[] = []
  for (const clause of clauses) {
    if (/[？?]/.test(clause) || /^(?:请问|能不能|可以帮|帮我查|帮我搜|为什么|怎么)/.test(clause)) {
      continue
    }
    if (!question.includes(clause)) continue
    const explicitMatch = EXPLICIT_REMEMBER_RE.exec(clause)
    if (explicitMatch) {
      const body = explicitMatch[1]!.trim()
      if (body.length >= 4) out.push({ text: body, quote: clause })
      continue
    }
    if (
      UNIVERSAL_NEGATIVE_RE.test(clause) ||
      DURABLE_PERSONAL_RE.test(clause) ||
      DURABLE_PREFERENCE_RE.test(clause)
    ) {
      const cleanedText = clause.replace(/^(?:另外|还有|顺便说一下|对了|此外)[，,\s]*/u, '').trim()
      if (cleanedText.length >= 4) {
        out.push({ text: cleanedText, quote: clause })
      }
    }
  }
  return out
}

export function flushPreCompactionMemories(
  memory: MemoryService | undefined,
  turnsToCompact: readonly Pick<ActiveTurnRow, 'id' | 'question' | 'kind' | 'memoryDisabled'>[],
): string[] {
  if (!memory) return []
  const existing = memory
    .list()
    .filter((m) => m.status === 'active' && m.scope === 'global')
    .map((m) => ({ text: normalizeFactComparison(m.text), quote: m.quote }))
  const flushedIds: string[] = []

  for (const turn of turnsToCompact) {
    if (turn.memoryDisabled === 1 || turn.kind !== 'chat') continue
    const candidates = extractDurableUserCandidates(turn.question)
    for (const candidate of candidates) {
      const norm = normalizeFactComparison(candidate.text)
      const duplicate = existing.some(
        (e) =>
          e.text === norm ||
          e.quote === candidate.quote ||
          (norm.length >= 6 && (e.text.includes(norm) || norm.includes(e.text))),
      )
      if (duplicate) continue
      const res = memory.consider({
        text: candidate.text,
        quote: candidate.quote,
        source: 'user',
        sourceTurn: turn.id,
        scope: 'global',
      })
      if (res.status === 'stored' && res.memory) {
        flushedIds.push(res.memory.id)
        existing.push({ text: norm, quote: candidate.quote })
      }
    }
  }
  return flushedIds
}

function pushUnique(target: string[], seen: Set<string>, value: string, maxItems: number) {
  const trimmed = value.trim()
  if (!trimmed || target.length >= maxItems) return
  const key = trimmed.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  target.push(trimmed)
}

const URL_ANCHOR_RE = /https?:\/\/[^\s<>)"'\]），。；：！？]+/gi
const PATH_ANCHOR_RE =
  /(?:~\/|\.\.?\/|\/(?:Users|home|etc|var|opt|tmp|inputs|outputs|workspace|app|src|docs|packages|tools|e2e)\b|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,10})[^\s<>)"'\]），。；：！？]*/g
const VERSION_ANCHOR_RE =
  /\bv\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b|\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/g
const AMOUNT_ANCHOR_RE =
  /(?:[$¥￥€£]|(?:USD|RMB|CNY|HKD)\s*)\d[\d,]*(?:\.\d+)?(?:\s*(?:万|亿|千|百|元|美元|人民币|块|刀|k|K|m|M))?|\b\d[\d,]*(?:\.\d+)?\s*(?:万|亿)?(?:美元|元|人民币|RMB|USD|CNY|块|刀)|(?:分机号?|房间号?|工单号?|订单号?|编号|代号|端口|预算|上限|总价|单价)[:：#\s]*\d[\d,.-]*|\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b|\b\d+(?:\.\d+)?\s*(?:%|GB|MB|GiB|MiB|KB|天|晚|间)\b/gu
const ID_ANCHOR_RE =
  /\b[A-Z]{2,12}[-_#]\d{2,14}(?:[-_][A-Z0-9]+)*\b|\b[A-Z]{2,8}\d{3,10}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

export function extractExactAnchors(texts: readonly string[]): ExactAnchors {
  const urls: string[] = []
  const paths: string[] = []
  const versions: string[] = []
  const amounts: string[] = []
  const ids: string[] = []
  const seenUrls = new Set<string>()
  const seenPaths = new Set<string>()
  const seenVersions = new Set<string>()
  const seenAmounts = new Set<string>()
  const seenIds = new Set<string>()

  for (const raw of texts) {
    if (!raw) continue
    for (const m of raw.matchAll(URL_ANCHOR_RE)) {
      const cleaned = m[0].replace(/[.,;:!?]+$/, '')
      pushUnique(urls, seenUrls, cleaned, 40)
    }
    const withoutUrls = raw.replace(URL_ANCHOR_RE, ' ')
    for (const m of withoutUrls.matchAll(PATH_ANCHOR_RE)) {
      const cleaned = m[0].replace(/[.,;:!?]+$/, '')
      if (cleaned.length >= 4) pushUnique(paths, seenPaths, cleaned, 32)
    }
    for (const m of withoutUrls.matchAll(VERSION_ANCHOR_RE)) {
      pushUnique(versions, seenVersions, m[0], 32)
    }
    for (const m of withoutUrls.matchAll(AMOUNT_ANCHOR_RE)) {
      pushUnique(amounts, seenAmounts, m[0].replace(/\s+/g, ' '), 40)
    }
    for (const m of withoutUrls.matchAll(ID_ANCHOR_RE)) {
      pushUnique(ids, seenIds, m[0], 36)
    }
  }

  return { urls, paths, versions, amounts, ids }
}

type ParsedCheckpointSections = {
  goals: string[]
  constraints: string[]
  anchorLines: string[]
  quotes: string[]
}

const SECTION_HEADINGS = [
  { key: 'goals' as const, pattern: /^#{1,3}\s*(?:1[.、\s]*)?当前目标与待办/u },
  { key: 'constraints' as const, pattern: /^#{1,3}\s*(?:2[.、\s]*)?已确认结论与约束/u },
  { key: 'anchorLines' as const, pattern: /^#{1,3}\s*(?:3[.、\s]*)?精确锚点/u },
  { key: 'quotes' as const, pattern: /^#{1,3}\s*(?:4[.、\s]*)?关键用户原话/u },
]

export function parseCheckpointSections(markdown: string): ParsedCheckpointSections {
  const result: ParsedCheckpointSections = {
    goals: [],
    constraints: [],
    anchorLines: [],
    quotes: [],
  }
  if (!markdown.trim()) return result
  let activeKey: keyof ParsedCheckpointSections | null = null
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('> ')) continue
    const heading = SECTION_HEADINGS.find((h) => h.pattern.test(line))
    if (heading) {
      activeKey = heading.key
      continue
    }
    if (/^#{1,3}\s+/.test(line)) {
      activeKey = null
      continue
    }
    if (!activeKey) continue
    const cleaned = line.replace(/^[-*•\d.、)\s]+/, '').trim()
    if (cleaned && cleaned !== '（暂无）') {
      result[activeKey].push(cleaned)
    }
  }
  return result
}

const CONSTRAINT_CLAUSE_RE =
  /(?:绝对不要|千万不要|不要推荐|不推荐|严禁|禁止|绝不|从不|一律|必须|务必|只住|只选|只看|只考虑|只用|不能|不可|上限|预算|过敏|忌口|不吃|决定|敲定|确认采用|约定)/u

function collectDeterministicSummaryData(turns: readonly Pick<ActiveTurnRow, 'id' | 'question' | 'answer' | 'kind'>[]) {
  const goals: string[] = []
  const constraints: string[] = []
  const quotes: string[] = []
  const seenGoals = new Set<string>()
  const seenConstraints = new Set<string>()
  const seenQuotes = new Set<string>()

  for (const turn of turns) {
    if (turn.kind !== 'chat') continue
    const cleanQ = stripNonUserBoilerplate(turn.question)
    if (!cleanQ) continue
    const clauses = cleanQ
      .split(/[。！？!?\n；;]+/u)
      .map((s) => s.trim())
      .filter(Boolean)

    for (const clause of clauses) {
      if (CONSTRAINT_CLAUSE_RE.test(clause)) {
        pushUnique(constraints, seenConstraints, clause.slice(0, 200), 24)
        pushUnique(quotes, seenQuotes, `「${clause.slice(0, 180)}」`, 16)
      }
    }

    const compactQ = cleanQ.replace(/\s+/g, ' ').trim()
    if (
      URL_ANCHOR_RE.test(compactQ) ||
      AMOUNT_ANCHOR_RE.test(compactQ) ||
      CONSTRAINT_CLAUSE_RE.test(compactQ)
    ) {
      URL_ANCHOR_RE.lastIndex = 0
      AMOUNT_ANCHOR_RE.lastIndex = 0
      pushUnique(quotes, seenQuotes, `「${compactQ.slice(0, 180)}」`, 16)
    }
    URL_ANCHOR_RE.lastIndex = 0
    AMOUNT_ANCHOR_RE.lastIndex = 0
  }

  const recentChatTurns = turns.filter((t) => t.kind === 'chat').slice(-4)
  for (const turn of recentChatTurns) {
    const cleanQ = stripNonUserBoilerplate(turn.question).replace(/\s+/g, ' ').trim()
    if (cleanQ) {
      pushUnique(goals, seenGoals, cleanQ.slice(0, 160), 10)
      pushUnique(quotes, seenQuotes, `「${cleanQ.slice(0, 180)}」`, 16)
    }
    const firstAnswerLine = turn.answer
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length >= 6 && !l.startsWith('```') && !l.startsWith('['))
    if (firstAnswerLine && CONSTRAINT_CLAUSE_RE.test(firstAnswerLine)) {
      pushUnique(constraints, seenConstraints, firstAnswerLine.slice(0, 180), 24)
    }
  }

  return { goals, constraints, quotes }
}

function formatAnchorLines(anchors: ExactAnchors): string[] {
  const lines: string[] = []
  if (anchors.urls.length) lines.push(`URL：${anchors.urls.join(' ； ')}`)
  if (anchors.paths.length) lines.push(`文件路径：${anchors.paths.join(' ； ')}`)
  if (anchors.versions.length) lines.push(`版本：${anchors.versions.join(' 、 ')}`)
  if (anchors.amounts.length) lines.push(`数值与金额：${anchors.amounts.join(' 、 ')}`)
  if (anchors.ids.length) lines.push(`标识与编号：${anchors.ids.join(' 、 ')}`)
  return lines
}

async function requestModelCheckpointSummary(
  config: { base: string; model: string; key: string } | null,
  priorSummary: string,
  turns: readonly Pick<ActiveTurnRow, 'id' | 'question' | 'answer' | 'kind'>[],
): Promise<string | null> {
  if (!config) return null
  const turnDigest = turns
    .map((t, idx) => {
      const q = t.question.slice(0, 600)
      const a = t.answer.length > 800 ? `${t.answer.slice(0, 500)} … ${t.answer.slice(-240)}` : t.answer
      return `[轮次 ${idx + 1} | turn_id=${t.id} | kind=${t.kind}]\n用户：${q}\n助手：${a}`
    })
    .join('\n\n')
    .slice(0, 18_000)

  const prompt = [
    priorSummary ? `已有历史检查点：\n${priorSummary}\n` : '',
    `待合并归档的新一轮历史对话：\n${turnDigest}`,
    '请将以上内容增量压缩为包含以下 4 个固定二级标题的中文 Markdown 检查点摘要（只输出这 4 节，每节使用无序列表，绝不遗漏任何否定约束、金额预算、版本号、URL 或关键原话）：',
    '## 1. 当前目标与待办',
    '## 2. 已确认结论与约束',
    '## 3. 精确锚点',
    '## 4. 关键用户原话',
  ]
    .filter(Boolean)
    .join('\n\n')

  const endpoint = `${config.base.replace(/\/+$/, '')}/chat/completions`
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.key ? { authorization: `Bearer ${config.key}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        stream: false,
        max_tokens: 1200,
        messages: [
          {
            role: 'system',
            content:
              '你是 Aide 会话检查点压缩器。严格保留用户当前目标、否定约束与已确认结论、精确标识符以及关键用户原话。',
          },
          { role: 'user', content: prompt },
        ],
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return null
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[]
    }
    const content = data?.choices?.[0]?.message?.content?.trim() ?? ''
    if (!content.includes('当前目标与待办') || !content.includes('已确认结论与约束')) {
      return null
    }
    return content
  } catch {
    return null
  }
}

export const CHECKPOINT_FOOTER =
  '> 提示：以上为本话题早期历史轮次的结构化压缩检查点。当需要核实摘要之外的早期逐字原话、具体回答细节或前后轮上下文时，请调用 session_search 工具（传入 query 检索关键词，或传入 around_turn_id 与 window 滚动展开未压缩原文）。'

export async function buildRollingCheckpoint(input: {
  priorSummary: string
  turnsToCompact: readonly Pick<ActiveTurnRow, 'id' | 'question' | 'answer' | 'kind'>[]
  modelConfig: { base: string; model: string; key: string } | null
}): Promise<string> {
  const { priorSummary, turnsToCompact, modelConfig } = input
  const priorParsed = parseCheckpointSections(priorSummary)
  const deterministic = collectDeterministicSummaryData(turnsToCompact)
  const llmRaw = await requestModelCheckpointSummary(modelConfig, priorSummary, turnsToCompact)
  const llmParsed = llmRaw ? parseCheckpointSections(llmRaw) : null

  const allAnchorSources = [
    priorSummary,
    ...turnsToCompact.flatMap((t) => [t.question, t.answer]),
    ...(llmParsed?.anchorLines ?? []),
  ]
  const exactAnchors = extractExactAnchors(allAnchorSources)
  const anchorLines = formatAnchorLines(exactAnchors)

  const goals: string[] = []
  const seenGoals = new Set<string>()
  for (const item of llmParsed?.goals ?? []) pushUnique(goals, seenGoals, item, 10)
  for (const item of deterministic.goals) pushUnique(goals, seenGoals, item, 10)
  for (const item of priorParsed.goals) pushUnique(goals, seenGoals, item, 10)

  const constraints: string[] = []
  const seenConstraints = new Set<string>()
  for (const item of priorParsed.constraints) {
    if (CONSTRAINT_CLAUSE_RE.test(item)) pushUnique(constraints, seenConstraints, item, 24)
  }
  for (const item of deterministic.constraints) pushUnique(constraints, seenConstraints, item, 24)
  for (const item of llmParsed?.constraints ?? []) pushUnique(constraints, seenConstraints, item, 24)
  for (const item of priorParsed.constraints) pushUnique(constraints, seenConstraints, item, 24)

  const quotes: string[] = []
  const seenQuotes = new Set<string>()
  for (const item of priorParsed.quotes) {
    if (CONSTRAINT_CLAUSE_RE.test(item) || URL_ANCHOR_RE.test(item) || AMOUNT_ANCHOR_RE.test(item)) {
      URL_ANCHOR_RE.lastIndex = 0
      AMOUNT_ANCHOR_RE.lastIndex = 0
      pushUnique(quotes, seenQuotes, item, 16)
    }
    URL_ANCHOR_RE.lastIndex = 0
    AMOUNT_ANCHOR_RE.lastIndex = 0
  }
  for (const item of deterministic.quotes) pushUnique(quotes, seenQuotes, item, 16)
  for (const item of llmParsed?.quotes ?? []) pushUnique(quotes, seenQuotes, item, 16)
  for (const item of priorParsed.quotes) pushUnique(quotes, seenQuotes, item, 16)

  const renderList = (items: string[]) =>
    items.length ? items.map((item) => `- ${item}`).join('\n') : '- （暂无）'

  return [
    '## 1. 当前目标与待办',
    renderList(goals),
    '',
    '## 2. 已确认结论与约束',
    renderList(constraints),
    '',
    '## 3. 精确锚点',
    renderList(anchorLines),
    '',
    '## 4. 关键用户原话',
    renderList(quotes),
    '',
    CHECKPOINT_FOOTER,
  ].join('\n')
}

export async function runStage2TopicCompaction(input: {
  db: Database.Database
  topic: number
  budgetTokens: number
  tailBudgetTokens: number
  systemTokens?: number
  toolsTokens?: number
  memory?: MemoryService
  modelConfig: { base: string; model: string; key: string } | null
  excludeTurnId?: string | null
}): Promise<CompactionRunResult | null> {
  const { db, topic, budgetTokens, tailBudgetTokens, memory, modelConfig, excludeTurnId } = input
  if (!db.open) return null

  const snapshot = computeTopicContextEstimate(db, {
    topic,
    systemTokens: input.systemTokens,
    toolsTokens: input.toolsTokens,
    excludeTurnId,
  })
  if (snapshot.activeTurns.length <= MIN_RECENT_TURNS) return null

  const tailCount = selectRecentTailCount(
    snapshot.activeTurns.map((t) => ({
      question: t.question,
      answer: t.answer,
      image: parseVisionFlag(t.image) ? true : undefined,
      files: t.files ? new Array(parseFileCount(t.files)) : undefined,
    })),
    tailBudgetTokens,
    MIN_RECENT_TURNS,
  )
  const compactCount = snapshot.activeTurns.length - tailCount
  if (compactCount <= 0) return null

  const turnsToCompact = snapshot.activeTurns.slice(0, compactCount)
  const maxCompactedRowid = turnsToCompact.at(-1)!.rowid

  if (db.open && memory) {
    const candidateTexts: string[] = []
    for (const turn of turnsToCompact) {
      if (turn.memoryDisabled === 1 || turn.kind !== 'chat') continue
      for (const candidate of extractDurableUserCandidates(turn.question)) {
        candidateTexts.push(candidate.text)
      }
    }
    if (candidateTexts.length > 0) {
      await Promise.all(candidateTexts.map((t) => memory.prepareTextEmbedding(t)))
    }
  }
  const flushedMemories = db.open ? flushPreCompactionMemories(memory, turnsToCompact) : []
  const nextSummary = await buildRollingCheckpoint({
    priorSummary: snapshot.checkpointSummary,
    turnsToCompact,
    modelConfig,
  })
  if (!db.open) return null

  return db.transaction((): CompactionRunResult | null => {
    const currentTopic = db
      .prepare('SELECT compacted_through_rowid, compaction_count FROM chat_topics WHERE id = ?')
      .get(topic) as { compacted_through_rowid: number; compaction_count: number } | undefined
    if (!currentTopic || currentTopic.compacted_through_rowid >= maxCompactedRowid) {
      return null
    }
    const marked = db
      .prepare(
        `UPDATE turns
         SET compacted = 1
         WHERE topic = ?
           AND rowid <= ?
           AND compacted = 0
           AND kind IN ('chat', 'task')
           AND state != 'writing'`,
      )
      .run(topic, maxCompactedRowid).changes

    const remainingTurns = loadActiveTopicTurns(db, topic, excludeTurnId)
    let remainingTokens =
      (input.systemTokens ?? 0) + (input.toolsTokens ?? 0) + estimateTextTokens(nextSummary) + 48
    for (const row of remainingTurns) {
      remainingTokens += singleTurnEstimate(row)
    }
    const nextCount = currentTopic.compaction_count + 1
    db.prepare(
      `UPDATE chat_topics
       SET checkpoint_summary = ?,
           compacted_through_rowid = ?,
           compaction_count = ?,
           anchor_turn_id = NULL,
           anchor_prompt_tokens = 0,
           estimated_tokens = ?
       WHERE id = ?`,
    ).run(nextSummary, maxCompactedRowid, nextCount, remainingTokens, topic)

    return {
      topicId: topic,
      compactedTurns: marked,
      keptTailTurns: remainingTurns.length,
      compactedThroughRowid: maxCompactedRowid,
      compactionCount: nextCount,
      flushedMemories,
      checkpointSummary: nextSummary,
      estimatedTokensAfter: remainingTokens,
    }
  }).immediate()
}

export function readTopicCompactionState(
  db: Database.Database,
  topic: number,
  budgetTokens: number,
): TopicCompactionState | null {
  const row = db
    .prepare(
      `SELECT id, anchor_turn_id, anchor_prompt_tokens, estimated_tokens,
              checkpoint_summary, compacted_through_rowid, compaction_count
       FROM chat_topics WHERE id = ?`,
    )
    .get(topic) as
    | {
        id: number
        anchor_turn_id: string | null
        anchor_prompt_tokens: number
        estimated_tokens: number
        checkpoint_summary: string
        compacted_through_rowid: number
        compaction_count: number
      }
    | undefined
  if (!row) return null
  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN compacted = 0 THEN 1 ELSE 0 END) AS activeTurns,
         SUM(CASE WHEN compacted = 1 THEN 1 ELSE 0 END) AS compactedTurns
       FROM turns
       WHERE topic = ? AND kind IN ('chat', 'task') AND state != 'writing'`,
    )
    .get(topic) as { activeTurns: number | null; compactedTurns: number | null }
  return {
    topicId: row.id,
    anchorTurnId: row.anchor_turn_id,
    anchorPromptTokens: row.anchor_prompt_tokens,
    estimatedTokens: row.estimated_tokens,
    checkpointSummary: row.checkpoint_summary,
    compactedThroughRowid: row.compacted_through_rowid,
    compactionCount: row.compaction_count,
    activeTurns: counts.activeTurns ?? 0,
    compactedTurns: counts.compactedTurns ?? 0,
    budgetTokens,
  }
}
