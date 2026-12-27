import type { ChannelRuntimeState } from '@aide/contracts'
import { validateFeishuApp, extractFeishuMessagePayload, fetchFeishuWsEndpoint } from './feishu.js'
import { ChannelUpstreamError, type ChannelInboxPayload } from './shared.js'
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  createPbbp2Assembler,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  encodePbbp2Frame,
  getPbbp2Header,
  type Pbbp2Frame,
} from './pbbp2.js'
type FeishuMessageEventEnvelope = {
  schema?: string
  header?: {
    event_id?: string
    event_type?: string
  }
  event?: {
    type?: string
    sender?: {
      sender_type?: string
      sender_id?: {
        open_id?: string
        user_id?: string
        union_id?: string
      }
    }
    message?: {
      message_id?: string
      chat_id?: string
      chat_type?: string
      message_type?: string
      msg_type?: string
      content?: string
    }
  }
}

const textEncoder = new TextEncoder()

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer())
  }
  return null
}

export function startFeishuLongConnection(options: {
  apiBase: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
  createWebSocket?: (url: string) => WebSocket
  retryDelayMs?: number
  authorizeSender: (
    openId: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ) => { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' }
  onState: (state: ChannelRuntimeState, error: string | null) => void
  onInbound: (entry: { externalMessageId: string; senderId: string; chatId: string; payload: ChannelInboxPayload }) => void | boolean | Promise<void | boolean>
}) {
  const controller = new AbortController()
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url))
  const defaultRetryMs = options.retryDelayMs ?? 1_500
  let activeSocket: WebSocket | null = null
  let nextSeqId = 1n

  function admitEvent(envelope: FeishuMessageEventEnvelope) {
    const eventType = envelope.header?.event_type ?? envelope.event?.type ?? ''
    if (eventType !== 'im.message.receive_v1') return
    const evObj = envelope.event
    if (!evObj || evObj.sender?.sender_type === 'app') return
    const openId = String(evObj.sender?.sender_id?.open_id ?? '').trim()
    const msgObj = evObj.message
    const messageId = String(msgObj?.message_id ?? envelope.header?.event_id ?? '').trim()
    if (!openId || !messageId) return
    const chatType = String(msgObj?.chat_type ?? 'p2p').trim()
    const msgType = String(msgObj?.message_type ?? msgObj?.msg_type ?? 'text')
    const parsedPayload = extractFeishuMessagePayload(messageId, msgType, String(msgObj?.content ?? '{}'))
    if (!parsedPayload) return

    const auth = options.authorizeSender(openId, chatType, parsedPayload)
    if (auth.status !== 'allow') return

    return options.onInbound({
      externalMessageId: messageId,
      senderId: openId,
      chatId: openId,
      payload: auth.payload,
    })
  }

  const loopPromise = (async () => {
    options.onState('connecting', null)

    while (!controller.signal.aborted) {
      let reconnectDelayMs = defaultRetryMs
      try {
        await validateFeishuApp({
          apiBase: options.apiBase,
          appId: options.appId,
          appSecret: options.appSecret,
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        })
        if (controller.signal.aborted) break

        const endpoint = await fetchFeishuWsEndpoint({
          apiBase: options.apiBase,
          appId: options.appId,
          appSecret: options.appSecret,
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        })
        if (controller.signal.aborted) break

        reconnectDelayMs = options.retryDelayMs ?? endpoint.reconnectIntervalSeconds * 1_000
        let serviceId = 0
        try {
          serviceId = Number(new URL(endpoint.wsUrl).searchParams.get('service_id') ?? '0') || 0
        } catch {
          serviceId = 0
        }

        await new Promise<void>((resolve, reject) => {
          const ws = wsFactory(endpoint.wsUrl)
          activeSocket = ws
          ws.binaryType = 'arraybuffer'

          let pingTimer: ReturnType<typeof setInterval> | null = null
          let settled = false

          const startPingLoop = (seconds: number) => {
            if (pingTimer) clearInterval(pingTimer)
            const intervalMs = Math.max(1_000, seconds * 1_000)
            pingTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              try {
                ws.send(
                  encodePbbp2Frame({
                    seqId: nextSeqId++,
                    logId: 0n,
                    service: serviceId,
                    method: PBBP2_METHOD_CONTROL,
                    headers: [{ key: 'type', value: 'ping' }],
                  }),
                )
              } catch {}
            }, intervalMs)
            pingTimer.unref?.()
          }

          const cleanup = () => {
            if (pingTimer) {
              clearInterval(pingTimer)
              pingTimer = null
            }
            if (activeSocket === ws) {
              activeSocket = null
            }
          }

          const onAbort = () => {
            cleanup()
            try {
              ws.close(1000, 'shutdown')
            } catch {}
            if (!settled) {
              settled = true
              resolve()
            }
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('open', () => {
            if (controller.signal.aborted) return
            options.onState('online', null)
            startPingLoop(endpoint.pingIntervalSeconds)
          })

          const assemblePayloadJson = createPbbp2Assembler<FeishuMessageEventEnvelope>()
          let inboundError = false
          const reportError = (message: string) => {
            if (settled || controller.signal.aborted) return
            inboundError = true
            try { options.onState('error', message) } catch {}
          }

          const handleMessage = async (data: unknown) => {
            const rawBytes = await toUint8Array(data)
            if (!rawBytes || controller.signal.aborted || settled) return
            let frame: Pbbp2Frame
            try {
              frame = decodePbbp2Frame(rawBytes)
            } catch {
              return
            }

            if (frame.method === PBBP2_METHOD_CONTROL) {
              const ctrlType = getPbbp2Header(frame.headers, 'type')?.toLowerCase()
              if (ctrlType === 'ping' && ws.readyState === WebSocket.OPEN) {
                ws.send(
                  encodePbbp2Frame({
                    seqId: frame.seqId,
                    logId: frame.logId,
                    service: frame.service,
                    method: PBBP2_METHOD_CONTROL,
                    headers: [{ key: 'type', value: 'pong' }],
                    ...(frame.payload ? { payload: frame.payload } : {}),
                  }),
                )
              } else if (ctrlType === 'pong') {
                const cfg = decodePbbp2PayloadJson<{ PingInterval?: number }>(frame)
                if (typeof cfg?.PingInterval === 'number' && cfg.PingInterval > 0) {
                  startPingLoop(cfg.PingInterval)
                }
              }
              return
            }

            if (frame.method !== PBBP2_METHOD_DATA) return
            const receivedAt = Date.now()
            const envelope = assemblePayloadJson(frame)
            // A partial payload cannot yet be authorized or durably acknowledged.
            if (!envelope) return
            let code = 200
            try {
              if (await admitEvent(envelope) === false) code = 500
            } catch {
              code = 500
            }
            if (code !== 200) reportError('飞书消息未能写入收件箱，等待重投')
            if (settled || controller.signal.aborted || ws.readyState !== WebSocket.OPEN) return
            ws.send(encodePbbp2Frame({
              seqId: frame.seqId, logId: frame.logId, service: frame.service, method: PBBP2_METHOD_DATA,
              headers: [
                ...frame.headers.filter(h => h.key.toLowerCase() !== 'biz_rt'),
                { key: 'biz_rt', value: String(Math.max(0, Date.now() - receivedAt)) },
              ],
              payload: textEncoder.encode(JSON.stringify({ code })),
            }))
            if (code === 200 && inboundError) {
              inboundError = false
              options.onState('online', null)
            }
          }
          ws.addEventListener('message', ev => {
            void handleMessage(ev.data).catch(() => reportError('飞书消息帧处理或确认失败'))
          })

          ws.addEventListener('error', () => {
            if (controller.signal.aborted || settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            cleanup()
            reject(new ChannelUpstreamError('飞书 WebSocket 长连接异常中断'))
          })

          ws.addEventListener('close', (ev) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            cleanup()
            if (controller.signal.aborted) {
              resolve()
            } else {
              reject(new ChannelUpstreamError(`飞书长连接已断开（code=${ev.code || 1006}），正在重连`))
            }
          })
        })
      } catch (error) {
        if (controller.signal.aborted) break
        const message = error instanceof Error ? error.message : '飞书长连接发生未知错误'
        options.onState('error', message)
        await abortableSleep(reconnectDelayMs, controller.signal)
      }
    }
  })()

  return {
    async stop() {
      controller.abort()
      try {
        activeSocket?.close(1000, 'shutdown')
      } catch {}
      await loopPromise.catch(() => {})
    },
  }
}
