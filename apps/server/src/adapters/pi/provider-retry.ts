import { setTimeout as delay } from 'node:timers/promises'
import type { AssistantMessage, AssistantMessageEventStream } from '@earendil-works/pi-ai'

const MAX_RETRIES = 2
const RETRY_WINDOW_MS = 10_000
const MAX_WAIT_MS = 2_000
const ERROR_BODY_BYTES = 64 * 1024
const transientStatus = new Set([429, 502, 503, 529])
const socketFailure = /\b(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ERR_STREAM_PREMATURE_CLOSE|fetch failed|socket hang up)\b/i
const streamFailure = /\b(?:terminated|premature (?:stream )?(?:clos(?:e|ed|ure)|termination)|stream ended without finish_reason|stream (?:closed|ended|terminated) prematurely|finish_reason: network_error)\b/i
const permanentFailure = /abort|context[_ -]?(?:length|window|limit|too long)|too many tokens|prompt (?:is )?too long|budget|model_not_found|invalid_api_key|authentication_error|permission_denied|canary|安全熔断|上下文超限|预算超限/i
const quotaFailure = /insufficient[_ -]quota|quota[_ -](?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|billing[_ -]hard[_ -]limit/i
const tlsFailure = /\b(?:CERT_|ERR_(?:TLS|SSL)_|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT|GET_CRL)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|INVALID_CA|HOSTNAME_MISMATCH|self[- ]signed certificate|unable to verify (?:the )?first certificate|certificate has expired)/i

// The SDK can collapse an entire cause chain to "fetch failed". Examine the
// original codes before classifying that wrapper, including multi-address failures.
function transportDetail(cause: unknown) {
  const pending = [cause]
  const seen = new Set<unknown>()
  const details: string[] = []
  while (pending.length && seen.size < 16) {
    const item = pending.pop()
    if (!item || seen.has(item)) continue
    seen.add(item)
    if (typeof item === 'string') details.push(item)
    if (typeof item !== 'object') continue
    const error = item as Record<string, unknown>
    for (const field of [error.code, error.name, error.message])
      if (typeof field === 'string') details.push(field)
    if (Array.isArray(error.errors)) pending.push(...error.errors.slice(0, 16))
    if (error.cause) pending.push(error.cause)
  }
  return details.join(' ')
}

// Own the error reader until it is drained or cancelled. A fetch implementation
// may stop listening to its signal after headers. Never buffer a success stream.
async function readErrorBody(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel(signal.reason).catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const bytes = Buffer.allocUnsafe(ERROR_BODY_BYTES)
    let size = 0
    while (size < bytes.length) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      const chunk = value.subarray(0, bytes.length - size)
      bytes.set(chunk, size)
      size += chunk.byteLength
    }
    if (size === bytes.length) cancel()
    return bytes.toString('utf8', 0, size)
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function waitTime(value: string | null, attempt: number) {
  if (value) {
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
    if (!Number.isNaN(ms)) return Math.min(MAX_WAIT_MS, Math.max(0, ms))
  }
  return 100 * 2 ** attempt + Math.floor(Math.random() * 50)
}

// A role announcement, usage trailer or heartbeat is not an assistant delta. Release the
// original Pi stream on the first content, reasoning or tool fragment, without buffering it.
function hasOutput(event: unknown) {
  if (!event || typeof event !== 'object' || !('choices' in event) || !Array.isArray(event.choices)) return false
  const delta: unknown = event.choices[0]?.delta
  return delta && typeof delta === 'object' && Object.entries(delta).some(([key, value]) =>
    key !== 'role' && (Array.isArray(value) ? value.length > 0 : Boolean(value)))
}

type Attempt = {
  signal: AbortSignal
  observe(event: unknown): void
  fetch: typeof fetch
}

export async function providerRound(
  signal: AbortSignal,
  retry: boolean,
  generate: (attempt: Attempt) => AssistantMessageEventStream,
  failed: (message: AssistantMessage) => void,
  downgrade?: (status: number, message: string, signal: AbortSignal) => Promise<boolean>,
) {
  let retries = 0
  let deadline = 0
  let body: string | undefined
  for (;;) {
    signal.throwIfAborted()
    if (deadline && Date.now() >= deadline) throw new DOMException('Retry timeout', 'TimeoutError')
    const timeout = new AbortController()
    const active = retry ? AbortSignal.any([signal, timeout.signal]) : signal
    let timer: NodeJS.Timeout | undefined
    function armDeadline() {
      if (timer) return
      deadline ||= Date.now() + RETRY_WINDOW_MS
      timer = setTimeout(() => timeout.abort(new DOMException('Retry timeout', 'TimeoutError')),
        Math.max(0, deadline - Date.now()))
    }
    if (deadline) armDeadline()
    let status = 0
    let retryAfter: string | null = null
    let transportError = ''
    let release!: () => void
    const output = new Promise<void>(resolve => { release = resolve })
    active.addEventListener('abort', release, { once: true })
    let emitted = false
    try {
      const stream = generate({
        signal: active,
        observe(event) {
          if (!emitted && hasOutput(event)) {
            emitted = true
            release()
          }
        },
        async fetch(url, init) {
          active.throwIfAborted()
          if (typeof init?.body === 'string') body ??= init.body
          try {
            const response = await fetch(url, { ...init, body: body ?? init?.body, redirect: 'error' })
            if (active.aborted) void response.body?.cancel(active.reason).catch(() => {})
            active.throwIfAborted()
            status = response.status
            if (retry && transientStatus.has(status)) armDeadline()
            retryAfter = response.headers.get('retry-after')
            if (deadline && !response.ok && response.body) {
              // Keep code/type fields even when the SDK truncates or reformats the message.
              transportError = await readErrorBody(response.body, active)
              return new Response(transportError, response)
            }
            return response
          } catch (cause) {
            transportError = transportDetail(cause)
            throw cause
          }
        },
      })
      const result = await Promise.race([output, stream.result()])
      active.throwIfAborted()
      if (emitted || !result || result.stopReason !== 'error' || result.content.length) return stream
      const detail = result.errorMessage ?? ''
      // Pi may retain an inner socket code that the outer fetch error omitted, and vice versa.
      const diagnostic = transportError + ' ' + detail
      if (permanentFailure.test(diagnostic) || quotaFailure.test(diagnostic) || tlsFailure.test(diagnostic)) return stream
      if (downgrade && [400, 415, 422].includes(status)) {
        const changed = await Promise.race([downgrade(status, detail, active), output])
        active.throwIfAborted()
        if (changed) {
          failed(result)
          downgrade = undefined
          body = undefined // OCR is a different payload, but keeps this round's retry budget.
          continue
        }
      }
      const transient = status >= 300 ? transientStatus.has(status) : socketFailure.test(diagnostic) || streamFailure.test(diagnostic)
      if (!retry || !transient || retries >= MAX_RETRIES) return stream
      armDeadline()
      const ms = waitTime(retryAfter, retries)
      if (Date.now() + ms >= deadline) return stream
      failed(result)
      retries++
      if (ms) await delay(ms, undefined, { signal: active })
    } finally {
      clearTimeout(timer)
      active.removeEventListener('abort', release)
    }
  }
}
