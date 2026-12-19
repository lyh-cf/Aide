import { ObservationItem, type ObservationSourceInput } from '@aide/contracts'

type Source = Pick<typeof ObservationSourceInput._output, 'kind' | 'url' | 'label'>
type Item = typeof ObservationItem._output

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseItem(value: unknown, source: Source, wrapped: boolean, company: unknown) {
  if (!object(value)) return null
  const release = source.kind === 'releases'
  const id = value.id
  if (!Number.isSafeInteger(id) && (release || typeof id !== 'string' || !id.trim())) return null
  const title = release ? value.tag_name : wrapped ? value.title : value.text ?? value.title
  const location = object(value.location) ? value.location.name : value.location
  const city = object(value.categories) ? value.categories.location ?? location : location
  const url = release ? value.html_url : wrapped ? value.absolute_url : value.hostedUrl ?? value.applyUrl
  const summary = release ? value.body : wrapped ? value.content : value.descriptionPlain ?? value.description
  const date = release ? value.published_at : value.updated_at
  const parsed = ObservationItem.safeParse({
    id: String(id),
    title,
    company: company ?? source.label,
    city: release ? null : city ?? null,
    url: url || source.url,
    summary: typeof summary === 'string' ? summary.slice(0, 4000) : summary ?? '',
    updatedAt: release || wrapped
      ? date == null ? null : typeof date === 'string' ? Date.parse(date) : NaN
      : value.createdAt ?? null,
  })
  return parsed.success ? parsed.data : null
}

export function parseSourceList(source: Source, data: unknown, response: Response) {
  const wrapper = source.kind === 'jobs' && object(data) ? data : null
  const rows = wrapper ? wrapper.jobs : data
  if (!Array.isArray(rows)) return {
    state: 'unknown' as const,
    error: source.kind === 'releases' ? '来源响应不是发布列表' : '来源响应不是结构化岗位列表',
  }
  if (rows.length > 5000)
    return { state: 'failed' as const, error: '来源列表超过 5000 条，本次未更新观察基准' }
  const unique = new Map<string, Item>()
  const conflicts = new Set<string>()
  let invalid = 0
  for (const row of rows) {
    const item = parseItem(row, source, !!wrapper, wrapper?.company)
    if (!item) {
      invalid++
      continue
    }
    const previous = unique.get(item.id)
    if (previous && JSON.stringify(previous) !== JSON.stringify(item)) conflicts.add(item.id)
    else unique.set(item.id, item)
  }
  for (const id of conflicts) unique.delete(id)
  const items = [...unique.values()]
  if (rows.length && !items.length)
    return { state: 'unknown' as const, error: '来源返回了记录，但没有可核实的条目' }

  const reasons: string[] = []
  const link = response.headers.get('link') ?? ''
  if (/;\s*rel\s*=\s*(?:"[^"]*\b(?:next|prev|first|last)\b[^"]*"|(?:next|prev|first|last)\b)/i.test(link))
    reasons.push('来源还有其他分页')
  if (response.status === 206) reasons.push('来源仅返回部分内容')
  if (invalid) reasons.push(`${invalid} 条记录无法核实`)
  if (conflicts.size) reasons.push(`${conflicts.size} 个编号的内容冲突`)
  if (wrapper && object(wrapper.meta) && 'total' in wrapper.meta) {
    const total = wrapper.meta.total
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
      reasons.push('来源提供的总数无效')
    else if (items.length !== total) reasons.push(`来源标明共 ${total} 条，本次核实 ${items.length} 条`)
  }
  return reasons.length
    ? { state: 'partial' as const, items, note: reasons.join('，') }
    : { state: 'complete' as const, items }
}
