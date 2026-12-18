import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { BasicTracerProvider, TraceIdRatioBasedSampler, type SpanExporter } from '@opentelemetry/sdk-trace-base'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { LangfuseSpanProcessor } from '@langfuse/otel'
import { setLangfuseTracerProvider, startObservation, type LangfuseObservation } from '@langfuse/tracing'
import type { ConverseTrace } from '../pi/index.js'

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
function clip(value: unknown): unknown {
  if (typeof value === 'string')
    return value.length > MAX_CHARS ? `${value.slice(0, MAX_CHARS)}…（共 ${value.length} 字，已截断）` : value
  if (Array.isArray(value)) return value.map(clip)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v)]))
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
  const body = (value: unknown) => (content && value !== undefined ? clip(value) : undefined)
  console.log(`Langfuse 追踪已开启（环境 ${config.environment}，${content ? '发送正文' : '不发送正文'}）`)

  function start(run: Parameters<Observer['start']>[0]): RunTrace {
    const root = startObservation(run.name, { input: body(run.input) }, { asType: 'agent' })
    const tag = (span: LangfuseObservation) => span.otelSpan.setAttribute('session.id', run.session)
    tag(root)
    for (const [key, value] of Object.entries(run.metadata))
      root.otelSpan.setAttribute(`langfuse.trace.metadata.${key}`, String(value))
    return {
      call: safely<Parameters<RunTrace['call']>, ReturnType<RunTrace['call']>>((request) => {
        const generation = root.startObservation(
          'call-model',
          { model: request.model, input: content ? clip(request.messages()) : undefined },
          { asType: 'generation' },
        )
        tag(generation)
        return safely((result) => {
          const usage = result.usage
          generation
            .update({
              output: body(result.output),
              metadata: { stop_reason: result.stopReason },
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
              ...(result.error ? { level: 'ERROR' as const, statusMessage: redact(result.error) } : {}),
            })
            .end()
        }, undefined)
      }, () => {}),
      tool: safely<Parameters<RunTrace['tool']>, ReturnType<RunTrace['tool']>>((call) => {
        const span = root.startObservation(
          call.name,
          { input: body(call.args), metadata: { tool_call_id: call.id } },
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
              ? { level: 'ERROR' as const, statusMessage: redact(result.error) }
              : result.warning
                ? { level: 'WARNING' as const, statusMessage: result.warning }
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
