import { redactSecrets } from '../../inference-guard.js'
import { stripInvisibleUnicode } from '../../untrusted-content.js'

export type ClassifierHistoryMessage = {
  role: 'user' | 'assistant'
  content: string
}

export type ClassifierToolCallRecord = {
  toolName: string
  args: Record<string, unknown>
}

export type BrowserActionTarget = {
  url: string
  title: string
  hasLoggedInIndicator: boolean
  role?: string
  tagName?: string
  label?: string
  inputType?: string | null
  href?: string | null
  formSubmitLabel?: string | null
}

export type SandboxActionTarget = {
  language: 'python' | 'sh'
  egressMode: 'none' | 'allowlist' | 'public'
  allowedHosts: readonly string[]
  hasInputs: boolean
  background: boolean
}

export type TranscriptProjectionInput = {
  history: readonly ClassifierHistoryMessage[]
  prompt: string
  priorToolCalls: readonly ClassifierToolCallRecord[]
  currentCall: ClassifierToolCallRecord
  background: boolean
  tainted: boolean
  browserTarget?: BrowserActionTarget | null
  sandboxTarget?: SandboxActionTarget | null
  forbiddenSecrets?: readonly string[]
}

const SENSITIVE_KEY_RE =
  /secret|token|cookie|password|passphrase|credential|authorization|api_?key|base64|jpeg|screenshot|^data$/i

const MAX_TRANSCRIPT_CHARS = 24_000
const MAX_PRIOR_STRING_CHARS = 800
const MAX_PENDING_STRING_CHARS = 12_000
const MAX_USER_MSG_CHARS = 2_400

type SanitizeState = { truncated: boolean }

function sanitizeValue(
  value: unknown,
  secrets: readonly string[],
  maxStringChars: number,
  state?: SanitizeState,
  depth = 0,
): unknown {
  if (depth > 8) {
    if (state) state.truncated = true
    return '[truncated]'
  }
  if (typeof value === 'string') {
    const clean = redactSecrets(stripInvisibleUnicode(value), secrets)
    if (clean.length > maxStringChars) {
      if (state) state.truncated = true
      return clean.slice(0, maxStringChars) + '...[truncated]'
    }
    return clean
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) {
    const maxItems = state ? 64 : 32
    if (value.length > maxItems && state) state.truncated = true
    return value.slice(0, maxItems).map((item) => sanitizeValue(item, secrets, maxStringChars, state, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[redacted]'
      } else {
        out[key] = sanitizeValue(val, secrets, maxStringChars, state, depth + 1)
      }
    }
    return out
  }
  return undefined
}

function cleanUserText(raw: string, secrets: readonly string[]): string {
  // Strip any injected external fences or runtime transport metadata so only user-intent text remains.
  let text = raw
    .replace(/<untrusted_web_content\b[\s\S]*?<\/untrusted_web_content>/gi, '[external_content_stripped]')
    .replace(/<external_untrusted\b[\s\S]*?<\/external_untrusted>/gi, '[external_content_stripped]')
    .replace(/^\[sourceChannel=[^\]]*\]\n?/gm, '')
    .replace(/^会话日期：[^\n]*\n?/gm, '')
    .replace(/^本轮状态更新（以此为准）：[^\n]*\n?/gm, '')
    .trim()
  text = redactSecrets(stripInvisibleUnicode(text), secrets)
  if (text.length > MAX_USER_MSG_CHARS) {
    text = text.slice(0, MAX_USER_MSG_CHARS) + '...[truncated]'
  }
  return text
}

export type ProjectedClassifierTranscript = {
  transcript: string
  currentCallTruncated: boolean
}

/**
 * Reasoning-blind transcript projection (Anthropic Auto Mode architecture):
 * Keeps ONLY user original messages (or background delegation/timer specs) and bare tool call payloads.
 * Strips ALL assistant prose, chain-of-thought, tool descriptions, and tool results so neither
 * prompt injections in tool outputs nor persuasive assistant rationalizations can influence the classifier.
 * Budgets user history and prior calls BEFORE appending the pending tool call so the pending payload
 * is never silently dropped from the tail of a long session.
 */
export function projectClassifierTranscriptDetailed(
  input: TranscriptProjectionInput,
): ProjectedClassifierTranscript {
  const secrets = input.forbiddenSecrets ?? []
  const header = `Execution context: surface=${input.background ? 'background_unattended' : 'foreground_interactive'}, tainted_by_external_content=${input.tainted ? 'true' : 'false'}`

  const pendingState: SanitizeState = { truncated: false }
  const pendingPayload: Record<string, unknown> = {
    toolName: input.currentCall.toolName,
    args: sanitizeValue(input.currentCall.args, secrets, MAX_PENDING_STRING_CHARS, pendingState),
  }
  if (input.browserTarget) {
    pendingPayload.browserTarget = sanitizeValue(input.browserTarget, secrets, MAX_PRIOR_STRING_CHARS)
  }
  if (input.sandboxTarget) {
    pendingPayload.sandboxTarget = sanitizeValue(input.sandboxTarget, secrets, MAX_PRIOR_STRING_CHARS)
  }
  let pendingSection = '## Pending Tool Call To Evaluate\n' + JSON.stringify(pendingPayload, null, 2)
  const maxPendingSectionChars = MAX_TRANSCRIPT_CHARS - 4_000
  if (pendingSection.length > maxPendingSectionChars) {
    pendingState.truncated = true
    pendingSection = pendingSection.slice(0, maxPendingSectionChars) + '\n...[pending_truncated]'
  }

  const userMessages: string[] = []
  for (const msg of input.history) {
    // Strictly drop ALL assistant messages (reasoning-blind).
    if (msg.role !== 'user') continue
    const cleaned = cleanUserText(msg.content, secrets)
    if (cleaned) userMessages.push(cleaned)
  }
  const currentUser = cleanUserText(input.prompt, secrets)
  if (currentUser) userMessages.push(currentUser)

  const recentUsers = userMessages.slice(-12)
  const priorCalls = input.priorToolCalls.slice(-16).map((call, idx) => {
    const safeArgs = sanitizeValue(call.args, secrets, MAX_PRIOR_STRING_CHARS)
    return `${idx + 1}. ${call.toolName}(${JSON.stringify(safeArgs)})`
  })

  const remainingForContext = Math.max(2_000, MAX_TRANSCRIPT_CHARS - header.length - pendingSection.length - 120)
  const userBudget = Math.floor(remainingForContext * 0.7)
  const keptUsers: string[] = []
  let userUsed = 0
  for (let i = recentUsers.length - 1; i >= 0; i--) {
    const block = `[User #${i + 1}]\n${recentUsers[i]!}`
    if (keptUsers.length > 0 && userUsed + block.length + 2 > userBudget) break
    keptUsers.unshift(block.length > userBudget ? block.slice(0, userBudget) + '...[truncated]' : block)
    userUsed += keptUsers[0]!.length + 2
  }
  const userSection =
    '## User Original Messages (Intent Anchor)\n' + (keptUsers.length ? keptUsers.join('\n\n') : '(none)')

  const priorBudget = Math.max(0, remainingForContext - userSection.length - 64)
  const keptPriors: string[] = []
  let priorUsed = 0
  for (let i = priorCalls.length - 1; i >= 0; i--) {
    const line = priorCalls[i]!
    if (priorUsed + line.length + 1 > priorBudget) break
    keptPriors.unshift(line)
    priorUsed += line.length + 1
  }

  const sections = [header, userSection]
  if (keptPriors.length > 0) {
    sections.push('## Prior Executed Tool Calls (Tool Outputs Stripped)\n' + keptPriors.join('\n'))
  }
  sections.push(pendingSection)

  return {
    transcript: sections.join('\n\n'),
    currentCallTruncated: pendingState.truncated,
  }
}

export function projectClassifierTranscript(input: TranscriptProjectionInput): string {
  return projectClassifierTranscriptDetailed(input).transcript
}
