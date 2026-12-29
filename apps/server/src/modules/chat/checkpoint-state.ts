import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { CompactionEpoch } from '@aide/contracts'
import { estimateTextTokens } from './token-budget.js'
import type { ParsedCheckpointSections, SummaryTurn } from './checkpoint-request.js'

export type CheckpointItem = {
  id: string
  section: 'goal' | 'constraint'
  text: string
  revision: number
  status: 'active' | 'cancelled'
  epochNo: number
}

export type EpochIndexEntry = {
  epochNo: number
  turnCount: number
  firstTurnId: string
  lastTurnId: string
  preview: string
}

export type CheckpointState = {
  version: 1
  items: CheckpointItem[]
  epochs: EpochIndexEntry[]
}

export type StoredEpochRow = {
  id: string
  topic: number
  epoch_no: number
  prev_epoch_id: string | null
  summary: string
  state_json: string
  member_ids_json: string
  member_count: number
  through_rowid: number
  created_at: number
  invalidated_at: number | null
}

export function emptyCheckpointState(): CheckpointState {
  return { version: 1, items: [], epochs: [] }
}

export function parseCheckpointState(raw?: string | null): CheckpointState {
  if (!raw) return emptyCheckpointState()
  try {
    const parsed = JSON.parse(raw) as Partial<CheckpointState>
    if (parsed && parsed.version === 1 && Array.isArray(parsed.items) && Array.isArray(parsed.epochs)) {
      return {
        version: 1,
        items: parsed.items.filter(
          (item): item is CheckpointItem =>
            Boolean(item && typeof item.id === 'string' && typeof item.text === 'string' && (item.section === 'goal' || item.section === 'constraint')),
        ),
        epochs: parsed.epochs.filter(
          (e): e is EpochIndexEntry =>
            Boolean(e && typeof e.epochNo === 'number' && typeof e.firstTurnId === 'string' && typeof e.lastTurnId === 'string'),
        ),
      }
    }
  } catch {}
  return emptyCheckpointState()
}

export function loadLatestEpoch(db: Database.Database, topic: number): StoredEpochRow | null {
  const row = db
    .prepare(
      `SELECT id, topic, epoch_no, prev_epoch_id, summary, state_json, member_ids_json,
              member_count, through_rowid, created_at, invalidated_at
       FROM compaction_epochs
       WHERE topic = ? AND invalidated_at IS NULL
       ORDER BY epoch_no DESC, rowid DESC LIMIT 1`,
    )
    .get(topic) as StoredEpochRow | undefined
  return row ?? null
}

function normKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function extractSubjectTokens(text: string): Set<string> {
  const cleaned = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^(?:澄清选择：|\[更新\]|\[取消\])\s*/u, '')
    .replace(/\d+(?:\.\d+)?/g, '')
  const words = new Intl.Segmenter('zh', { granularity: 'word' })
  const stop = /^(?:用户|我|我的|预算|上限|决定|确认|采用|改为|改成|更新|调整|不要|禁止|必须|目前|现在|以后|以及|或者|一个|每次|每晚)$/u
  const tokens = new Set<string>()
  for (const { segment, isWordLike } of words.segment(cleaned)) {
    if (isWordLike && segment.length >= 2 && !stop.test(segment)) tokens.add(segment)
  }
  return tokens
}

const EXPLICIT_AMEND_RE = /^\[(?:更新|变更)\]|(?:改为|改成|调整为|上调|下调|更改为|更新为|变更为|解除|取消|不再使用|不再限制)/u

function isAmendMatch(older: string, newer: string, explicitAmend: boolean): boolean {
  const oldNorm = normKey(older)
  const newNorm = normKey(newer)
  if (!oldNorm || !newNorm) return false
  if (oldNorm === newNorm) return true
  if (!explicitAmend) return false
  const oldToks = extractSubjectTokens(older)
  const newToks = extractSubjectTokens(newer)
  if (!oldToks.size || !newToks.size) return false
  let overlap = 0
  for (const t of oldToks) if (newToks.has(t)) overlap++
  const ratio = overlap / Math.min(oldToks.size, newToks.size)
  // Require explicit amendment intent plus strong non-numeric stem overlap (>=2 shared tokens and >=50% ratio,
  // or full single-stem match when the shorter constraint only has 1 domain token).
  return (overlap >= 2 && ratio >= 0.5) || (Math.min(oldToks.size, newToks.size) === 1 && overlap === 1 && ratio === 1)
}

export function buildNextCheckpointState(
  prev: CheckpointState,
  input: {
    epochNo: number
    goals: readonly string[]
    constraints: readonly string[]
    turnsToCompact: readonly SummaryTurn[]
  },
): CheckpointState {
  const items: CheckpointItem[] = prev.items.map(item => ({ ...item }))

  const upsert = (section: 'goal' | 'constraint', rawText: string) => {
    const trimmed = rawText.trim()
    if (!trimmed) return
    const isCancel = /^\[取消\]/u.test(trimmed)
    const explicitAmend = isCancel || EXPLICIT_AMEND_RE.test(trimmed)
    const cleanText = trimmed.replace(/^\[(?:更新|变更|取消)\]\s*/u, '').trim()
    if (!cleanText) return
    const cleanNorm = normKey(cleanText)

    const existing = items.find(
      item =>
        item.section === section &&
        item.status === 'active' &&
        (normKey(item.text) === cleanNorm || isAmendMatch(item.text, cleanText, explicitAmend)),
    )
    if (existing) {
      if (isCancel) {
        existing.status = 'cancelled'
        existing.revision++
        existing.epochNo = input.epochNo
      } else if (normKey(existing.text) !== cleanNorm) {
        existing.text = cleanText
        existing.revision++
        existing.epochNo = input.epochNo
      } else {
        existing.epochNo = Math.max(existing.epochNo, input.epochNo)
      }
      return
    }
    if (isCancel) return
    items.push({
      id: `${section[0]}${input.epochNo}-${items.length + 1}`,
      section,
      text: cleanText,
      revision: 1,
      status: 'active',
      epochNo: input.epochNo,
    })
  }

  for (const goal of input.goals) upsert('goal', goal)
  for (const constraint of input.constraints) upsert('constraint', constraint)

  // Keep active items newest-epoch/highest-revision first; bound total items to prevent unbounded JSON bloat.
  const activeGoals = items
    .filter(i => i.section === 'goal' && i.status === 'active')
    .sort((a, b) => b.epochNo - a.epochNo || b.revision - a.revision)
    .slice(0, 12)
  const activeConstraints = items
    .filter(i => i.section === 'constraint' && i.status === 'active')
    .sort((a, b) => b.epochNo - a.epochNo || b.revision - a.revision)
    .slice(0, 28)
  const cancelled = items.filter(i => i.status === 'cancelled').slice(-12)

  const previewSource = input.constraints[0] ?? input.goals[0] ?? '无新增可信结论'
  const nextEpoch: EpochIndexEntry = {
    epochNo: input.epochNo,
    turnCount: input.turnsToCompact.length,
    firstTurnId: input.turnsToCompact[0]?.id ?? '',
    lastTurnId: input.turnsToCompact.at(-1)?.id ?? '',
    preview: previewSource.replace(/\s+/g, ' ').slice(0, 60),
  }
  const epochs = [...prev.epochs.filter(e => e.epochNo < input.epochNo), nextEpoch].slice(-16)

  return {
    version: 1,
    items: [...activeGoals, ...activeConstraints, ...cancelled],
    epochs,
  }
}

export function formatEpochTocLine(epochs: readonly EpochIndexEntry[]): string {
  if (!epochs.length) return ''
  const parts = epochs
    .slice(-8)
    .map(e => `E${e.epochNo}(${e.turnCount}轮, turn_id=${e.firstTurnId})`)
  return `归档代次：${parts.join(' → ')}`
}

// Reserved 4-section budget allocation (20% goals / 40% constraints / 25% anchors / 15% quotes)
// with surplus rollover so no section starves exact anchors or verified quotes across multi-gen rolls.
export function renderBudgetedCheckpoint(input: {
  goals: readonly string[]
  constraints: readonly string[]
  anchorLines: readonly string[]
  quotes: readonly string[]
  epochs: readonly EpochIndexEntry[]
  budgetTokens: number
  footer: string
}): string {
  const renderList = (items: readonly string[]) => (items.length ? items.map(item => `- ${item}`).join('\n') : '- （暂无）')
  const render = (sections: ParsedCheckpointSections) =>
    [
      '<checkpoint>',
      '## 1. 当前目标与待办',
      renderList(sections.goals),
      '',
      '## 2. 已确认结论与约束',
      renderList(sections.constraints),
      '',
      '## 3. 精确锚点',
      renderList(sections.anchorLines),
      '',
      '## 4. 关键用户原话',
      renderList(sections.quotes),
      '',
      input.footer,
      '</checkpoint>',
    ].join('\n')

  const emptySections: ParsedCheckpointSections = { goals: [], constraints: [], anchorLines: [], quotes: [] }
  const totalBudget = Math.max(120, Math.floor(input.budgetTokens * 0.75) - estimateTextTokens(render(emptySections)))
  const tocLine = formatEpochTocLine(input.epochs)
  const fullAnchors = tocLine ? [...input.anchorLines, tocLine] : [...input.anchorLines]

  const candidates: Record<keyof ParsedCheckpointSections, readonly string[]> = {
    goals: input.goals,
    constraints: input.constraints,
    anchorLines: fullAnchors,
    quotes: input.quotes,
  }
  const shares: Record<keyof ParsedCheckpointSections, number> = {
    goals: 0.2,
    constraints: 0.4,
    anchorLines: 0.25,
    quotes: 0.15,
  }

  const sections: ParsedCheckpointSections = { goals: [], constraints: [], anchorLines: [], quotes: [] }
  const taken = new Map<keyof ParsedCheckpointSections, Set<number>>([
    ['goals', new Set()],
    ['constraints', new Set()],
    ['anchorLines', new Set()],
    ['quotes', new Set()],
  ])
  let usedTotal = 0

  // Pass 1: honor each section's reserved share first (anchors -> constraints -> goals -> quotes).
  for (const key of ['anchorLines', 'constraints', 'goals', 'quotes'] as const) {
    let sectionLimit = Math.floor(totalBudget * shares[key])
    const list = candidates[key]
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!
      const cost = estimateTextTokens('- ' + item + '\n')
      if (cost > sectionLimit || usedTotal + cost > totalBudget) continue
      sections[key].push(item)
      taken.get(key)!.add(i)
      sectionLimit -= cost
      usedTotal += cost
    }
  }

  // Pass 2: roll unused tokens into remaining items in priority order (anchors -> constraints -> goals -> quotes).
  let surplus = totalBudget - usedTotal
  for (const key of ['anchorLines', 'constraints', 'goals', 'quotes'] as const) {
    const list = candidates[key]
    const seen = taken.get(key)!
    for (let i = 0; i < list.length && surplus > 0; i++) {
      if (seen.has(i)) continue
      const item = list[i]!
      const cost = estimateTextTokens('- ' + item + '\n')
      if (cost > surplus) continue
      sections[key].push(item)
      seen.add(i)
      surplus -= cost
    }
  }

  return render(sections)
}

export function recordCompactionEpochInTx(
  db: Database.Database,
  input: {
    topic: number
    epochNo: number
    prevEpochId: string | null
    summary: string
    state: CheckpointState
    turns: readonly { id: string; generation: number | null }[]
    throughRowid: number
    now: number
  },
): { epochId: string; marked: number } {
  const epochId = randomUUID()
  const memberIds = input.turns.map(t => t.id)
  if (
    db
      .prepare(
        `INSERT INTO compaction_epochs(
           id, topic, epoch_no, prev_epoch_id, summary, state_json, member_ids_json,
           member_count, through_rowid, created_at
         ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        epochId,
        input.topic,
        input.epochNo,
        input.prevEpochId,
        input.summary,
        JSON.stringify(input.state),
        JSON.stringify(memberIds),
        memberIds.length,
        input.throughRowid,
        input.now,
      ).changes !== 1
  ) {
    throw Error('检查点代次记录未提交')
  }

  const markOne = db.prepare(
    `UPDATE turns
     SET compacted = 1, compaction_epoch_id = ?, compacted_generation = ?
     WHERE id = ? AND topic = ? AND compacted = 0 AND kind = 'chat' AND state != 'writing'
     RETURNING id`,
  )
  let marked = 0
  for (const t of input.turns) {
    const row = markOne.get(epochId, t.generation ?? 0, t.id, input.topic) as { id: string } | undefined
    if (!row || row.id !== t.id) throw Error('归档成员标记未提交')
    marked++
  }
  return { epochId, marked }
}

export function invalidateCompactionEpochsInTx(db: Database.Database, topic: number, now: number): number {
  const invalidated = db
    .prepare('UPDATE compaction_epochs SET invalidated_at = COALESCE(invalidated_at, ?) WHERE topic = ? AND invalidated_at IS NULL')
    .run(now, topic).changes
  db.prepare('UPDATE turns SET compaction_epoch_id = NULL, compacted_generation = NULL WHERE topic = ? AND compaction_epoch_id IS NOT NULL').run(topic)
  return invalidated
}

export function resetTopicArchiveInTx(db: Database.Database, topic: number, now: number): number {
  const invalidated = invalidateCompactionEpochsInTx(db, topic, now)
  db.prepare('UPDATE turns SET compacted = 0 WHERE topic = ? AND compacted != 0').run(topic)
  db.prepare(
    `UPDATE chat_topics
     SET compacted_through_rowid = 0,
         checkpoint_summary = '',
         checkpoint_anchors = '[]',
         anchor_turn_id = NULL,
         anchor_prompt_tokens = 0
     WHERE id = ?`,
  ).run(topic)
  return invalidated
}

export function listTopicEpochs(db: Database.Database, topic: number): CompactionEpoch[] {
  const rows = db
    .prepare(
      `SELECT id, topic, epoch_no, prev_epoch_id, summary, member_count, through_rowid, created_at, invalidated_at
       FROM compaction_epochs
       WHERE topic = ? AND invalidated_at IS NULL
       ORDER BY epoch_no DESC, rowid DESC LIMIT 32`,
    )
    .all(topic) as Omit<StoredEpochRow, 'state_json' | 'member_ids_json'>[]
  return rows.map(row => ({
    id: row.id,
    topic: row.topic,
    epochNo: row.epoch_no,
    prevEpochId: row.prev_epoch_id,
    summary: row.summary,
    memberCount: row.member_count,
    throughRowid: row.through_rowid,
    createdAt: row.created_at,
  }))
}
