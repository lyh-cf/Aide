import { safeSandboxFileName } from '@aide/contracts'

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

export function redactSecrets(text: string, forbidden: readonly string[]) {
  for (const secret of forbidden) {
    if (secret.length >= 8 && text.includes(secret)) text = text.replaceAll(secret, '[REDACTED_SECRET]')
  }
  return text
}

export function containsSecret(text: string, forbidden: readonly string[]) {
  return forbidden.some(secret => secret.length >= 8 && text.includes(secret))
}

export function sensitiveFileName(name: string, forbidden: readonly string[]) {
  return containsSecret(name, forbidden) || containsSecret(safeSandboxFileName(name), forbidden)
}

export function assertSafeModelText(text: string, forbidden: readonly string[]) {
  if (containsSecret(text, forbidden)) throw Error(SECRET_TRIPWIRE)
}
