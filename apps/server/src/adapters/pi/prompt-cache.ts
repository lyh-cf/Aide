type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type ConverseUsage = TokenCounts & {
  cache: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

// Pi marks the system, last tool and rolling tail. The fourth breakpoint closes the frozen history.
export function markHistoryBoundary(payload: unknown) {
  if (!record(payload) || !Array.isArray(payload.messages)) return
  const last = payload.messages.findLast(m => m.role === 'assistant' && !m.tool_calls && m.content)
  if (!last || typeof last.content !== 'string') return
  const system = payload.messages.find(m => m.role === 'system' || m.role === 'developer')
  for (const message of [system, payload.messages.at(-1)]) {
    if (!Array.isArray(message?.content)) continue
    const marker = message.content.find((part: unknown) => record(part) && record(part.cache_control) &&
      part.cache_control.type === 'ephemeral')
    if (!marker) continue
    last.content = [{ type: 'text', text: last.content, cache_control: { ...marker.cache_control } }]
    return payload
  }
}

function tokens(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function tokenFields<K extends string>(...keys: K[]) {
  const counts: Partial<Record<K, number>> = {}
  function merge(source: unknown) {
    if (!record(source)) return
    for (const key of keys) {
      const value = tokens(source[key])
      // Cumulative counters can be repeated as zero in a trailing heartbeat.
      if (value !== undefined) counts[key] = Math.max(counts[key] ?? 0, value)
    }
  }
  const positive = (source: unknown) => record(source) && keys.some(key => (tokens(source[key]) ?? 0) > 0)
  return { counts, merge, positive }
}

// Merge cumulative fields first. A later compatibility alias cannot override the provider's own counter.
export function requestUsage() {
  const raw = tokenFields('prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_cache_hit_tokens', 'cached_tokens',
    'cache_read_tokens', 'cache_write_tokens')
  const details = tokenFields('cached_tokens', 'cache_creation_tokens', 'cache_write_tokens')
  let measured = false
  const hasUsage = (usage: unknown) => raw.positive(usage) || (record(usage) && details.positive(usage.prompt_tokens_details))
  function merge(usage: unknown) {
    if (!record(usage)) return
    raw.merge(usage)
    details.merge(usage.prompt_tokens_details)
  }
  const cacheRead = () => raw.counts.cache_read_input_tokens ?? details.counts.cached_tokens ??
    raw.counts.prompt_cache_hit_tokens ?? raw.counts.cached_tokens ?? raw.counts.cache_read_tokens
  const cacheWrite = () => raw.counts.cache_creation_input_tokens ?? details.counts.cache_creation_tokens ??
    details.counts.cache_write_tokens ?? raw.counts.cache_write_tokens
  function finish(fallback: TokenCounts): ConverseUsage {
    const usage = raw.counts
    const read = cacheRead() ?? tokens(fallback.cacheRead) ?? 0
    const write = cacheWrite() ?? tokens(fallback.cacheWrite) ?? 0
    const output = usage.completion_tokens ?? usage.output_tokens ?? tokens(fallback.output) ?? 0
    const input = usage.prompt_tokens === undefined ? usage.input_tokens ?? tokens(fallback.input) ?? 0
      : Math.max(0, usage.prompt_tokens - read - write)
    const promptTokens = usage.prompt_tokens ?? (usage.input_tokens === undefined ? 0 : input + read + write)
    return { input, output, cache: read, cacheRead: read, cacheWrite: write, promptTokens,
      completionTokens: output, totalTokens: input + read + write + output }
  }
  return {
    observe(event: unknown) {
      if (!record(event)) return
      const choice = Array.isArray(event.choices) ? event.choices[0]?.usage : undefined
      // Ignore a zero-only trailer even if it introduces a higher-priority alias.
      if (hasUsage(choice) || hasUsage(event.usage)) measured = true
      else if (measured) return
      merge(choice)
      merge(event.usage)
    },
    finish,
    // Experiments must distinguish a missing provider counter from a measured zero.
    reported(fallback: TokenCounts): Partial<ConverseUsage> {
      const usage = finish(fallback)
      const hasInput = raw.counts.prompt_tokens !== undefined || raw.counts.input_tokens !== undefined
      const read = cacheRead() ?? (usage.cacheRead || undefined)
      return {
        // An inclusive prompt count alone cannot establish net input.
        input: read === undefined ? raw.counts.input_tokens : hasInput ? usage.input : undefined,
        promptTokens: hasInput ? usage.promptTokens : undefined,
        output: raw.counts.completion_tokens ?? raw.counts.output_tokens ?? (usage.output || undefined),
        cacheRead: read,
        cacheWrite: cacheWrite() ?? (usage.cacheWrite || undefined),
      }
    },
  }
}
