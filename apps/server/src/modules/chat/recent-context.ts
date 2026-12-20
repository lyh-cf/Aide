import type Database from 'better-sqlite3'
import { Turn } from '@aide/contracts'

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
  const note = t.state === 'done'
    ? t.suggestions.filter((s) => s.state === 'pending')
        .map((s) => `\n（回答下方有一条待用户确认的记忆建议：「${s.text}」；由用户自己点选，回答里不要再提这条建议）`).join('')
    : answer || large
      ? `\n（${t.stopped ? '这次回答被用户停止，以上是停止前写出的部分' : '这次回答没有完成，以上是中断前写出的部分'}）`
      : '（这次回答没有完成）'
  return { id: t.id, question, answer, note, large, reserved: large ? preview : Math.min(answer.length, preview) }
}

export function recentContext(db: Database.Database, topic: number, id: string) {
  const rows = db.prepare(`SELECT id,question,kind,topic,created,state,stopped,suggestions,
      CASE WHEN octet_length(answer) <= CASE WHEN state='interrupted' THEN ? ELSE ? END
        THEN answer END AS answer FROM turns
    WHERE topic=? AND rowid < (SELECT rowid FROM turns WHERE id=?)
      AND kind IN ('chat','task') AND state!='writing'
      AND (history IS NULL OR (json_valid(history) AND json_extract(history,'$.request') IS NULL))
    ORDER BY rowid DESC LIMIT 20`).all(budget * maxUtf8BytesPerUnit, preview * maxUtf8BytesPerUnit, topic, id) as { answer: string | null }[]
  const pairs = rows.map((row) => pair(Turn.parse({ ...row, answer: row.answer ?? '' }), row.answer === null))
  let free = budget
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
        id: item.id, bytes: limit * maxUtf8BytesPerUnit, tail: Math.ceil(limit / 2) * maxUtf8BytesPerUnit,
      }) as { head: Buffer; tail: Buffer | null }
      item.answer = tail ? excerpt(head.toString(), tail.toString(), limit) : head.toString()
    }
    if (item.answer.length > limit) item.answer = excerpt(item.answer, item.answer, limit)
    free = limit - item.answer.length
  }
  return pairs.reverse().flatMap((item) => [
    { role: 'user' as const, content: item.question },
    { role: 'assistant' as const, content: item.answer + item.note },
  ])
}
