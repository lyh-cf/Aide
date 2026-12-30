import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ImageContent } from '@earendil-works/pi-ai'
import { buildFencedOmitted, fenceExternal, truncateToolHeadTail, truncateToolText } from '../../untrusted-content.js'
import type { FrozenToolMeta } from './deferred-replay.js'

export type FitResult = (limit: number) => string | null

export type ToolProjectionOptions = {
  maxTurnChars?: number
  formats?: WeakMap<object, FitResult>
  footers?: WeakMap<object, string>
  receipts?: WeakMap<object, string>
  origLengths?: WeakMap<object, number>
  imageToText?: (data: string) => string | undefined
}

function textOf(parts: { type: string; text?: string }[]) {
  return parts.flatMap((p) => (p.type === 'text' ? [p.text ?? ''] : [])).join('\n')
}

function hasImagePart(parts: { type: string }[]) {
  return parts.some((p) => p.type === 'image')
}

function extractToolText(
  message: Extract<AgentMessage, { role: 'toolResult' }>,
  imageToText?: (data: string) => string | undefined,
) {
  const parts: string[] = []
  for (const part of message.content) {
    if (part.type === 'text') parts.push(part.text)
    else if (part.type === 'image' && imageToText) {
      const ocr = imageToText(part.data)
      if (ocr) parts.push(ocr)
    }
  }
  return parts.join('\n')
}

/** 工具结果在上下文中保留的应急兜底总字数；超出时批量压缩旧结果并重新冻结前缀。 */
export const TOOL_RESULT_BUDGET = 48000
/** 单轮工具结果允许占用的上下文窗口比例。 */
export const TURN_TOOL_TOKEN_SHARE = 0.45
const OLD_PREVIEW_TARGET_CHARS = 1800
const RUNWAY_CUSHION_CHARS = 2048

const autoOrigLengths = new WeakMap<WeakMap<object, AgentMessage>, WeakMap<object, number>>()
function resolveOrigLengths(projected: WeakMap<object, AgentMessage>, provided?: WeakMap<object, number>) {
  if (provided) return provided
  let map = autoOrigLengths.get(projected)
  if (!map) {
    map = new WeakMap<object, number>()
    autoOrigLengths.set(projected, map)
  }
  return map
}

export function resolveTurnToolBudgetChars(contextTokens = 128_000): number {
  return Math.max(TOOL_RESULT_BUDGET, Math.floor(contextTokens * TURN_TOOL_TOKEN_SHARE * 2.2))
}

function buildOmittedNotice(toolName: string, origLen: number, hasReceipt: boolean): string {
  return hasReceipt
    ? `[${toolName} 较早结果已移出上下文（原 ${origLen} 字），完整输出请按下方回执分页读取，不要重复执行写入操作。]`
    : `[${toolName} 较早结果已移出上下文（原 ${origLen} 字）。缺少依据时请说明，不要重复执行写入操作。]`
}

function makeToolMessage(message: AgentMessage, text: string, stripImages = false): AgentMessage {
  if (message.role !== 'toolResult') return message
  const images = stripImages ? [] : message.content.filter((part) => part.type === 'image')
  if (
    images.length === message.content.filter((part) => part.type === 'image').length &&
    text === textOf(message.content as { type: string; text?: string }[]) &&
    message.content.filter((part) => part.type === 'text').length <= 1
  ) {
    return message
  }
  return { ...message, content: [{ type: 'text', text }, ...images] }
}

/**
 * 批量跑道式卸载：当不可变首次投影真正耗尽预算时，基于已冻结的视图将旧长结果一次性压缩为
 * 受控首尾预览（结构化搜索优先用 FitResult，保留外部污点围栏、安全警告、图片块与服务端可信回执），
 * 为最新未读结果与后续多步腾出充足跑道，并将压缩后的基线写回 `projected` 以保持后续步骤前缀字节稳定。
 */
function batchCompactWithRunway(
  messages: AgentMessage[],
  projected: WeakMap<object, AgentMessage>,
  maxTurnChars: number,
  options: ToolProjectionOptions,
  origLengths: WeakMap<object, number>,
): AgentMessage[] {
  const stripImages = Boolean(options.imageToText)
  const rows = messages.flatMap((message, index) => {
    if (message.role !== 'toolResult') return []
    const cachedRaw = projected.get(message.content)
    const cached =
      cachedRaw && cachedRaw.role === 'toolResult' && (!stripImages || !hasImagePart(cachedRaw.content))
        ? cachedRaw
        : undefined
    const footer = options.footers?.get(message.content) ?? ''
    const receipt = options.receipts?.get(message.content) ?? ''
    const rawText = extractToolText(message, options.imageToText)
    const baseText = cached ? textOf(cached.content as { type: string; text?: string }[]) : rawText
    const normalized = baseText.trim() ? baseText : '（工具没有返回正文）'
    const recordedOrig = origLengths.get(message.content)
    const origLen = recordedOrig ?? (rawText.trim() ? rawText.length : normalized.length)
    if (recordedOrig === undefined) origLengths.set(message.content, origLen)
    const omitted = buildOmittedNotice(message.toolName, origLen, Boolean(receipt))
    const fencedMinimal = buildFencedOmitted(normalized, omitted, receipt)
    const bareMinimal = receipt ? `${omitted}\n${receipt}` : omitted
    const minimalText = fencedMinimal.length <= normalized.length ? fencedMinimal : normalized
    const floorText = normalized.length <= bareMinimal.length ? normalized : bareMinimal
    const hardFloor = floorText.length
    return [{ message, index, normalized, origLen, footer, receipt, omitted, minimalText, floorText, hardFloor }]
  })

  if (!rows.length) return [...messages]

  const hardFloorTotal = rows.reduce((sum, r) => sum + r.hardFloor + r.footer.length, 0)
  if (hardFloorTotal > maxTurnChars) {
    throw Error('工具结果过多，无法保留完整调用记录，请缩小本次任务范围。')
  }

  const out = [...messages]
  // Protect ALL contiguous trailing unread results (not yet frozen in `projected`, e.g. parallel page 3 + page 4)
  // whenever compacting the already-seen older prefix leaves enough room for every unread result intact.
  let protectedIdx = rows.length - 1
  let protectUnreadBatch = false
  let firstUnread = rows.length
  while (firstUnread > 0 && !projected.has(rows[firstUnread - 1]!.message.content)) firstUnread--
  if (firstUnread > 0 && firstUnread < rows.length - 1) {
    const unreadSum = rows.slice(firstUnread).reduce((s, r) => s + r.normalized.length + r.footer.length, 0)
    const oldHardFloor = rows.slice(0, firstUnread).reduce((s, r) => s + r.hardFloor + r.footer.length, 0)
    if (unreadSum + oldHardFloor <= maxTurnChars) {
      protectedIdx = firstUnread
      protectUnreadBatch = true
    }
  }
  if (protectedIdx === rows.length - 1 && rows[protectedIdx]!.normalized.length <= OLD_PREVIEW_TARGET_CHARS) {
    let trailingChars = 0
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 3); i--) {
      if (rows[i]!.normalized.length > OLD_PREVIEW_TARGET_CHARS) {
        if (trailingChars <= 2000) {
          const otherHardFloor = rows.reduce(
            (sum, r, idx) => (idx <= i ? sum + r.hardFloor + r.footer.length : sum),
            0,
          )
          if (trailingChars + otherHardFloor <= maxTurnChars) protectedIdx = i
        }
        break
      }
      trailingChars += rows[i]!.normalized.length + rows[i]!.footer.length
    }
  }
  const compactIndices = rows.map((_, i) => i).filter((i) => i < protectedIdx)
  const tailIndices = rows.map((_, i) => i).filter((i) => i > protectedIdx)
  const protectedRow = rows[protectedIdx]!

  const tailAssigned = new Map<number, string>(tailIndices.map((i) => [i, rows[i]!.normalized]))
  let tailUsed = tailIndices.reduce((s, i) => s + rows[i]!.normalized.length + rows[i]!.footer.length, 0)
  const oldFooters = compactIndices.reduce((s, i) => s + rows[i]!.footer.length, 0)
  const oldMinSum = compactIndices.reduce((s, i) => s + rows[i]!.minimalText.length + rows[i]!.footer.length, 0)
  const maxOldPool = Math.max(oldMinSum, Math.floor((maxTurnChars - tailUsed) * 0.42))
  const perOldTarget =
    compactIndices.length > 0
      ? Math.min(OLD_PREVIEW_TARGET_CHARS, Math.floor((maxOldPool - oldFooters) / compactIndices.length))
      : 0

  const oldAssigned = new Map<number, string>()
  let oldUsed = 0
  for (const idx of compactIndices) {
    const r = rows[idx]!
    const rFit = options.formats?.get(r.message.content)
    let nextText: string
    if (r.normalized.length <= Math.max(perOldTarget, r.minimalText.length)) {
      nextText = r.normalized
    } else if (rFit) {
      // Structured FitResult (ADR 162): keep full structured sources when they fit, else fall back to whole-batch omitted stub.
      const formatted = perOldTarget > 0 ? rFit(perOldTarget) : null
      nextText = formatted && formatted.length <= perOldTarget ? formatted : r.minimalText
    } else if (perOldTarget >= r.minimalText.length + 140) {
      nextText = truncateToolHeadTail(r.normalized, perOldTarget, r.omitted, r.receipt, undefined, r.origLen)
    } else {
      nextText = r.minimalText
    }
    oldAssigned.set(idx, nextText)
    oldUsed += nextText.length + r.footer.length
  }

  const shrinkOldToMinimal = () => {
    for (const idx of compactIndices) {
      const r = rows[idx]!
      const cur = oldAssigned.get(idx)!
      if (cur.length <= r.minimalText.length) continue
      oldUsed -= cur.length - r.minimalText.length
      oldAssigned.set(idx, r.minimalText)
    }
  }

  const shrinkOldUntilFits = (neededProtected: number) => {
    if (oldUsed + tailUsed + neededProtected + protectedRow.footer.length <= maxTurnChars) return
    const order = [...compactIndices].sort((a, b) => oldAssigned.get(b)!.length - oldAssigned.get(a)!.length)
    for (const idx of order) {
      if (oldUsed + tailUsed + neededProtected + protectedRow.footer.length <= maxTurnChars) break
      const r = rows[idx]!
      const cur = oldAssigned.get(idx)!
      if (cur.length <= r.minimalText.length) continue
      oldUsed -= cur.length - r.minimalText.length
      oldAssigned.set(idx, r.minimalText)
    }
    if (oldUsed + tailUsed + neededProtected + protectedRow.footer.length <= maxTurnChars) return
    for (const idx of order) {
      if (oldUsed + tailUsed + neededProtected + protectedRow.footer.length <= maxTurnChars) break
      const r = rows[idx]!
      const cur = oldAssigned.get(idx)!
      if (cur.length <= r.floorText.length) continue
      oldUsed -= cur.length - r.floorText.length
      oldAssigned.set(idx, r.floorText)
    }
  }

  shrinkOldUntilFits(protectedRow.minimalText.length)
  if (oldUsed + tailUsed + protectedRow.minimalText.length + protectedRow.footer.length > maxTurnChars) {
    shrinkOldUntilFits(protectedRow.hardFloor)
  }

  let protectedLimit = Math.max(protectedRow.hardFloor, maxTurnChars - oldUsed - tailUsed - protectedRow.footer.length)
  let protectedBase = protectedRow.normalized
  const protectedFit = options.formats?.get(protectedRow.message.content)
  if (
    protectedBase.length > protectedLimit &&
    (protectUnreadBatch || protectedRow.message.toolName === 'session_search')
  ) {
    shrinkOldUntilFits(protectedBase.length)
    protectedLimit = Math.max(protectedRow.hardFloor, maxTurnChars - oldUsed - tailUsed - protectedRow.footer.length)
  } else if (protectedFit && protectedBase.length > protectedLimit) {
    shrinkOldToMinimal()
    protectedLimit = Math.max(protectedRow.hardFloor, maxTurnChars - oldUsed - tailUsed - protectedRow.footer.length)
  }
  if (protectedBase.length > protectedLimit) {
    const cushion = protectedIdx < rows.length - 1 ? RUNWAY_CUSHION_CHARS : 0
    if (protectedFit) {
      let formatted: string | null = null
      if (cushion > 0 && protectedLimit - cushion > protectedRow.minimalText.length) {
        const cushioned = protectedFit(protectedLimit - cushion)
        if (cushioned && cushioned.length <= protectedLimit - cushion) formatted = cushioned
      }
      if (!formatted) {
        const direct = protectedFit(protectedLimit)
        if (direct && direct.length <= protectedLimit) formatted = direct
      }
      if (!formatted) {
        shrinkOldUntilFits(maxTurnChars)
        protectedLimit = Math.max(protectedRow.hardFloor, maxTurnChars - oldUsed - tailUsed - protectedRow.footer.length)
        const retried = protectedFit(protectedLimit)
        if (retried && retried.length <= protectedLimit) formatted = retried
      }
      protectedBase =
        formatted ??
        (protectedRow.minimalText.length <= protectedLimit ? protectedRow.minimalText : protectedRow.floorText)
    } else {
      const target = cushion > 0 && protectedLimit > 6000 ? protectedLimit - cushion : protectedLimit
      protectedBase = truncateToolHeadTail(
        protectedBase,
        target,
        protectedRow.omitted,
        protectedRow.receipt,
        '首次投影已压缩',
        protectedRow.origLen,
      )
    }
  }

  // Final hard-cap invariant pass: guaranteed to converge <= maxTurnChars because hardFloorTotal <= maxTurnChars.
  const totalUsed = () => oldUsed + tailUsed + protectedBase.length + protectedRow.footer.length
  if (totalUsed() > maxTurnChars) shrinkOldUntilFits(protectedBase.length)
  if (totalUsed() > maxTurnChars && protectedBase.length > protectedRow.minimalText.length) {
    protectedBase = protectedRow.minimalText
  }
  if (totalUsed() > maxTurnChars && protectedBase.length > protectedRow.floorText.length) {
    protectedBase = protectedRow.floorText
  }
  if (totalUsed() > maxTurnChars && tailIndices.length) {
    const tailOrder = [...tailIndices].sort((a, b) => tailAssigned.get(b)!.length - tailAssigned.get(a)!.length)
    for (const idx of tailOrder) {
      if (totalUsed() <= maxTurnChars) break
      const r = rows[idx]!
      const cur = tailAssigned.get(idx)!
      if (cur.length <= r.minimalText.length) continue
      tailUsed -= cur.length - r.minimalText.length
      tailAssigned.set(idx, r.minimalText)
    }
    for (const idx of tailOrder) {
      if (totalUsed() <= maxTurnChars) break
      const r = rows[idx]!
      const cur = tailAssigned.get(idx)!
      if (cur.length <= r.floorText.length) continue
      tailUsed -= cur.length - r.floorText.length
      tailAssigned.set(idx, r.floorText)
    }
  }

  for (const idx of compactIndices) {
    const r = rows[idx]!
    const finalBase = oldAssigned.get(idx)!
    const baseFrozen = makeToolMessage(r.message, finalBase, stripImages)
    projected.set(r.message.content, baseFrozen)
    out[r.index] = r.footer ? makeToolMessage(r.message, finalBase + r.footer, stripImages) : baseFrozen
  }

  for (const idx of tailIndices) {
    const r = rows[idx]!
    const finalBase = tailAssigned.get(idx)!
    const baseFrozen = makeToolMessage(r.message, finalBase, stripImages)
    projected.set(r.message.content, baseFrozen)
    out[r.index] = r.footer ? makeToolMessage(r.message, finalBase + r.footer, stripImages) : baseFrozen
  }

  const protectedFrozen = makeToolMessage(protectedRow.message, protectedBase, stripImages)
  projected.set(protectedRow.message.content, protectedFrozen)
  out[protectedRow.index] = protectedRow.footer
    ? makeToolMessage(protectedRow.message, protectedBase + protectedRow.footer, stripImages)
    : protectedFrozen

  return out
}

/**
 * T2 不可变首次投影 + 跑道式批量卸载：
 * - 每条新到达的 toolResult 在首次进入上下文时根据当前剩余预算做一次投影并暂存，整批通过后再冻结写入 `projected`；
 * - 已冻结的早期 toolResult 在后续步骤绝不原地改写，保持轮内 Prompt Cache 前缀字节级稳定；
 * - 仅当剩余预算不足以容纳新结果或总字数超限时，基于此前真正冻结的视图执行一次批量跑道式压缩并重新冻结；
 * - 保留结构化 FitResult 完整性（ADR 162）、图片块、外部污点围栏与服务端可信回执（spillover / result_ref）。
 */
export function applyImmutableToolProjection(
  messages: AgentMessage[],
  projected: WeakMap<object, AgentMessage>,
  options: ToolProjectionOptions = {},
): AgentMessage[] {
  const maxTurnChars = options.maxTurnChars ?? resolveTurnToolBudgetChars()
  const origLengths = resolveOrigLengths(projected, options.origLengths)
  const stripImages = Boolean(options.imageToText)
  const out = [...messages]
  const pendingCommits: Array<[object, AgentMessage]> = []
  let usedChars = 0

  for (let i = 0; i < out.length; i++) {
    const message = out[i]!
    if (message.role !== 'toolResult') continue
    const cachedRaw = projected.get(message.content)
    const cached =
      cachedRaw && cachedRaw.role === 'toolResult' && (!stripImages || !hasImagePart(cachedRaw.content))
        ? cachedRaw
        : undefined
    const footer = options.footers?.get(message.content) ?? ''
    if (cached && !footer) {
      out[i] = cached
      usedChars += textOf(cached.content as { type: string; text?: string }[]).length
      if (usedChars > maxTurnChars) {
        return batchCompactWithRunway(messages, projected, maxTurnChars, options, origLengths)
      }
      continue
    }
    const receipt = options.receipts?.get(message.content) ?? ''
    const rawText = extractToolText(message, options.imageToText)
    const baseText = cached ? textOf(cached.content as { type: string; text?: string }[]) : rawText
    const normalized = baseText.trim() ? baseText : '（工具没有返回正文）'
    const recordedOrig = origLengths.get(message.content)
    const origLen = recordedOrig ?? (rawText.trim() ? rawText.length : normalized.length)
    if (recordedOrig === undefined) origLengths.set(message.content, origLen)

    const remaining = maxTurnChars - usedChars - footer.length
    if (remaining < 0) {
      return batchCompactWithRunway(messages, projected, maxTurnChars, options, origLengths)
    }
    if (normalized.length <= remaining) {
      const baseFrozen = cached ?? makeToolMessage(message, normalized, stripImages)
      if (!cached) pendingCommits.push([message.content, baseFrozen])
      out[i] = footer ? makeToolMessage(message, normalized + footer, stripImages) : baseFrozen
      usedChars += normalized.length + footer.length
      continue
    }
    const minRoom = Math.max(240, receipt ? receipt.length + 140 : 240)
    const fit = options.formats?.get(message.content)
    // Never silently head/tail-clip a paginated session_search window whose offset= cursor would skip unread bytes
    // while already-read older results are hogging > OLD_PREVIEW_TARGET_CHARS of the runway.
    if (cached || remaining < minRoom || (!fit && message.toolName === 'session_search' && usedChars > OLD_PREVIEW_TARGET_CHARS)) {
      return batchCompactWithRunway(messages, projected, maxTurnChars, options, origLengths)
    }
    const omitted = buildOmittedNotice(message.toolName, origLen, Boolean(receipt))
    const formatted = fit ? fit(remaining) : null
    if (fit && (!formatted || formatted.length > remaining) && usedChars > 0) {
      return batchCompactWithRunway(messages, projected, maxTurnChars, options, origLengths)
    }
    let finalText: string
    if (fit) {
      if (formatted && formatted.length <= remaining) {
        finalText = formatted
      } else {
        const minimal = buildFencedOmitted(normalized, omitted, receipt)
        finalText = minimal.length <= remaining ? minimal : omitted
      }
    } else {
      finalText = truncateToolHeadTail(normalized, remaining, omitted, receipt, '首次投影已压缩', origLen)
    }
    const baseFrozen = makeToolMessage(message, finalText, stripImages)
    pendingCommits.push([message.content, baseFrozen])
    out[i] = footer ? makeToolMessage(message, finalText + footer, stripImages) : baseFrozen
    usedChars += finalText.length + footer.length
  }

  for (const [key, value] of pendingCommits) projected.set(key, value)
  return out
}

/**
 * 恢复首包预算守卫：优先保持冻结前缀（index < frozenCount）字节不变以保住 frozenPrefixHash，
 * 仅在追加的恢复回执/取消回执导致总字数突破 maxTurnChars 时对追加段裁剪；若冻结前缀本身已无足够余量则回退到批压。
 */
export function enforceResumeFirstPacketBudget(
  messages: AgentMessage[],
  frozenCount: number,
  projected: WeakMap<object, AgentMessage>,
  options: ToolProjectionOptions = {},
): AgentMessage[] {
  const maxTurnChars = options.maxTurnChars ?? resolveTurnToolBudgetChars()
  const origLengths = resolveOrigLengths(projected, options.origLengths)
  const stripImages = Boolean(options.imageToText)
  let totalToolChars = 0
  let frozenToolChars = 0
  let hasDowngradableImage = false
  const appended: Array<{ index: number; message: Extract<AgentMessage, { role: 'toolResult' }>; text: string; omitted: string }> = []

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role !== 'toolResult') continue
    if (stripImages && hasImagePart(m.content)) hasDowngradableImage = true
    const text = extractToolText(m, options.imageToText)
    totalToolChars += text.length
    if (i < frozenCount) {
      frozenToolChars += text.length
    } else {
      const normalized = text.trim() ? text : '（工具没有返回正文）'
      appended.push({
        index: i,
        message: m,
        text: normalized,
        omitted: buildOmittedNotice(m.toolName, normalized.length, false),
      })
    }
  }

  if (!hasDowngradableImage && totalToolChars <= maxTurnChars) return messages
  if (hasDowngradableImage) {
    return applyImmutableToolProjection(messages, projected, options)
  }

  const appendedHardFloor = appended.reduce((s, r) => s + Math.min(r.text.length, r.omitted.length), 0)
  if (frozenToolChars + appendedHardFloor > maxTurnChars) {
    return batchCompactWithRunway(messages, projected, maxTurnChars, options, origLengths)
  }

  const out = [...messages]
  let remaining = maxTurnChars - frozenToolChars
  for (let k = 0; k < appended.length; k++) {
    const row = appended[k]!
    const restFloor = appended
      .slice(k + 1)
      .reduce((s, r) => s + Math.min(r.text.length, r.omitted.length), 0)
    const allowance = Math.max(Math.min(row.text.length, row.omitted.length), remaining - restFloor)
    const nextText =
      row.text.length <= allowance
        ? row.text
        : truncateToolHeadTail(row.text, allowance, row.omitted, '', '恢复回执已压缩')
    const projectedMsg = makeToolMessage(row.message, nextText, stripImages)
    projected.set(row.message.content, projectedMsg)
    out[row.index] = projectedMsg
    remaining -= nextText.length
  }
  return out
}

/** 先预留工具结果占位，再按从新到旧的顺序分配正文额度。 */
export function clearOldToolResults(
  messages: AgentMessage[],
  budget = TOOL_RESULT_BUDGET,
  formats?: WeakMap<object, FitResult>,
  footers?: WeakMap<object, string>,
): AgentMessage[] {
  const results = messages.flatMap((message, index) => {
    if (message.role !== 'toolResult') return []
    const body = message.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
    const text = body.trim() ? body : '（工具没有返回正文）'
    const omitted = `[${message.toolName} 结果已移出上下文（原 ${text.length} 字）。缺少依据时请说明，不要重复执行写入操作。]`
    const footer = footers?.get(message.content) ?? ''
    return [{ message, index, text, omitted, footer, reserved: Math.min(text.length, omitted.length) }]
  })
  const out = [...messages]
  let free = budget - results.reduce((sum, row) => sum + row.reserved + row.footer.length, 0)
  if (free < 0) throw Error('工具结果过多，无法保留完整调用记录，请缩小本次任务范围。')
  let hasLongResult = false
  for (const row of results.reverse()) {
    const limit = free + row.reserved
    let text = row.text
    if (text.length > limit) {
      const fit = formats?.get(row.message.content)
      if (hasLongResult) text = row.omitted
      else if (fit) {
        const formatted = fit(limit)
        text = formatted && formatted.length <= limit ? formatted : row.omitted
      } else text = truncateToolText(text, limit, row.omitted)
    }
    if (text.length > row.reserved) hasLongResult = true
    free = limit - text.length
    if (row.footer || text !== textOf(row.message.content)) {
      const images = row.message.content.filter((part) => part.type === 'image')
      out[row.index] = { ...row.message, content: [{ type: 'text', text: text + row.footer }, ...images] }
    }
  }
  return out
}

export function hasMessageImage(messages: readonly AgentMessage[]): boolean {
  return messages.some(
    (m) =>
      (m.role === 'user' || m.role === 'toolResult') &&
      Array.isArray(m.content) &&
      m.content.some((part) => part.type === 'image'),
  )
}

export async function ensureImagesRecognized(
  messages: readonly AgentMessage[],
  recognized: Map<string, string>,
  recognize: (part: ImageContent) => Promise<string>,
  signal: AbortSignal,
): Promise<void> {
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'toolResult') continue
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type !== 'image') continue
      signal.throwIfAborted()
      if (!recognized.has(part.data)) {
        const text = await recognize(part)
        signal.throwIfAborted()
        recognized.set(part.data, fenceExternal('ocr', `[图片本地识字回退]\n${text}`))
      }
    }
  }
}

export function downgradeUserImages(messages: readonly AgentMessage[], recognized: Map<string, string>): AgentMessage[] {
  return messages.map((message) => {
    if (message.role !== 'user' || typeof message.content === 'string') return message
    if (!message.content.some((p) => p.type === 'image')) return message
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'image' ? { type: 'text' as const, text: recognized.get(part.data) ?? '' } : part,
      ),
    }
  })
}

export function seedResumeProjection(
  frozenMessages: readonly AgentMessage[],
  frozenToolMeta: Record<string, FrozenToolMeta> | undefined,
  projected: WeakMap<object, AgentMessage>,
  maps: {
    receipts: WeakMap<object, string>
    footers: WeakMap<object, string>
    origLengths: WeakMap<object, number>
  },
): void {
  for (const m of frozenMessages) {
    if (m.role !== 'toolResult') continue
    const meta = frozenToolMeta?.[m.toolCallId]
    if (meta?.receipt) maps.receipts.set(m.content, meta.receipt)
    if (meta?.origLen !== undefined) maps.origLengths.set(m.content, meta.origLen)
    if (meta?.footer) {
      maps.footers.set(m.content, meta.footer)
      const fullText = m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
      const baseText = fullText.endsWith(meta.footer) ? fullText.slice(0, fullText.length - meta.footer.length) : fullText
      const images = m.content.filter((part) => part.type === 'image')
      projected.set(m.content, { ...m, content: [{ type: 'text', text: baseText }, ...images] })
    } else {
      projected.set(m.content, m)
    }
  }
}

export function collectFrozenToolMeta(
  messages: readonly AgentMessage[],
  maps: {
    receipts: WeakMap<object, string>
    footers: WeakMap<object, string>
    origLengths: WeakMap<object, number>
  },
): Record<string, FrozenToolMeta> | undefined {
  const meta: Record<string, FrozenToolMeta> = {}
  for (const m of messages) {
    if (m.role !== 'toolResult') continue
    const receipt = maps.receipts.get(m.content)
    const footer = maps.footers.get(m.content)
    const origLen = maps.origLengths.get(m.content)
    if (receipt || footer || origLen !== undefined) {
      meta[m.toolCallId] = {
        ...(receipt ? { receipt } : {}),
        ...(footer ? { footer } : {}),
        ...(origLen !== undefined ? { origLen } : {}),
      }
    }
  }
  return Object.keys(meta).length ? meta : undefined
}
