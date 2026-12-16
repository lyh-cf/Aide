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
  path: string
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
            '\n选区：' +
            literal(rework.selection) +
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
    draft
      .split(/\r?\n/)
      .map(literal)
      .join('  \n'),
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

function normalizeCitationLine(text: string) {
  let line = text.trim()
  line = line.replace(/^(?:>\s*)+/, '')
  line = line.replace(/^(?:[-+*]\s+|\d+[.)]\s+)/, '')
  line = line.replace(
    /^(?:\*\*|__)?\[(?:\*\*|__)?(SDK|应用)(?:\*\*|__)?\](?:\*\*|__)?\s*/,
    '[$1] ',
  )
  return line
}

export function isCitationLine(text: string) {
  return /^\[(?:SDK|应用)\]\s+/.test(normalizeCitationLine(text))
}

export function citations(draft: string) {
  return draft.split(/\r?\n/).flatMap((text) => {
    const line = normalizeCitationLine(text)
    const match =
      /^\[(SDK|应用)\]\s+(.+?):([1-9]\d{0,8})`?\s+`?([^\s`]+)`?\s+(.+)$/.exec(
        line,
      )
    return match
      ? [
          {
            owner: match[1]!,
            path: match[2]!.replace(/^`|`$/g, ''),
            line: Number(match[3]),
            symbol: match[4]!.replace(/^`|`$/g, ''),
            claim: match[5]!,
          },
        ]
      : []
  })
}
