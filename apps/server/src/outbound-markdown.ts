import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import type { Nodes, RootContent, Table } from 'mdast'

const parseTree = (text: string) => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
const units = (text: string) => text.length
const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text)) - 2
const TELEGRAM_LIMIT = 4000
const TELEGRAM_PLAIN_LIMIT = 4096
const CARD_LIMIT = 28_000
const TABLE_LIMIT = 5
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Resolve references before packing. A card may be sent without the block containing its definition.
function parseMarkdown(raw: string) {
  const tree = parseTree(raw)
  const definitions = new Map<string, string>()
  const references: Extract<Nodes, { type: 'definition' | 'linkReference' | 'imageReference' }>[] = []
  function collect(node: Nodes) {
    if (node.type === 'definition' || node.type === 'linkReference' || node.type === 'imageReference') {
      if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url)
      references.push(node)
    } else if ('children' in node) node.children.forEach(collect)
  }
  collect(tree)
  if (!references.length) return { raw, tree }
  let resolved = ''
  let cursor = 0
  for (const node of references) {
    const start = node.position!.start.offset!
    const end = node.position!.end.offset!
    resolved += raw.slice(cursor, start)
    cursor = end
    if (node.type === 'definition') continue
    const source = raw.slice(start, end)
    const label = node.referenceType === 'shortcut' ? source : source.slice(0, source.lastIndexOf('][') + 1)
    const url = linkTarget(definitions.get(node.identifier) ?? '')
    resolved += url ? label + '(' + url.replace(/[()]/g, '\\$&') + ')' : label
  }
  resolved += raw.slice(cursor)
  return { raw: resolved, tree: parseTree(resolved) }
}

// Prefer whole nonblank lines. Preserve leading whitespace when a long line needs a hard cut.
function* splitLines(text: string, limit: number, size: (part: string, start: number) => number = units) {
  let start = 0
  let segments: Intl.Segments | undefined
  while (start < text.length) {
    let end = Math.min(start + limit, text.length)
    if (size(text.slice(start, end), start) > limit) {
      let low = start
      while (low + 1 < end) {
        const mid = Math.floor((low + end) / 2)
        if (size(text.slice(start, mid), start) <= limit) low = mid
        else end = mid
      }
      end = low
    }
    if (end < text.length) {
      const line = text.slice(start, end).lastIndexOf('\n')
      if (line >= 0 && text.slice(start, start + line).trim()) end = start + line + 1
      else {
        segments ??= graphemes.segment(text)
        const boundary = segments.containing(end)?.index ?? end
        if (boundary > start) end = boundary
        else if (/^[\uDC00-\uDFFF]$/.test(text[end]!)) end--
      }
    }
    if (end <= start) throw Error('分片容量不足以容纳单个字符')
    yield text.slice(start, end)
    start = end
  }
}

function tables(node: Nodes): number {
  if (node.type === 'table') return 1
  return 'children' in node ? node.children.reduce((n, child) => n + tables(child), 0) : 0
}

function markdownSyntax(node: Nodes): boolean {
  if (node.type === 'root' || node.type === 'paragraph') return node.children.some(markdownSyntax)
  return node.type !== 'text' && node.type !== 'html'
}

function sourceOf(raw: string, block: RootContent) {
  return raw.slice(block.position!.start.offset, block.position!.end.offset)
}

function* markdownParts(raw: string, block: RootContent, limit: number, size: typeof units) {
  const source = sourceOf(raw, block)
  const count = tables(block)
  if (block.type === 'code') {
    const language = block.lang ?? ''
    const marker = source.match(/^(?:`{3,}|~{3,})/)?.[0] ?? '```'
    const open = marker + language + '\n'
    const close = '\n' + marker
    const budget = limit - size(open + close)
    if (budget >= 6) {
      if (!block.value) yield { text: open + close, count: 0 }
      for (const part of splitLines(block.value, budget, size)) {
        yield { text: open + part + (part.endsWith('\n') ? marker : close), count: 0 }
      }
      return
    }
  }
  if (count <= TABLE_LIMIT && size(source) <= limit) {
    yield { text: source, count }
    return
  }
  if (block.type === 'table') {
    const [header, divider, ...rows] = source.split('\n')
    const prefix = header + '\n' + divider + '\n'
    const budget = limit - size(prefix)
    if (rows.length && rows.every((row) => size(row + '\n') <= budget)) {
      for (const part of splitLines(rows.join('\n'), budget, size)) yield { text: prefix + part, count: 1 }
      return
    }
  }
  // Oversized cells, nested tables or inline marks cannot be cut into valid Markdown at an arbitrary byte.
  const readable = project(block, true).text
  for (const text of splitLines(readable, limit, size)) yield { text, count: 0 }
}

function packMarkdown(raw: string, blocks: RootContent[], limit: number, size: typeof units) {
  const result: string[] = []
  let current = ''
  let used = 0
  let count = 0
  for (const block of blocks) {
    for (const part of markdownParts(raw, block, limit, size)) {
      const length = size(part.text)
      if (current && (count + part.count > TABLE_LIMIT || used + size('\n\n') + length > limit)) {
        result.push(current)
        current = ''
        used = count = 0
      }
      if (current) {
        current += '\n\n'
        used += size('\n\n')
      }
      current += part.text
      used += length
      count += part.count
    }
  }
  if (current) result.push(current)
  return result
}

export function chunkOutboundText(raw: string, maxChars = TELEGRAM_LIMIT) {
  const parsed = parseMarkdown(raw)
  return packMarkdown(parsed.raw, parsed.tree.children, maxChars, units)
}

function card(content: string) {
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, width_mode: 'fill' },
    body: { elements: [{ tag: 'markdown', content }] },
  }
}

function feishuTextMessages(raw: string) {
  return [...splitLines(raw, TELEGRAM_LIMIT)].map((text) => ({ type: 'text' as const, content: { text } }))
}

export function feishuMessages(markdown: string, proactive = false, plainText = false) {
  if (plainText) return feishuTextMessages(markdown)
  const { raw, tree } = parseMarkdown(markdown)
  if (!proactive && !markdownSyntax(tree)) return feishuTextMessages(raw)
  const budget = CARD_LIMIT - Buffer.byteLength(JSON.stringify(card('')))
  return packMarkdown(raw, tree.children, budget, jsonBytes).map((text) => {
    const content = card(text)
    if (Buffer.byteLength(JSON.stringify(content)) > CARD_LIMIT) throw Error('飞书卡片超过字节上限')
    return { type: 'interactive' as const, content }
  })
}

type Entity = {
  type: 'bold' | 'italic' | 'strikethrough' | 'code' | 'pre' | 'text_link' | 'blockquote'
  offset: number
  length: number
  language?: string
  url?: string
}
type RichText = { text: string; entities: Entity[] }

function linkTarget(url: string) {
  try {
    const target = new URL(url)
    if (target.protocol === 'https:' || target.protocol === 'http:') return target.href
  } catch {}
  return undefined
}

function displayWidth(text: string) {
  let width = 0
  for (const ch of text) width += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Extended_Pictographic}！-～]/u.test(ch) ? 2 : 1
  return width
}

function tableText(table: Table) {
  const widths: number[] = []
  const rows = table.children.map((row) => row.children.map((cell, i) => {
    const value = project(cell, true).text
    widths[i] = Math.max(widths[i] ?? 0, Math.min(displayWidth(value), 60))
    return value
  }))
  return rows.map((row) => row.map((value, i) => {
    const spaces = Math.max(0, widths[i]! - displayWidth(value))
    return i === row.length - 1 ? value : value + ' '.repeat(spaces)
  }).join(' │ ')).join('\n')
}

// Telegram entity offsets count UTF-16 units, exactly like JS string indexes. No HTML is evaluated.
function project(root: Nodes, plain = false): RichText {
  const output: RichText = { text: '', entities: [] }
  function render(node: Nodes, depth: number) {
    const start = output.text.length
    const first = output.entities.length
    const mark = (type: Entity['type'], extra: Partial<Entity> = {}) => {
      const length = output.text.length - start
      if (plain || !length) return false
      const nested = output.entities.slice(first)
      if (nested.some((e) => e.type === 'pre' || e.type === 'code' || e.type === type)) return false
      output.entities.push({ type, offset: start, length, ...extra })
      return true
    }
    switch (node.type) {
      case 'code':
        output.text += node.value
        mark('pre', node.lang ? { language: node.lang } : {})
        return
      case 'inlineCode':
        output.text += node.value
        mark('code')
        return
      case 'table':
        output.text += tableText(node)
        mark('pre')
        return
      case 'list':
        node.children.forEach((item, i) => {
          if (i) output.text += '\n'
          output.text += '  '.repeat(depth) + (node.ordered ? (node.start ?? 1) + i + '. ' : '• ')
          if (typeof item.checked === 'boolean') output.text += item.checked ? '☑ ' : '☐ '
          render(item, depth + 1)
        })
        return
      case 'break':
        output.text += '\n'
        return
      case 'thematicBreak':
        output.text += '—'
        return
      case 'image':
        output.text += node.alt || linkTarget(node.url) || ''
        break
      default:
        if ('value' in node) output.text += node.value
        if ('children' in node) {
          node.children.forEach((child, i) => {
            if (i && (node.type === 'root' || node.type === 'blockquote' || node.type === 'listItem'))
              output.text += node.type === 'listItem' ? '\n' : '\n\n'
            render(child, depth)
          })
        }
    }
    if (node.type === 'heading' || node.type === 'strong') mark('bold')
    if (node.type === 'emphasis') mark('italic')
    if (node.type === 'delete') mark('strikethrough')
    if (node.type === 'blockquote') mark('blockquote')
    if (node.type === 'link' || node.type === 'image') {
      const url = linkTarget(node.url)
      if (!url) return
      const label = output.text.slice(start)
      if (!label) output.text += url
      else if (url.length >= TELEGRAM_LIMIT || !mark('text_link', { url })) {
        if (label !== url) output.text += ' (' + url + ')'
      }
    }
  }
  render(root, 0)
  output.entities.sort((a, b) => a.offset - b.offset || b.length - a.length)
  return output
}

export function plainMarkdown(raw: string) {
  return project(parseMarkdown(raw).tree, true).text
}

type TelegramPart = RichText & { fallback: string }

function telegramFallback(rich: RichText) {
  const links = rich.entities.filter((e) => e.type === 'text_link' && e.url &&
    e.url !== rich.text.slice(e.offset, e.offset + e.length))
  return (text: string, start: number) => {
    let plain = ''
    let cursor = 0
    for (const link of links) {
      if (link.offset >= start + text.length) break
      if (link.offset + link.length <= start) continue
      const end = Math.min(text.length, link.offset + link.length - start)
      plain += text.slice(cursor, end) + ' (' + link.url + ')'
      cursor = end
    }
    return plain + text.slice(cursor)
  }
}

export function telegramMessages(raw: string, plainText = false): TelegramPart[] {
  if (plainText) return [...splitLines(raw, TELEGRAM_PLAIN_LIMIT)].map(text => ({ text, fallback: text, entities: [] }))
  const result: TelegramPart[] = []
  let current: TelegramPart = { text: '', fallback: '', entities: [] }
  for (const block of parseMarkdown(raw).tree.children) {
    const rich = project(block)
    const plain = telegramFallback(rich)
    // Each rejected entity message must fit in exactly one plain retry, including its URLs.
    const size = (text: string, start: number) =>
      Math.max(text.length, plain(text, start).length - (TELEGRAM_PLAIN_LIMIT - TELEGRAM_LIMIT))
    let start = 0
    for (const text of splitLines(rich.text, TELEGRAM_LIMIT, size)) {
      const end = start + text.length
      if (!text.trim()) {
        start = end
        continue
      }
      const fallback = plain(text, start)
      if (current.text && (current.text.length + 2 + text.length > TELEGRAM_LIMIT ||
        current.fallback.length + 2 + fallback.length > TELEGRAM_PLAIN_LIMIT)) {
        result.push(current)
        current = { text: '', fallback: '', entities: [] }
      }
      if (current.text) {
        current.text += '\n\n'
        current.fallback += '\n\n'
      }
      for (const entity of rich.entities) {
        const from = Math.max(start, entity.offset)
        const to = Math.min(end, entity.offset + entity.length)
        if (from >= to) continue
        current.entities.push({ ...entity, offset: current.text.length + from - start, length: to - from })
      }
      current.text += text
      current.fallback += fallback
      start = end
    }
  }
  if (current.text) result.push(current)
  return result
}
