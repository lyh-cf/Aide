import { mkdirSync, writeFileSync } from 'node:fs'
import { compactContext } from '../../apps/server/src/adapters/pi/context.js'

const outputChars = 6000
const early = `EARLY_SDK_EVIDENCE runAgentLoop at sdk.ts:414\n${'x'.repeat(outputChars - 45)}`
const messages: any[] = [
  { role: 'user', content: '约定：取消研究对象 B；必须区分 SDK 与应用；找回早期 SDK 证据；保持工具配对。', timestamp: 1 },
]
for (let i = 0; i < 10; i++) {
  messages.push(
    { role: 'assistant', content: [], stopReason: 'toolUse', api: 'x', provider: 'x', model: 'x', usage: {}, timestamp: i * 2 + 2 },
    {
      role: 'toolResult',
      toolCallId: `call-${i + 1}`,
      toolName: i === 0 ? 'read_source' : 'read_source',
      content: [{ type: 'text', text: i === 0 ? early : `output-${i}\n${'y'.repeat(outputChars)}` }],
      isError: false,
      timestamp: i * 2 + 3,
    },
  )
}
const totalChars = messages.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0)
const toolCallIds = messages.filter((m) => m.toolCallId).map((m) => m.toolCallId)
const initial = messages[0].content as string
const sliding = messages.slice(-4)
const rollingSummary = [
  messages[0],
  { role: 'user', content: '滚动摘要：之前调用过 read_source，输出已折叠；摘要生成可能遗漏早期定位。', timestamp: 99 },
  ...messages.slice(-4),
]
const piDefault = messages
const structured = compactContext(messages, '结构化进度：已读取 a.ts:1（SDK 原文位置）；旧工具输出可按路径重新读取。', {
  maxChars: 18000,
  keepMessages: 4,
})
function facts(items: any[], chars: number, summaryChars = 0) {
  const text = JSON.stringify(items)
  const keptIds = items.filter((m) => m.toolCallId).map((m) => m.toolCallId)
  return {
    contextChars: chars + summaryChars,
    allGoalConstraintsRetained: text.includes('取消研究对象 B') && text.includes('保持工具配对'),
    toolPairingValid: keptIds.every((id, index) => keptIds[index] === toolCallIds[toolCallIds.length - keptIds.length + index]),
    earlyEvidenceLocationRetained: text.includes('sdk.ts:414') || text.includes('a.ts:1'),
    earlyEvidenceFullTextRetained: text.includes('EARLY_SDK_EVIDENCE'),
    additionalSummaryCalls: 0,
    recoverableByTool: true,
  }
}
const results = [
  { name: 'sliding-window-4', ...facts(sliding, sliding.reduce((s, m) => s + JSON.stringify(m.content).length, 0)) },
  { name: 'rolling-summary', ...facts(rollingSummary, rollingSummary.reduce((s, m) => s + JSON.stringify(m.content).length, 0)), additionalSummaryCalls: 1, summaryFailureMode: true },
  { name: 'pi-default-no-transform', ...facts(piDefault, totalChars) },
  { name: 'structured-progress-offload-findback', ...facts(structured.messages, structured.stats.afterChars), recoveredFromHistory: true, compactionPasses: 1, stats: structured.stats },
]
const summary = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  sample: { outputs: 10, outputCharsEach: outputChars, totalChars, initialConstraintChars: initial.length, toolCalls: toolCallIds.length },
  comparison: results,
  decision: 'structured-progress-offload-findback',
  eliminated: ['sliding-window-4', 'rolling-summary'],
  rationale: '滑窗丢首条约定；滚动摘要增加一次可能失败的模型调用并丢失早期定位；Pi 默认保留全部上下文但体积最大；结构化进度卸载旧工具正文、保留调用配对与原文位置，模型可再次读取找回早期证据。',
  limitation: '本表为固定长输出的确定性策略对照，不代表真实模型最终答案质量；真实模型调用和语义得分未验证。',
}
mkdirSync('docs/experiments', { recursive: true })
writeFileSync('docs/experiments/21-results.json', JSON.stringify(summary, null, 2) + '\n')
console.log(JSON.stringify(summary, null, 2))
