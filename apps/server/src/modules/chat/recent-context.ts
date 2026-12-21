import type Database from 'better-sqlite3'
import { Turn, type MediaRef } from '@aide/contracts'
import type { ConverseHistoryMessage } from '../../adapters/pi/index.js'
import type { Picture } from '../attachments/index.js'
import {
  DEFAULT_TAIL_TOKENS,
  MIN_RECENT_TURNS,
  condenseOlderAssistantContent,
  selectRecentTailCount,
} from './compaction.js'

export const IMAGE_EVICTION_BATCH = 8
export const MAX_INLINE_IMAGES = 20
export const MAX_INLINE_IMAGE_BYTES = 16 * 1024 * 1024

export type RecentMessage = {
  role: 'user' | 'assistant'
  content: string
  image?: { id: string; mode: 'text' | 'vision' }
  files?: MediaRef[]
  olderOutsideTail?: boolean
}

export type RecentContextOptions = {
  stage1Prune?: boolean
  tailBudgetTokens?: number
  customBudget?: boolean
}

const budget = 96000
const preview = 512
const maxUtf8BytesPerUnit = 3
const minExcerpt = 8
const gap = '\n（回答中段已省略。如可查历史，按关键词核对原文。缺少依据时请说明，不要推测。）\n'
const earlier = '（更早的问答已省略，涉及先前约束时请先核对。）\n'

const clock = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })

function excerpt(start: string, end: string, limit: number) {
  const chars = limit - gap.length
  const head = start.slice(0, Math.floor(chars / 2)).replace(/[\uD800-\uDBFF]$/, '')
  const tail = end.slice(-Math.ceil(chars / 2)).replace(/^[\uDC00-\uDFFF]/, '')
  return head + gap + tail
}

function pair(t: typeof Turn._output, large: boolean) {
  const source = t.kind === 'task' ? '，后台委托到点执行，这不是用户发来的消息' : ''
  const question = `（${clock(t.created)}${source}）${t.question}`
  const answer = t.state === 'done' ? t.answer : t.answer.trim()
  const artifactNote = t.artifacts.length
    ? '\n' +
      t.artifacts
        .map(
          (a) =>
            `[本轮已生成产物: ${a.title} | artifact_id=${a.id} | version=v${a.version} | kind=${a.kind}]`,
        )
        .join('\n')
    : ''
  const note =
    (t.state === 'done'
      ? t.suggestions
          .filter((s) => s.state === 'pending')
          .map(
            (s) =>
              `\n（回答下方有一条待用户确认的记忆建议：「${s.text}」；由用户自己点选，回答里不要再提这条建议）`,
          )
          .join('')
      : answer || large
        ? `\n（${t.stopped ? '这次回答被用户停止，以上是停止前写出的部分' : '这次回答没有完成，以上是中断前写出的部分'}）`
        : '（这次回答没有完成）') + artifactNote
  const image = t.image ? { id: t.image.id, mode: t.image.mode } : undefined
  const files = t.files.length ? t.files : undefined
  const toolNames = t.activity.map((a) => a.tool)
  return {
    id: t.id,
    question,
    answer,
    note,
    large,
    image,
    files,
    toolNames,
    reserved: large ? preview : Math.min(answer.length, preview),
  }
}

export function archivedImageMarker(id: string) {
  return `[历史图片已归档: ${id}]`
}

export function computeEvictedImageCount(byteSizes: readonly number[]) {
  const total = byteSizes.length
  let evicted = 0
  const bytesFrom = (start: number) => {
    let sum = 0
    for (let i = start; i < total; i++) sum += byteSizes[i]!
    return sum
  }
  while (
    evicted < total &&
    (total - evicted > MAX_INLINE_IMAGES || bytesFrom(evicted) > MAX_INLINE_IMAGE_BYTES)
  ) {
    evicted += IMAGE_EVICTION_BATCH
  }
  return Math.min(evicted, total)
}

export async function resolveRecentImages(
  messages: readonly RecentMessage[],
  loadPicture: ((id: string, mode: 'text' | 'vision', signal: AbortSignal) => Promise<Picture | string>) | undefined,
  signal: AbortSignal,
  forceText = false,
): Promise<ConverseHistoryMessage[]> {
  const imageIndices: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === 'user' && messages[i]!.image) imageIndices.push(i)
  }
  if (!imageIndices.length) {
    return messages.map(({ role, content }) => ({ role, content }))
  }
  const total = imageIndices.length
  let countEvicted = 0
  while (total - countEvicted > MAX_INLINE_IMAGES) countEvicted += IMAGE_EVICTION_BATCH

  const resolved = new Array<Picture | string>(total).fill('evicted')
  const byteSizes = new Array<number>(total).fill(0)

  for (let j = countEvicted; j < total; j++) {
    if (signal.aborted) break
    const img = messages[imageIndices[j]!]!.image!
    const targetMode = forceText || img.mode === 'text' ? 'text' : 'vision'
    const result = loadPicture ? await loadPicture(img.id, targetMode, signal) : '不可用'
    resolved[j] = result
    if (typeof result !== 'string' && result.mode === 'vision') {
      byteSizes[j] = Buffer.byteLength(result.jpeg, 'base64')
    }
  }

  const evicted = computeEvictedImageCount(byteSizes)
  const indexToRank = new Map(imageIndices.map((msgIdx, rank) => [msgIdx, rank]))

  return messages.map((msg, msgIdx): ConverseHistoryMessage => {
    const rank = indexToRank.get(msgIdx)
    if (rank === undefined || !msg.image) return { role: msg.role, content: msg.content }
    if (rank < evicted) {
      return { role: 'user', content: `${msg.content}\n${archivedImageMarker(msg.image.id)}` }
    }
    const pic = resolved[rank]!
    if (typeof pic === 'string') {
      return { role: 'user', content: `${msg.content}\n${archivedImageMarker(msg.image.id)}` }
    }
    if (pic.mode === 'text') {
      const header = `图片识别文字${pic.truncated ? '（仅前 12000 码元，后文未提供）' : ''}：\n${JSON.stringify(pic.text)}`
      return { role: 'user', content: `${header}\n\n${msg.content}` }
    }
    return {
      role: 'user',
      content: msg.content,
      image: { data: pic.jpeg, mimeType: pic.mimeType ?? 'image/jpeg' },
    }
  })
}

export function recentContext(
  db: Database.Database,
  topic: number,
  id: string,
  options: RecentContextOptions = {},
): RecentMessage[] {
  const targetRowid = db.prepare('SELECT rowid FROM turns WHERE id=?').pluck().get(id) as
    | number
    | undefined
  if (targetRowid === undefined) return []

  const topicMeta = db
    .prepare(
      'SELECT checkpoint_summary, compacted_through_rowid, compaction_count FROM chat_topics WHERE id=?',
    )
    .get(topic) as
    | { checkpoint_summary: string; compacted_through_rowid: number; compaction_count: number }
    | undefined

  const useCompactedView = Boolean(
    topicMeta &&
      topicMeta.compacted_through_rowid > 0 &&
      targetRowid > topicMeta.compacted_through_rowid,
  )
  const floorRowid = useCompactedView ? topicMeta!.compacted_through_rowid : 0

  const hasImages = Boolean(
    db
      .prepare(
        `SELECT 1 FROM turns
         WHERE topic=? AND rowid > ? AND rowid < ?
           AND (? = 0 OR compacted = 0)
           AND kind IN ('chat','task') AND state!='writing' AND image IS NOT NULL
           AND (history IS NULL OR (json_valid(history) AND json_extract(history,'$.request') IS NULL))
         LIMIT 1`,
      )
      .pluck()
      .get(topic, floorRowid, targetRowid, useCompactedView ? 1 : 0),
  )

  const turnLimit =
    hasImages || useCompactedView || options.customBudget || (topicMeta?.compaction_count ?? 0) > 0
      ? 200
      : 20

  const rows = db
    .prepare(
      `SELECT id,question,kind,topic,created,state,stopped,suggestions,image,files,artifacts,activity,
         CASE WHEN octet_length(answer) <= CASE WHEN state='interrupted' THEN ? ELSE ? END
           THEN answer END AS answer FROM turns
       WHERE topic=? AND rowid > ? AND rowid < ?
         AND (? = 0 OR compacted = 0)
         AND kind IN ('chat','task') AND state!='writing'
         AND (history IS NULL OR (json_valid(history) AND json_extract(history,'$.request') IS NULL))
       ORDER BY rowid DESC LIMIT ?`,
    )
    .all(
      budget * maxUtf8BytesPerUnit,
      preview * maxUtf8BytesPerUnit,
      topic,
      floorRowid,
      targetRowid,
      useCompactedView ? 1 : 0,
      turnLimit,
    ) as {
    answer: string | null
    image: string | null
    files: string | null
    artifacts: string | null
    activity: string | null
  }[]

  const pairs = rows.map((row) =>
    pair(
      Turn.parse({
        ...row,
        answer: row.answer ?? '',
        image: row.image ? JSON.parse(row.image) : undefined,
        files: row.files ? JSON.parse(row.files) : [],
        artifacts: row.artifacts ? JSON.parse(row.artifacts) : [],
        activity: row.activity ? JSON.parse(row.activity) : [],
      }),
      row.answer === null,
    ),
  )

  const checkpointSummary = useCompactedView ? (topicMeta?.checkpoint_summary ?? '').trim() : ''
  const checkpointPair: RecentMessage[] = checkpointSummary
    ? [
        {
          role: 'user',
          content: `[历史对话压缩检查点 | 同一话题早期对话结构化摘要]\n\n${checkpointSummary}`,
        },
        {
          role: 'assistant',
          content:
            '已载入本话题的历史检查点、已确认约束与精确锚点。后续回答将严格遵循上述目标与禁忌约束；若需核实早期逐字原话或未列出的细节，将调用 session_search 回查原文。',
        },
      ]
    : []
  const checkpointChars = checkpointPair.reduce((sum, m) => sum + m.content.length, 0)

  let free = Math.max(preview * 2, budget - checkpointChars)
  for (const item of pairs) free -= item.question.length + item.note.length + item.reserved
  for (let i = pairs.length - 1; i >= 0 && free < 0; i--) {
    const item = pairs[i]!
    const saved = Math.min(-free, Math.max(0, item.reserved - gap.length - minExcerpt))
    item.reserved -= saved
    free += saved
  }
  if (free < 0) {
    free -= earlier.length
    while (free < 0 && pairs.length) {
      const item = pairs.pop()!
      free += item.question.length + item.note.length + item.reserved
    }
    if (pairs.length) pairs.at(-1)!.question = earlier + pairs.at(-1)!.question
  }
  const read = db.prepare(`SELECT substr(CAST(answer AS BLOB),1,@bytes) AS head,
    CASE WHEN octet_length(answer)>@bytes THEN substr(CAST(answer AS BLOB),-@tail) END AS tail
    FROM turns WHERE id=@id`)
  for (const item of pairs) {
    const limit = free + item.reserved
    if (item.large) {
      const { head, tail } = read.get({
        id: item.id,
        bytes: limit * maxUtf8BytesPerUnit,
        tail: Math.ceil(limit / 2) * maxUtf8BytesPerUnit,
      }) as { head: Buffer; tail: Buffer | null }
      item.answer = tail ? excerpt(head.toString(), tail.toString(), limit) : head.toString()
    }
    if (item.answer.length > limit) item.answer = excerpt(item.answer, item.answer, limit)
    free = limit - item.answer.length
  }

  const chronological = pairs.reverse()
  const tailCount = options.stage1Prune
    ? selectRecentTailCount(
        chronological.map((item) => ({
          question: item.question,
          answer: item.answer + item.note,
          image: item.image,
          files: item.files,
        })),
        options.tailBudgetTokens ?? DEFAULT_TAIL_TOKENS,
        MIN_RECENT_TURNS,
      )
    : chronological.length
  const olderCutoff = Math.max(0, chronological.length - tailCount)

  const recentMessages = chronological.flatMap((item, index): RecentMessage[] => {
    const olderOutsideTail = options.stage1Prune === true && index < olderCutoff
    const answerText = olderOutsideTail
      ? condenseOlderAssistantContent({
          turnId: item.id,
          content: item.answer,
          toolNames: item.toolNames,
        })
      : item.answer
    return [
      {
        role: 'user',
        content: item.question,
        ...(item.image ? { image: item.image } : {}),
        ...(item.files ? { files: item.files } : {}),
        ...(olderOutsideTail ? { olderOutsideTail: true } : {}),
      },
      { role: 'assistant', content: answerText + item.note },
    ]
  })

  return [...checkpointPair, ...recentMessages]
}
