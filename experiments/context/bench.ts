import { clearOldToolResults } from '../../apps/server/src/adapters/pi/converse.js'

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
      toolName: 'file_read',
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
  { role: 'user', content: '滚动摘要：之前调用过 file_read，输出已折叠；摘要生成可能遗漏早期定位。', timestamp: 99 },
  ...messages.slice(-4),
]
const piDefault = messages
const bounded = clearOldToolResults(messages, 18000)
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
  }
}
const results = [
  { name: 'sliding-window-4', ...facts(sliding, sliding.reduce((s, m) => s + JSON.stringify(m.content).length, 0)) },
  { name: 'rolling-summary', ...facts(rollingSummary, rollingSummary.reduce((s, m) => s + JSON.stringify(m.content).length, 0)), additionalSummaryCalls: 1, summaryFailureMode: true },
  { name: 'pi-default-no-transform', ...facts(piDefault, totalChars) },
  { name: 'bounded-tool-results', ...facts(bounded, bounded.reduce((sum, m) => sum + JSON.stringify(m.content).length, 0)) },
]
const summary = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  sample: { outputs: 10, outputCharsEach: outputChars, totalChars, initialConstraintChars: initial.length, toolCalls: toolCallIds.length },
  comparison: results,
  limitation: '固定合成消息的上下文大小与工具调用配对检查。',
}
console.log(JSON.stringify(summary, null, 2))
