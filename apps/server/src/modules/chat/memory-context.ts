import type { MemoryRecord } from '@aide/contracts'
import { keywordFeatures } from '../../keywords.js'

const budget = 4096
const scope = { exchange: '当前交流', delegation: '委托', global: '长期' }
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
type Memory = typeof MemoryRecord._output
type Entry = { id: string; line: string }

function render(item: Memory, now: number): Entry {
  const line = `- id=${item.id}｜${scope[item.scope]}｜记于 ${day.format(item.validFrom)}｜${item.text}` +
    (item.reviewAt !== null && item.reviewAt <= now
      ? `｜可能已过时（${day.format(item.reviewAt)} 起该复查），用户还没确认是否仍然成立；用到时说明这一点或先问用户`
      : '')
  return { id: item.id, line }
}

export function memoryContext(candidates: () => Iterable<Memory>, query: string, now: number) {
  const keywords = keywordFeatures(query)
  const frequency = new Map<string, number>()
  const entries: Entry[] = []
  let chars = 0
  for (const item of candidates()) {
    for (const token of keywordFeatures(item.text)) {
      if (keywords.has(token)) frequency.set(token, (frequency.get(token) ?? 0) + 1)
    }
    if (chars > budget) continue
    const entry = render(item, now)
    chars += entry.line.length + (entries.length ? 1 : 0)
    if (chars <= budget) entries.push(entry)
  }
  if (chars <= budget) return { entries, omitted: false }

  const kept: (Entry & { score: number; order: number })[] = []
  let order = 0
  for (const item of candidates()) {
    let score = item.scope === 'global' ? 0 : frequency.size + 1
    for (const token of keywordFeatures(item.text)) {
      const count = frequency.get(token)
      if (count) score += 1 / count
    }
    const entry = render(item, now)
    const index = kept.findIndex((other) => other.score < score)
    kept.splice(index === -1 ? kept.length : index, 0, { ...entry, score, order: order++ })
    let remaining = budget
    for (let i = 0; i < kept.length;) {
      const length = kept[i]!.line.length + (i ? 1 : 0)
      if (length > remaining) kept.splice(i, 1)
      else {
        remaining -= length
        i++
      }
    }
  }
  kept.sort((a, b) => a.order - b.order)
  return { entries: kept, omitted: true }
}
