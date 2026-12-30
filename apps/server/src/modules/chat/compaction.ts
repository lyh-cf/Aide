import type Database from 'better-sqlite3'
import { replayAssistantText, replayTurns, type ReplayText } from '../history/index.js'
import { resolveTurnStatementAt, type MemoryService } from '../memory/index.js'
import { clarificationAnchorInput, resolveClarificationReply } from '../clarification/index.js'
import type { PiCacheFork } from '../../adapters/pi/index.js'
import {
  parseCheckpointSections, requestModelCheckpointSummary,
  type CheckpointRequest, type SummaryTurn,
} from './checkpoint-request.js'
import {
  buildNextCheckpointState,
  emptyCheckpointState,
  listTopicEpochs,
  loadLatestEpoch,
  parseCheckpointState,
  recordCompactionEpochInTx,
  renderBudgetedCheckpoint,
  type CheckpointState,
} from './checkpoint-state.js'
import { SECRET_TRIPWIRE, trackSecrets } from '../../inference-guard.js'
import { redactReplay, redactTopic } from './history-secrets.js'
import { AMOUNT_ANCHOR_RE, URL_ANCHOR_RE, extractAnchors, formatAnchorLines, mergeAnchors, type Anchor } from './anchors.js'
import { extractDurableMemories, flushDurableMemories } from './memory-flush.js'
import { estimateTextTokens, fitLine } from './token-budget.js'

export { estimateTextTokens, parseCheckpointSections, listTopicEpochs }

export const DEFAULT_TOPIC_CONTEXT_TOKENS = 128_000
export const DEFAULT_TAIL_TOKENS = 16_000
export const MIN_RECENT_TURNS = 4
export const PROMPT_CACHE_TTL_MS = 5 * 60_000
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

export type ActiveTurnRow = ReplayText & {
  rowid: number
  id: string
  question: string
  answer: string
  generation: number | null
  replyCardId: string | null
  kind: 'chat' | 'task'
  created: number
  memoryDisabled: number
  tainted: number
  history_tainted: number
  secretBlocked: number
  failure: string | null
  image: string | null
  files: string | null
  activity: string | null
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  estimated_tokens: number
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

export function loadActiveTopicTurns(db: Database.Database, topic: number, excludeTurnId?: string | null): ActiveTurnRow[] {
  const topicMeta = db.prepare('SELECT compacted_through_rowid FROM chat_topics WHERE id = ?').get(topic) as
    | { compacted_through_rowid: number }
    | undefined
  const floorRowid = topicMeta?.compacted_through_rowid ?? 0
  const rows = db
    .prepare(
      `SELECT rowid, id, question, answer, kind, state, created, memoryDisabled, tainted, history_tainted, secretBlocked, failure,
              generation, replyCardId, replayQuestion, replayAnswer, partial, stopped, image, files, activity,
              prompt_tokens, completion_tokens, total_tokens, estimated_tokens
       FROM ${replayTurns}
       WHERE topic = ?
         AND compacted = 0
         AND rowid > ?
         AND kind = 'chat'
         AND state != 'writing'
         AND (? IS NULL OR id != ?)
       ORDER BY rowid ASC`,
    )
    .all(topic, floorRowid, excludeTurnId ?? null, excludeTurnId ?? null) as ActiveTurnRow[]
  return rows
}

function singleTurnEstimate(row: ActiveTurnRow): number {
  if (row.estimated_tokens > 0 && row.replayQuestion === row.question && row.replayAnswer === row.answer && !row.partial)
    return row.estimated_tokens
  return estimateTurnTokens({
    question: row.replayQuestion,
    answer: replayAssistantText(row),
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
    (input.outgoingPrompt ? MESSAGE_FRAMING_TOKENS + estimateTextTokens(input.outgoingPrompt) : 0) +
    (input.outgoingVisionImage ? VISION_IMAGE_TOKENS : 0) +
    (input.outgoingFileCount ?? 0) * 32

  const anchorId = topicRow?.anchor_turn_id ?? null
  const anchorPrompt = topicRow?.anchor_prompt_tokens ?? 0
  const anchorIndex = anchorId && anchorPrompt > 0 ? activeTurns.findIndex((t) => t.id === anchorId) : -1

  if (anchorIndex >= 0) {
    const anchorTurn = activeTurns[anchorIndex]!
    const anchorCompletion = anchorTurn.completion_tokens > 0 && anchorTurn.replayAnswer === anchorTurn.answer
      ? anchorTurn.completion_tokens
      : Math.max(anchorTurn.completion_tokens, MESSAGE_FRAMING_TOKENS + estimateTextTokens(replayAssistantText(anchorTurn)))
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

function stripNonUserBoilerplate(question: string): string {
  return question
    .replace(/\[已附上文件:[^\]]+\]\n?/g, '')
    .replace(/\[附件视频：[^\]]+\]\n?/g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n')
    .trim()
}

function pushUnique(target: string[], seen: Set<string>, value: string, maxItems: number) {
  const trimmed = value.trim()
  if (!trimmed || target.length >= maxItems) return
  const key = trimmed.toLowerCase()
  if (seen.has(key)) return
  seen.add(key)
  target.push(trimmed)
}

const CONSTRAINT_CLAUSE_RE =
  /(?:绝对不要|千万不要|不要推荐|不推荐|严禁|禁止|绝不|从不|一律|必须|务必|只住|只选|只看|只考虑|只用|不能|不可|上限|预算|过敏|忌口|不吃|决定|敲定|确认采用|约定)/u

const selectionPrefix = '澄清选择：'

function quoteText(value: string) {
  const trimmed = value.trim()
  const bare = /^(?:「.*」|“.*”|".*"|『.*』)$/u.test(trimmed) ? trimmed.slice(1, -1) : trimmed
  return bare.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

// Compare within one owner message. Do not concatenate across turns or accept paraphrases.
function verifiedQuotes(quotes: string[], owners: Iterable<string>) {
  const pending = new Set(quotes.map(quoteText).filter(Boolean))
  if (!pending.size) return []
  for (const source of owners) {
    const text = stripNonUserBoilerplate(source).normalize('NFC').replace(/\s+/gu, ' ')
    for (const quote of pending) if (text.includes(quote)) pending.delete(quote)
    if (!pending.size) break
  }
  return quotes.filter(item => {
    const text = quoteText(item)
    return text && !pending.has(text)
  })
}

function isSecretBlockedFailure(failure: string | null | undefined): boolean {
  return Boolean(failure && failure.includes(SECRET_TRIPWIRE))
}

function isCleanCompactionTurn(turn: SummaryTurn, allowIncognito = false): boolean {
  return (
    turn.kind === 'chat' &&
    !turn.tainted &&
    !turn.historyTainted &&
    !turn.secretBlocked &&
    (allowIncognito || !turn.memoryDisabled)
  )
}

// Old checkpoints may predate verification. Recheck at most the retained quotes against
// archived owner text, including only free text from a clarification reply.
function* archivedOwners(db: Database.Database, topic: number) {
  const rows = db.prepare(`SELECT t.id,t.question,r.id AS reply FROM turns t
    LEFT JOIN turn_clarifications r ON r.reply_turn_id=t.id
    WHERE t.topic=? AND t.compacted=1 AND t.kind='chat' AND t.tainted=0 AND t.history_tainted=0
      AND t.memoryDisabled=0 AND (t.failure IS NULL OR t.failure NOT LIKE ?) AND t.state!='writing'
    ORDER BY t.rowid DESC`)
    .iterate(topic, `%${SECRET_TRIPWIRE}%`) as Iterable<{ id: string; question: string; reply: string | null }>
  for (const row of rows) yield row.reply ? resolveClarificationReply(db, row.id)?.ownerText ?? '' : row.question
}

function collectDeterministicSummaryData(turns: readonly SummaryTurn[]) {
  const goals: string[] = []
  const constraints: string[] = []
  const quotes: string[] = []
  const seenGoals = new Set<string>()
  const seenConstraints = new Set<string>()
  const seenQuotes = new Set<string>()

  const allowIncognito = turns.length > 0 && turns.every(t => Boolean(t.memoryDisabled))
  const cleanTurns = turns.filter(t => isCleanCompactionTurn(t, allowIncognito))
  for (const turn of cleanTurns) {
    if (turn.clarification)
      pushUnique(constraints, seenConstraints, selectionPrefix + turn.clarification.replace(/\s+/g, ' '), 24)
    const cleanQ = stripNonUserBoilerplate(turn.ownerText ?? turn.question)
    if (!cleanQ) continue
    const clauses = cleanQ
      .split(/[。！？!?\n；;]+/u)
      .map((s) => s.trim())
      .filter(Boolean)

    for (const clause of clauses) {
      if (CONSTRAINT_CLAUSE_RE.test(clause)) {
        if (!turn.clarification) pushUnique(constraints, seenConstraints, clause.slice(0, 200), 24)
        pushUnique(quotes, seenQuotes, `「${clause.slice(0, 180)}」`, 16)
      }
    }

    const compactQ = cleanQ.replace(/\s+/g, ' ').trim()
    if (URL_ANCHOR_RE.test(compactQ) || AMOUNT_ANCHOR_RE.test(compactQ) || CONSTRAINT_CLAUSE_RE.test(compactQ)) {
      URL_ANCHOR_RE.lastIndex = 0
      AMOUNT_ANCHOR_RE.lastIndex = 0
      pushUnique(quotes, seenQuotes, `「${compactQ.slice(0, 180)}」`, 16)
    }
    URL_ANCHOR_RE.lastIndex = 0
    AMOUNT_ANCHOR_RE.lastIndex = 0
  }

  for (const turn of cleanTurns.slice(-4)) {
    const cleanQ = stripNonUserBoilerplate(turn.ownerText ?? turn.question).replace(/\s+/g, ' ').trim()
    // A stale reply is literal context. Its former presets still cannot become owner quotes.
    const goal = turn.clarification === undefined ? stripNonUserBoilerplate(turn.question) : cleanQ
    pushUnique(goals, seenGoals, goal.replace(/\s+/g, ' ').slice(0, 160), 10)
    if (cleanQ) pushUnique(quotes, seenQuotes, `「${cleanQ.slice(0, 180)}」`, 16)
  }

  return { goals, constraints, quotes }
}

export const CHECKPOINT_FOOTER =
  '> 提示：以上为本话题早期历史轮次的结构化压缩检查点。当需要核实摘要之外的早期逐字原话、具体回答细节或前后轮上下文时，请调用 session_search 工具（传入 query 检索关键词，或传入 around_turn_id 与 window 滚动展开未压缩原文）。'

type RollingCheckpointInput = CheckpointRequest & {
  budgetTokens: number
  anchors: Anchor[]
  priorOwners?: Iterable<string>
  priorState?: CheckpointState
  epochNo?: number
}

export async function buildRollingCheckpoint(input: RollingCheckpointInput): Promise<string> {
  return (await rollingCheckpoint(input)).summary
}

async function rollingCheckpoint(input: RollingCheckpointInput) {
  const { priorSummary, turnsToCompact, budgetTokens } = input
  const priorParsed = parseCheckpointSections(priorSummary)
  priorParsed.quotes = verifiedQuotes(priorParsed.quotes, input.priorOwners ?? [])
  const allowIncognito = turnsToCompact.length > 0 && turnsToCompact.every(t => Boolean(t.memoryDisabled))
  const owners = turnsToCompact.filter(t => isCleanCompactionTurn(t, allowIncognito)).map(t => t.ownerText ?? t.question)
  const evidence = owners.concat(priorParsed.quotes.map(quoteText))
  const deterministic = collectDeterministicSummaryData(turnsToCompact)
  const completion = await requestModelCheckpointSummary(input, quotes => verifiedQuotes(quotes, evidence))
  const llmParsed = completion?.sections

  const anchorLines = formatAnchorLines(input.anchors)

  const hasPriorState = Boolean(input.priorState && input.priorState.items.length > 0)
  const goals: string[] = []
  const seenGoals = new Set<string>()
  for (const item of llmParsed?.goals ?? []) pushUnique(goals, seenGoals, item, 10)
  for (const item of deterministic.goals) pushUnique(goals, seenGoals, item, 10)
  if (!hasPriorState) for (const item of priorParsed.goals) pushUnique(goals, seenGoals, item, 10)

  const constraints: string[] = []
  const seenConstraints = new Set<string>()
  if (!hasPriorState) {
    for (const item of priorParsed.constraints) {
      if (!item.startsWith(selectionPrefix) && CONSTRAINT_CLAUSE_RE.test(item)) pushUnique(constraints, seenConstraints, item, 24)
    }
  }
  for (const item of deterministic.constraints) pushUnique(constraints, seenConstraints, item, 24)
  for (const item of llmParsed?.constraints ?? []) pushUnique(constraints, seenConstraints, item, 24)
  if (!hasPriorState) for (const item of priorParsed.constraints) pushUnique(constraints, seenConstraints, item, 24)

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

  const boundSelectionLines = (list: readonly string[]) => {
    let selectionTokens = Math.min(600, Math.max(120, Math.floor(budgetTokens * 0.15)))
    return list.flatMap(item => {
      if (!item.startsWith(selectionPrefix)) return [item]
      const line = fitLine(item, 220, selectionTokens - 2)
      if (!line.startsWith(selectionPrefix) || line === selectionPrefix + '…') return []
      selectionTokens -= estimateTextTokens('- ' + line + '\n')
      return [line]
    })
  }
  const boundedConstraints = boundSelectionLines(constraints)

  const nextState = buildNextCheckpointState(input.priorState ?? emptyCheckpointState(), {
    epochNo: input.epochNo ?? 1,
    goals,
    constraints: boundedConstraints,
    turnsToCompact,
  })
  const stateGoals = nextState.items.filter(i => i.section === 'goal' && i.status === 'active').map(i => i.text)
  const stateConstraints = nextState.items.filter(i => i.section === 'constraint' && i.status === 'active').map(i => i.text)
  const trackedGoals = nextState.items.some(i => i.section === 'goal')
  const trackedConstraints = nextState.items.some(i => i.section === 'constraint')
  const finalGoals = trackedGoals ? stateGoals : goals
  const finalConstraints = boundSelectionLines(trackedConstraints ? stateConstraints : boundedConstraints)

  const summary = renderBudgetedCheckpoint({
    goals: finalGoals,
    constraints: finalConstraints,
    anchorLines,
    quotes,
    epochs: nextState.epochs,
    budgetTokens,
    footer: CHECKPOINT_FOOTER,
  })
  return { summary, state: nextState, acceptedParent: completion?.parent }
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
  forbiddenSecrets?: () => readonly string[]
  focusHint?: string
  selectParent?: (turns: ActiveTurnRow[], epoch: number) => ((phase: 'send' | 'commit') => PiCacheFork | undefined) | undefined
  onCheckpointAttempt?: CheckpointRequest['onCheckpointAttempt']
  excludeTurnId?: string | null
  memoryDisabled?: boolean
}): Promise<CompactionRunResult | null> {
  const { db, topic, budgetTokens, tailBudgetTokens, memory, modelConfig, excludeTurnId } = input
  if (!db.open) return null

  const secrets = trackSecrets(input.forbiddenSecrets ?? (() => []), modelConfig?.key)
  const initial = secrets.refresh()
  const snapshot = db.transaction(() => {
    redactTopic(db, topic, initial)
    const state = computeTopicContextEstimate(db, {
      topic, systemTokens: input.systemTokens, toolsTokens: input.toolsTokens, excludeTurnId,
    })
    for (const row of state.activeTurns) redactReplay(db, row, initial)
    return state
  })()
  if (snapshot.activeTurns.length <= MIN_RECENT_TURNS) return null

  const tailCount = selectRecentTailCount(
    snapshot.activeTurns.map((t) => ({
      question: t.replayQuestion,
      answer: replayAssistantText(t),
      image: parseVisionFlag(t.image) ? true : undefined,
      files: t.files ? new Array(parseFileCount(t.files)) : undefined,
    })),
    tailBudgetTokens,
    MIN_RECENT_TURNS,
  )
  const compactCount = snapshot.activeTurns.length - tailCount
  if (compactCount <= 0) return null

  const parent = input.selectParent?.(snapshot.activeTurns, snapshot.compactionCount)
  const turnsToCompact = snapshot.activeTurns.slice(0, compactCount)
  const maxCompactedRowid = turnsToCompact.at(-1)!.rowid

  // A replaced archive is unsafe even for the smaller digest. Check it before each
  // inference and in the write transaction. Later appends fall outside this interval.
  const archiveMatches = () => {
    const current = db.prepare(`SELECT 1 FROM chat_topics
      WHERE id=? AND compacted_through_rowid=? AND compaction_count=?`)
      .get(topic, snapshot.compactedThroughRowid, snapshot.compactionCount)
    if (!current) return false
    const held = db.prepare(
      `SELECT id, question, answer, state, tainted, history_tainted, memoryDisabled, secretBlocked, failure, generation, created FROM ${replayTurns}
       WHERE topic=? AND rowid>? AND rowid<=? AND kind='chat' AND compacted=0 ORDER BY rowid`,
    ).all(topic, snapshot.compactedThroughRowid, maxCompactedRowid) as ActiveTurnRow[]
    return held.length === turnsToCompact.length && held.every((t, i) => {
      const saved = turnsToCompact[i]!
      return t.id === saved.id && t.generation === saved.generation && t.created === saved.created && t.state === saved.state &&
        t.question === saved.question && t.answer === saved.answer &&
        t.tainted === saved.tainted && t.history_tainted === saved.history_tainted &&
        t.memoryDisabled === saved.memoryDisabled && t.secretBlocked === saved.secretBlocked && t.failure === saved.failure
    })
  }
  const currentModel = () => db.open && archiveMatches() ? input.modelConfig : null

  const previous = db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=?').pluck().get(topic) as string
  const topicIsPrivate = turnsToCompact.length > 0 && turnsToCompact.every(t => t.memoryDisabled === 1)
  const anchorInputs: string[] = []
  const summaryTurns = turnsToCompact.map(t => {
    const reply = t.replyCardId ? resolveClarificationReply(db, t.id) : undefined
    const anchorText = secrets.redact(clarificationAnchorInput(t.question, reply))
    const secretBlocked = Number(Boolean(t.secretBlocked) || isSecretBlockedFailure(t.failure))
    const item = {
      id: t.id, kind: t.kind, question: t.replayQuestion, answer: t.replayAnswer,
      hasCard: t.replayAnswer !== t.answer, ownerText: reply && secrets.redact(reply.ownerText), scopeText: reply?.scopeText,
      clarification: reply?.activeParent ? anchorText : undefined,
      memoryDisabled: t.memoryDisabled, tainted: t.tainted, historyTainted: t.history_tainted, secretBlocked,
    }
    if (isCleanCompactionTurn(item, topicIsPrivate) && t.state === 'done') {
      anchorInputs.push(anchorText)
      // Preserve objective confirmation codes / versions / paths from clean assistant answers,
      // while strictly excluding draft URLs and negative instructions from assistant prose.
      const objectiveIds = extractAnchors(t.answer)
        .filter(([kind]) => kind === 'ids' || kind === 'versions' || kind === 'paths')
        .slice(0, 4)
        .map(([, value]) => value)
      if (objectiveIds.length) anchorInputs.push(objectiveIds.join(' '))
    }
    return item
  })
  const hasForbiddenForkTurn = summaryTurns.some(t => t.secretBlocked || (!topicIsPrivate && t.memoryDisabled))
  const anchors = mergeAnchors(previous, anchorInputs, snapshot.compactionCount + 1)
  const hasCleanFlushTurn = turnsToCompact.some(
    (t, i) => t.kind === 'chat' && t.state === 'done' && !t.memoryDisabled && !t.tainted && !t.history_tainted && !summaryTurns[i]!.secretBlocked,
  )
  const callerIsPrivate = Boolean(
    input.memoryDisabled || (excludeTurnId && db.prepare('SELECT memoryDisabled FROM turns WHERE id=?').pluck().get(excludeTurnId) === 1),
  )
  const candidates =
    memory && modelConfig && hasCleanFlushTurn
      ? await extractDurableMemories(
          currentModel,
          summaryTurns.map((t, i) => ({
            id: t.id, topic, generation: turnsToCompact[i]?.generation ?? 0,
            created: resolveTurnStatementAt(db, t.id)?.created ?? turnsToCompact[i]?.created ?? 0,
            state: turnsToCompact[i]?.state, kind: t.kind, memoryDisabled: t.memoryDisabled, tainted: t.tainted,
            historyTainted: t.historyTainted, secretBlocked: t.secretBlocked,
            question: t.ownerText ?? t.question, answer: t.answer, scopeText: t.scopeText,
          })),
          secrets.refresh,
          callerIsPrivate
            ? undefined
            : { load: () => memory.listCoreSnapshot({ maxCore: 64, maxChars: 10_000 }), isLive: (snap) => memory.verifyCoreSnapshotUnchanged(snap) },
        )
      : []
  if (!db.open) return null
  if (memory && !callerIsPrivate) await Promise.all(candidates.map((item) => memory.prepareTextEmbedding(item.text)))
  if (!db.open || (modelConfig && !input.modelConfig)) return null
  const previousEpoch = loadLatestEpoch(db, topic)
  const priorState = parseCheckpointState(previousEpoch?.state_json)
  const nextEpochNo = snapshot.compactionCount + 1
  const { summary, state: nextState, acceptedParent } = await rollingCheckpoint({
    anchors, budgetTokens,
    priorSummary: snapshot.checkpointSummary,
    priorOwners: archivedOwners(db, topic),
    priorState,
    epochNo: nextEpochNo,
    focusHint: input.focusHint,
    turnsToCompact: summaryTurns,
    get modelConfig() { return currentModel() },
    get cacheFork() {
      if (hasForbiddenForkTurn) return undefined
      const fork = parent?.('send')
      return fork && { parent: fork, answer: replayAssistantText(snapshot.activeTurns.at(-1)!), tailCount }
    },
    onCheckpointAttempt: input.onCheckpointAttempt,
    get forbiddenSecrets() { return secrets.refresh() },
  })
  if (!db.open || (modelConfig && !input.modelConfig)) return null
  secrets.refresh()
  const nextSummary = secrets.redact(summary)
  for (const anchor of anchors) anchor.value = secrets.redact(anchor.value)
  for (const item of nextState.items) item.text = secrets.redact(item.text)
  for (const ep of nextState.epochs) ep.preview = secrets.redact(ep.preview)

  return db
    .transaction((): CompactionRunResult | null => {
      if (!archiveMatches() || (acceptedParent && parent?.('commit') !== acceptedParent)) return null
      const safe = candidates.filter(item => item.text === secrets.redact(item.text) && (!item.quote || item.quote === secrets.redact(item.quote)))
      const flushedMemories = memory && !callerIsPrivate ? flushDurableMemories(memory, safe) : []
      const { marked } = recordCompactionEpochInTx(db, {
        topic,
        epochNo: nextEpochNo,
        prevEpochId: previousEpoch?.id ?? null,
        summary: nextSummary,
        state: nextState,
        turns: turnsToCompact.map(t => ({ id: t.id, generation: t.generation })),
        throughRowid: maxCompactedRowid,
        now: Date.now(),
      })

      const remainingTurns = loadActiveTopicTurns(db, topic, excludeTurnId)
      let remainingTokens = (input.systemTokens ?? 0) + (input.toolsTokens ?? 0) + estimateTextTokens(nextSummary) + 48
      for (const row of remainingTurns) {
        remainingTokens += singleTurnEstimate(row)
      }
      if (db.prepare(
        `UPDATE chat_topics
       SET checkpoint_summary = ?, checkpoint_anchors = ?,
           compacted_through_rowid = ?,
           compaction_count = ?,
           anchor_turn_id = NULL,
           anchor_prompt_tokens = 0,
           estimated_tokens = ?
       WHERE id = ?`,
      ).run(nextSummary, JSON.stringify(anchors), maxCompactedRowid, nextEpochNo, remainingTokens, topic).changes !== 1)
        throw Error('检查点提交失败')

      return {
        topicId: topic,
        compactedTurns: marked,
        keptTailTurns: remainingTurns.length,
        compactedThroughRowid: maxCompactedRowid,
        compactionCount: nextEpochNo,
        flushedMemories,
        checkpointSummary: nextSummary,
        estimatedTokensAfter: remainingTokens,
      }
    })
    .immediate()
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
       WHERE topic = ? AND kind = 'chat' AND state != 'writing'`,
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
