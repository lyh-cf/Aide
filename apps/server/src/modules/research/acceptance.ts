import type { ResearchAcceptance, ResearchReport, Terms } from '@aide/contracts'
import { isCitationLine } from './report.js'

type Citation = typeof ResearchReport._output['citations'][number]
type Acceptance = typeof ResearchAcceptance._output

const ignoredTopics = new Set([
  'sdk',
  'pi',
  'app',
  'api',
  'markdown',
  'code',
  'source',
  'report',
])

function focusTopics(terms: typeof Terms._output) {
  const words = `${terms.goal} ${terms.deliverable}`
    .toLowerCase()
    .match(/[a-z][a-z0-9_-]{2,}/g)
  return [...new Set((words ?? []).filter((word) => !ignoredTopics.has(word)))]
}

export function evaluateReport(input: {
  terms: typeof Terms._output
  draft: string
  markdown: string
  citations: Citation[]
  resolve: (citation: Citation) => string | null
  now?: number
}): Acceptance {
  const resolved = input.citations.map(input.resolve)
  const valid = input.citations.filter((_, index) => resolved[index] !== null)
  const invalid = input.citations.length - valid.length
  const citationsOk = input.citations.length > 0 && invalid === 0

  const agreement = `${input.terms.goal} ${input.terms.deliverable} ${input.terms.acceptance}`
  const needsSplit = /(SDK|Pi)/i.test(agreement) && /(应用|自研)/.test(agreement)
  const app = valid.some((item) => item.owner === '应用')
  const sdk = valid.some((item) => item.owner === 'SDK')
  const missing = [
    needsSplit && !sdk ? 'SDK' : '',
    needsSplit && !app ? '应用' : '',
  ].filter(Boolean)
  const missingMaterial = citationsOk && missing.length > 0

  const topics = focusTopics(input.terms)
  const relevant =
    topics.length === 0 ||
    valid.some((item, index) => {
      const haystack = `${item.path} ${item.symbol} ${item.claim} ${resolved[index] ?? ''}`.toLowerCase()
      return topics.some((topic) => haystack.includes(topic))
    })
  const scopeOk = citationsOk && !missingMaterial && relevant

  const template =
    input.markdown.includes('## 用户陈述') &&
    input.markdown.includes('## 来源事实') &&
    input.markdown.includes('## 模型判断') &&
    input.markdown.includes('|项目与版本|验收条件|') &&
    input.markdown.includes('    ')
  const body = input.draft
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !isCitationLine(line))
    .join('')
    .replace(/[#>*_`~\-|[\]()]/g, '')
    .replace(/\s+/g, '')
  const readable = template && body.length >= 12

  const items: Acceptance['items'] = [
    {
      key: 'readability',
      label: '可读性',
      status: readable ? 'passed' : 'failed',
      detail: readable
        ? '报告结构完整，包含可读取的正文、目录、表格和代码。'
        : '报告正文不足或缺少可读取的结构。',
    },
    {
      key: 'scope',
      label: '范围',
      status: scopeOk ? 'passed' : 'failed',
      detail: scopeOk
        ? '引用均来自本轮有效授权资料，并覆盖约定要求的范围。'
        : missingMaterial
          ? `约定要求区分 SDK 与应用，但缺少${missing.join('、')}侧有效引用，需要补充资料或返工。`
          : invalid
            ? '存在无法定位的引用，不能确认报告范围。'
            : !citationsOk
              ? '报告没有有效引用可核对研究范围。'
              : `有效引用未覆盖约定主题：${topics.slice(0, 5).join('、')}。`,
    },
    {
      key: 'citations',
      label: '引用存在性',
      status: citationsOk ? 'passed' : 'failed',
      detail: citationsOk
        ? `${input.citations.length} 条引用均可定位到已读范围、快照与符号。`
        : input.citations.length === 0
          ? '报告没有逐条源码引用。'
          : `${input.citations.length} 条引用中有 ${invalid} 条无法定位到已读范围、完整快照或符号。`,
    },
    {
      key: 'semantics',
      label: '语义支撑',
      status: 'manual',
      detail: '原文是否真正支持结论及 SDK／应用归属需人工抽查，系统不自动判定。',
    },
  ]

  const status: Acceptance['status'] = missingMaterial
    ? 'needs_decision'
    : readable && citationsOk && scopeOk
      ? 'complete'
      : 'partial'
  const next =
    status === 'complete'
      ? '自动检查通过；请人工抽查引用是否支持结论及 SDK／应用归属。'
      : status === 'needs_decision'
        ? `缺少${missing.join('、')}侧可核验资料；请补充该侧源码或授权后重新研究。`
        : !readable
          ? '报告正文不足或结构不可读，请补充可核对的结论后重新验收。'
          : invalid
            ? '存在无法定位的引用，请修正路径、行号、符号或资料版本后重新验收。'
            : !citationsOk
              ? '报告没有逐条源码引用，请补充可核对的结论来源后重新验收。'
              : '有效引用未覆盖约定主题，请修正研究范围或报告依据后重新验收。'

  return {
    status,
    items,
    next,
    checkedAt: input.now ?? Date.now(),
  }
}
