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
const negative = /(?:不要|严禁|绝不|禁止|避开|不能碰)[^。！？\n;；]{1,240}/gu

export function extractAnchors(text: string): [Kind, string][] {
  const result: [Kind, string][] = []
  const scan = (kind: Kind, re: RegExp, source = text) => {
    for (const match of source.matchAll(re)) {
      const value = match[0].trim().replace(/[.,;:!?]+$/, '')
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

export function formatAnchorLines(anchors: Anchor[]) {
  const labels = {
    urls: 'URL',
    paths: '文件路径',
    versions: '版本',
    amounts: '数值与金额',
    ids: '标识与编号',
    constraints: '约束',
  }
  const lines: string[] = []
  let budget = 4800
  for (const { kind, value } of anchors) {
    const line = labels[kind] + '：' + value
    if (line.length + 3 > budget) continue
    lines.push(line)
    budget -= line.length + 3
  }
  return lines
}
