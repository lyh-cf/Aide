import { enqueueDirectedInTx } from '../outbox/index.js'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { shortDateTime, type ResolveDeferredCall } from '@aide/contracts'
import { freezeImages, restoreImages, type CapturedDefer, type ConverseTool } from '../../adapters/pi/index.js'
import { assertSafeModelText, containsSecret } from '../../inference-guard.js'
import {
  blobs, cancelInTx, claimInTx, confirmationCode, event, expireDeferred, finishInTx,
  listPendingDeferred, resolveInTx, waitForId, type Wait,
} from '../deferred/index.js'
import { safeSessionText } from '../session-log/index.js'
import { completeBatchInTx, pendingOwner } from '../inbox/index.js'
import { isRecurringPlan } from './delegation-baseline.js'
import type { ChatRuntime } from './runtime.js'
import type { ActionTools } from './action-tools.js'
import type { DeferredCommand, TurnTaint } from './taint-lock.js'
import { isSnapshotAvailable, type ParentSources } from './parent-sources.js'
import { executeApprovedTool } from './deferred-background.js'
import { WRITING_GENERATION } from './turn-output.js'

type Control = Parameters<ActionTools['chatTools']>[0]
type Origin = { channel: string; senderId: string; chatId: string }
type Revision = { id: string; generation: number | null }
const json = JSON.stringify
const changed = '操作目标已变化，未执行。'
const rejected = '用户已拒绝该操作。请不要重试，直接基于已有信息向用户回复。'
const forgotten = '已忘记指定记忆（内容已脱敏）。'

export function openDeferredRunner(runtime: ChatRuntime, control: Control, timers: ActionTools['timers'],
  produce: (id: string, signal: AbortSignal, wait?: Wait) => Promise<void>) {
  const { db, chatClock: clock, model, delegations, memory, options } = runtime
  const cache = blobs(options.home ?? dirname(db.name))
  const handles = new Map<string, () => void>()
  const activeBackgroundResumes = new Map<string, Promise<void>>()
  let bgHandlers: {
    resumeTaskRun: (taskRunId: string, wait: Wait) => Promise<void>
    resumeTimer: (timerId: string, wait: Wait) => Promise<void>
  } | undefined
  function bindBackgroundHandlers(handlers: NonNullable<typeof bgHandlers>) {
    bgHandlers = handlers
  }
  async function drainBackground(timeoutMs = 2_000) {
    if (!activeBackgroundResumes.size) return
    await Promise.race([
      Promise.allSettled([...activeBackgroundResumes.values()]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ])
  }
  function release(turn: string) {
    const cancel = handles.get(turn)
    handles.delete(turn)
    cancel?.()
  }
  function schedule(topic: number, id: string) {
    const key = 'defer:' + id
    if (!db.open || !model.info().model) return
    const ownerKind = db.prepare<[string], string>('SELECT owner_kind FROM deferred_calls WHERE id=?').pluck().get(id)
    if (ownerKind === 'task_run' || ownerKind === 'timer') {
      if (activeBackgroundResumes.has(key) || !bgHandlers) return
      const handlers = bgHandlers
      const task = (async () => {
        try {
          const wait = db.transaction(() => claimInTx(db, id, clock())).immediate()
          if (!wait) return
          if (wait.owner_kind === 'task_run' && wait.task_run_id) await handlers.resumeTaskRun(wait.task_run_id, wait)
          else if (wait.owner_kind === 'timer' && wait.timer_id) await handlers.resumeTimer(wait.timer_id, wait)
        } catch {
          console.error('后台待确认操作恢复失败')
        } finally {
          activeBackgroundResumes.delete(key)
        }
      })()
      activeBackgroundResumes.set(key, task)
      return
    }
    if (runtime.turnCompletions.has(key)) return
    void runtime.enqueueTopicTask(topic, key, async signal => {
      const wait = db.transaction(() => claimInTx(db, id, clock())).immediate()
      if (wait?.turn_id) await produce(wait.turn_id, signal, wait)
    }).catch(() => console.error('待确认操作恢复失败'))
  }
  function recover() {
    expireDeferred(db, clock())
    for (const row of db.prepare<[], { topic: number; external_id: string }>(
      "SELECT topic,external_id FROM event_inbox WHERE source='deferred_resume' AND state='pending' ORDER BY seq").all())
      schedule(row.topic, row.external_id)
  }
  function resolve(id: string, decision: ResolveDeferredCall, by = 'web', effect?: string): 204 | 409 {
    if (!db.open || !runtime.accepting()) return 409
    const current = waitForId(db, id)
    if (current && decision.answer && current.kind !== 'clarification') return 409
    if (current?.kind === 'browser_takeover' && by === 'web') {
      if (decision.action === 'approve' && current.turn_id && handles.has(current.turn_id)) return 409
      if (decision.action === 'reject') effect = '用户选择改用公开搜索，请使用 web_search 查询公开信息。'
    }
    const row = db.transaction(() => resolveInTx(db, id, decision, clock(), runtime.forbiddenSecrets(), by, effect)).immediate()
    if (!row) return 409
    const after = () => { if (db.open) { if (row.turn_id) release(row.turn_id); schedule(row.topic, id) } }
    if (db.inTransaction) queueMicrotask(after)
    else after()
    return 204
  }
  function correlate(origin: Origin, text: string) {
    const match = /^(同意|拒绝|回复)\s*#?([A-F0-9]{4})?(?:\s+(.+))?$/isu.exec(text.trim())
    if (!match || (match[1] === '回复' ? !match[2] || !match[3] : Boolean(match[3]))) return false
    const rows = db.prepare<[string, string, string, string | null, string | null], { id: string }>(`SELECT id FROM deferred_calls WHERE status='pending'
      AND (
        (channel_origin_json->>'channel'=? AND channel_origin_json->>'senderId'=? AND channel_origin_json->>'chatId'=?)
        OR owner_kind IN ('task_run','timer')
      )
      AND (? IS NULL OR confirm_code=?)`).all(origin.channel, origin.senderId, origin.chatId, match[2]?.toUpperCase() ?? null, match[2]?.toUpperCase() ?? null)
    if (rows.length > 1) {
      deliver(origin, 'defer_ambiguous:' + randomUUID(), '有多项操作待确认，请附上对应的四位确认码。', true)
      return true
    }
    if (!rows.length) return false
    if (match[1] === '回复' && waitForId(db, rows[0]!.id)?.kind !== 'clarification') return false
    return resolve(rows[0]!.id, { action: match[1] === '拒绝' ? 'reject' : 'approve', answer: match[3] }, origin.channel) === 204
  }
  function deliver(origin: Origin, key: string, text: string, plainText = false) {
    const { channel, chatId, senderId } = origin
    if (channel !== 'telegram' && channel !== 'feishu') throw Error('待确认来源无效')
    const write = () => enqueueDirectedInTx(db, channel, channel === 'telegram' ? chatId : senderId,
      { kind: 'deferred', dedupeKey: key, body: text, plainText, onTime: true }, clock())
    if (db.inTransaction) {
      write()
      queueMicrotask(() => runtime.inbox?.wakeOutbox?.())
    } else {
      db.transaction(write).immediate()
      runtime.inbox?.wakeOutbox?.()
    }
  }
  function settle(wait: Wait, text?: string) {
    finishInTx(db, wait, clock())
    if (text && wait.channel_origin_json) deliver(JSON.parse(wait.channel_origin_json), 'defer_final:' + wait.id, text)
  }
  function suspend(capture: CapturedDefer, turn: string, run: string, generation: number, topic: number, disabled: boolean,
    lock: TurnTaint, usage: object, revisions: Revision[], epoch: number, memoryRevisions: { id: string; contentRevision: number }[],
    sources: ParentSources, previous?: Wait, renderedMemoryIds: string[] = []) {
    const { defer, frozenMessages, frozenSystem, frozenTools, cancelledSiblings, sessionId, ...loop } = capture
    // A second suspension can still contain results retrieved before the first one.
    const prefix = previous && lock.resumeFrom ? JSON.parse(previous.sources_json) : undefined
    const parentSources = sources.snapshot(prefix?.parentSources)
    if (prefix) {
      const prior: typeof memoryRevisions = prefix.memoryRevisions ?? []
      memoryRevisions = [...prior, ...memoryRevisions.filter(item => !prior.some(old => old.id === item.id))]
      renderedMemoryIds = [...new Set([...(prefix.renderedMemoryIds ?? []), ...renderedMemoryIds])]
    }
    const config = model.connection()!
    const id = randomUUID(), now = clock()
    const messages = freezeImages(frozenMessages, cache.write)
    const hash = capture.frozenPrefixHash!
    const prior = db.prepare<[string], { activity: string; progress_json: string }>(`SELECT activity,progress_json FROM turns JOIN turn_output ON turn_id=id WHERE id=?`).get(turn)!
    const state = {
      ...loop, priorUsage: usage, priorProgressJson: prior.progress_json, priorActivityJson: JSON.stringify(
        JSON.parse(prior.activity), (key, value) => key === 'thumbnailDataUrl' ? undefined : value),
      repetitions: [...lock.repetitions],
      approvedCanonicalKeys: [...lock.approvedCanonicalKeys],
      rejectedCanonicalKeys: [...lock.rejectedCanonicalKeys], timerEffectIndex: lock.timerEffectIndex, savedMemoryKeys: [...lock.savedMemoryKeys],
      sources: [...lock.sources], historyTainted: lock.historyTainted,
      externalHistoryTainted: lock.externalHistoryTainted, clarification: lock.clarification
    }
    const binding = { base: config.base, model: config.model, adapterVersion: 'pi-v3', sessionId }
    assertSafeModelText(json([frozenSystem, frozenTools, JSON.parse(messages), defer, state, binding]), runtime.forbiddenSecrets())
    let notifiedOrigin = false
    db.transaction(() => {
      if (previous) settle(previous)
      const owner = pendingOwner(db, turn)
      const origin: Origin | null = owner ? { channel: owner.channel, chatId: owner.chatId, senderId: owner.senderId } :
        previous?.channel_origin_json ? JSON.parse(previous.channel_origin_json) : null
      const code = origin ? confirmationCode(db) : null
      db.prepare(`INSERT INTO deferred_calls(id,topic,run_id,turn_id,generation,round,ordinal,kind,tool_call_id,tool_name,
        canonical_key,command_json,summary,ui_payload_json,frozen_system,frozen_tools_json,frozen_messages_json,
        cancelled_siblings_json,loop_state_json,model_binding_json,sources_json,frozen_prefix_hash,status,tainted,
        memory_disabled,channel_origin_json,confirm_code,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`).run(
        id, topic, run, turn, generation, loop.round, loop.ordinal, defer.kind, loop.toolCallId, loop.toolName, defer.canonicalKey,
        json(defer.command), defer.summary, json(defer.uiPayload), frozenSystem, json(frozenTools), messages, json(cancelledSiblings),
        json(state), json(binding), json({ parentSources, memoryIds: memoryRevisions.map(r => r.id), renderedMemoryIds, memoryRevisions, topicCompactionCount: epoch, turnRevisions: revisions }), hash,
        Number(lock.isPrivilegedLocked()), Number(disabled), origin ? json(origin) : null, code, now)
      if (!db.prepare("UPDATE runs SET state='deferred',frozen_prefix_hash=? WHERE id=? AND state='running'").run(hash, run).changes)
        throw Error('挂起运行失败')
      event(db, waitForId(db, id)!, 'deferred_wait', { kind: defer.kind, toolName: loop.toolName, summary: defer.summary, frozenPrefixHash: hash }, now)
      if (!db.prepare(`UPDATE turns SET state='done',runPhase='settled' WHERE ${WRITING_GENERATION}`).run(turn, generation).changes)
        throw Error('挂起代次失效')
      if (origin) {
        if (origin.channel !== 'telegram' && origin.channel !== 'feishu') throw Error('待确认来源无效')
        const prompt = `[需要确认 #${code}] ${defer.summary}\n${json(defer.uiPayload)}\n` +
          (defer.kind === 'clarification' ? `回复「回复 ${code} 答案」` : `回复「同意 ${code}」或「拒绝 ${code}」`)
        enqueueDirectedInTx(db, origin.channel, origin.channel === 'telegram' ? origin.chatId : origin.senderId, {
          kind: 'deferred', dedupeKey: 'defer_prompt:' + id, body: prompt, plainText: true, onTime: true,
        }, now)
        if (owner) completeBatchInTx(db, owner, now)
        notifiedOrigin = true
      }
    }).immediate()
    if (notifiedOrigin) runtime.inbox?.wakeOutbox?.()
    if (defer.bind) handles.set(turn, defer.bind((approved, text) => {
      if (handles.has(turn)) resolve(id, { action: approved ? 'approve' : 'reject' }, 'browser', text)
    }))
  }

  function apply(command: DeferredCommand, row: Wait, after: VoidFunction[]) {
    const now = clock(), turn = row.turn_id!
    switch (command.name) {
      case 'remember': {
        if (!memory) return changed
        const liveTargets = memory.previewSupersession(command.input)
        if (json(liveTargets) !== json(command.targets)) return changed
        if (liveTargets.length > 0 && !Array.isArray(command.targetRevisions)) return changed
        if (
          Array.isArray(command.targetRevisions) &&
          json(memory.snapshotMemoryRevisions(liveTargets.map((m) => m.id))) !== json(command.targetRevisions)
        ) {
          return changed
        }
        const targetIds = new Set(liveTargets.map((m) => m.id))
        const isGlobalCore = (command.input.scope ?? 'global') === 'global' && (command.input.tier ?? 'core') === 'core'
        if (
          isGlobalCore &&
          (!Array.isArray(command.safetyConflicts) ||
            json(memory.findSafetyConflicts(command.input.text, { excludeIds: targetIds, topicKey: command.input.topicKey ?? null })) !==
              json(command.safetyConflicts))
        ) {
          return changed
        }
        const result = memory.consider(command.input, { approvalId: row.id })
        return result.status === 'stored' ? '已记住。' : result.reason || changed
      }
      case 'forget_memory': {
        if (!memory || json(memory.list().find((m) => m.id === command.id)) !== json(command.target)) return changed
        if (
          typeof command.targetRevision !== 'number' ||
          memory.snapshotMemoryRevisions([command.id])[0]?.contentRevision !== command.targetRevision
        ) {
          return changed
        }
        return memory.forget(command.id, turn) ? forgotten : changed
      }
      case 'create_delegation': {
        const plan = command.plan
        if (plan.kind === 'at' && plan.immediate) plan.at = now + 1000
        const created = delegations.createScheduled(turn, command.terms, plan, now, {
          tainted: true,
          initialObservation: command.initialObservation ?? null,
        })
        if (!created) return changed
        const recurring = isRecurringPlan(plan)
        const when = new Date(created.nextRun).toLocaleString('zh-CN', { timeZone: plan.timezone })
        const end = plan.expiresAt && plan.kind !== 'at' ? `，到 ${shortDateTime(plan.expiresAt, plan.timezone)} 为止` : ''
        const receipt = !recurring ? '' : command.initialObservation
          ? '已记录本轮观察内容作为初始基准，后续按约定提醒。'
          : '本轮没有可记录的初始基准，首次检查默认交付快照，未达到提醒条件时可保持静默。'
        return plan.kind === 'at' && plan.immediate
          ? `已建立并开始在后台执行：${command.terms.goal}。完成后会告诉你。`
          : `已建立并生效：${command.terms.goal}，下次执行时间 ${when}（${plan.timezone}）${end}。${receipt}`
      }
      case 'control_delegation':
      case 'update_delegation': {
        if (json(delegations.listScheduled().find(d => d.id === command.id)) !== command.revision) return changed
        if (command.name === 'control_delegation') return [202, 204].includes(control(command.id, command.action, now, after) ?? 0) ? '已控制委托。' : changed
        if (command.plan && !options.configureSchedule?.(command.id, command.plan)) return changed
        if (delegations.reviseTask(command.id, command.terms, { tainted: true, at: now }) !== 204) throw Error(changed)
        return '已修改委托。'
      }
      case 'cancel_timer':
        if (json(db.prepare('SELECT * FROM timers WHERE id=?').get(command.id)) !== json(command.target)) return changed
        if (timers.cancelInTx(command.id, now) !== 204) return changed
        after.push(() => timers.active.get(command.id)?.controller.abort())
        return '已取消跟进。'
      case 'set_followup_timer':
        if (timers.existingEffect(turn, row.generation, command.index)) return '已登记跟进。'
        if (command.fireAt <= now || timers.atTurnLimit(turn, row.generation, command.index) ||
          db.prepare("SELECT 1 FROM timers WHERE status IN ('pending','running','deferred','retry') LIMIT 1 OFFSET 19").get()) return changed
        if (db.prepare(`INSERT INTO timers(id,topic,origin_turn_id,origin_generation,effect_index,title,prompt,mode,fire_at,timezone,tainted,memory_disabled,on_time,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?)`).run(randomUUID(), row.topic, turn, row.generation, command.index, command.title,
          command.prompt, command.mode, command.fireAt, command.timezone, row.memory_disabled, Number(command.mode === 'remind'), now)
          .changes !== 1) throw Error('跟进登记未提交')
        return '已登记跟进。'
      case 'tool_approval':
        return '用户已批准该操作，可以继续执行。'
    }
  }
  async function resume(row: Wait, lock: TurnTaint, signal: AbortSignal, tools: readonly ConverseTool[] = []) {
    const state = JSON.parse(row.loop_state_json)
    lock.priorLoop = state
    lock.repetitions = new Map(state.repetitions)
    lock.savedMemoryKeys = new Set(state.savedMemoryKeys)
    lock.approvedCanonicalKeys = new Set(state.approvedCanonicalKeys ?? [])
    lock.rejectedCanonicalKeys = new Set(state.rejectedCanonicalKeys)
    lock.timerEffectIndex = state.timerEffectIndex
    lock.clarification = state.clarification || row.kind === 'clarification'
    lock.historyTainted ||= state.historyTainted
    lock.externalHistoryTainted ||= state.externalHistoryTainted ?? state.historyTainted
    for (const source of state.sources) lock.mark(source)
    const command: DeferredCommand = JSON.parse(row.command_json)
    const approved = row.status === 'approved'
    if (approved && command.name === 'tool_approval') lock.approvedCanonicalKeys.add(row.canonical_key)
    if (!approved) lock.rejectedCanonicalKeys.add(row.canonical_key)
    if (approved && !row.effect_result_json && command.name === 'remember')
      await memory?.prepareTextEmbedding(command.input.text, command.input.triggers)
    signal.throwIfAborted()
    const after: VoidFunction[] = []
    let result: { text: string; applied: boolean }
    const existingRow = waitForId(db, row.id)
    if (!existingRow || existingRow.claim_attempt !== row.claim_attempt || existingRow.status !== row.status) throw Error('恢复已过期')
    if (existingRow.effect_result_json) {
      result = JSON.parse(existingRow.effect_result_json)
    } else if (approved && command.name === 'tool_approval') {
      assertSafeModelText(row.command_json, runtime.forbiddenSecrets())
      result = await executeApprovedTool(runtime, command, tools, lock, signal)
      db.transaction(() => {
        const live = waitForId(db, row.id)
        if (!live || live.claim_attempt !== row.claim_attempt || live.status !== row.status) throw Error('恢复已过期')
        if (!live.effect_result_json) {
          if (!db.prepare(`UPDATE deferred_calls SET effect_result_json=? WHERE id=? AND claim_attempt=? AND effect_result_json IS NULL`)
            .run(json(result), row.id, row.claim_attempt).changes) throw Error('恢复回执冲突')
        } else {
          result = JSON.parse(live.effect_result_json)
        }
      }).immediate()
    } else {
      result = db.transaction(() => {
        const live = waitForId(db, row.id)
        if (!live || live.claim_attempt !== row.claim_attempt || live.status !== row.status) throw Error('恢复已过期')
        if (live.effect_result_json) return JSON.parse(live.effect_result_json)
        if (approved) assertSafeModelText(row.command_json, runtime.forbiddenSecrets())
        const decision: ResolveDeferredCall = JSON.parse(row.decision_json!)
        const text = !approved ? rejected : row.kind === 'clarification' ? decision.answer :
          row.kind === 'browser_takeover' ? '原浏览会话已关闭，请重新打开页面继续。' : apply(command, row, after)
        const receipt = { text, applied: approved && text !== changed && (command.name !== 'remember' || text === '已记住。') }
        if (!db.prepare(`UPDATE deferred_calls SET effect_result_json=? WHERE id=? AND claim_attempt=? AND effect_result_json IS NULL`)
          .run(json(receipt), row.id, row.claim_attempt).changes) throw Error('恢复回执冲突')
        return receipt
      }).immediate()
    }
    after.forEach(fn => fn())
    if (result.applied && command.name === 'remember') {
      const input = command.input
      lock.savedMemoryKeys.add(json([input.scope, input.text, input.topicKey]))
    }
    if (result.applied && command.name === 'set_followup_timer') lock.timerEffectIndex++
    const binding = JSON.parse(row.model_binding_json), config = model.connection()!
    const sources = JSON.parse(row.sources_json)
    const ownSuperseded = new Set(command.name === 'remember' && result.applied
      ? (command.targets as { id?: string }[]).flatMap(t => typeof t.id === 'string' ? [t.id] : []) : [])
    const now = clock()
    const turnId = row.turn_id!
    const visible = memory?.visibleByIds(sources.memoryIds, { exchange: turnId, at: now }) ?? []
    const visibleHistory = memory?.visibleByIds(sources.memoryIds, { exchange: turnId, at: now, includeHistory: true }) ?? []
    const renderedIds: string[] = Array.isArray(sources.renderedMemoryIds) ? sources.renderedMemoryIds : []
    const renderedSet = new Set(renderedIds)
    const softSupersededIds: string[] = []
    const revokedEvidence = sources.memoryIds.some((id: string) => {
      if (ownSuperseded.has(id) && db.prepare("SELECT 1 FROM memories WHERE id=? AND status='superseded'").get(id)) return false
      const expected = sources.memoryRevisions?.find((r: { id: string; contentRevision: number; status?: string }) => r.id === id)
      if (renderedSet.has(id)) {
        const liveRow = db
          .prepare<[string], { status: string; contentRevision: number; expiresAt: number | null }>(
            'SELECT status, contentRevision, expiresAt FROM memories WHERE id=?',
          )
          .get(id)
        if (!liveRow) return true
        if (liveRow.status === 'superseded') {
          if (!visibleHistory.some(m => m.id === id)) return true
          softSupersededIds.push(id)
          return false
        }
        if (liveRow.status !== 'active' || (liveRow.expiresAt !== null && liveRow.expiresAt <= now)) return true
        if (!visible.some(m => m.id === id)) return true
        return expected !== undefined && liveRow.contentRevision !== expected.contentRevision
      }
      if (expected?.status && expected.status !== 'active') {
        return !visibleHistory.some(m => m.id === id && m.contentRevision === expected.contentRevision)
      }
      return !visible.some(m => m.id === id && expected && expected.contentRevision === m.contentRevision)
    })
    // Also verify every memory physically rendered inside frozen_system was not forgotten, deleted, or expired.
    const revokedRendered = renderedIds.some((id: string) => {
      if (ownSuperseded.has(id) && db.prepare("SELECT 1 FROM memories WHERE id=? AND status='superseded'").get(id)) return false
      const m = db.prepare<[string], { status: string; expiresAt: number | null }>('SELECT status,expiresAt FROM memories WHERE id=?').get(id)
      if (!m || m.status === 'forgotten' || m.status === 'expired' || (m.expiresAt !== null && m.expiresAt <= now)) return true
      if (m.status === 'superseded' && !softSupersededIds.includes(id)) softSupersededIds.push(id)
      return false
    })
    const revoked = revokedEvidence || revokedRendered
    const stale = sources.turnRevisions.some((r: Revision) => r.generation !== null &&
      db.prepare('SELECT generation FROM turn_output WHERE turn_id=?').pluck().get(r.id) !== r.generation)
    const compacted = db.prepare('SELECT compaction_count FROM chat_topics WHERE id=?').pluck().get(row.topic) !== sources.topicCompactionCount
    const invalid = sources.invalidated || !sources.parentSources ||
      !isSnapshotAvailable(sources.parentSources, runtime, row.topic, turnId) ||
      revoked || stale || compacted || binding.adapterVersion !== 'pi-v3' || binding.base !== config.base || binding.model !== config.model ||
      containsSecret(json(row), runtime.forbiddenSecrets()) || command.name === 'forget_memory' && result.applied
    if (!db.prepare(`SELECT 1 FROM session_events WHERE run_id=? AND kind='tool_result' AND payload_json->>'deferredId'=?`).get(row.run_id, row.id))
      event(db, row, 'tool_result', {
        round: state.round, ordinal: row.ordinal, toolCallId: row.tool_call_id, toolName: row.tool_name,
        text: safeSessionText(result.text, runtime.forbiddenSecrets()), isError: !result.applied
      }, clock())
    if (invalid) {
      lock.freshReceipt = result.applied && command.name === 'forget_memory' ? forgotten : '已处理确认请求，请仅根据当前授权信息回复。'
      return
    }
    const softUpdateNote = softSupersededIds.length
      ? `\n[注意：系统提示中的以下旧记忆已被更新取代，请忽略旧值并按需调用 memory_search 核对最新内容：${softSupersededIds.map(sid => `id=${sid}`).join('、')}]`
      : ''
    lock.resumeFrom = {
      ...state, sessionId: binding.sessionId, frozenMessages: restoreImages(row.frozen_messages_json, cache.read),
      frozenSystem: row.frozen_system, frozenTools: JSON.parse(row.frozen_tools_json), cancelledSiblings: JSON.parse(row.cancelled_siblings_json),
      toolResultText: result.text + softUpdateNote, isError: !result.applied
    }

  }
  function active(turn: string) {
    return Boolean(db.prepare("SELECT 1 FROM deferred_calls WHERE turn_id=? AND status IN ('approved','rejected')").get(turn))
  }
  return {
    resolve, correlate, recover, resume, suspend, settle, release, active, bindBackgroundHandlers, drainBackground,
    listPending: (topic?: number, backgroundOnly = true) => listPendingDeferred(db, topic, backgroundOnly),
    expire: (now = clock()) => expireDeferred(db, now),
    collect: () => cache.collect(db),
    cancel: (id: string) => cancelInTx(db, id, clock())
  }
}
