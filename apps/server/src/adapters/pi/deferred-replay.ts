import { createHash } from 'node:crypto'
import type { AgentMessage, AgentTool } from '@earendil-works/pi-agent-core'
import type { Schema } from '@earendil-works/pi-schema'
import type { DeferredCallKind } from '@aide/contracts'
import { normalizeContext, type Model } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { markHistoryBoundary } from './prompt-cache.js'

export type ConverseDeferRequest = {
  kind: DeferredCallKind
  canonicalKey: string
  summary: string
  uiPayload: Record<string, unknown>
  command: object
  bind?: (resolve: (approved: boolean, text: string) => void) => () => void
}
type Call = { toolCallId: string; toolName: string }
export type FrozenToolMeta = {
  receipt?: string
  footer?: string
  origLen?: number
}

export type CapturedDefer = Call & {
  ordinal: number
  defer: ConverseDeferRequest
  cancelledSiblings: Call[]
  frozenPrefixHash?: string
  frozenSystem: string
  frozenMessages: AgentMessage[]
  frozenTools: Pick<AgentTool<Schema>, 'name' | 'description' | 'parameters'>[]
  frozenToolMeta?: Record<string, FrozenToolMeta>
  visionDowngraded?: boolean
  sessionId?: string
  round: number
  phase: 'work' | 'delivery' | 'final'
  pendingSteer: 'delivery' | 'final' | null
  workRounds: number
  deniedRounds: number
  requests: number
  remainingSoftMs: number
}
export type Resume = Omit<CapturedDefer, 'defer'> & { toolResultText: string; isError: boolean }

export function continuation(r: Resume): AgentMessage[] {
  return [...r.frozenMessages, ...[r, ...r.cancelledSiblings].map(({ toolCallId, toolName }, i): AgentMessage => ({
    role: 'toolResult', toolCallId, toolName, timestamp: Date.now(), isError: i > 0 || r.isError,
    content: [{ type: 'text', text: i ? '前序操作已挂起等待用户确认，本批次后续调用未执行；如需继续请按最新状态重新调用。' : r.toolResultText }],
  }))]
}

export function wireHash(body: string, id: string) {
  const { system, tools, messages } = JSON.parse(body)
  const index = messages.findLastIndex((m: { tool_call_id?: string }) => m.tool_call_id === id)
  if (index < 0) throw Error('恢复请求缺少工具回执')
  return createHash('sha256').update(JSON.stringify({ system, tools, messagesBeforeResumedToolResult: messages.slice(0, index) })).digest('hex')
}

export function freezeImages(messages: AgentMessage[], write: (data: Buffer) => string) {
  return JSON.stringify(messages, (_, value) => {
    if (value?.type !== 'image' || typeof value.data !== 'string') return value
    const bytes = Buffer.from(value.data, 'base64')
    return { type: 'image_ref', sha256: write(bytes), mimeType: value.mimeType, bytes: bytes.length }
  })
}
export function restoreImages(json: string, read: (hash: string) => Buffer): AgentMessage[] {
  return JSON.parse(json, (_, value) => {
    if (value?.type !== 'image_ref') return value
    const bytes = read(value.sha256)
    if (bytes.length !== value.bytes) throw Error('恢复图片长度不匹配')
    return { type: 'image', mimeType: value.mimeType, data: bytes.toString('base64') }
  })
}

// Use the provider's serializer for the projected prefix. Stop at onPayload before transport.
export async function projectedHash(model: Model<'openai-completions'>, capture: CapturedDefer, history: boolean) {
  let hash = ''
  const messages = continuation({ ...capture, toolResultText: 'pending', isError: false })
  const stream = streamSimple(model, normalizeContext({ messages }), {
    apiKey: 'offline', sessionId: capture.sessionId, maxRetries: 0,
    fetch: async () => { throw Error('快照禁止联网') },
    onPayload(payload) {
      if (history && model.compat?.cacheControlFormat === 'anthropic') markHistoryBoundary(payload)
      hash = wireHash(JSON.stringify(payload), capture.toolCallId)
      throw Error('快照序列化完成')
    },
  })
  await stream.result()
  if (!hash) throw Error('无法冻结模型请求')
  return hash
}
