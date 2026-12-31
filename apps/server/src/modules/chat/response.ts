import { logModelEvents, type SessionRun } from '../session-log/index.js'
import {
  classifyToolTier,
  resolveSandboxEgressPolicy,
  type ClassifierToolCallRecord,
  type SandboxActionTarget,
  type SandboxEgressMode,
} from '../permissions/index.js'
import { randomUUID } from 'node:crypto'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { assertSafeModelText, SECRET_TRIPWIRE, SECRET_UNAVAILABLE, trackSecrets } from '../../inference-guard.js'
import { openSpillover, type Picture } from '../attachments/index.js'
import {
  converseResult,
  describeModelFailure,
  TOOL_RESULT_BUDGET,
  type ConverseHistoryMessage,
  type ConverseUsage,
  type PiCacheFork,
} from '../../adapters/pi/index.js'
import type { RunTrace } from '../../adapters/langfuse/index.js'
import { renderMemoryLine, type Memory, buildCoreProfileSnapshot, memoryContext, buildMemoryDirectory } from './memory-context.js'

import { type ChatRuntime, type ActivityItem, LIMITS, controlLabels } from './runtime.js'
import { responseBudget } from './response-budget.js'
import { isAllowedEvidenceTool } from './checkpoint-evidence.js'
import { PROMPT_CACHE_TTL_MS } from './compaction.js'
import { windowStillCurrent, type ParentSources } from './parent-sources.js'
import { imageTextContext, quarantineMedia } from './recent-context.js'
import type { createClarifier } from './clarification.js'
import { splitCitation, turnOutput, WRITING_GENERATION } from './turn-output.js'
import type { WorkTool } from './tool-context.js'
import type { TurnTaint } from './taint-lock.js'
import { guardTools } from './tool-loop-guard.js'
import {
  buildSystemPrompt,
  collectRuntimeCapabilities,
  resolveActiveTools,
  buildTurnContext,
  capabilityConfiguration,
  type RuntimeCapabilitySnapshot,
} from './capability-registry.js'

function activityLabel(tool: string, args: unknown) {
  const value = (args ?? {}) as Record<string, unknown>
  if (tool === 'ask_user') return '确认关键偏好'
  if (tool === 'web_search') return `联网搜索：${String(value.query ?? '').slice(0, 60)}`
  if (tool === 'browser') {
    const act = String(value.action ?? '')
    if (act === 'open') return `受控浏览器：${String(value.url ?? '').slice(0, 70)}`
    if (act === 'click') return `受控浏览器点击：${String(value.ref ?? '').slice(0, 20)}`
    if (act === 'type') return '受控浏览器输入'
    if (act === 'request_human_takeover') return '请求接管受控浏览器'
    if (act === 'scroll') return `受控浏览器滚动：${value.direction === 'up' ? '向上' : '向下'}`
    if (act === 'screenshot') return '受控浏览器截图'
    if (act === 'wait') return '受控浏览器等待'
    if (act === 'extract') return '受控浏览器提取正文'
    if (act === 'press') return value.key ? '受控浏览器按键：' + String(value.key).slice(0, 20) : '受控浏览器按键'
    if (act === 'select') return '受控浏览器选择'
    return '受控浏览器快照'
  }
  if (tool === 'set_followup_timer') return '安排跟进'
  if (tool === 'list_timers') return '查看跟进'
  if (tool === 'cancel_timer') return '取消跟进'
  if (tool === 'create_delegation') return `建立委托：${String(value.title ?? '').slice(0, 40)}`
  if (tool === 'fetch_page') return `读取网页：${String(value.url ?? '').slice(0, 80)}`
  if (tool === 'list_delegations') return '查看我的委托'
  if (tool === 'list_library') return '查看个人资料'
  if (tool === 'control_delegation') return `${controlLabels[String(value.action)] ?? '控制'}委托`
  if (tool === 'session_search')
    return value.around_turn_id ? '展开历史对话原文' : `回查会话原文：${String(value.query ?? '').slice(0, 40)}`
  if (tool === 'update_delegation') return '修改委托'
  if (tool === 'remember') return `记住：${String(value.text ?? '').slice(0, 40)}`
  if (tool === 'forget_memory') return '忘记一条记忆'
  if (tool === 'memory_search') return `检索个人记忆：${String(value.query ?? '').slice(0, 40)}`
  if (tool === 'memory_read') return '读取指定记忆'
  if (tool === 'task_progress_read') return '查看任务进度'
  if (tool === 'task_progress_update') return `更新任务进度：${String(value.title ?? value.task_key ?? '').slice(0, 40)}`
  if (tool === 'reported_check') return '检查已报告条目'
  if (tool === 'mark_reported') return `登记交付去重：${String(value.title ?? '').slice(0, 40)}`
  if (tool === 'notify_user')
    return `${(value.should_notify ?? value.worth_notifying) === false ? '无需提醒' : '需要提醒'}：${String(value.headline ?? '').slice(0, 40)}`
  if (tool === 'view_media') return '查看媒体'
  if (tool === 'file_read') return '读取文件'
  if (tool === 'view_media') return '查看图片与关键帧'
  if (tool === 'inspect_media') return '拆解音视频'
  if (tool === 'sandbox_exec') return `沙盒执行（${value.language === 'sh' ? 'Shell' : 'Python'}）`
  if (tool === 'create_artifact') return `生成产物：${String(value.title ?? '').slice(0, 40)}`
  if (tool === 'update_artifact') return value.title ? `更新产物：${String(value.title).slice(0, 40)}` : '更新产物'
  return tool
}

export function retainLatestBrowserThumbnails(activity: ActivityItem[]) {
  const seen = new Set<string>()
  for (let i = activity.length - 1; i >= 0; i--) {
    const item = activity[i]!
    if (!item.browser) continue
    const { sessionId, controlState, gateKind, thumbnailDataUrl } = item.browser
    if (thumbnailDataUrl && (seen.has(sessionId) || controlState !== 'AGENT_CONTROL' || gateKind !== 'none')) {
      const { thumbnailDataUrl: _, ...details } = item.browser
      item.browser = details
    }
    seen.add(sessionId)
  }
}

export function openResponder(runtime: ChatRuntime) {
  const { db, model, memory, getProfile, options, chatClock } = runtime
  const nonVisionModels = new Set<string>()
  const firstText = new EventTarget()

  // Wake an existing subscription on the first text of each round. Keep the usual cadence for later deltas.
  function waitForOutput(id: string, intervalMs: number) {
    return new Promise<void>(resolve => {
      function wake() {
        clearTimeout(timer)
        firstText.removeEventListener(id, wake)
        resolve()
      }
      const timer = setTimeout(wake, intervalMs)
      firstText.addEventListener(id, wake)
    })
  }
  function failureFor(cause: unknown, name: string, mode?: Picture['mode']) {
    const failure = describeModelFailure(cause, name)
    if (mode && failure.kind === 'other' && failure.message !== SECRET_TRIPWIRE && failure.message !== SECRET_UNAVAILABLE) {
      failure.message =
        mode === 'vision' ? '图片请求失败，请检查模型服务后重试。' : '识别文字发送失败，请检查模型服务后重试。'
    }
    return failure
  }

  const spilloverStore =
    options.spillover ?? options.attachments?.spillover ?? (options.home ? openSpillover(options.home) : undefined)

  const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
  const MAX_TOPIC_PREFIX_CACHE = 32
  // Bound the total serialized copies separately from the small frozen profiles.
  const MAX_FORK_BYTES = 16 * 1024 * 1024
  const prefixKey = (topic: number, disabled: boolean) => topic + (disabled ? ':private' : ':memory')
  const privateTurn = db.prepare(`SELECT 1 FROM turns WHERE topic=? AND kind='chat' AND memoryDisabled=1
    AND (state='writing' OR rowid >= (SELECT rowid FROM turns WHERE id=?)) LIMIT 1`)
  const topicPrefixCache = new Map<
    string,
    {
      signature: string
      profileSignature: string
      system: string
      frozen: RuntimeCapabilitySnapshot
      renderedCoreIds: Set<string>
      snapshotCoreRevisions: Map<string, number>
      recalled: ReturnType<typeof memoryContext>
      parent?: { window: string; request: PiCacheFork; sources: ParentSources }
    }
  >()

  function withinCacheLifetime(request: PiCacheFork, now: number) {
    const age = now - request.capturedAt
    return age >= 0 && age < PROMPT_CACHE_TTL_MS
  }

  function rememberParent(
    topic: number, disabled: boolean, frozen: RuntimeCapabilitySnapshot,
    window: string, request: PiCacheFork, sources: ParentSources,
  ) {
    const entry = topicPrefixCache.get(prefixKey(topic, disabled))
    if (entry?.frozen !== frozen) return
    delete entry.parent
    if (request.bytes > MAX_FORK_BYTES || !withinCacheLifetime(request, chatClock())) return
    entry.parent = { window, request, sources }
    let remaining = MAX_FORK_BYTES - request.bytes
    for (const other of [...topicPrefixCache.values()].reverse()) {
      if (other === entry || !other.parent) continue
      if (other.parent.request.bytes > remaining) delete other.parent
      else remaining -= other.parent.request.bytes
    }
  }

  function discardParents(topic: number, scope: 'all' | 'memory' = 'all') {
    for (const disabled of [false, true]) {
      if (disabled && scope === 'memory') continue
      const entry = topicPrefixCache.get(prefixKey(topic, disabled))
      if (entry) delete entry.parent
    }
  }

  function compactionParent(topic: number, disabled: boolean, window: string, origin: string, count: number) {
    const key = prefixKey(topic, disabled)
    const entry = topicPrefixCache.get(key)
    const parent = entry?.parent
    if (!entry || parent?.window !== window) return
    const stillAvailable = db.transaction((now: number) =>
      entry.profileSignature === JSON.stringify(getProfile?.() ?? null) &&
      (disabled || !privateTurn.get(topic, origin)) &&
      windowStillCurrent(runtime, topic, count, window) && parent.sources.available(runtime, topic, origin, now))
    // A concurrent turn may replace the last request during the memory flush. Pin this one,
    // but respect eviction, especially an explicit revocation of a frozen memory.
    return (phase: 'send' | 'commit') => {
      if (topicPrefixCache.get(key) !== entry || !entry.parent || !db.open) return
      const now = chatClock()
      // Provider cache lifetime matters at send time. Source permissions also apply at commit.
      if ((phase === 'commit' || withinCacheLifetime(parent.request, now)) && stillAvailable(now)) return parent.request
      if (entry.parent === parent) delete entry.parent
    }
  }

  memory?.onRevoke((event) => {
    if (event.kind === 'add') return
    const affected = new Set(event.ids)
    const hasMatch = (ids: Set<string>) => !affected.size || [...affected].some(id => ids.has(id))
    if (event.kind === 'soft_supersede') {
      const originTopic = event.sourceTurn && db.prepare('SELECT topic FROM turns WHERE id=?').pluck().get(event.sourceTurn)
      for (const [key, entry] of topicPrefixCache.entries()) {
        if (!hasMatch(entry.renderedCoreIds)) continue
        // In-chat correction keeps the origin topic warm and refreshes sibling topics.
        // Background supersession (Anthropic #020 / 5a-2) keeps warm prefixes intact and delivers delta via user message.
        if (originTopic !== undefined && key !== `${originTopic}:memory`) {
          topicPrefixCache.delete(key)
        } else {
          delete entry.parent
        }
      }
      return
    }
    for (const [key, entry] of topicPrefixCache.entries()) {
      if (event.global || hasMatch(entry.renderedCoreIds)) topicPrefixCache.delete(key)
    }
  })

  function evictTopicPrefix(topicId?: number) {
    if (topicId === undefined) {
      topicPrefixCache.clear()
      return
    }
    topicPrefixCache.delete(`${topicId}:memory`)
    topicPrefixCache.delete(`${topicId}:private`)
  }

  async function resolveStableSystemPrefix(input: {
    topic: number
    prompt: string
    memoryScope: { exchange: string } | { delegation: string; query: string } | null
    toolNames: string[]
    background: boolean
    timer?: boolean
    turnId?: string
    now: number
  }) {
    const turnRow =
      input.turnId && !input.background
        ? (db.prepare('SELECT sourceChannel,created FROM turns WHERE id=?').get(input.turnId) as
            | { sourceChannel: string; created: number }
            | undefined)
        : undefined
    const sourceChannel = turnRow?.sourceChannel ?? 'web'
    const turnCreatedAt = turnRow && turnRow.created > 0 ? turnRow.created : input.now
    const snapshot = await collectRuntimeCapabilities({
      ...(input.timer ? { search: options.search, fetchPage: options.fetchPage } : options),
      memory: Boolean(memory),
      sourceChannel: sourceChannel === 'telegram' || sourceChannel === 'feishu' ? sourceChannel : 'web',
    })
    const profile = getProfile?.()
    const profileSignature = JSON.stringify(profile ?? null)
    const context = {
      name: profile?.name.trim() || 'Aide',
      nickname: profile?.nickname?.trim(),
      instructions: profile?.instructions?.trim(),
      background: input.background,
      timer: input.timer,
      memoryDisabled: !input.memoryScope,
      toolNames: input.toolNames,
      prefixOnly: true,
    }
    const names = resolveActiveTools(snapshot, context)
    const key = prefixKey(input.topic, !input.memoryScope)
    const epoch = db.prepare('SELECT compaction_count FROM chat_topics WHERE id=?').pluck().get(input.topic)
    // Never include the turn source, live queue length, timestamps, or the episodic query in the prefix.
    const signature = JSON.stringify(['tools-v171', epoch, context, names, capabilityConfiguration(snapshot)])
    // Exchange-scoped overrides belong only to that question and must never enter the next turn.
    const exchange = input.memoryScope && 'exchange' in input.memoryScope ? input.memoryScope.exchange : undefined
    const privateExchange =
      exchange &&
      db.prepare("SELECT 1 FROM memories WHERE scope='exchange' AND scopeRef=? AND status='active' LIMIT 1").get(exchange)
    const cacheable = !input.background && !privateExchange && epoch !== undefined
    const previous = cacheable && topicPrefixCache.get(key)
    if (previous && previous.signature === signature && previous.profileSignature === profileSignature) {
      topicPrefixCache.delete(key)
      topicPrefixCache.set(key, previous)
      const { system, recalled, renderedCoreIds, snapshotCoreRevisions, frozen } = previous
      return { system, recalled, renderedCoreIds, snapshotCoreRevisions, frozen, snapshot, names, reused: true, bgDirectory: '', turnCreatedAt }
    }

    const items = memory && input.memoryScope ? [...memory.modelCandidates({ ...input.memoryScope, at: input.now })] : []
    const candidates = () => items
    const query = input.memoryScope && 'query' in input.memoryScope ? input.memoryScope.query : input.prompt
    const recalled: ReturnType<typeof memoryContext> = input.background
      ? memoryContext(candidates, query, input.now, memory)
      : buildCoreProfileSnapshot(candidates, query, input.now, memory)
    const snapshotCoreRevisions = new Map(items.filter(m => m.tier === "core" && m.origin === "owner").map(m => [m.id, m.contentRevision]))
    const renderedCoreIds = new Set(recalled.entries.map((entry) => entry.id))
    const reportScope = input.memoryScope && 'delegation' in input.memoryScope ? 'delegation' : 'topic'
    const reportRef = input.memoryScope && 'delegation' in input.memoryScope ? input.memoryScope.delegation : String(input.topic)
    const directoryText = input.memoryScope && memory ? buildMemoryDirectory(items, renderedCoreIds,
      Number(db.prepare("SELECT count(*) FROM task_progress WHERE status IN ('active','blocked') AND (scope='global' OR (scope=? AND scope_ref=?))")
        .pluck().get(reportScope, reportRef)),
      Number(db.prepare("SELECT count(*) FROM reported_items WHERE (scope='global' OR (scope=? AND scope_ref=?)) AND reported_at>=? AND (expires_at IS NULL OR expires_at>?)")
        .pluck().get(reportScope, reportRef, input.now - 30 * 86400000, input.now))) : ''
    const system = buildSystemPrompt(snapshot, {
      ...context,
      directory: input.background ? '' : directoryText,
      memories: recalled,
    })
    if (cacheable) {
      if (topicPrefixCache.has(key)) topicPrefixCache.delete(key)
      topicPrefixCache.set(key, { signature, profileSignature, system, recalled, renderedCoreIds, snapshotCoreRevisions, frozen: snapshot })
      while (topicPrefixCache.size > MAX_TOPIC_PREFIX_CACHE) {
        const oldestKey = topicPrefixCache.keys().next().value
        if (oldestKey === undefined) break
        topicPrefixCache.delete(oldestKey)
      }
    }
    return { system, recalled, snapshot, names, renderedCoreIds, snapshotCoreRevisions, frozen: snapshot, reused: false, bgDirectory: input.background ? directoryText : '', turnCreatedAt }
  }

  async function respond(
    id: string,
    prompt: string,
    history: ConverseHistoryMessage[],
    memoryScope: { exchange: string } | { delegation: string; query: string } | null,
    tools: WorkTool[],
    limits: (typeof LIMITS)[keyof typeof LIMITS],
    signal: AbortSignal,
    onUsage?: (usage: ConverseUsage) => void,
    trace?: RunTrace,
    picture?: Picture,
    reportFailure = true,
    disableVision = false,
    onVisionDowngraded?: () => void,
    topic = MAIN_TOPIC_ID,
    streamSink?: {
      timer?: boolean
      secrets?: ReturnType<typeof trackSecrets>
      onText?: (delta: string) => void
      onActivity?: (activity: ActivityItem[]) => void
    },
    turnTaint?: TurnTaint,
    foreground?: ReturnType<typeof createClarifier>,
    session?: SessionRun,
    retrieved = new Map<string, Memory & { contentRevision: number }>(),
    recentTaskNote?: string,
  ) {
    const config = model.connection()
    if (!config) throw Error('模型未配置')
    const secrets = streamSink?.secrets ?? runtime.answering.get(id)?.secrets ?? trackSecrets(runtime.forbiddenSecrets, config.key)
    const background = streamSink !== undefined
    const queryForMemory = memoryScope && 'query' in memoryScope ? memoryScope.query : prompt
    if (memory && memoryScope && background) {
      await memory.prepareQueryEmbedding(queryForMemory, signal)
    }
    const citableIds = new Set<string>()
    const evidence = new Map<string, number>()
    const now = chatClock()
    const activity: ActivityItem[] = JSON.parse(turnTaint?.priorActivityJson || '[]')
    const { system, recalled, snapshot, names, renderedCoreIds, snapshotCoreRevisions, frozen, reused, bgDirectory, turnCreatedAt } = await resolveStableSystemPrefix({
      topic,
      turnId: id,
      prompt,
      memoryScope,
      toolNames: tools.map((tool) => tool.name),
      background,
      timer: streamSink?.timer,
      now,
    })
    const currentCandidates =
      reused && memory && memoryScope && !background
        ? [...memory.modelCandidates({ ...memoryScope, tier: 'core', at: now })] : []
    const active = new Map(currentCandidates.map(item => [item.id, item.contentRevision]))
    const staleFrozenIds =
      reused && memory && memoryScope && !background ? [...renderedCoreIds].filter(cid => !active.has(cid) || active.get(cid) !== snapshotCoreRevisions.get(cid)) : []
    const changes =
      reused && memory && memoryScope && !background
        ? buildCoreProfileSnapshot(
          () => currentCandidates.filter((item) => item.tier === 'core' && item.origin === 'owner' && item.contentRevision > (snapshotCoreRevisions.get(item.id) ?? 0)),
            queryForMemory,
            now,
            memory,
          ).entries
        : []
    if (picture?.mode === 'text') assertSafeModelText(picture.text, secrets.refresh())
    const basePrompt =
      picture?.mode === 'text'
        ? `${imageTextContext(picture)}\n\n用户问题：${prompt}`
        : prompt
    const hasRecalledExternal = Boolean(recalled.externalEntries?.length)
    signal.throwIfAborted()
    if (turnTaint && hasRecalledExternal) {
      if (background) turnTaint.mark('external_memory')
      else if(foreground) {
        turnTaint.historyTainted = true
        db.prepare(`UPDATE turns SET history_tainted=1,tainted=1 WHERE ${WRITING_GENERATION}`).run(id,foreground.generation)
      }
    }
    const updates =
      changes.length || staleFrozenIds.length
        ? [
            staleFrozenIds.length
              ? `系统提示中以下旧记忆已被取代或遗忘，请忽略：${staleFrozenIds.map((sid) => `id=${sid}`).join('、')}。`
              : '',
            changes.length
              ? '最新个人记忆（更新优先，仅作背景）：\n' +
                changes.map((c) => c.line).join('\n') +
                (recalled.entries.length ? '' : '\n依据记忆回答时请在末尾标注 ⟦记忆：id⟧。')
              : '',
          ]
            .filter(Boolean)
            .join('\n')
        : ''
    const turnContext = buildTurnContext(snapshot, {
      day: shanghaiDay.format(turnCreatedAt),
      sourceChannel: snapshot.sourceChannel,
      background,
      directory: bgDirectory,
      frozen,
      episodic: [updates, recentTaskNote].filter(Boolean).join('\n'),
    })
    const effectivePrompt = [turnContext, basePrompt].filter(Boolean).join('\n\n')
    const staleSet = new Set(staleFrozenIds)
    for (const entry of [...recalled.entries.filter(e => !staleSet.has(e.id)), ...changes]) {
      citableIds.add(entry.id)
      const revision = active.get(entry.id) ?? snapshotCoreRevisions.get(entry.id)
      if (revision) evidence.set(entry.id, revision)
    }
    if (memory && memoryScope) for (const item of memory.visibleByIds([...citableIds].filter(id => !evidence.has(id)), memoryScope))
      if (!evidence.has(item.id)) evidence.set(item.id, item.contentRevision)
    const output = foreground && turnOutput(db, id, foreground.generation, signal, () => {
      firstText.dispatchEvent(new Event(id))
    }, secrets)
    const publishActivity = () => {
      if (signal.aborted) return
      retainLatestBrowserThumbnails(activity)
      if (streamSink) streamSink.onActivity?.(activity)
      else output?.setActivity(activity)
    }
    const budget = responseBudget(signal, limits)
    // Each response has a single browser session. Pi checks authorization again before each sequential call.
    let browserBatch = { round: -1, key: '', stale: false }
    function releaseBrowserBatch() {
      if (browserBatch.key) options.browser?.endBatch?.(browserBatch.key)
      browserBatch.key = ''
    }
    const activeTools = tools.filter((tool) => names.includes(tool.name)).map((tool): WorkTool => {
      if (tool.name !== 'browser') return tool
      return {
        ...tool,
        execute(args, signal) {
          const item = activity.findLast((item) => item.tool === 'browser' && item.status === 'running')
          return tool.execute(args, signal, {
            batchKey: browserBatch.key,
            onWaiting: budget.onWaiting,
            onStaleRef() { browserBatch.stale = true },
            onActivity(browser) {
              if (!item || signal.aborted) return
              item.browser = browser
              publishActivity()
            },
          })
        },
      }
    })
    let cacheFork: PiCacheFork | undefined
    // Pi executes calls sequentially. Keep the checked result only until the matching end event.
    let sessionText: string | undefined
    let externalResult = false
    const permissionGuard = runtime.permissions.createRunGuard()
    const priorToolCalls: ClassifierToolCallRecord[] = []
    const browserSessionKey = background && memoryScope && 'delegation' in memoryScope
      ? `delegation:${memoryScope.delegation}` : `topic:${topic}`
    const extraToolSpecs = new Map(
      (options.extraTools ?? []).map((tool) => [
        tool.name,
        { permissionTier: tool.permissionTier, irreversible: tool.irreversible, externalComm: tool.externalComm },
      ]),
    )
    const emptyKeys = new Set<string>()
    const resolvedSessionId = background
      ? (memoryScope && 'delegation' in memoryScope ? `delegation-${memoryScope.delegation}` : `bg-topic-${topic}`)
      : `topic-${topic}`
    const syncAuthorize = (info: Parameters<NonNullable<Parameters<typeof converseResult>[0]['planToolCall']>>[0]) => {
      if (info.toolName === 'browser') {
        if (browserBatch.round !== info.round) browserBatch = { round: info.round, key: randomUUID(), stale: false }
        const { action, ref, key, text } = info.args ?? {}
        const targetsElement = action === 'press' && (Boolean(ref) || String(key ?? text ?? '') === 'Enter')
        if (browserBatch.stale && (action === 'click' || action === 'type' || action === 'select' || targetsElement)) {
          return { block: true as const, reason: '同批次前序浏览器引用已失效并刷新了快照，本动作未执行；请按最新快照编号在下一轮操作。' }
        }
      }
      return foreground?.authorizeToolCall(info)
    }
    return converseResult({
      resumeFrom: turnTaint?.resumeFrom, priorLoop:turnTaint?.priorLoop,
      system,
      get forbiddenSecrets() { return secrets.refresh() },
      takeSessionToolText() {
        const raw = sessionText
        sessionText = undefined
        externalResult = false
        return raw
      },
      isTainted: () => Boolean(externalResult || turnTaint?.taintedByExternal || turnTaint?.historyTainted || hasRecalledExternal),
      onSessionEvent: session && logModelEvents(db, session, chatClock, system,
        activeTools.map(({ name, description, parameters }) => ({ name, description, parameters }))),
      reportTools: streamSink?.timer ? ['notify_user']
        : background ? ['notify_user', 'create_artifact', 'update_artifact'] : undefined,
      sessionId: resolvedSessionId,
      clock: chatClock,
      onCacheFork: foreground ? request => {
        // A raw external tool result belongs only to this turn, even if its source is still readable.
        cacheFork = turnTaint?.taintedByExternal ? undefined : request
      } : undefined,
      history: turnTaint?.freshReceipt ? [] : history,
      prompt: turnTaint?.freshReceipt || effectivePrompt,
      image: picture?.mode === 'vision' ? { data: picture.jpeg, mimeType: picture.mimeType ?? 'image/jpeg' } : undefined,
      disableVision: disableVision || nonVisionModels.has(config.base + '|' + config.model),
      quarantineMedia: id => quarantineMedia(db, topic, id),
      onVisionDowngraded: () => {
        nonVisionModels.add(config.base + '|' + config.model)
        onVisionDowngraded?.()
      },
      tools: guardTools(activeTools, spilloverStore, (text, source, refit) => {
        assertSafeModelText(text, secrets.refresh())
        if (session && !refit) {
          sessionText ??= text
          externalResult ||= Boolean(source)
        }
      }, turnTaint?.repetitions, (spillInfo) => {
        if (!db.open || !isAllowedEvidenceTool(spillInfo.toolName, true)) return null
        const refId = randomUUID()
        const createdAt = chatClock()
        const expiresAt = createdAt + 7 * 86_400_000
        const refGeneration = foreground?.generation ?? 0
        const turnExists = Boolean(db.prepare('SELECT 1 FROM turns WHERE id=?').get(id))
        const res = db
          .prepare(
            `INSERT INTO tool_result_refs(
               id, run_id, topic, turn_id, generation, event_seq, tool_name, spillover_id,
               summary, char_count, memory_disabled, tainted, created_at, expires_at
             ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            refId,
            session?.id ?? null,
            topic,
            turnExists ? id : null,
            refGeneration,
            0,
            spillInfo.toolName,
            spillInfo.spilloverId,
            secrets.redact(spillInfo.summary),
            spillInfo.rawLength,
            memoryScope ? 0 : 1,
            spillInfo.tainted || turnTaint?.taintedByExternal ? 1 : 0,
            createdAt,
            expiresAt,
          )
        return res.changes === 1 ? refId : null
      }),
      config,
      signal: budget.signal,
      limits: budget.limits,
      toolBudgetChars: TOOL_RESULT_BUDGET,
      onUsage,
      trace,
      onText: streamSink?.onText,
      onDraft: output?.onDraft,
      onRoundStep: output?.onRoundStep,
      onRoundEnd() {
        releaseBrowserBatch()
        output?.onRoundEnd()
      },
      planToolCall: syncAuthorize,
      async authorizeToolCall(info) {
        const syncBlock = syncAuthorize(info)
        if (syncBlock) return syncBlock
        const args = info.args ?? {}
        const currentTainted = Boolean(externalResult || turnTaint?.isPrivilegedLocked() || hasRecalledExternal)
        let sandboxTarget: SandboxActionTarget | null = null
        if (info.toolName === 'sandbox_exec') {
          const hasLibraryFiles = Boolean(options.attachments?.listLibrary().some((file) => file.inLibrary))
          const hasTopicFiles = Boolean(
            turnTaint?.hasAttachment ||
            db.prepare("SELECT 1 FROM turns WHERE topic=? AND (files!='[]' OR image IS NOT NULL) LIMIT 1").get(topic),
          )
          const rawEgress = typeof args.egress === 'string' && ['none', 'allowlist', 'public'].includes(args.egress)
            ? (args.egress as SandboxEgressMode)
            : null
          const rawHosts = Array.isArray(args.allowed_hosts)
            ? args.allowed_hosts.filter((h): h is string => typeof h === 'string')
            : null
          const policy = resolveSandboxEgressPolicy({
            requestedEgress: rawEgress,
            requestedHosts: rawHosts,
            tainted: currentTainted,
            hasInputs: hasLibraryFiles || hasTopicFiles,
            trustedDomains: runtime.permissions.trustedDomains,
          })
          sandboxTarget = {
            language: args.language === 'sh' ? 'sh' : 'python',
            egressMode: policy.mode,
            allowedHosts: policy.allowedHosts ?? [],
            hasInputs: hasLibraryFiles || hasTopicFiles,
            background: Boolean(args.background),
          }
        }
        const extraToolSpec = extraToolSpecs.get(info.toolName)
        const tier = classifyToolTier({
          toolName: info.toolName,
          args,
          tainted: currentTainted,
          extraToolSpec,
          sandboxTarget,
        })
        const browserTarget =
          tier === 3 && info.toolName === 'browser' && options.browser?.inspectActionTarget
            ? await options.browser.inspectActionTarget(browserSessionKey, {
                action: String(args.action ?? 'snapshot') as Parameters<NonNullable<typeof options.browser.inspectActionTarget>>[1]['action'],
                ref: typeof args.ref === 'string' ? args.ref : undefined,
                key: typeof args.key === 'string' ? args.key : undefined,
                text: typeof args.text === 'string' ? args.text : undefined,
                pressEnter: typeof args.pressEnter === 'boolean' ? args.pressEnter : undefined,
              })
            : null
        const outcome = await permissionGuard.evaluate({
          toolName: info.toolName,
          args,
          background,
          tainted: currentTainted,
          sessionId: resolvedSessionId,
          history,
          prompt,
          priorToolCalls,
          approvedCanonicalKeys: turnTaint?.approvedCanonicalKeys ?? emptyKeys,
          rejectedCanonicalKeys: turnTaint?.rejectedCanonicalKeys ?? emptyKeys,
          extraToolSpec,
          browserTarget,
          sandboxTarget,
          modelConfig: config,
          forbiddenSecrets: secrets.refresh(),
          signal: budget.signal,
        })
        if (outcome.decision === 'allow') {
          priorToolCalls.push({ toolName: info.toolName, args })
          return 'allow'
        }
        if (outcome.decision === 'deny') {
          return { block: true, reason: outcome.reason }
        }
        return {
          defer: {
            kind: 'taint_approval',
            canonicalKey: outcome.canonicalKey,
            summary: outcome.summary,
            command: outcome.command,
            uiPayload: outcome.uiPayload,
          },
        }
      },
      onTool: (event) => {
        const existing = event.status !== 'running' && activity.findLast((item) => item.id === event.id)
        if (existing) existing.status = event.status
        else
          activity.push({
            id: event.id,
            tool: event.tool,
            label: secrets.redact(activityLabel(event.tool, event.args)),
            status: event.status,
          })
        publishActivity()
      },
    }).then(
      (result) => {
        secrets.forSettlement()
        if (!signal.aborted) model.report(null)
        const evidenceStatus = new Map<string, string>()
        for (const item of retrieved.values()) {
          citableIds.add(item.id)
          if (!evidence.has(item.id)) {
            evidence.set(item.id, item.contentRevision)
            if (item.status !== 'active') evidenceStatus.set(item.id, item.status)
          }
        }
        const { text, ids } = splitCitation(result.text)
        const memories = [...citableIds].filter((cid) => ids.includes(cid))
        // Same-topic corrections can leave the old profile frozen until compaction.
        const parent = !turnTaint?.taintedByExternal && cacheFork && {
          request: cacheFork, frozen, memories: [...recalled.entries, ...changes, ...[...retrieved.values()].map(m => renderMemoryLine(m, now))],
        }
        return {
          ...result,
          ...(result.deferred ? {
            memoryRevisions: [...evidence].map(([id, contentRevision]) => ({
              id,
              contentRevision,
              ...(evidenceStatus.has(id) ? { status: evidenceStatus.get(id) } : {}),
            })),
            renderedMemoryIds: [...renderedCoreIds],
          } : {}),
          text: secrets.redact(background ? result.text : text),
          memories,
          ...(parent && { parent }),
        }
      },
      (cause) => {
        if (cause instanceof Error) {
          const message = secrets.redact(cause.message)
          if (message !== cause.message) cause = Error(message)
        }
        if (reportFailure) model.report(failureFor(cause, config.model, picture?.mode))
        throw cause
      },
    ).finally(() => {
      releaseBrowserBatch()
      budget.dispose()
    })
  }

  return {
    respond,
    waitForOutput,
    nonVisionModels,
    failureFor,
    resolveStableSystemPrefix,
    rememberParent,
    compactionParent,
    discardParents,
    evictTopicPrefix,
    cachedTopicPrefixCount: () => topicPrefixCache.size,
    spilloverStore,
  }
}

export type Responder = ReturnType<typeof openResponder>
