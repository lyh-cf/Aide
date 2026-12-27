import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { BasicTracerProvider, TraceIdRatioBasedSampler, type SpanExporter } from '@opentelemetry/sdk-trace-base'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { LangfuseSpanProcessor } from '@langfuse/otel'
import { setLangfuseTracerProvider, startObservation, type LangfuseObservation } from '@langfuse/tracing'
import type { ConverseTrace } from '../pi/index.js'
import { trackSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from '../../modules/account/index.js'

/** ~/.aide/langfuse.secret 的内容；正文默认不发送。 */
const Config = z
  .object({
    publicKey: z.string().min(1),
    secretKey: z.string().min(1),
    baseUrl: z.string().url(),
    environment: z.string().regex(/^(?!langfuse)[a-z0-9_-]{1,40}$/).default('production'),
    captureContent: z.boolean().default(false),
    sampleRate: z.number().min(0).max(1).default(1),
  })
  .strict()

export type RunTrace = ConverseTrace & {
  end: (result: { output?: string; error?: string; warning?: string }) => void
}

export type Observer = {
  enabled: boolean
  /** 开始记录一次回答或执行：name 是固定的操作名，session 把同一段对话或同一项委托的记录串起来。 */
  start: (run: { name: string; session: string; metadata: Record<string, string | number | boolean>; input?: string }) => RunTrace
  flush: () => Promise<void>
  shutdown: () => Promise<void>
}

const keyValue =
  /(["']?)(api[_-]?key|access[_-]?(?:key|token)|refresh[_-]?token|client[_-]?secret|secret[_-]?key|authorization|secret|token|password)\1(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi

/** 遮盖文本里的密钥、令牌与口令。 */
function redact(text: string) {
  return text
    .replace(/\b(?:sk|pk|key|token|tvly)-[A-Za-z0-9._-]{6,}/gi, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(keyValue, (_m: string, quote: string, key: string, separator: string) => `${quote}${key}${quote}${separator}[redacted]`)
}

const MAX_CHARS = 20000

/** 逐个截断过长的字符串，保持 JSON 结构不变。 */
function clip(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    const safe = secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value)
    return safe.length > MAX_CHARS ? `${safe.slice(0, MAX_CHARS)}…（共 ${safe.length} 字，已截断）` : safe
  }
  if (Array.isArray(value)) return value.map(item => clip(item, secrets))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [clip(k, secrets), clip(v, secrets)]))
  return value
}

const quiet: RunTrace = { call: () => () => {}, tool: () => () => {}, end: () => {} }

/** 观测记录出错时静默放弃，不影响回答本身。 */
function safely<A extends unknown[], R>(fn: (...args: A) => R, fallback: R) {
  return (...args: A): R => {
    try {
      return fn(...args)
    } catch {
      return fallback
    }
  }
}

const disabled: Observer = { enabled: false, start: () => quiet, flush: async () => {}, shutdown: async () => {} }

function readConfig(home: string) {
  let raw: string
  try {
    raw = readFileSync(join(home, 'langfuse.secret'), 'utf8')
  } catch {
    return null
  }
  try {
    return Config.parse(JSON.parse(raw))
  } catch {
    console.error('Langfuse 配置无效，未开启追踪')
    return null
  }
}

/** 读取 Langfuse 配置并开启追踪；没有配置时返回什么都不做的观测器。 */
export function openObserver(home: string, test: { exporter?: SpanExporter } = {}): Observer {
  const config = readConfig(home)
  if (!config) return disabled
  const processor = new LangfuseSpanProcessor({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl: config.baseUrl,
    environment: config.environment,
    exporter: test.exporter,
    flushAt: 100,
    flushInterval: 5,
    timeout: 5,
    mediaUploadEnabled: false,
    shouldExportSpan: () => true,
    mask: ({ data }) => (typeof data === 'string' ? redact(data) : data),
  })
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'aide' }),
    sampler: new TraceIdRatioBasedSampler(config.sampleRate),
    spanProcessors: [processor],
  })
  setLangfuseTracerProvider(provider)
  const content = config.captureContent
  console.log(`Langfuse 追踪已开启（环境 ${config.environment}，${content ? '发送正文' : '不发送正文'}）`)

  function start(run: Parameters<Observer['start']>[0]): RunTrace {
    const secrets = trackSecrets(() => collectForbiddenSecrets(home).flatMap(value => [value, JSON.stringify(value).slice(1, -1)]))
    const body = (value: unknown, known = secrets.refresh()) => content ? clip(value, known) : undefined
    const status = (text: string) => redact(String(clip(text, secrets.refresh())))
    const initial = secrets.refresh()
    const root = startObservation(secrets.redact(run.name), { input: body(run.input, initial) }, { asType: 'agent' })
    const tag = (span: LangfuseObservation) => span.otelSpan.setAttribute('session.id', secrets.redact(run.session))
    tag(root)
    for (const [key, value] of Object.entries(run.metadata))
      root.otelSpan.setAttribute(`langfuse.trace.metadata.${secrets.redact(key)}`, String(clip(String(value), initial)))
    return {
      call: safely<Parameters<RunTrace['call']>, ReturnType<RunTrace['call']>>((request) => {
        const known = secrets.refresh()
        const generation = root.startObservation(
          'call-model',
          { model: secrets.redact(request.model), input: content ? body(request.messages(), known) : undefined },
          { asType: 'generation' },
        )
        tag(generation)
        return safely((result) => {
          const usage = result.usage
          generation
            .update({
              output: body(result.output),
              metadata: { stop_reason: secrets.redact(result.stopReason) },
              ...(usage
                ? {
                    usageDetails: {
                      input: usage.input,
                      output: usage.output,
                      ...(usage.cacheRead ? { input_cached_tokens: usage.cacheRead } : {}),
                      ...(usage.cacheWrite ? { input_cache_creation: usage.cacheWrite } : {}),
                    },
                  }
                : {}),
              ...(result.firstTokenAt ? { completionStartTime: new Date(result.firstTokenAt) } : {}),
              ...(result.error ? { level: 'ERROR' as const, statusMessage: status(result.error) } : {}),
            })
            .end()
        }, undefined)
      }, () => {}),
      tool: safely<Parameters<RunTrace['tool']>, ReturnType<RunTrace['tool']>>((call) => {
        const known = secrets.refresh()
        const span = root.startObservation(
          secrets.redact(call.name),
          { input: body(call.args, known), metadata: { tool_call_id: secrets.redact(call.id) } },
          { asType: 'tool' },
        )
        tag(span)
        return safely((result) => {
          span
            .update({
              output: body(result.output),
              ...(result.error ? { level: 'ERROR' as const, statusMessage: '工具执行失败' } : {}),
            })
            .end()
        }, undefined)
      }, () => {}),
      end: safely((result) => {
        root
          .update({
            output: body(result.output),
            ...(result.error
              ? { level: 'ERROR' as const, statusMessage: status(result.error) }
              : result.warning
                ? { level: 'WARNING' as const, statusMessage: status(result.warning) }
                : {}),
          })
          .end()
      }, undefined),
    }
  }

  return {
    enabled: true,
    start: safely(start, quiet),
    flush: () => processor.forceFlush().catch(() => {}),
    async shutdown() {
      setLangfuseTracerProvider(null)
      await provider.shutdown().catch(() => {})
    },
  }
}
