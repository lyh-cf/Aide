import type Database from 'better-sqlite3'
import {
  ChannelsOverview,
  ChannelTestResult,
  DEFAULT_FEISHU_API_BASE,
  DEFAULT_TELEGRAM_API_BASE,
  normalizeChannelApiBase,
  type ChannelRuntimeState,
  type FeishuChannelInput,
  type TelegramChannelInput,
} from '@aide/contracts'
import { createFeishuTokenProvider, validateFeishuApp } from './feishu.js'
import { startFeishuLongConnection } from './feishu-proto.js'
import { ChannelAuthError, type ChannelInboxPayload } from './shared.js'
import { startTelegramLongPolling, validateTelegramBot } from './telegram.js'
import { type openPairing, dedupeStrings } from './pairing.js'

export function openConnections(
  db: Database.Database,
  pairing: ReturnType<typeof openPairing>,
  nowFn: () => number,
  shuttingDown: () => boolean,
  options: {
    fetchImpl?: typeof fetch
    createWebSocket?: (url: string) => WebSocket
    telegramPollTimeoutSeconds?: number
    retryDelayMs?: number
  },
  enqueueInbound: (
    channel: 'telegram' | 'feishu',
    entry: {
      externalMessageId: string
      senderId: string
      chatId: string
      payload: ChannelInboxPayload
    },
  ) => boolean,
) {
  const { readCursor, writeCursor, deleteCursor, saveSecretToDisk, activePairingCode, bumpProgress } = pairing
  const runtime: {
    telegram: {
      state: ChannelRuntimeState
      lastConnectedAt: number | null
      lastMessageAt: number | null
      lastError: string | null
      handle: { stop: () => Promise<void> } | null
    }
    feishu: {
      state: ChannelRuntimeState
      lastConnectedAt: number | null
      lastMessageAt: number | null
      lastError: string | null
      handle: { stop: () => Promise<void> } | null
      tokenProvider: ReturnType<typeof createFeishuTokenProvider> | null
    }
  } = {
    telegram: {
      state: 'disabled',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null,
      handle: null,
    },
    feishu: {
      state: 'disabled',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null,
      handle: null,
      tokenProvider: null,
    },
  }

  function getTelegramOffset(): number {
    const raw = readCursor('telegram')
    const parsed = raw !== null ? Number.parseInt(raw, 10) : 0
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  }

  function setTelegramOffset(offset: number) {
    writeCursor('telegram', String(offset))
  }

  async function stopTelegramRuntime() {
    const prev = runtime.telegram.handle
    runtime.telegram.handle = null
    if (prev) {
      await prev.stop()
    }
    runtime.telegram.state = 'disabled'
  }

  async function startTelegramRuntimeIfEnabled() {
    await stopTelegramRuntime()
    if (shuttingDown() || !pairing.secret.telegram.enabled || !pairing.secret.telegram.botToken) {
      runtime.telegram.state = 'disabled'
      bumpProgress()
      return
    }
    runtime.telegram.state = 'connecting'
    runtime.telegram.lastError = null
    bumpProgress()
    runtime.telegram.handle = startTelegramLongPolling({
      apiBase: pairing.secret.telegram.apiBase,
      botToken: pairing.secret.telegram.botToken,
      pollTimeoutSeconds: options.telegramPollTimeoutSeconds,
      retryDelayMs: options.retryDelayMs,
      fetchImpl: options.fetchImpl,
      getOffset: getTelegramOffset,
      setOffset: setTelegramOffset,
      authorizeChat: (id, type, payload) => pairing.authorize('telegram', id, type, payload),
      onVerified: (username) => {
        if (pairing.secret.telegram.botUsername !== username) {
          saveSecretToDisk({
            ...pairing.secret,
            telegram: {
              ...pairing.secret.telegram,
              botUsername: username,
            },
          })
        }
      },
      onState: (nextState, err) => {
        const changed = runtime.telegram.state !== nextState || runtime.telegram.lastError !== err
        runtime.telegram.state = nextState
        runtime.telegram.lastError = err
        if (nextState === 'online') {
          runtime.telegram.lastConnectedAt = nowFn()
        }
        if (changed) bumpProgress()
      },
      onInbound: (entry) => {
        if (!enqueueInbound('telegram', entry)) throw Error('通道已关停')
      },
    })
  }

  async function stopFeishuRuntime() {
    const prev = runtime.feishu.handle
    runtime.feishu.handle = null
    runtime.feishu.tokenProvider = null
    if (prev) {
      await prev.stop()
    }
    runtime.feishu.state = 'disabled'
  }

  async function startFeishuRuntimeIfEnabled() {
    await stopFeishuRuntime()
    if (
      shuttingDown() ||
      !pairing.secret.feishu.enabled ||
      !pairing.secret.feishu.appId ||
      !pairing.secret.feishu.appSecret
    ) {
      runtime.feishu.state = 'disabled'
      bumpProgress()
      return
    }
    runtime.feishu.tokenProvider = createFeishuTokenProvider({
      apiBase: pairing.secret.feishu.apiBase,
      appId: pairing.secret.feishu.appId,
      appSecret: pairing.secret.feishu.appSecret,
      fetchImpl: options.fetchImpl,
      clock: nowFn,
    })
    runtime.feishu.state = 'connecting'
    runtime.feishu.lastError = null
    bumpProgress()
    runtime.feishu.handle = startFeishuLongConnection({
      apiBase: pairing.secret.feishu.apiBase,
      appId: pairing.secret.feishu.appId,
      appSecret: pairing.secret.feishu.appSecret,
      fetchImpl: options.fetchImpl,
      createWebSocket: options.createWebSocket,
      retryDelayMs: options.retryDelayMs,
      authorizeSender: (id, type, payload) => pairing.authorize('feishu', id, type, payload),
      onState: (nextState, err) => {
        const changed = runtime.feishu.state !== nextState || runtime.feishu.lastError !== err
        runtime.feishu.state = nextState
        runtime.feishu.lastError = err
        if (nextState === 'online') {
          runtime.feishu.lastConnectedAt = nowFn()
        }
        if (changed) bumpProgress()
      },
      onInbound: entry => enqueueInbound('feishu', entry),
    })
  }

  function overview(): ChannelsOverview {
    const queuedCount = db.open
      ? Number(
          db.prepare("SELECT COUNT(*) FROM event_inbox WHERE source IN ('feishu','telegram') AND source_class='human' AND state IN ('pending','claimed')").pluck().get() ?? 0,
        )
      : 0

    const tgConfigured = Boolean(pairing.secret.telegram.botToken)
    const fsConfigured = Boolean(pairing.secret.feishu.appId && pairing.secret.feishu.appSecret)

    return ChannelsOverview.parse({
      telegram: {
        enabled: pairing.secret.telegram.enabled && tgConfigured,
        configured: tgConfigured,
        apiBase: pairing.secret.telegram.apiBase,
        botUsername: pairing.secret.telegram.botUsername,
        allowedChatIds: pairing.secret.telegram.allowedChatIds,
        autoPairPending:
          pairing.secret.telegram.enabled && tgConfigured && pairing.secret.telegram.allowedChatIds.length === 0,
        state: pairing.secret.telegram.enabled && tgConfigured ? runtime.telegram.state : 'disabled',
        lastConnectedAt: runtime.telegram.lastConnectedAt,
        lastMessageAt: runtime.telegram.lastMessageAt,
        lastError: runtime.telegram.lastError,
      },
      feishu: {
        enabled: pairing.secret.feishu.enabled && fsConfigured,
        configured: fsConfigured,
        appId: pairing.secret.feishu.appId,
        apiBase: pairing.secret.feishu.apiBase,
        allowedOpenIds: pairing.secret.feishu.allowedOpenIds,
        autoPairPending: pairing.secret.feishu.enabled && fsConfigured && pairing.secret.feishu.allowedOpenIds.length === 0,
        state: pairing.secret.feishu.enabled && fsConfigured ? runtime.feishu.state : 'disabled',
        lastConnectedAt: runtime.feishu.lastConnectedAt,
        lastMessageAt: runtime.feishu.lastMessageAt,
        lastError: runtime.feishu.lastError,
      },
      pairingCode: activePairingCode(),
      queuedCount,
    })
  }

  async function testTelegram(
    input: TelegramChannelInput,
  ): Promise<{ status: 200 | 400 | 403 | 422 | 502; result: ChannelTestResult }> {
    const rawBase = input.apiBase?.trim() || pairing.secret.telegram.apiBase || DEFAULT_TELEGRAM_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: 'Telegram 服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
        }),
      }
    }
    const canReuse = Boolean(pairing.secret.telegram.botToken) && apiBase === pairing.secret.telegram.apiBase
    const botToken = input.botToken?.trim() || (canReuse ? pairing.secret.telegram.botToken : '')
    if (!botToken) {
      return {
        status: 400,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '请填写 Telegram Bot Token',
        }),
      }
    }
    try {
      const me = await validateTelegramBot({
        apiBase,
        botToken,
        fetchImpl: options.fetchImpl,
      })
      return {
        status: 200,
        result: ChannelTestResult.parse({
          ok: true,
          identity: me.username,
          message: `Telegram 连通验证成功（${me.username}）`,
        }),
      }
    } catch (error) {
      const isAuth = error instanceof ChannelAuthError
      return {
        status: isAuth ? 403 : 502,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: error instanceof Error ? error.message : 'Telegram 验证失败',
        }),
      }
    }
  }

  async function configureTelegram(
    input: TelegramChannelInput,
  ): Promise<{ status: 200; overview: ChannelsOverview } | { status: 400 | 403 | 422 | 502; message: string }> {
    const rawBase = input.apiBase?.trim() || pairing.secret.telegram.apiBase || DEFAULT_TELEGRAM_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        message: 'Telegram 服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
      }
    }
    const canReuse = Boolean(pairing.secret.telegram.botToken) && apiBase === pairing.secret.telegram.apiBase
    const botToken = input.botToken?.trim() || (canReuse ? pairing.secret.telegram.botToken : '')
    const allowedChatIds =
      input.allowedChatIds !== undefined ? dedupeStrings(input.allowedChatIds) : pairing.secret.telegram.allowedChatIds

    if (!input.enabled) {
      await stopTelegramRuntime()
      runtime.telegram.lastError = null
      saveSecretToDisk({
        ...pairing.secret,
        telegram: {
          ...pairing.secret.telegram,
          enabled: false,
          apiBase,
          botToken,
          allowedChatIds,
        },
      })
      return { status: 200, overview: overview() }
    }

    if (!botToken) {
      return { status: 400, message: '首次启用或更换服务地址时必须填写 Telegram Bot Token' }
    }

    let verifiedUsername = pairing.secret.telegram.botUsername
    try {
      const me = await validateTelegramBot({
        apiBase,
        botToken,
        fetchImpl: options.fetchImpl,
      })
      verifiedUsername = me.username
    } catch (error) {
      return {
        status: error instanceof ChannelAuthError ? 403 : 502,
        message: error instanceof Error ? error.message : '验证 Telegram Bot Token 失败',
      }
    }

    saveSecretToDisk({
      ...pairing.secret,
      telegram: {
        enabled: true,
        apiBase,
        botToken,
        allowedChatIds,
        botUsername: verifiedUsername,
      },
    })
    await startTelegramRuntimeIfEnabled()
    return { status: 200, overview: overview() }
  }

  async function removeTelegram(): Promise<void> {
    await stopTelegramRuntime()
    runtime.telegram.lastConnectedAt = null
    runtime.telegram.lastMessageAt = null
    runtime.telegram.lastError = null
    deleteCursor('telegram')
    deleteCursor('telegram:paired')
    saveSecretToDisk({
      ...pairing.secret,
      telegram: {
        enabled: false,
        botToken: '',
        apiBase: DEFAULT_TELEGRAM_API_BASE,
        allowedChatIds: [],
        botUsername: null,
      },
    })
  }

  async function testFeishu(
    input: FeishuChannelInput,
  ): Promise<{ status: 200 | 400 | 403 | 422 | 502; result: ChannelTestResult }> {
    const rawBase = input.apiBase?.trim() || pairing.secret.feishu.apiBase || DEFAULT_FEISHU_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '飞书服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
        }),
      }
    }
    const appId = input.appId?.trim() || pairing.secret.feishu.appId
    const canReuse =
      Boolean(pairing.secret.feishu.appSecret) &&
      appId === pairing.secret.feishu.appId &&
      apiBase === pairing.secret.feishu.apiBase
    const appSecret = input.appSecret?.trim() || (canReuse ? pairing.secret.feishu.appSecret : '')
    if (!appId || !appSecret) {
      return {
        status: 400,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '请填写飞书 App ID 与 App Secret',
        }),
      }
    }
    try {
      await validateFeishuApp({
        apiBase,
        appId,
        appSecret,
        fetchImpl: options.fetchImpl,
      })
      return {
        status: 200,
        result: ChannelTestResult.parse({
          ok: true,
          identity: appId,
          message: `飞书应用鉴权验证成功（${appId}）`,
        }),
      }
    } catch (error) {
      const isAuth = error instanceof ChannelAuthError
      return {
        status: isAuth ? 403 : 502,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: error instanceof Error ? error.message : '飞书连接验证失败',
        }),
      }
    }
  }

  async function configureFeishu(
    input: FeishuChannelInput,
  ): Promise<{ status: 200; overview: ChannelsOverview } | { status: 400 | 403 | 422 | 502; message: string }> {
    const rawBase = input.apiBase?.trim() || pairing.secret.feishu.apiBase || DEFAULT_FEISHU_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        message: '飞书服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
      }
    }
    const appId = input.appId?.trim() ?? pairing.secret.feishu.appId
    const canReuse =
      Boolean(pairing.secret.feishu.appSecret) &&
      appId === pairing.secret.feishu.appId &&
      apiBase === pairing.secret.feishu.apiBase
    const appSecret = input.appSecret?.trim() || (canReuse ? pairing.secret.feishu.appSecret : '')
    const allowedOpenIds =
      input.allowedOpenIds !== undefined ? dedupeStrings(input.allowedOpenIds) : pairing.secret.feishu.allowedOpenIds

    if (!input.enabled) {
      await stopFeishuRuntime()
      runtime.feishu.lastError = null
      saveSecretToDisk({
        ...pairing.secret,
        feishu: {
          ...pairing.secret.feishu,
          enabled: false,
          apiBase,
          appId,
          appSecret,
          allowedOpenIds,
        },
      })
      return { status: 200, overview: overview() }
    }

    if (!appId || !appSecret) {
      return {
        status: 400,
        message: '启用飞书长连接时必须填写 App ID 与 App Secret',
      }
    }

    try {
      await validateFeishuApp({
        apiBase,
        appId,
        appSecret,
        fetchImpl: options.fetchImpl,
      })
    } catch (error) {
      return {
        status: error instanceof ChannelAuthError ? 403 : 502,
        message: error instanceof Error ? error.message : '飞书应用凭证验证失败',
      }
    }

    saveSecretToDisk({
      ...pairing.secret,
      feishu: {
        enabled: true,
        apiBase,
        appId,
        appSecret,
        allowedOpenIds,
      },
    })
    await startFeishuRuntimeIfEnabled()
    return { status: 200, overview: overview() }
  }

  async function removeFeishu(): Promise<void> {
    await stopFeishuRuntime()
    runtime.feishu.lastConnectedAt = null
    runtime.feishu.lastMessageAt = null
    runtime.feishu.lastError = null
    deleteCursor('feishu:paired')
    saveSecretToDisk({
      ...pairing.secret,
      feishu: {
        enabled: false,
        appId: '',
        appSecret: '',
        apiBase: DEFAULT_FEISHU_API_BASE,
        allowedOpenIds: [],
      },
    })
  }

  return {
    runtime,
    startTelegramRuntimeIfEnabled,
    stopTelegramRuntime,
    startFeishuRuntimeIfEnabled,
    stopFeishuRuntime,
    overview,
    testTelegram,
    configureTelegram,
    removeTelegram,
    testFeishu,
    configureFeishu,
    removeFeishu,
  }
}
