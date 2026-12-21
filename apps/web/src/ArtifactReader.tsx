import React, { useMemo } from 'react'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
export type MarkdownHeading = {
  id: string
  line: number
  level: 1 | 2 | 3
  text: string
}

export function stripDuplicateTocBlock(markdown: string) {
  return markdown.replace(/\n## 目录\n\n(?:- \[[^\]]+\]\(#[^)]+\)\n?)+\n*/m, '\n')
}

function cleanHeadingInlineText(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|\~\~)/g, '')
    .replace(/\\([\\`*_{}[\]()<>#+.!|~-])/g, '$1')
    .trim()
}

function normalizeAnchorKey(raw: string): string {
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {}
  return decoded
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '-')
    .replace(/[`:*_~[\]()]/g, '')
}

function flattenReactText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenReactText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return flattenReactText(node.props.children)
  }
  return ''
}

export function extractMarkdownHeadings(markdown: string, idPrefix: string) {
  const headings: MarkdownHeading[] = []
  const byLine = new Map<number, string>()
  const byAnchor = new Map<string, string>()
  let fenceChar: string | null = null
  let fenceLen = 0

  const lines = markdown.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!
    const trimmed = raw.trimStart()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const ch = marker[0]!
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = marker.length
      } else if (ch === fenceChar && marker.length >= fenceLen && /^(`+|~+)\s*$/.test(trimmed)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    if (fenceChar) continue

    const match = /^\s*(#{1,3})\s+(.+?)\s*$/.exec(raw)
    if (!match) continue
    const level = match[1]!.length as 1 | 2 | 3
    const text = cleanHeadingInlineText(match[2]!)
    if (!text) continue
    const line = idx + 1
    const id = `${idPrefix}-h-${line}`
    headings.push({ id, line, level, text })
    byLine.set(line, id)
    const key = normalizeAnchorKey(text)
    if (key && !byAnchor.has(key)) byAnchor.set(key, id)
    if (!byAnchor.has(text)) byAnchor.set(text, id)
  }

  return { headings, byLine, byAnchor }
}

export function parseDelimitedPreview(
  text: string,
  delimiter: ',' | '\t',
  maxRows = 80,
): { headers: string[]; rows: string[][]; totalRows: number } {
  const parsedRows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((cell) => cell.trim() !== '') || parsedRows.length > 0) {
        parsedRows.push(row)
      }
      row = []
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some((cell) => cell.trim() !== '')) parsedRows.push(row)
  }

  if (!parsedRows.length) return { headers: [], rows: [], totalRows: 0 }
  const headers = parsedRows[0]!
  const dataRows = parsedRows.slice(1)
  return {
    headers,
    rows: dataRows.slice(0, maxRows),
    totalRows: dataRows.length,
  }
}

export function focusHeadingElement(id: string | undefined) {
  if (!id) return
  const targetEl = document.getElementById(id)
  if (!targetEl) return
  targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
  targetEl.focus({ preventScroll: true })
}

export function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (
    trimmed.startsWith('#') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//')) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=]+$/i.test(trimmed)) {
    return trimmed
  }
  const colon = trimmed.indexOf(':')
  const slash = trimmed.indexOf('/')
  const question = trimmed.indexOf('?')
  const hash = trimmed.indexOf('#')
  if (
    colon < 0 ||
    (slash >= 0 && colon > slash) ||
    (question >= 0 && colon > question) ||
    (hash >= 0 && colon > hash)
  ) {
    return trimmed
  }
  const protocol = trimmed.slice(0, colon).toLowerCase()
  if (protocol === 'http' || protocol === 'https' || protocol === 'mailto') {
    return trimmed
  }
  return ''
}

export function ReaderMarkdown({ markdown, idPrefix }: { markdown: string; idPrefix: string }) {
  const { byLine, byAnchor } = useMemo(() => extractMarkdownHeadings(markdown, idPrefix), [markdown, idPrefix])

  function resolveHeadingId(node: { position?: { start?: { line?: number } } } | undefined, children: React.ReactNode) {
    const line = node?.position?.start?.line
    if (line && byLine.has(line)) return byLine.get(line)!
    const text = flattenReactText(children).trim()
    return byAnchor.get(text) ?? byAnchor.get(normalizeAnchorKey(text)) ?? `${idPrefix}-${normalizeAnchorKey(text)}`
  }

  return (
    <Markdown
      skipHtml
      urlTransform={safeMarkdownUrlTransform}
      remarkPlugins={[gfm]}
      components={{
        table: ({ children }) => (
          <div className="reader-table">
            <table>{children}</table>
          </div>
        ),
        h1: ({ node, children }) => (
          <h1 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h1>
        ),
        h2: ({ node, children }) => (
          <h2 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h2>
        ),
        h3: ({ node, children }) => (
          <h3 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h3>
        ),
        a: ({ href, children }) =>
          href?.startsWith('#') ? (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => {
                const rawTarget = href.slice(1)
                const targetId = byAnchor.get(rawTarget) ?? byAnchor.get(normalizeAnchorKey(rawTarget))
                focusHeadingElement(targetId)
              }}
            >
              {children}
            </button>
          ) : (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        img: ({ src, alt }) => (src ? <img src={src} alt={alt ?? ''} className="reader-inline-image" /> : null),
      }}
    >
      {markdown}
    </Markdown>
  )
}
