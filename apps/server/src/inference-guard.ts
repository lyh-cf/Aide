import { StringDecoder } from 'node:string_decoder'
import { safeSandboxFileName } from '@aide/contracts'
import { stripInvisibleUnicode } from './untrusted-content.js'

export const SECRET_TRIPWIRE = '安全熔断：检测到敏感凭据或蜜罐令牌进入模型上下文，已中止外发请求。'
export const SECRET_UNAVAILABLE = '安全熔断：无法读取实例凭据，已中止外发请求。'

export function isSecretFailure(cause: unknown): cause is Error {
  return cause instanceof Error && (cause.message === SECRET_TRIPWIRE || cause.message === SECRET_UNAVAILABLE)
}

export function trackSecrets(read: () => readonly string[], key?: string) {
  const known = new Set<string>()
  if (key && key.length >= 8) known.add(key)
  let values = [...known]
  function refresh() {
    try {
      for (const value of read()) if (value.length >= 8) known.add(value)
    } catch {
      throw Error(SECRET_UNAVAILABLE)
    }
    if (known.size !== values.length) values = [...known].sort((a, b) => b.length - a.length)
    return values
  }
  return {
    refresh,
    forSettlement() {
      try {
        return refresh()
      } catch {
        return values
      }
    },
    redact: (text: string) => redactSecrets(text, values),
  }
}

function replaceSecrets(text: string, forbidden: readonly string[]) {
  for (const secret of forbidden) {
    if (secret.length >= 8 && text.includes(secret)) text = text.replaceAll(secret, '[REDACTED_SECRET]')
  }
  return text
}

// Variation selectors can carry legitimate emoji and ideographic presentation.
// Remove them only for credential matching, leaving displayed text untouched.
function forSecretComparison(text: string) {
  return stripInvisibleUnicode(text).replace(/[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu, '')
}

export function redactSecrets(text: string, forbidden: readonly string[]) {
  if (!forbidden.length) return text
  text = replaceSecrets(text, forbidden)
  // Preserve ordinary owner input unless removing controls reveals a credential.
  const visible = forSecretComparison(text)
  return visible !== text && matchesSecret(visible, forbidden) ? replaceSecrets(visible, forbidden) : text
}

function matchesSecret(text: string, forbidden: readonly string[]) {
  return forbidden.some(secret => secret.length >= 8 && text.includes(secret))
}

export function containsSecret(text: string, forbidden: readonly string[]) {
  if (!forbidden.length) return false
  if (matchesSecret(text, forbidden)) return true
  const visible = forSecretComparison(text)
  return visible !== text && matchesSecret(visible, forbidden)
}

export function sensitiveFileName(name: string, forbidden: readonly string[]) {
  return containsSecret(name, forbidden) || containsSecret(safeSandboxFileName(name), forbidden)
}

export function assertSafeModelText(text: string, forbidden: readonly string[]) {
  if (containsSecret(text, forbidden)) throw Error(SECRET_TRIPWIRE)
}

function chunkScanner(forbidden: readonly string[], overlap: number) {
  let rawTail = '', visibleTail = ''
  return (text: string) => {
    const raw = rawTail + text
    // Invisible padding can exceed a whole chunk. Keep overlap after stripping too.
    const visible = visibleTail + forSecretComparison(text)
    if (matchesSecret(raw, forbidden) || matchesSecret(visible, forbidden)) throw Error(SECRET_TRIPWIRE)
    rawTail = raw.slice(-overlap)
    visibleTail = visible.slice(-overlap)
  }
}

/** Scan the original bytes without trusting an extension or buffering a large file. */
export async function assertSafeOutputStream(
  stream: AsyncIterable<Buffer>, size: number, forbidden: readonly string[], onChunk?: (chunk: Buffer) => void,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const overlap = forbidden.reduce((n, value) => Math.max(n, value.length - 1), 0)
  const utf8 = new StringDecoder('utf8')
  const scan = chunkScanner(forbidden, overlap)
  const scanLatin = size <= 4 * 1024 * 1024 ? chunkScanner(forbidden, overlap) : undefined
  let bytes = 0
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    bytes += chunk.length
    if (bytes > size) throw Error('沙盒输出文件已变化')
    if (overlap) {
      scan(utf8.write(chunk))
      scanLatin?.(chunk.toString('latin1'))
    }
    onChunk?.(chunk)
    signal?.throwIfAborted()
  }
  signal?.throwIfAborted()
  if (bytes !== size) throw Error('沙盒输出文件不完整')
  if (overlap) scan(utf8.end())
}
