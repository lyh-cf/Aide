export type ExactAnchors = {
  urls: string[]
  paths: string[]
  versions: string[]
  amounts: string[]
  ids: string[]
  constraints: string[]
}

export const URL_ANCHOR_RE = /https?:\/\/[^\s<>)"'\]），。；：！？]+/gi
const PATH_ANCHOR_RE =
  /(?:~\/|\.\.?\/|\/|[\w.-]+\/)[\w./-]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?|(?:~\/|\.\.?\/|\/(?:Users|home|etc|var|opt|tmp|inputs|outputs|workspace|app|src|docs|packages|tools|e2e)\b)[\w./-]*/g
const VERSION_ANCHOR_RE = /\bv\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b|\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/g
export const AMOUNT_ANCHOR_RE =
  /(?:[$¥￥€£]|(?:USD|RMB|CNY|HKD)\s*)\d[\d,]*(?:\.\d+)?(?:\s*(?:万|亿|千|百|元|美元|人民币|块|刀|k|K|m|M))?|\b\d[\d,]*(?:\.\d+)?\s*(?:万|亿)?(?:美元|元|人民币|RMB|USD|CNY|块|刀)|(?:分机号?|房间号?|工单号?|订单号?|编号|代号|端口|预算|上限|总价|单价)[:：#\s]*\d[\d,.-]*|\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b|\b\d+(?:\.\d+)?\s*(?:%|GB|MB|GiB|MiB|KB|天|晚|间)\b/gu
const ID_ANCHOR_RE =
  /\b[A-Z]{2,12}[-_#]\d{2,14}(?:[-_][A-Z0-9]+)*\b|\b[A-Z]{2,8}\d{3,10}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi

const weights = { urls: 8, paths: 8, versions: 5, amounts: 7, ids: 9, constraints: 10 }
type Kind = keyof ExactAnchors
export type Anchor = { kind: Kind; value: string; freq: number; last: number }
const code =
  /(?:确认码|预订码|验证码|确认号|暗号|confirmation(?: code)?)\s*(?:是|为|[:：#])?\s*["「“]?([A-Za-z0-9_\-\u4e00-\u9fff]{2,64})/giu
const negative = /(?<!要)(?:不要|严禁|绝不|禁止|避开|不能碰)[^。！？?!\n;；]{1,240}/gu
const INTERROGATIVE_CONSTRAINT_RE = /(?:要不要|是否|[?？]\s*$|(?:吗|呢)[?？。\s]*$)/u

export function extractAnchors(text: string): [Kind, string][] {
  const result: [Kind, string][] = []
  const scan = (kind: Kind, re: RegExp, source = text) => {
    for (const match of source.matchAll(re)) {
      const value = match[0].trim().replace(/[.,;:!?]+$/, '')
      if (kind === 'constraints') {
        const after = source.slice(match.index + match[0].length, match.index + match[0].length + 2)
        if (/^[?？]/.test(after) || INTERROGATIVE_CONSTRAINT_RE.test(value)) continue
      }
      if (value && value.length <= 4800) result.push([kind, value])
    }
  }
  scan('urls', URL_ANCHOR_RE)
  scan('constraints', negative)
  scan('ids', code)
  const rest = text.replace(URL_ANCHOR_RE, ' ')
  scan('paths', PATH_ANCHOR_RE, rest)
  scan('versions', VERSION_ANCHOR_RE, rest)
  scan('amounts', AMOUNT_ANCHOR_RE, rest)
  scan('ids', ID_ANCHOR_RE, rest)
  return result
}

export function extractExactAnchors(texts: readonly string[]): ExactAnchors {
  const out: ExactAnchors = { urls: [], paths: [], versions: [], amounts: [], ids: [], constraints: [] }
  for (const text of texts) {
    for (const [kind, value] of extractAnchors(text)) {
      if (!out[kind].includes(value)) out[kind].push(value)
    }
  }
  return out
}

export function mergeAnchors(previous: string, texts: string[], epoch: number): Anchor[] {
  const merged = new Map<string, Anchor>()
  const add = (item: Anchor) => {
    const key = item.kind + '\n' + item.value
    const prev = merged.get(key)
    merged.set(key, { ...item, freq: item.freq + (prev?.freq ?? 0) })
  }
  for (const item of JSON.parse(previous) as Anchor[]) {
    if (Object.hasOwn(weights, item.kind) && typeof item.value === 'string' && item.freq > 0) add(item)
  }
  for (const text of texts) {
    for (const [kind, value] of extractAnchors(text)) add({ kind, value, last: epoch, freq: 1 })
  }
  const score = (a: Anchor) => weights[a.kind] * (1 + Math.log2(a.freq)) + 2 / (1 + epoch - a.last)
  // Retain the union separately. A low-ranked item can become relevant again on a later mention.
  return [...merged.values()].sort((a, b) => score(b) - score(a))
}

function normalizeAnchorValue(kind: Kind, value: string): string {
  const nfkc = value.normalize('NFKC').toLowerCase().trim()
  if (kind === 'amounts') {
    const cleaned = nfkc.replace(/,/g, '').replace(/\s+/g, '')
    // Preserve full calendar dates (YYYY-MM-DD / YYYY年M月D日) so same-year dates never collide!
    const dateMatch = cleaned.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/u)
    if (dateMatch) return `date:${Number(dateMatch[1])}-${Number(dateMatch[2])}-${Number(dateMatch[3])}`
    // Preserve currency symbol/code so $500 and ¥500 stay distinct!
    let currency = ''
    if (/^\$|usd|美元|刀/u.test(cleaned)) currency = 'usd:'
    else if (/^[¥￥]|rmb|cny|人民币|元|块/u.test(cleaned)) currency = 'cny:'
    else if (/^€|eur/u.test(cleaned)) currency = 'eur:'
    else if (/^£|gbp/u.test(cleaned)) currency = 'gbp:'
    else if (/hkd/u.test(cleaned)) currency = 'hkd:'
    const numUnit = cleaned.match(/\d+(?:\.\d+)?(?:万|亿|千|百|k|m)?(?:%|gb|mb|gib|mib|kb|天|晚|间)?/u)
    return numUnit ? `${currency}${numUnit[0]}` : cleaned
  }
  if (kind === 'versions') return nfkc.replace(/^v/i, '')
  return nfkc.replace(/[\s,，。！？；：]+/gu, '')
}

export function formatAnchorLines(
  anchors: Anchor[],
  supersededValues?: readonly string[],
  activeValues?: readonly string[],
) {
  const labels = {
    urls: 'URL',
    paths: '文件路径',
    versions: '版本',
    amounts: '数值与金额',
    ids: '标识与编号',
    constraints: '约束',
  }
  const collectKeys = (texts: readonly string[] | undefined) => {
    const set = new Set<string>()
    for (const text of texts ?? []) {
      for (const [kind, val] of extractAnchors(text)) {
        if (kind === 'amounts' || kind === 'constraints' || kind === 'versions') {
          const norm = normalizeAnchorValue(kind, val)
          if (norm) set.add(`${kind}\0${norm}`)
        }
      }
      const normConstraint = normalizeAnchorValue('constraints', text)
      if (normConstraint) set.add(`constraints\0${normConstraint}`)
    }
    return set
  }
  const supersededKeys = collectKeys(supersededValues)
  const activeKeys = collectKeys(activeValues)
  const isSuperseded = (kind: Kind, value: string) => {
    if (!supersededKeys.size || (kind !== 'amounts' && kind !== 'constraints' && kind !== 'versions')) return false
    const key = `${kind}\0${normalizeAnchorValue(kind, value)}`
    if (activeKeys.has(key)) return false
    return supersededKeys.has(key)
  }
  const lines: string[] = []
  let budget = 4800
  for (const { kind, value } of anchors) {
    const label = isSuperseded(kind, value) ? `${labels[kind]}（历史已变更）` : labels[kind]
    const line = label + '：' + value
    if (line.length + 3 > budget) continue
    lines.push(line)
    budget -= line.length + 3
  }
  return lines
}
