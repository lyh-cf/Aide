import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { MAIN_TOPIC_ID, shortDateTime, type ResolveDeferredCall } from '@aide/contracts'
import { freezeImages, restoreImages, type CapturedDefer, type ConverseTool } from '../../adapters/pi/index.js'
import { assertSafeModelText, containsSecret, isSecretFailure, redactSecrets } from '../../inference-guard.js'
import { fenceExternal } from '../../untrusted-content.js'
import { isExternalTool } from './tool-loop-guard.js'
import {
  BACKGROUND_DEFER_TTL_MS,
  blobs,
  confirmationCode,
  event,
  finishInTx,
  waitForId,
  type Wait,
} from '../deferred/index.js'
import { safeSessionText } from '../session-log/index.js'
import type { ChatRuntime } from './runtime.js'
import type { DeferredCommand, TurnTaint } from './taint-lock.js'

const json = JSON.stringify
const changed = '操作目标已变化，未执行。'
const rejected = '用户已拒绝该操作。请不要重试，直接基于已有信息完成剩余任务。'

const MAX_EFFECT_RESULT_BYTES = 48_000

function trimToUtf8Bytes(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw
  let end = Math.min(raw.length, maxBytes)
  while (end > 0 && Buffer.byteLength(raw.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9)
  }
  return raw.slice(0, end).replace(/[\uD800-\uDBFF]$/, '') + '\n...[输出过长已截断]'
}

export async function executeApprovedTool(
  runtime: ChatRuntime,
  command: Extract<DeferredCommand, { name: 'tool_approval' }>,
  tools: readonly ConverseTool[],
  lock: TurnTaint,
  signal: AbortSignal,
): Promise<{ text: string; applied: boolean }> {
  const target = tools.find((t) => t.name === command.toolName)
  if (!target) return { text: changed, applied: false }
  const secrets = runtime.forbiddenSecrets()
  const external = isExternalTool(command.toolName) || Boolean(target.externalComm)
  if (external) lock.mark(command.toolName)
  let raw: string
  try {
    const res = await target.execute(command.args, signal)
    raw = typeof res === 'string' ? res : typeof res === 'function' ? (res(8000) ?? '已执行。') : res.text
  } catch (err) {
    if (signal.aborted) throw err
    if (isSecretFailure(err)) {
      return { text: '工具输出触发凭据安全拦截，已中止返回。', applied: false }
    }
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), secrets).slice(0, 1000)
    return { text: `工具执行失败：${msg || '未知错误'}`, applied: false }
  }
  if (containsSecret(raw, secrets)) {
    return { text: '工具输出包含敏感凭据，已安全拦截。', applied: false }
  }
  const alreadyFenced = /<(?:untrusted_web_content|external_untrusted)\b/i.test(raw)
  const fenced = external && !alreadyFenced ? fenceExternal(command.toolName, raw) : raw
  return { text: trimToUtf8Bytes(fenced, MAX_EFFECT_RESULT_BYTES), applied: fenced !== changed }
}

export type BackgroundDeferContext = {
  ownerKind: 'task_run' | 'timer'
  runId: string
  topic: number
  taskRunId?: string
  delegationId?: string
  timerId?: string
  title: string
  memoryDisabled: boolean
  actionLink: string | null
  meta: Record<string, unknown>
  memoryRevisions?: { id: string; contentRevision: number; status?: string }[]
  renderedMemoryIds?: string[]
}

export function suspendBackgroundDeferred(
  runtime: ChatRuntime,
  capture: CapturedDefer,
  ctx: BackgroundDeferContext,
  lock: TurnTaint,
  previous?: Wait,
): string {
  const { db, chatClock: clock, model, options } = runtime
  const cache = blobs(options.home ?? dirname(db.name))
  const { defer, frozenMessages, frozenSystem, frozenTools, cancelledSiblings, sessionId, ...loop } = capture
  const config = model.connection()
  if (!config) throw Error('模型配置不可用')
  const id = randomUUID()
  const now = clock()
  const expiresAt = now + BACKGROUND_DEFER_TTL_MS
  const messages = freezeImages(frozenMessages, cache.write)
  const hash = capture.frozenPrefixHash!
  const state = {
    ...loop,
    repetitions: [...lock.repetitions],
    approvedCanonicalKeys: [...lock.approvedCanonicalKeys],
    rejectedCanonicalKeys: [...lock.rejectedCanonicalKeys],
    timerEffectIndex: lock.timerEffectIndex,
    savedMemoryKeys: [...lock.savedMemoryKeys],
    sources: [...lock.sources],
    historyTainted: lock.historyTainted,
    externalHistoryTainted: lock.externalHistoryTainted,
    clarification: lock.clarification,
  }
  const binding = { base: config.base, model: config.model, adapterVersion: 'pi-v3', sessionId }
  const priorSources = previous && lock.resumeFrom ? JSON.parse(previous.sources_json) as {
    memoryRevisions?: { id: string; contentRevision: number; status?: string }[]
    renderedMemoryIds?: string[]
  } : undefined
  const priorRevs = priorSources?.memoryRevisions ?? []
  const incomingRevs = ctx.memoryRevisions ?? []
  const mergedMemoryRevisions = [
    ...priorRevs,
    ...incomingRevs.filter((item) => !priorRevs.some((old) => old.id === item.id)),
  ]
  const mergedRenderedIds = [...new Set([...(priorSources?.renderedMemoryIds ?? []), ...(ctx.renderedMemoryIds ?? [])])]
  const sourcesPayload = {
    backgroundMeta: ctx.meta,
    memoryIds: mergedMemoryRevisions.map((r) => r.id),
    renderedMemoryIds: mergedRenderedIds,
    memoryRevisions: mergedMemoryRevisions,
  }
  assertSafeModelText(
    json([frozenSystem, frozenTools, JSON.parse(messages), defer, state, binding, sourcesPayload]),
    runtime.forbiddenSecrets(),
  )
  let broadcastSent = false
  db.transaction(() => {
    if (previous) finishInTx(db, previous, now)
    const code = confirmationCode(db)
    db.prepare(`INSERT INTO deferred_calls(id,topic,run_id,owner_kind,turn_id,task_run_id,delegation_id,timer_id,
      generation,round,ordinal,kind,tool_call_id,tool_name,canonical_key,command_json,summary,ui_payload_json,
      frozen_system,frozen_tools_json,frozen_messages_json,cancelled_siblings_json,loop_state_json,model_binding_json,
      sources_json,frozen_prefix_hash,status,tainted,memory_disabled,channel_origin_json,confirm_code,expires_at,created_at)
      VALUES(?,?,?,?,NULL,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,NULL,?,?,?)`).run(
      id,
      ctx.topic,
      ctx.runId,
      ctx.ownerKind,
      ctx.taskRunId ?? null,
      ctx.delegationId ?? null,
      ctx.timerId ?? null,
      loop.round,
      loop.ordinal,
      defer.kind,
      loop.toolCallId,
      loop.toolName,
      defer.canonicalKey,
      json(defer.command),
      defer.summary,
      json(defer.uiPayload),
      frozenSystem,
      json(frozenTools),
      messages,
      json(cancelledSiblings),
      json(state),
      json(binding),
      json(sourcesPayload),
      hash,
      Number(lock.isPrivilegedLocked()),
      Number(ctx.memoryDisabled),
      code,
      expiresAt,
      now,
    )
    if (!db.prepare("UPDATE runs SET state='deferred',frozen_prefix_hash=? WHERE id=? AND state='running'").run(hash, ctx.runId).changes)
      throw Error('后台挂起运行失败')
    if (ctx.ownerKind === 'task_run') {
      if (!db.prepare("UPDATE task_runs SET state='deferred' WHERE id=? AND state='running'").run(ctx.taskRunId).changes)
        throw Error('后台委托挂起状态未提交')
    } else {
      if (!db.prepare("UPDATE timers SET status='deferred' WHERE id=? AND status='running'").run(ctx.timerId).changes)
        throw Error('跟进挂起状态未提交')
    }
    const inserted = waitForId(db, id)
    if (!inserted) throw Error('后台待确认记录校验失败')
    event(db, inserted, 'deferred_wait', {
      ownerKind: ctx.ownerKind,
      kind: defer.kind,
      toolName: loop.toolName,
      summary: defer.summary,
      frozenPrefixHash: hash,
      expiresAt,
    }, now)
    options.notify?.({
      topic: ctx.topic,
      memoryDisabled: ctx.memoryDisabled,
      kind: 'deferred',
      title: ctx.memoryDisabled ? '无痕后台任务需要确认' : `后台需要确认：${ctx.title}`,
      body: ctx.memoryDisabled ? '请打开工作台查看并确认' : defer.summary,
      dedupeKey: 'defer_prompt:' + id,
      action: ctx.actionLink,
      onTime: true,
    })
    if (!ctx.memoryDisabled && ctx.topic === MAIN_TOPIC_ID && runtime.inbox?.enqueueBroadcastInTx) {
      const prompt = `[后台需要确认 #${code}] ${ctx.title}\n${defer.summary}\n${json(defer.uiPayload)}\n回复「同意 ${code}」或「拒绝 ${code}」（24 小时后自动取消）`
      broadcastSent = runtime.inbox.enqueueBroadcastInTx('defer_prompt:' + id, prompt, true, {
        kind: 'deferred',
        plainText: true,
      })
    }
  }).immediate()
  if (broadcastSent) runtime.inbox?.wakeOutbox?.()
  return id
}

function applyBackgroundCommand(
  runtime: ChatRuntime,
  command: DeferredCommand,
  row: Wait,
): string {
  const { db, chatClock: clock, memory } = runtime
  const now = clock()
  switch (command.name) {
    case 'remember': {
      if (!memory) return changed
      const liveTargets = memory.previewSupersession(command.input)
      if (json(liveTargets) !== json(command.targets)) return changed
      if (liveTargets.length > 0 && !Array.isArray(command.targetRevisions)) return changed
      if (
        Array.isArray(command.targetRevisions) &&
        json(memory.snapshotMemoryRevisions(liveTargets.map(m => m.id))) !== json(command.targetRevisions)
      ) return changed
      const targetIds = new Set(liveTargets.map(m => m.id))
      const isGlobalCore = (command.input.scope ?? 'global') === 'global' && (command.input.tier ?? 'core') === 'core'
      if (
        isGlobalCore &&
        (!Array.isArray(command.safetyConflicts) ||
          json(memory.findSafetyConflicts(command.input.text, { excludeIds: targetIds, topicKey: command.input.topicKey ?? null })) !==
            json(command.safetyConflicts))
      ) return changed
      const result = memory.consider(command.input, { approvalId: row.id })
      return result.status === 'stored' ? '已记住。' : result.reason || changed
    }
    case 'set_followup_timer': {
      const depth = command.chainDepth ?? 1
      if (depth > 3 || command.fireAt <= now) return changed
      const originRunId = command.originRunId ?? row.run_id
      const existing = db.prepare<[string, number], { id: string; title: string; fire_at: number; timezone: string }>(
        "SELECT id,title,fire_at,timezone FROM timers WHERE origin_run_id=? AND effect_index=? AND status!='cancelled'",
      ).get(originRunId, command.index)
      if (existing) {
        return `已登记跟进「${existing.title}」，${shortDateTime(existing.fire_at, existing.timezone)}（${existing.timezone}），id=${existing.id}。`
      }
      if (
        db.prepare("SELECT 1 FROM timers WHERE origin_run_id=? AND status!='cancelled' LIMIT 1 OFFSET 1").get(originRunId) ||
        db.prepare("SELECT 1 FROM timers WHERE status IN ('pending','running','deferred','retry') LIMIT 1 OFFSET 19").get()
      ) return changed
      const originKind = command.originKind ?? (row.owner_kind === 'task_run' ? 'delegation' : 'timer')
      const originDelegationId = command.originDelegationId ?? row.delegation_id
      const parentTimerId = command.parentTimerId ?? row.timer_id
      const id = randomUUID()
      const inserted = db.prepare(`INSERT INTO timers(id,topic,origin_kind,origin_turn_id,origin_delegation_id,parent_timer_id,
        root_origin_id,origin_run_id,chain_depth,origin_generation,effect_index,title,prompt,mode,
        fire_at,timezone,tainted,memory_disabled,on_time,created_at)
        VALUES(?,?,?,NULL,?,?,?,?,?,0,?,?,?,?,?,?,1,?,?,?)`)
        .run(
          id, row.topic, originKind, originDelegationId ?? null, parentTimerId ?? null,
          command.rootOriginId ?? null, originRunId, depth, command.index,
          command.title, command.prompt, command.mode, command.fireAt, command.timezone,
          row.memory_disabled, Number(command.mode === 'remind'), now,
        )
      if (inserted.changes !== 1) throw Error('跟进登记未提交')
      return `已登记第 ${depth} 跳跟进「${command.title}」，${shortDateTime(command.fireAt, command.timezone)}（${command.timezone}），id=${id}。`
    }
    case 'cancel_timer': {
      if (json(db.prepare('SELECT * FROM timers WHERE id=?').get(command.id)) !== json(command.target)) return changed
      const updated = db.prepare("UPDATE timers SET status='cancelled',finished_at=? WHERE id=? AND status IN ('pending','running','deferred','retry')")
        .run(now, command.id)
      return updated.changes === 1 ? '已取消跟进。' : changed
    }
    default:
      return changed
  }
}

export async function resumeBackgroundDeferred(
  runtime: ChatRuntime,
  row: Wait,
  lock: TurnTaint,
  tools: readonly ConverseTool[],
  signal: AbortSignal,
): Promise<{ meta: Record<string, unknown>; applied: boolean }> {
  const { db, chatClock: clock, model, memory, options } = runtime
  const cache = blobs(options.home ?? dirname(db.name))
  const state = JSON.parse(row.loop_state_json)
  lock.priorLoop = state
  lock.repetitions = new Map(state.repetitions)
  lock.savedMemoryKeys = new Set(state.savedMemoryKeys)
  lock.approvedCanonicalKeys = new Set(state.approvedCanonicalKeys ?? [])
  lock.rejectedCanonicalKeys = new Set(state.rejectedCanonicalKeys)
  lock.timerEffectIndex = state.timerEffectIndex
  lock.clarification = Boolean(state.clarification)
  lock.historyTainted ||= Boolean(state.historyTainted)
  lock.externalHistoryTainted ||= Boolean(state.externalHistoryTainted ?? state.historyTainted)
  for (const source of state.sources) lock.mark(source)

  const command: DeferredCommand = JSON.parse(row.command_json)
  const approved = row.status === 'approved'
  if (approved && command.name === 'tool_approval') lock.approvedCanonicalKeys.add(row.canonical_key)
  if (!approved) lock.rejectedCanonicalKeys.add(row.canonical_key)
  if (approved && !row.effect_result_json && command.name === 'remember')
    await memory?.prepareTextEmbedding(command.input.text, command.input.triggers)
  signal.throwIfAborted()

  const existing = waitForId(db, row.id)
  if (!existing || existing.claim_attempt !== row.claim_attempt || existing.status !== row.status)
    throw Error('后台恢复已过期')

  let receipt: { text: string; applied: boolean }
  if (existing.effect_result_json) {
    receipt = JSON.parse(existing.effect_result_json)
  } else if (approved && command.name === 'tool_approval') {
    assertSafeModelText(row.command_json, runtime.forbiddenSecrets())
    receipt = await executeApprovedTool(runtime, command, tools, lock, signal)
    db.transaction(() => {
      const live = waitForId(db, row.id)
      if (!live || live.claim_attempt !== row.claim_attempt || live.status !== row.status) throw Error('后台恢复已过期')
      if (!live.effect_result_json) {
        if (!db.prepare('UPDATE deferred_calls SET effect_result_json=? WHERE id=? AND claim_attempt=? AND effect_result_json IS NULL')
          .run(json(receipt), row.id, row.claim_attempt).changes) throw Error('后台恢复回执冲突')
      } else {
        receipt = JSON.parse(live.effect_result_json)
      }
    }).immediate()
  } else {
    receipt = db.transaction(() => {
      const live = waitForId(db, row.id)
      if (!live || live.claim_attempt !== row.claim_attempt || live.status !== row.status) throw Error('后台恢复已过期')
      if (live.effect_result_json) return JSON.parse(live.effect_result_json)
      if (approved) assertSafeModelText(row.command_json, runtime.forbiddenSecrets())
      const text = !approved
        ? rejected
        : row.kind === 'browser_takeover'
          ? '原浏览会话已关闭，请重新打开页面继续。'
          : applyBackgroundCommand(runtime, command, row)
      const next = { text, applied: approved && text !== changed && (command.name !== 'remember' || text === '已记住。') }
      if (!db.prepare('UPDATE deferred_calls SET effect_result_json=? WHERE id=? AND claim_attempt=? AND effect_result_json IS NULL')
        .run(json(next), row.id, row.claim_attempt).changes) throw Error('后台恢复回执冲突')
      return next
    }).immediate()
  }

  if (receipt.applied && command.name === 'remember') {
    const input = command.input
    lock.savedMemoryKeys.add(json([input.scope, input.text, input.topicKey]))
  }
  if (receipt.applied && command.name === 'set_followup_timer') lock.timerEffectIndex++

  if (!db.prepare(`SELECT 1 FROM session_events WHERE run_id=? AND kind='tool_result' AND payload_json->>'deferredId'=?`).get(row.run_id, row.id)) {
    event(db, row, 'tool_result', {
      round: state.round,
      ordinal: row.ordinal,
      toolCallId: row.tool_call_id,
      toolName: row.tool_name,
      text: safeSessionText(receipt.text, runtime.forbiddenSecrets()),
      isError: !receipt.applied,
    }, clock())
  }

  const binding = JSON.parse(row.model_binding_json)
  const config = model.connection()!
  const sources = JSON.parse(row.sources_json) as {
    invalidated?: boolean
    backgroundMeta?: Record<string, unknown>
    memoryIds?: string[]
    renderedMemoryIds?: string[]
    memoryRevisions?: { id: string; contentRevision: number; status?: string }[]
  }
  const now = clock()
  const ownSuperseded = new Set(
    command.name === 'remember' && receipt.applied
      ? (command.targets as { id?: string }[]).flatMap((t) => (typeof t.id === 'string' ? [t.id] : []))
      : [],
  )
  const memoryIds = Array.isArray(sources.memoryIds) ? sources.memoryIds : []
  const renderedIds = Array.isArray(sources.renderedMemoryIds) ? sources.renderedMemoryIds : []
  const renderedSet = new Set(renderedIds)
  const scope = row.owner_kind === 'task_run' && row.delegation_id
    ? { delegation: row.delegation_id, at: now }
    : { at: now }
  const visible = memoryIds.length && memory ? memory.visibleByIds(memoryIds, scope) : []
  const visibleHistory = memoryIds.length && memory ? memory.visibleByIds(memoryIds, { ...scope, includeHistory: true }) : []
  const softSupersededIds: string[] = []
  const revokedEvidence = memoryIds.some((id) => {
    if (ownSuperseded.has(id) && db.prepare("SELECT 1 FROM memories WHERE id=? AND status='superseded'").get(id)) return false
    const expected = sources.memoryRevisions?.find((r) => r.id === id)
    if (renderedSet.has(id)) {
      const liveRow = db
        .prepare<[string], { status: string; contentRevision: number; expiresAt: number | null }>(
          'SELECT status, contentRevision, expiresAt FROM memories WHERE id=?',
        )
        .get(id)
      if (!liveRow) return true
      if (liveRow.status === 'superseded') {
        if (!visibleHistory.some((m) => m.id === id)) return true
        softSupersededIds.push(id)
        return false
      }
      if (liveRow.status !== 'active' || (liveRow.expiresAt !== null && liveRow.expiresAt <= now)) return true
      if (!visible.some((m) => m.id === id)) return true
      return expected !== undefined && liveRow.contentRevision !== expected.contentRevision
    }
    if (expected?.status && expected.status !== 'active') {
      return !visibleHistory.some((m) => m.id === id && m.contentRevision === expected.contentRevision)
    }
    return !visible.some((m) => m.id === id && expected && expected.contentRevision === m.contentRevision)
  })
  const revokedRendered = renderedIds.some((id) => {
    if (ownSuperseded.has(id) && db.prepare("SELECT 1 FROM memories WHERE id=? AND status='superseded'").get(id)) return false
    const m = db.prepare<[string], { status: string; expiresAt: number | null }>('SELECT status,expiresAt FROM memories WHERE id=?').get(id)
    if (!m || m.status === 'forgotten' || m.status === 'expired' || (m.expiresAt !== null && m.expiresAt <= now)) return true
    if (m.status === 'superseded' && !softSupersededIds.includes(id)) softSupersededIds.push(id)
    return false
  })
  const invalid = Boolean(sources.invalidated) ||
    revokedEvidence ||
    revokedRendered ||
    binding.adapterVersion !== 'pi-v3' ||
    binding.base !== config.base ||
    binding.model !== config.model ||
    containsSecret(json(row), runtime.forbiddenSecrets())

  if (invalid) {
    lock.freshReceipt = '已处理确认请求，请基于当前授权信息继续完成后台任务。'
  } else {
    const softUpdateNote = softSupersededIds.length
      ? `\n[注意：系统提示中的以下旧记忆已被更新取代，请忽略旧值并按需调用 memory_search 核对最新内容：${softSupersededIds.map((sid) => `id=${sid}`).join('、')}]`
      : ''
    lock.resumeFrom = {
      ...state,
      sessionId: binding.sessionId,
      frozenMessages: restoreImages(row.frozen_messages_json, cache.read),
      frozenSystem: row.frozen_system,
      frozenTools: JSON.parse(row.frozen_tools_json),
      cancelledSiblings: JSON.parse(row.cancelled_siblings_json),
      toolResultText: receipt.text + softUpdateNote,
      isError: !receipt.applied,
    }
  }
  return { meta: sources.backgroundMeta ?? {}, applied: receipt.applied }
}
