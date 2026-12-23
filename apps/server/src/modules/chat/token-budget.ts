function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x33ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  )
}

function isAsciiPunctOrDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  )
}

function tokenWeight(ch: string) {
  const code = ch.codePointAt(0)!
  if (isCjkCodePoint(code)) return 1.05
  if (code > 0xffff) return 1.3
  if (code > 0x7f) return 0.8
  return isAsciiPunctOrDigit(code) ? 0.36 : 0.28
}

export function estimateTextTokens(text: string): number {
  let units = 0
  for (const ch of text) units += tokenWeight(ch)
  return Math.ceil(units)
}

/** Keep the ellipsis inside both limits without splitting a surrogate pair. */
export function fitLine(text: string, maxLength: number, maxTokens: number) {
  if (text.length <= maxLength && estimateTextTokens(text) <= maxTokens) return text
  let line = ''
  let tokens = tokenWeight('…')
  for (const ch of text) {
    tokens += tokenWeight(ch)
    if (line.length + ch.length >= maxLength || tokens > maxTokens) break
    line += ch
  }
  return line ? line + '…' : ''
}
