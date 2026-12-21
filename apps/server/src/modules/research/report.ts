import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Terms } from '@aide/contracts'

export type Rework = {
  sourceVersion: string
  selection: string
  instruction: string
}

export type Evidence = {
  grant: string
  // 模型看到并引用的路径；与资料内原始文件名不同时，name 记录原始文件名
  path: string
  name?: string
  digest: string
  line: number
  end: number
}

const hash = (text: string) =>
  createHash('sha256').update(text).digest('hex')

function literal(text: string) {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]()<>#+.!|~-]/g, '\\$&')
}

const reservedSections = /^(?:源码研究报告|目录|用户陈述|来源事实|模型判断)(?:$|\s|[：:·(（-])/

function sanitizeDraftMarkdown(draft: string) {
  const out: string[] = []
  let fence: string | null = null
  for (const raw of draft.split(/\r?\n/)) {
    const trimmed = raw.trimStart()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!fence) {
        fence = marker[0]!
      } else if (marker.startsWith(fence)) {
        fence = null
      }
      out.push(raw)
      continue
    }
    if (fence) {
      out.push(raw)
      continue
    }
    const headingMatch = /^(\s*)(#{1,2})(\s+)(.*)$/.exec(raw)
    if (headingMatch) {
      const [, indent, hashes, space, title] = headingMatch
      if (reservedSections.test((title ?? '').trim())) {
        out.push(
          `${indent}${hashes!.replace(/#/g, '\\#')}${space}${title}`,
        )
      } else {
        out.push(`${indent}###${space}${title}`)
      }
      continue
    }
    out.push(raw)
  }
  if (fence) out.push(fence.repeat(3))
  return out.join('\n')
}

export function prepareReport(
  root: string,
  terms: typeof Terms._output,
  draft: string,
  evidence: Evidence[],
  example: string,
  rework?: Rework,
) {
  const id = randomUUID()
  const rows = evidence.map((item, index) =>
    ['', index + 1, literal(item.path), item.line + '–' + item.end, item.digest, ''].join('|'),
  )
  const markdown = [
    '# 源码研究报告',
    '版本 ' + id,
    '## 目录',
    '- [用户陈述](#用户陈述)\n- [来源事实](#来源事实)\n- [模型判断](#模型判断)',
    '## 用户陈述',
    literal(terms.goal),
    '|项目与版本|验收条件|\n|---|---|\n|' +
      literal(terms.source) +
      '|' +
      literal(terms.acceptance) +
      '|',
    ...(rework
      ? [
          '**修订依据**\n原报告版本：' +
            rework.sourceVersion +
            (rework.selection.trim() ? '\n选区：' + literal(rework.selection) : '') +
            '\n用户要求：' +
            literal(rework.instruction),
        ]
      : []),
    '## 来源事实',
    [
      '|编号|已读文件|行号|快照 SHA-256|',
      '|---|---|---|---|',
      ...rows,
    ].join('\n'),
    example
      .split('\n')
      .map((line) => '    ' + line)
      .join('\n'),
    '## 模型判断',
    sanitizeDraftMarkdown(draft),
    '',
  ].join('\n\n')
  const digest = hash(markdown)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  writeFileSync(join(root, id + '.md'), markdown, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  })
  if (!readReport(root, id, digest)) throw Error('报告写入校验失败')
  return { id, digest }
}

export function readReport(root: string, id: string, digest: string) {
  try {
    const markdown = readFileSync(join(root, id + '.md'), 'utf8')
    return hash(markdown) === digest ? { id, digest, markdown } : null
  } catch {
    return null
  }
}

function parseCitationLine(text: string) {
  let line = text.trim()
  line = line.replace(/^(?:>\s*)+/, '')
  line = line.replace(/^(?:[-+*]\s+|\d+[.)]\s+)/, '')
  const head =
    /^(?:\*\*|__)?\[(?:\*\*|__)?(SDK|应用)(?:\*\*|__)?\](?:\*\*|__)?(?:\s*[:：\-—]\s*|\s+)(.+)$/.exec(
      line,
    )
  if (!head) return null
  const owner = head[1]!
  const rest = head[2]!.trim()
  const detail =
    /^`?([^`:\r\n]+?)`?:L?([1-9]\d{0,8})(?:[-–]\d+)?`?(?:\s*[,，]\s*|\s+)(?:\(\s*`?([^\s`()]+)`?\s*\)|`?([^\s`:：]+)`?)(?:\s*(?:[:：]|—|--|-(?=\s))\s*|\s+)(.+)$/.exec(
      rest,
    )
  if (!detail) return null
  const symbol = (detail[3] ?? detail[4] ?? '').replace(/^`|`$/g, '')
  const path = detail[1]!.trim().replace(/^`|`$/g, '')
  const claim = detail[5]!.trim()
  if (!path || !symbol || !claim) return null
  return {
    owner,
    path,
    line: Number(detail[2]),
    symbol,
    claim,
  }
}

export function isCitationLine(text: string) {
  return parseCitationLine(text) !== null
}

export function citations(draft: string) {
  return draft.split(/\r?\n/).flatMap((text) => {
    const parsed = parseCitationLine(text)
    return parsed ? [parsed] : []
  })
}
