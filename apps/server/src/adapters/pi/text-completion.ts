import { normalizeContext, type Model } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { assertSafeModelText, isSecretFailure } from '../../inference-guard.js'
import { requestUsage, type ConverseUsage } from './prompt-cache.js'

/** 推理模型的思考也计入输出上限，留足空间才不会只剩思考、没有正文。 */
export const MAX_OUTPUT_TOKENS = 16_384
type Config = { model: string; key: string; base: string }

export function piModel(config: Config, allowImages: boolean): Model<'openai-completions'> {
  return {
    api: 'openai-completions',
    provider: 'aide',
    compat: /claude|^anthropic\//i.test(config.model) || /(?:^|[./])anthropic\.com(?=[:/]|$)|\/anthropic(?:\/|$)/i.test(config.base)
      ? { cacheControlFormat: 'anthropic' } : undefined,
    baseUrl: config.base,
    id: config.model,
    name: config.model,
    reasoning: false,
    input: allowImages ? ['text', 'image'] : ['text'],
    contextWindow: 128_000,
    maxTokens: MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

// Keep the serialized request private to Pi. Never retain headers, an AgentTool or loop callbacks.
export class PiCacheFork {
  readonly #body: string
  readonly bytes: number
  readonly base: string
  readonly model: string

  constructor({ base, model }: Config, readonly sessionId: string, body: string, readonly capturedAt: number) {
    this.base = base
    this.model = model
    this.#body = body
    this.bytes = Buffer.byteLength(body)
  }

  matches(config: Config) {
    return this.model === config.model && this.base === config.base
  }

  // Append after Pi placed its four breakpoints. Moving the rolling tail to the directive
  // would invalidate the parent's last message, including image and tool-result parts.
  payload(answer: string, prompt: string): unknown {
    const payload = JSON.parse(this.#body)
    if (payload.model !== this.model || !Array.isArray(payload.messages)) throw Error('父请求不完整')
    delete payload.tool_choice
    if (answer) payload.messages.push({ role: 'assistant', content: answer })
    payload.messages.push({ role: 'user', content: prompt })
    return payload
  }
}

type Completion = {
  config: Config
  forbiddenSecrets?: readonly string[]
  prompt: string
  sessionId?: string
  signal?: AbortSignal
  canSend?: () => boolean
  onReportedUsage?: (usage: Partial<ConverseUsage>) => void
}

export function completeTextViaPi(input: Completion & { system: string; maxTokens?: number }) {
  return complete(input)
}

export function completeForkedTextViaPi(input: Completion & { cacheFork: PiCacheFork; answer: string }) {
  return complete(input)
}

function checkPayload(body: unknown, secrets: readonly string[]) {
  if (typeof body !== 'string') throw Error('无法核验模型请求')
  // Tool arguments and OCR can be JSON strings nested inside the wire JSON.
  const forbidden = [...new Set([...secrets, ...secrets.filter(s => s.length >= 8)
    .map(s => JSON.stringify(s).slice(1, -1))])]
  JSON.parse(body, (key, value) => {
    assertSafeModelText(key, forbidden)
    if (typeof value === 'string') assertSafeModelText(value, forbidden)
    return value
  })
}

// No agent loop, retries or tool execution. A malformed, truncated or refused completion is unusable.
async function complete(input: Completion & { system?: string; maxTokens?: number; cacheFork?: PiCacheFork; answer?: string }) {
  const { config, cacheFork, prompt } = input
  const credentials = () => [...(input.forbiddenSecrets ?? []), config.key]
  const secrets = credentials()
  assertSafeModelText(input.system ?? '', secrets)
  assertSafeModelText(prompt, secrets)
  if (cacheFork && !cacheFork.matches(config)) return null
  const context = normalizeContext({
    systemPrompt: input.system,
    messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
  })
  const meter = requestUsage()
  // A transport may not settle while waiting for headers, even after its signal expires.
  // Stop waiting at the same deadline and never consume a late result.
  // Long reasoning checkpoints can spend 13–20 s on output alone. Explicit flush deadlines win.
  const signal = input.signal ?? AbortSignal.timeout(45_000)
  if (signal.aborted) return null
  let onAbort!: () => void
  const expired = new Promise<null>(resolve => {
    onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  let blocked: unknown
  try {
    const pending = streamSimple(piModel(config, Boolean(cacheFork)), context, {
      apiKey: config.key,
      maxTokens: input.maxTokens ?? MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      signal,
      onProviderStreamEvent: meter.observe,
      ...(cacheFork
        ? {
            sessionId: cacheFork.sessionId,
            onPayload: () => cacheFork.payload(input.answer ?? '', prompt),
          }
        : input.sessionId
          ? { sessionId: input.sessionId }
          : {}),
      fetch: (url, init) => {
        signal.throwIfAborted()
        // Recheck the final body, including tool schemas, OCR, call arguments and newly rotated
        // credentials. Pi turns fetch exceptions into error messages, so preserve the tripwire.
        try {
          checkPayload(init?.body, credentials())
          // Pi builds the payload asynchronously. Revalidate the selected source and
          // destination synchronously at the last boundary before transport.
          if (input.canSend && !input.canSend()) throw Error('检查点请求已失效')
        } catch (cause) {
          blocked = cause
          throw cause
        }
        return fetch(url, { ...init, redirect: 'error' })
      },
    }).result()
    const result = await Promise.race([pending, expired])
    if (blocked) throw blocked
    if (!result || signal.aborted) return null
    input.onReportedUsage?.(meter.reported(result.usage))
    if (result.stopReason !== 'stop' || result.errorMessage || result.content.some(part => part.type === 'toolCall')) return null
    const value = result.content.map(part => part.type === 'text' ? part.text : '').join('').trim()
    if (!value || /^(?:sorry|i (?:am sorry|can['’]?t|cannot)|抱歉|对不起|很抱歉|我无法)/iu.test(value)) return null
    return value
  } catch (cause) {
    if (isSecretFailure(blocked)) throw blocked
    if (isSecretFailure(cause)) throw cause
    return null
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
